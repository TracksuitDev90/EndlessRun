// A world built off the main thread (see WorldBuilds in world/builds.js and
// Game.worldSteps). Building a world - every prop's geometry made, merged
// and indexed - is a few hundred milliseconds of solid work on a phone, and
// on the main thread it lands mid-run, a world ahead of the runner, as a
// stutter of long frames however finely it's sliced. Here it costs the
// frames nothing: the world's own build() is run exactly as the main
// thread would run it, against a builder that writes down what it's asked
// for - each prop's name, its finished geometry (indexed here too: see weld
// in render/geo.js) and its options - and the list is sent back in one
// message, the geometry's buffers handed over rather than copied. The main
// thread then makes each batch's materials and instances from it, a prop a
// step (see World.buildFrom): a fraction of a millisecond each.
//
// Anything about a build this can't carry over (an option that isn't plain
// data, the world itself asked for) fails the build here, and the main
// thread builds that world itself, as it always did.
//
// The modules are the page's own, version for version: a worker doesn't see
// the page's import map, so each module is fetched by the versioned URL the
// map gives it, its imports pointed at the others the same way, and loaded
// from that (see load) - never a copy a browser kept from before an update.
// It has no imports of its own for the same reason.

let map = null; // the page's import map ('./src/...' -> versioned), made absolute
let root = ''; // the site's root URL
const blobs = new Map(); // a module's versioned URL -> its loadable copy
let libs = null;

// Relative import specifiers in a module's source: static imports and
// re-exports (`from './x.js'`), bare imports (`import './x.js'`) and
// dynamic ones (`import('./x.js')`).
const SPEC = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(['"])(\.{1,2}\/[^'"\n]+)\2/g;

function versioned(href) {
  const u = new URL(href);
  u.search = '';
  if (!map || !u.href.startsWith(root)) return u.href;
  return map['./' + u.href.slice(root.length)] || u.href;
}

// A module (by its versioned URL) as a blob its importer can import, its
// own imports already pointed at theirs. (The game's modules import each
// other in a tree: a cycle would never finish, so one is refused.)
function load(href, path = []) {
  if (path.includes(href)) return Promise.reject(new Error(`import cycle at ${href}`));
  let p = blobs.get(href);
  if (!p) {
    p = (async () => {
      const res = await fetch(href);
      if (!res.ok) throw new Error(`${href}: ${res.status}`);
      let src = await res.text();
      const deps = new Map();
      for (const m of src.matchAll(SPEC)) {
        const dep = versioned(new URL(m[3], href).href);
        if (!deps.has(m[3])) deps.set(m[3], load(dep, [...path, href]));
      }
      const urls = new Map();
      for (const [spec, dp] of deps) urls.set(spec, await dp);
      src = src.replace(SPEC, (all, kw, q, spec) => kw + q + urls.get(spec) + q);
      return URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    })();
    blobs.set(href, p);
  }
  return p;
}

async function use(path) {
  return import(await load(versioned(new URL(path, root).href)));
}

// --- what a build is allowed to hand over -------------------------------------
// Options and uniform values must be plain data (numbers, strings, arrays and
// plain objects of them): anything else - a function, a THREE object - would
// arrive as something else, so it fails the build instead.
function plain(v, at) {
  if (v === null || v === undefined || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return;
  if (Array.isArray(v)) {
    for (const x of v) plain(x, at);
    return;
  }
  if (typeof v === 'object') {
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      for (const k of Object.keys(v)) plain(v[k], at);
      return;
    }
  }
  throw new Error(`${at}: not plain data`);
}

// A uniform a build sets on the world's own (the Blue Hour's lighthouse and
// wind): its value a number or a THREE vector or colour, by its class.
function packUniform(name, u) {
  const v = u && typeof u === 'object' && 'value' in u ? u.value : undefined;
  if (typeof v === 'number') return { name, num: v };
  for (const cls of ['Vector2', 'Vector3', 'Vector4', 'Color']) {
    if (v instanceof libs.THREE[cls]) return { name, cls, a: v.toArray() };
  }
  throw new Error(`uniform ${name}: can't be sent`);
}

// A geometry's buffers, to be handed over (transfer: every ArrayBuffer, once).
function pack(g, transfer) {
  if (g.morphAttributes && Object.keys(g.morphAttributes).length) throw new Error('morph attributes');
  const attrs = [];
  for (const [name, a] of Object.entries(g.attributes)) {
    if (a.isInterleavedBufferAttribute || !ArrayBuffer.isView(a.array)) throw new Error(`attribute ${name}: can't be sent`);
    attrs.push([name, a.array, a.itemSize, a.normalized]);
    transfer.add(a.array.buffer);
  }
  let index = null;
  if (g.index) {
    index = g.index.array;
    transfer.add(index.buffer);
  }
  const dr = g.drawRange;
  return { attrs, index, groups: g.groups.length ? g.groups.map((x) => ({ ...x })) : null, drawRange: dr.start !== 0 || dr.count !== Infinity ? { start: dr.start, count: dr.count } : null };
}

// The builder a world's build() is handed here: the main thread's (see
// WorldBuilder in world.js), but writing down what it's asked for.
class Recorder {
  constructor(prefix = '', ops = []) {
    this.prefix = prefix;
    this.ops = ops;
    const self = this;
    this.u = new Proxy(
      {},
      {
        set(t, k, v) {
          self.ops.push({ k: 'u', u: packUniform(String(k), v) });
          t[k] = v;
          return true;
        },
      }
    );
  }

  get world() {
    throw new Error('a build asked for the world itself');
  }

  shape(method, name, geometry, args, o) {
    plain(args, `${name}`);
    // (as WorldBuilder.toon does first, so the geometry's indexed with it)
    if (o?.snow && !geometry.attributes.snow) {
      geometry.setAttribute('snow', new libs.THREE.BufferAttribute(new Float32Array(geometry.attributes.position.count * 4), 4));
    }
    this.ops.push({ k: 'shape', method, name: this.prefix + name, geometry, args });
  }

  toon(name, geometry, o = {}) {
    this.shape('toon', name, geometry, [o], o);
  }
  ground(name, geometry, pattern, o = {}) {
    this.shape('ground', name, geometry, [pattern, o], { ...o, ground: pattern });
  }
  // (no snow on glass or a beam: WorldBuilder only adds it in toon)
  glass(name, geometry, o = {}) {
    this.shape('glass', name, geometry, [o], null);
  }
  beam(name, geometry, o = {}) {
    this.shape('beam', name, geometry, [o], null);
  }
  // (these make their own small geometry: the main thread makes it)
  call(method, name, o) {
    plain(o, name);
    this.ops.push({ k: 'call', method, name: this.prefix + name, args: [o] });
  }
  glow(name, o = {}) {
    this.call('glow', name, o);
  }
  fire(name, o = {}) {
    this.call('fire', name, o);
  }
  shadow(name, o = {}) {
    this.call('shadow', name, o);
  }
  pool(name, o = {}) {
    this.call('pool', name, o);
  }
  planets() {
    this.ops.push({ k: 'planets' });
  }
  merge(parts) {
    return libs.geo.merge(parts);
  }
  prefixed(prefix) {
    return new Recorder(this.prefix + prefix, this.ops);
  }
}

// Every geometry indexed (as Batch.welding would, on the main thread) and
// packed; the list and what's to be handed over.
function finish(ops) {
  const transfer = new Set();
  const out = [];
  for (const op of ops) {
    if (op.k === 'shape') out.push({ ...op, geometry: pack(libs.geo.weld(op.geometry), transfer) });
    else if (op.k === 'gems') out.push({ ...op, geometry: pack(libs.geo.weld(op.geometry), transfer) });
    else out.push(op);
  }
  return { ops: out, transfer: [...transfer] };
}

async function build({ world, door }) {
  if (!libs) {
    const THREE = await use('vendor/three/three.module.min.js');
    // colours as the page has them: hex taken as it is, not converted (see
    // render/shaders.js, which the worker doesn't load) - before anything
    // makes one
    THREE.ColorManagement.enabled = false;
    libs = {
      THREE,
      geo: await use('src/render/geo.js'),
      gems: await use('src/world/gems.js'),
      CONFIG: (await use('src/config.js')).CONFIG,
    };
  }
  const def = (await use(`src/world/${world}.js`)).default;
  const rec = new Recorder();
  if (door) {
    // the door into it, its batches named for it in the shared doors
    def.door(rec.prefixed(`${def.id}.`));
  } else {
    const steps = def.build(rec);
    if (steps && typeof steps.next === 'function') for (const _ of steps);
    // and its gems (see World.build)
    if (def.gem) {
      let geometry = null;
      for (const g of libs.gems.gemGeometry(def.gem, libs.CONFIG.gems.size)) if (g) geometry = g;
      rec.ops.push({ k: 'gems', geometry });
    }
  }
  return finish(rec.ops);
}

self.onmessage = async (e) => {
  const d = e.data;
  if (d.type === 'init') {
    root = d.root;
    map = d.map;
    return;
  }
  if (d.type !== 'build') return;
  try {
    const t0 = performance.now();
    const { ops, transfer } = await build(d);
    self.postMessage({ id: d.id, ops, ms: performance.now() - t0 }, transfer);
  } catch (err) {
    self.postMessage({ id: d.id, error: String((err && err.stack) || err) });
  }
};
