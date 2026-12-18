// The performance bench: plays the game headless and measures what each
// world costs to simulate and draw, what the run-up to every doorway costs
// (the next world drawn through it), and every frame-time spike on a long
// run through all thirteen worlds as they're really prepared (a world
// ahead, between frames), with what was going on when it happened.
//
// It runs in a software renderer (SwiftShader), so its milliseconds are a
// CPU's, not a phone GPU's: compare a run before a change with a run after
// it on the same machine, never with a phone. Draw calls, triangles and the
// JavaScript's own time carry over directly.
//
// Serve the repository root (python3 -m http.server 8000), then:
//
//   npm i -g playwright   # once (or use any Playwright install)
//   node tools/perf/bench.js [worlds|doors|run|soak|all] [--out file.json]
//
//   worlds  each world's steady state: ms to simulate, to submit, to draw
//           (the renderer waited for), draw calls and triangles
//   doors   the run-up to each world's doorway: the same, every 10 m of the
//           last 300 m, the next world drawn through it
//   run     ~13 worlds of running in lazy mode (prepared as in play): the
//           main thread's time every frame (simulation, the work ahead,
//           drawing submitted), every frame over 16 ms with the world and
//           the work ahead that ran in it, and how often a world was late
//   soak    many restarts and a long run without drawing: the heap before
//           and after, and the slowest update, to catch leaks and slowdowns
//   portal  the run-up to every doorway drawn both ways while its door is
//           shut - the world beyond drawn through it, and not - and the
//           two pictures compared pixel for pixel (they must be the same),
//           at the first lap's look and deep in the dream; with what each
//           way costs (draw calls, triangles, ms)
//
// URL points it at another server (default http://127.0.0.1:8000/); VIEW
// sets the viewport (default 360x640, a phone's CSS pixels, at dpr 1).
const { chromium } = require('playwright');
const fs = require('fs');

const args = process.argv.slice(2);
const what = args.find((a) => !a.startsWith('--')) || 'all';
const outAt = args.indexOf('--out');
const outFile = outAt >= 0 ? args[outAt + 1] : null;
const base = process.env.URL || 'http://127.0.0.1:8000/';
const [VW, VH] = (process.env.VIEW || '360x640').split('x').map(Number);

async function open(q) {
  const browser = await chromium.launch({
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-precise-memory-info', '--js-flags=--expose-gc'],
  });
  const page = await browser.newPage({ viewport: { width: VW, height: VH } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(base + q);
  await page.waitForFunction(() => window.__game && window.__step, null, { timeout: 600000 });
  // the helpers every measurement uses, in the page
  await page.evaluate(() => {
    const g = window.__game;
    const r = g.renderer;
    const gl = r.getContext();
    const px = new Uint8Array(4);
    // one frame: simulated, submitted, then waited for (a pixel read back)
    window.__frame = (dt = 1 / 60) => {
      const t0 = performance.now();
      g.update(dt);
      const t1 = performance.now();
      r.info.reset();
      g.render();
      const t2 = performance.now();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const t3 = performance.now();
      const i = r.info.render;
      return { up: t1 - t0, sub: t2 - t1, gpu: t3 - t2, all: t3 - t0, calls: i.calls, tris: i.triangles, prep: g.prep.ran, job: g.prep.ran > 0 ? g.prep.lastKey + (g.prep.lastStep || '') : '', world: g.current.id, dist: g.dist, portal: g.portal.active, drawNext: g.portal.drawn ?? g.portal.active };
    };
    window.__stats = (xs) => {
      const s = [...xs].sort((a, b) => a - b);
      const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
      return { p50: +q(0.5).toFixed(2), p95: +q(0.95).toFixed(2), max: +s[s.length - 1].toFixed(2), mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2) };
    };
    // into a world, mid-way through its first stretch of the course, running
    // at the pace of a minute in
    window.__into = (id, into = 160) => {
      g.course.ensure(g.dist, 20);
      let seg = null;
      for (let d = g.dist, k = 0; k < 40 && !seg; k++) {
        g.course.ensure(d, 24);
        const s = g.course.segAt(d);
        if (s.world.id === id && s.end - s.start > into + 40) seg = s;
        else d = s.end + 1;
      }
      if (!seg) throw new Error('no ' + id);
      return seg;
    };
    g.god = true;
  });
  return { browser, page, errors };
}

const WORLDS = ['village', 'conservatory', 'forest', 'candy', 'rooftops', 'corridor', 'causeway', 'hell', 'time', 'ocean', 'coast', 'frost', 'space'];

// Each world's steady state, mid-way through it.
async function worlds() {
  const { browser, page, errors } = await open('?manual&seed=11&god&dpr=1&runner=explorer&companion=fox');
  const out = {};
  for (const id of WORLDS) {
    out[id] = await page.evaluate((id) => {
      const g = window.__game;
      if (g.state === 'title') g.start();
      g.runTime = 70;
      const seg = window.__into(id);
      g.teleport(seg.start + 140);
      g.state = 'running';
      g.speed = g.speedAt(g.runTime);
      for (let i = 0; i < 40; i++) window.__frame();
      const f = [];
      for (let i = 0; i < 150; i++) f.push(window.__frame());
      const pick = (k) => window.__stats(f.map((x) => x[k]));
      return { up: pick('up'), sub: pick('sub'), gpu: pick('gpu'), all: pick('all'), calls: pick('calls').p50, tris: Math.round(pick('tris').p50) };
    }, id);
    console.log(id.padEnd(13), JSON.stringify(out[id]));
  }
  await browser.close();
  return { worlds: out, errors };
}

// The run-up to each world's doorway out: the next world drawn through it.
async function doors() {
  const { browser, page, errors } = await open('?manual&seed=11&god&dpr=1&runner=explorer&companion=fox');
  const out = {};
  for (const id of WORLDS) {
    out[id] = await page.evaluate((id) => {
      const g = window.__game;
      if (g.state === 'title') g.start();
      g.runTime = 70;
      const seg = window.__into(id);
      g.teleport(seg.end - 320);
      g.state = 'running';
      g.speed = g.speedAt(g.runTime);
      for (let i = 0; i < 20; i++) window.__frame();
      const rows = [];
      let bucket = null;
      while (g.dist < seg.end + 40) {
        const f = window.__frame();
        const to = Math.round((seg.end - f.dist) / 20) * 20;
        if (!bucket || bucket.to !== to) {
          bucket = { to, f: [] };
          rows.push(bucket);
        }
        bucket.f.push(f);
      }
      return rows.map((b) => {
        const m = (k) => window.__stats(b.f.map((x) => x[k])).p50;
        return { to: b.to, calls: m('calls'), tris: Math.round(m('tris') / 1000), sub: m('sub'), gpu: m('gpu'), all: m('all'), portal: b.f.some((x) => x.portal), drawn: b.f.some((x) => x.drawNext) };
      });
    }, id);
    const s = out[id];
    const portal = s.filter((r) => r.portal);
    const before = s.filter((r) => !r.portal && r.to > 0);
    const avg = (rs, k) => (rs.length ? rs.reduce((a, r) => a + r[k], 0) / rs.length : 0);
    console.log(id.padEnd(13), `before door: ${avg(before, 'calls').toFixed(0)} calls ${avg(before, 'all').toFixed(1)} ms | door in view: ${avg(portal, 'calls').toFixed(0)} calls ${avg(portal, 'all').toFixed(1)} ms (next drawn in ${portal.filter((r) => r.drawn).length}/${portal.length} buckets)`);
  }
  await browser.close();
  return { doors: out, errors };
}

// A long run through every world as it's really prepared. (Drawn every
// DRAW_EVERY-th frame - default 4: a software renderer takes ~0.1 s a frame,
// and the run is ~30,000 frames - with the work ahead run on the frames in
// between just as a drawn frame runs it, so the main thread's share of every
// frame, the stutter that matters, is measured on every frame.)
async function run() {
  const { browser, page, errors } = await open('?manual&lazy&seed=5&god&dpr=1&runner=wayfarer&companion=dragon');
  // (every world's module here first, as it is behind the title screen
  // long before it's needed)
  await page.evaluate(async () => {
    for (const w of window.__game.worlds) await w.load();
  });
  const every = Number(process.env.DRAW_EVERY || 4);
  const res = await page.evaluate(async (every) => {
    const g = window.__game;
    g.start();
    // (the page let go between frames, as a real one is: a world being built
    // in the worker is taken in when it's ready)
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const js = [];
    const frames = [];
    const spikes = [];
    const seen = [];
    const t0 = performance.now();
    let n = 0;
    while (seen.length < 14 && n < 60 * 60 * 9) {
      await tick();
      let f;
      if (n % every === 0) f = window.__frame(1 / 60);
      else {
        // (an undrawn frame: the simulation, then the work ahead as
        // Game.render would run it)
        const a = performance.now();
        g.update(1 / 60);
        const b = performance.now();
        g.prep.ran = 0;
        if (g.prep.busy) g.prep.run(g.prepBudget());
        const c = performance.now();
        f = { up: b - a, sub: c - b, gpu: 0, all: c - a, prep: g.prep.ran, job: g.prep.ran > 0 ? g.prep.lastKey + (g.prep.lastStep || '') : '', world: g.current.id, dist: g.dist, portal: g.portal.active };
      }
      n++;
      if (seen[seen.length - 1] !== f.world) seen.push(f.world);
      const main = f.up + f.sub;
      js.push(main);
      if (f.gpu) frames.push(f.all);
      if (main > 16) spikes.push({ at: Math.round(f.dist), world: f.world, main: +main.toFixed(1), up: +f.up.toFixed(1), sub: +f.sub.toFixed(1), prep: +f.prep.toFixed(1), job: f.job, portal: f.portal });
    }
    const over = (x) => js.filter((v) => v > x).length;
    const byWorld = {};
    for (const s of spikes) byWorld[s.world] = (byWorld[s.world] || 0) + 1;
    return { frames: n, drawnEvery: every, seconds: +((performance.now() - t0) / 1000).toFixed(0), worlds: seen, main: window.__stats(js), mainOver16: over(16), mainOver25: over(25), mainOver50: over(50), drawn: window.__stats(frames), late: g.late, spikesByWorld: byWorld, spikes: spikes.sort((a, b) => b.main - a.main).slice(0, 30) };
  }, every);
  console.log(JSON.stringify({ ...res, spikes: undefined }));
  for (const s of res.spikes) console.log('  ', JSON.stringify(s));
  await browser.close();
  return { run: res, errors };
}

// Every doorway's run-up while its door is shut, drawn with the world beyond
// it and without: the pictures must be identical.
async function portal() {
  const out = {};
  for (const dream of [0, 18]) {
    const { browser, page, errors } = await open(`?manual&seed=11&god&dpr=1&runner=explorer&companion=fox&dream=${dream}`);
    for (const id of WORLDS) {
      const r = await page.evaluate((id) => {
        const g = window.__game;
        const gl = g.renderer.getContext();
        const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight;
        const a = new Uint8Array(W * H * 4), b = new Uint8Array(W * H * 4);
        if (g.state === 'title') g.start();
        g.runTime = 70;
        const seg = window.__into(id, 0);
        g.teleport(seg.end - 300);
        g.state = 'running';
        g.speed = g.speedAt(g.runTime);
        let frames = 0, shut = 0, worst = 0, diffs = 0;
        // (and what each way costs: draw calls, triangles, ms to draw and
        // wait for; the second of two draws of the same frame, so neither
        // pays for the other's uploads)
        const cost = { with: { calls: 0, tris: 0, ms: 0 }, without: { calls: 0, tris: 0, ms: 0 } };
        const draw = (open, into, c) => {
          g.portal.open = open;
          g.render();
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, into);
          g.renderer.info.reset();
          const t = performance.now();
          g.render();
          gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, into);
          c.ms += performance.now() - t;
          c.calls += g.renderer.info.render.calls;
          c.tris += g.renderer.info.render.triangles;
        };
        while (g.dist < seg.end && frames < 2000) {
          g.update(1 / 60);
          frames++;
          if (!g.portal.active || g.portal.open || frames % 6) continue;
          shut++;
          draw(true, a, cost.with);
          draw(false, b, cost.without);
          let n = 0;
          for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
          if (n) diffs++;
          worst = Math.max(worst, n);
        }
        const per = (c) => ({ calls: Math.round(c.calls / shut), ktris: Math.round(c.tris / shut / 1000), ms: +(c.ms / shut).toFixed(1) });
        return { door: seg.end, shutFramesCompared: shut, framesDiffering: diffs, worstBytes: worst, drawnThrough: per(cost.with), notDrawn: per(cost.without) };
      }, id);
      out[`${id}@dream${dream}`] = r;
      console.log(`${id.padEnd(13)} dream ${String(dream).padEnd(3)}`, JSON.stringify(r));
    }
    if (errors.length) console.log('errors:', errors.slice(0, 5));
    await browser.close();
  }
  return { portal: out };
}

// Restarts and a long run without drawing: leaks and slowdowns.
async function soak() {
  const { browser, page, errors } = await open('?manual&seed=3&god&dpr=1&runner=explorer&companion=fox');
  const res = await page.evaluate(() => {
    const g = window.__game;
    const heap = () => {
      window.gc?.();
      return Math.round(performance.memory.usedJSHeapSize / 1024);
    };
    for (let i = 0; i < 3; i++) window.__frame();
    const h0 = heap();
    const restarts = [];
    for (let k = 0; k < 20; k++) {
      g.state = 'crashed';
      g.restart();
      for (let i = 0; i < 240; i++) g.update(1 / 60);
      window.__frame();
      if (k % 5 === 4) restarts.push(heap());
    }
    // a long run: 25 minutes of play, updated (drawn every 30th frame)
    g.state = 'crashed';
    g.restart();
    const slow = [];
    let worst = 0;
    const per = [];
    for (let i = 0; i < 60 * 60 * 25; i++) {
      const t = performance.now();
      g.update(1 / 60);
      const u = performance.now() - t;
      if (i % 30 === 0) window.__frame();
      per.push(u);
      if (per.length === 3600) {
        slow.push(window.__stats(per).p95);
        per.length = 0;
      }
      if (u > worst) worst = u;
    }
    return { heapStartKB: h0, heapAfterRestartsKB: restarts, heapAfterLongRunKB: heap(), updateP95PerMinute: slow, worstUpdateMs: +worst.toFixed(1), dist: Math.round(g.dist), batchesOver: 0 };
  });
  console.log(JSON.stringify(res));
  await browser.close();
  return { soak: res, errors };
}

(async () => {
  const result = {};
  const jobs = what === 'all' ? ['worlds', 'doors', 'run', 'soak'] : [what];
  for (const j of jobs) {
    console.log(`--- ${j}`);
    const r = await { worlds, doors, run, soak, portal }[j]();
    Object.assign(result, r);
    if (r.errors?.length) console.log('errors:', r.errors.slice(0, 10));
  }
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(result, null, 1));
})();
