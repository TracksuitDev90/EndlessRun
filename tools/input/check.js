// The swipe tracker's own test (src/core/input.js): gestures played into it
// as the browser would deliver them - raw updates and frame events, their
// coalesced samples, a button pressed - and what it made of each checked.
//
// Serve the repository root (python3 -m http.server 8000), then:
//
//   node tools/input/check.js
const { chromium } = require('playwright');

(async () => {
  const base = process.env.URL || 'http://127.0.0.1:8000/';
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  // (any page of the site will do: the module is imported into it)
  await page.goto(base + 'tools/runner/view.html');
  await page.evaluate(() => { document.documentElement.innerHTML = '<head></head><body></body>'; });
  const results = await page.evaluate(async (base) => {
    const { Input } = await import(base + 'src/core/input.js');
    document.body.innerHTML = '<div id="pad" style="position:fixed;inset:0"></div><button id="btn" style="position:fixed;right:10px;bottom:10px;width:60px;height:60px"></button>';
    const pad = document.getElementById('pad');
    const btn = document.getElementById('btn');
    let got = [];
    const input = new Input(pad, { onAction: (a) => got.push(a), onTap: () => got.push('tap') });
    btn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      input.press(e, () => got.push('power'), btn);
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let id = 1;
    let clock = performance.now();
    // a touch: down at (x, y), then each step [dx, dy, ms] as its own
    // pointermove (with opts.raw, a pointerrawupdate first, then the frame's
    // pointermove repeating it with every sample since the last frame)
    async function touch(on, x, y, steps, opts = {}) {
      const pid = id++;
      const ev = (type, x, y, extra = {}) => new PointerEvent(type, { pointerId: pid, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, isPrimary: true, ...extra });
      on.dispatchEvent(ev('pointerdown', x, y));
      let frame = [];
      for (const [dx, dy, ms] of steps) {
        if (ms) await sleep(ms);
        x += dx;
        y += dy;
        if (opts.raw) {
          const r = ev('pointerrawupdate', x, y);
          frame.push(r);
          window.dispatchEvent(r);
          if (frame.length >= (opts.frame || 2)) {
            window.dispatchEvent(ev('pointermove', x, y, { coalescedEvents: frame }));
            frame = [];
          }
        } else window.dispatchEvent(ev('pointermove', x, y));
      }
      if (frame.length) window.dispatchEvent(ev('pointermove', x, y, { coalescedEvents: frame }));
      if (opts.hold) await sleep(opts.hold);
      window.dispatchEvent(ev('pointerup', x, y));
    }
    const cases = [];
    async function check(name, want, fn) {
      got = [];
      await fn();
      cases.push({ name, want: want.join(','), got: got.join(','), ok: want.join(',') === got.join(',') });
    }
    const steps = (n, dx, dy, ms = 8) => Array.from({ length: n }, () => [dx, dy, ms]);
    await check('a swipe left', ['left'], () => touch(pad, 200, 400, steps(6, -6, 0)));
    await check('a long swipe left is one move', ['left'], () => touch(pad, 300, 400, steps(30, -8, 1)));
    await check('a swipe up', ['up'], () => touch(pad, 200, 500, steps(6, 1, -6)));
    await check('left then up in one touch', ['left', 'up'], () => touch(pad, 300, 500, [...steps(5, -7, 0), ...steps(5, 0, -7)]));
    await check('across and straight back', ['left', 'right'], () => touch(pad, 300, 500, [...steps(6, -7, 0), ...steps(6, 7, 0)]));
    await check('right, then down, then left', ['right', 'down', 'left'], () => touch(pad, 100, 300, [...steps(5, 7, 0), ...steps(5, 0, 7), ...steps(5, -7, 0)]));
    await check('a slow drift back is no move', ['left'], () => touch(pad, 300, 500, [...steps(6, -7, 0), ...steps(12, 3, 0, 60)]));
    await check('a thumb settling after a swipe', ['up'], () => touch(pad, 200, 600, [...steps(5, 0, -8), [3, 2, 30], [-2, 3, 30], [4, -1, 30]]));
    await check('raw updates and coalesced frames: one move', ['left'], () => touch(pad, 300, 400, steps(10, -6, 0, 4), { raw: true, frame: 3 }));
    await check('raw + coalesced: left then up', ['left', 'up'], () => touch(pad, 300, 400, [...steps(5, -7, 0, 4), ...steps(5, 0, -7, 4)], { raw: true, frame: 4 }));
    await check('a quick flick (one move event short of the threshold)', ['right'], () => touch(pad, 100, 400, [[14, 0, 8]]));
    await check('a tap on the road', ['tap'], () => touch(pad, 200, 400, [[1, 1, 20]]));
    const bx = 390 - 40, by = 844 - 40;
    await check('a tap on a button', ['power'], () => touch(btn, bx, by, [[2, 1, 30]]));
    await check('a thumb resting on a button, then lifted', [], () => touch(btn, bx, by, [[1, 1, 30]], { hold: 700 }));
    await check('a swipe from a button', ['up'], () => touch(btn, bx, by, steps(5, 0, -7)));
    await check('a short slide off a button is a flick, not a tap', ['left'], () => touch(btn, bx, by, [[-9, 0, 30]]));
    // (pressed by its left edge, lifted just outside it: too short for a flick)
    await check('pressed on a button, lifted off it', [], () => touch(btn, 390 - 10 - 60 + 2, by, [[-6, 0, 30]]));
    return cases;
  }, base);
  let bad = 0;
  for (const c of results) {
    if (!c.ok) bad++;
    console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.got || '-'}${c.ok ? '' : ` (wanted ${c.want || '-'})`}`);
  }
  await browser.close();
  process.exit(bad ? 1 : 0);
})();
