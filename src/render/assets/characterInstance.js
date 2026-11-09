import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { CHARACTER_MODELS } from '../../data/stages.js';
import { createClipBlender } from './clipBlender.js';

const CLIP = { idle: 'idle', run: 'run', cast: 'cast', castBig: 'cast_big', hit: 'hit', defeat: 'defeat', stun: 'stun', jump: 'jump', victory: 'victory',
  strafeL: 'strafe_l', strafeR: 'strafe_r', runBack: 'run_back' };
// Loops that share a step cycle: switching between them keeps the step phase (and the smoothed rate).
const LOCO = { run: 1, strafeL: 1, strafeR: 1, runBack: 1 };
// Loops that simply carry on when asked for again while still fading out; every other clip restarts from 0.
const CONTINUES = { idle: 1, ...LOCO };

/**
 * An animated character: { root, play(key, opts), setSpeed(rate), seek(time), update(dt), reset(), setTint(), fitTo(height) }.
 * Materials are cloned per instance so hit flashes don't light up every copy. Playback and blending: clipBlender.js.
 */
export function instantiateCharacter(model, stage, fitHeight, control) {
  const path = CHARACTER_MODELS[model][stage - 1];
  const t = control.result(path);
  if (!t || !t.root) return null;
  control.retain(path);
  const inner = cloneSkinned(t.root);
  const mats = [];
  inner.traverse((o) => {
    if (o.isMesh && o.material) {
      o.material = o.material.clone();
      o.material.userData.characterClone = true;
      if (o.material.emissive) mats.push(o.material);
    }
  });
  const root = new THREE.Group();
  root.add(inner);
  let fitScale = 1;
  const fit = (h) => { fitScale = h / t.height; inner.scale.setScalar(fitScale); inner.position.y = -t.minY * fitScale; };
  fit(fitHeight);
  const mixer = new THREE.AnimationMixer(inner);
  const byKey = {};
  for (const [k, name] of Object.entries(CLIP)) {
    byKey[k] = t.clips.find((c) => c.name.toLowerCase() === name) || t.clips.find((c) => c.name.toLowerCase().includes(name));
  }
  const blend = createClipBlender(mixer, byKey, { loco: LOCO, continues: CONTINUES });
  let flash = -1, released = false;

  return {
    root, model, stage, path,
    clips: t.clips, // raw clips, for layers that drive them directly (clipLayer.js)
    has: blend.has, duration: blend.duration, current: blend.current, weight: blend.weight,
    /** Ground speed (m/s at this instance's fitted size, before the view's own scale) the clip was authored for; 0 = unknown. */
    groundSpeed: (k) => { const c = blend.clip(k); return c && c.groundSpeed ? c.groundSpeed * fitScale : 0; },
    play: blend.play, setSpeed: blend.setSpeed, seek: blend.seek, update: blend.update,
    /** Back to a fresh idle with no fades in flight and the bind pose restored (a pooled view handed to a new enemy). */
    reset() { blend.stop(); blend.play('idle'); },
    setFlash(v) {
      if (v === flash) return;
      flash = v;
      for (const m of mats) { m.emissive.setRGB(v, v, v); m.emissiveIntensity = 1; }
    },
    setTint(r, g, b) { for (const m of mats) m.emissive.setRGB(r, g, b); flash = -1; },
    fitTo: fit,
    dispose() {
      if (released) return;
      released = true;
      mixer.stopAllAction();
      for (const m of mats) m.dispose();
      control.release(path);
    },
  };
}
