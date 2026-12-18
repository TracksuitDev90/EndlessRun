// The moves must be the same moves at any frame rate, and through dropped
// frames: a jump as high and as long, a dodge as quick, a slide as long, and
// a collision where it was. This plays the same run - the same seed, the same
// moves at the same moments - at 30, 60, 120 and 144 frames a second, and at
// 60 with frames dropped (every other frame twice as long; a 100 ms hitch
// every second or so; jitter), and compares each with 60:
//   apex      how high the first jump rose (m)
//   air       how long it was in the air (s; takeoff to touchdown, worked
//             out within the frame it landed in)
//   dodge     how long a lane change took to get within 5 cm of its lane (s)
//   slide     how long a slide kept the runner low (s)
//   hit       how far the run had gone when the first obstacle it ran into
//             was hit, running into it on purpose (m)
// Every difference has to be within what the frame itself can account for
// (a move is only ever started on a frame).
//
// Serve the repository root (python3 -m http.server 8000), then:
//
//   node tools/input/framerate.js
const { chromium } = require('playwright');

const base = process.env.URL || 'http://127.0.0.1:8000/';

// frame intervals (s), as a function of the frame's number
const PROFILES = {
  '60 Hz': () => 1 / 60,
  '30 Hz': () => 1 / 30,
  '120 Hz': () => 1 / 120,
  '144 Hz': () => 1 / 144,
  'every other frame dropped': (i) => (i % 2 ? 2 / 60 : 1 / 60),
  '100 ms hitch every 1.2 s': (i) => (i % 72 === 71 ? 0.1 : 1 / 60),
  'jitter (8-25 ms)': (i) => 0.008 + 0.017 * ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1,
};

(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 160, height: 240 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base + '?manual&seed=9&runner=explorer&companion=none');
  await page.waitForFunction(() => window.__game && window.__step, null, { timeout: 600000 });
  const out = {};
  for (const [name, fn] of Object.entries(PROFILES)) {
    out[name] = await page.evaluate((src) => {
      const step = eval(src);
      const g = window.__game;
      const p = g.player;
      // a fresh run, past the first run's lessons
      g.state = 'crashed';
      g.restart();
      if (g.state === 'title') g.start();
      g.god = true;
      let t = 0;
      let i = 0;
      const tick = () => {
        const dt = step(i++);
        g.update(dt);
        t += dt;
        return dt;
      };
      const until = (T) => {
        while (t < T) tick();
      };
      // settle into the run
      until(2);
      const r = {};
      // a jump: its height, and its time in the air
      until(3);
      g.action('up');
      const t0 = t;
      let apex = p.y;
      let land = null;
      let prevY = p.y;
      while (t < t0 + 3 && land === null) {
        const before = t;
        tick();
        apex = Math.max(apex, p.y);
        if (p.grounded && prevY > p.groundY + 1e-4) {
          // within the frame: where on its fall the ground was crossed
          const f = p.from.fall;
          const k = prevY - f > 1e-6 ? Math.min(1, Math.max(0, (prevY - p.groundY) / (prevY - f))) : 1;
          land = before + k * (t - before);
        }
        prevY = p.y;
      }
      r.apex = apex;
      r.air = land - t0;
      // a dodge: from the swipe until within 5 cm of the lane
      until(6);
      const lane = p.lane;
      g.action('left');
      const t1 = t;
      // (where the lane is: where they settle)
      const path = [[t, p.x]];
      while (t < t1 + 1.5) {
        tick();
        path.push([t, p.x]);
      }
      const tx = p.x;
      let reached = null;
      for (let k = 1; k < path.length && reached === null; k++) {
        const a = Math.abs(path[k - 1][1] - tx) - 0.05, b = Math.abs(path[k][1] - tx) - 0.05;
        if (b <= 0) reached = path[k - 1][0] + (a > 0 && a - b > 1e-9 ? a / (a - b) : 1) * (path[k][0] - path[k - 1][0]);
      }
      r.dodge = reached - t1;
      r.lanes = `${lane}->${p.lane}`;
      // a slide: how long it keeps the runner low
      until(9);
      g.action('down');
      const t2 = t;
      let up = null;
      while (t < t2 + 3 && up === null) {
        const before = t;
        tick();
        if (!p.sliding) up = (before + t) / 2;
      }
      r.slide = up - t2;
      // into the first obstacle there is, on purpose: where it hit
      g.god = false;
      const hitAt = { d: null };
      const was = g.stumble.bind(g);
      g.stumble = (soft) => {
        if (hitAt.d === null) hitAt.d = g.dist;
        g.stumble = was;
        g.god = true;
        return was(soft);
      };
      const t3 = t;
      while (t < t3 + 120 && hitAt.d === null && g.state === 'running') tick();
      if (hitAt.d === null && g.state === 'crashed') hitAt.d = g.dist;
      r.hit = hitAt.d;
      r.speedAtHit = g.speed;
      g.stumble = was;
      r.frames = i;
      return r;
    }, `(${fn.toString()})`);
  }
  await browser.close();
  const ref = out['60 Hz'];
  let bad = 0;
  const row = (n, r) => {
    // what one frame of this profile can account for: a move only starts on
    // a frame (up to the longest interval late), the hit is checked swept
    // along the step but the run's distance moves on whole steps
    const dtMax = Math.max(...Array.from({ length: 400 }, (_, i) => PROFILES[n](i)));
    const tolT = dtMax + 1 / 60 + 0.002;
    const checks = [
      ['apex', Math.abs(r.apex - ref.apex) < 0.02, `${r.apex.toFixed(3)} m`],
      ['air', Math.abs(r.air - ref.air) < 0.004, `${r.air.toFixed(3)} s`],
      ['dodge', Math.abs(r.dodge - ref.dodge) < tolT, `${r.dodge.toFixed(3)} s`],
      ['slide', Math.abs(r.slide - ref.slide) < tolT, `${r.slide.toFixed(3)} s`],
      ['hit', r.hit !== null && Math.abs(r.hit - ref.hit) < r.speedAtHit * tolT + 0.3, r.hit === null ? 'none' : `${r.hit.toFixed(2)} m`],
    ];
    const fails = checks.filter((c) => !c[1]).map((c) => c[0]);
    if (fails.length) bad++;
    console.log(`${fails.length ? 'FAIL' : 'ok  '} ${n.padEnd(27)} ${checks.map((c) => `${c[0]} ${c[2]}`).join('  ')}${fails.length ? '   <- ' + fails.join(', ') : ''}`);
  };
  for (const [n, r] of Object.entries(out)) row(n, r);
  if (errors.length) console.log('errors:', errors.slice(0, 5));
  process.exit(bad || errors.length ? 1 : 0);
})();
