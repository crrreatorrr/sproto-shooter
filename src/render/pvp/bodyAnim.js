// Animated player bodies for the Free 1v1 arena view. The player model ships in its bind pose (its clips would only
// add to the title download), so the motion lives in an optional animation-only file that is fetched when an arena
// view is created and never before. Without it (missing, failed, still loading) the bodies stay in the bind pose.
//
// Everything is driven by what the view already draws: the seat's interpolated position gives a ground speed, which
// picks idle / walk / run with hysteresis, matches the stride to the speed, and scrubs a jump pose while airborne.
// Nothing here reads or writes the PvP sim, the net code or the input codec.
import * as THREE from 'three';
import { TUNING } from '../../data/tuning.js';
import { createClipBlender } from '../assets/clipBlender.js';
import { tagClipExtras } from '../assets/rigFacing.js';
import { gaitFor, jumpPhase, smoothRate, strideRate } from '../animSelect.js';

/** Same mixamorig bones as models/characters/sproto_player.glb. Clips: idle, walk, run, jump (optional). */
export const BODY_ANIMS = 'models/characters/sproto_player_anims.glb';

const LOCO = { walk: 1, run: 1 };
const CONTINUES = { idle: 1, walk: 1, run: 1 };
const IDLE = { fade: 0.25 }, GAIT_OPTS = { fade: 0.22, sync: true }, AIR = { fade: 0.1 };
const AIRBORNE_ABOVE = 0.08; // m off the arena floor (y = 0)
const JUMP_APEX = (TUNING.jumpVel * TUNING.jumpVel) / (2 * TUNING.gravity);
const SPEED_HALF_LIFE = 0.07; // s: the drawn positions are interpolated snapshots, so their frame-to-frame speed is noisy
const TELEPORT = 4; // m in one frame: a respawn, not a sprint
// The jump clip is an air pose to scrub, authored with take-off at 15%, the apex at 50% and the fall at 85% of its
// length; what lies outside that span (crouch, landing) is never shown from height alone.
export const JUMP_AIR = { from: 0.15, to: 0.85 };

let animsPromise = null;
/** Resolves to { idle, walk?, run?, jump? } (AnimationClips, with groundSpeed where the file gives one) or null. */
export function loadBodyAnims(url) {
  if (!animsPromise) {
    animsPromise = (async () => {
      try {
        const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
          import('three/examples/jsm/loaders/GLTFLoader.js'),
          import('three/examples/jsm/libs/meshopt_decoder.module.js'),
        ]);
        const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(url);
        tagClipExtras(gltf);
        const clips = {};
        for (const c of gltf.animations || []) clips[c.name.toLowerCase()] = c;
        if (!clips.idle) throw new Error('no idle clip');
        return clips;
      } catch {
        animsPromise = null; // not cached: the next arena view may try again
        return null;
      }
    })();
  }
  return animsPromise;
}

/**
 * One seat's animator. `model` is that seat's own skinned copy (SkeletonUtils.clone), `clips` what loadBodyAnims
 * resolved to, `scale` the metres one model unit is drawn at (ground_speed is in model units per second).
 */
export function createBodyAnimator(model, clips, scale = 1) {
  const mixer = new THREE.AnimationMixer(model);
  const blend = createClipBlender(mixer, { idle: clips.idle, walk: clips.walk || clips.run, run: clips.run, jump: clips.jump }, { loco: LOCO, continues: CONTINUES });
  const mem = { moving: false, running: false, seen: false, x: 0, y: 0, z: 0, speed: 0, rising: false };
  blend.play('idle');
  return {
    state: mem,
    current: blend.current, rate: blend.rate, time: blend.time,
    /** p = the drawn player ({ x, y, z } feet), dt = seconds since this seat was last drawn. */
    update(p, dt) {
      if (mem.seen && dt > 0) {
        const step = Math.hypot(p.x - mem.x, p.z - mem.z);
        mem.speed = step > TELEPORT ? 0 : smoothRate(mem.speed, step / dt, SPEED_HALF_LIFE, dt);
        if (Math.abs(p.y - mem.y) > 1e-4) mem.rising = p.y > mem.y;
      }
      mem.seen = true; mem.x = p.x; mem.y = p.y; mem.z = p.z;
      if (p.y > AIRBORNE_ABOVE && blend.has('jump')) {
        // a pose scrubbed from the height, so the body is at the apex of the clip when it is at the apex of the jump
        blend.play('jump', AIR);
        blend.seek((JUMP_AIR.from + (JUMP_AIR.to - JUMP_AIR.from) * jumpPhase(p.y, mem.rising, JUMP_APEX)) * blend.duration('jump'));
      } else {
        const gait = gaitFor(mem, mem.speed, blend.has('run'));
        if (gait === 'idle') blend.play('idle', IDLE);
        else {
          blend.play(gait, GAIT_OPTS);
          const c = blend.clip(gait);
          blend.setSpeed(strideRate(mem.speed, (c.groundSpeed || 0) * scale, gait === 'run' ? 6 : 3, 0.5, 2));
        }
      }
      blend.update(dt);
    },
    dispose() { blend.stop(); mixer.uncacheRoot(model); },
  };
}
