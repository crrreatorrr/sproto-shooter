// Per-frame character animation for enemies and bosses (called from present.js): which clip each animation path
// plays for the sim state it reads, and the render-side death of a character the sim has already let go of.
//
//   mixer path   Sproto Duel humanoids (assets/characterInstance.js): enemies, Mega Tinubu, Hex Sahil, duel bosses
//   clip layer   robots and clip-only bosses (clipLayer.js + bossClips.js), also over the procedural boss rigs
//
// Nothing here writes sim state. Each view carries a small memory object (userData.am) for hysteresis and death.
import { BOSSES, ENEMIES as ENEMY_DEFS } from '../../data/enemies.js';
import { bossClipWant, enemyClipWant, duelBossWant, burstClipTime, castRelease, strikeClipTime, BLEND } from '../bossClips.js';
import { latch, locoSector, locoClip, strideRate, velForward, velRight, DEATH, deathClipTime, deathRate, deathScale, deathDone, corpseY } from '../animSelect.js';

// play() options are constants: nothing is allocated per frame
const LOCO = { fade: 0.2, sync: true }, IDLE = { fade: 0.25 }, STUN = { fade: 0.1 }, PINNED = { fade: 0.1 }, HOVER = { fade: 0.2, speed: 0.8 }, BOSS = { fade: 0.3 };
const RUN_REF = 4.5; // m/s a humanoid run / strafe / back-pedal loop looks right at when the clip carries no ground_speed
const MOVE_ON = 0.75, MOVE_OFF = 0.45; // run ↔ idle (was a bare 0.6)
const CAST_TAIL = 0.3; // s a firing clip carries on after the gun's timers stop (also absorbs a shooting flag that flickers)
const CHARGE_RUN_AT = 0.65; // s into Mega Tinubu's charge: start blending to the run before it launches at 0.8
const MEGA_MAP = { intro: 'victory', transition: 'hit', chase: 'run', stunned: 'stun', slam: 'jump', volley: 'castBig', summon: 'victory', melee: 'castBig', missiles: 'cast' };
const HEX_MAP = { intro: 'victory', transition: 'hit', drift: 'idle', ring: 'cast', fan: 'cast', spiral: 'cast', taxBolts: 'castBig', spiralRing: 'castBig', teleport: 'castBig' };

const newMem = () => ({ eid: null, boss: false, moving: false, sector: null, castT: 0, castTail: 0, firing: false, sc: 0,
  dead: false, dying: false, t: 0, collapse: 0, out: 0, mode: null, y0: 0, floor: 0, scale0: 1, want: { clip: 'defeat', time: 0, blend: BLEND.attack } });

export function mountCreatureAnim(env) {
  const { bus } = env;
  const killed = new Set(); // ids from this frame's kill events: the sim drops a dead enemy after two ticks
  const attacks = new Map(); // duel boss id → its last attack (only the event names it)
  const corpses = []; // views still playing their death
  const duelIn = { atk: 0, every: 1.6, attack: null, model: null, has: null, duration: null }, duelOut = { clip: null, time: 0 };
  let lastTime = 0;
  if (bus) {
    bus.on('kill', (ev) => { if (!ev.isDummy) killed.add(ev.victimId); });
    bus.on('bossAttack', (ev) => { if (attacks.size > 64) attacks.clear(); attacks.set(ev.id, ev.attack); });
  }

  // ---------- locomotion shared by humanoid enemies and duel bosses ----------
  function locomotion(e, ch, am, spd, scale) {
    am.moving = latch(am.moving, spd, MOVE_ON, MOVE_OFF);
    if (!am.moving) { am.sector = null; ch.play('idle', IDLE); return; }
    am.sector = locoSector(am.sector, velForward(e.vel.x, e.vel.z, e.yaw), velRight(e.vel.x, e.vel.z, e.yaw));
    const k = locoClip(am.sector, ch.has);
    ch.play(k, LOCO);
    ch.setSpeed(strideRate(spd, ch.groundSpeed(k) * scale, RUN_REF));
  }

  function animateEnemy(e, ch, am, def, spd, fdt) {
    const rel = castRelease(ch.model);
    if (e.state === 'stagger') { am.castTail = 0; ch.play('stun', STUN); return; }
    if (e.state === 'attack' && e.attack) {
      // melee: the clip's release frame lands on the tick the sim hits (the end of the windup)
      const a = e.attack, active = def.active || 0;
      const t = a.phase === 'windup' ? a.t : a.phase === 'active' ? def.windup + a.t : def.windup + active + a.t;
      const key = (def.behavior || e.type) === 'bigObama' && ch.has('castBig') ? 'castBig' : 'cast';
      ch.play(key, PINNED);
      ch.seek(strikeClipTime(t, def.windup, active + def.recover, rel[key], ch.duration(key)));
      return;
    }
    // ranged: aim maps onto the clip up to its release, each shot of the burst kicks from the release frame
    const ct = def.gun ? burstClipTime(e.ai, def.gun, rel.cast) : null;
    if (ct !== null) { am.castT = ct; am.castTail = CAST_TAIL; am.firing = e.ai.burstLeft > 0; }
    else if (am.castTail > 0) {
      if (am.firing) { am.firing = false; am.castT = rel.cast; } // the last shot of the burst left this tick
      am.castTail -= fdt; am.castT += fdt;
    }
    if (am.castTail > 0 && am.castT < ch.duration('cast')) { ch.play('cast', PINNED); ch.seek(am.castT); return; }
    am.castTail = 0;
    if (def.flying) ch.play(ch.has('jump') ? 'jump' : 'idle', HOVER);
    else locomotion(e, ch, am, spd, e.scale || 1);
  }

  /** Campaign duel bosses: their own clips from the attack timer and the bossAttack event (bossClips.js duelBossWant). */
  function animateDuelBoss(e, ch, am, def, spd) {
    duelIn.atk = e.ai.atk; duelIn.every = def.attackEvery || 1.6; duelIn.attack = attacks.get(e.id) || null;
    duelIn.model = ch.model; duelIn.has = ch.has; duelIn.duration = ch.duration;
    const w = duelBossWant(duelIn, duelOut);
    if (w) { ch.play(w.clip, PINNED); ch.seek(w.time); } else locomotion(e, ch, am, spd, 1);
  }

  /** Wave bosses on the mixer (Mega Tinubu, Hex Sahil), and the mixer that still runs under the procedural rigs. */
  function animateBoss(e, ch, am, def, spd) {
    const act = e.boss.action.id;
    let clip = 'idle', rate = 1;
    if (e.type === 'dragon') clip = 'idle';
    else if (def.ai === 'mega') {
      if (act === 'charge') { clip = e.boss.action.t < CHARGE_RUN_AT ? 'castBig' : 'run'; if (clip === 'run') rate = 1.8; }
      else {
        clip = MEGA_MAP[act] || 'idle';
        if (clip === 'run') {
          am.moving = latch(am.moving, spd, 0.5, 0.3);
          if (!am.moving) clip = 'idle';
          else rate = Math.min(1.8, Math.max(0.6, spd / Math.max(1, def.speed || RUN_REF))); // the pace the boss actually moves at
        }
      }
    } else clip = HEX_MAP[act] || 'idle';
    ch.play(clip, BOSS); // 0.3 s blends; the rate eases to its goal, so charge is cast_big → run sped up, not a jump cut
    ch.setSpeed(rate);
  }

  function animate(e, u, fdt, spd, ey) {
    const ch = u.char, am = u.am;
    const def = e.boss ? BOSSES[e.type] : ENEMY_DEFS[e.type];
    if (u.clipsOnly) { /* the clip layer drives every state (below) */ }
    else if (!e.boss) animateEnemy(e, ch, am, def, spd, fdt);
    else if (u.duel) animateDuelBoss(e, ch, am, def, spd);
    else animateBoss(e, ch, am, def, spd);
    if (!u.clipsOnly) ch.update(fdt);
    // authored clip for this frame (bossClips.js), decided first so the procedural rig can hold still under it
    let want = null;
    if (u.clips && e.boss) {
      const a = e.boss.action;
      want = bossClipWant({ type: e.type, action: a.id, actionT: a.t, variant: a.data.variant, data: a.data, speed: spd,
        fitHeight: u.fitH, altitude: ey, def, phaseIdx: e.boss.phaseIdx, durations: u.clips.durations, mem: am });
    } else if (u.clips) {
      want = enemyClipWant({ type: e.type, state: e.state, ai: e.ai, def, speed: spd, fitHeight: def.height * (e.scale || 1), durations: u.clips.durations, mem: am });
    }
    if (u.rig) u.rig.update(fdt, { moving: !!e.ai.moving, speed: spd, action: e.boss ? e.boss.action.id : null, actionT: e.boss ? e.boss.action.t : 0,
      variant: e.boss ? e.boss.action.data.variant : null, altitude: ey, yaw: e.yaw, clipDriven: !!want });
    if (u.clips) {
      const w = u.clips.apply(fdt, want);
      if (w > 0 && u.rig) { if (u.rig.post) u.rig.post(w); ch.root.position.y *= 1 - w; } // the clip carries its own hip bob
    }
  }

  // ---------- death ----------
  const lingering = (v) => {
    const am = v.obj.userData.am;
    if (!am) return false;
    if (am.dying) return true;
    // the enemy left the state between two frames without ever being seen dead: the kill event says why
    if (!am.dead && killed.has(am.eid)) { am.dead = true; return beginDeath(v); }
    return false;
  };

  function setMarkers(v, on) {
    const u = v.obj.userData;
    if (v.extra) for (const x of v.extra) x.visible = on;
    if (u.deathHide) for (const m of u.deathHide) m.visible = on;
  }

  function resetFor(e, v, am) {
    const u = v.obj.userData;
    am.eid = e.id; am.boss = !!e.boss; am.moving = false; am.sector = null; am.castT = 0; am.castTail = 0; am.firing = false; am.sc = 0;
    am.dead = false; am.dying = false;
    attacks.delete(e.id);
    setMarkers(v, true);
    if (u.clips) u.clips.reset();
    if (u.char && !u.clipsOnly) u.char.reset();
  }

  /** Start the death of a view from wherever it was last drawn. False when the model has no `defeat` to play. */
  function beginDeath(v) {
    const o = v.obj, u = o.userData, am = u.am, ch = u.char;
    const mode = !ch ? null : u.clips ? (u.clips.has('defeat') ? 'layer' : null) : ch.has('defeat') ? 'mixer' : null;
    if (!mode || !(am.sc > 0.3)) return false; // no clip yet, still popping in, or mid-teleport: vanish as before
    const T = am.boss ? DEATH.boss : DEATH.enemy;
    am.dying = true; am.t = 0; am.collapse = T.collapse; am.out = T.out; am.mode = mode;
    am.y0 = o.position.y; am.floor = u.holder ? -u.holder.position.y : 0; am.scale0 = am.sc;
    o.rotation.z = 0; // no stagger wobble or stun sway on a body
    setMarkers(v, false);
    if (u.belly) u.belly.visible = false;
    ch.setTint(0, 0, 0);
    // the whole clip inside the collapse window, once, held on its last frame; gait, wobble and look layers stop here
    if (mode === 'mixer') ch.play('defeat', { once: true, restart: true, fade: 0.12, speed: deathRate(ch.duration('defeat'), T.collapse) });
    corpses.push(v);
    return true;
  }

  /**
   * Called for every enemy in the state before it is posed. True when the enemy is dead: its body (if it has a
   * death to play) belongs to updateCorpses() from then on and present.js must leave the view alone.
   */
  function creatureDead(e, v) {
    const u = v.obj.userData;
    let am = u.am;
    if (!am) { am = u.am = newMem(); v.linger = lingering; }
    if (am.eid !== e.id) resetFor(e, v, am);
    if (!e.dead) return false;
    if (!am.dead) { am.dead = true; if (!e.fled) beginDeath(v); }
    if (!am.dying) { v.obj.scale.setScalar(0.01); if (v.extra) for (const x of v.extra) x.visible = false; }
    return true;
  }

  /** Once a frame, after the view registry has released what it no longer sees (that is where `lingering` runs). */
  function updateCorpses(state, fdt) {
    if (state.time < lastTime) for (const v of corpses) v.obj.userData.am.dying = false; // a new run: no bodies carry over
    lastTime = state.time;
    for (let i = corpses.length - 1; i >= 0; i--) {
      const v = corpses[i], o = v.obj, u = o.userData, am = u.am;
      if (am.dying) {
        am.t += fdt;
        o.position.y = corpseY(am.y0, am.floor, am.t);
        o.scale.setScalar(Math.max(0.01, am.scale0 * deathScale(am.t, am.collapse, am.out)));
        const sh = u.shadow || u.groundShadow;
        if (sh) sh.position.y = 0.02 - (o.position.y - am.floor) / Math.max(0.05, o.scale.y);
        if (am.mode === 'mixer') u.char.update(fdt);
        else {
          // root position tracks included (the layer plays every bone track of the clip; defeat is never pinned)
          am.want.time = deathClipTime(am.t, am.collapse, u.clips.durations.defeat);
          const w = u.clips.apply(fdt, am.want);
          if (u.rig) u.char.root.position.y *= 1 - w; // let go of the procedural pelvis bob; the rig itself is not updated
        }
        if (deathDone(am.t, am.collapse, am.out)) am.dying = false;
      }
      if (!am.dying) { corpses[i] = corpses[corpses.length - 1]; corpses.pop(); }
    }
    killed.clear();
  }

  Object.assign(env, { animateCreature: animate, creatureDead, updateCorpses });
}
