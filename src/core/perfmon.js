// ?perf: the frame-time diagnostic. Every frame is timed in its parts - the
// simulation, the work done ahead (see game/prep.js) and what it was, the
// drawing - and every frame that came late enough to be felt (a hitch) is
// noted with what was going on: the world, how far in, what the frame
// before it did (a late frame is the last frame's work showing), what was
// compiled or put on the GPU, a doorway crossed, the resolution changed, a
// world that had to be finished at once - and from that, its likely cause.
// It's all kept per world, so a world that hitches more than the rest
// stands out.
//
// A small panel at the bottom left shows the frame rate and the latest
// hitch; tapped, every world's frame-time spread and the hitches. "save"
// downloads the whole report (JSON), "copy" puts it on the clipboard; in
// the console, window.__perf.report() gives it too. Only loaded with the
// flag: without it, none of this runs.

const RING = 900; // the last frames kept (about 15 s), for the report's tail
const SPIKES = 300; // the hitches kept (the latest)
const BINS = 200; // frame-time histogram: half-millisecond bins to 100 ms, then one for the rest

function hist() {
  return new Uint32Array(BINS + 1);
}
function binOf(ms) {
  return Math.min(BINS, Math.floor(ms * 2));
}
function quantile(h, n, p) {
  if (!n) return 0;
  const k = Math.ceil(p * n);
  let s = 0;
  for (let i = 0; i <= BINS; i++) {
    s += h[i];
    if (s >= k) return i >= BINS ? 100 : (i + 1) / 2;
  }
  return 100;
}

export class PerfMonitor {
  constructor({ game, renderer, pacer, quality, gpu }) {
    this.game = game;
    this.renderer = renderer;
    this.pacer = pacer;
    this.quality = quality;
    this.gpu = gpu;
    this.t0 = performance.now();
    this.reset();
    this.lastNow = -1;
    this.open = false;
    this.skipNext = true;
    // (a hidden tab's frames stop: the first one back is no hitch)
    document.addEventListener('visibilitychange', () => (this.skipNext = true));
    window.addEventListener('resize', () => this.note('resize'));
    this.observe();
    this.panel();
    window.__perf = this;
  }

  reset() {
    this.worlds = new Map();
    this.all = this.stats('all');
    this.spikes = [];
    this.ring = [];
    this.prev = null;
    this.events = [];
    this.loaf = [];
    this.since = performance.now();
    this.seenWorld = null;
    this.seenState = null;
    this.seenDpr = null;
    this.seenPortal = false;
    this.late = this.game.late;
  }

  stats(id) {
    return { id, n: 0, h: hist(), late: 0, hitches: 0, worst: 0, js: 0, up: 0, prep: 0, draw: 0, calls: 0, tris: 0, time: 0 };
  }

  // something that happened, put down against the frame being made
  note(what) {
    this.events.push(what);
  }

  // Long Animation Frames (where there are): what scripts held a frame up,
  // including the work that isn't the game's own frame (a message from the
  // worker taken in, a module parsed, a timer)
  observe() {
    try {
      if (!PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) return;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          this.loaf.push({
            start: e.startTime,
            end: e.startTime + e.duration,
            blocking: Math.round(e.blockingDuration),
            scripts: (e.scripts || [])
              .filter((s) => s.duration > 4)
              .sort((a, b) => b.duration - a.duration)
              .slice(0, 3)
              .map((s) => `${Math.round(s.duration)}ms ${s.invoker || s.invokerType || ''} ${(s.sourceURL || '').replace(/^.*\//, '').replace(/\?.*$/, '')}${s.sourceFunctionName ? ':' + s.sourceFunctionName : ''}`.trim()),
          });
          if (this.loaf.length > 40) this.loaf.shift();
        }
      }).observe({ type: 'long-animation-frame', buffered: false });
      this.hasLoaf = true;
    } catch {
      /* not here */
    }
  }

  // At the top of each requestAnimationFrame callback that makes a frame.
  begin(now) {
    // (a frame begun and never finished was skipped - the pause card - so
    // the next interval isn't this frame's work showing)
    if (this.open) this.prev = null;
    this.open = true;
    this.interval = this.lastNow < 0 || this.skipNext ? -1 : now - this.lastNow;
    this.lastNow = now;
    this.skipNext = false;
    this.game.prep.ran = 0;
    const r = this.renderer.info;
    this.programs = r.programs?.length ?? 0;
    this.geometries = r.memory.geometries;
    this.textures = r.memory.textures;
    this.heap = performance.memory?.usedJSHeapSize ?? 0;
    // the frame before: the interval just ended is its work showing
    if (this.prev && this.interval > 0) this.close(this.prev, this.interval);
  }

  // After the frame's drawn: up (ms simulating), draw (ms rendering, the
  // work ahead included).
  end(up, draw) {
    if (!this.open) return;
    this.open = false;
    const g = this.game;
    const r = this.renderer.info;
    if (g.current.id !== this.seenWorld) {
      if (this.seenWorld) this.note(`door into ${g.current.id}`);
      this.seenWorld = g.current.id;
    }
    if (g.state !== this.seenState) {
      if (this.seenState) this.note(`${this.seenState} -> ${g.state}`);
      this.seenState = g.state;
    }
    if (this.quality.dpr !== this.seenDpr) {
      if (this.seenDpr) this.note(`dpr ${this.seenDpr} -> ${this.quality.dpr}`);
      this.seenDpr = this.quality.dpr;
    }
    const drawn = !!(g.portal.active && (g.portal.drawn ?? true));
    if (drawn !== this.seenPortal) {
      this.note(drawn ? 'next world drawn through the door' : 'door through');
      this.seenPortal = drawn;
    }
    if (g.late !== this.late) {
      this.note('a world finished at once (not ready in time)');
      this.late = g.late;
    }
    const programs = (r.programs?.length ?? 0) - this.programs;
    if (programs > 0) this.note(`${programs} shader${programs > 1 ? 's' : ''} compiled`);
    const geos = r.memory.geometries - this.geometries;
    if (geos > 0) this.note(`${geos} geometr${geos > 1 ? 'ies' : 'y'} put on the GPU`);
    const tex = r.memory.textures - this.textures;
    if (tex > 0) this.note(`${tex} texture${tex > 1 ? 's' : ''} put on the GPU`);
    if (g.splash?.active) this.note('splash');
    if (g.warp?.active) this.note('warp');
    const heap = performance.memory?.usedJSHeapSize ?? 0;
    const f = {
      at: +((performance.now() - this.t0) / 1000).toFixed(2),
      world: g.current.id,
      dist: Math.round(g.dist),
      state: g.state,
      up: +up.toFixed(2),
      prep: +g.prep.ran.toFixed(2),
      job: g.prep.ran > 0 ? g.prep.lastKey + (g.prep.lastStep || '') : '',
      draw: +(draw - g.prep.ran).toFixed(2),
      calls: r.render.calls,
      tris: r.render.triangles,
      dpr: this.quality.dpr,
      // (the heap falling between this frame's start and end: a collection)
      gc: this.heap && heap < this.heap - 1e6 ? Math.round((this.heap - heap) / 1e6) : 0,
      events: this.events,
      interval: 0,
    };
    this.events = [];
    this.prev = f;
  }

  // A frame's record, now that the time until the next frame is known.
  close(f, interval) {
    f.interval = +interval.toFixed(2);
    this.prev = null;
    this.ring.push(f);
    if (this.ring.length > RING) this.ring.shift();
    // (only a game being played counts toward the worlds' numbers: the
    // title screen and the pause card are told apart)
    const N = this.pacer.nominal * 1000;
    const late = interval > N * 1.6;
    const hitch = interval > N * 2 + 2;
    const js = f.up + f.prep + f.draw;
    for (const s of [this.all, this.world(f.world + (f.state === 'running' ? '' : ` (${f.state})`))]) {
      s.n++;
      s.h[binOf(interval)]++;
      if (late) s.late++;
      if (hitch) s.hitches++;
      s.worst = Math.max(s.worst, interval);
      s.js += js;
      s.up += f.up;
      s.prep += f.prep;
      s.draw += f.draw;
      s.calls += f.calls;
      s.tris += f.tris;
      s.time += interval;
    }
    if (hitch) {
      const spike = { ...f, nominal: +N.toFixed(1), cause: this.cause(f, interval, N) };
      const loaf = this.loaf.filter((l) => l.end > this.lastNow - interval - 50 && l.start < this.lastNow);
      if (loaf.length) spike.scripts = loaf.flatMap((l) => l.scripts).slice(0, 4);
      this.spikes.push(spike);
      if (this.spikes.length > SPIKES) this.spikes.shift();
      this.lastSpike = spike;
    }
  }

  world(id) {
    let s = this.worlds.get(id);
    if (!s) this.worlds.set(id, (s = this.stats(id)));
    return s;
  }

  // The likeliest reason a frame came late, from what it did.
  cause(f, interval, N) {
    const js = f.up + f.prep + f.draw;
    const ev = f.events.join(' ');
    if (/finished at once/.test(ev)) return `a world finished at once (${f.job || 'prep'})`;
    if (js < N * 0.6) {
      // the frame's own script was quick: the time went elsewhere
      if (/compiled/.test(ev)) return 'shader compile (driver)';
      if (/resize|dpr/.test(ev)) return 'resolution change';
      if (f.gc) return `garbage collection (${f.gc} MB)`;
      if (/GPU/.test(ev)) return 'GPU upload';
      return 'outside the frame (GPU, GC or the browser)';
    }
    if (f.prep >= Math.max(f.up, f.draw)) return `work ahead: ${f.job || '?'}`;
    if (/compiled/.test(ev)) return 'shader compile';
    if (f.up >= f.draw) return 'simulation (update)';
    return `drawing (${f.calls} calls, ${Math.round(f.tris / 1000)}k tris)`;
  }

  // --- the report ----------------------------------------------------------------
  summary(s) {
    const n = s.n || 1;
    return {
      world: s.id,
      frames: s.n,
      fps: s.time ? +((1000 * s.n) / s.time).toFixed(1) : 0,
      p50: quantile(s.h, s.n, 0.5),
      p95: quantile(s.h, s.n, 0.95),
      p99: quantile(s.h, s.n, 0.99),
      worst: +s.worst.toFixed(1),
      latePct: +((100 * s.late) / n).toFixed(2),
      hitches: s.hitches,
      hitchesPerMin: s.time ? +((s.hitches * 60000) / s.time).toFixed(2) : 0,
      jsMs: +(s.js / n).toFixed(2),
      updateMs: +(s.up / n).toFixed(2),
      prepMs: +(s.prep / n).toFixed(2),
      drawMs: +(s.draw / n).toFixed(2),
      calls: Math.round(s.calls / n),
      tris: Math.round(s.tris / n),
    };
  }

  report() {
    const causes = {};
    for (const s of this.spikes) causes[s.cause.replace(/\(.*\)|: .*/, '').trim()] = (causes[s.cause.replace(/\(.*\)|: .*/, '').trim()] || 0) + 1;
    return {
      when: new Date().toISOString(),
      seconds: Math.round((performance.now() - this.since) / 1000),
      device: {
        ua: navigator.userAgent,
        gpu: this.gpu?.name,
        tier: this.gpu?.tier,
        screen: `${screen.width}x${screen.height}@${devicePixelRatio}`,
        view: `${innerWidth}x${innerHeight}`,
        dpr: this.quality.dpr,
        hz: Math.round(1 / this.pacer.nominal),
        cores: navigator.hardwareConcurrency,
        memoryGB: navigator.deviceMemory,
        worker: !this.game.builds?.broken,
        longAnimationFrames: !!this.hasLoaf,
      },
      overall: this.summary(this.all),
      worlds: [...this.worlds.values()].map((s) => this.summary(s)).sort((a, b) => b.hitchesPerMin - a.hitchesPerMin),
      causes,
      hitches: this.spikes,
      recentFrames: this.ring.slice(-300),
    };
  }

  save() {
    const blob = new Blob([JSON.stringify(this.report(), null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `endlessrun-perf-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  }

  async copy() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(this.report()));
      this.flash('copied');
    } catch {
      this.flash('copy failed: use save');
    }
  }

  // --- the panel ----------------------------------------------------------------------
  panel() {
    const box = document.createElement('div');
    box.id = 'perf';
    box.setAttribute('aria-hidden', 'true');
    box.style.cssText =
      'position:fixed;left:calc(6px + env(safe-area-inset-left));top:calc(6px + env(safe-area-inset-top));z-index:9999;' +
      'max-width:calc(100vw - 12px);max-height:calc(100vh - 12px);overflow:auto;padding:5px 7px;border-radius:6px;' +
      'background:rgba(10,8,20,.72);color:#fff;font:10px/1.35 ui-monospace,Menlo,Consolas,monospace;' +
      'pointer-events:auto;touch-action:manipulation;-webkit-user-select:none;user-select:none';
    const text = document.createElement('pre');
    text.style.cssText = 'margin:0;white-space:pre';
    const bar = document.createElement('div');
    bar.style.cssText = 'display:none;gap:6px;margin-top:5px';
    for (const [label, fn] of [
      ['save', () => this.save()],
      ['copy', () => this.copy()],
      ['reset', () => this.reset()],
    ]) {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'font:inherit;color:#fff;background:rgba(255,255,255,.16);border:0;border-radius:4px;padding:4px 9px';
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        fn();
      });
      bar.appendChild(b);
    }
    box.append(text, bar);
    // (tapped: open or close; nothing reaches the game under it)
    box.addEventListener('pointerdown', (e) => e.stopPropagation());
    box.addEventListener('click', () => {
      this.expanded = !this.expanded;
      bar.style.display = this.expanded ? 'flex' : 'none';
      this.draw();
    });
    document.body.appendChild(box);
    this.text = text;
    this.expanded = false;
    setInterval(() => this.draw(), 500);
  }

  flash(msg) {
    this.flashMsg = msg;
    this.flashUntil = performance.now() + 1500;
    this.draw();
  }

  draw() {
    const o = this.summary(this.all);
    const s = this.lastSpike;
    // (narrow enough for a phone held upright: ~60 characters a line)
    let t = `${o.fps.toFixed(0)} fps  p95 ${o.p95}  worst ${o.worst.toFixed(0)}ms  dpr ${this.quality.dpr}\n` + `hitches ${o.hitches} (${o.hitchesPerMin}/min)  late ${o.latePct}%`;
    if (s) t += `\nlast ${s.interval.toFixed(0)}ms ${s.world} ${s.dist}m\n  ${s.cause}`.slice(0, 130);
    if (this.flashUntil > performance.now()) t += `\n${this.flashMsg}`;
    if (this.expanded) {
      t += '\n\nworld        fps  p95  p99 late hitch worst   js prep';
      for (const w of [...this.worlds.values()].map((x) => this.summary(x))) {
        t += `\n${w.world.replace(' (', '(').slice(0, 11).padEnd(11)} ${String(w.fps.toFixed(0)).padStart(4)} ${String(w.p95).padStart(4)} ${String(w.p99).padStart(4)} ${w.latePct.toFixed(0).padStart(3)}% ${String(w.hitches).padStart(5)} ${w.worst.toFixed(0).padStart(5)} ${w.jsMs.toFixed(1).padStart(4)} ${w.prepMs.toFixed(1).padStart(4)}`;
      }
      t += '\n\nlatest hitches';
      for (const h of this.spikes.slice(-6).reverse()) {
        t += `\n${h.at.toFixed(0).padStart(4)}s ${h.interval.toFixed(0).padStart(4)}ms ${h.world} ${h.dist}m`;
        t += `\n      ${h.cause}`.slice(0, 66);
        if (h.events.length) t += `\n      ${h.events.join(', ')}`.slice(0, 66);
      }
    }
    this.text.textContent = t;
  }
}
