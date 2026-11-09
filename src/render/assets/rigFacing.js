// Load-time fixes for rigged character files: which way the rig faces, and per-clip extras.
import * as THREE from 'three';

const _a = new THREE.Vector3(), _b = new THREE.Vector3();

/**
 * Yaw in degrees that turns a humanoid rig to face +Z, read from its feet (ankle → toe, both sides, so splayed
 * feet cancel), snapped to a quarter turn. null when the rig has no foot/toe bones (the caller keeps its table value).
 * The Sproto Duel rigs (midget, obama, sahil, tinubu) already face +Z; their static meshes faced +X, which is what
 * data/stages.js CHARACTER_ROTATION_Y (-90) was written for. Reading the skeleton is right for either export.
 */
export function rigFacingYaw(root) {
  const bones = {};
  root.traverse((o) => { if (o.isBone) bones[o.name.replace(/^mixamorig:?/, '')] = o; });
  let x = 0, z = 0, n = 0;
  root.updateMatrixWorld(true);
  for (const side of ['Left', 'Right']) {
    const foot = bones[`${side}Foot`], toe = bones[`${side}ToeBase`];
    if (!foot || !toe) continue;
    toe.getWorldPosition(_a).sub(foot.getWorldPosition(_b));
    x += _a.x; z += _a.z; n++;
  }
  if (n < 2 || Math.hypot(x, z) < 1e-4) return null;
  const facing = THREE.MathUtils.radToDeg(Math.atan2(x, z)); // 0 = already +Z
  return (-Math.round(facing / 90) * 90) || 0; // never -0
}

/**
 * GLTFLoader drops animation `extras`, so copy the ones the renderer uses onto the clips:
 *   ground_speed  model units per second the clip travels (stride matching)
 */
export function tagClipExtras(gltf) {
  const defs = (gltf.parser && gltf.parser.json && gltf.parser.json.animations) || [];
  const clips = gltf.animations || [];
  for (let i = 0; i < clips.length && i < defs.length; i++) {
    const ex = defs[i] && defs[i].extras;
    if (ex && ex.ground_speed > 0) clips[i].groundSpeed = ex.ground_speed;
  }
  return clips;
}
