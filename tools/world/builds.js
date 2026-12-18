// The worker that builds worlds off the main thread (src/world/build-worker.js)
// must build exactly what the main thread does. This checks it, world by
// world:
//   same     each world built both ways in one page, every batch compared -
//            its name and place in the order, its materials (shaders,
//            defines, render state, every uniform's value) and its geometry,
//            to the bit;
//   placed   the game played in two pages, one building on the main thread
//            (?mainbuild) and one with the worker, and every prop each world
//            places compared - which is where anything a world's build
//            notes down for later (its props' reach, say) would show.
//
// Serve the repository root (python3 -m http.server 8000), then:
//
//   node tools/world/builds.js
const { chromium } = require('playwright');

const base = process.env.URL || 'http://127.0.0.1:8000/';
const WORLDS = ['village', 'conservatory', 'forest', 'candy', 'rooftops', 'corridor', 'causeway', 'hell', 'time', 'ocean', 'coast', 'frost', 'space'];
const ARGS = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];

async function open(browser, q) {
  const page = await browser.newPage({ viewport: { width: 160, height: 240 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => (m.type() === 'error' || (m.type() === 'warning' && /builds/.test(m.text()))) && errors.push(m.text()));
  await page.goto(base + q);
  await page.waitForFunction(() => window.__game && window.__step, null, { timeout: 600000 });
  return { page, errors };
}

(async () => {
  const browser = await chromium.launch({ args: ARGS });
  let bad = 0;

  // --- same -------------------------------------------------------------------
  {
    const { page, errors } = await open(browser, '?manual&lazy&seed=1');
    for (const id of WORLDS) {
      const r = await page.evaluate(async (id) => {
        const g = window.__game;
        const proto = g.worlds.find((w) => w.id === id);
        const World = proto.constructor;
        const a = new World(proto.entry);
        const b = new World(proto.entry);
        await a.load();
        await b.load();
        const t0 = performance.now();
        for (const _ of a.build());
        for (const _ of a.weldAll());
        const tMain = performance.now() - t0;
        const ops = await g.builds.build(id);
        if (!ops) return { error: 'the worker gave no build' };
        const t1 = performance.now();
        for (const _ of b.buildFrom(ops));
        for (const _ of b.weldAll());
        const tApply = performance.now() - t1;
        const hash = (arr) => {
          if (!arr) return null;
          const v = new Uint32Array(arr.buffer, arr.byteOffset, arr.byteLength >> 2);
          let h = 2166136261;
          for (let i = 0; i < v.length; i++) h = Math.imul(h ^ v[i], 16777619);
          return `${arr.constructor.name}:${arr.length}:${h >>> 0}`;
        };
        const val = (v) => {
          if (v == null || typeof v !== 'object') return v;
          if (v.isTexture) return 'texture';
          if (typeof v.toArray === 'function') return v.toArray();
          if (Array.isArray(v)) return v.map(val);
          if (ArrayBuffer.isView(v)) return hash(v);
          return JSON.stringify(v);
        };
        const geo = (g) => ({ attrs: Object.entries(g.attributes).filter(([k]) => k !== 'aInst').map(([k, x]) => [k, x.itemSize, x.normalized, hash(x.array)]), index: hash(g.index?.array), range: [g.drawRange.start, g.drawRange.count] });
        const mat = (m) => ({ type: m.type, vs: m.vertexShader?.length, fs: m.fragmentShader?.length, defines: JSON.stringify(m.defines), side: m.side, transparent: m.transparent, blending: m.blending, depthWrite: m.depthWrite, depthTest: m.depthTest, stencil: m.stencilWrite, u: Object.fromEntries(Object.entries(m.uniforms || {}).map(([k, x]) => [k, val(x.value)])) });
        const meshes = (bt) => (bt.parts ? bt.parts.flatMap((p) => [p.mesh, p.ink]) : [bt.mesh, bt.ink]).filter(Boolean);
        const snap = (w) => ({
          u: Object.keys(w.u).sort(),
          planets: !!w.planets,
          batches: [...w.batches].map(([name, bt]) => ({ name, kind: bt.constructor.name, cap: bt.capacity, hidden: bt.hideBeyond ?? null, reach: bt.hideReach ?? null, meshes: meshes(bt).map((m) => ({ order: m.renderOrder, geo: geo(m.geometry), mat: mat(m.material) })) })),
          children: w.root.children.map((c) => c.name),
          rise: w.cullRise.map((x) => x.name),
          lift: w.cullLift.map((x) => x.name),
        });
        const A = JSON.stringify(snap(a));
        const B = JSON.stringify(snap(b));
        let at = 0;
        while (at < A.length && A[at] === B[at]) at++;
        return { batches: a.batches.size, same: A === B, at: A === B ? null : A.slice(Math.max(0, at - 160), at + 80) + '\n   vs ' + B.slice(Math.max(0, at - 160), at + 80), mainMs: Math.round(tMain), workerMs: Math.round(g.builds.ms), applyMs: Math.round(tApply) };
      }, id);
      const ok = !r.error && r.same;
      if (!ok) bad++;
      console.log(`${ok ? 'same ' : 'DIFF '} ${id.padEnd(13)} ${r.error || `${r.batches} batches; built here ${r.mainMs} ms, by the worker ${r.workerMs} ms + ${r.applyMs} ms here to take`}${r.at ? '\n   ' + r.at : ''}`);
    }
    // the doors too
    const d = await page.evaluate(async (ids) => {
      const g = window.__game;
      const out = [];
      for (const id of ids) {
        const w = g.worlds.find((x) => x.id === id);
        await w.load();
        const Doors = g.doors.constructor;
        const a = new Doors({ id: 'da', name: 'da', env: w.def.env, build() {} }, { sky: false });
        const b = new Doors({ id: 'db', name: 'db', env: w.def.env, build() {} }, { sky: false });
        const A = a.addDoor(w.def).map((x) => x.name);
        for (const x of a.batches.values()) x.weld();
        const ops = await g.builds.build(id, true);
        const B = ops ? b.addDoor(w.def, ops).map((x) => x.name) : null;
        for (const x of b.batches.values()) x.weld();
        const sig = (dw) => [...dw.batches].map(([n, x]) => n + ':' + (x.mesh.geometry.index?.count ?? x.mesh.geometry.attributes.position.count) + ':' + x.mesh.renderOrder + ':' + JSON.stringify(x.materials[0].defines) + ':' + x.materials[0].uniforms.uAnim?.value.toArray()).join('|');
        out.push({ id, same: !!B && JSON.stringify(A) === JSON.stringify(B) && sig(a) === sig(b) });
      }
      return out;
    }, WORLDS);
    for (const x of d) {
      if (!x.same) bad++;
      console.log(`${x.same ? 'same ' : 'DIFF '} door into ${x.id}`);
    }
    if (errors.length) console.log('errors:', errors.slice(0, 8));
    await page.close();
  }

  // --- placed ----------------------------------------------------------------
  {
    const play = async (q) => {
      const { page, errors } = await open(browser, q);
      const out = await page.evaluate((ids) => {
        const g = window.__game;
        g.start();
        g.runTime = 60;
        const res = {};
        for (const id of ids) {
          let seg = null;
          for (let d = g.dist, k = 0; k < 40 && !seg; k++) {
            g.course.ensure(d, 22);
            const s = g.course.segAt(d);
            if (s.world.id === id) seg = s;
            else d = s.end + 1;
          }
          g.teleport(seg.start + 60);
          g.state = 'running';
          for (let i = 0; i < 300; i++) g.update(1 / 60);
          // by chunk (how many chunks are in by now depends on the time the
          // streamer is given, not on how the world was built)
          const chunks = {};
          for (const [name, b] of g.current.batches) {
            for (const it of b.items) {
              const at = it.owner?.d0 ?? 'world';
              (chunks[at] ??= []).push([name, +it.x.toFixed(4), +it.y.toFixed(4), +it.d.toFixed(3), +it.sx.toFixed(4), +it.sy.toFixed(4), +it.ry.toFixed(4), +it.r.toFixed(4)].join(','));
            }
          }
          for (const k in chunks) chunks[k] = chunks[k].sort().join('|');
          res[id] = chunks;
        }
        return res;
      }, WORLDS);
      await page.close();
      return { out, errors };
    };
    const A = await play('?manual&seed=21&god&mainbuild');
    const B = await play('?manual&seed=21&god');
    for (const id of WORLDS) {
      const a = A.out[id], b = B.out[id];
      const both = Object.keys(a).filter((k) => k in b);
      const differ = both.filter((k) => a[k] !== b[k]);
      const props = both.reduce((n, k) => n + a[k].split('|').length, 0);
      const same = both.length > 4 && !differ.length;
      if (!same) bad++;
      console.log(`${same ? 'same ' : 'DIFF '} placed in ${id.padEnd(13)} ${both.length} chunks, ${props} props${differ.length ? `; ${differ.length} chunks differ (at ${differ.slice(0, 4).join(', ')})` : ''}`);
    }
    for (const e of [...A.errors, ...B.errors].slice(0, 8)) console.log('error:', e);
  }
  await browser.close();
  process.exit(bad ? 1 : 0);
})();
