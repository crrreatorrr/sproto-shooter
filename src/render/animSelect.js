// Small pure decisions the character animation paths share (no three.js, no state of their own): thresholds with
// hysteresis, which locomotion clip fits the direction of travel, playback-rate smoothing and the death timeline.
// Callers keep the memory (one small object per view) and pass it back in, so every function here is unit-testable.

const TAU = Math.PI * 2;
const wrap = (a) => a - TAU * Math.round(a / TAU);
const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);

/** Schmitt trigger: off → on above `on`, on → off below `off` (off < on), so a value near one threshold cannot flicker. */
export const latch = (was, value, on, off) => (was ? value > off : value > on);

/** Frame-rate independent approach of `cur` toward `goal`: half the remaining distance every `halfLife` seconds. */
export function smoothRate(cur, goal, halfLife, dt) {
  if (!(halfLife > 0) || !(dt > 0)) return dt > 0 ? goal : cur;
  return cur + (goal - cur) * (1 - Math.exp((-Math.LN2 * dt) / halfLife));
}

/** A value kept true for `hold` seconds after its input goes false (a firing flag that drops for a frame or two). */
export function holdTrue(timer, on, hold, dt) { return on ? hold : Math.max(0, timer - dt); }

// ---- direction of travel in the character's own frame (sim convention: forward = (-sin yaw, -cos yaw)) ----
export const velForward = (vx, vz, yaw) => -vx * Math.sin(yaw) - vz * Math.cos(yaw);
/** + = toward the character's own right hand. */
export const velRight = (vx, vz, yaw) => vx * Math.cos(yaw) - vz * Math.sin(yaw);

const SECTOR_CENTER = { fwd: 0, right: Math.PI / 2, back: Math.PI, left: -Math.PI / 2 };
/** Extra angle (rad) the direction must pass a sector edge by before the sector changes. */
export const SECTOR_MARGIN = 0.26; // 15°

/**
 * Which quarter the character is travelling in relative to where it faces: 'fwd' | 'right' | 'back' | 'left'.
 * `prev` (the last answer) is kept until the direction is SECTOR_MARGIN past its 45° edge.
 */
export function locoSector(prev, fwd, right, margin = SECTOR_MARGIN) {
  const a = Math.atan2(right, fwd);
  if (prev && Math.abs(wrap(a - SECTOR_CENTER[prev])) < Math.PI / 4 + margin) return prev;
  const m = Math.abs(a);
  return m <= Math.PI / 4 ? 'fwd' : m >= (3 * Math.PI) / 4 ? 'back' : a > 0 ? 'right' : 'left';
}

const SECTOR_CLIP = { fwd: 'run', right: 'strafeR', left: 'strafeL', back: 'runBack' };
/** The locomotion clip for a sector, or plain 'run' when the model does not ship that clip. `has(key)` → boolean. */
export function locoClip(sector, has) {
  const k = SECTOR_CLIP[sector] || 'run';
  return k !== 'run' && has(k) ? k : 'run';
}

/**
 * Playback rate that matches a looping clip's stride to the ground speed. clipSpeed = the clip's own ground speed
 * at this instance's size (0/unknown → `fallbackSpeed`, the speed the clip looks right at); clamped so a clip never
 * crawls or blurs.
 */
export function strideRate(speed, clipSpeed, fallbackSpeed, min = 0.6, max = 2.2) {
  const ref = clipSpeed > 0 ? clipSpeed : fallbackSpeed;
  return Math.min(max, Math.max(min, speed / Math.max(1e-3, ref)));
}

// ---- death ----
/**
 * A dying character collapses for `collapse` seconds (its `defeat` clip, played once and held on its last frame),
 * then shrinks into the floor for `out` seconds and is gone. The sim removes a dead enemy after two ticks, so the
 * renderer keeps the body. The 1.0 s one-shot `defeat` clips play at their authored speed; a longer clip (the
 * Sproto Duel rigs' 3 s defeat) is squeezed so that it still ends inside the collapse.
 */
export const DEATH = { enemy: { collapse: 1.0, out: 0.25 }, boss: { collapse: 1.5, out: 0.4 } };
/** Playback rate of a `defeat` clip: its own speed when it fits in the collapse, faster when it is longer. */
export const deathRate = (clipDuration, collapse) => Math.max(1, clipDuration / Math.max(1e-3, collapse));
/** Explicit `defeat` clip time t seconds after death: from 0 at deathRate, then held on the last frame. */
export const deathClipTime = (t, collapse, clipDuration) => Math.min(clipDuration, Math.max(0, t) * deathRate(clipDuration, collapse));
/** Body scale factor: 1 through the collapse, then eased down to 0 over `out`. */
export function deathScale(t, collapse, out) {
  const k = clamp01((t - collapse) / Math.max(1e-3, out));
  return 1 - k * k * (3 - 2 * k);
}
export const deathDone = (t, collapse, out) => t >= collapse + out;
/** Height of a body that died in the air: free fall from y0 (gravity g) down to `floor`. */
export const corpseY = (y0, floor, t, g = 22) => Math.max(floor, y0 - 0.5 * g * t * t);

// ---- jump pose scrubbed from height (Free 1v1 bodies) ----
/**
 * 0..1 through a jump from height above the floor and whether the body is rising: 0 take-off, 0.5 apex, 1 landing.
 * apex = the jump's peak height (jumpVel² / 2g).
 */
export function jumpPhase(height, rising, apex) {
  const h = clamp01(height / Math.max(1e-3, apex));
  // height is quadratic in time, so time-to-apex goes with sqrt(1 - h)
  const half = 0.5 * (1 - Math.sqrt(1 - h));
  return rising ? half : 1 - half;
}

// ---- idle / walk / run for a body that only has a ground speed (Free 1v1 seats) ----
/** m/s: standing ↔ moving, and walk ↔ run, each with its own on/off pair. */
export const GAIT = { moveOn: 0.6, moveOff: 0.3, runOn: 4.4, runOff: 3.6 };
/**
 * 'idle' | 'walk' | 'run' for a ground speed. `mem` ({ moving, running }) is updated in place and gives the
 * hysteresis; canRun = the model ships a run clip (else it walks at any speed).
 */
export function gaitFor(mem, speed, canRun = true) {
  mem.moving = latch(!!mem.moving, speed, GAIT.moveOn, GAIT.moveOff);
  mem.running = mem.moving && canRun && latch(!!mem.running, speed, GAIT.runOn, GAIT.runOff);
  return !mem.moving ? 'idle' : mem.running ? 'run' : 'walk';
}

// ---- keeping a falling body out of the scenery (a defeat clip moves the root; the sim no longer owns the enemy) ----
/** Gap between a point and the footprint of a box (centre cx, cz; half sizes hx, hz; turned by yaw rad): <= 0 inside. */
export function boxGap(x, z, cx, cz, hx, hz, yaw = 0) {
  const c = Math.cos(yaw), s = Math.sin(yaw), dx = x - cx, dz = z - cz;
  const qx = Math.abs(dx * c - dz * s) - hx, qz = Math.abs(dx * s + dz * c) - hz;
  return qx > 0 || qz > 0 ? Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) : Math.max(qx, qz);
}
/**
 * A point (x, z) with clearance r pushed out of such a box along the side it is least deep into.
 * Writes out.x / out.z and returns true when it had to move.
 */
export function outsideBox(x, z, r, cx, cz, hx, hz, yaw, out) {
  const c = Math.cos(yaw), s = Math.sin(yaw), dx = x - cx, dz = z - cz;
  let lx = dx * c - dz * s, lz = dx * s + dz * c;
  const px = hx + r - Math.abs(lx), pz = hz + r - Math.abs(lz);
  out.x = x; out.z = z;
  if (px <= 0 || pz <= 0) return false;
  if (px < pz) lx = Math.sign(lx || 1) * (hx + r); else lz = Math.sign(lz || 1) * (hz + r);
  out.x = cx + lx * c + lz * s; out.z = cz - lx * s + lz * c;
  return true;
}
