import * as THREE from '../../vendor/three/three.module.min.js';
import { makeSpecterTailMaterial } from '../render/shaders.js';

// Specter's ghost's tail (game/specter.js): below his coat there are no legs,
// only him - a long tail of glowing ectoplasm that leaves his hips inside his
// clothes, falls out from under the coat's hem and streams away behind him,
// tapering to a curling point.
//
// Its spine is a chain of particles (Verlet, in his own space, at a fixed
// substep), each drawn toward where the pose holds it - firmly near the hips,
// loosely toward the tip - and swung by everything he does: thrown out
// sideways and whipped back as he slips across a lane, stretched down as he
// leaps and floating up as he falls, streaming straighter the faster he goes;
// kept off the road. The tube is rebuilt round the spine every frame (a
// Catmull-Rom through the particles, rings carried along it without twisting)
// and drawn twice: the tail itself, translucent with a bright rim, light
// running down it and its tip breaking into flame; and a soft glow standing
// off it (FS_SPECTER_TAIL). Two draw calls, a few hundred vertices.

const N = 12; // particles down the spine
const RINGS = 34; // rings round it
const SIDES = 14; // vertices round each ring
const STEP = 1 / 120;

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _t = new THREE.Vector3();
const _n = new THREE.Vector3();
const _bn = new THREE.Vector3();

// Catmull-Rom through four points at u, and its derivative.
function cr(p0, p1, p2, p3, u, out) {
  const u2 = u * u, u3 = u2 * u;
  const a = -0.5 * u3 + u2 - 0.5 * u, b = 1.5 * u3 - 2.5 * u2 + 1, c = -1.5 * u3 + 2 * u2 + 0.5 * u, d = 0.5 * u3 - 0.5 * u2;
  return out.set(p0.x * a + p1.x * b + p2.x * c + p3.x * d, p0.y * a + p1.y * b + p2.y * c + p3.y * d, p0.z * a + p1.z * b + p2.z * c + p3.z * d);
}
function crd(p0, p1, p2, p3, u, out) {
  const u2 = u * u;
  const a = -1.5 * u2 + 2 * u - 0.5, b = 4.5 * u2 - 5 * u, c = -4.5 * u2 + 4 * u + 0.5, d = 1.5 * u2 - u;
  return out.set(p0.x * a + p1.x * b + p2.x * c + p3.x * d, p0.y * a + p1.y * b + p2.y * c + p3.y * d, p0.z * a + p1.z * b + p2.z * c + p3.z * d);
}

export class Ecto {
  // len: the tail's length (m); radius(s): its radius at s (0 hips .. 1 tip);
  // colors: [deep, body, light]
  constructor(env, len, radius, colors) {
    this.len = len;
    this.seg = len / (N - 1);
    this.radius = radius;
    this.p = Array.from({ length: N }, () => new THREE.Vector3());
    this.q = Array.from({ length: N }, () => new THREE.Vector3());
    // where the pose holds each particle this frame (his space): set by the
    // character before step
    this.tgt = Array.from({ length: N }, () => new THREE.Vector3());
    this.ready = false;
    this.h = STEP;
    this.acc = 0;
    // the tube
    const nv = RINGS * SIDES + 1;
    this.pos = new Float32Array(nv * 3);
    this.side = new Float32Array(nv * 3);
    this.axis = new Float32Array(nv * 3);
    const tail = new Float32Array(nv * 2);
    const idx = [];
    for (let r = 0; r < RINGS; r++) {
      for (let k = 0; k < SIDES; k++) {
        const i = r * SIDES + k;
        tail[i * 2] = r / (RINGS - 1);
        tail[i * 2 + 1] = (k / SIDES) * Math.PI * 2;
        if (r < RINGS - 1) {
          const a = i, b = r * SIDES + ((k + 1) % SIDES), c = a + SIDES, d = b + SIDES;
          idx.push(a, c, b, b, c, d);
        }
      }
    }
    // (the very tip: one point the last ring closes onto)
    const tip = RINGS * SIDES;
    tail[tip * 2] = 1;
    for (let k = 0; k < SIDES; k++) idx.push((RINGS - 1) * SIDES + k, tip, (RINGS - 1) * SIDES + ((k + 1) % SIDES));
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSide', new THREE.BufferAttribute(this.side, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAxis', new THREE.BufferAttribute(this.axis, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aTail', new THREE.BufferAttribute(tail, 2));
    g.setIndex(idx);
    this.geo = g;
    this.u = new THREE.Vector4(0, 0, 1, 1);
    this.mat = makeSpecterTailMaterial(env, colors, this.u, false);
    this.glowMat = makeSpecterTailMaterial(env, colors, this.u, true);
    this.mesh = new THREE.Mesh(g, this.mat);
    this.glow = new THREE.Mesh(g, this.glowMat);
    for (const m of [this.mesh, this.glow]) {
      m.frustumCulled = false;
      m.userData.noCast = true;
    }
    // (the glow first, then the tail through it, both after everything solid)
    this.glow.renderOrder = 1;
    this.mesh.renderOrder = 2;
    // the rings' frames, carried down the spine
    this.ringC = Array.from({ length: RINGS }, () => new THREE.Vector3());
    this.ringT = Array.from({ length: RINGS }, () => new THREE.Vector3());
  }

  get objects() {
    return [this.glow, this.mesh];
  }

  reset() {
    this.ready = false;
    this.acc = 0;
  }

  // One frame: dt; force (his space, m/s^2): what pushes every particle -
  // his own acceleration felt backward, a share of gravity, the air's drag
  // toward air (m/s, his space) at drag (1/s); hold(k): how firmly particle
  // k is drawn to its target (per 1/120 s); floor: the road (his space y).
  step(dt, force, air, drag, hold, floor) {
    if (dt <= 0) return;
    const P = this.p, Q = this.q, T = this.tgt;
    if (!this.ready) {
      for (let k = 0; k < N; k++) {
        P[k].copy(T[k]);
        Q[k].copy(T[k]);
      }
      this.ready = true;
    }
    // (fixed substeps, at most 1/120 s, the last one shortened to fit: the
    // same motion at any frame rate)
    const steps = Math.min(8, Math.max(1, Math.ceil(dt / STEP - 0.1)));
    const h = dt / steps;
    const scale0 = h / this.h;
    this.h = h;
    const r120 = 120 * h;
    const keep = Math.pow(0.975, r120);
    for (let s = 0; s < steps; s++) {
      const sc = s === 0 ? scale0 : 1;
      for (let k = 1; k < N; k++) {
        const p = P[k], q = Q[k];
        const vx = ((p.x - q.x) * sc) / h, vy = ((p.y - q.y) * sc) / h, vz = ((p.z - q.z) * sc) / h;
        const ax = force.x + drag * (air.x - vx);
        const ay = force.y + drag * (air.y - vy);
        const az = force.z + drag * (air.z - vz);
        const nx = p.x + (p.x - q.x) * sc * keep + ax * h * h;
        const ny = p.y + (p.y - q.y) * sc * keep + ay * h * h;
        const nz = p.z + (p.z - q.z) * sc * keep + az * h * h;
        q.copy(p);
        p.set(nx, ny, nz);
      }
      P[0].copy(T[0]);
      Q[0].copy(T[0]);
      for (let k = 1; k < N; k++) P[k].lerp(T[k], 1 - Math.pow(1 - hold(k / (N - 1)), r120));
      for (let it = 0; it < 3; it++) {
        for (let k = 0; k < N - 1; k++) {
          const a = P[k], c = P[k + 1];
          _a.subVectors(c, a);
          const L = _a.length() || 1e-6;
          const e = (L - this.seg) / L;
          if (k === 0) c.addScaledVector(_a, -e);
          else {
            a.addScaledVector(_a, 0.5 * e);
            c.addScaledVector(_a, -0.5 * e);
          }
        }
        // (off the road: the tip skims it, never through it)
        for (let k = 2; k < N; k++) {
          const lo = floor + 0.04 + 0.02 * (1 - k / (N - 1));
          if (P[k].y < lo) P[k].y = lo;
        }
      }
    }
    this.build();
  }

  // The tube round the spine.
  build() {
    const P = this.p;
    const C = this.ringC, Tg = this.ringT;
    for (let r = 0; r < RINGS; r++) {
      const s = r / (RINGS - 1);
      const x = s * (N - 1);
      const i = Math.min(N - 2, Math.floor(x));
      const u = x - i;
      const p0 = P[Math.max(0, i - 1)], p1 = P[i], p2 = P[i + 1], p3 = P[Math.min(N - 1, i + 2)];
      cr(p0, p1, p2, p3, u, C[r]);
      crd(p0, p1, p2, p3, u, Tg[r]);
      if (Tg[r].lengthSq() < 1e-10) Tg[r].subVectors(p2, p1);
      Tg[r].normalize();
    }
    // the first ring's frame: his left-right across the hips; then carried
    // down the spine without twisting
    _n.set(1, 0, 0);
    _n.addScaledVector(Tg[0], -_n.dot(Tg[0])).normalize();
    const pos = this.pos, side = this.side, axis = this.axis;
    for (let r = 0; r < RINGS; r++) {
      const T = Tg[r];
      if (r > 0) {
        _n.addScaledVector(T, -_n.dot(T));
        if (_n.lengthSq() < 1e-8) _n.set(0, 0, 1).addScaledVector(T, -T.z);
        _n.normalize();
      }
      _bn.crossVectors(T, _n);
      const s = r / (RINGS - 1);
      const rad = this.radius(s);
      const c = C[r];
      for (let k = 0; k < SIDES; k++) {
        const a = (k / SIDES) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const dx = _n.x * ca + _bn.x * sa, dy = _n.y * ca + _bn.y * sa, dz = _n.z * ca + _bn.z * sa;
        const o = (r * SIDES + k) * 3;
        pos[o] = c.x + dx * rad;
        pos[o + 1] = c.y + dy * rad;
        pos[o + 2] = c.z + dz * rad;
        side[o] = dx;
        side[o + 1] = dy;
        side[o + 2] = dz;
        axis[o] = T.x;
        axis[o + 1] = T.y;
        axis[o + 2] = T.z;
      }
    }
    // the tip, a little past the last ring along the spine
    const o = RINGS * SIDES * 3;
    const last = C[RINGS - 1], lt = Tg[RINGS - 1];
    pos[o] = last.x + lt.x * 0.02;
    pos[o + 1] = last.y + lt.y * 0.02;
    pos[o + 2] = last.z + lt.z * 0.02;
    side[o] = lt.x;
    side[o + 1] = lt.y;
    side[o + 2] = lt.z;
    axis[o] = lt.x;
    axis[o + 1] = lt.y;
    axis[o + 2] = lt.z;
    const g = this.geo;
    g.attributes.position.needsUpdate = true;
    g.attributes.aSide.needsUpdate = true;
    g.attributes.aAxis.needsUpdate = true;
  }

}

export const TAIL_N = N;
