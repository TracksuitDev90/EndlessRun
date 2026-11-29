import * as THREE from '../../vendor/three/three.module.min.js';
import { welding } from './geo.js';

// One prop type = one InstancedMesh (+ an ink-outline InstancedMesh sharing the
// same instance buffers). Placements are kept as plain records in track
// "distance" space and only re-written to the GPU when the set changes, so
// steady-state frames cost nothing on the CPU. And when it changes, only
// what changed is: a chunk streaming in adds its instances at the end, and
// only they are worked out and put on the GPU; one left behind takes its
// instances out of the front, and the rest slide down in the buffers as
// they are (a block copy) rather than being worked out again; a move of
// the floating origin moves the whole batch along (see shift).
//
// Placements stream in in order of distance, so the far end of a batch is the
// end of its list: a prop that rises or lifts into view (anim modes 2 and 4)
// is invisible — flattened to nothing, or sunk out of sight — until the
// camera nears it, and those instances are simply left off the end of the
// draw (cull), saving their vertices without touching the buffers.

const itemPool = [];

export function makeItem() {
  return itemPool.pop() || {};
}

export class Batch {
  constructor(name, geometry, material, inkMaterial, capacity) {
    this.name = name;
    this.capacity = capacity;
    this.items = [];
    this._dirty = false;
    // how much of the instance buffers is already as it should be: the
    // first `valid` instances are written (for the origin `at`), and
    // nothing before `upFrom` has changed since it was last put on the GPU
    this.valid = 0;
    this.upFrom = Infinity;
    this.materials = [material];

    const aux = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    aux.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aInst', aux);
    this.aux = aux;
    this.shown = 0; // instances written by the last flush
    this.at = 0; // the floating origin they were written for (see shift)
    this.hideBeyond = Infinity; // see hideUntilNear
    this.hideReach = 0;
    this.maxScale = 1;

    const mesh = new THREE.InstancedMesh(geometry, material, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3).fill(1), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.mesh = this.prep(mesh);

    if (inkMaterial) {
      const ink = new THREE.InstancedMesh(geometry, inkMaterial, capacity);
      ink.instanceMatrix = mesh.instanceMatrix;
      ink.instanceColor = mesh.instanceColor;
      this.ink = this.prep(ink);
      this.materials.push(inkMaterial);
    }
  }

  // Index the geometry (see weld in geo.js) before it is first drawn - a
  // step at a time (welding), or at once (weld).
  *welding() {
    const geo = this.mesh.geometry;
    if (geo.index) return;
    // (welded without the per-instance attribute, which is put back after)
    const bare = new THREE.BufferGeometry();
    for (const [k, a] of Object.entries(geo.attributes)) if (k !== 'aInst') bare.setAttribute(k, a);
    let w = bare;
    for (const r of welding(bare)) {
      if (r) w = r;
      else yield;
    }
    if (w === bare) return;
    w.setAttribute('aInst', this.aux);
    this.mesh.geometry = w;
    if (this.ink) this.ink.geometry = w;
    geo.dispose();
  }

  weld() {
    for (const _ of this.welding());
  }

  // An instance is invisible while it is more than `beyond` metres ahead of
  // the camera (its anim hasn't begun). per vertex: the test is made at each
  // vertex rather than at the instance's origin, so an instance is only
  // fully hidden once its nearest vertex is past it.
  hideUntilNear(beyond, perVertex) {
    this.hideBeyond = beyond;
    if (perVertex) {
      const g = this.mesh.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      this.hideReach = g.boundingSphere.center.length() + g.boundingSphere.radius;
    }
  }

  // Leave the hidden far end of the batch out of the draw (camDist: the
  // camera's distance along the track).
  // (camDist Infinity: draw them all)
  cull(camDist) {
    const n = this.shown;
    if (this.hideBeyond === Infinity || n === 0) return;
    const cut = camDist + this.hideBeyond + this.hideReach * this.maxScale + 0.5;
    const items = this.items;
    let k = n;
    while (k > 0 && items[k - 1].d > cut) k--;
    if (k === this.mesh.count) return;
    this.mesh.count = k;
    this.mesh.visible = k > 0;
    if (this.ink) {
      this.ink.count = k;
      this.ink.visible = k > 0;
    }
  }

  prep(mesh) {
    mesh.frustumCulled = false; // the vertex shader bends the world; CPU bounds would lie
    mesh.matrixAutoUpdate = false;
    mesh.count = 0;
    mesh.visible = false;
    mesh.name = this.name;
    return mesh;
  }

  set renderOrder(v) {
    this.mesh.renderOrder = v;
    if (this.ink) this.ink.renderOrder = v;
  }

  // Something's to be written out. Set from outside - an instance changed
  // where it stands (squashed flat, carried off the road, a gem taken) -
  // every instance is written out afresh at the next flush; adding and
  // removing (below) keep track of what's still written, and only what
  // isn't is.
  get dirty() {
    return this._dirty;
  }

  set dirty(v) {
    this._dirty = v;
    if (v) this.valid = 0;
  }

  add(it) {
    this.items.push(it);
    this._dirty = true;
  }

  // (the instances that stay slide down over the gap, their data with
  // them: a block copy for each stretch of them, rather than every one
  // worked out again at the next flush)
  removeOwner(owner) {
    const items = this.items;
    const valid = this.valid;
    let w = 0;
    let first = -1;
    let kept = 0;
    let runR = 0, runS = 0, runN = 0;
    for (let r = 0; r < items.length; r++) {
      const it = items[r];
      if (it.owner === owner) {
        it.owner = null;
        itemPool.push(it);
        if (first < 0) first = r;
        if (runN) {
          this.move(runR, runR - runS, runN);
          runN = 0;
        }
        continue;
      }
      if (r < valid) {
        kept++;
        const sh = r - w;
        if (sh > 0) {
          if (runN && sh === runS) runN++;
          else {
            if (runN) this.move(runR, runR - runS, runN);
            runR = r;
            runS = sh;
            runN = 1;
          }
        }
      }
      items[w++] = it;
    }
    if (runN) this.move(runR, runR - runS, runN);
    if (first >= 0) {
      items.length = w;
      this.valid = kept;
      if (first < this.upFrom) this.upFrom = first;
      this._dirty = true;
    }
  }

  // Instances r..r+k-1's data moved down to w.. (w < r).
  move(r, w, k) {
    this.mesh.instanceMatrix.array.copyWithin(w * 16, r * 16, (r + k) * 16);
    this.mesh.instanceColor.array.copyWithin(w * 3, r * 3, (r + k) * 3);
    this.aux.array.copyWithin(w * 4, r * 4, (r + k) * 4);
  }

  clear() {
    for (const it of this.items) {
      it.owner = null;
      itemPool.push(it);
    }
    this.items.length = 0;
    this.dirty = true;
  }

  // The floating origin has moved on (see Game.update). Rather than every
  // instance written out again and put back on the GPU - every batch of
  // every world in view, all in the one frame - the batch as a whole is
  // moved along by however far its origin is behind (each draw is
  // modelMatrix * instanceMatrix: see the shaders), and its instances stay
  // as they were written - those added later are written for the same
  // origin - until it's next written out whole, for the origin of the day.
  // (Kept to a few steps behind, so the instances' numbers never grow big
  // enough to lose precision: past that it's written out whole.)
  shift(origin) {
    const z = origin - this.at;
    if (Math.abs(z) > 4096) this.dirty = true;
    else this.offset(z);
  }

  offset(z) {
    if (this.mesh.position.z === z) return;
    this.mesh.position.z = z;
    this.mesh.updateMatrix();
    if (this.ink) {
      this.ink.position.z = z;
      this.ink.updateMatrix();
    }
  }

  // Write out what isn't written yet (everything, if something changed in
  // place: see dirty) and put what changed on the GPU. (What's already
  // written keeps the origin it was written for, the whole batch moved
  // along by the difference - see shift - unless nothing is yet, or that's
  // grown too far: then it's all written for this one.)
  flush(origin) {
    const n = Math.min(this.items.length, this.capacity);
    if (this.items.length > this.capacity && !this.warned) {
      this.warned = true;
      console.warn(`[batch] ${this.name} over capacity (${this.items.length}/${this.capacity})`);
    }
    const m = this.mesh.instanceMatrix.array;
    const c = this.mesh.instanceColor.array;
    const a = this.aux.array;
    let start = Math.min(this.valid, n);
    let base = this.at;
    if (start === 0 || Math.abs(origin - base) > 4096) {
      start = 0;
      base = origin;
    }
    // (the biggest instance: kept from before for what's still written -
    // never less than it should be, if anything a little more)
    let ms = start === 0 ? 0 : this.maxScale;
    for (let i = start; i < n; i++) {
      const it = this.items[i];
      const sc = it.sx > it.sy ? (it.sx > it.sz ? it.sx : it.sz) : it.sy > it.sz ? it.sy : it.sz;
      if (sc > ms) ms = sc;
      const cs = Math.cos(it.ry);
      const sn = Math.sin(it.ry);
      const o = i * 16;
      m[o] = cs * it.sx;
      m[o + 1] = 0;
      m[o + 2] = -sn * it.sx;
      m[o + 3] = 0;
      m[o + 4] = 0;
      m[o + 5] = it.sy;
      m[o + 6] = 0;
      m[o + 7] = 0;
      m[o + 8] = sn * it.sz;
      m[o + 9] = 0;
      m[o + 10] = cs * it.sz;
      m[o + 11] = 0;
      m[o + 12] = it.x;
      m[o + 13] = it.y;
      m[o + 14] = -(it.d - base);
      m[o + 15] = 1;
      c[i * 3] = it.r;
      c[i * 3 + 1] = it.g;
      c[i * 3 + 2] = it.b;
      a[i * 4] = it.p0;
      a[i * 4 + 1] = it.p1;
      a[i * 4 + 2] = it.p2;
      a[i * 4 + 3] = it.p3;
    }
    // (the ranges add up until the renderer next puts them on the GPU, which
    // merges them: a batch written twice before it's drawn sends both)
    const up = Math.min(this.upFrom, start);
    if (up < n) {
      const im = this.mesh.instanceMatrix;
      im.addUpdateRange(up * 16, (n - up) * 16);
      im.needsUpdate = true;
      const ic = this.mesh.instanceColor;
      ic.addUpdateRange(up * 3, (n - up) * 3);
      ic.needsUpdate = true;
      this.aux.addUpdateRange(up * 4, (n - up) * 4);
      this.aux.needsUpdate = true;
    }
    this.mesh.count = n;
    this.mesh.visible = n > 0;
    if (this.ink) {
      this.ink.count = n;
      this.ink.visible = n > 0;
    }
    this.shown = n;
    this.maxScale = ms;
    this.at = base;
    this.offset(origin - base);
    this.valid = n;
    this.upFrom = Infinity;
    this._dirty = false;
  }
}

// One batch whose geometry holds several designs (a world's kinds of gem, a
// hall's paintings), each vertex marked with its design in uv.x and each
// placement showing only its own (p1). Rather than one draw that runs every
// design's vertices for every instance (and folds away all but one), each
// design gets its own instanced draw over just its range of the shared
// buffers: a draw call per design present, and a fraction of the vertices.
export class KindBatch {
  constructor(name, geometry, material, inkMaterial, capacity) {
    this.name = name;
    this.capacity = capacity;
    this.items = [];
    this.dirty = false;
    this.base = geometry;
    this.mesh = new THREE.Group();
    this.mesh.name = name;
    this.mesh.matrixAutoUpdate = false;
    this.ink = null;
    const uv = geometry.attributes.uv.array;
    let kinds = 1;
    for (let i = 0; i < uv.length; i += 2) kinds = Math.max(kinds, Math.round(uv[i]) + 1);
    this.parts = [];
    for (let k = 0; k < kinds; k++) {
      const b = new Batch(name, new THREE.BufferGeometry(), material, inkMaterial, capacity);
      this.parts.push(b);
      this.mesh.add(b.mesh);
      if (b.ink) this.mesh.add(b.ink);
    }
    this.materials = this.parts[0].materials;
    this.share();
  }

  // Point every design's draw at the shared buffers and its own range of them.
  share() {
    const g = this.base;
    const ranges = kindRanges(g, this.parts.length);
    this.parts.forEach((b, k) => {
      const geo = b.mesh.geometry;
      for (const [name, attr] of Object.entries(g.attributes)) if (name !== 'aInst') geo.setAttribute(name, attr);
      geo.setIndex(g.index);
      const r = ranges ? ranges[k] : null;
      geo.setDrawRange(r ? r[0] : 0, r ? r[1] : Infinity);
    });
  }

  *welding() {
    let w = this.base;
    for (const r of welding(this.base)) {
      if (r) w = r;
      else yield;
    }
    if (w === this.base) return;
    this.base.dispose();
    this.base = w;
    this.share();
  }

  weld() {
    for (const _ of this.welding());
  }

  hideUntilNear() {}
  cull() {}

  shift(origin) {
    for (const b of this.parts) b.shift(origin);
    if (this.parts.some((b) => b.dirty)) this.dirty = true;
  }

  set renderOrder(v) {
    for (const b of this.parts) b.renderOrder = v;
  }

  add(it) {
    this.items.push(it);
    this.dirty = true;
  }

  removeOwner(owner) {
    const items = this.items;
    let w = 0;
    for (let r = 0; r < items.length; r++) {
      const it = items[r];
      if (it.owner === owner) {
        it.owner = null;
        itemPool.push(it);
      } else {
        items[w++] = it;
      }
    }
    if (w !== items.length) {
      items.length = w;
      this.dirty = true;
    }
  }

  clear() {
    for (const it of this.items) {
      it.owner = null;
      itemPool.push(it);
    }
    this.items.length = 0;
    this.dirty = true;
  }

  flush(origin) {
    const parts = this.parts;
    // (each design's list made afresh: written out afresh)
    for (const b of parts) {
      b.items.length = 0;
      b.dirty = true;
    }
    for (const it of this.items) {
      const k = Math.round(it.p1);
      (parts[k] || parts[0]).items.push(it);
    }
    for (const b of parts) b.flush(origin);
    this.dirty = false;
  }
}

// Each design's [first index, count] in a geometry whose vertices carry their
// design in uv.x, or null if any design's triangles aren't contiguous.
function kindRanges(g, kinds) {
  const uv = g.attributes.uv.array;
  const index = g.index ? g.index.array : null;
  const count = index ? index.length : g.attributes.position.count;
  const first = new Array(kinds).fill(-1);
  const last = new Array(kinds).fill(-1);
  const tris = new Array(kinds).fill(0);
  for (let t = 0; t < count; t += 3) {
    const v = index ? index[t] : t;
    const k = Math.round(uv[v * 2]);
    if (k < 0 || k >= kinds) return null;
    if (first[k] < 0) first[k] = t;
    last[k] = t;
    tris[k]++;
  }
  const out = [];
  for (let k = 0; k < kinds; k++) {
    if (first[k] < 0) {
      out.push([0, 0]);
      continue;
    }
    if ((last[k] - first[k]) / 3 + 1 !== tris[k]) return null;
    out.push([first[k], tris[k] * 3]);
  }
  return out;
}
