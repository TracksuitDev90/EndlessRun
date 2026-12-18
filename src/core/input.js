// Swipe + keyboard input. A swipe fires the moment the finger has travelled
// far enough (not on release), which is what makes touch controls feel
// immediate. Mouse drags work the same way on desktop.
//
// Every gesture - one that starts on the game, or one that starts on a
// companion's ability button - goes through this one tracker, so a single
// touch is only ever one thing: a swipe (a move), or a tap. A touch that
// starts on a button is a swipe exactly as anywhere else the moment it
// travels far enough (or flicks on release); only if it barely moves, and
// the finger lifts inside that same button soon after, is it the button's
// tap - a thumb come to rest on a button, or a swipe that started on one
// and fell short, never fires an ability.
//
// Rapid moves:
//   - the pointer is read as soon as the browser has it: pointerrawupdate
//     where there is one (Chrome: a sample the moment it arrives rather
//     than once a frame, up to a frame sooner), and every sample a frame's
//     event holds (getCoalescedEvents), so a quick flick is seen where it
//     really turned, not where the frame happened to catch it;
//   - one touch can be several moves: once a swipe has fired, the finger
//     carrying on in a new direction - left then up, or across and straight
//     back - fires that too, as soon as it's travelled far enough again,
//     quickly enough to be meant (a slow drift, or a thumb settling, never
//     is). Carrying on the same way is the same swipe: a long swipe is
//     never two lane changes.

const CHAIN_MS = 240; // a further move in one touch: this quick from the last turn
const CHAIN_K = 1.15; // and this much further than the first move's threshold
const TAP_K = 0.45; // a button's tap: no further than this share of the threshold
const TAP_MS = 550; // and lifted this soon after it went down

export class Input {
  constructor(target, { onAction, onTap }) {
    this.onAction = onAction;
    this.onTap = onTap || (() => {});
    this.pointers = new Map();
    this.enabled = true;

    const opts = { passive: false };
    target.addEventListener('pointerdown', (e) => this.down(e), opts);
    // (move, lift and cancel are heard on the window, wherever the pointer
    // is captured - the game, or the button it went down on; a move as
    // soon as it's known where the browser says so first, and as the
    // frame's event as well - samples already seen are passed over)
    const move = (e) => this.move(e);
    if ('onpointerrawupdate' in window) window.addEventListener('pointerrawupdate', move, opts);
    window.addEventListener('pointermove', move, opts);
    window.addEventListener('pointerup', (e) => this.up(e), opts);
    window.addEventListener('pointercancel', (e) => this.cancel(e), opts);
    // stop iOS from scrolling / zooming / showing callouts
    target.addEventListener('touchstart', (e) => e.preventDefault(), opts);
    target.addEventListener('touchmove', (e) => e.preventDefault(), opts);
    target.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keydown', (e) => this.key(e));
  }

  threshold(type) {
    const short = Math.min(window.innerWidth, window.innerHeight);
    return Math.max(type === 'mouse' ? 26 : 18, short * 0.04);
  }

  down(e) {
    this.track(e, null, null);
  }

  // A pointer going down on a button (el) that is tapped by lifting inside
  // it again (tap): from here on it's tracked like any other.
  press(e, tap, el) {
    this.track(e, tap, el);
  }

  track(e, tap, el) {
    if (!this.enabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const t = performance.now();
    // (x, y: where the move being made is measured from - where the touch
    // went down, then where the last move fired or turned; ox, oy: where it
    // went down)
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, ox: e.clientX, oy: e.clientY, t, at: t, seen: e.timeStamp, fired: false, dir: null, type: e.pointerType, tap, el });
    el?.classList.add('press');
    try {
      // (a button keeps the pointer itself, not the icon inside it that
      // was touched)
      (el || e.target).setPointerCapture?.(e.pointerId);
    } catch {
      /* not capturable */
    }
  }

  // which way a travel of (dx, dy) is
  dirOf(dx, dy) {
    if (Math.abs(dx) > Math.abs(dy) * 0.9) return dx < 0 ? 'left' : 'right';
    return dy < 0 ? 'up' : 'down';
  }

  swipe(dx, dy) {
    this.onAction(this.dirOf(dx, dy));
  }

  move(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p || !this.enabled) return;
    const seen = p.seen;
    const list = e.getCoalescedEvents?.();
    if (list && list.length > 1) for (const s of list) this.sample(p, s.clientX, s.clientY, s.timeStamp);
    // (and the event itself: its own position is the newest - and should a
    // browser's samples carry no usable time, they're all passed over and
    // this one alone is taken, as if there were no samples)
    if (p.seen === seen || e.timeStamp > p.seen) this.sample(p, e.clientX, e.clientY, e.timeStamp);
  }

  // One position of the pointer, at time ts (the event's own clock: samples
  // older than the last one taken - the frame's event repeating what the
  // raw updates already said - are passed over).
  sample(p, x, y, ts) {
    // (a browser that gives no time at all: every sample is taken)
    if (ts > 0) {
      if (!(ts > p.seen)) return;
      p.seen = ts;
    }
    const th = this.threshold(p.type);
    const dx = x - p.x;
    const dy = y - p.y;
    const d2 = dx * dx + dy * dy;
    const now = performance.now();
    if (!p.fired) {
      if (d2 < th * th) return;
      p.fired = true;
      // (it's a swipe now: the button it started on lets go)
      p.el?.classList.remove('press');
      this.fire(p, this.dirOf(dx, dy), x, y, now);
      return;
    }
    // After a swipe: carrying on the way it went moves the mark along with
    // the finger (a turn is measured from wherever it turns); a new way,
    // far and quick enough, is the next move.
    const dir = this.dirOf(dx, dy);
    if (dir === p.dir) {
      p.x = x;
      p.y = y;
      p.at = now;
      return;
    }
    const th2 = th * CHAIN_K;
    if (d2 >= th2 * th2) {
      if (now - p.at <= CHAIN_MS) this.fire(p, dir, x, y, now);
      else {
        // (too slow to be a flick: the finger just wandered)
        p.x = x;
        p.y = y;
        p.at = now;
      }
    } else if (now - p.at > CHAIN_MS) {
      // (resting, or creeping: whatever comes next is measured from here)
      p.x = x;
      p.y = y;
      p.at = now;
    }
  }

  fire(p, dir, x, y, now) {
    p.dir = dir;
    p.x = x;
    p.y = y;
    p.at = now;
    this.onAction(dir);
  }

  up(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    // (the last stretch, if the lift is the first the page hears of it)
    if (this.enabled) this.sample(p, e.clientX, e.clientY, e.timeStamp);
    this.pointers.delete(e.pointerId);
    p.el?.classList.remove('press');
    if (!this.enabled || p.fired) return;
    // A quick flick can end before a move event crosses the threshold.
    const dx = e.clientX - p.ox;
    const dy = e.clientY - p.oy;
    const th = this.threshold(p.type);
    const flick = th * (p.el ? TAP_K : 0.6);
    const held = performance.now() - p.t;
    if (dx * dx + dy * dy >= flick * flick) {
      this.swipe(dx, dy);
    } else if (p.el) {
      // a button's tap: a quick press, lifted inside the button it went
      // down on
      const r = p.el.getBoundingClientRect();
      if (held <= TAP_MS && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) p.tap?.();
    } else if (held < 400) {
      this.onTap();
    }
  }

  // The system took the touch (a gesture, a call, the page hidden): nothing.
  cancel(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    this.pointers.delete(e.pointerId);
    p.el?.classList.remove('press');
  }

  key(e) {
    if (!this.enabled || e.repeat) return;
    const map = {
      ArrowLeft: 'left', KeyA: 'left',
      ArrowRight: 'right', KeyD: 'right',
      ArrowUp: 'up', KeyW: 'up', Space: 'up',
      ArrowDown: 'down', KeyS: 'down', ShiftLeft: 'down', ShiftRight: 'down',
      // the companion's abilities
      Digit1: 'power0', Digit2: 'power1', Digit3: 'power2',
      Numpad1: 'power0', Numpad2: 'power1', Numpad3: 'power2',
    };
    const a = map[e.code];
    if (a) {
      e.preventDefault();
      this.onAction(a);
    } else if (e.code === 'Enter') {
      this.onTap();
    } else if (e.code === 'Escape' || e.code === 'KeyP') {
      this.onAction('pause');
    }
  }
}
