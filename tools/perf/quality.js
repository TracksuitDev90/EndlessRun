// The adaptive resolution (src/core/quality.js) played against made-up
// devices, minutes of frames in a moment: that a hitch, a busy script or a
// capped browser never softens the picture, that a slow GPU gives up only as
// much as it must and never goes under the floor, and that sharpness comes
// back once a phone has cooled down.
//
//   node tools/perf/quality.js
const path = require('path');
const { pathToFileURL } = require('url');

const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => (store[k] = String(v)),
  removeItem: (k) => delete store[k],
};

(async () => {
  const { Quality } = await import(pathToFileURL(path.join(__dirname, '../../src/core/quality.js')).href);
  let failed = 0;
  // a phone: 390 x 844 at three pixels to one, a GPU that takes `ms(t, dpr)` a frame, a script that takes `js(t, i)`, a display at `hz`
  function play(name, { ms, js = () => 3, hz = 60, secs = 300, o = {}, fresh = true, expect }) {
    if (fresh) for (const k of Object.keys(store)) delete store[k];
    const q = new Quality({ deviceDpr: 3, floor: 1.5, start: 2, max: 2.5, size: [390, 844], ...o });
    const first = q.dpr;
    let t = 0, i = 0, low = q.dpr, changes = 0;
    const at = [];
    while (t < secs) {
      const s = js(t, i);
      const need = Math.max(ms(t, q.dpr), s);
      const raw = Math.ceil(need / (1000 / hz) - 0.02) / hz;
      if (q.sample(raw, s / 1000, false)) changes++;
      t += raw;
      i++;
      low = Math.min(low, q.dpr);
      if (at.length < Math.floor(t / 30)) at.push(q.dpr);
    }
    const r = { first, last: q.dpr, low, changes, at };
    const ok = expect(r);
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(46)} ${first} -> ${q.dpr}, lowest ${low}, ${changes} changes  [${at.join(' ')}]`);
    return q;
  }
  const px = (k) => (t, dpr) => k * dpr * dpr;
  const rnd = ((s) => () => ((s = (s * 16807) % 2147483647) / 2147483647))(7);

  play('a fast phone climbs to its best', { ms: px(1.5), expect: (r) => r.last === 2.5 && r.low === 2 });
  play('hitches from the script cost nothing', { ms: px(2), js: () => (rnd() < 0.2 ? 24 : 4), expect: (r) => r.low === 2 && r.last === 2.5 });
  play('bursts of GPU hitches cost nothing', { ms: (t, d) => 2 * d * d + (t % 20 < 1.6 && rnd() < 0.5 ? 20 : 0), expect: (r) => r.low >= 2 });
  play('a browser held at 30 fps keeps its sharpness', { ms: (t, d) => 2 * d * d, hz: 30, expect: (r) => r.last >= 2 });
  play('a slow GPU gives up what it must', { ms: px(5), expect: (r) => r.last <= 2 && r.last >= 1.5 && r.changes < 14 });
  play('a hopeless one never goes under the floor', { ms: px(30), expect: (r) => r.low >= 1.5 });
  play('a phone that gets hot is sharp again after', { ms: (t, d) => (t > 60 && t < 150 ? 5.2 : 2.2) * d * d, secs: 420, expect: (r) => r.low < 2.5 && r.low >= 1.5 && r.last === 2.5 });
  play('an ordinary monitor stays at its own pixels', { ms: (t, d) => 30 * d * d, o: { deviceDpr: 1, max: 2 }, expect: (r) => r.low === 1 && r.last === 1 });
  play('an odd display ends one to one', { ms: px(1), o: { deviceDpr: 2.625, start: 2.5, max: 3 }, expect: (r) => r.last === 2.625 });
  for (const k of Object.keys(store)) delete store[k];
  store['er.quality.v2'] = '0.75';
  play('a blur an older version saved is forgotten', { ms: px(2), fresh: false, secs: 60, expect: (r) => r.first === 2 && !('er.quality.v2' in store) });
  for (const k of Object.keys(store)) delete store[k];
  play('  (a slow phone, and its next session)', { ms: px(5), expect: () => true });
  play('  what it settled on is remembered', { ms: px(5), fresh: false, expect: (r) => r.first <= 2.25 && r.low >= 1.5 });
  console.log(failed ? `${failed} failed` : 'all as they should be');
  process.exit(failed ? 1 : 0);
})();
