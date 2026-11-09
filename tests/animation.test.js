// Character animation polish: clip choice, blending and death (render side only; the sim is read, never written).
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { latch, smoothRate, locoSector, locoClip, strideRate, velForward, velRight, SECTOR_MARGIN,
  DEATH, deathClipTime, deathRate, deathScale, deathDone, corpseY, gaitFor, GAIT, jumpPhase, boxGap, outsideBox } from '../src/render/animSelect.js';
import { createClipBlender } from '../src/render/assets/clipBlender.js';
import { rigFacingYaw, tagClipExtras } from '../src/render/assets/rigFacing.js';
import { createClipLayer } from '../src/render/clipLayer.js';
import { enemyClipWant, bossClipWant, duelBossWant, burstClipTime, strikeClipTime, castRelease, DUEL, ENEMY_CLIPS } from '../src/render/bossClips.js';
import { mountCreatureAnim } from '../src/render/frame/creatureAnim.js';
import { createBodyAnimator, JUMP_AIR } from '../src/render/pvp/bodyAnim.js';
import { createViewRegistry } from '../src/render/views/ViewRegistry.js';
import { getLevelRuntime } from '../src/sim/level/runtime.js';
import { createGameState, createEnemy, createBoss } from '../src/sim/state.js';
import { BOSSES, ENEMIES } from '../src/data/enemies.js';
import { DUEL_BOSS_LIST } from '../src/data/duelBosses.js';
import { TUNING, ARENA_R } from '../src/data/tuning.js';
import { run, cmd } from './helpers.js';

const DEG = Math.PI / 180;

describe('thresholds and rates (animSelect.js)', () => {
  it('a latch needs the value to cross the far threshold before it flips back', () => {
    let on = false, flips = 0;
    for (let i = 0; i < 200; i++) { const was = on; on = latch(on, 0.6 + Math.sin(i) * 0.1, 0.75, 0.45); if (on !== was) flips++; }
    expect(flips).toBe(0); // hovering around the old bare threshold (0.6) never switches clips
    expect(latch(false, 0.8, 0.75, 0.45)).toBe(true);
    expect(latch(true, 0.5, 0.75, 0.45)).toBe(true);
    expect(latch(true, 0.4, 0.75, 0.45)).toBe(false);
  });
  it('rate smoothing is frame-rate independent, never overshoots and gets there', () => {
    const go = (fps) => { let r = 1; for (let i = 0; i < fps * 0.5; i++) r = smoothRate(r, 2, 0.09, 1 / fps); return r; };
    expect(Math.abs(go(30) - go(144))).toBeLessThan(1e-6);
    expect(go(60)).toBeGreaterThan(1.85);
    expect(go(60)).toBeLessThanOrEqual(2);
    expect(smoothRate(1, 2, 0.09, 0.09)).toBeCloseTo(1.5, 9); // half the distance per half-life
    expect(smoothRate(1, 2, 0, 0.016)).toBe(2); // no half-life: follow at once
    expect(smoothRate(1, 2, 0.09, 0)).toBe(1); // no time passed: no change
  });
  it('stride rate matches the clip to the ground speed, with a fallback and clamps', () => {
    expect(strideRate(5.5, 2.75, 4.5)).toBe(2); // twice the authored speed: twice the rate
    expect(strideRate(4.5, 0, 4.5)).toBe(1); // clip without ground_speed: the fallback speed
    expect(strideRate(50, 2.75, 4.5)).toBe(2.2);
    expect(strideRate(0.1, 2.75, 4.5)).toBe(0.6);
    expect(strideRate(1, 2, 3, 0.5, 2)).toBe(0.5);
  });
});

describe('strafing and back-pedalling (animSelect.js)', () => {
  // sim convention: forward = (-sin yaw, -cos yaw); tests/units.test.js `side` uses the same right vector
  it('velocity is read in the character\'s own frame', () => {
    expect(velForward(0, -3, 0)).toBeCloseTo(3, 9); // yaw 0 looks down -Z
    expect(velRight(3, 0, 0)).toBeCloseTo(3, 9); // +X is its right hand
    const yaw = 1.1, f = { x: -Math.sin(yaw), z: -Math.cos(yaw) }, r = { x: Math.cos(yaw), z: -Math.sin(yaw) };
    expect(velForward(f.x * 2, f.z * 2, yaw)).toBeCloseTo(2, 9);
    expect(velRight(f.x * 2, f.z * 2, yaw)).toBeCloseTo(0, 9);
    expect(velRight(r.x * 2, r.z * 2, yaw)).toBeCloseTo(2, 9);
    expect(velRight(-r.x * 2, -r.z * 2, yaw)).toBeCloseTo(-2, 9); // moving to its left
  });
  it('picks run / strafe_r / run_back / strafe_l by the quarter it travels in', () => {
    const at = (deg) => locoSector(null, Math.cos(deg * DEG), Math.sin(deg * DEG));
    expect(at(0)).toBe('fwd'); expect(at(40)).toBe('fwd'); expect(at(-40)).toBe('fwd');
    expect(at(90)).toBe('right'); expect(at(50)).toBe('right');
    expect(at(-90)).toBe('left'); expect(at(-130)).toBe('left');
    expect(at(180)).toBe('back'); expect(at(140)).toBe('back'); expect(at(-140)).toBe('back');
    const all = () => true;
    expect(locoClip('fwd', all)).toBe('run');
    expect(locoClip('right', all)).toBe('strafeR');
    expect(locoClip('left', all)).toBe('strafeL');
    expect(locoClip('back', all)).toBe('runBack');
  });
  it('a ranged enemy circling to its own right plays strafe_r, to its left strafe_l', () => {
    const e = { yaw: 0.7 };
    const right = { x: Math.cos(e.yaw), z: -Math.sin(e.yaw) };
    const sec = (vx, vz) => locoSector(null, velForward(vx, vz, e.yaw), velRight(vx, vz, e.yaw));
    expect(locoClip(sec(right.x * 4, right.z * 4), () => true)).toBe('strafeR');
    expect(locoClip(sec(-right.x * 4, -right.z * 4), () => true)).toBe('strafeL');
    expect(locoClip(sec(Math.sin(e.yaw) * 4, Math.cos(e.yaw) * 4), () => true)).toBe('runBack'); // backing away from its target
  });
  it('the sector has hysteresis: a direction wobbling across a 45° edge does not flicker', () => {
    let s = locoSector(null, Math.cos(30 * DEG), Math.sin(30 * DEG)), changes = 0;
    for (let i = 0; i < 100; i++) {
      const a = (45 + (i % 2 ? 8 : -8)) * DEG; // ±8° around the fwd/right edge
      const n = locoSector(s, Math.cos(a), Math.sin(a));
      if (n !== s) changes++;
      s = n;
    }
    expect(changes).toBe(0);
    expect(s).toBe('fwd');
    const past = 45 * DEG + SECTOR_MARGIN + 0.02;
    expect(locoSector('fwd', Math.cos(past), Math.sin(past))).toBe('right'); // clearly past the edge: it does change
    expect(locoSector('back', -1, -0.05)).toBe('back'); // ±180° wraps
    expect(locoSector('back', -1, 0.05)).toBe('back');
  });
  it('a model without the clip keeps the forward run (midget stage 3 ships no strafes)', () => {
    const only = (...keys) => (k) => keys.includes(k);
    for (const s of ['fwd', 'left', 'right', 'back']) expect(locoClip(s, only('run', 'idle'))).toBe('run');
    expect(locoClip('left', only('run', 'strafeL', 'strafeR'))).toBe('strafeL');
    expect(locoClip('back', only('run', 'strafeL', 'strafeR'))).toBe('run'); // strafes but no run_back
  });
});

describe('death timing (animSelect.js)', () => {
  it('defeat plays once from 0 and is held: a 1 s clip at its authored speed, a longer one squeezed into the collapse', () => {
    const { collapse } = DEATH.enemy;
    expect(deathClipTime(0, collapse, 1)).toBe(0);
    expect(deathClipTime(0.4, collapse, 1)).toBeCloseTo(0.4, 9); // the animators' 1.0 s one-shot: real time
    expect(deathClipTime(1, collapse, 1)).toBe(1);
    expect(deathClipTime(collapse + 5, collapse, 1)).toBe(1); // held on the last frame, never looped
    expect(deathRate(1, DEATH.boss.collapse)).toBe(1); // a boss holds the last frame for the rest of its longer window
    expect(deathClipTime(1.2, DEATH.boss.collapse, 1)).toBe(1);
    expect(deathClipTime(collapse, collapse, 3.033)).toBeCloseTo(3.033, 9); // the 3 s Sproto Duel defeat is squeezed in
    expect(deathRate(3.033, collapse) * collapse).toBeCloseTo(3.033, 9); // mixer time scale that ends it on time
    let prev = -1;
    for (let t = 0; t < 2; t += 0.01) { const c = deathClipTime(t, collapse, 1); expect(c).toBeGreaterThanOrEqual(prev); prev = c; }
  });
  it('the body stays about a second, then shrinks out over the last moments and is done', () => {
    for (const T of [DEATH.enemy, DEATH.boss]) {
      expect(deathScale(0, T.collapse, T.out)).toBe(1);
      expect(deathScale(T.collapse, T.collapse, T.out)).toBe(1); // full size for the whole collapse
      expect(deathScale(T.collapse + T.out / 2, T.collapse, T.out)).toBeCloseTo(0.5, 9);
      expect(deathScale(T.collapse + T.out, T.collapse, T.out)).toBe(0);
      expect(deathDone(T.collapse + T.out - 0.01, T.collapse, T.out)).toBe(false);
      expect(deathDone(T.collapse + T.out, T.collapse, T.out)).toBe(true);
    }
    expect(DEATH.enemy.collapse + DEATH.enemy.out).toBeGreaterThanOrEqual(1);
    expect(DEATH.enemy.collapse + DEATH.enemy.out).toBeLessThan(1.5);
    expect(DEATH.enemy.out).toBeLessThanOrEqual(0.3);
  });
  it('a body that died in the air falls to the floor and stops there', () => {
    expect(corpseY(5, 0, 0)).toBe(5);
    expect(corpseY(5, 0, 0.3)).toBeLessThan(5);
    expect(corpseY(5, 0, 3)).toBe(0);
    expect(corpseY(0, 0, 1)).toBe(0); // already on the ground: stays
    expect(corpseY(3, 1.3, 3)).toBe(1.3); // Hex Sahil's view origin sits 1.3 m above its feet
  });
});

// a two-bone rig and clips that turn one bone, enough for a real AnimationMixer
function rig() {
  const root = new THREE.Group(), leg = new THREE.Bone(), arm = new THREE.Bone();
  leg.name = 'Leg'; arm.name = 'Arm'; root.add(leg, arm);
  const q = (deg) => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), deg * DEG).toArray();
  const swing = (name, dur, bone = 'Leg') => new THREE.AnimationClip(name, dur, [new THREE.QuaternionKeyframeTrack(`${bone}.quaternion`, [0, dur / 2, dur], [...q(0), ...q(60), ...q(0)])]);
  const hold = (name, dur, deg, bone = 'Arm') => new THREE.AnimationClip(name, dur, [new THREE.QuaternionKeyframeTrack(`${bone}.quaternion`, [0, dur], [...q(0), ...q(deg)])]);
  return { root, leg, arm, swing, hold };
}

describe('clip blender (assets/clipBlender.js)', () => {
  const LOCO = { run: 1, strafeL: 1, strafeR: 1, runBack: 1 };
  const make = () => {
    const r = rig();
    const clips = { idle: r.hold('idle', 2, 0), run: r.swing('run', 0.8), strafeL: r.swing('strafe_l', 0.6), strafeR: r.swing('strafe_r', 0.6), cast: r.hold('cast', 1, 90) };
    const mixer = new THREE.AnimationMixer(r.root);
    return { ...r, mixer, b: createClipBlender(mixer, clips, { loco: LOCO, continues: { idle: 1, ...LOCO } }) };
  };
  const step = (b, s, fps = 60) => { for (let i = 0; i < Math.round(s * fps); i++) b.update(1 / fps); };
  const total = (m) => m._actions.reduce((sum, a) => sum + (a.isRunning() ? a.getEffectiveWeight() : 0), 0);

  it('asking for the clip that is already playing does not restart it', () => {
    const { b } = make();
    b.play('run');
    step(b, 0.3);
    const t = b.time('run');
    expect(t).toBeCloseTo(0.3, 2);
    b.play('run');
    b.update(1 / 60);
    expect(b.time('run')).toBeGreaterThan(t); // carried on, not back at 0
  });
  it('switching between locomotion loops keeps the step phase', () => {
    const { b } = make();
    b.play('run', { sync: true });
    step(b, 0.5); // 0.5 / 0.8 = 62.5% through the stride
    b.play('strafeL', { fade: 0.2, sync: true });
    expect(b.time('strafeL') / 0.6).toBeCloseTo(b.time('run') / 0.8, 6); // the new loop starts at the same phase
    expect(b.time('strafeL')).toBeGreaterThan(0.3);
    b.play('idle'); step(b, 0.5);
    b.play('run', { sync: true });
    expect(b.time('run')).toBe(0); // from a non-locomotion clip there is no phase to keep
  });
  it('an interrupted crossfade carries on from the weights it had (no snap to 1/0)', () => {
    const { b, mixer } = make();
    b.play('idle'); step(b, 0.5);
    b.play('run', { fade: 0.3 });
    step(b, 0.15); // halfway through idle → run
    const wRun = b.weight('run'), wIdle = b.weight('idle');
    expect(wRun).toBeCloseTo(0.5, 1); expect(wIdle).toBeCloseTo(0.5, 1);
    b.play('cast', { fade: 0.3 }); // interrupted
    b.update(1 / 60);
    expect(b.weight('run')).toBeLessThan(wRun); // run fades out from ~0.5, it did not jump to 1 first
    expect(b.weight('run')).toBeGreaterThan(wRun - 0.1);
    expect(b.weight('idle')).toBeGreaterThan(wIdle - 0.1); // idle is still on its way out, not cut
    expect(b.weight('cast')).toBeLessThan(0.1);
    for (let i = 0; i < 40; i++) { b.update(1 / 60); expect(total(mixer)).toBeCloseTo(1, 6); } // always a full pose
    expect(b.weight('cast')).toBe(1); expect(b.weight('run')).toBe(0); expect(b.weight('idle')).toBe(0);
    // going back to a loop that is still fading out resumes it where it is
    b.play('run', { fade: 0.3 }); step(b, 0.1);
    b.play('idle', { fade: 0.3 }); step(b, 0.05);
    const tRun = b.time('run');
    b.play('run', { fade: 0.3 });
    expect(b.time('run')).toBeCloseTo(tRun, 9);
    expect(b.weight('run')).toBeGreaterThan(0.1);
  });
  it('the playback rate eases to its goal instead of jumping', () => {
    const { b } = make();
    b.play('run'); step(b, 0.2);
    expect(b.rate()).toBe(1);
    b.setSpeed(1.8);
    b.update(1 / 60);
    expect(b.rate()).toBeGreaterThan(1); expect(b.rate()).toBeLessThan(1.2); // one frame later: barely moved
    step(b, 1.2);
    expect(b.rate()).toBe(1.8); // and it settles exactly
  });
  it('seek pins a clip to an explicit time and one-shot clips hold their last frame', () => {
    const { b, arm } = make();
    b.play('cast', { fade: 0 });
    b.seek(0.5);
    step(b, 0.3);
    expect(b.time('cast')).toBeCloseTo(0.5, 9); // does not advance on its own
    expect(arm.quaternion.angleTo(new THREE.Quaternion()) / DEG).toBeCloseTo(45, 0);
    b.play('cast', { once: true, restart: true, speed: 4, fade: 0 });
    step(b, 1);
    expect(arm.quaternion.angleTo(new THREE.Quaternion()) / DEG).toBeCloseTo(90, 0); // 1 s clip at ×4, then clamped
    b.stop();
    expect(b.current()).toBeNull();
    expect(arm.quaternion.angleTo(new THREE.Quaternion())).toBeLessThan(1e-6); // bind pose restored for the next owner
  });
  it('a clip the model does not have falls back to idle', () => {
    const { b } = make();
    b.play('runBack', { sync: true });
    expect(b.current()).toBe('idle');
    expect(b.has('runBack')).toBe(false);
  });
});

describe('rig facing and clip extras (assets/rigFacing.js)', () => {
  const humanoid = (fx, fz) => {
    const root = new THREE.Group();
    for (const [side, x] of [['Left', 0.2], ['Right', -0.2]]) {
      const foot = new THREE.Bone(), toe = new THREE.Bone();
      foot.name = `${side}Foot`; toe.name = `${side}ToeBase`;
      foot.position.set(x * fz - 0 * fx, 0.1, -x * fx); // feet apart across the facing direction
      toe.position.set(fx * 0.2, -0.08, fz * 0.2);
      foot.add(toe); root.add(foot);
    }
    return root;
  };
  it('reads which way a rig faces from its feet: +Z needs no turn, +X needs -90°', () => {
    expect(rigFacingYaw(humanoid(0, 1))).toBe(0); // the Sproto Duel rigs
    expect(rigFacingYaw(humanoid(1, 0))).toBe(-90); // a Tripo static export
    expect(rigFacingYaw(humanoid(-1, 0))).toBe(90);
    expect(Math.abs(rigFacingYaw(humanoid(0, -1)))).toBe(180);
    expect(rigFacingYaw(humanoid(Math.sin(12 * DEG), Math.cos(12 * DEG)))).toBe(0); // a turned-out stance still snaps
    expect(rigFacingYaw(new THREE.Group())).toBeNull(); // no feet (the dragon): the caller keeps its table value
  });
  it('copies ground_speed from the glTF animation extras onto the clips', () => {
    const clips = [new THREE.AnimationClip('idle', 1, []), new THREE.AnimationClip('walk', 1, []), new THREE.AnimationClip('run', 1, [])];
    tagClipExtras({ animations: clips, parser: { json: { animations: [{ name: 'idle' }, { name: 'walk', extras: { ground_speed: 1.5 } }, { name: 'run', extras: { ground_speed: 2.9688 } }] } } });
    expect(clips[0].groundSpeed).toBeUndefined();
    expect(clips[1].groundSpeed).toBe(1.5);
    expect(clips[2].groundSpeed).toBe(2.9688);
    expect(() => tagClipExtras({ animations: clips })).not.toThrow(); // a loader result without the raw json
  });
});

describe('clip layer polish (clipLayer.js)', () => {
  const layerOf = () => {
    const r = rig();
    const clips = [r.swing('walk', 1), r.hold('stun', 1, 90), r.hold('defeat', 1, 120)];
    return { ...r, layer: createClipLayer({ root: r.root, clips }) };
  };
  it('a reaction clip starts from 0 every time its state is entered; loops resume', () => {
    const { layer } = layerOf();
    for (let i = 0; i < 30; i++) layer.apply(1 / 60, { clip: 'stun', restart: true });
    expect(layer.state.time).toBeCloseTo(29 / 60, 6); // entered at 0, then advanced
    for (let i = 0; i < 30; i++) layer.apply(1 / 60, { clip: 'walk', rate: 1 });
    layer.apply(1 / 60, { clip: 'stun', restart: true });
    expect(layer.state.time).toBe(0); // not resumed from the middle of the last stagger
    const walked = 30 / 60;
    layer.apply(1 / 60, { clip: 'walk', rate: 1 });
    expect(layer.state.time).toBeCloseTo(walked + 1 / 60, 6); // the walk loop carries on where it was
  });
  it('a rate change eases in', () => {
    const { layer } = layerOf();
    for (let i = 0; i < 60; i++) layer.apply(1 / 60, { clip: 'walk', rate: 1 });
    const t0 = layer.state.time;
    layer.apply(1 / 60, { clip: 'walk', rate: 2.4 });
    const adv = (layer.state.time - t0 + 1) % 1;
    expect(adv).toBeGreaterThan(1 / 60); expect(adv).toBeLessThan(1.4 / 60); // nowhere near ×2.4 on the first frame
    for (let i = 0; i < 60; i++) layer.apply(1 / 60, { clip: 'walk', rate: 2.4 });
    const t1 = layer.state.time;
    layer.apply(1 / 60, { clip: 'walk', rate: 2.4 });
    expect((layer.state.time - t1 + 1) % 1).toBeCloseTo(2.4 / 60, 3);
  });
  it('plays a defeat clip at an explicit time, and reset() hands the bones back in their rest pose', () => {
    const { layer, arm } = layerOf();
    expect(layer.has('defeat')).toBe(true);
    for (let i = 0; i <= 80; i++) layer.apply(1 / 60, { clip: 'defeat', time: deathClipTime(i / 60, 1, layer.durations.defeat), blend: 0.06 });
    expect(arm.quaternion.angleTo(new THREE.Quaternion()) / DEG).toBeCloseTo(120, 0); // held on the last frame
    layer.reset();
    expect(arm.quaternion.angleTo(new THREE.Quaternion())).toBeLessThan(1e-6);
    layer.apply(1 / 60, { clip: 'stun', time: 1 });
    expect(arm.quaternion.angleTo(new THREE.Quaternion()) / DEG).toBeCloseTo(90, 3); // first pose after a reset: no blend from the corpse
  });
});

describe('defeat keeps its root travel on clip-layer rigs (clipLayer.js)', () => {
  it('both root bones of a rig follow their position tracks and stay where the clip ends', () => {
    // Sproto Beast: Pelvis and Waist are separate roots and both travel in defeat; nothing may pin or drop them
    const root = new THREE.Group(), pelvis = new THREE.Bone(), waist = new THREE.Bone();
    pelvis.name = 'Pelvis'; waist.name = 'Waist'; pelvis.position.set(0, 0.5, 0); waist.position.set(0, 0.6, 0);
    root.add(pelvis, waist);
    const fall = (bone, from, to) => new THREE.VectorKeyframeTrack(`${bone}.position`, [0, 1], [...from, ...to]);
    const roll = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 1.2);
    const defeat = new THREE.AnimationClip('defeat', 1, [fall('Pelvis', [0, 0.5, 0], [0.3, 0.1, -0.4]), fall('Waist', [0, 0.6, 0], [0.35, 0.15, -0.5]),
      new THREE.QuaternionKeyframeTrack('Pelvis.quaternion', [0, 1], [0, 0, 0, 1, ...roll.toArray()])]);
    const layer = createClipLayer({ root, clips: [defeat] });
    for (let i = 0; i <= 90; i++) layer.apply(1 / 60, { clip: 'defeat', time: deathClipTime(i / 60, DEATH.boss.collapse, 1), blend: 0.06 });
    expect(pelvis.position.distanceTo(new THREE.Vector3(0.3, 0.1, -0.4))).toBeLessThan(1e-3);
    expect(waist.position.distanceTo(new THREE.Vector3(0.35, 0.15, -0.5))).toBeLessThan(1e-3);
    expect(pelvis.quaternion.angleTo(roll)).toBeLessThan(1e-3); // the root's roll too
    expect(layer.state.time).toBe(1); // held on the last frame
    layer.reset(); // the pooled view's next owner starts from the rest pose
    expect(pelvis.position.distanceTo(new THREE.Vector3(0, 0.5, 0))).toBeLessThan(1e-9);
    expect(waist.position.distanceTo(new THREE.Vector3(0, 0.6, 0))).toBeLessThan(1e-9);
  });
});

describe('clip choice with memory (bossClips.js)', () => {
  const durations = { idle: 2, run: 0.4, walk: 1, cast: 1.1, stun: 1 };
  it('robots and walking bosses do not flip between idle and moving around the threshold', () => {
    const mem = {};
    let flips = 0, last = null;
    for (let i = 0; i < 120; i++) {
      const w = enemyClipWant({ type: 'robotLaser', state: 'chase', ai: {}, def: ENEMIES.robotLaser, speed: 0.6 + (i % 2 ? 0.05 : -0.05), durations, mem });
      if (last && w.clip !== last) flips++;
      last = w.clip;
    }
    expect(flips).toBe(0);
    expect(enemyClipWant({ type: 'robotLaser', state: 'chase', ai: {}, def: ENEMIES.robotLaser, speed: 0.8, durations, mem }).clip).toBe('run');
    expect(enemyClipWant({ type: 'robotLaser', state: 'chase', ai: {}, def: ENEMIES.robotLaser, speed: 0.5, durations, mem }).clip).toBe('run'); // still above the off threshold
    expect(enemyClipWant({ type: 'robotLaser', state: 'chase', ai: {}, def: ENEMIES.robotLaser, speed: 0.4, durations, mem }).clip).toBe('idle');
    const bm = {};
    const walk = (speed) => bossClipWant({ type: 'carMonster', action: 'chase', actionT: 1, speed, def: BOSSES.carMonster, durations, mem: bm }).clip;
    expect(walk(0.45)).toBe('idle'); expect(walk(0.55)).toBe('walk'); expect(walk(0.35)).toBe('walk'); expect(walk(0.25)).toBe('idle');
    // without memory the plain thresholds are unchanged
    expect(bossClipWant({ type: 'carMonster', action: 'chase', actionT: 1, speed: 0.45, def: BOSSES.carMonster, durations }).clip).toBe('walk');
  });
  it('stagger and stunned ask for a restart', () => {
    expect(enemyClipWant({ type: 'robotLaser', state: 'stagger', ai: {}, def: ENEMIES.robotLaser, durations })).toMatchObject({ clip: 'stun', restart: true });
    expect(bossClipWant({ type: 'moleMonster', action: 'stunned', actionT: 0.2, def: BOSSES.moleMonster, durations })).toMatchObject({ clip: 'stunned', restart: true });
  });
  it('a humanoid gun clip reaches its release frame when the aim ends and kicks on every shot', () => {
    const gun = ENEMIES.obama.gun, rel = castRelease('obama').cast;
    expect(burstClipTime({ aimT: gun.windup }, gun, rel)).toBeCloseTo(0, 9);
    expect(burstClipTime({ aimT: gun.windup / 2 }, gun, rel)).toBeCloseTo(rel / 2, 9);
    expect(burstClipTime({ aimT: 0, burstLeft: gun.burst, burstT: 0 }, gun, rel)).toBeCloseTo(rel, 9); // first shot leaves next tick
    expect(burstClipTime({ aimT: 0, burstLeft: gun.burst - 1, burstT: gun.burstGap }, gun, rel)).toBeCloseTo(rel, 9); // just fired
    expect(burstClipTime({ aimT: 0, burstLeft: gun.burst - 1, burstT: gun.burstGap / 2 }, gun, rel)).toBeCloseTo(rel + gun.burstGap / 2, 9);
    expect(burstClipTime({ aimT: 0, burstLeft: 0 }, gun, rel)).toBeNull();
    // against the real sim: on every tick a bullet appears the clip is on (or just past) its release frame
    const s = createGameState({ seed: 43 });
    run(s, 1, () => cmd({ actions: [{ type: 'startMode', mode: 'sandbox', tier: 1 }] }));
    s.enemies = [];
    const p = s.players[s.localPlayerId]; p.pos = { x: 0, y: 0, z: 0 }; p.prevPos = { ...p.pos };
    const e = createEnemy(s, 'obama', { pos: { x: 0, z: 14 } }); e.state = 'chase';
    let shots = 0, before = 0;
    for (let i = 0; i < 12 * 60; i++) {
      run(s, 1, () => cmd());
      const n = s.projectiles.filter((pr) => pr.ownerId === e.id).length;
      if (n > before) { shots++; const t = burstClipTime(e.ai, gun, rel); if (t !== null) expect(t).toBeCloseTo(rel, 6); }
      before = n;
    }
    expect(shots).toBeGreaterThan(2);
  });
  it('a humanoid melee clip is on its release frame on the hit tick and its recovery never crawls', () => {
    const d = ENEMIES.midget, rel = castRelease('midget').cast, dur = 1.033;
    expect(strikeClipTime(0, d.windup, d.active + d.recover, rel, dur)).toBe(0);
    expect(strikeClipTime(d.windup, d.windup, d.active + d.recover, rel, dur)).toBeCloseTo(rel, 9);
    const big = ENEMIES.bigObama, relBig = castRelease('obama').castBig;
    const slow = strikeClipTime(big.windup + 0.2, big.windup, big.recover, relBig, 1.3);
    expect(slow - relBig).toBeGreaterThanOrEqual(0.2 * 0.75 - 1e-9); // at least 75% speed through the recovery
    expect(strikeClipTime(big.windup + big.recover, big.windup, big.recover, relBig, 1.3)).toBe(1.3);
  });
});

describe('robot stride constants (bossClips.js)', () => {
  it('Shooter Bot run matches its clip: planted toe 1.341 units/s on a 0.9313 rest height', () => {
    expect(ENEMY_CLIPS.robotShooter.run).toBeCloseTo(1.3411 / 0.9313, 1); // 1.44 (was 1.564: feet 8.5% slow)
    expect(ENEMY_CLIPS.robotLaser.run).toBeCloseTo(2.0857 / 0.9785, 1); // 2.13, unchanged
    const def = ENEMIES.robotShooter, h = def.height;
    const w = enemyClipWant({ type: 'robotShooter', state: 'chase', ai: {}, def, speed: ENEMY_CLIPS.robotShooter.run * h, fitHeight: h, durations: { run: 0.6, idle: 4 } });
    expect(w).toMatchObject({ clip: 'run' });
    expect(w.rate).toBeCloseTo(1, 9); // moving at the clip's own speed: rate 1
  });
});

describe('a falling body stays in the world (animSelect.js, frame/creatureAnim.js)', () => {
  it('box: gap and push-out respect the box footprint, also when it is turned', () => {
    const out = {};
    expect(boxGap(3, 0, 0, 0, 1, 2)).toBeCloseTo(2, 9);
    expect(boxGap(0.5, 0, 0, 0, 1, 2)).toBeLessThan(0); // inside
    expect(boxGap(2, 3, 0, 0, 1, 2)).toBeCloseTo(Math.SQRT2, 9); // off a corner
    expect(outsideBox(3, 0, 0.5, 0, 0, 1, 2, 0, out)).toBe(false);
    expect(outsideBox(1.2, 0.3, 0.5, 0, 0, 1, 2, 0, out)).toBe(true);
    expect(out.x).toBeCloseTo(1.5, 9); expect(out.z).toBeCloseTo(0.3, 9); // out through the nearest face, sliding along it
    // the same wall turned a quarter: its long side now runs along x
    expect(boxGap(0, 3, 0, 0, 1, 2, Math.PI / 2)).toBeCloseTo(2, 9);
    expect(outsideBox(0.3, 1.2, 0.5, 0, 0, 1, 2, Math.PI / 2, out)).toBe(true);
    expect(out.z).toBeCloseTo(1.5, 6); expect(out.x).toBeCloseTo(0.3, 6);
    expect(boxGap(out.x, out.z, 0, 0, 1, 2, Math.PI / 2)).toBeCloseTo(0.5, 6);
  });
  // a view whose `defeat` drags the root bone 1.5 m along -Z of the view (a robot falling onto its back)
  const corpseRig = (x, z) => {
    const handlers = {}, env = { bus: { on: (n, fn) => { handlers[n] = fn; } } };
    mountCreatureAnim(env);
    const obj = new THREE.Group(), inner = new THREE.Group(), hips = new THREE.Bone();
    obj.position.set(x, 0, z); obj.add(inner); inner.add(hips);
    const ch = { model: 'x', root: inner, has: (k) => k === 'defeat', duration: () => 1, play() {}, seek() {}, setSpeed() {}, reset() {}, setTint() {}, groundSpeed: () => 0,
      update: (dt) => { hips.position.z = Math.max(-1.5, hips.position.z - 1.5 * dt); } };
    obj.userData = { char: ch, eyes: [] };
    const reg = createViewRegistry({ add() {}, remove() {} }), v = { obj };
    const die = (state) => {
      const e = { id: 1, dead: false, height: 2.2, scale: 1 };
      const tick = (list) => { for (const en of list) { const got = reg.sync(en.id, () => v, 'k'); if (!env.creatureDead(en, got)) { obj.scale.setScalar(1); obj.userData.am.sc = 1; } } reg.endFrame(); env.updateCorpses(state, 1 / 60); state.time += 1 / 60; };
      tick([e]); e.dead = true;
      for (let i = 0; i < 60; i++) tick(i < 2 ? [e] : []);
      obj.updateMatrixWorld(true);
      return hips.getWorldPosition(new THREE.Vector3());
    };
    return { obj, hips, die };
  };
  it('in the open the body falls where the clip puts it', () => {
    const r = corpseRig(0, 0), end = r.die({ time: 0, mode: 'waves' });
    expect(end.z).toBeCloseTo(-1.5 * (59 / 60), 1);
    expect(r.obj.position.z).toBe(0); // the view itself was not moved
  });
  it('against the arena rim the view is eased back so no bone ends past the rim less its margin', () => {
    const margin = 0.22 * 2.2;
    const start = -(ARENA_R - 0.5); // the sim holds a robot its own radius (0.5) inside the rim; it faces the centre
    const r = corpseRig(0, start);
    const end = r.die({ time: 0, mode: 'waves' });
    expect(Math.hypot(end.x, end.z)).toBeLessThanOrEqual(ARENA_R - margin + 1e-6);
    expect(r.obj.position.z).toBeGreaterThan(start + 1.4); // the view moved inward by about the clip's travel
    expect(Math.abs(r.obj.position.x)).toBeLessThan(1e-9); // straight back along the radius
    // a body already past the line when it died is brought in gradually, not in one step
    const r2 = corpseRig(0, -(ARENA_R + 1));
    const state = { time: 0, mode: 'waves' }, steps = [];
    const hook = r2.obj.position; let last = hook.z;
    const orig = r2.hips.updateMatrixWorld.bind(r2.hips);
    r2.hips.updateMatrixWorld = (f) => { orig(f); if (hook.z !== last) { steps.push(Math.abs(hook.z - last)); last = hook.z; } };
    const end2 = r2.die(state);
    expect(Math.hypot(end2.x, end2.z)).toBeLessThanOrEqual(ARENA_R - margin + 1e-6);
    expect(steps.length).toBeGreaterThan(20);
    expect(Math.max(...steps)).toBeLessThan(0.15); // ~3 m over a second, never a pop
  });
  it('in a campaign section the root keeps a body length from a wall, unless it died closer than that', () => {
    const level = (id) => ({ time: 0, mode: 'campaign', level: { id, section: getLevelRuntime(id).sections[0].id } });
    const st = level('L01');
    const sec = getLevelRuntime('L01').sectionById[st.level.section];
    const isWall = (g) => g.kind === 'box' && g.at[1] + g.size[1] / 2 >= 0.8 && g.at[1] - g.size[1] / 2 <= 1;
    const wall = sec.geometry.find((g) => isWall(g) && !g.yaw && g.size[0] > 2);
    expect(wall).toBeTruthy();
    // 1.2 m in front of the wall, back turned to it: the clip drags the root 1.5 m into it (the rig falls along -Z)
    const z0 = wall.at[2] + wall.size[2] / 2 + 1.2;
    const crowded = sec.geometry.some((g) => g !== wall && isWall(g) && boxGap(wall.at[0], z0, g.at[0], g.at[2], g.size[0] / 2, g.size[2] / 2, ((g.yaw || 0) * Math.PI) / 180) < 2.5);
    expect(crowded).toBe(false); // the shipped L01 corridor: one wall here, the other 21 m away
    const r = corpseRig(wall.at[0], z0), end = r.die(st);
    expect(boxGap(end.x, end.z, wall.at[0], wall.at[2], wall.size[0] / 2, wall.size[2] / 2)).toBeGreaterThanOrEqual(0.45 * 2.2 - 0.06); // a body length, as measured on the first frames
    expect(r.obj.position.z).toBeGreaterThan(z0 + 1); // the view backed off instead of the body entering the wall
    // died with its back already against the wall: it is not pushed away, but it does not sink further in either
    const r2 = corpseRig(wall.at[0], wall.at[2] + wall.size[2] / 2 + 0.3), end2 = r2.die(st);
    expect(boxGap(end2.x, end2.z, wall.at[0], wall.at[2], wall.size[0] / 2, wall.size[2] / 2)).toBeGreaterThan(0.2);
  });
});

describe('campaign duel bosses play their own clips (bossClips.js duelBossWant)', () => {
  const has = () => true, duration = (k) => ({ cast: 0.9, castBig: 1.3, victory: 1.87, jump: 0.57 })[k];
  const want = (atk, attack, extra = {}) => duelBossWant({ atk, every: 1.6, attack, model: 'sahil', has, duration, ...extra });
  it('every duel boss is a mega/humanoid entry with an attack timer the renderer can read', () => {
    expect(DUEL_BOSS_LIST.length).toBeGreaterThanOrEqual(6);
    for (const b of DUEL_BOSS_LIST) { expect(b.campaign).toBe(true); expect(b.attackEvery).toBeGreaterThan(DUEL.lead + 0.6); expect(b.attacks.every((a) => DUEL.attacks[a])).toBe(true); }
  });
  it('winds up a generic cast whose release lands on the tick the attack fires', () => {
    const rel = castRelease('sahil').cast;
    expect(want(1.0, null)).toBeNull(); // far from the next attack: locomotion
    expect(want(DUEL.lead + 0.01, null)).toBeNull();
    expect(want(DUEL.lead, null)).toMatchObject({ clip: 'cast' });
    expect(want(DUEL.lead, null).time).toBeCloseTo(rel - DUEL.lead, 9);
    expect(want(0.1, 'bolt').time).toBeCloseTo(rel - 0.1, 9);
    expect(want(0, null).time).toBeCloseTo(rel, 9);
    expect(want(undefined, null)).toBeNull(); // before the first sim tick
  });
  it('follows through with the clip of the attack that came out, starting on its release frame', () => {
    const r = castRelease('sahil');
    expect(want(1.6, 'bolt')).toMatchObject({ clip: 'cast' }); // the timer was just reset: the attack tick
    expect(want(1.6, 'bolt').time).toBeCloseTo(r.cast, 9);
    expect(want(1.4, 'blast')).toMatchObject({ clip: 'castBig' });
    expect(want(1.4, 'blast').time).toBeCloseTo(r.castBig + 0.2, 9);
    expect(want(1.5, 'rugSlam').clip).toBe('castBig');
    expect(want(1.3, 'summon')).toMatchObject({ clip: 'victory' });
    expect(want(1.3, 'summon').time).toBeCloseTo(0.3, 9);
    expect(want(1.6 - DUEL.follow.cast - 0.01, 'bolt')).toBeNull(); // follow-through over: back to locomotion
    expect(want(1.5, 'fly', { has: (k) => k !== 'jump' }).clip).toBe('cast'); // midget stage 3 has no jump
  });
  it('matches the real sim: the cast is on its release frame on the tick bossAttack is emitted', () => {
    const s = createGameState({ seed: 5 });
    run(s, 1, () => cmd({ actions: [{ type: 'startMode', mode: 'campaign', level: 'L02', tier: 1 }] }));
    expect(s.level).toBeTruthy();
    const p = s.players[s.localPlayerId];
    s.tuning.godMode = true;
    const boss = createBoss(s, 'sahil', { pos: { x: p.pos.x, z: p.pos.z - 12 } }); // campaignPost ticks any duel boss in the state
    const def = BOSSES.sahil, rel = castRelease(def.model).cast;
    expect(boss.boss.action.id).toBe('intro');
    let seen = 0;
    for (let i = 0; i < 8 * 60; i++) {
      const before = boss.ai.atk;
      const evs = run(s, 1, () => cmd());
      const ev = evs.find((x) => x.type === 'bossAttack' && x.id === boss.id);
      if (!ev) continue;
      seen++;
      // the frame before: the generic windup is one tick short of its release
      expect(duelBossWant({ atk: before, every: def.attackEvery, attack: null, model: def.model, has, duration }).time).toBeCloseTo(rel - before, 9);
      expect(before).toBeLessThan(1 / 60 + 1e-9);
      // the attack tick: the timer is back at attackEvery and the follow-through starts on the release frame
      expect(boss.ai.atk).toBeCloseTo(def.attackEvery, 9);
      const w = duelBossWant({ atk: boss.ai.atk, every: def.attackEvery, attack: ev.attack, model: def.model, has, duration });
      expect(w).not.toBeNull();
      expect(DUEL.attacks[ev.attack]).toBe(w.clip);
    }
    expect(seen).toBeGreaterThanOrEqual(3);
    expect(boss.boss.action.id).toBe('intro'); // the sim never moves the action machine for these bosses
  });
});

describe('enemy death is drawn by the renderer (frame/creatureAnim.js)', () => {
  // a view as present.js sees it: a THREE group with the character API the death code uses
  const fakeChar = (clips) => {
    const calls = [];
    return { calls, model: 'obama', has: (k) => clips.includes(k), duration: () => 3.033, play: (k, o) => calls.push([k, o]), seek() {}, setSpeed() {}, update: () => calls.push(['update']),
      reset: () => calls.push(['reset']), setTint() {}, groundSpeed: () => 0, root: new THREE.Group() };
  };
  const setup = () => {
    const handlers = {};
    const env = { bus: { on: (name, fn) => { handlers[name] = fn; } } };
    mountCreatureAnim(env);
    const scene = { add() {}, remove() {} };
    const reg = createViewRegistry(scene);
    return { env, handlers, reg };
  };
  const view = (ch) => { const obj = new THREE.Group(); obj.userData = { char: ch, eyes: [], deathHide: [new THREE.Group()] }; return { obj }; };
  const frame = (ctx, state, list, v, dt = 1 / 60) => {
    for (const e of list) {
      const got = ctx.reg.sync(e.id, () => v, 'k');
      if (ctx.env.creatureDead(e, got)) continue;
      got.obj.scale.setScalar(1); got.obj.userData.am.sc = 1;
    }
    ctx.reg.endFrame();
    ctx.env.updateCorpses(state, dt);
    state.time += dt;
  };

  it('plays defeat once, keeps the body after the sim removed the enemy, then shrinks it out', () => {
    const ctx = setup(), ch = fakeChar(['idle', 'run', 'defeat']), v = view(ch), state = { time: 0 };
    const e = { id: 7, dead: false };
    frame(ctx, state, [e], v);
    expect(v.obj.scale.x).toBe(1);
    e.dead = true;
    frame(ctx, state, [e], v); // first dead tick
    const defeat = ch.calls.filter((c) => c[0] === 'defeat');
    expect(defeat.length).toBe(1);
    expect(defeat[0][1]).toMatchObject({ once: true, restart: true });
    expect(defeat[0][1].speed * DEATH.enemy.collapse).toBeCloseTo(3.033, 6); // the 3 s clip ends inside the window
    expect(v.obj.userData.deathHide[0].visible).toBe(false); // crown / shield / propeller do not float over the body
    frame(ctx, state, [e], v); // second dead tick
    let frames = 0;
    while (v.obj.visible && frames < 600) { frame(ctx, state, [], v); frames++; if (frames === 30) expect(v.obj.scale.x).toBe(1); } // gone from the state, still drawn full size
    const seconds = (frames + 2) / 60;
    expect(seconds).toBeGreaterThan(DEATH.enemy.collapse + DEATH.enemy.out - 0.05);
    expect(seconds).toBeLessThan(DEATH.enemy.collapse + DEATH.enemy.out + 0.1);
    expect(ch.calls.filter((c) => c[0] === 'defeat').length).toBe(1); // never restarted
    expect(v.obj.scale.x).toBeLessThan(0.05);
  });
  it('an enemy that left the state between two frames still dies on screen (the kill event)', () => {
    const ctx = setup(), ch = fakeChar(['idle', 'defeat']), v = view(ch), state = { time: 0 };
    const e = { id: 9, dead: false };
    frame(ctx, state, [e], v);
    ctx.handlers.kill({ victimId: 9 });
    frame(ctx, state, [], v); // never seen with dead = true
    expect(ch.calls.some((c) => c[0] === 'defeat')).toBe(true);
    expect(v.obj.visible).toBe(true);
    // one that merely disappears (cleared, level restart) is not given a death
    const ctx2 = setup(), ch2 = fakeChar(['idle', 'defeat']), v2 = view(ch2);
    frame(ctx2, state, [{ id: 3, dead: false }], v2);
    frame(ctx2, state, [], v2);
    expect(ch2.calls.some((c) => c[0] === 'defeat')).toBe(false);
    expect(v2.obj.visible).toBe(false);
  });
  it('a model without a defeat clip vanishes as before, and so does a boss that fled', () => {
    for (const [clips, extra] of [[['idle', 'run'], {}], [['idle', 'defeat'], { fled: true }]]) {
      const ctx = setup(), ch = fakeChar(clips), v = view(ch), state = { time: 0 };
      const e = { id: 4, dead: false, ...extra };
      frame(ctx, state, [e], v);
      e.dead = true;
      frame(ctx, state, [e], v);
      expect(v.obj.scale.x).toBeCloseTo(0.01, 9);
      expect(ch.calls.some((c) => c[0] === 'defeat')).toBe(false);
      frame(ctx, state, [], v);
      expect(v.obj.visible).toBe(false); // released at once: no body lingers
    }
  });
  it('clip-layer characters use their one-shot defeat clip at explicit time when the file has one', () => {
    const ctx = setup(), ch = fakeChar([]), v = view(ch), state = { time: 0 };
    const wants = [];
    v.obj.userData.clips = { has: (n) => n === 'defeat', durations: { defeat: 1 }, apply: (dt, w) => { wants.push({ ...w }); return 1; }, reset() {} };
    v.obj.userData.clipsOnly = true;
    const e = { id: 5, dead: false };
    frame(ctx, state, [e], v);
    e.dead = true;
    for (let i = 0; i < 30; i++) frame(ctx, state, i < 2 ? [e] : [], v);
    expect(wants.length).toBe(30);
    expect(wants.every((w) => w.clip === 'defeat')).toBe(true);
    expect(wants[0].time).toBeCloseTo(deathClipTime(1 / 60, DEATH.enemy.collapse, 1), 6);
    expect(wants[29].time).toBeCloseTo(deathClipTime(30 / 60, DEATH.enemy.collapse, 1), 6);
    for (let i = 1; i < wants.length; i++) expect(wants[i].time - wants[i - 1].time).toBeCloseTo(1 / 60, 6); // authored speed
    // today's files have no defeat: fall back to vanishing
    const ctx2 = setup(), v2 = view(fakeChar([]));
    v2.obj.userData.clips = { has: () => false, durations: {}, apply: () => 0, reset() {} };
    const e2 = { id: 6, dead: false };
    frame(ctx2, state, [e2], v2);
    e2.dead = true;
    frame(ctx2, state, [e2], v2);
    expect(v2.obj.scale.x).toBeCloseTo(0.01, 9);
  });
  it('a pooled view handed to the next enemy starts clean', () => {
    const ctx = setup(), ch = fakeChar(['idle', 'defeat']), v = view(ch), state = { time: 0 };
    const e = { id: 1, dead: false };
    frame(ctx, state, [e], v);
    e.dead = true;
    for (let i = 0; i < 120; i++) frame(ctx, state, i < 2 ? [e] : [], v);
    expect(v.obj.visible).toBe(false); // back in the pool
    const resets = ch.calls.filter((c) => c[0] === 'reset').length;
    frame(ctx, state, [{ id: 2, dead: false }], v); // same view (same key), new enemy
    expect(v.obj.visible).toBe(true);
    expect(ch.calls.filter((c) => c[0] === 'reset').length).toBe(resets + 1);
    expect(v.obj.userData.deathHide[0].visible).toBe(true);
    expect(v.obj.userData.am).toMatchObject({ eid: 2, dead: false, dying: false });
  });
});

describe('Free 1v1 bodies (pvp/bodyAnim.js)', () => {
  it('idle / walk / run from ground speed, with hysteresis on both thresholds', () => {
    const mem = {};
    expect(gaitFor(mem, 0)).toBe('idle');
    expect(gaitFor(mem, 0.5)).toBe('idle'); // not yet over moveOn
    expect(gaitFor(mem, 2)).toBe('walk');
    expect(gaitFor(mem, 0.4)).toBe('walk'); // still over moveOff
    expect(gaitFor(mem, 4.0)).toBe('walk');
    expect(gaitFor(mem, TUNING.walkSpeed)).toBe('run');
    expect(gaitFor(mem, 4.0)).toBe('run'); // between runOff and runOn: stays
    expect(gaitFor(mem, 3.0)).toBe('walk');
    expect(gaitFor(mem, 0.1)).toBe('idle');
    let flips = 0, last = gaitFor(mem, 4);
    for (let i = 0; i < 100; i++) { const g = gaitFor(mem, (GAIT.runOn + GAIT.runOff) / 2 + (i % 2 ? 0.3 : -0.3)); if (g !== last) flips++; last = g; }
    expect(flips).toBe(0);
    expect(gaitFor({}, 9, false)).toBe('walk'); // a file without a run clip
  });
  it('the jump pose follows the height: take-off, apex in the middle, landing', () => {
    const apex = (TUNING.jumpVel * TUNING.jumpVel) / (2 * TUNING.gravity);
    expect(jumpPhase(0, true, apex)).toBe(0);
    expect(jumpPhase(apex, true, apex)).toBeCloseTo(0.5, 9);
    expect(jumpPhase(apex, false, apex)).toBeCloseTo(0.5, 9);
    expect(jumpPhase(0, false, apex)).toBe(1);
    expect(jumpPhase(apex * 0.75, true, apex)).toBeCloseTo(0.25, 9); // 75% of the height is reached in half the rise
    let prev = -1; // monotonic through a whole ballistic jump
    for (let t = 0; t <= 2 * TUNING.jumpVel / TUNING.gravity; t += 0.01) {
      const y = Math.max(0, TUNING.jumpVel * t - 0.5 * TUNING.gravity * t * t), ph = jumpPhase(y, TUNING.jumpVel - TUNING.gravity * t > 0, apex);
      expect(ph).toBeGreaterThanOrEqual(prev - 1e-9); prev = ph;
    }
  });
  it('a seat animates from its drawn positions: stride matched, phase kept across walk ↔ run, a respawn is not a sprint', () => {
    const r = rig();
    const clip = (name, dur, gs) => { const c = r.swing(name, dur); if (gs) c.groundSpeed = gs; return c; };
    const unit = 1.8 / 0.977; // metres per model unit for the 1.8 m tall seat
    const a = createBodyAnimator(r.root, { idle: clip('idle', 3), walk: clip('walk', 0.733, 1.5), run: clip('run', 0.533, 2.9688) }, unit);
    const p = { x: 0, y: 0, z: 0 }, dt = 1 / 60;
    const move = (speed, seconds) => { for (let i = 0; i < seconds * 60; i++) { p.z -= speed * dt; a.update(p, dt); } };
    move(0, 0.5);
    expect(a.current()).toBe('idle');
    move(3, 1);
    expect(a.current()).toBe('walk');
    expect(a.rate()).toBeCloseTo(3 / (1.5 * unit), 1); // feet keep up with the ground
    const phase = a.time('walk') / 0.733;
    move(TUNING.sprintSpeed, 1 / 60);
    for (let i = 0; i < 20 && a.current() !== 'run'; i++) move(TUNING.sprintSpeed, 1 / 60);
    expect(a.current()).toBe('run');
    expect(Math.abs(a.time('run') / 0.533 - phase)).toBeLessThan(0.5); // started mid-stride, not from 0...
    expect(a.time('run')).toBeGreaterThan(0);
    move(TUNING.sprintSpeed, 1);
    expect(a.rate()).toBeCloseTo(TUNING.sprintSpeed / (2.9688 * unit), 1);
    p.x += 30; a.update(p, dt); // respawn across the arena
    expect(a.state.speed).toBe(0);
    move(0, 0.5);
    expect(a.current()).toBe('idle');
    // airborne without a jump clip: nothing breaks, it keeps its ground clip
    p.y = 1; a.update(p, dt);
    expect(a.current()).toBe('idle');
    a.dispose();
  });
  it('scrubs the jump clip while a seat is in the air', () => {
    const r = rig();
    const a = createBodyAnimator(r.root, { idle: r.swing('idle', 3), walk: r.swing('walk', 0.7), run: r.swing('run', 0.5), jump: r.hold('jump', 0.6, 80, 'Leg') }, 1);
    const apex = (TUNING.jumpVel * TUNING.jumpVel) / (2 * TUNING.gravity);
    const p = { x: 0, y: 0, z: 0 };
    a.update(p, 1 / 60);
    p.y = apex * 0.75; a.update(p, 1 / 60); // rising
    expect(a.current()).toBe('jump');
    // the clip's air span is 15% (take-off) .. 50% (apex) .. 85% (fall); height scrubs inside it
    expect(JUMP_AIR).toEqual({ from: 0.15, to: 0.85 });
    const at = (phase) => (0.15 + 0.7 * phase) * 0.6;
    expect(a.time('jump')).toBeCloseTo(at(0.25), 6);
    p.y = apex; a.update(p, 1 / 60);
    expect(a.time('jump')).toBeCloseTo(0.5 * 0.6, 6); // apex pose at the apex
    p.y = apex * 0.75; a.update(p, 1 / 60); // falling
    expect(a.time('jump')).toBeCloseTo(at(0.75), 6);
    p.y = 0.1; a.update(p, 1 / 60); // about to land: never past the fall pose into the landing frames
    expect(a.time('jump')).toBeLessThanOrEqual(0.85 * 0.6 + 1e-9);
    expect(a.time('jump')).toBeGreaterThan(0.8 * 0.6);
    p.y = 0; a.update(p, 1 / 60);
    expect(a.current()).toBe('idle');
  });
});
