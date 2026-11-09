// Plays authored animation clips on a procedurally posed skeleton, with inertialized transitions.
// Each frame, after the procedural rig has posed the bones, apply(dt, want) picks the target pose — the wanted
// clip sampled at an explicit time (or advancing by `rate`), or the procedural pose when no clip is wanted — and
// shows it. Whenever the target source changes (procedural → clip, clip → clip, clip → procedural) the per-bone
// offset between the last shown pose and the new target is recorded and decays to zero with a critically damped
// spring (inertialization: Bollo, GDC 2018; Holden, "Spring-It-On"). Because the offset is fixed at the switch
// and only shrinks, a transition can never flip direction mid-way, even between poses ~180° apart (arms overhead
// vs. down) while the procedural pose keeps moving underneath — which a plain per-frame slerp blend does.
//
// Tracks are evaluated directly with their keyframe interpolants rather than through THREE.AnimationMixer: the
// mixer only writes a bone when its own blended value changed since its last update, so on any frame where a
// clip holds still the bone would silently keep the procedural pose instead.
import * as THREE from 'three';
import { springTo, spring } from './anim.js';
import { smoothRate } from './animSelect.js';

const RATE_HALF_LIFE = 0.09; // s: a rate-driven clip eases to a new playback rate instead of jumping to it

const _o = new THREE.Quaternion(), _inv = new THREE.Quaternion(), _p = new THREE.Vector3();
const IDENTITY = new THREE.Quaternion();

export function createClipLayer(ch, { blendHalfLife = 0.1 } = {}) {
  const clips = ch.clips || [];
  if (!clips.length) return null;
  const byName = {};
  ch.root.traverse((o) => { if (o.isBone) byName[o.name] = o; });
  const bones = [], index = new Map();
  const boneIdx = (name) => {
    if (!index.has(name)) { index.set(name, bones.length); bones.push(byName[name]); }
    return index.get(name);
  };
  const acts = {};
  for (const clip of clips) {
    const rot = [], pos = [];
    for (const tr of clip.tracks) {
      const dot = tr.name.lastIndexOf('.');
      const bone = tr.name.slice(0, dot), prop = tr.name.slice(dot + 1);
      if (!byName[bone]) continue;
      if (prop === 'quaternion') rot.push([boneIdx(bone), tr.createInterpolant()]);
      else if (prop === 'position') pos.push([boneIdx(bone), tr.createInterpolant()]);
    }
    acts[clip.name] = { rot, pos, time: 0, dur: clip.duration };
  }
  const n = bones.length;
  const tgtQ = Array.from({ length: n }, () => new THREE.Quaternion()), tgtP = Array.from({ length: n }, () => new THREE.Vector3());
  const outQ = Array.from({ length: n }, () => new THREE.Quaternion()), outP = Array.from({ length: n }, () => new THREE.Vector3());
  const offQ = Array.from({ length: n }, () => new THREE.Quaternion()), offP = Array.from({ length: n }, () => new THREE.Vector3());
  const hasQ = new Uint8Array(n), hasP = new Uint8Array(n);
  const restQ = bones.map((b) => b.quaternion.clone()), restP = bones.map((b) => b.position.clone()); // the pose it was built in
  const decay = spring(), clipW = spring();
  const durations = Object.fromEntries(Object.entries(acts).map(([k, v]) => [k, v.dur]));
  const state = { weight: 0, clip: null, time: 0, settle: 0 }; // for debugging/inspection
  let mode = null, hl = blendHalfLife, shown = false;
  let rate = 1, rateDriven = false, snap = false;

  return {
    state,
    durations,
    has: (name) => !!acts[name],
    /**
     * Forget everything in flight and put the bones back in their rest pose (a pooled view handed to a new enemy,
     * possibly straight from its last owner's death pose): the next pose is shown without a blend.
     */
    reset() {
      mode = null; shown = false; snap = true; rate = 1; rateDriven = false;
      decay.x = decay.v = 0; clipW.x = clipW.v = 0;
      for (const k in acts) acts[k].time = 0;
      for (let i = 0; i < n; i++) { bones[i].quaternion.copy(restQ[i]); bones[i].position.copy(restP[i]); }
    },
    /**
     * want = { clip, time?, rate?, restart?, blend? (half-life s) } or null. `time` shows that exact clip time;
     * otherwise the clip advances by `rate` (eased toward it), resuming where it last was unless `restart` is set,
     * which starts it from 0 whenever it takes over (reaction clips). Returns how much a clip drives the pose (0..1).
     */
    apply(dt, want) {
      const live = want && acts[want.clip] ? want : null;
      const next = live ? live.clip : null;
      if (live) {
        const s = acts[next];
        if (live.time != null) { s.time = Math.min(s.dur, Math.max(0, live.time)); rateDriven = false; }
        else {
          const goal = live.rate ?? 1;
          rate = rateDriven ? smoothRate(rate, goal, RATE_HALF_LIFE, dt) : goal;
          rateDriven = true;
          if (next !== mode && live.restart) s.time = 0;
          else s.time = (s.time + dt * rate) % s.dur;
        }
      } else rateDriven = false;
      // procedural is fully in charge and settled: leave the bones alone
      if (!next && !mode && decay.x < 1e-3) { shown = false; snap = false; state.weight = springTo(clipW, 0, hl, dt); state.clip = null; return state.weight; }

      // target pose: the clip's tracks where it has them, the procedural pose (already on the bones) elsewhere
      hasQ.fill(0); hasP.fill(0);
      if (next) {
        const s = acts[next];
        for (const [i, it] of s.rot) { const v = it.evaluate(s.time); tgtQ[i].set(v[0], v[1], v[2], v[3]); hasQ[i] = 1; }
        for (const [i, it] of s.pos) { const v = it.evaluate(s.time); tgtP[i].set(v[0], v[1], v[2]); hasP[i] = 1; }
      }
      for (let i = 0; i < n; i++) {
        if (!hasQ[i]) tgtQ[i].copy(bones[i].quaternion);
        if (!hasP[i]) tgtP[i].copy(bones[i].position);
      }

      // source changed: remember where the pose was (last shown, or the procedural pose on the bones now) as an
      // offset from the new target, then let it decay
      if (next !== mode) {
        if (live) hl = live.blend ?? blendHalfLife;
        for (let i = 0; i < n; i++) {
          const fromQ = shown ? outQ[i] : bones[i].quaternion, fromP = shown ? outP[i] : bones[i].position;
          _inv.copy(tgtQ[i]).invert();
          offQ[i].copy(fromQ).multiply(_inv); // from = off * target
          if (offQ[i].w < 0) offQ[i].set(-offQ[i].x, -offQ[i].y, -offQ[i].z, -offQ[i].w); // the short way back
          offP[i].copy(fromP).sub(tgtP[i]);
        }
        decay.x = snap ? 0 : 1; decay.v = 0;
        if (snap) { clipW.x = next ? 1 : 0; clipW.v = 0; }
        mode = next;
      }
      snap = false;
      const k = Math.max(0, springTo(decay, 0, hl, dt));
      for (let i = 0; i < n; i++) {
        const b = bones[i];
        _o.copy(IDENTITY).slerp(offQ[i], k);
        b.quaternion.copy(_o.multiply(tgtQ[i]));
        _p.copy(offP[i]).multiplyScalar(k);
        b.position.copy(tgtP[i]).add(_p);
        outQ[i].copy(b.quaternion); outP[i].copy(b.position);
      }
      shown = true;
      const W = springTo(clipW, mode ? 1 : 0, hl, dt);
      state.weight = W; state.clip = mode; state.time = mode ? acts[mode].time : 0; state.settle = k;
      return W;
    },
  };
}
