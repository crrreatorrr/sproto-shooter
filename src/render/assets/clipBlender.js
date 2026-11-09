// Clip playback on a THREE.AnimationMixer with blends that survive being interrupted.
//
// AnimationAction.crossFadeTo schedules a fresh 1→0 / 0→1 ramp every time, so a fade that is cut short by the next
// request snaps to full weight first and pops. Here every clip still on screen keeps a weight that walks toward 1
// (the current clip) or 0 (the others) and the weights are normalised each frame: an interrupted fade simply carries
// on from the weights it had. Playback rates ease toward their goal, and loops that share a step cycle (`loco`)
// keep their step phase when one replaces another.
import * as THREE from 'three';
import { smoothRate } from '../animSelect.js';

const RATE_HALF_LIFE = 0.09; // s
const NONE = Object.freeze({});
const ease = (w) => w * w * (3 - 2 * w);

/**
 * clips: { key: AnimationClip }. loco: keys of loops that share a step cycle. continues: keys of loops that carry on
 * from where they are when asked for again while still fading out (every other clip restarts from 0).
 */
export function createClipBlender(mixer, clips, { loco = NONE, continues = NONE } = {}) {
  const tracks = {}; // key -> { key, action, clip, w, rate, goal, live }
  for (const k in clips) if (clips[k]) tracks[k] = { key: k, action: mixer.clipAction(clips[k]), clip: clips[k], w: 0, rate: 1, goal: 1, live: false };
  const live = []; // tracks with weight on screen
  let cur = null, fade = 0.15;

  function start(tr, once, from, sync, speed) {
    const a = tr.action;
    a.reset();
    a.setLoop(once ? THREE.LoopOnce : THREE.LoopRepeat, Infinity);
    a.clampWhenFinished = once;
    const inStep = sync && from && loco[from.key] && loco[tr.key];
    if (inStep) a.time = (from.action.time / from.clip.duration) * tr.clip.duration; // same point in the step cycle
    tr.rate = inStep ? from.rate : speed;
    a.timeScale = tr.rate;
    a.play();
    if (!tr.live) { tr.live = true; tr.w = 0; live.push(tr); }
  }

  return {
    has: (k) => !!tracks[k],
    duration: (k) => (tracks[k] ? tracks[k].clip.duration : 0),
    clip: (k) => (tracks[k] ? tracks[k].clip : null),
    current: () => (cur ? cur.key : null),
    /** Weight (0..1, before normalising) and clip time of a key: for tests and debugging. */
    weight: (k) => (tracks[k] && tracks[k].live ? tracks[k].w : 0),
    time: (k) => (tracks[k] ? tracks[k].action.time : 0),
    rate: () => (cur ? cur.rate : 0),
    /**
     * Make `k` the current clip (falls back to 'idle' when the model has no such clip). opts: fade (s), once (play
     * to the end and hold), speed (playback rate goal), restart (from 0 even if already current), sync (keep the
     * step phase when both clips are `loco` loops). Asking for the current clip again only updates its rate goal.
     */
    play(k, opts = NONE) {
      const tr = tracks[k] || tracks.idle;
      if (!tr) return;
      const speed = opts.speed ?? 1;
      tr.goal = speed;
      if (cur === tr && !opts.restart) return;
      fade = opts.fade ?? 0.15;
      if (opts.restart || !tr.live || !continues[tr.key]) start(tr, !!opts.once, cur, !!opts.sync, speed);
      cur = tr;
    },
    /** Playback rate goal of the current clip; the rate itself eases toward it in update(). */
    setSpeed(s) { if (cur) cur.goal = s; },
    /** Hold the current clip at an explicit time (attacks pinned to sim timers); it stops advancing by itself. */
    seek(time) {
      if (!cur) return;
      cur.goal = cur.rate = 0;
      cur.action.timeScale = 0;
      cur.action.paused = false;
      cur.action.time = Math.min(cur.clip.duration - 1e-4, Math.max(0, time)); // just short of the end: a loop would wrap to 0
    },
    update(dt) {
      const step = fade > 0 ? dt / fade : 1;
      let sum = 0;
      for (let i = live.length - 1; i >= 0; i--) {
        const tr = live[i];
        tr.w = tr === cur ? Math.min(1, tr.w + step) : Math.max(0, tr.w - step);
        if (tr.w <= 0 && tr !== cur) { tr.action.stop(); tr.live = false; live[i] = live[live.length - 1]; live.pop(); continue; }
        sum += ease(tr.w);
      }
      for (let i = 0; i < live.length; i++) live[i].action.weight = sum > 0 ? ease(live[i].w) / sum : 1;
      if (cur && cur.rate !== cur.goal) {
        cur.rate = smoothRate(cur.rate, cur.goal, RATE_HALF_LIFE, dt);
        if (Math.abs(cur.rate - cur.goal) < 1e-3) cur.rate = cur.goal;
        cur.action.timeScale = cur.rate;
      }
      mixer.update(dt);
    },
    /** Nothing playing, no fades in flight, bind pose restored. */
    stop() {
      mixer.stopAllAction();
      for (const tr of live) { tr.live = false; tr.w = 0; }
      live.length = 0;
      cur = null;
    },
  };
}
