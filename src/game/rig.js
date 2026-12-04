// Small helpers shared by the runner's animation and secondary motion.

export const TAU = Math.PI * 2;

export const damp = (a, b, k, dt) => a + (b - a) * (1 - Math.exp(-k * dt));
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
// What's left of a spin's angle once its whole turns are taken off. A spin
// that has come full circle is back to exactly 0: plain % TAU leaves a float
// hair short of a full turn after some counts of them (15 turns % TAU is
// 6.2831853071795...), and "still turning" read off that lifted the bunny
// clear of the road for a roll he wasn't doing.
export const turnRem = (a) => {
  const r = a % TAU;
  return Math.abs(r) < 1e-9 || Math.abs(Math.abs(r) - TAU) < 1e-9 ? 0 : r;
};
export const smooth = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

// The way along a rope's segment v (its two particles' difference; made
// unit in place), for the bone laid along it. A segment crushed to a
// fraction of its length - a sash folded against a thigh in a slide, its
// particles pressed together - points nowhere in particular, and the bone
// turned to it flipped end for end in a frame; so below half its rest length
// len it leans on the way it pointed last frame (prev, kept up to date here;
// zero until the first frame), the more the shorter it is. A segment at its
// length is untouched.
export const segDir = (v, len, prev) => {
  const lean = 0.5 * len - v.length();
  if (lean > 0 && prev.lengthSq() > 0) v.addScaledVector(prev, 2 * lean);
  if (v.lengthSq() < 1e-12) v.copy(prev.lengthSq() > 0 ? prev : v.set(0, -1, 0));
  v.normalize();
  prev.copy(v);
  return v;
};

// The share of the way to slerp quaternion a toward b, for w: laying a
// solved limb over its pose. A slerp goes the shortest way round, and with
// the two near half a turn apart that way flips from one side to the other
// between frames - and the limb with it, by as much as w of the turn (a
// sliver of a fading blend threw her hand off the board's rail). So there,
// and only there, the share is eased to all or nothing, whichever it's
// nearer: at either end the way round makes no difference.
export const slerpShare = (a, b, w) => {
  const c = Math.abs(a.dot(b));
  return c >= 0.3 ? w : w + (Math.round(w) - w) * (1 - smooth(0, 0.3, c));
};

// Damped spring follower. Low zeta = bouncy overshoot; it is what makes limbs
// feel loose rather than driven.
//
// Every spring in the game was tuned by eye as an implicit Euler step taken
// 60 times a second - and an implicit Euler spring moves differently at every
// other step size (taken 30 times a second its numerical damping slows and
// deadens it: an arm's follow-through rang at ~2.7 Hz instead of ~3.5; taken
// 120 times a second it was livelier than tuned; a dropped frame gave it a
// hiccup of its own). So that tuned motion is now solved exactly for any
// step: relative to a target held over the step, one 60 Hz implicit Euler
// step is a linear map M of (offset, velocity), and a step of dt is that map
// raised to the power dt / (1/60) - at 60 fps exactly what it was, and the
// same motion at 30, 90, 120 fps or through a hitch (two 1/120 steps are one
// 1/60 step, a 1/30 step two of them). M^r of a 2x2 matrix comes from its two
// eigenvalues (a complex pair while it can ring, real past critical damping):
// M^r = a M + b I. The coefficients are kept, and only worked out again when
// the rate, damping or step changes - the step by more than a fifth of a
// percent: the pacer's drift correction nudges every frame's step by a few
// microseconds (see pacer.js), far less than it already smooths away, and
// working out every spring again for that was six times the springs' cost.
const SPRING_H = 1 / 60;
const SPRING_DT_TOL = 0.002;

export class Spring {
  constructor(x = 0) {
    this.x = x;
    this.v = 0;
    // the step map's coefficients, and what they were worked out for
    this.kf = NaN;
    this.kz = NaN;
    this.kh = NaN;
    this.m00 = 1;
    this.m01 = 0;
    this.m10 = 0;
    this.m11 = 1;
  }
  step(target, freq, zeta, dt) {
    if (!(dt > 0)) return this.x;
    if (freq !== this.kf || zeta !== this.kz || !(Math.abs(dt - this.kh) <= SPRING_DT_TOL * dt)) this.coef(freq, zeta, dt);
    const e = this.x - target;
    const v = this.v;
    this.x = target + this.m00 * e + this.m01 * v;
    this.v = this.m10 * e + this.m11 * v;
    return this.x;
  }
  coef(freq, zeta, dt) {
    this.kf = freq;
    this.kz = zeta;
    this.kh = dt;
    const h = SPRING_H;
    const w = TAU * freq;
    const w2h2 = w * w * h * h;
    const D = 1 + 2 * zeta * w * h + w2h2;
    // the 60 Hz implicit Euler step on (x - target, v)
    const m00 = 1 - w2h2 / D, m01 = h / D, m10 = (-h * w * w) / D, m11 = 1 / D;
    const r = dt / h;
    const tr = m00 + m11;
    const det = 1 / D;
    const disc = tr * tr - 4 * det;
    let a, b;
    if (disc < -1e-12) {
      // rings: eigenvalues rho e^(+-i theta)
      const rho = Math.sqrt(det);
      const th = Math.acos(Math.min(1, tr / (2 * rho)));
      const s = Math.sin(th);
      a = (Math.pow(rho, r - 1) * Math.sin(r * th)) / s;
      b = (Math.pow(rho, r) * Math.sin((1 - r) * th)) / s;
    } else if (disc > 1e-12) {
      // past critical: two real (positive) eigenvalues
      const q = Math.sqrt(disc);
      const z1 = (tr + q) / 2, z2 = (tr - q) / 2;
      const p1 = Math.pow(z1, r), p2 = Math.pow(z2, r);
      a = (p1 - p2) / (z1 - z2);
      b = (z1 * p2 - z2 * p1) / (z1 - z2);
    } else {
      // critical (or no spring at all): one repeated eigenvalue
      const z = tr / 2;
      a = r * Math.pow(z, r - 1);
      b = (1 - r) * Math.pow(z, r);
    }
    this.m00 = a * m00 + b;
    this.m01 = a * m01;
    this.m10 = a * m10;
    this.m11 = a * m11 + b;
  }
  reset(x = 0) {
    this.x = x;
    this.v = 0;
  }
}
