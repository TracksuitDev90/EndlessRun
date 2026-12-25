// Adaptive resolution, sharpness first. The picture is only ever softened a
// little, only for a GPU that really can't keep up with its pixels, and
// never for good:
//   - there is a floor (CONFIG.sharp.floor) it never goes under, however slow
//     the device: a frame rate that dips is a lesser evil than a game that
//     looks out of focus;
//   - a frame only counts as slow if it's the GPU that was slow: one the
//     script held up (a world being put together, the garbage collector) says
//     nothing about pixels, and a hitch is a hitch, not a trend. It takes
//     several windows of ~1.5 s in a row, each with one frame in five
//     dropped, before anything is stepped down (a notch: 0.25);
//   - a step down that doesn't make frames clearly quicker is taken back
//     (the browser is holding the rate down - Low Power Mode caps Safari near
//     30 - or the bottleneck isn't pixels), and none is tried again for a
//     good while;
//   - and it climbs back: a dozen seconds of clean frames and it tries a
//     notch higher, up to the display's own pixels. If that turns out too
//     much it comes back down and leaves that notch alone for a while,
//     longer each time. So a phone that got hot, or was busy with something
//     else for a minute, is sharp again a minute later.
// Changes are spaced out - a resolution change reallocates the canvas - and
// it never touches the frame rate itself. What it settles on is remembered on
// the device, and the next session starts a notch above it.

const KEY = 'er.quality.v3';
const OLD = ['er.quality.v1', 'er.quality.v2']; // (these could remember a blurred picture for good)
const STEP = 0.25;
const SLOW = 1 / 48.5; // a frame longer than this missed a 60 Hz refresh
const WINDOW = 1.5; // seconds
const bad = (dpr) => (dpr > 2 ? 0.1 : 0.2); // the share of slow frames that makes a window slow (above two pixels to one is a luxury, given up sooner)...
const GOOD = 0.04; // ...and for it to count as clean

// The GPU's name and a rough class, for the ?debug overlay and
// for where a device starts (CONFIG.sharp).
export function gpuClass(renderer) {
  let name = '';
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  } catch {
    /* hidden */
  }
  const n = name.toLowerCase();
  let tier = 'mid';
  const adreno = /adreno[^0-9]*(\d+)/.exec(n);
  const mali = /mali-?([gt])(\d+)/.exec(n);
  if (adreno) {
    const v = Number(adreno[1]);
    tier = v >= 730 || (v >= 640 && v < 700) ? 'high' : v < 616 ? 'low' : 'mid';
  } else if (mali) {
    const v = Number(mali[2]);
    tier = mali[1] === 't' || v < 57 ? 'low' : v >= 710 || (v >= 76 && v < 100) ? 'high' : 'mid';
  } else if (/immortalis|apple|xclipse/.test(n)) {
    tier = 'high';
  } else if (/powervr|videocore|vivante|swiftshader|llvmpipe/.test(n)) {
    tier = 'low';
  }
  return { name, tier };
}

export class Quality {
  // o: { deviceDpr, max, start, floor, fixedDpr, size: [w, h] in CSS pixels }
  constructor(o) {
    this.device = o.deviceDpr;
    this.maxDpr = Math.min(o.max ?? 2, o.deviceDpr);
    this.minDpr = Math.min(o.floor ?? 1, this.maxDpr);
    this.fixed = !!o.fixedDpr;
    this.clock = 0;
    this.cool = 2; // seconds before the first decision
    this.slowRun = 0; // windows in a row that were slow...
    this.goodRun = 0; // ...or clean
    this.held = 0; // seconds at this resolution
    this.trial = null; // { from, avg, share, up, tries, skip }: a change, being judged
    this.noDownUntil = 0; // (stepping down bought nothing: not before this)
    this.fails = 0;
    this.ceiling = Infinity; // a notch that proved too much...
    this.ceilingUntil = 0; // ...until this
    this.bumps = 0;
    this.clear();
    let dpr = o.fixedDpr || o.start || this.maxDpr;
    // (a big window starts lower: it's the number of pixels that costs)
    if (!this.fixed && o.size) dpr = Math.min(dpr, Math.sqrt(6e6 / Math.max(1, o.size[0] * o.size[1])));
    const saved = this.fixed ? null : this.load();
    if (saved !== null) dpr = saved + STEP;
    this.dpr = this.fixed ? dpr : this.snap(dpr);
    this.saved = saved === this.dpr;
  }

  clear() {
    this.frames = 0;
    this.time = 0;
    this.slow = 0;
  }

  // Leave out a stretch that isn't the game's own doing (a hidden tab).
  hold(seconds = 1) {
    this.cool = Math.max(this.cool, seconds);
    this.clear();
  }

  // Once per frame with the real time since the last one (seconds) and how
  // much of it the script took. easy: nothing rides on this frame (the title
  // screen), a good time to try more. Returns true when the resolution
  // changed (the caller resizes, before it next draws).
  sample(raw, js = 0, easy = false) {
    if (this.fixed || !(raw > 0) || raw > 0.25) return false;
    this.clock += raw;
    if (this.cool > 0) {
      this.cool -= raw;
      return false;
    }
    this.frames++;
    this.time += raw;
    this.held += raw;
    if (raw > SLOW && js < raw * 0.55) this.slow++;
    if (this.time < WINDOW) return false;
    const avg = this.time / this.frames;
    const share = this.slow / this.frames;
    this.clear();
    return this.judge(avg, share, easy);
  }

  judge(avg, share, easy) {
    const t = this.trial;
    if (t) {
      // (the first window after a change is the canvas settling in)
      if (t.skip-- > 0) return false;
      this.trial = null;
      if (t.up) {
        if (share <= 0.1) return false; // (it holds; the runs of windows below carry on judging it)
        this.tooMuch();
        return this.go(t.from);
      }
      if (avg > t.avg * 0.92 && share > t.share * 0.5) {
        // no better yet: one more step, or it's all put back
        const more = t.tries < 2 ? this.lower({ ...t, tries: t.tries + 1 }) : null;
        if (more !== null) return more;
        this.noDownUntil = this.fails++ ? Infinity : this.clock + 90;
        return this.go(t.from);
      }
    }
    this.slowRun = share > bad(this.dpr) ? this.slowRun + 1 : 0;
    this.goodRun = share < GOOD ? this.goodRun + 1 : 0;
    if (!this.saved && this.held > 15) this.save();
    if (this.slowRun >= (this.dpr > 2 ? 2 : 4) && this.clock >= this.noDownUntil) {
      this.slowRun = 0;
      this.tooMuch();
      return this.lower({ from: this.dpr, avg, share, tries: 1 }) || false;
    }
    if (this.goodRun >= (easy ? 3 : 8)) {
      this.goodRun = 0;
      if (this.clock >= this.ceilingUntil) this.ceiling = Infinity;
      const next = this.snap(this.dpr + STEP);
      if (next > this.dpr && next < this.ceiling) {
        this.trial = { from: this.dpr, up: true, skip: 1 };
        return this.go(next);
      }
    }
    return false;
  }

  // This notch isn't to be climbed back to for a while - longer each time.
  tooMuch() {
    this.ceiling = this.dpr;
    this.ceilingUntil = this.clock + 45 * 2 ** Math.min(this.bumps++, 4);
  }

  // A notch lower. (Returns whether the resolution changed, or null if there's
  // nothing left to give.)
  lower(trial) {
    const next = this.snap(this.dpr - STEP);
    if (next === this.dpr) return null;
    this.trial = { ...trial, skip: 1 };
    return this.go(next);
  }

  go(dpr) {
    this.slowRun = this.goodRun = 0;
    if (dpr === this.dpr) return false;
    this.dpr = dpr;
    this.cool = 1;
    this.held = 0;
    this.saved = false;
    return true;
  }

  // In notches, within its bounds - and at the top, the display's very own
  // pixels (2.625 on some phones), one to one.
  snap(v) {
    if (v >= this.maxDpr - 0.05) return this.maxDpr;
    return Math.max(this.minDpr, Math.round(v / STEP) * STEP);
  }

  load() {
    try {
      const v = Number(localStorage.getItem(KEY));
      return v > 0 ? v : null;
    } catch {
      return null;
    }
  }

  save() {
    this.saved = true;
    try {
      localStorage.setItem(KEY, String(this.dpr));
      for (const k of OLD) localStorage.removeItem(k);
    } catch {
      /* storage unavailable (private mode) */
    }
  }
}
