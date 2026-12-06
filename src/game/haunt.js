import * as THREE from '../../vendor/three/three.module.min.js';
import { makeSpecterSmokeMaterial, makeSpecterWispMaterial } from '../render/shaders.js';

// What drifts off Specter as he goes (game/specter.js): the smoke off his
// pipe, and wisps of him peeling away. Both live in his own space (they're
// added to his root) and are blown back by the air streaming past him -
// only a share of it: they're his, and cling to him - so they stay with
// him on screen, bending further back the faster he goes, sideways as he
// slips across a lane, and both draw nothing while there's none in the air.
//   - the smoke: a thin curl, pale ghost-green, rising off the bowl, a little
//     puff at a time, each growing as it rises and thinning away; and every
//     few seconds a proper puff blown out of the side of his mouth - big
//     soft clouds that swell and drift back over his shoulder toward you.
//     One draw call (points).
//   - the wisps: narrow aquamarine ribbons that peel off his coat's hem,
//     the tip of his tail and the hair at his nape now and then - a strand drawn out of him for a moment
//     as he moves, then let go to drift, curl and fade. One draw call (a
//     strip of quads per wisp, turned to the camera by its shader).

const SMOKE_MAX = 140;
const WISP_MAX = 16;
const WISP_PTS = 14;

const _a = new THREE.Vector3();
const _t = new THREE.Vector3();

export class Haunt {
  // wisp: [deep, light] colours of the wisps
  constructor(env, wisp) {
    // --- smoke ---
    this.sPos = new Float32Array(SMOKE_MAX * 3);
    this.sAttr = new Float32Array(SMOKE_MAX * 4);
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(this.sPos, 3).setUsage(THREE.DynamicDrawUsage));
    sg.setAttribute('aSmoke', new THREE.BufferAttribute(this.sAttr, 4).setUsage(THREE.DynamicDrawUsage));
    sg.setDrawRange(0, 0);
    this.smoke = new THREE.Points(sg, makeSpecterSmokeMaterial(env));
    this.smoke.frustumCulled = false;
    this.smoke.renderOrder = 6;
    this.smoke.visible = false;
    this.smoke.userData.noCast = true;
    this.s = Array.from({ length: SMOKE_MAX }, () => ({ live: false, p: new THREE.Vector3(), v: new THREE.Vector3(), age: 0, life: 1, size: 0.02, grow: 2, alpha: 0.5, kind: 0, seed: 0 }));
    this.sNext = 0;

    // --- wisps ---
    const nv = WISP_MAX * WISP_PTS * 2;
    this.wPos = new Float32Array(nv * 3);
    this.wTan = new Float32Array(nv * 3);
    this.wAttr = new Float32Array(nv * 4);
    const idx = [];
    for (let w = 0; w < WISP_MAX; w++) {
      for (let i = 0; i < WISP_PTS - 1; i++) {
        const a = (w * WISP_PTS + i) * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    const wg = new THREE.BufferGeometry();
    wg.setAttribute('position', new THREE.BufferAttribute(this.wPos, 3).setUsage(THREE.DynamicDrawUsage));
    wg.setAttribute('aTan', new THREE.BufferAttribute(this.wTan, 3).setUsage(THREE.DynamicDrawUsage));
    wg.setAttribute('aW', new THREE.BufferAttribute(this.wAttr, 4).setUsage(THREE.DynamicDrawUsage));
    wg.setIndex(idx);
    this.wisps = new THREE.Mesh(wg, makeSpecterWispMaterial(env, wisp[0], wisp[1]));
    this.wisps.frustumCulled = false;
    this.wisps.renderOrder = 5;
    this.wisps.visible = false;
    this.wisps.userData.noCast = true;
    // each: up to WISP_PTS points, newest first, drawn out of an emitter
    // while it's attached (src: which), then let go
    this.w = Array.from({ length: WISP_MAX }, () => ({
      src: -1,
      attach: 0,
      emitT: 0,
      n: 0,
      side: 1,
      width: 0.01,
      seed: 0,
      pts: Array.from({ length: WISP_PTS }, () => ({ p: new THREE.Vector3(), v: new THREE.Vector3(), age: 0 })),
    }));
  }

  get objects() {
    return [this.smoke, this.wisps];
  }

  // --- smoke ------------------------------------------------------------------------
  // A wisp of smoke at p moving at v (his space); size as it starts (m), how
  // much it grows, how thick, how long it lasts; kind 0 the curl, 1 a puff.
  emitSmoke(p, v, size, grow, alpha, life, kind) {
    const it = this.s[this.sNext];
    this.sNext = (this.sNext + 1) % SMOKE_MAX;
    it.live = true;
    it.p.copy(p);
    it.v.copy(v);
    it.age = 0;
    it.seed = Math.random();
    it.size = size * (0.85 + 0.3 * it.seed);
    it.grow = grow;
    it.alpha = alpha;
    it.life = life * (0.85 + 0.3 * Math.random());
    it.kind = kind;
  }

  // --- wisps -----------------------------------------------------------------------
  // Start a wisp peeling away from emitter src, drawn out of it for attach
  // seconds; side: which way it curls.
  peel(src, attach, width, side) {
    let best = null;
    for (const w of this.w) {
      if (w.src < 0 && w.n === 0) {
        best = w;
        break;
      }
    }
    if (!best) return;
    best.src = src;
    best.attach = attach;
    best.emitT = 0;
    best.n = 0;
    best.side = side;
    best.width = width;
    best.seed = Math.random() * 10;
  }

  // dt; at: where each emitter is now (his space: the hem behind him, his
  // nape, his tail's tip);
  // air: how the air moves past him there (his space, m/s: what the wisps
  // and the smoke are blown along with, before their own share of it);
  // rise: how much the smoke rises (less as he ducks).
  update(dt, at, air, rise = 1) {
    if (dt <= 0) return;
    // smoke
    let n = 0;
    for (const it of this.s) {
      if (!it.live) continue;
      it.age += dt;
      const u = it.age / it.life;
      if (u >= 1) {
        it.live = false;
        continue;
      }
      // (carried toward the air's own share; buoyant, rising; curling)
      const k = 1 - Math.exp(-(it.kind ? 1.6 : 2.6) * dt);
      it.v.x += (air.x - it.v.x) * k;
      it.v.z += (air.z - it.v.z) * k;
      it.v.y += ((it.kind ? 0.12 : 0.32) * rise - it.v.y) * k * 0.6;
      const cw = Math.sin(it.age * 6.0 + it.seed * 12) * (it.kind ? 0.05 : 0.16);
      it.p.x += (it.v.x + cw) * dt;
      it.p.y += it.v.y * dt;
      it.p.z += (it.v.z + Math.cos(it.age * 4.3 + it.seed * 9) * 0.05) * dt;
      const e = 1 - (1 - u) * (1 - u);
      this.sPos[n * 3] = it.p.x;
      this.sPos[n * 3 + 1] = it.p.y;
      this.sPos[n * 3 + 2] = it.p.z;
      this.sAttr[n * 4] = it.size * (1 + (it.grow - 1) * e);
      this.sAttr[n * 4 + 1] = it.alpha * Math.min(1, u * 7) * (1 - u) * (1 - 0.3 * u);
      this.sAttr[n * 4 + 2] = it.kind;
      this.sAttr[n * 4 + 3] = it.seed;
      n++;
    }
    const sg = this.smoke.geometry;
    sg.setDrawRange(0, n);
    this.smoke.visible = n > 0;
    if (n > 0) {
      sg.attributes.position.needsUpdate = true;
      sg.attributes.aSmoke.needsUpdate = true;
    }

    // wisps
    const LIFE = 0.6;
    let any = false;
    for (let wi = 0; wi < WISP_MAX; wi++) {
      const w = this.w[wi];
      // drawn out of its emitter while attached: a new point every 1/45 s
      if (w.src >= 0) {
        w.attach -= dt;
        w.emitT -= dt;
        if (w.emitT <= 0) {
          w.emitT += 1 / 45;
          // (shift the rest along: newest first)
          const last = w.pts[WISP_PTS - 1];
          for (let i = WISP_PTS - 1; i > 0; i--) w.pts[i] = w.pts[i - 1];
          w.pts[0] = last;
          last.p.copy(at[w.src]);
          last.v.set(w.side * 0.12, 0.18, 0.12);
          last.age = 0;
          w.n = Math.min(WISP_PTS, w.n + 1);
        }
        if (w.attach <= 0) w.src = -1;
      }
      // every point drifts on the air, rises a little and curls
      let live = 0;
      for (let i = 0; i < w.n; i++) {
        const q = w.pts[i];
        q.age += dt;
        if (q.age < LIFE) live = i + 1;
        const k = 1 - Math.exp(-2.4 * dt);
        q.v.x += (air.x * 0.9 - q.v.x) * k;
        q.v.z += (air.z * 1.6 + 0.35 - q.v.z) * k;
        q.v.y += (0.3 - q.v.y) * k;
        const c = Math.sin(q.age * 8 + w.seed + i * 0.35);
        q.p.x += (q.v.x + c * 0.32 * w.side) * dt;
        q.p.y += (q.v.y + Math.cos(q.age * 7 + w.seed) * 0.08) * dt;
        q.p.z += q.v.z * dt;
      }
      if (w.src < 0) w.n = live;
      // write its strip (the slots past its last point collapse onto it)
      const base = wi * WISP_PTS * 2;
      const m = w.n;
      if (m >= 2) any = true;
      for (let i = 0; i < WISP_PTS; i++) {
        const j = Math.min(i, Math.max(0, m - 1));
        const q = w.pts[j];
        const a = w.pts[Math.max(0, j - 1)].p, b = w.pts[Math.max(0, Math.min(m - 1, j + 1))].p;
        _t.subVectors(b, a);
        if (_t.lengthSq() < 1e-10) _t.set(0, 1, 0);
        const s = m > 1 ? j / (m - 1) : 0;
        const fade = Math.max(0, 1 - q.age / LIFE);
        const hw = i < m && m >= 2 ? w.width * Math.pow(Math.sin(Math.PI * Math.min(1, s * 0.92 + 0.08)), 0.7) * (0.6 + 0.4 * fade) : 0;
        const alpha = i < m ? 0.92 * Math.pow(fade, 0.9) * Math.min(1, s * 6 + 0.3) : 0;
        for (let e = 0; e < 2; e++) {
          const o = base + i * 2 + e;
          _a.copy(q.p);
          this.wPos[o * 3] = _a.x;
          this.wPos[o * 3 + 1] = _a.y;
          this.wPos[o * 3 + 2] = _a.z;
          this.wTan[o * 3] = _t.x;
          this.wTan[o * 3 + 1] = _t.y;
          this.wTan[o * 3 + 2] = _t.z;
          this.wAttr[o * 4] = e ? 1 : -1;
          this.wAttr[o * 4 + 1] = hw;
          this.wAttr[o * 4 + 2] = alpha;
          this.wAttr[o * 4 + 3] = s;
        }
      }
    }
    this.wisps.visible = any;
    if (any) {
      const g = this.wisps.geometry;
      g.attributes.position.needsUpdate = true;
      g.attributes.aTan.needsUpdate = true;
      g.attributes.aW.needsUpdate = true;
    }
  }

  clear() {
    for (const it of this.s) it.live = false;
    for (const w of this.w) {
      w.src = -1;
      w.n = 0;
    }
    this.smoke.geometry.setDrawRange(0, 0);
    this.smoke.visible = false;
    this.wisps.visible = false;
  }

  // drawn once at warm-up so their shaders are compiled before the run
  forCompile(on) {
    this.smoke.visible = on;
    this.smoke.geometry.setDrawRange(0, on ? 1 : 0);
    this.wisps.visible = on;
  }
}
