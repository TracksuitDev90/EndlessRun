import * as THREE from '../../vendor/three/three.module.min.js';
import { CONFIG } from '../config.js';
import { makeEnvUniforms } from '../render/shaders.js';
import { TAU, damp, clamp, smooth, Spring } from './rig.js';
import { bodyGeometry, furGeometry } from './kit.js';
import { boostStep } from './drift.js';
import { CastShadow } from '../render/caster.js';
import { Hands } from './hands.js';

// A runner: what every character shares, whoever they are. The body and
// clothes are sculpted offline (tools/runner/, loaded by runner-asset.js) as
// continuous surfaces skinned to this skeleton; each character (wayfarer.js,
// explorer.js) dresses it, hangs their own simulated sheet off it (a cape,
// long hair) and moves in their own way. Shared here: lane / jump / slide
// movement, the run's legs placed by IK, idle on planted feet, and a layer of
// weight and secondary motion on top of every pose:
//   - torso, head and arms ride on the pelvis like loose springs, kicked by
//     each footfall, lane change, take-off and landing, and trail their own
//     posed motion so they lag and overshoot; the chest turns against the
//     hips and the shoulders roll forward and back with the arms;
//   - locks of hair bounce on springs.
// A character supplies (see Wayfarer for the full set): buildLook (materials,
// body and sheet), buildSim / resetSim / simulate (their secondary motion),
// poseJump and poseSlide; and may reshape the rest through its kit (gait,
// feel) and the overlay hooks (landOverlay, laneOverlay, afterPose).

// --- pose channels -----------------------------------------------------------
// Lateral channels (z / twist) for limbs are stored as per-side magnitudes
// (positive = outward) and get the side's sign when applied.
const NAMES = [
  'hipY', 'hipX', 'hipYaw', 'hipRoll', 'hipPitch',
  'spLean', 'spTwist', 'spSide', 'chLean', 'chTwist', 'chSide',
  'hdPitch', 'hdYaw', 'hdRoll',
  'clL', 'clR', 'clLy', 'clRy', 'shLx', 'shRx', 'shLy', 'shRy', 'shLz', 'shRz', 'elL', 'elR', 'wrL', 'wrR', 'wrLz', 'wrRz',
  'thLx', 'thRx', 'thLz', 'thRz', 'thLy', 'thRy', 'knL', 'knR', 'anL', 'anR', 'toL', 'toR',
  'bodyPitch', 'bodyZ', 'bodyRoll', 'sq',
];
export const C = {};
NAMES.forEach((n, i) => (C[n] = i));
export const N = NAMES.length;
const PAIRS = [
  ['clL', 'clR'], ['clLy', 'clRy'], ['shLx', 'shRx'], ['shLy', 'shRy'], ['shLz', 'shRz'], ['elL', 'elR'], ['wrL', 'wrR'], ['wrLz', 'wrRz'],
  ['thLx', 'thRx'], ['thLz', 'thRz'], ['thLy', 'thRy'], ['knL', 'knR'], ['anL', 'anR'], ['toL', 'toR'],
].map(([a, b]) => [C[a], C[b]]);
// each arm's channels: shoulder swing, twist, spread, elbow, collarbone, wrist, wrist roll
const ARM_CH = [
  ['shLx', 'shLy', 'shLz', 'elL', 'clL', 'wrL', 'wrLz'].map((n) => C[n]),
  ['shRx', 'shRy', 'shRz', 'elR', 'clR', 'wrR', 'wrRz'].map((n) => C[n]),
];
const NEGATE = ['hipX', 'hipYaw', 'hipRoll', 'spTwist', 'spSide', 'chTwist', 'chSide', 'hdYaw', 'hdRoll', 'bodyRoll'].map((n) => C[n]);

export function mirror(p) {
  for (const [a, b] of PAIRS) {
    const t = p[a];
    p[a] = p[b];
    p[b] = t;
  }
  for (const i of NEGATE) p[i] = -p[i];
}

// Running legs are placed, not keyed (phase pi = the left foot's mid-stance,
// the right foot half a stride later). While a foot is down, the ball of the
// foot is pinned to the ground and carried back at exactly the ground speed as
// the heel peels up over it; in the air the ankle follows a designed path —
// the heel kicks up under the hips, the knee drives through, the foot reaches
// and paws back down — and a two-bone solve turns the ankle's position into
// thigh and knee angles, so the knee always bends forward and a planted foot
// never sinks, floats or skids sideways.
// A 0.6 m leg can only stay planted for about 0.58 m of ground; at the game's
// 12-28 m/s that is a few hundredths of a second, so contact is as long as the
// leg can reach (no slip at all at the start speed), but never shorter than
// minContact so the planted pose always reaches the screen — any slip that
// leaves at top speed is straight back along the run, inside those frames.
// A gait is a character's way of running: these numbers (the wayfarer's) are
// the defaults every kit's gait is laid over.
export const GAIT = {
  cadence: [1.5, 0.055], // strides a second: base + per m/s
  stride: {
    reach: 0.58, // m of ground the ball can cover while planted
    minContact: 0.04, // s
    maxDuty: 0.36, // of the cycle, at a jog
    ballZ: -0.02, // middle of the planted stretch (forward of the hips)
    heelLift: 0.75, // rad, the foot's pitch at toe-off
    hipY: 0.69, // pelvis height at mid-stance (the knee bends ~45 degrees)
    bob: 0.03, // pelvis rise in flight
    trackX: 0.074, // planted feet land a little inside the hips...
    swingX: 0.096, // ...and pass wide of each other
    toeOut: 0.06, // rad
  },
  // The ankle's path through the air (root space, s = 0 at toe-off .. 1 at
  // touchdown): [s, z, y, z per unit speed, y per unit speed].
  swing: [
    [0.16, 0.36, 0.29, 0.03, 0.03], // the heel rises behind
    [0.4, 0.2, 0.44, 0.0, 0.08], // tucked up under the hips
    [0.65, -0.15, 0.36, -0.04, 0.03], // the knee drives through, the foot following
    [0.84, -0.28, 0.24, -0.02, 0.0], // reach...
  ],
  // Arms swing with the opposite leg's phase.
  arm: {
    // a compact swing (the bent elbow carries the hand up and through)
    swing: [0.16, 0.5, 0.58, 0.36, -0.1, -0.44, -0.54, -0.32],
    abd: [0.44, 0.38, 0.37, 0.41, 0.45, 0.49, 0.5, 0.48], // held out clear of the puffer
    elbow: [1.35, 1.65, 1.78, 1.6, 1.25, 1.0, 0.95, 1.1],
    amp: [0.88, 0.22], // swing amplitude: at the start pace + extra at full tilt
    wing: 0.1, // rad, how far the elbow wings out behind and the hand comes in in front
  },
  // the body over the legs: [base, per unit of pace] lean of the spine
  lean: [0.17, 0.12],
  hipYaw: 0.2,
  hipRoll: 0.085,
  spTwist: 0.18,
  chTwist: 0.17,
  sway: 0.026, // m, the hips carried across over each planted foot
};

// Which hand shape is which for a character (see Player.handShapes and
// hands.js): standing, running, in the air, sliding, crashing; how much the
// run's fist tightens and eases with the arm's swing, how much a landing
// spreads the fingers, and how far a lane change flings them open. hold:
// { L, R } a hand that holds what it was sculpted holding.
export const HAND_KIT = { idle: 'relaxed', run: 'loose', jump: 'open', slide: 'claw', crash: 'claw', pump: 0.35, land: 0.4, lane: 0.5, hold: null };

// How a character handles: the lanes' spring (1/s; see update), how far they
// lean and turn into a lane change, and their jump (apex height, airtime).
export const FEEL = {
  laneSpring: CONFIG.laneSpring,
  lean: [0.035, 0.4], // roll per m/s of sideways speed, limit
  turn: [0.025, 0.35], // yaw per m/s, limit
  jump: CONFIG.jump,
  // the bounce of a landing (see landCurve): how quick it is (Hz) and how
  // soon it settles (damping, 0..1: low rings on in little bounces), and how
  // far the camera dips with it (m)
  land: { freq: 4.2, zeta: 0.35, thud: 0 },
};

const wrapAngle = (a) => a - TAU * Math.floor((a + Math.PI) / TAU);

// Catmull-Rom through a cyclic list of keys, sampled at phase p (radians).
export function cyc(keys, p) {
  const n = keys.length;
  let u = (p / TAU) * n;
  u = ((u % n) + n) % n;
  const i = Math.floor(u);
  const t = u - i;
  const p0 = keys[(i + n - 1) % n];
  const p1 = keys[i];
  const p2 = keys[(i + 1) % n];
  const p3 = keys[(i + 2) % n];
  const t2 = t * t;
  return 0.5 * (2 * p1 + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (3 * p1 - p0 - 3 * p2 + p3) * t2 * t);
}

// Cubic Hermite through (t, value) keys with Catmull-Rom tangents (given end
// tangents), for the non-uniform swing path.
export function hermite(ts, vs, m0, m1, t) {
  let i = 0;
  while (i < ts.length - 2 && t > ts[i + 1]) i++;
  const t0 = ts[i], t1 = ts[i + 1];
  const h = t1 - t0;
  const u = clamp((t - t0) / h, 0, 1);
  const tan = (k) => (k === 0 ? m0 : k === ts.length - 1 ? m1 : (vs[k + 1] - vs[k - 1]) / (ts[k + 1] - ts[k - 1]));
  const a = tan(i) * h, b = tan(i + 1) * h;
  const u2 = u * u, u3 = u2 * u;
  return (2 * u3 - 3 * u2 + 1) * vs[i] + (u3 - 2 * u2 + u) * a + (-2 * u3 + 3 * u2) * vs[i + 1] + (u3 - u2) * b;
}

// Where an extended slide picks up (see startSlide): past every runner's way
// down into their slide (all in by 0.18 of it), short of any way back up
// (none before 0.58).
const SLIDE_HOLD = 0.25;

// where a flying runner's middle is (root space), to roll and somersault
// about (see place)
const SPIN_PIVOT = new THREE.Vector3(0, 0.68, -0.4);
const _hips = new THREE.Matrix4();
const _hipsInv = new THREE.Matrix4();
const _eul = new THREE.Euler();
const _qh = new THREE.Quaternion();
const _one = new THREE.Vector3(1, 1, 1);

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();

// A spring kicked by a change of velocity (an impulse, so it hits as hard at
// any frame rate), and a soft saturation of its output.
const kick = (spr, c, d, live) => (spr.v += c * d * live);
const soft = (x, m) => m * Math.tanh(x / m);

export const merge = (base, over) => {
  const out = { ...base };
  for (const k in over || {}) {
    const v = over[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v;
  }
  return out;
};

export class Player {
  // envDef: the world env the runner is first lit by; asset: their sculpted
  // mesh and rig (runner-asset.js); kit: { gait, feel } laid over GAIT, FEEL.
  constructor(envDef, asset, kit = {}) {
    this.asset = asset;
    this.rig = asset.meta.rig;
    this.gait = merge(GAIT, kit.gait);
    this.feel = merge(FEEL, kit.feel);
    // the swing path's keys, with the toe-off and touchdown at either end
    this.swingT = new Float64Array(this.gait.swing.length + 2);
    this.swingZ = new Float64Array(this.gait.swing.length + 2);
    this.swingY = new Float64Array(this.gait.swing.length + 2);
    this.configure();
    this.u = makeEnvUniforms(envDef);
    this.root = new THREE.Group();
    this.root.name = 'player';
    this.buildSkeleton();
    this.buildLook();
    this.buildShadow();
    this.buildSim();

    this.pose = new Float32Array(N);
    this.pRun = new Float32Array(N);
    this.pJump = new Float32Array(N);
    this.pSlide = new Float32Array(N);
    this.pIdle = new Float32Array(N);
    this.pCrash = new Float32Array(N);
    // the jump / slide pose as it was when the next one began (see blendIn)
    this.pJumpFrom = new Float32Array(N);
    this.pSlideFrom = new Float32Array(N);
    this.w = { run: 0, jump: 0, slide: 0, idle: 1 };
    this.stride = 0;
    this.springs = {};
    for (const k of ['hdPitch', 'hdYaw', 'hdRoll', 'spLean', 'chTwist', 'spSide', 'chSide', 'shLx', 'shRx', 'shLz', 'shRz', 'elL', 'elR', 'swL', 'swR', 'abL', 'abR', 'lane']) {
      this.springs[k] = new Spring();
    }
    // the body riding on the pelvis (see animate): torso fold and sway, a
    // surge fore and aft, arms flopping and flung
    this.dyn = {};
    for (const k of ['flex', 'sway', 'surge', 'flap', 'fling', 'rootRoll', 'rootYaw']) this.dyn[k] = new Spring();
    this.wS = { run: new Spring(), jump: new Spring(), slide: new Spring(), idle: new Spring(1) };
    this.pelvisP = new THREE.Vector3();
    this.pelvisV = new THREE.Vector3();
    this.pelvisA = new THREE.Vector3();
    this.pelvisD = new THREE.Vector3();
    this.pelvisDP = new THREE.Vector3();
    this.poseP = new THREE.Vector3();
    this.poseV = new THREE.Vector3();
    this.breeze = new THREE.Vector3();
    // locks of hair on springs: [name, unit direction from the head, and
    // optionally how they swing: stiffness (Hz), damping, how far the air
    // and the head's motion push them, how far they may turn]
    this.hairBones = this.rig.hair.map((h) => ({
      name: h.name,
      dir: new THREE.Vector3(...h.dir),
      f: h.f ?? 3.1,
      z: h.z ?? 0.18,
      k: h.k ?? 1,
      lim: h.lim ?? 0.45,
    }));
    this.hair = this.hairBones.map(() => ({ x: new Spring(), y: new Spring(), z: new Spring() }));
    this.reset();
  }

  // Proportions that come with the generated rig.
  configure() {
    const R = this.rig;
    this.HIP_Y = R.hipY;
    this.HIP_JOINT = { x: R.hipJoint[0], y: R.hipJoint[1] };
    this.THIGH = R.thigh;
    this.SHIN = R.shin;
    this.UPPER_ARM = R.upperArm;
    this.FOREARM = R.forearm;
    this.ANKLE_H = this.HIP_JOINT.y - this.THIGH - this.SHIN; // ankle height over the ground
    this.TOE_D = R.toe[0]; // ball of the foot below...
    this.TOE_F = R.toe[1]; // ...and ahead of the ankle
    const J = this.feel.jump;
    this.G = (8 * J.height) / (J.time * J.time);
    this.V0 = (4 * J.height) / J.time;
  }

  // --- skeleton -----------------------------------------------------------------
  buildSkeleton() {
    const bones = [];
    const ids = {};
    this.b = {};
    const add = (name, parent, b) => {
      b.name = name;
      if (parent) parent.add(b);
      ids[name] = bones.length;
      bones.push(b);
      this.b[name] = b;
      return b;
    };
    // the sculpted body's skeleton, bound as it was modelled (arms a little
    // out); the poses set absolute rotations, so the bind angles never show
    for (const d of this.asset.meta.bones) {
      const b = new THREE.Bone();
      // (yaw outermost: the thighs turn against the pelvis so a planted foot
      // keeps pointing down the track; the collarbones roll forward and back
      // before they lift)
      if (d.name.startsWith('thigh') || d.name.startsWith('clav')) b.rotation.order = 'YXZ';
      b.position.fromArray(d.p);
      b.quaternion.fromArray(d.q);
      add(d.name, d.parent ? this.b[d.parent] : null, b);
    }

    this.ids = ids;
    this.bones = bones;
    this.body = this.b.body;
    this.simRoot = this.b.sim;
    this.root.add(this.body, this.simRoot);
    this.root.updateMatrixWorld(true);
    this.skeleton = new THREE.Skeleton(bones);
    this.bindPos = {};
    for (const b of bones) this.bindPos[b.name] = new THREE.Vector3().setFromMatrixPosition(b.matrixWorld);
    // how high the top of them stands over their feet (their highest bone
    // as bound - the crown, a bun, an ear - and a little over it): what a
    // span overhead has to clear (see takeOff)
    let top = 0;
    this.body.traverse((o) => {
      if (o.isBone) top = Math.max(top, this.bindPos[o.name].y);
    });
    this.headroom = top + 0.14;
    // fingers, for those who have them (see hands.js)
    this.hands = this.rig.hands ? new Hands(this) : null;
    this.fidget = { t: 3 + 4 * Math.random(), side: 0, k: 0 };
  }

  // --- the model ------------------------------------------------------------------
  // (a character's buildLook makes this.mat / this.inkMat and calls this)
  buildBody() {
    const geo = bodyGeometry(this.asset);
    this.mesh = new THREE.SkinnedMesh(geo, this.mat);
    this.inkMesh = new THREE.SkinnedMesh(geo, this.inkMat);
    for (const m of [this.mesh, this.inkMesh]) {
      m.frustumCulled = false;
      m.renderOrder = -20;
      this.root.add(m);
    }
    this.root.updateMatrixWorld(true);
    this.mesh.bind(this.skeleton);
    this.inkMesh.bind(this.skeleton, this.mesh.bindMatrix);
    this.boneInv = {};
    this.bones.forEach((b, i) => (this.boneInv[b.name] = this.skeleton.boneInverses[i]));
    // how the loose cloth on them swings and ripples (see clothSim)
    this.clothU = this.mat.uniforms.uSway.value;
    // a bone's skinning matrix (current pose * inverse bind), in root space
    this.boneM = (bone) => _m.multiplyMatrices(this.b[bone].matrixWorld, this.boneInv[bone]);
  }

  // Their coat of fur: the body grown over with a few layers of it (see
  // furGeometry in kit.js), drawn in one call. mat: makeCharacterMaterials'
  // shell material, made with this.furWind.
  buildFur(mat, layers) {
    this.furMat = mat;
    this.furMesh = new THREE.SkinnedMesh(furGeometry(this.mesh.geometry, layers), mat);
    this.furMesh.frustumCulled = false;
    this.furMesh.renderOrder = -19.5;
    this.root.add(this.furMesh);
    this.furMesh.bind(this.skeleton, this.mesh.bindMatrix);
  }

  // Their shadow: the shape of them as they are this frame, thrown along the
  // world's light (see render/caster.js). castR: how far round their feet
  // they reach (arms flung, the cape or beard streaming); castTop: how high
  // anything of them goes (the head, hair and hat, arms thrown up).
  buildShadow() {
    this.cast = new CastShadow(this.u);
    this.shadow = this.cast.mesh;
    const head = this.rig.headY ?? 1.5;
    this.castR = 0.9;
    this.castTop = head + 0.55;
  }

  // What throws their shadow (a character with props of its own adds them).
  get casters() {
    return [this.root];
  }

  // Draw their shadow's silhouette for this frame (before the frame itself).
  renderShadow(renderer) {
    if (this.cast.casters.length === 0) this.cast.setCasters(this.casters);
    this.cast.render(renderer);
  }

  // --- secondary-motion state ------------------------------------------------------
  // (a character's buildSim adds its own, then calls this)
  buildSim() {
    this.frameVel = new THREE.Vector3();
    this.frameAcc = new THREE.Vector3();
    this.gravity = new THREE.Vector3();
    this.air = new THREE.Vector3();
    this.accLocal = new THREE.Vector3();
    this.invQ = new THREE.Quaternion();
    this.headPos = new THREE.Vector3();
    this.headVel = new THREE.Vector3();
    this.headAcc = new THREE.Vector3();
    this.clothS = { x: new Spring(), y: new Spring(), z: new Spring() };
  }

  resetSim() {
    this.frameVel.set(0, 0, 0);
    this.frameAcc.set(0, 0, 0);
    this.headVel.set(0, 0, 0);
    this.headAcc.set(0, 0, 0);
    for (const k in this.clothS) this.clothS[k].x = this.clothS[k].v = 0;
    this.simReady = false;
  }

  // --- state ------------------------------------------------------------------
  reset() {
    this.from = { dt: 0, x: 0, vx: 0, y: 0, h: CONFIG.player.height, slide: 0 };
    this.lane = 1;
    this.prevLane = 1;
    this.x = CONFIG.laneX[1];
    this.vx = 0;
    this.y = 0;
    this.vy = 0;
    this.grounded = true;
    this.slideT = 0;
    this.slideU0 = 0;
    this.jumpBuffer = 0;
    this.ledgeT = 0;
    this.slideQueued = false;
    this.stumbleT = 0;
    this.invulnT = 0;
    this.crashed = false;
    this.crashT = 0;
    this.reviveT = 0;
    this.landClock = 9;
    this.landHit = 0;
    this.camDip = 0;
    this.jumpT = 9;
    this.jumpSide = 1;
    this.slideSide = 1;
    this.jumpX = 1;
    this.slideX = 1;
    this.vyPose = 0;
    this.vyOff = 0;
    this.phase = 0;
    this.time = 0;
    this.speed = 0;
    this.mode = 'idle';
    this.w.run = 0;
    this.w.jump = 0;
    this.w.slide = 0;
    this.w.idle = 1;
    for (const s of Object.values(this.springs)) s.reset();
    for (const s of Object.values(this.dyn)) s.reset();
    for (const [k, s] of Object.entries(this.wS)) s.reset(k === 'idle' ? 1 : 0);
    this.pelvisReady = false;
    for (const h of this.hair) {
      h.x.reset();
      h.y.reset();
      h.z.reset();
    }
    this.root.visible = true;
    // low gravity (see lowGravity below)
    this.lowG = false;
    this.gk = 1;
    this.drift = false;
    this.bounding = false;
    this.boundT = 0;
    this.boundDur = 1;
    this.boundPh0 = 0;
    this.boundPhD = 0;
    this.stepMark = null;
    this.stepsWanted = 3;
    this.rethrusts = 0;
    this.boostT = 9;
    this.thrust = 0;
    this.spurtT = 0;
    this.jetDown = 0;
    this.boosted = 0;
    this.flyW = 0;
    this.flyStyle = 'jet';
    this.spinP = 0;
    this.spinX = 0;
    this.spinZ = 0;
    this.spinDir = 1;
    // What the runner did, for the game to hear (see Game.moveSounds): a
    // count of each kind of thing as it happens - a jump taken (and whether
    // the thruster took it: it has its own sound), a landing (and how hard),
    // a lane change taken. (Only ever counted up, so nothing between two
    // frames is missed, at any frame rate.)
    this.sfx ||= { jumps: 0, boost: false, lands: 0, landK: 0, dodges: 0, dodgeDir: 1 };
    this.resetSim();
  }

  get sliding() {
    return this.slideT > 0;
  }

  get height() {
    return this.sliding ? CONFIG.player.slideHeight : CONFIG.player.height;
  }

  action(a) {
    if (this.crashed || this.mode !== 'run') return;
    if (a === 'left' || a === 'right') {
      const next = Math.max(0, Math.min(2, this.lane + (a === 'left' ? -1 : 1)));
      if (next !== this.lane) {
        this.prevLane = this.lane;
        this.lane = next;
        this.onDodge(a === 'left' ? -1 : 1);
        this.sfx.dodges++;
        this.sfx.dodgeDir = a === 'left' ? -1 : 1;
      }
    } else if (a === 'up') {
      // (in low gravity a bound is no more than a lope: the thruster fires
      // from it as from the ground; and while a boost hangs, it can fire
      // again)
      // (and just off the end of something they were running along, as if
      // from its edge: see ledgeGrace)
      if (this.grounded || this.bounding || this.ledgeT > 0) this.takeOff();
      else if (this.drift && this.rethrusts > 0 && this.vy <= CONFIG.drift.boost.hover) this.rethrust();
      else this.jumpBuffer = CONFIG.inputBuffer;
    } else if (a === 'down') {
      if (this.grounded) {
        this.startSlide();
      } else {
        // (the pose follows the plunge over a few frames: see vyPose)
        const was = this.vy;
        this.vy = Math.min(this.vy, -CONFIG.fastFall);
        this.vyOff += was - this.vy;
        this.slideQueued = true;
        this.jumpBuffer = 0;
        // (in low gravity it's the thruster that drives them down: a burst
        // upward off it)
        if (this.lowG) this.jetDown = 1;
        this.onFastFall();
      }
    }
  }

  // --- low gravity ------------------------------------------------------------------
  // In a world with def.lowGravity (the Red Drift; the game sets lowG while
  // the runner is in it) the runner's jump is a boost - their own jump, with
  // all its flourish, but flung up on a burst of a thruster and hanging
  // over the top on the drift's arc (see drift.js) - and on the ground they
  // take a few steps and bound off in a long low lope, the stride stretched
  // out over it. Out of it, a jump is a jump. Whatever's in the air when
  // they cross keeps its arc until it lands.
  takeOff() {
    this.sfx.jumps++;
    this.sfx.boost = this.lowG;
    this.bounding = false;
    this.jump();
    if (this.lowG) this.boost();
    // Under a span - a high route's bridge - or about to run under one
    // before they'd come down (overhead: the game's look along the jump's
    // flight), the jump only rises as high as keeps their head under it:
    // nothing is ever there to be jumped, and a head should never pass up
    // through stone. (Gravity's own arc, a little to spare for a character
    // who hangs at the top.)
    if (this.overhead) {
      const ceil = this.overhead(this.feel.jump.time * 1.15);
      if (ceil < Infinity) {
        const room = Math.max(0.3, ceil - this.headroom - 0.08 - this.y);
        if (this.apexOf(this.vy) > room) {
          // (the fastest take-off whose own arc - this character's, hang
          // and all - tops out in the room there is)
          let lo = 0, hi = this.vy;
          for (let i = 0; i < 14; i++) {
            const mid = 0.5 * (lo + hi);
            if (this.apexOf(mid) > room) hi = mid;
            else lo = mid;
          }
          this.vy = lo;
          this.vyPose = lo;
        }
      }
    }
  }

  // How high a jump taken at vy rises, by this character's own arc.
  apexOf(vy) {
    const y = this.y, v = this.vy;
    this.y = 0;
    this.vy = vy;
    let top = 0;
    for (let i = 0; i < 400 && this.vy > 0; i++) {
      this.fall(1 / 240);
      top = Math.max(top, this.y);
    }
    this.y = y;
    this.vy = v;
    return top;
  }

  boost() {
    const B = CONFIG.drift.boost;
    this.vy = B.v0;
    this.vyPose = B.v0;
    this.vyOff = 0;
    this.grounded = false;
    this.drift = true;
    this.rethrusts = B.rethrust;
    this.boostT = 0;
    this.thrust = 1;
    this.spurtT = 0.32;
    this.boosted++;
    // how they fly this time (never the same way twice running)
    const S = CONFIG.drift.styles;
    let k;
    do k = S[Math.floor(Math.random() * S.length)];
    while (k === this.flyStyle && S.length > 1);
    this.flyStyle = k;
    this.spinP = 0;
    this.spinDir = Math.random() < 0.5 ? -1 : 1;
  }

  // The thruster again, while the boost hangs: a lift from wherever they are.
  rethrust() {
    const B = CONFIG.drift.boost;
    this.rethrusts--;
    const was = this.vy;
    this.vy = Math.max(this.vy, B.again);
    this.vyOff += was - this.vy;
    this.jumpBuffer = 0;
    this.thrust = 0.8;
    this.spurtT = 0.28;
    this.boosted++;
  }

  // A bound: off the toe that has just pushed off, the stride's phase
  // stretched so the other foot comes down just as they land.
  bound(duty) {
    const D = CONFIG.drift.bound;
    this.vy = D.v0;
    this.vyPose = 0;
    this.vyOff = 0;
    this.grounded = false;
    this.bounding = true;
    this.drift = false;
    this.boundT = 0;
    this.boundDur = (2 * D.v0) / D.g;
    const over = (((this.phase - Math.PI - Math.PI * duty) % Math.PI) + Math.PI) % Math.PI;
    this.boundPh0 = this.phase;
    this.boundPhD = Math.max(0.25, Math.PI * (1 - 2 * duty) - over);
    this.regolith(0.7, false);
  }

  // A few steps after every landing (more, or fewer), then off again; off
  // straight away from the top of a rock or an asteroid.
  boundStep() {
    const D = CONFIG.drift.bound;
    const free = this.lowG && this.grounded && this.mode === 'run' && !this.crashed && !this.sliding && this.speed > 4 && this.w.run > 0.5;
    if (!free) {
      this.stepMark = null;
      return;
    }
    const duty = this.duty ?? 0.2;
    const k = Math.floor((this.phase - Math.PI - Math.PI * duty) / Math.PI);
    if (this.stepMark === null) this.stepMark = k;
    else if (k - this.stepMark >= this.stepsWanted) this.bound(duty);
  }

  landLow(ground, wasBound, hit) {
    const D = CONFIG.drift.bound;
    this.stepMark = null;
    this.stepsWanted = ground > 0.3 ? 0 : D.steps[0] + Math.floor(Math.random() * (D.steps[1] - D.steps[0] + 1));
    this.regolith(wasBound ? 0.8 : 1 + 0.6 * hit, true);
  }

  // Red dust kicked up off the regolith - on a bound's push-off and every
  // landing, more for a harder one - hanging in the thin air, and grit that
  // falls back slowly.
  regolith(k, land) {
    const D = this.dust;
    if (!D || this.wet || this.crashed) return;
    const r = Math.random;
    const run = _v3.set(this.vx, 0, -this.speed).applyQuaternion(_q.copy(this.root.quaternion).invert());
    const n = Math.round((land ? 4 : 2) * k + r());
    for (let i = 0; i < n; i++) {
      const a = r() * TAU;
      _v.set((i % 2 ? 0.12 : -0.12) + Math.sin(a) * 0.1, 0.05, Math.cos(a) * 0.12);
      _v2.copy(run).multiplyScalar(0.4 + 0.2 * r());
      _v2.x += Math.sin(a) * (0.8 + 1.4 * r()) * k;
      _v2.y += 0.5 + 0.9 * r() * k;
      _v2.z += Math.cos(a) * (0.6 + 0.8 * r()) * k + 0.5;
      D.emit(_v, _v2, 0.2 + 0.12 * r() * k, false, 0.7 + 0.2 * r(), 1.5, 1.1);
    }
    for (let i = 0; i < Math.round(2 * k); i++) {
      _v.set((r() - 0.5) * 0.3, 0.05, (r() - 0.5) * 0.2);
      _v2.copy(run).multiplyScalar(0.55);
      _v2.x += (r() - 0.5) * 2.4;
      _v2.y += 1.4 + 1.6 * r();
      _v2.z += 0.4 + r();
      D.emit(_v, _v2, 0.05 + 0.03 * r(), true);
    }
  }

  // The thruster's plume: a jet of white vapour driven back from their hands
  // (the burst, and the little spurts that keep them up over the top), or
  // up off them as they drive themselves down. Emitted once the pose is on
  // the bones (root space), so it comes from where the hands really are.
  jet(dt) {
    const D = this.dust;
    if (!D) return;
    const r = Math.random;
    const run = _v3.set(this.vx, 0, -this.speed).applyQuaternion(_q.copy(this.root.quaternion).invert());
    let n = 0;
    let down = false;
    if (this.jetDown > 0) {
      n = 7;
      down = true;
      this.jetDown = 0;
    } else if (this.thrust > 0.05) {
      this.jetAcc = (this.jetAcc || 0) + dt * 70 * this.thrust;
      n = Math.floor(this.jetAcc);
      this.jetAcc -= n;
    } else if (this.drift && !this.grounded && this.vy < CONFIG.drift.boost.hover && this.vy > -CONFIG.drift.boost.hover) {
      // over the top: a little spurt now and then
      this.spurtT -= dt;
      if (this.spurtT <= 0) {
        n = 2 + (r() < 0.5 ? 1 : 0);
        this.spurtT = 0.2 + 0.16 * r();
      }
    }
    // (reaching ahead with one fist, the jet comes from the other hand)
    const oneHand = this.flyStyle === 'reach' && this.flyW > 0.5 && !down;
    for (let i = 0; i < n; i++) {
      const hand = this.b[i % 2 && !oneHand ? 'handR' : 'handL'];
      _v.setFromMatrixPosition(hand.matrixWorld);
      _v.x += (r() - 0.5) * 0.06;
      // (it keeps most of their own speed: a jet cone close behind them, not
      // a trail of puffs left on the road)
      _v2.copy(run).multiplyScalar(down ? 0.75 : 0.78 + 0.08 * r());
      if (down) {
        _v2.x += (r() - 0.5) * 1.6;
        _v2.y += 4 + 2.5 * r();
        _v2.z += 0.6 + 0.8 * r();
      } else {
        _v2.x += (i % 2 ? 0.25 : -0.25) + (r() - 0.5) * 0.7;
        _v2.y += -1.6 - 1.2 * r();
        _v2.z += 3.5 + 2.5 * r();
      }
      D.emit(_v, _v2, (down ? 0.18 : 0.11) + 0.07 * r() * Math.max(this.thrust, 0.5), 4, 0.9, down ? 0.6 : 0.42, 2.2);
    }
  }

  // Flying: hurled along on the boost, the body tips forward into it, legs
  // trailing - laid over their own jump, so it's still theirs - in one of
  // a few ways, dealt fresh for every boost (CONFIG.drift.styles):
  //   - jet: arms swept back, the hands at the hips, where the jet of
  //     vapour drives back from them;
  //   - reach: one fist thrust out ahead, the other hand back at the hip
  //     on the jet;
  //   - starfish: belly down like a skydiver, arms and legs flung wide,
  //     rocking gently;
  //   - roll: the jet, and over the top a barrel roll about the line of
  //     flight;
  //   - flip: the jet, and over the top a slow somersault, tucked tight
  //     through it and stretching out of it.
  flyOverlay(Pz, w, t) {
    const f = this.pFly || (this.pFly = new Float32Array(N));
    f.set(Pz);
    const k = w * 0.85;
    const bob = Math.sin(t * 2.3);
    const st = this.flyStyle;
    // (tipped about the feet, so the body is set back and lifted to keep
    // the hips over where they were)
    f[C.bodyPitch] = -1.02 + 0.04 * bob;
    f[C.bodyZ] = 0.62;
    f[C.hipY] = this.HIP_Y + 0.3;
    f[C.hipPitch] = 0.05;
    f[C.spLean] = 0.04;
    f[C.chLean] = 0.02;
    f[C.hdPitch] = 0.95 + 0.03 * bob;
    f[C.hdYaw] = Pz[C.hdYaw] * 0.5;
    f[C.thLx] = -0.12 + 0.07 * bob;
    f[C.thRx] = 0.22 - 0.07 * bob;
    f[C.thLz] = 0.06;
    f[C.thRz] = 0.09;
    f[C.knL] = 0.3;
    f[C.knR] = 0.95;
    f[C.anL] = 0.55;
    f[C.anR] = 0.4;
    f[C.shLx] = -0.42 + 0.05 * bob;
    f[C.shRx] = -0.42 - 0.05 * bob;
    f[C.shLz] = 0.3;
    f[C.shRz] = 0.3;
    f[C.elL] = 0.3;
    f[C.elR] = 0.3;
    f[C.wrL] = -0.25;
    f[C.wrR] = -0.25;
    if (st === 'reach') {
      // one fist out ahead along the line of flight
      f[C.shRx] = 2.75 + 0.05 * bob;
      f[C.shRz] = 0.12;
      f[C.elR] = 0.08;
      f[C.wrR] = 0;
      f[C.clR] = 0.25;
      f[C.chTwist] = -0.12;
      f[C.knR] = 0.7;
      f[C.hdPitch] = 1.02;
    } else if (st === 'starfish') {
      // spread-eagled, belly to the dust, rocking
      const rock = Math.sin(t * 1.6);
      f[C.bodyPitch] = -1.28 + 0.04 * bob;
      f[C.bodyZ] = 0.72;
      f[C.bodyRoll] = 0.14 * rock;
      f[C.hipY] = this.HIP_Y + 0.42;
      f[C.hdPitch] = 1.15;
      f[C.shLx] = 0.55 + 0.1 * rock;
      f[C.shRx] = 0.55 - 0.1 * rock;
      f[C.shLz] = 1.35;
      f[C.shRz] = 1.35;
      f[C.elL] = 0.35;
      f[C.elR] = 0.35;
      f[C.wrL] = 0.1;
      f[C.wrR] = 0.1;
      f[C.thLx] = -0.05;
      f[C.thRx] = -0.05;
      f[C.thLz] = 0.42 + 0.05 * rock;
      f[C.thRz] = 0.42 - 0.05 * rock;
      f[C.knL] = 0.45;
      f[C.knR] = 0.45;
    } else if (st === 'flip') {
      // tucked tight through the somersault
      const tuck = Math.sin(Math.PI * this.spinP);
      const g = this.pTuck || (this.pTuck = new Float32Array(N));
      g.set(f);
      g[C.thLx] = 1.5;
      g[C.thRx] = 1.5;
      g[C.knL] = 2.0;
      g[C.knR] = 2.0;
      g[C.shLx] = 0.9;
      g[C.shRx] = 0.9;
      g[C.shLz] = 0.25;
      g[C.shRz] = 0.25;
      g[C.elL] = 1.7;
      g[C.elR] = 1.7;
      g[C.spLean] = 0.5;
      g[C.hdPitch] = 0.6;
      for (let i = 0; i < N; i++) f[i] += (g[i] - f[i]) * tuck;
    }
    for (let i = 0; i < N; i++) Pz[i] += (f[i] - Pz[i]) * k;
  }

  // The spinning styles (roll, flip): over the top of the boost the whole
  // runner turns once round - about the line of flight, or head over heels
  // - eased in and out; cut short (they land, or drive themselves down),
  // it whips round to finish. Turned about their middle (see place).
  spinStep(dt) {
    const sp = this.flyStyle === 'roll' || this.flyStyle === 'flip';
    const [a, b] = CONFIG.drift.spin;
    if (sp && this.spinP < 1) {
      const flying = this.drift && !this.grounded && !this.crashed;
      if (this.spinP > 0 && (!flying || this.vy < -CONFIG.drift.boost.hover * 1.5)) this.spinP = Math.min(1, this.spinP + dt / 0.22);
      else if (flying && this.boostT >= a) this.spinP = Math.min(1, this.spinP + dt / (b - a));
    }
    const u = this.spinP;
    const e = u * u * (3 - 2 * u);
    const turn = u > 0 && u < 1 ? e * Math.PI * 2 : 0;
    this.spinX = this.flyStyle === 'flip' ? -turn : 0;
    this.spinZ = this.flyStyle === 'roll' ? turn * this.spinDir : 0;
  }

  // hooks for a character's flourishes
  onDodge() {}
  onFastFall() {}
  onLand() {}

  // A landing's bounce over time since touchdown, for a landing of strength 1
  // (a plain jump's): it drops straight into the dip (about +1 at the
  // bottom), comes back up past where it started (negative: the rebound) and
  // rings out - the impulse response of a damped spring, solved exactly, so
  // it is the same at any frame rate.
  landCurve(t) {
    const L = this.feel.land;
    const z = L.zeta, r = Math.sqrt(1 - z * z);
    const w = TAU * L.freq, wd = w * r;
    if (t * z * w > 7) return 0;
    const peak = r * Math.exp((-z / r) * Math.atan(r / z));
    // (the first few hundredths of a second ease in: a body meets the ground
    // over a frame or two, it doesn't teleport into its crouch)
    return ((Math.exp(-z * w * t) * Math.sin(wd * t)) / peak) * (1 - Math.exp(-t / 0.025));
  }

  jump() {
    // a jump taken straight off a landing (or out of a slide) starts while
    // the last one's pose still shows: ease out of it (see blendIn) rather
    // than snapping to the new lead leg or trick in a single frame
    if (this.w.jump > 0.04) {
      this.pJumpFrom.set(this.pJump);
      this.jumpX = 0;
    }
    this.vy = this.V0;
    this.vyPose = this.V0;
    this.vyOff = 0;
    this.grounded = false;
    this.slideT = 0;
    this.slideQueued = false;
    this.jumpBuffer = 0;
    this.ledgeT = 0;
    this.jumpT = 0;
    this.jumpSide = -this.jumpSide;
  }

  // Thrown up off something bouncy (a gumdrop): a jump of their own, pose,
  // trick and all, only harder (CONFIG.bounce). (boingNew: for the game to
  // hear of it.)
  boing(extra = false) {
    this.jump();
    const B = CONFIG.bounce;
    this.vy = Math.max(this.vy, this.V0 * B.k * (extra ? B.held : 1));
    this.vyPose = this.vy;
    this.vyOff = 0;
    this.landClock = 9;
    this.boingNew = true;
    this.boingBig = extra;
  }

  startSlide() {
    if (this.slideT <= 0) {
      this.slideSide = -this.slideSide;
      if (this.w.slide > 0.04) {
        this.pSlideFrom.set(this.pSlide);
        this.slideX = 0;
      }
      this.slideU0 = 0;
    } else {
      // Slide pressed again while sliding: it runs on for a whole slide
      // from now, but its shape never goes back to its start - a slide
      // keyed on how far through it is would leap back up to its first
      // frame (the elder stood bolt upright for a frame, 60 cm, and sank
      // again). It carries on from where it is, or, already down (or on its
      // way back up), from early in its low hold, its rise put off to the
      // new end; and it eases there from the pose on screen.
      this.slideU0 = Math.min(this.slideProgress(), SLIDE_HOLD);
      this.pSlideFrom.set(this.pSlide);
      this.slideX = 0;
    }
    this.slideT = CONFIG.slide.time;
  }

  // How far through the slide they are (0 at its start .. 1 at its end), as
  // the slide poses are keyed (see startSlide).
  slideProgress() {
    const u0 = this.slideU0 || 0;
    return u0 + (1 - u0) * (1 - clamp(this.slideT / CONFIG.slide.time, 0, 1));
  }

  // Ease a freshly started pose in from the one it interrupted, over ~0.16 s.
  blendIn(p, from, x, dt) {
    if (x >= 1) return 1;
    x = Math.min(1, x + dt / 0.16);
    const e = x * x * (3 - 2 * x);
    for (let i = 0; i < N; i++) p[i] = from[i] + (p[i] - from[i]) * e;
    return x;
  }

  bounceBack() {
    const back = this.prevLane;
    this.prevLane = this.lane;
    this.lane = back;
  }

  // Push sideways out of an obstacle we clipped while changing lanes.
  nudgeAwayFrom(ox) {
    const dir = Math.sign(this.x - ox) || 1;
    const target = Math.max(0, Math.min(2, Math.round((ox + dir * 2.4 - CONFIG.laneX[0]) / 2.4)));
    this.prevLane = this.lane;
    this.lane = target;
  }

  stumble() {
    this.stumbleT = 0.6;
  }

  // Scrambling up onto a deck whose top is at `top` (see Game.scramble):
  // flung up to a little over it, to come down on it.
  scramble(top) {
    const rise = Math.max(0.6, top + 0.55 - this.y);
    this.vy = Math.sqrt(2 * this.G * rise);
    this.vyPose = this.vy;
    this.vyOff = 0;
    this.grounded = false;
    this.drift = false;
    this.bounding = false;
    this.slideT = 0;
    this.slideQueued = false;
    this.ledgeT = 0;
  }

  crash() {
    this.crashed = true;
    this.crashT = 0;
    this.slideT = 0;
    this.vy = Math.max(this.vy, 2.5);
    this.vyOff = this.vyPose - this.vy;
    this.grounded = false;
  }

  revive() {
    this.crashed = false;
    this.reviveT = 0.9;
    this.invulnT = CONFIG.reviveInvulnerable;
    this.vy = 0;
    this.y = 0;
    this.vx = 0;
    this.grounded = true;
    this.drift = false;
    this.bounding = false;
    this.stepMark = null;
    this.slideT = 0;
    this.lane = Math.round((this.x - CONFIG.laneX[0]) / 2.4);
    this.prevLane = this.lane;
  }

  // The body part-way through the last update (s: 0 at its start, 1 at its
  // end): across the lanes on the same spring, solved exactly; up and down on
  // the straight line between where it rose or fell from and to (within a few
  // millimetres of the arc at 30 fps; where the fall took them, not where a
  // landing set them down); and ducked for as long as the slide still ran.
  // (A slide begun on landing counts from the end of the step.)
  sweptAt(s, out) {
    const F = this.from;
    if (s >= 1 || !(F.dt > 0)) {
      out.x = this.x;
      out.y = this.y;
      out.h = this.height;
      return out;
    }
    const t = s * F.dt;
    if (this.crashed) out.x = this.x;
    else {
      const w = this.feel.laneSpring;
      const d = F.x - CONFIG.laneX[this.lane];
      out.x = CONFIG.laneX[this.lane] + (d + (F.vx + w * d) * t) * Math.exp(-w * t);
    }
    out.y = Math.max(0, F.y + ((Number.isNaN(F.fall) ? this.y : F.fall) - F.y) * s);
    out.h = F.h < this.height && t >= F.slide ? this.height : F.h;
    return out;
  }

  // In the air: (exact for constant gravity: the same arc and airtime at any
  // frame rate). A character may shape their own arc (see Explorer).
  fall(dt) {
    this.y += this.vy * dt - 0.5 * this.G * dt * dt;
    this.vy -= this.G * dt;
  }

  update(dt, speed, groundAt) {
    // where this step starts from (see sweptAt: the game checks the body for
    // hits all along the step, not only where it ends up)
    const F = this.from;
    F.dt = dt;
    F.x = this.x;
    F.vx = this.vx;
    F.y = this.y;
    F.h = this.height;
    F.slide = this.slideT;
    F.fall = NaN;
    this.time += dt;
    this.speed = speed;
    // lanes: a critically damped spring toward the lane, solved exactly (the
    // same path at any frame rate). Velocity is continuous — a dodge eases
    // in over a couple of frames instead of starting at full speed, and a
    // quick reversal swings back through rather than snapping round — yet
    // it clears a lane's obstacle as soon as the old first-order follow did.
    const tx = CONFIG.laneX[this.lane];
    if (this.crashed) {
      this.vx = 0;
    } else {
      const w = this.feel.laneSpring;
      const e = Math.exp(-w * dt);
      const d = this.x - tx;
      const j = (this.vx + w * d) * dt;
      this.x = tx + (d + j) * e;
      this.vx = (this.vx - w * j) * e;
    }

    // vertical
    const ground = groundAt ? groundAt(this.x) : 0;
    this.groundY = ground;
    const held = this.jumpBuffer > 0;
    if (held) this.jumpBuffer -= dt;
    if (this.ledgeT > 0) this.ledgeT -= dt;
    // (the cape, hair and beard grow light along with them)
    this.gk = damp(this.gk, this.lowG ? CONFIG.drift.gk : 1, 3, dt);
    if (this.dust) this.dust.g = this.lowG ? 6 : 16;
    this.boundStep();
    this.boostT += dt;
    this.thrust = Math.max(0, this.thrust - dt / 0.34);
    if (!this.grounded) {
      const prevY = this.y;
      const prevVy = this.vy;
      if (this.drift) boostStep(this, dt);
      else if (this.bounding) {
        const g = CONFIG.drift.bound.g;
        this.y += this.vy * dt - 0.5 * g * dt * dt;
        this.vy -= g * dt;
        this.boundT += dt;
      } else this.fall(dt);
      // (where the step took them, before any landing sets them down on top)
      F.fall = this.y;
      // land only when arriving from above; running into a ledge is a hit, not a mantle
      if (this.y <= ground && this.vy <= 0 && prevY >= ground - (this.onRamp ? 1.2 : CONFIG.player.stepUp)) {
        this.y = ground;
        // (how hard: a plain jump lands at 1, a fast-fall slams in harder;
        // in low gravity they come down softer, a bound softest)
        const wasBound = this.bounding;
        const low = this.drift || wasBound;
        const soft = wasBound ? 0.45 : this.drift ? 0.8 : 1;
        this.landHit = clamp(-this.vy / this.V0, 0.35, 1.7) * soft;
        const vEnd = this.vy;
        this.landClock = 0;
        this.vy = 0;
        this.grounded = true;
        this.ledgeT = 0;
        this.drift = false;
        this.bounding = false;
        // (a jump pressed in the air is remembered for inputBuffer up to the
        // moment the feet touch down, wherever in the step that was - not
        // up to the end of the step: the same at 30 fps as at 60)
        const down = prevY - F.fall > 1e-6 ? Math.min(1, Math.max(0, (prevY - ground) / (prevY - F.fall))) : 1;
        const jumped = held && this.jumpBuffer + (1 - down) * dt > 0;
        // (heard as hard as it really was - a little drop lightly - at the
        // moment they touched down, not the end of the step: the same at
        // 30 fps as at 60)
        const heard = clamp(-(prevVy + (vEnd - prevVy) * down) / this.V0, 0, 1.7) * soft;
        if (this.springy && !this.crashed) {
          // come down on something bouncy: thrown straight back up off it
          // (higher still if jump was pressed as they landed)
          this.boing(jumped);
        } else {
          if (!this.crashed) {
            this.sfx.lands++;
            this.sfx.landK = heard;
          }
          this.onLand(this.landHit);
          if (low || this.lowG) this.landLow(ground, wasBound, this.landHit);
        }
        if (this.crashed || !this.grounded) {
          // stay down (or bounced off)
        } else if (jumped) {
          this.takeOff();
        } else if (this.slideQueued) {
          this.slideQueued = false;
          this.startSlide();
        }
      }
    } else if (this.onRamp && this.y > ground + 0.02 && this.y - ground < 1.2) {
      // running down a stair: carried down it, feet on the steps
      this.y = ground;
    } else if (this.y > ground + 0.02) {
      // walked off the top of something (in low gravity, drifting down)
      this.grounded = false;
      this.ledgeT = CONFIG.ledgeGrace;
      this.vy = 0;
      this.vyOff = this.vyPose;
      this.drift = this.lowG;
      this.rethrusts = 0;
    } else if (ground - this.y < (this.onRamp ? 1.2 : CONFIG.player.stepUp)) {
      // (a stair carries them up it however long the step: at 30 fps, or
      // through a hitch, as at 60)
      this.y = ground;
    }
    if (!this.grounded && this.y < 0) {
      this.y = 0;
      this.vy = 0;
      this.grounded = true;
      this.drift = false;
      this.bounding = false;
    }
    // The airborne poses are shaped by the climb and fall (vyPose): it rides
    // on vy, but a fast-fall's sudden plunge eases in over a few frames, and
    // on the ground it holds where it landed - so the jump pose fades out in
    // its landing shape instead of snapping back to its take-off for the
    // frames it still shows.
    if (!this.grounded) {
      this.vyOff *= Math.exp(-dt * 9);
      this.vyPose = this.vy + this.vyOff;
    }
    if (this.slideT > 0) this.slideT -= dt;
    if (this.stumbleT > 0) this.stumbleT -= dt;
    if (this.invulnT > 0) this.invulnT -= dt;
    if (this.reviveT > 0) this.reviveT -= dt;
    this.landClock += dt;
    this.jumpT += dt;
    if (this.crashed) this.crashT += dt;

    this.animate(dt, speed);
  }

  // --- animation ---------------------------------------------------------------
  animate(dt, speed) {
    const sp = clamp((speed - CONFIG.speed.start) / (CONFIG.speed.max - CONFIG.speed.start), 0, 1);
    const running = this.mode === 'run' && speed > 0.5;
    const freq = running ? this.gait.cadence[0] + speed * this.gait.cadence[1] : 0;
    this.stride = freq;
    // (a bound stretches the stride's flight over the whole of it)
    if (this.bounding) this.phase = this.boundPh0 + this.boundPhD * Math.min(1, this.boundT / this.boundDur);
    else this.phase += dt * TAU * freq;
    const f = this.phase;
    const t = this.time;

    // target weights
    let tRun = 0, tJump = 0, tSlide = 0, tIdle = 0;
    if (this.mode !== 'run') tIdle = 1;
    else if (!this.grounded && !this.bounding) tJump = 1;
    else if (this.sliding) tSlide = 1;
    else tRun = 1;
    // weights ease in and out (second order, no overshoot) rather than
    // snapping toward their targets
    const W = this.wS;
    const B = this.feel.blend || [4.2, 5, 5.5];
    this.w.run = Math.max(0, W.run.step(tRun, B[0], 0.9, dt));
    this.w.jump = Math.max(0, W.jump.step(tJump, B[1], 0.85, dt));
    this.w.slide = Math.max(0, W.slide.step(tSlide, B[2], 0.85, dt));
    this.w.idle = Math.max(0, W.idle.step(tIdle, 1.1, 1, dt));

    this.poseRun(this.pRun, f, sp);
    this.poseJump(this.pJump, t);
    this.poseSlide(this.pSlide, t);
    this.poseIdle(this.pIdle, t);
    this.jumpX = this.blendIn(this.pJump, this.pJumpFrom, this.jumpX, dt);
    this.slideX = this.blendIn(this.pSlide, this.pSlideFrom, this.slideX, dt);

    const total = this.w.run + this.w.jump + this.w.slide + this.w.idle || 1;
    const Pz = this.pose;
    for (let i = 0; i < N; i++) {
      Pz[i] = (this.pRun[i] * this.w.run + this.pJump[i] * this.w.jump + this.pSlide[i] * this.w.slide + this.pIdle[i] * this.w.idle) / total;
    }

    // landing: fold, squash, arms drop
    const land = this.crashed ? 0 : this.landHit * this.landCurve(this.landClock);
    this.landOverlay(Pz, land);
    this.camDip = this.feel.land.thud * land;
    // (however the bounce bends them, knees never bend backward)
    Pz[C.knL] = Math.max(0, Pz[C.knL]);
    Pz[C.knR] = Math.max(0, Pz[C.knR]);
    // take-off stretch
    if (this.jumpT < 0.25) Pz[C.sq] += 0.06 * Math.sin((this.jumpT / 0.25) * Math.PI);
    // low gravity: flying, once a boost has them up off the ground (and a
    // bound's arms out a little for balance)
    const flyT = this.drift && !this.grounded && !this.crashed ? smooth(0.45, 1.3, this.y - (this.groundY || 0)) : 0;
    this.flyW = damp(this.flyW, flyT, flyT > this.flyW ? 7 : 5, dt);
    if (this.flyW > 0.002) this.flyOverlay(Pz, this.flyW, t);
    if (this.bounding) {
      const b = Math.sin(Math.PI * Math.min(1, this.boundT / this.boundDur));
      Pz[C.shLz] += 0.22 * b;
      Pz[C.shRz] += 0.22 * b;
      Pz[C.spLean] += 0.06 * b;
    }

    // lane changes: lean in, look where you're going, fling the outside arm
    const lc = this.springs.lane.step(clamp(this.vx / 9, -1, 1), 3.2, 0.55, dt);
    this.laneOverlay(Pz, lc, dt);

    // stumble overlay: pitch forward, arms windmill
    let roll = 0;
    if (this.stumbleT > 0) {
      const a = this.stumbleT / 0.6;
      const e = Math.sin(a * Math.PI);
      Pz[C.spLean] += 0.5 * e;
      Pz[C.hdPitch] -= 0.35 * e;
      Pz[C.shLx] += Math.sin(t * 22) * 1.3 * e;
      Pz[C.shRx] += Math.cos(t * 22) * 1.3 * e;
      Pz[C.shLz] += 0.9 * e;
      Pz[C.shRz] += 0.9 * e;
      Pz[C.elL] -= 0.5 * e;
      Pz[C.elR] -= 0.5 * e;
      roll = Math.sin(t * 15) * 0.16 * e;
    }

    // crash: knocked onto your back, limbs flailing; revive gets you back up
    const c = this.pCrash;
    let cw = 0;
    if (this.crashed) cw = Math.min(1, this.crashT / 0.45);
    else if (this.reviveT > 0) cw = Math.min(1, this.reviveT / 0.9);
    this.crashW = cw;
    if (cw > 0) {
      const e = cw * cw * (3 - 2 * cw);
      const fl = this.crashed ? Math.exp(-this.crashT * 3) : 0;
      c.set(Pz);
      c[C.bodyPitch] = 1.42;
      c[C.bodyZ] = 0.55;
      c[C.hipY] = this.HIP_Y;
      c[C.hipPitch] = 0;
      c[C.spLean] = -0.1;
      c[C.chLean] = 0;
      c[C.hdPitch] = -0.4;
      c[C.thLx] = 0.75 + Math.sin(t * 17) * 0.5 * fl;
      c[C.thRx] = 0.35 + Math.cos(t * 15) * 0.5 * fl;
      c[C.knL] = 0.6;
      c[C.knR] = 0.25;
      c[C.anL] = 0.3;
      c[C.anR] = 0.2;
      c[C.shLx] = 2.4 + Math.sin(t * 19) * 0.6 * fl;
      c[C.shRx] = 2.1 + Math.cos(t * 21) * 0.6 * fl;
      c[C.shLz] = 0.9;
      c[C.shRz] = 0.7;
      c[C.elL] = 0.3;
      c[C.elR] = 0.4;
      for (let i = 0; i < N; i++) Pz[i] += (c[i] - Pz[i]) * e;
    }

    // --- weight and inertia -------------------------------------------------------
    // The pose is not carried rigidly: torso, head and arms ride on the pelvis
    // like loose springs, pushed by its acceleration — the bounce and sway of
    // each stride, and the root's lane changes, jumps, landings and changes
    // of pace. A footfall ripples up the spine and drops the arms a touch; a
    // lane change whips the shoulders across and lets them swing back; a
    // landing folds the body and it springs up again.
    // (Each spring is kicked by the pelvis's change of velocity this frame —
    // an impulse, so a sudden lane change or a landing hits exactly as hard at
    // any frame rate — and then rings out; the outputs saturate softly.)
    // (The stride's own bounce kicks harder than the root's jumps and lane
    // changes, so every footfall shows without a jump folding them in half.)
    this.pelvisDV(dt, Pz);
    const dv = this.pelvisD, dp = this.pelvisDP;
    const D = this.dyn;
    const live = 1 - cw;
    kick(D.flex, 1.2, dv.y, live);
    kick(D.flex, 3.6, dp.y, live);
    kick(D.flap, -1.0, dv.y, live);
    kick(D.flap, -3.2, dp.y, live);
    kick(D.sway, 0.12, dv.x, live);
    kick(D.sway, 0.5, dp.x, live);
    kick(D.fling, 0.17, dv.x, live);
    kick(D.fling, 0.6, dp.x, live);
    kick(D.surge, 0.05, dv.z, live);
    const flex = soft(D.flex.step(0, 3.2, 0.32, dt), 0.3);
    const flap = soft(D.flap.step(0, 3, 0.26, dt), 0.35);
    const sway = soft(D.sway.step(0, 1.8, 0.36, dt), 0.22);
    const fling = soft(D.fling.step(0, 2.1, 0.3, dt), 0.35);
    const surge = soft(D.surge.step(0, 1.5, 0.4, dt), 0.25);
    Pz[C.spLean] += 0.55 * flex + surge;
    Pz[C.chLean] += 0.45 * flex;
    Pz[C.hdPitch] += 0.5 * flex + 0.6 * surge; // (the head keeps half its gaze)
    Pz[C.spSide] += 0.6 * sway;
    Pz[C.chSide] += 0.4 * sway;
    Pz[C.hdRoll] -= 0.55 * sway;
    Pz[C.shLz] += flap + fling;
    Pz[C.shRz] += flap - fling;
    Pz[C.elL] -= 0.5 * flap;
    Pz[C.elR] -= 0.5 * flap;
    Pz[C.shLx] += 0.8 * surge;
    Pz[C.shRx] += 0.8 * surge;

    // --- follow-through springs ---------------------------------------------------
    const S = this.springs;
    Pz[C.spLean] = S.spLean.step(Pz[C.spLean], 5, 0.45, dt);
    Pz[C.chTwist] = S.chTwist.step(Pz[C.chTwist], 4.2, 0.4, dt);
    Pz[C.spSide] = S.spSide.step(Pz[C.spSide], 4, 0.42, dt);
    Pz[C.chSide] = S.chSide.step(Pz[C.chSide], 3.4, 0.38, dt);
    // the arms trail the shoulders' swing and overshoot it at each reversal
    Pz[C.shLx] = S.shLx.step(Pz[C.shLx], 5.2, 0.48, dt);
    Pz[C.shRx] = S.shRx.step(Pz[C.shRx], 5.2, 0.48, dt);
    Pz[C.shLz] = S.shLz.step(Pz[C.shLz], 4.2, 0.4, dt);
    Pz[C.shRz] = S.shRz.step(Pz[C.shRz], 4.2, 0.4, dt);
    Pz[C.hdPitch] = S.hdPitch.step(Pz[C.hdPitch], 4.5, 0.42, dt);
    Pz[C.hdYaw] = S.hdYaw.step(Pz[C.hdYaw], 4, 0.5, dt);
    Pz[C.hdRoll] = S.hdRoll.step(Pz[C.hdRoll], 4, 0.4, dt);
    // elbows trail the shoulders a touch; wrists flop behind the whole arm
    Pz[C.elL] = S.elL.step(Pz[C.elL], 6, 0.42, dt);
    Pz[C.elR] = S.elR.step(Pz[C.elR], 6, 0.42, dt);
    const armL = Pz[C.shLx] + Pz[C.elL];
    const armR = Pz[C.shRx] + Pz[C.elR];
    Pz[C.wrL] += 0.45 * (S.swL.step(armL, 3.2, 0.5, dt) - armL);
    Pz[C.wrR] += 0.45 * (S.swR.step(armR, 3.2, 0.5, dt) - armR);
    Pz[C.wrLz] += 0.6 * (S.abL.step(Pz[C.shLz], 3, 0.45, dt) - Pz[C.shLz]);
    Pz[C.wrRz] += 0.6 * (S.abR.step(Pz[C.shRz], 3, 0.45, dt) - Pz[C.shRz]);

    this.applyPose(Pz, roll);
    this.afterPose(dt, cw);
    if (this.hands) {
      this.handShapes(dt);
      this.hands.update(dt);
    }

    // lean into lane changes
    const L = this.feel.lean, T = this.feel.turn;
    const lean = clamp(-this.vx * L[0], -L[1], L[1]);
    this.root.rotation.z = D.rootRoll.step(this.crashed ? 0 : lean, 2.4, 0.45, dt);
    this.root.rotation.y = D.rootYaw.step(this.crashed ? 0 : clamp(-this.vx * T[0], -T[1], T[1]), 2.8, 0.5, dt);
    // (a flying style's roll or somersault)
    this.spinStep(dt);
    this.root.rotation.x = this.spinX;
    this.root.rotation.z += this.spinZ;

    this.secondary(dt, sp);
    if (this.lowG || this.thrust > 0 || this.drift) this.jet(dt);

    // invulnerability blink
    this.root.visible = this.invulnT > 0 && !this.crashed ? Math.floor(this.invulnT * 12) % 2 === 0 : true;
  }

  // Landing: fold into the dip (land > 0), squashing; rise out of it on the
  // rebound (land < 0). A character shapes their own.
  landOverlay(Pz, land) {
    const d = Math.max(0, land), p = Math.max(0, -land);
    Pz[C.hipY] += -0.1 * d + 0.02 * p;
    Pz[C.knL] += 0.5 * d;
    Pz[C.knR] += 0.5 * d;
    Pz[C.thLx] += 0.25 * d;
    Pz[C.thRx] += 0.25 * d;
    Pz[C.anL] += 0.25 * d;
    Pz[C.anR] += 0.25 * d;
    Pz[C.spLean] += 0.22 * d;
    Pz[C.elL] -= 0.4 * d;
    Pz[C.elR] -= 0.4 * d;
    Pz[C.shLz] += 0.25 * d;
    Pz[C.shRz] += 0.25 * d;
    Pz[C.sq] += -0.07 * d + 0.03 * p;
  }

  laneOverlay(Pz, lc) {
    Pz[C.hdYaw] -= 0.4 * lc;
    Pz[C.spSide] -= 0.12 * lc;
    Pz[C.chTwist] -= 0.12 * lc;
    Pz[C.shLz] += 0.55 * Math.max(0, lc);
    Pz[C.shRz] += 0.55 * Math.max(0, -lc);
    Pz[C.elL] -= 0.4 * Math.max(0, lc);
    Pz[C.elR] -= 0.4 * Math.max(0, -lc);
  }

  // After the pose is on the bones, before the secondary motion reads them.
  afterPose() {}

  // --- hands ------------------------------------------------------------------------
  // What each hand is doing this frame (see hands.js): shapes laid on by how
  // much of each thing the body is doing - hanging relaxed as they stand
  // about, a loose fist on the run (closing as the arm drives forward and
  // easing open as it swings back), flung open through a jump, bracing on a
  // slide, grasping at the air in a crash, spread wide as they land and as
  // they throw themselves across a lane. handKit says which shape
  // is which for a character; a hand sculpted holding something (hold.L or
  // hold.R: 'bound') goes on holding it, and handHeld(side, H) may squeeze
  // or shift it. A character can lay more on top (handMore).
  handShapes(dt) {
    const H = this.hands;
    const K = this.handKit || HAND_KIT;
    const W = this.w;
    const tot = W.run + W.jump + W.slide + W.idle || 1;
    const land = this.crashed ? 0 : clamp(this.landHit * this.landCurve(this.landClock), 0, 1);
    // now and then, standing about, a hand fidgets: the fingers stretch out
    // and curl back in
    const F = this.fidget;
    F.t -= dt;
    if (F.t <= 0) {
      F.t = 4 + 6 * Math.random();
      F.side = Math.random() < 0.5 ? 0 : 1;
      F.k = 1;
    }
    F.k = Math.max(0, F.k - dt / 1.1);
    const fidget = Math.sin(Math.PI * F.k) * (W.idle / tot);
    for (let i = 0; i < H.sides.length; i++) {
      const side = H.sides[i];
      const L = side.name === 'L';
      H.clear(side);
      const held = K.hold && K.hold[side.name];
      if (held) {
        H.add(side, held, 1);
        H.done(side);
        this.handHeld(side, H, dt);
        continue;
      }
      if (this.crashed) H.add(side, K.crash, 1);
      else {
        H.add(side, K.idle, W.idle / tot);
        H.add(side, K.run, W.run / tot);
        H.add(side, K.jump, W.jump / tot);
        H.add(side, K.slide, W.slide / tot);
      }
      H.done(side);
      // the run: a fist that tightens as the arm drives forward and eases on
      // the back swing; a hard swing flings the fingers open a little
      if (!this.crashed && W.run > 0.01) {
        const sw = this.pose[L ? C.shLx : C.shRx];
        H.curl(side, (W.run / tot) * K.pump * clamp(sw, -0.6, 0.6), 0, 4);
      }
      // landing: the fingers spread as the weight comes down; and thrown
      // across a lane, the hands fly open for balance
      if (land > 0.01) H.mix(side, 'open', land * K.land);
      if (!this.crashed) H.mix(side, 'open', K.lane * clamp(Math.abs(this.vx) / 7, 0, 1) * (1 - W.jump / tot));
      if (fidget > 0.01 && F.side === i && !this.crashed) H.curl(side, -0.35 * fidget, 0, 5);
      // (and a slow breath through them as they stand)
      H.curl(side, (W.idle / tot) * 0.05 * Math.sin(this.time * 0.9 + i * 2.1), 0, 4);
      this.handMore(side, H, dt);
    }
  }

  // a hand that holds something (see handShapes)
  handHeld() {}

  // anything a character lays on a free hand after the rest (see handShapes)
  handMore() {}

  // The pelvis's change of velocity this frame in the runner's frame (x
  // right, y up, z back), split into the root's own motion (pelvisD) and the
  // pose's bounce and sway (pelvisDP); also a smoothed total acceleration
  // for the cloth.
  pelvisDV(dt, Pz) {
    const P = this.pelvisP, Vp = this.pelvisV, Ac = this.pelvisA, dv = this.pelvisD, dp = this.pelvisDP;
    const hx = Pz[C.hipX], hy = Pz[C.hipY];
    if (!this.pelvisReady || dt <= 0) {
      P.set(this.x, this.y, 0);
      this.poseP.set(hx, hy, 0);
      Vp.set(0, 0, -this.speed);
      this.poseV.set(0, 0, 0);
      Ac.set(0, 0, 0);
      dv.set(0, 0, 0);
      dp.set(0, 0, 0);
      this.pelvisReady = dt > 0;
      return;
    }
    const vx = (this.x - P.x) / dt, vy = (this.y - P.y) / dt, vz = -this.speed;
    const ux = (hx - this.poseP.x) / dt, uy = (hy - this.poseP.y) / dt;
    dv.set(vx - Vp.x, vy - Vp.y, vz - Vp.z);
    dp.set(ux - this.poseV.x, uy - this.poseV.y, 0);
    const k = 1 - Math.exp(-dt * 30);
    Ac.x += (clamp((dv.x + dp.x) / dt, -80, 80) - Ac.x) * k;
    Ac.y += (clamp((dv.y + dp.y) / dt, -80, 80) - Ac.y) * k;
    Ac.z += (clamp(dv.z / dt, -80, 80) - Ac.z) * k;
    P.set(this.x, this.y, 0);
    Vp.set(vx, vy, vz);
    this.poseP.set(hx, hy, 0);
    this.poseV.set(ux, uy, 0);
  }

  poseRun(r, f, sp) {
    const G = this.gait;
    const s = Math.sin(f);
    // slow wander so no two strides are quite the same
    const wander = 0.5 * Math.sin(f * 0.31 + 1.3) + 0.5 * Math.sin(f * 0.19);
    const armAmp = (G.arm.amp[0] + G.arm.amp[1] * sp) * (1 + 0.08 * wander);
    // the pelvis bounces like a ball: a quick dip into each contact, a
    // rounded float through the flight; and it carries the weight across
    // onto each planted foot
    const bob = 0.4 * (0.5 - 0.5 * Math.cos(2 * f)) + 0.6 * Math.pow(Math.abs(Math.sin(f)), 0.8);
    r[C.hipY] = G.stride.hipY + G.stride.bob * (0.9 + 0.2 * sp) * bob;
    r[C.hipX] = G.sway * Math.sin(f - 1.4);
    r[C.hipYaw] = -G.hipYaw * Math.sin(f - 0.5);
    r[C.hipRoll] = G.hipRoll * Math.cos(f + 0.3);
    r[C.hipPitch] = 0.06;
    r[C.spLean] = G.lean[0] + G.lean[1] * sp + 0.035 * Math.cos(2 * f - 1.0);
    // the hips lead and the rest follows up the body, each part a beat after
    // the one below it: the waist, the chest wound the other way to the hips,
    // the shoulders tipping opposite to them, and the head last, all but
    // level, nodding a little as each step lands
    r[C.spTwist] = G.spTwist * s;
    r[C.spSide] = -0.9 * G.hipRoll * Math.cos(f + 0.12);
    r[C.chLean] = 0.05 + 0.02 * Math.cos(2 * f - 1.7);
    r[C.chTwist] = G.chTwist * Math.sin(f - 0.22);
    r[C.chSide] = -0.75 * G.hipRoll * Math.cos(f - 0.1);
    r[C.hdPitch] = r[C.hipPitch] + G.lean[0] + G.lean[1] * sp + r[C.chLean] - 0.22 + 0.03 * Math.cos(2 * f - 2.6);
    r[C.hdYaw] = -0.72 * (r[C.hipYaw] + r[C.spTwist] + r[C.chTwist]);
    r[C.hdRoll] = 0.6 * G.hipRoll * Math.cos(f - 0.55);
    for (let side = 0; side < 2; side++) {
      const ch = ARM_CH[side];
      const sh = ch[0], sy = ch[1], sz = ch[2], el = ch[3], cl = ch[4], wr = ch[5], wz = ch[6];
      const q = f + side * Math.PI + Math.PI; // arm follows the opposite leg
      r[sh] = cyc(G.arm.swing, q) * armAmp + 0.06;
      // (forward, the hand comes in across the body; behind, the elbow
      // wings out and up)
      const sw = Math.sin(q);
      r[sz] = cyc(G.arm.abd, q) + 0.04 - G.arm.wing * (sw + 0.15);
      r[sy] = (0.1 + G.arm.wing) * sw;
      r[el] = cyc(G.arm.elbow, q - 0.25);
      r[cl] = 0;
      r[wr] = 0.18;
      r[wz] = 0.05;
    }
    // the shoulders roll with the arms, forward with each forward swing and
    // back with the back swing, lifting a touch as the arm drives through
    r[C.clLy] = 0.26 * (r[C.shLx] - 0.06);
    r[C.clRy] = 0.26 * (r[C.shRx] - 0.06);
    r[C.clL] = 0.08 * Math.abs(r[C.shLx]);
    r[C.clR] = 0.08 * Math.abs(r[C.shRx]);
    r[C.bodyPitch] = 0;
    r[C.bodyZ] = 0;
    r[C.bodyRoll] = 0;
    r[C.sq] = 1;
    this.runLegs(r, f, sp);
  }

  // Idle feet: planted a little apart, the free foot's heel lifting as the
  // weight leaves it.
  plantIdle(r, ws) {
    const { ANKLE_H, TOE_D, TOE_F } = this;
    _eul.set(-r[C.hipPitch], r[C.hipYaw], r[C.hipRoll]);
    _hips.compose(_v3.set(r[C.hipX], r[C.hipY], 0), _qh.setFromEuler(_eul), _one);
    _hipsInv.copy(_hips).invert();
    const ballH = ANKLE_H - TOE_D;
    for (let side = 0; side < 2; side++) {
      const sx = side === 0 ? -1 : 1;
      const lift = 0.3 * smooth(0.2, 1, -sx * ws);
      const bz = side === 0 ? -0.13 : -0.08;
      const ay = ballH + TOE_D * Math.cos(lift) + TOE_F * Math.sin(lift);
      const az = bz + TOE_F * Math.cos(lift) - TOE_D * Math.sin(lift);
      this.solveLeg(r, side, sx, sx * 0.1, ay, az, -lift, -r[C.hipPitch], null);
      r[side === 0 ? C.toL : C.toR] = lift;
    }
  }

  // Place one foot - its ankle at (ax, ay, az), root space, the foot
  // pitched by pitch (0 flat) - for a pose r whose hips are already set (a
  // character's own stance: the samurai's crouch).
  plantFoot(r, side, ax, ay, az, pitch = 0) {
    _eul.set(-r[C.hipPitch], r[C.hipYaw], r[C.hipRoll]);
    _hips.compose(_v3.set(r[C.hipX], r[C.hipY], 0), _qh.setFromEuler(_eul), _one);
    _hipsInv.copy(_hips).invert();
    this.solveLeg(r, side, side === 0 ? -1 : 1, ax, ay, az, pitch, -r[C.hipPitch], null);
  }

  // Place both feet for run phase f (see GAIT) and solve the legs.
  runLegs(r, f, sp) {
    const { ANKLE_H, TOE_D, TOE_F } = this;
    const ST = this.gait.stride, SW = this.gait.swing;
    const v = Math.max(this.speed, 0);
    const freq = this.stride;
    const duty = freq > 0 ? clamp((ST.reach * freq) / Math.max(v, 1e-3), ST.minContact * freq, ST.maxDuty) : ST.maxDuty;
    const span = freq > 0 ? Math.min(ST.reach, (v * duty) / freq) : 0;
    this.duty = duty; // (the share of the stride a foot is down: see footfalls)
    const zTD = ST.ballZ - span / 2;
    const ballH = ANKLE_H - TOE_D;
    // this pose's hips, to bring the targets into hip space
    _eul.set(-r[C.hipPitch], r[C.hipYaw], r[C.hipRoll]);
    _hips.compose(_v3.set(r[C.hipX], r[C.hipY], 0), _qh.setFromEuler(_eul), _one);
    _hipsInv.copy(_hips).invert();
    const hipTilt = -r[C.hipPitch];
    for (let side = 0; side < 2; side++) {
      const sx = side === 0 ? -1 : 1;
      const ph = f + side * Math.PI;
      // u: 0 at touchdown; the contact is centred on mid-stance (ph = pi)
      let u = (ph - Math.PI + Math.PI * duty) / TAU;
      u -= Math.floor(u);
      let ax, ay, az, pitch, toe;
      if (u < duty) {
        const c = u / duty;
        const lift = ST.heelLift * Math.pow(smooth(0.3, 1, c), 1.3);
        const bz = zTD + span * c;
        // the ankle swings up over the planted ball as the heel lifts
        ay = ballH + TOE_D * Math.cos(lift) + TOE_F * Math.sin(lift);
        az = bz + TOE_F * Math.cos(lift) - TOE_D * Math.sin(lift);
        ax = sx * ST.trackX;
        pitch = -lift;
        toe = lift;
        this.solveLeg(r, side, sx, ax, ay, az, pitch, hipTilt, null);
      } else {
        const c = (u - duty) / (1 - duty);
        const lift = ST.heelLift;
        const toY = ballH + TOE_D * Math.cos(lift) + TOE_F * Math.sin(lift);
        const toZ = zTD + span + TOE_F * Math.cos(lift) - TOE_D * Math.sin(lift);
        const n = SW.length;
        const _st = this.swingT, _sz = this.swingZ, _sy = this.swingY;
        _st[0] = 0;
        _sz[0] = toZ;
        _sy[0] = toY;
        for (let k = 0; k < n; k++) {
          const K = SW[k];
          _st[k + 1] = K[0];
          _sz[k + 1] = K[1] + K[3] * sp;
          _sy[k + 1] = K[2] + K[4] * sp;
        }
        _st[n + 1] = 1;
        _sz[n + 1] = zTD + TOE_F;
        _sy[n + 1] = ANKLE_H;
        // leaving the ground rising and still travelling back; arriving
        // steeply, pawing back toward the ground's own motion
        az = hermite(_st, _sz, 0.6, 1.2, c);
        ay = hermite(_st, _sy, 1.2, -1.4, c);
        ax = sx * (ST.trackX + (ST.swingX - ST.trackX) * Math.sin(Math.PI * c));
        // the foot trails off the toe, hangs from the shin, then levels out,
        // toe up, to meet the ground
        toe = lift * (1 - smooth(0, 0.3, c));
        this.solveLeg(r, side, sx, ax, ay, az, 0, hipTilt, c);
      }
      r[side === 0 ? C.toL : C.toR] = toe;
    }
  }

  // Two-bone solve of one leg for an ankle target (root space). The thigh's
  // splay puts the knee's plane through the target; the knee bends forward.
  // c = null: planted, the foot held at pitch; else the swing's progress.
  solveLeg(r, side, sx, ax, ay, az, pitch, hipTilt, c) {
    const { HIP_JOINT, HIP_Y, THIGH, SHIN } = this;
    const ST = this.gait.stride;
    const d = _v.set(ax, ay, az).applyMatrix4(_hipsInv);
    d.x -= sx * HIP_JOINT.x;
    d.y -= HIP_JOINT.y - HIP_Y;
    // turn the leg against the pelvis's swing (plus a touch of toe-out), then
    // solve in the leg's own frame
    const yaw = -r[C.hipYaw] - sx * ST.toeOut;
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    d.set(d.x * cy - d.z * sy, d.y, d.x * sy + d.z * cy);
    const reach = THIGH + SHIN;
    let L = d.length();
    L = clamp(L, Math.abs(THIGH - SHIN) + 0.02, reach - 0.003);
    const kn = Math.PI - Math.acos(clamp((THIGH * THIGH + SHIN * SHIN - L * L) / (2 * THIGH * SHIN), -1, 1));
    // the ankle in the leg's own plane, before splay and pitch
    const ly = -THIGH - SHIN * Math.cos(kn);
    const lz = SHIN * Math.sin(kn);
    const ll = Math.hypot(ly, lz);
    // The splay swings the ankle sideways by sin(splay) * ly, its drop along
    // the thigh. As the knee folds up in the swing the ankle comes to sit
    // right behind the hip (ly passes through 0), where no splay can move it
    // sideways: solved exactly there, the thigh flicked out ~64 degrees and
    // back, flipping side to side for a frame or two every stride. So below
    // 0.8 of the leg's length that lever is held at 0.8: exact while the leg
    // reaches or stands (the planted foot never skids), and as the knee folds
    // the tucked foot gives up a centimetre or two sideways instead.
    const tz = Math.asin(clamp(-d.x / (Math.hypot(d.y, d.z, d.x) * Math.min(ly / ll, -0.8)), -0.9, 0.9));
    const tx = Math.atan2(d.z, d.y) - Math.atan2(lz / ll, (Math.cos(tz) * ly) / ll);
    const thx = wrapAngle(tx);
    const shin = hipTilt + thx - kn;
    let pt = pitch;
    if (c !== null) {
      const hang = shin - 0.3;
      pt = -ST.heelLift + (hang + ST.heelLift) * smooth(0, 0.3, c);
      pt += (0.16 * (1 - smooth(0.9, 1, c)) - pt) * smooth(0.6, 0.94, c);
    }
    if (side === 0) {
      r[C.thLx] = thx;
      r[C.thLy] = yaw;
      r[C.thLz] = -tz;
      r[C.knL] = kn;
      r[C.anL] = pt - shin;
    } else {
      r[C.thRx] = thx;
      r[C.thRy] = -yaw;
      r[C.thRz] = tz;
      r[C.knR] = kn;
      r[C.anR] = pt - shin;
    }
  }

  // Title screen: breathing, settling onto one leg and then the other (the
  // weight eases across and rests a while; the free hip drops, its knee
  // softens and its heel peels up), looking around. The feet stay planted.
  poseIdle(id, t) {
    const br = Math.sin(t * 2.0);
    const raw = Math.sin(t * 0.42 + 0.6 * Math.sin(t * 0.17));
    const ws = Math.tanh(2.6 * raw) / Math.tanh(2.6); // -1 on the left leg .. 1 on the right
    id[C.hipY] = this.HIP_Y - 0.016 + br * 0.004 - Math.abs(ws) * 0.008;
    id[C.hipX] = ws * 0.045;
    id[C.hipYaw] = 0.06 * Math.sin(t * 0.37) - 0.04 * ws;
    id[C.hipRoll] = ws * 0.075;
    id[C.hipPitch] = 0.02;
    id[C.spLean] = 0.03 + br * 0.012;
    id[C.spTwist] = Math.sin(t * 0.5) * 0.05 + 0.04 * ws;
    id[C.spSide] = -ws * 0.065;
    id[C.chLean] = -0.01 * br;
    id[C.chTwist] = Math.sin(t * 0.43 + 1) * 0.04;
    id[C.chSide] = -ws * 0.02;
    id[C.hdPitch] = 0.04 + Math.sin(t * 0.7) * 0.05;
    id[C.hdYaw] = Math.sin(t * 0.43) * 0.4;
    id[C.hdRoll] = 0.02 * ws;
    this.plantIdle(id, ws);
    // the arms drift loosely with the weight and the breath
    id[C.shLx] = 0.06 + 0.04 * Math.sin(t * 0.42 + 0.8) + 0.015 * br;
    id[C.shRx] = 0.02 + 0.04 * Math.sin(t * 0.39 + 2.1) + 0.015 * br;
    id[C.shLy] = 0;
    id[C.shRy] = 0;
    id[C.shLz] = 0.42 - 0.03 * ws;
    id[C.shRz] = 0.42 + 0.03 * ws;
    id[C.elL] = 0.3 + br * 0.03;
    id[C.elR] = 0.24 + br * 0.02;
    id[C.clL] = br * 0.015;
    id[C.clR] = br * 0.015;
    id[C.wrL] = 0.15;
    id[C.wrR] = 0.12;
    id[C.wrLz] = 0;
    id[C.wrRz] = 0;
    id[C.bodyPitch] = 0;
    id[C.bodyZ] = 0;
    id[C.bodyRoll] = 0;
    id[C.sq] = 1;
    return ws;
  }

  applyPose(Pz, roll) {
    const b = this.b;
    const sq = Pz[C.sq];
    b.body.rotation.set(Pz[C.bodyPitch], 0, roll + Pz[C.bodyRoll]);
    b.body.position.set(0, 0, Pz[C.bodyZ]);
    const xs = 1 / Math.sqrt(Math.max(0.5, sq));
    b.body.scale.set(xs, sq, xs);
    b.hips.position.set(Pz[C.hipX], Pz[C.hipY], 0);
    b.hips.rotation.set(-Pz[C.hipPitch], Pz[C.hipYaw], Pz[C.hipRoll]);
    b.spine.rotation.set(-Pz[C.spLean], Pz[C.spTwist], Pz[C.spSide]);
    b.chest.rotation.set(-Pz[C.chLean], Pz[C.chTwist], Pz[C.chSide]);
    b.neck.rotation.set(Pz[C.hdPitch] * 0.3, Pz[C.hdYaw] * 0.35, Pz[C.hdRoll] * 0.4);
    b.head.rotation.set(Pz[C.hdPitch] * 0.7, Pz[C.hdYaw] * 0.65, Pz[C.hdRoll] * 0.6);
    b.clavL.rotation.set(0, -Pz[C.clLy], -Pz[C.clL]);
    b.clavR.rotation.set(0, Pz[C.clRy], Pz[C.clR]);
    b.armL.rotation.set(Pz[C.shLx], -Pz[C.shLy], -Pz[C.shLz]);
    b.armR.rotation.set(Pz[C.shRx], Pz[C.shRy], Pz[C.shRz]);
    b.foreL.rotation.x = Pz[C.elL];
    b.foreR.rotation.x = Pz[C.elR];
    b.handL.rotation.set(Pz[C.wrL], 0, -Pz[C.wrLz]);
    b.handR.rotation.set(Pz[C.wrR], 0, Pz[C.wrRz]);
    b.thighL.rotation.set(Pz[C.thLx], Pz[C.thLy], -Pz[C.thLz]);
    b.thighR.rotation.set(Pz[C.thRx], -Pz[C.thRy], Pz[C.thRz]);
    b.shinL.rotation.x = -Pz[C.knL];
    b.shinR.rotation.x = -Pz[C.knR];
    b.footL.rotation.x = Pz[C.anL];
    b.footR.rotation.x = Pz[C.anR];
    b.toeL.rotation.x = Pz[C.toL];
    b.toeR.rotation.x = Pz[C.toR];
  }

  // --- secondary motion -------------------------------------------------------------
  secondary(dt, sp) {
    if (dt <= 0) return;
    // Bone transforms in root space (the renderer recomputes true world
    // matrices later in the frame).
    this.root.matrixWorld.identity();
    this.body.updateWorldMatrix(false, true);

    // Motion of the root through the world -> inertial acceleration, and the
    // air streaming past (plus a gusty breeze so they're never quite still).
    const t = this.time;
    // (the acceleration is taken from a smoothed velocity, so a sudden change
    // — a take-off, the start of a lane change — reaches the cloth as a short
    // push of the same shape and strength at any frame rate)
    const vel = _v.set(this.vx, this.grounded ? 0 : this.vy, -this.speed);
    if (!this.simReady) this.frameVel.copy(vel);
    _v2.copy(this.frameVel);
    this.frameVel.lerp(vel, 1 - Math.exp(-dt * 30));
    this.frameAcc.subVectors(this.frameVel, _v2).divideScalar(dt).clampLength(0, 60);
    this.invQ.copy(this.root.quaternion).invert();
    this.gravity.set(0, -9.8 * this.gk, 0).applyQuaternion(this.invQ);
    // A soft breeze: slow swells from a wandering direction, now and then a
    // gust. It is what moves them when they stand still, and it keeps working
    // on the cloth on top of the headwind while they run.
    const swell = 0.5 + 0.5 * Math.sin(t * 0.23 + 2 * Math.sin(t * 0.11));
    const gust = Math.pow(0.5 + 0.5 * Math.sin(t * 0.57 + 1.7 * Math.sin(t * 0.19)), 4);
    const dir = 1.1 * Math.sin(t * 0.07 + 0.5) + 0.5 * Math.sin(t * 0.21 + 1);
    const str = 0.7 + 1.3 * swell + 2.2 * gust;
    this.breeze.set(str * Math.sin(dir), 0.12 * str * Math.sin(t * 0.9), 0.4 + 0.6 * str * Math.abs(Math.cos(dir)));
    this.air.set(-vel.x + this.breeze.x, -vel.y + this.breeze.y, -vel.z + this.breeze.z).applyQuaternion(this.invQ);
    this.accLocal.copy(this.frameAcc).applyQuaternion(this.invQ);
    const airSpeed = this.air.length();
    // (substeps of at most about 1/120 s - a tenth over is let through, so a
    // step the pacer has nudged a hair past 1/60 doesn't flip between two
    // substeps and three from frame to frame)
    const steps = Math.min(8, Math.max(1, Math.ceil(dt * 120 - 0.1)));

    this.hairSim(dt, airSpeed);
    this.clothSim(dt, airSpeed);
    this.simulate(dt, steps, sp, airSpeed);
    this.simReady = true;
  }

  // a character's own secondary motion (cape, pouch, backpack...)
  simulate() {}

  // Which feet pushed off the road since the last call (bit 1 left, 2
  // right), from the stride's phase rather than the pose, so a toe-off is
  // never missed however short the contact or long the frame.
  footfalls() {
    const duty = this.duty ?? 0.2;
    const k = this.toeOffK || (this.toeOffK = [NaN, NaN]);
    let out = 0;
    for (let side = 0; side < 2; side++) {
      const n = Math.floor((this.phase + side * Math.PI - Math.PI - Math.PI * duty) / TAU);
      if (n > k[side] && this.mode === 'run' && this.stride > 0) out |= 1 << side;
      // (a contact share growing as the pace drops can tick the count back
      // one: keep the higher, so no push-off counts twice)
      if (n > k[side] || !(n >= k[side] - 1)) k[side] = n;
    }
    return out;
  }

  // The cloth that hangs loose on them - a tee's hem, a jacket's skirts, a
  // trouser leg - and any fur they have. It lags behind their own starts and
  // landings and bounces on every stride, streams back in the air and ripples
  // in it: one swing and one wave for the whole outfit, which the vertex
  // shader hands to each vertex by how loosely it hangs (uSway; see
  // bake_shade in tools/runner/build.py), so however much cloth they wear it
  // costs three springs.
  clothSim(dt, airSpeed) {
    const A = this.headAcc, B = this.breeze, S = this.clothS;
    const wind = clamp(airSpeed / 25, 0, 1);
    _v.set(
      clamp(-A.x * 0.0011 + B.x * 0.003, -0.032, 0.032),
      clamp(-A.y * 0.0007, -0.012, 0.03),
      clamp(-A.z * 0.0006 + 0.02 * wind + B.z * 0.002, -0.02, 0.034),
    );
    _v.set(S.x.step(_v.x, 2.3, 0.3, dt), S.y.step(_v.y, 3.4, 0.32, dt), S.z.step(_v.z, 2.6, 0.35, dt));
    _v.applyQuaternion(this.root.quaternion);
    this.clothU[0].set(_v.x, _v.y, _v.z, 0);
    // (fur is combed the same way, and lies down under its own weight)
    if (this.furMesh) this.furWind.set(_v.x * 14, _v.y * 10 - 0.35, _v.z * 14, 1);
    this.clothU[1].x = 0.0011 + 0.0024 * wind;
    this.clothU[1].y = (this.clothU[1].y + dt * (4.5 + 13 * wind)) % (TAU * 100);
  }

  // Locks of hair: each swings toward the push of the air streaming back over
  // the head and away from the head's own acceleration — bouncing on every
  // footfall, floating up through a jump.
  hairSim(dt, airSpeed) {
    const b = this.b;
    _v.set(0, 0.12, 0).applyMatrix4(b.head.matrixWorld);
    if (!this.simReady) this.headPos.copy(_v);
    _v2.subVectors(_v, this.headPos).divideScalar(dt);
    this.headPos.copy(_v);
    _v3.subVectors(_v2, this.headVel).divideScalar(dt).add(this.accLocal);
    this.headVel.copy(_v2);
    if (!this.simReady) _v3.set(0, 0, 0);
    this.headAcc.x = damp(this.headAcc.x, clamp(_v3.x, -60, 60), 25, dt);
    this.headAcc.y = damp(this.headAcc.y, clamp(_v3.y, -60, 60), 25, dt);
    this.headAcc.z = damp(this.headAcc.z, clamp(_v3.z, -60, 60), 25, dt);
    // (decompose rather than getWorldQuaternion: that would pull the root's
    // world transform back into these root-space matrices)
    b.head.matrixWorld.decompose(_v3, _q, _v2);
    _q.invert();
    const wind = 0.05 + 0.3 * clamp(airSpeed / 25, 0, 1);
    const Bz = this.breeze;
    const push = _v
      .set(-this.headAcc.x * 0.0045 + Bz.x * 0.02, -this.headAcc.y * 0.0055, wind - this.headAcc.z * 0.0035 + Bz.z * 0.01)
      .applyQuaternion(_q);
    for (let i = 0; i < this.hairBones.length; i++) {
      const H = this.hairBones[i];
      const d = H.dir;
      const s = this.hair[i];
      const f = H.f + i * 0.22;
      const k = H.k, lim = H.lim;
      const rx = s.x.step((d.y * push.z - d.z * push.y) * k, f, H.z, dt);
      const ry = s.y.step((d.z * push.x - d.x * push.z) * k, f, H.z, dt);
      const rz = s.z.step((d.x * push.y - d.y * push.x) * k, f, H.z, dt);
      b[H.name].rotation.set(clamp(rx, -lim, lim), clamp(ry, -lim, lim), clamp(rz, -lim, lim));
    }
  }

  // z: where the runner is along the scene's z; dist: how far they have run
  // (the track coordinate behind the floating origin).
  place(z) {
    this.root.position.set(this.x, this.y, z);
    if (this.spinX !== 0 || this.spinZ !== 0) {
      // a roll or a somersault turns about their middle, not their feet
      _q.setFromEuler(_eul.set(this.spinX, 0, this.spinZ));
      _v2.copy(SPIN_PIVOT).applyQuaternion(_q);
      this.root.position.add(_v.copy(SPIN_PIVOT).sub(_v2));
    }
    // their shadow: crisp and dark on the ground, a little lighter and
    // softer the higher they leap, with a shade of contact round the feet
    const g = this.groundY || 0;
    const h = Math.max(0, this.y - g);
    const r = this.castR;
    const spin = this.spinX !== 0 || this.spinZ !== 0;
    const y0 = Math.max(g - 0.2, this.y - (spin ? 0.6 : 0.05));
    this.cast.aim(this.x - r, this.x + r, y0, this.y + this.castTop, z - r, z + r, g, this.x, z, {
      alpha: 0.95 * clamp(1 - h * 0.16, 0.5, 1),
      contact: 0.42 * clamp(1 - h * 2.5, 0, 1),
      reach: 0.3,
    });
  }

  // What the game adds to its scenes for this runner.
  get objects() {
    return [this.root, this.shadow];
  }

  // A little flourish when they're picked on the title screen.
  greet() {}
}
