// Free-arena view. Reuses the player model and the city floor. No new art.
// SHOOTER-S3: the local player is drawn from the client's prediction, and its shots get a
// cosmetic muzzle flash, tracer and camera recoil at once (fx.shots). Damage is never drawn here.
// Both seats are animated from their drawn positions (bodyAnim.js); the camera is a chase camera, so the
// local body is seen from behind like the opponent's.
import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { TUNING } from '../../data/tuning.js';
import { dirFromYawPitch } from '../../core/math.js';
import { chaseCamera } from './aim.js';
import { BODY_ANIMS, createBodyAnimator, loadBodyAnims } from './bodyAnim.js';

export { chaseCamera };

const SEAT_COLOR = [0xff5ec4, 0x4fd1c5];

function asset(path) {
  const base = import.meta.env && import.meta.env.BASE_URL ? import.meta.env.BASE_URL : './';
  return `${base}assets/${path}`;
}

let playerPromise = null;

/** Cosmetic recoil kick per slot (radians of camera pitch) and how fast it settles. */
export const RECOIL = Object.freeze({ kick: [0.012, 0.05, 0.08], tauMs: 90 });
const FLASH_MS = 60;
const TRACER_MS = 90;
const TRACER_M = 60;
const MUZZLE_AHEAD = 0.7;

/** Camera pitch kick at `now` from recent predicted shots (cosmetic; never sent). */
export function recoilAt(shots, now) {
  let kick = 0;
  for (const shot of shots || []) {
    const age = now - shot.at;
    if (age < 0 || age > RECOIL.tauMs * 6) continue;
    kick += (RECOIL.kick[shot.slot] ?? RECOIL.kick[0]) * Math.exp(-age / RECOIL.tauMs);
  }
  return Math.min(0.25, kick);
}

function loadPlayer() {
  if (!playerPromise) {
    playerPromise = (async () => {
      const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
        import('three/examples/jsm/loaders/GLTFLoader.js'),
        import('three/examples/jsm/libs/meshopt_decoder.module.js'),
      ]);
      const loader = new GLTFLoader();
      loader.setMeshoptDecoder(MeshoptDecoder);
      const gltf = await loader.loadAsync(asset('models/characters/sproto_player.' + 'glb'));
      gltf.scene.traverse((obj) => { obj.frustumCulled = false; });
      return gltf.scene;
    })();
  }
  return playerPromise;
}

export function createArenaView(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true, alpha: false });
  renderer.setClearColor(0x120a22, 1);
  renderer.setPixelRatio(1);
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x120a22, 28, 80);
  const camera = new THREE.PerspectiveCamera(70, 1, 0.1, 200);
  scene.add(new THREE.HemisphereLight(0xffe9c2, 0x2a1b4a, 1.1));
  const sun = new THREE.DirectionalLight(0xfff2dd, 1.4);
  sun.position.set(12, 24, 8);
  scene.add(sun);

  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(45, 48),
    new THREE.MeshStandardMaterial({ color: 0x3a2a55, roughness: 1 }),
  );
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(44.2, 45, 48),
    new THREE.MeshBasicMaterial({ color: 0xff5ec4, side: THREE.DoubleSide }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.02;
  scene.add(ring);

  const loader = new THREE.TextureLoader();
  loader.load(asset('textures/stages/city/floor.' + 'jpg'), (tex) => {
    tex.colorSpace = THREE.SRGBColorSpace;
    floor.material.map = tex;
    floor.material.color.set(0xffffff);
    floor.material.needsUpdate = true;
  });

  const bodies = [0, 1].map((seat) => {
    const group = new THREE.Group();
    const capsule = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.4, 1.1, 4, 8),
      new THREE.MeshStandardMaterial({ color: SEAT_COLOR[seat] }),
    );
    capsule.position.y = 1.05;
    group.add(capsule);
    const pad = new THREE.Mesh(
      new THREE.CircleGeometry(0.7, 16),
      new THREE.MeshBasicMaterial({ color: SEAT_COLOR[seat] }),
    );
    pad.rotation.x = -Math.PI / 2;
    pad.position.y = 0.04;
    group.add(pad);
    scene.add(group);
    return { group, capsule, model: null, unit: 1, anim: null };
  });
  let disposed = false, lastNow = null;

  // Predicted shots: a muzzle flash and a pool of tracer lines.
  const flash = new THREE.Mesh(
    new THREE.SphereGeometry(0.18, 8, 6),
    new THREE.MeshBasicMaterial({ color: 0xffe08a, transparent: true, opacity: 0.95 }),
  );
  flash.visible = false;
  scene.add(flash);
  const tracers = [];
  for (let i = 0; i < 8; i++) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    const line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0xfff2b0, transparent: true }));
    line.visible = false;
    line.frustumCulled = false;
    scene.add(line);
    tracers.push(line);
  }

  function drawShots(shots, now) {
    flash.visible = false;
    for (const line of tracers) line.visible = false;
    if (!shots || !shots.length) return;
    let used = 0;
    for (let i = shots.length - 1; i >= 0 && used < tracers.length; i--) {
      const shot = shots[i];
      const age = now - shot.at;
      if (age < 0 || age > TRACER_MS) continue;
      const dir = dirFromYawPitch(shot.yaw, shot.pitch);
      const eye = { x: shot.x, y: shot.y + TUNING.eyeHeight, z: shot.z };
      const muzzle = { x: eye.x + dir.x * MUZZLE_AHEAD, y: eye.y + dir.y * MUZZLE_AHEAD, z: eye.z + dir.z * MUZZLE_AHEAD };
      let len = TRACER_M;
      if (dir.y < -1e-6) len = Math.min(len, -eye.y / dir.y);
      const line = tracers[used++];
      const pos = line.geometry.attributes.position;
      pos.setXYZ(0, muzzle.x, muzzle.y, muzzle.z);
      pos.setXYZ(1, eye.x + dir.x * len, eye.y + dir.y * len, eye.z + dir.z * len);
      pos.needsUpdate = true;
      line.material.opacity = 1 - age / TRACER_MS;
      line.visible = true;
      if (age <= FLASH_MS && !flash.visible) {
        flash.position.set(muzzle.x, muzzle.y, muzzle.z);
        flash.visible = true;
      }
    }
  }

  const ready = loadPlayer().then((source) => {
    for (const body of bodies) {
      // SkeletonUtils.clone: Object3D.clone() leaves every copy bound to the source's skeleton, which is not in
      // this scene, so both seats were drawn as one statue at the origin
      const model = cloneSkinned(source);
      model.position.set(0, 0, 0);
      model.scale.setScalar(1);
      model.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(model);
      const height = box.getSize(new THREE.Vector3()).y || 1;
      body.unit = 1.8 / height;
      model.scale.setScalar(body.unit);
      model.rotation.y = Math.PI; // the rig faces +Z; a seat's forward is (-sin yaw, -cos yaw)
      model.updateMatrixWorld(true);
      model.position.y -= new THREE.Box3().setFromObject(model).min.y;
      body.group.add(model);
      body.model = model;
      body.capsule.visible = false;
    }
    // optional: fetched only now that an arena view exists; any failure leaves the bodies in their bind pose
    return loadBodyAnims(asset(BODY_ANIMS)).then((clips) => {
      if (!clips || disposed) return;
      for (const body of bodies) body.anim = createBodyAnimator(body.model, clips, body.unit);
    });
  }).catch(() => {});

  function resize() {
    const w = Math.max(1, canvas.clientWidth || canvas.width || 640);
    const h = Math.max(1, canvas.clientHeight || canvas.height || 360);
    if (canvas.width !== w || canvas.height !== h) renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  /**
   * `look` is the local {yaw, pitch}; without it the camera falls back to the sampled yaw.
   * `fx` is { shots, now }: the client's predicted shots for the flash, tracers and recoil.
   */
  function render(sample, seat, look = null, fx = null) {
    resize();
    const players = sample && sample.players;
    // animation runs on the same clock the positions are sampled on (fx.now), so the stride matches what moves
    const now = fx && Number.isFinite(fx.now) ? fx.now : performance.now();
    const dt = lastNow == null ? 0 : Math.min(0.1, Math.max(0, (now - lastNow) / 1000));
    lastNow = now;
    for (let i = 0; i < 2; i++) {
      const p = players && players[i];
      const body = bodies[i].group;
      if (!p) { body.visible = false; continue; }
      body.visible = !!p.alive || p.hp > 0;
      body.position.set(p.x, p.y, p.z);
      body.rotation.y = p.yaw;
      if (bodies[i].anim && body.visible) bodies[i].anim.update(p, dt);
    }
    const me = players && players[seat] ? players[seat] : { x: 0, y: 0, z: 16, yaw: 0, pitch: 0 };
    if (look && players && players[seat]) bodies[seat].group.rotation.y = look.yaw;
    const kick = fx ? recoilAt(fx.shots, fx.now) : 0;
    const cam = look ? chaseCamera(me, look.yaw, look.pitch + kick) : chaseCamera(me, me.yaw, me.pitch || 0);
    drawShots(fx && fx.shots, fx ? fx.now : 0);
    camera.position.set(cam.position.x, cam.position.y, cam.position.z);
    camera.lookAt(cam.target.x, cam.target.y, cam.target.z);
    renderer.render(scene, camera);
  }

  function dispose() {
    disposed = true;
    for (const body of bodies) if (body.anim) { body.anim.dispose(); body.anim = null; }
    renderer.dispose();
    floor.geometry.dispose();
    ring.geometry.dispose();
    flash.geometry.dispose();
    for (const line of tracers) line.geometry.dispose();
  }

  return { render, dispose, ready };
}
