import * as THREE from '../../vendor/three/three.module.min.js';
import { makeCharacterMaterials, makeSpecterGhostMaterial } from '../render/shaders.js';
import { TAU, clamp, smooth, Spring } from './rig.js';
import { palette } from './kit.js';
import { Player, C, cyc } from './player.js';
import { CONFIG } from '../config.js';
import { Dust } from './dust.js';
import { Haunt } from './haunt.js';

// The ghost detective: Specter, a short Victorian detective dead since the
// 1800s and still dressed for work - a crooked tweed deerstalker, a checked
// capelet over an ochre waistcoat and a brass watch chain, rolled
// shirtsleeves, his shirttail hanging out, knee breeches; a brass
// magnifying glass in his right hand and a bent wooden pipe at the corner
// of his smile (sculpted in tools/runner/specter.py). His flesh is a
// ghost's, drawn translucent by a pass of its own (FS_SPECTER_GHOST); his
// clothes, his glass and his pipe are solid.
//
// He runs on the shared runner (player.js) exactly as everyone else does:
// the same lanes on the same spring, the same jump (apex and airtime), the
// same slide, the same box to be hit in - nothing below is anything but
// how he looks. On top of it:
//   - he floats a few inches over the road (the whole of him lifted on his
//     own bones: the runner's own height, and so everything the game
//     checks, stays where it is) and never touches it - a buoyant stride
//     with no footfall: as one knee comes forward, the other bare foot
//     trails behind, toes relaxed, then swings through as his body rises
//     and settles in a shallow arc (runLegs, poseRun);
//   - he leans forward, his head tilted a little, as if something just
//     ahead has caught his eye; the glass held up before him, bobbing in
//     his grip;
//   - his capelet and his shirttail hang on springs off his shoulders and
//     hips, and lift a beat after his shoulders move (capeStep);
//   - across a lane his head and shoulders lead and his heels drift the
//     other way a moment before they catch up (laneOverlay);
//   - over a jump he gathers his knees up and opens back into his stride;
//     under a slide he folds low, the glass tucked against his chest, the
//     brim of his hat tipped forward;
//   - and his pipe smokes - a thin curl rising off the bowl, bending back
//     the faster he goes and streaming over his back as he ducks, and every
//     few seconds a proper puff blown out the side of his mouth; narrow
//     aquamarine wisps peel away from his heels and the hair at his nape
//     (haunt.js).

// Palette slots: 1-12 are the garment ids baked into the mesh, the rest are
// colours the character shader draws his details with.
export const COL = {
  1: '#9fe4d6', // his flesh (a ghost's aquamarine)
  2: '#3b2820', // hair, mustache (dark brown)
  3: '#efe2c6', // shirt (cream linen)
  4: '#d39a34', // waistcoat (ochre)
  5: '#a0582f', // capelet (brown check)
  6: '#94502b', // coat (the same check)
  7: '#6b4029', // breeches (brown wool)
  8: '#a95e33', // deerstalker (rust check)
  9: '#cf9d3f', // brass
  10: '#dff1ee', // the lens
  11: '#7a4423', // briar, the glass's handle
  12: '#262021', // the pipe's stem (vulcanite)
  13: '#4f2716', // the check's dark lines
  14: '#c48a52', // (light check)
  15: '#c9663a', // the check's rust overcheck
  16: '#cdb995', // shirt, deep
  17: '#4b9d96', // flesh, deep
  18: '#e9fff9', // flesh, light
  19: '#7ff6df', // his glow
  20: '#a46a1c', // waistcoat, deep
  21: '#fbe39a', // brass, light
  22: '#f4fffc', // eye whites
  23: '#3a261b', // irises (dark brown)
  24: '#1c1714', // ink
  25: '#3d2a26', // mouth
  26: '#2b1d17', // brows
  27: '#a96d3e', // briar, light
  28: '#4c2c1b', // breeches, deep
  29: '#246965', // his edge (deep teal)
  30: '#6e4b39', // hair, light
  31: '#ff8a32', // the ember in the pipe
};

// How high he floats over the road (m): a few inches; less as he ducks.
const HOVER = 0.1;
const HOVER_SLIDE = 0.05;

// His stride: no footfall, so it's slower than a run and keyed rather than
// placed (see runLegs). Strides a second: base + per m/s.
const GAIT = {
  cadence: [1.05, 0.034],
  stride: { hipY: 0.8, bob: 0.02 },
  arm: { amp: [0.5, 0.12] },
};

// A leg's float through one stride (8 keys round it: 0 the leg sweeping
// forward under him, pi/2 its knee at the front, 3pi/2 trailing behind, toes
// relaxed): thigh swing, knee bend, ankle (- toes pointed), toes (- curled).
const LEG = {
  th: [0.2, 0.6, 0.78, 0.6, 0.28, -0.04, -0.22, -0.08],
  kn: [1.12, 1.12, 1.0, 0.86, 0.82, 0.9, 1.04, 1.18],
  an: [-0.42, -0.3, -0.22, -0.28, -0.34, -0.48, -0.6, -0.54],
  to: [0.04, 0.1, 0.12, 0.05, -0.06, -0.16, -0.22, -0.1],
};

// How he handles: the shared lanes and jump (CONFIG's own spring, apex and
// airtime: nothing here changes them); a soft lean into a lane and a gentle
// settle out of the air.
const FEEL = {
  lean: [0.034, 0.4],
  turn: [0.024, 0.34],
  blend: [4.2, 5, 5.5],
  land: { freq: 2.6, zeta: 0.62, thud: 0 },
};

const mix = (a, b, k) => a + (b - a) * k;
const bump = (a, b, c, d, x) => smooth(a, b, x) * (1 - smooth(c, d, x));

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _air = new THREE.Vector3();
const _acc = new THREE.Vector3();
const _leg = new Float32Array(8);

// The body's triangles in two lists over the same vertices: what's solid,
// and his flesh with the glass's lens (material 1 and 10: see specter.py).
// (One that straddles the two - the lens's rim in its ring - goes in both:
// each pass keeps only its own fragments of it.)
function splitGhost(geo) {
  const mat = geo.attributes.aMat.array;
  const idx = geo.index.array;
  const solid = [], ghost = [];
  const isGhost = (v) => mat[v] === 1 || mat[v] === 10;
  for (let t = 0; t < idx.length; t += 3) {
    const n = isGhost(idx[t]) + isGhost(idx[t + 1]) + isGhost(idx[t + 2]);
    if (n > 0) ghost.push(idx[t], idx[t + 1], idx[t + 2]);
    if (n < 3) solid.push(idx[t], idx[t + 1], idx[t + 2]);
  }
  const Arr = idx.constructor;
  const make = (list) => {
    const g = new THREE.BufferGeometry();
    for (const [k, a] of Object.entries(geo.attributes)) g.setAttribute(k, a);
    g.setIndex(new THREE.BufferAttribute(new Arr(list), 1));
    return g;
  };
  return [make(solid), make(ghost)];
}

export class Specter extends Player {
  constructor(envDef, asset) {
    super(envDef, asset, { gait: GAIT, feel: FEEL });
    // (his hat floats a little over everyone's crown: what a span overhead
    // has to clear is the top of it, floating, by the shared rule)
    const top = (this.rig.hat?.top ?? 1.53) + HOVER;
    this.headroom = Math.max(this.headroom, top + 0.14);
    this.castR = 0.85;
    this.castTop = top + 0.1;
  }

  // --- the look ---------------------------------------------------------------------
  buildLook() {
    const R = this.rig;
    const rig = [
      new THREE.Vector4(R.eye[0], R.eye[1], -0.082, R.mouth[0]),
      new THREE.Vector4(R.cuffU, R.band[0], R.band[1], R.footX),
      new THREE.Vector4(...R.hat.c, R.glass.r),
    ];
    this.ghostU = new THREE.Vector4(1, 0, 0, 0.6);
    const mats = makeCharacterMaterials(this.u, palette(COL), rig, 0.006, null, { style: 'specter', uniforms: { uGhost: { value: this.ghostU } } });
    this.mat = mats.mat;
    this.inkMat = mats.ink;
    this.buildBody();
    // his flesh and the glass's lens: the same body again, drawn after
    // everything solid, translucent. (Each pass is handed only its own
    // triangles - the same vertices, two lists of them - so neither does
    // the other's work: no flesh in the solid pass or its ink hull, nothing
    // but flesh and glass in the ghost's.)
    const [solidGeo, ghostGeo] = splitGhost(this.mesh.geometry);
    this.mesh.geometry = solidGeo;
    this.inkMesh.geometry = solidGeo;
    this.ghostMat = makeSpecterGhostMaterial(this.mat.uniforms);
    this.ghost = new THREE.SkinnedMesh(ghostGeo, this.ghostMat);
    this.ghost.frustumCulled = false;
    this.ghost.renderOrder = 3;
    this.root.add(this.ghost);
    this.root.updateMatrixWorld(true);
    this.ghost.bind(this.skeleton, this.mesh.bindMatrix);
    // the smoke and the wisps, in his own space
    this.haunt = new Haunt(this.u, ['#2c958a', '#93eedd']);
    this.root.add(...this.haunt.objects);
    // (the thruster's vapour in low gravity, as everyone has)
    this.dust = new Dust(this.u, 48);
    // where things come off him (bind space, carried by their bones)
    this.pipeTop = new THREE.Vector3(...R.pipe.top);
    this.heels = R.heels.map((h) => new THREE.Vector3(...h));
    this.nape = new THREE.Vector3(...R.nape);
    this.puffAt = new THREE.Vector3(0.022, R.mouth[0] + 0.002, R.mouth[1] + 0.006);
    this.emitAt = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  }

  get objects() {
    return [this.root, this.shadow, this.dust.points];
  }

  forCompile(on) {
    this.dust.forCompile(on);
    this.haunt.forCompile(on);
  }

  // --- state ------------------------------------------------------------------------
  buildSim() {
    super.buildSim();
    this.capeS = { bx: new Spring(), lz: new Spring(), rz: new Spring(), lx: new Spring(), rx: new Spring() };
    this.tailS = { f: new Spring(), b: new Spring(), z: new Spring() };
    this.glassS = new Spring();
    this.legLag = new Spring();
    this.hoverS = new Spring(HOVER);
    this.chestPos = new THREE.Vector3();
    this.chestVel = new THREE.Vector3();
    this.chestAcc = new THREE.Vector3();
  }

  resetSim() {
    super.resetSim();
    this.lastDt = 0;
    this.greetT = 9;
    this.dodgeT = 9;
    this.smokeAcc = 0;
    this.puffT = 1.5 + Math.random();
    this.peelT = [0.3, 0.55, 0.8];
    this.peelSide = 1;
    this.ember = 0.6;
    for (const s of Object.values(this.capeS || {})) s.reset();
    for (const s of Object.values(this.tailS || {})) s.reset();
    this.glassS?.reset();
    this.legLag?.reset();
    this.hoverS?.reset(HOVER);
    this.chestReady = false;
    this.haunt?.clear();
    this.dust?.clear();
  }

  update(dt, speed, groundAt) {
    this.lastDt = dt;
    this.greetT += dt;
    this.dodgeT += dt;
    super.update(dt, speed, groundAt);
  }

  place(z, dist = 0) {
    super.place(z);
    // his shadow: he never touches the road, so hardly a shade of contact
    // under him, and the shadow a little softer, thrown from a few inches up
    const g = this.groundY || 0;
    const h = Math.max(0, this.y - g) + HOVER;
    const r = this.castR;
    const spin = this.spinX !== 0 || this.spinZ !== 0;
    const y0 = Math.max(g - 0.2, this.y - (spin ? 0.6 : 0.05));
    this.cast.aim(this.x - r, this.x + r, y0, this.y + this.castTop, z - r, z + r, g, this.x, z, {
      alpha: 0.9 * clamp(1 - h * 0.16, 0.5, 1),
      contact: 0.12 * clamp(1 - h * 2.5, 0, 1),
      reach: 0.3,
      blur: 0.015,
    });
    this.dust.update(this.lastDt, this.root, z, dist);
    this.lastDt = 0;
  }

  onLand() {}

  onDodge(dir) {
    this.dodgeT = 0;
    this.dodgeDir = dir;
  }

  onFastFall() {}

  // Picked on the title screen: he raises the glass to his eye and peers
  // through it at you, and blows a puff of smoke.
  greet() {
    this.greetT = 0;
    this.puffT = 0.55;
    this.capeS.bx.v -= 2;
  }

  // --- poses --------------------------------------------------------------------------
  // His legs, floating (see LEG): each a stride's turn round the keys, the
  // second half a stride behind the first. (In place of the shared run's
  // planted feet: nothing of his ever meets the road.)
  floatLegs(r, f, k = 1) {
    for (let side = 0; side < 2; side++) {
      const ph = f + side * Math.PI;
      const th = cyc(LEG.th, ph), kn = cyc(LEG.kn, ph), an = cyc(LEG.an, ph), to = cyc(LEG.to, ph);
      const o = side * 4;
      _leg[o] = th;
      _leg[o + 1] = kn;
      _leg[o + 2] = an;
      _leg[o + 3] = to;
    }
    const L = (a, b) => (k >= 1 ? b : mix(a, b, k));
    r[C.thLx] = L(r[C.thLx], _leg[0]);
    r[C.knL] = L(r[C.knL], _leg[1]);
    r[C.anL] = L(r[C.anL], _leg[2]);
    r[C.toL] = L(r[C.toL], _leg[3]);
    r[C.thRx] = L(r[C.thRx], _leg[4]);
    r[C.knR] = L(r[C.knR], _leg[5]);
    r[C.anR] = L(r[C.anR], _leg[6]);
    r[C.toR] = L(r[C.toR], _leg[7]);
    r[C.thLz] = L(r[C.thLz], 0.035);
    r[C.thRz] = L(r[C.thRz], 0.035);
    r[C.thLy] = L(r[C.thLy], 0.04);
    r[C.thRy] = L(r[C.thRy], 0.04);
  }

  runLegs(r, f) {
    this.floatLegs(r, f);
  }

  // The glass held up before him in his right hand, its lens to the road
  // ahead, as his sheet holds it: the upper arm drawn back at his side, the
  // forearm level across the front of his waistcoat (which shows through
  // it, seen side on), the glass up before his chest. k: how far into that
  // hold; bob: a little bounce in his grip.
  holdGlass(r, k, bob) {
    r[C.shRx] = mix(r[C.shRx], -0.24 + 0.03 * bob, k);
    r[C.shRz] = mix(r[C.shRz], 0.13, k);
    r[C.shRy] = mix(r[C.shRy], 0.3, k);
    r[C.elR] = mix(r[C.elR], 1.98 + 0.05 * bob, k);
    r[C.wrR] = mix(r[C.wrR], -0.22, k);
    r[C.wrRz] = mix(r[C.wrRz], -0.12, k);
    r[C.clR] = mix(r[C.clR], 0.03, k);
  }

  // His float: the shared run's shape (lean, twist, the arms' swing) laid
  // under his own - leaning in, head tilted, the glass up, his free arm
  // swinging easy; the hips rising and settling in a shallow arc twice a
  // stride (as each trailing foot swings through).
  poseRun(r, f, sp) {
    super.poseRun(r, f, sp);
    const G = this.gait;
    r[C.hipY] = G.stride.hipY + G.stride.bob * (0.5 + 0.5 * Math.cos(2 * f));
    r[C.hipX] = 0.012 * Math.sin(f);
    r[C.hipYaw] = -0.11 * Math.sin(f);
    r[C.hipRoll] = 0.03 * Math.cos(f);
    r[C.hipPitch] = 0.02;
    r[C.spLean] = 0.2 + 0.07 * sp + 0.02 * Math.cos(2 * f + 0.6);
    r[C.chLean] = 0.07;
    r[C.spTwist] = 0.08 * Math.sin(f);
    r[C.chTwist] = 0.06 * Math.sin(f);
    r[C.spSide] = -0.4 * r[C.hipRoll];
    // (eyes on something just ahead: the head down a touch and tilted)
    r[C.hdPitch] = r[C.hipPitch] + r[C.spLean] + r[C.chLean] - 0.36;
    r[C.hdYaw] = -0.5 * (r[C.hipYaw] + r[C.spTwist] + r[C.chTwist]) + 0.04;
    r[C.hdRoll] = 0.2;
    // his free arm: an easy swing with the opposite leg, the elbow soft
    const q = f + Math.PI + Math.PI / 2;
    const amp = G.arm.amp[0] + G.arm.amp[1] * sp;
    r[C.shLx] = 0.12 + amp * Math.sin(q - Math.PI / 2 + 0.25);
    r[C.shLz] = 0.2 + 0.04 * Math.cos(q);
    r[C.shLy] = 0.05;
    r[C.elL] = 0.55 + 0.25 * Math.max(0, Math.sin(q - Math.PI / 2 + 0.6));
    r[C.wrL] = 0.12;
    r[C.wrLz] = 0.06;
    r[C.clLy] = 0.18 * (r[C.shLx] - 0.1);
    r[C.clL] = 0.02;
    this.holdGlass(r, 1, Math.sin(2 * f + 0.8));
    r[C.clRy] = 0.04 * Math.sin(f);
  }

  // Standing about: floating, bobbing on the air, his bare feet hanging, the
  // glass up; looking round (and when he's picked, the glass up to his eye).
  poseIdle(id, t) {
    super.poseIdle(id, t);
    const br = Math.sin(t * 1.7);
    id[C.hipY] = this.HIP_Y + 0.062 + 0.012 * br;
    id[C.hipX] = 0.01 * Math.sin(t * 0.4);
    id[C.hipRoll] = 0.02 * Math.sin(t * 0.45);
    id[C.hipYaw] = 0.05 * Math.sin(t * 0.31);
    id[C.hipPitch] = 0.0;
    id[C.spLean] = 0.14 + 0.012 * br;
    id[C.chLean] = 0.04;
    id[C.hdPitch] = -0.06 + 0.04 * Math.sin(t * 0.6);
    id[C.hdRoll] = 0.2;
    // his feet hanging loose under him, drifting
    const sw = Math.sin(t * 0.9);
    id[C.thLx] = 0.22 + 0.05 * sw;
    id[C.knL] = 0.5 + 0.06 * sw;
    id[C.anL] = -0.42;
    id[C.toL] = -0.12;
    id[C.thRx] = 0.02 - 0.04 * sw;
    id[C.knR] = 0.34 - 0.04 * sw;
    id[C.anR] = -0.46;
    id[C.toR] = -0.15;
    id[C.thLz] = 0.03;
    id[C.thRz] = 0.04;
    id[C.thLy] = 0.05;
    id[C.thRy] = 0.08;
    // his free arm loose at his side
    id[C.shLx] = 0.05 + 0.03 * Math.sin(t * 0.5);
    id[C.shLz] = 0.14;
    id[C.elL] = 0.35 + 0.03 * br;
    id[C.wrL] = 0.1;
    this.holdGlass(id, 1, 0.5 * Math.sin(t * 1.3));
    // the greeting: the glass up to his eye, leaning in to peer at you
    const g = bump(0.0, 0.35, 1.6, 2.2, this.greetT);
    id[C.shRx] = mix(id[C.shRx], 1.05, g);
    id[C.shRz] = mix(id[C.shRz], 0.12, g);
    id[C.shRy] = mix(id[C.shRy], 0.5, g);
    id[C.elR] = mix(id[C.elR], 2.25, g);
    id[C.wrR] = mix(id[C.wrR], -0.75, g);
    id[C.spLean] += 0.08 * g;
    id[C.hdYaw] = mix(id[C.hdYaw], 0.06, g);
    id[C.hdPitch] += -0.05 * g;
    return 0;
  }

  // How far through the jump he is (0 take-off .. 1 landing), by the plain
  // arc's speed (a fast-fall hurries it round).
  jumpU() {
    return clamp((this.V0 - this.vyPose) / (2 * this.V0), 0, 1);
  }

  // A jump: he gathers his knees up under him, his free arm out for
  // balance, and opens back into his stride as he comes down.
  poseJump(j) {
    const u = this.jumpU();
    const gather = bump(0.02, 0.22, 0.55, 0.88, u);
    const open = smooth(0.62, 1.0, u);
    j.fill(0);
    j[C.sq] = 1;
    j[C.hipY] = this.HIP_Y - 0.02;
    j[C.spLean] = 0.18 + 0.16 * gather;
    j[C.chLean] = 0.06;
    j[C.hdPitch] = 0.02 - 0.06 * gather;
    j[C.hdRoll] = 0.18;
    // (a stride's legs, where he'll open back into them)
    this.floatLegs(j, this.phase);
    const tuckTh = [1.25, 1.18], tuckKn = [2.05, 2.0];
    const k = gather * (1 - open);
    j[C.thLx] = mix(j[C.thLx], tuckTh[0], k);
    j[C.thRx] = mix(j[C.thRx], tuckTh[1], k);
    j[C.knL] = mix(j[C.knL], tuckKn[0], k);
    j[C.knR] = mix(j[C.knR], tuckKn[1], k);
    j[C.anL] = mix(j[C.anL], -0.62, k);
    j[C.anR] = mix(j[C.anR], -0.58, k);
    j[C.toL] = mix(j[C.toL], -0.18, k);
    j[C.toR] = mix(j[C.toR], -0.18, k);
    j[C.thLz] = 0.05 + 0.04 * k;
    j[C.thRz] = 0.05 + 0.04 * k;
    // his free arm out to the side for balance, the glass held up
    j[C.shLx] = 0.25 + 0.2 * gather;
    j[C.shLz] = 0.3 + 0.55 * gather;
    j[C.elL] = 0.6 + 0.2 * gather;
    j[C.wrL] = -0.1;
    this.holdGlass(j, 1, -gather);
  }

  // A slide: folded low over his knees, gliding, the glass tucked against
  // his chest, the brim of his hat tipped forward.
  poseSlide(s, t) {
    if (this.slideT > 0) this.slideU = 1 - clamp(this.slideT / CONFIG.slide.time, 0, 1);
    const u = this.slideU ?? 1;
    // (his legs fold up under him before his hips sink, and his hips rise
    // again before his legs open out: his toes never reach the road)
    const k = smooth(0.03, 0.14, u) * (1 - smooth(0.76, 0.93, u));
    const kl = smooth(0.0, 0.08, u) * (1 - smooth(0.86, 1.0, u));
    s.fill(0);
    s[C.sq] = 1;
    // (a stride's legs at the ends, so he folds out of it and opens back
    // into it)
    this.floatLegs(s, this.phase);
    s[C.hipY] = mix(this.gait.stride.hipY, 0.5, k);
    s[C.hipPitch] = -0.08 * k;
    s[C.spLean] = mix(0.22, 0.84, k);
    s[C.chLean] = mix(0.07, 0.3, k);
    // (the brim tipped forward: his face down toward the road ahead)
    s[C.hdPitch] = mix(-0.15, -0.42, k);
    s[C.hdRoll] = 0.12;
    // knees drawn up under his chest, feet tucked beneath him, floating
    const wob = 0.025 * Math.sin(t * 9);
    s[C.thLx] = mix(s[C.thLx], 2.0 + wob, kl);
    s[C.thRx] = mix(s[C.thRx], 1.94 - wob, kl);
    s[C.knL] = mix(s[C.knL], 2.48, kl);
    s[C.knR] = mix(s[C.knR], 2.44, kl);
    s[C.anL] = mix(s[C.anL], -0.3, kl);
    s[C.anR] = mix(s[C.anR], -0.26, kl);
    s[C.toL] = mix(s[C.toL], -0.18, kl);
    s[C.toR] = mix(s[C.toR], -0.15, kl);
    s[C.thLz] = 0.09 * kl + 0.035;
    s[C.thRz] = 0.11 * kl + 0.035;
    // the glass tucked in against his chest, his free arm round his knees
    s[C.shRx] = mix(0.26, 0.55, k);
    s[C.shRz] = mix(0.1, -0.05, k);
    s[C.shRy] = mix(0.42, 1.0, k);
    s[C.elR] = mix(1.8, 2.45, k);
    s[C.wrR] = mix(-0.45, 0.25, k);
    s[C.wrRz] = mix(-0.12, -0.3, k);
    s[C.shLx] = mix(0.1, 0.95, k);
    s[C.shLz] = mix(0.2, 0.22, k);
    s[C.shLy] = 0.35 * k;
    s[C.elL] = mix(0.5, 1.25, k);
    s[C.wrL] = 0.3 * k;
  }

  // Out of the air he doesn't land so much as settle: a soft give through
  // the knees and the hover, and up again.
  landOverlay(Pz, land) {
    const d = Math.max(0, land), p = Math.max(0, -land);
    Pz[C.hipY] += -0.03 * d + 0.012 * p;
    Pz[C.knL] += 0.3 * d;
    Pz[C.knR] += 0.3 * d;
    Pz[C.thLx] += 0.2 * d;
    Pz[C.thRx] += 0.2 * d;
    Pz[C.spLean] += 0.1 * d;
    Pz[C.shLz] += 0.15 * d;
  }

  // Across a lane his head and shoulders lead the turn - leaning into it,
  // looking where he's going - while his heels and the wisps off them
  // drift the other way for a moment before they catch up.
  laneOverlay(Pz, lc, dt) {
    super.laneOverlay(Pz, lc, dt);
    const live = 1 - (this.crashW || 0);
    Pz[C.spSide] -= 0.16 * lc * live;
    Pz[C.chSide] -= 0.12 * lc * live;
    Pz[C.hdRoll] -= 0.1 * lc * live;
    const lag = this.legLag.step(lc, 1.9, 0.62, dt || 0);
    Pz[C.hipRoll] -= (0.22 * lc + 0.3 * lag) * live;
    Pz[C.thLz] += 0.12 * Math.max(0, lag) * live;
    Pz[C.thRz] += 0.12 * Math.max(0, -lag) * live;
    this.lagX = lag;
  }

  // (an elbow never bends backward.) And all of him lifted a few inches
  // off the road, bobbing a little on the air.
  applyPose(Pz, roll) {
    Pz[C.elL] = Math.max(0, Pz[C.elL]);
    Pz[C.elR] = Math.max(0, Pz[C.elR]);
    super.applyPose(Pz, roll);
    const dt = this.lastDt || 0;
    const want = this.crashed ? 0.02 : mix(HOVER, HOVER_SLIDE, this.w.slide);
    const h = this.hoverS.step(want, 1.6, 0.7, dt);
    this.b.body.position.y += h + 0.008 * Math.sin(this.time * 2.1);
  }

  // --- secondary motion -------------------------------------------------------------
  simulate(dt, steps, sp, airSpeed) {
    const b = this.b;
    // how the chest moves (his space): what the capelet and the shirt's
    // tails hanging off him answer to
    _p.set(0, 0, 0).applyMatrix4(b.chest.matrixWorld);
    if (!this.chestReady) {
      this.chestPos.copy(_p);
      this.chestVel.set(0, 0, 0);
      this.chestReady = true;
    }
    _v.subVectors(_p, this.chestPos).divideScalar(dt);
    this.chestPos.copy(_p);
    const acc = _acc.copy(_v).sub(this.chestVel).divideScalar(dt).add(this.accLocal);
    this.chestVel.copy(_v);
    const k = 1 - Math.exp(-dt * 20);
    this.chestAcc.x += (clamp(acc.x, -40, 40) - this.chestAcc.x) * k;
    this.chestAcc.y += (clamp(acc.y, -40, 40) - this.chestAcc.y) * k;
    this.chestAcc.z += (clamp(acc.z, -40, 40) - this.chestAcc.z) * k;
    this.capeStep(dt, airSpeed);
    this.ghostStep(dt);
    this.hauntStep(dt);
  }

  // The capelet and the shirt's tails: each a hanging panel on a spring,
  // pushed back by the headwind and away from his own acceleration - so they
  // lift a beat after his shoulders and hips move, float up as he rises over
  // a jump and settle as he comes down.
  capeStep(dt, airSpeed) {
    const b = this.b, A = this.chestAcc, S = this.capeS, T = this.tailS;
    const wind = clamp(airSpeed / 26, 0, 1);
    const t = this.time;
    const live = 1 - (this.crashW || 0);
    const flut = 0.03 * wind * Math.sin(t * 9.3) + 0.02 * wind * Math.sin(t * 13.7 + 1);
    const lift = clamp(-A.y * 0.012, -0.2, 0.35);
    // (back: + lifts its hem back and up)
    const duck = 1 - 0.6 * this.w.slide;
    const back = (0.1 + 0.4 * wind * duck + clamp(A.z * 0.01, -0.25, 0.25) + lift + flut) * live;
    const bx = S.bx.step(back, 2.2, 0.32, dt);
    b.capeB.rotation.x = -clamp(bx, -0.15, 0.85);
    // the sides: back with the wind, out with his sideways lurch and the lift
    const side = clamp(A.x * 0.012, -0.3, 0.3);
    const lx = S.lx.step((0.06 + 0.25 * wind + 0.5 * lift) * live, 2.4, 0.34, dt);
    const rx = S.rx.step((0.06 + 0.25 * wind + 0.5 * lift) * live, 2.5, 0.34, dt);
    const lz = S.lz.step((0.04 + 0.3 * Math.max(0, lift) + side + 0.6 * flut) * live, 2.6, 0.3, dt);
    const rz = S.rz.step((0.04 + 0.3 * Math.max(0, lift) - side - 0.6 * flut) * live, 2.7, 0.3, dt);
    b.capeL.rotation.set(-clamp(lx, -0.2, 0.7), 0, -clamp(lz, -0.2, 0.6));
    b.capeR.rotation.set(-clamp(rx, -0.2, 0.7), 0, clamp(rz, -0.2, 0.6));
    // the shirt's tails: the back one streaming back, the front pushed by
    // his knees as they come through
    const knees = Math.max(this.pose[C.thLx], this.pose[C.thRx]);
    const fb = T.f.step((0.12 * wind - 0.25 * Math.max(0, knees - 0.3) + 0.6 * lift) * live, 2.6, 0.3, dt);
    const tb = T.b.step((0.15 + 0.45 * wind + lift + 0.5 * flut) * live, 2.3, 0.3, dt);
    const tz = T.z.step(side * 1.2 * live, 2.4, 0.35, dt);
    b.tailF.rotation.set(-clamp(fb, -0.5, 0.5), 0, clamp(tz, -0.3, 0.3));
    b.tailB.rotation.set(-clamp(tb, -0.2, 0.8), 0, clamp(tz, -0.3, 0.3));
    // the glass bobs in his grip a moment behind his hand
    const g = this.glassS.step(clamp(-A.y * 0.006, -0.15, 0.15), 3.2, 0.3, dt);
    b.glass.rotation.set(g, 0, 0);
  }

  // How solid he is: breathing a little; flickering when he's hit; his
  // own clock for the drifting clouds of him; the pipe's ember drawing up as
  // he puffs.
  ghostStep(dt) {
    const t = this.time;
    const G = this.ghostU;
    const hit = this.crashed ? Math.exp(-this.crashT * 2) : 0;
    const flick = hit > 0.01 ? 0.65 + 0.35 * Math.sin(t * 47) * Math.sin(t * 29) : 1;
    G.x = (0.95 + 0.05 * Math.sin(t * 1.9)) * (1 - 0.5 * hit) * flick;
    G.y = t;
    G.z = Math.sin(t * 0.37) * 0.8 + 0.2 * Math.sin(t * 1.1);
    this.ember = Math.max(0.35, this.ember - dt * 0.7);
    G.w = this.ember * (0.85 + 0.15 * Math.sin(t * 11));
  }

  // The smoke off his pipe and the wisps off him (haunt.js).
  hauntStep(dt) {
    const H = this.haunt;
    const r = Math.random;
    const running = this.mode === 'run' && this.speed > 0.5;
    const sliding = this.w.slide;
    const live = !this.crashed;
    // the air streaming past him, his share of it (his space: +z back):
    // back the faster he goes and the lower he's ducked, sideways against a
    // lane change
    this.invQ.copy(this.root.quaternion).invert();
    _air.set(-this.vx * 0.55, 0, 0.1 + this.speed * (0.042 + 0.09 * sliding)).applyQuaternion(this.invQ);
    _air.x += this.breeze.x * 0.06;
    // where the smoke rises from: the top of the bowl
    const M = this.boneM('head');
    _p.copy(this.pipeTop).applyMatrix4(M);
    // the curl: a steady trickle, thicker just after he's puffed
    this.smokeAcc += dt * (running ? 34 : 24) * (0.8 + 0.4 * this.ember);
    while (this.smokeAcc >= 1 && live) {
      this.smokeAcc -= 1;
      _v.set((r() - 0.5) * 0.05, 0.3 + 0.12 * r(), (r() - 0.5) * 0.05);
      H.emitSmoke(_p, _v, 0.022, 5.2 - 1.6 * sliding, 0.5, 1.2 - 0.35 * sliding, 0);
    }
    if (!live) this.smokeAcc = 0;
    // and a proper puff now and then, out of the side of his mouth
    this.puffT -= dt;
    if (this.puffT <= 0 && live) {
      this.puffT = running ? 1.5 + 1.5 * r() : 2.6 + 2.4 * r();
      this.ember = 1;
      _p.copy(this.puffAt).applyMatrix4(M);
      const n = 6 + Math.floor(r() * 3);
      for (let i = 0; i < n; i++) {
        // (out to his right and up, clear of his face, then off back
        // over his shoulder)
        _v.set(0.45 + 0.35 * r(), 0.18 + 0.2 * r(), 0.05 + 0.15 * r()).applyQuaternion(_q.setFromRotationMatrix(this.b.head.matrixWorld));
        _v.x += (r() - 0.5) * 0.15;
        H.emitSmoke(_p, _v, 0.05 + 0.025 * r(), 6 + 2 * r(), 0.78, 1.5 + 0.5 * r(), 1);
      }
    }
    // the wisps: where they come off him now
    const E = this.emitAt;
    E[0].copy(this.heels[0]).applyMatrix4(this.boneM('footL'));
    E[1].copy(this.heels[1]).applyMatrix4(this.boneM('footR'));
    E[2].copy(this.nape).applyMatrix4(this.boneM('head'));
    // a heel peels every fraction of a second as he goes (one then the
    // other), the nape less often; fewer standing about
    const P = this.peelT;
    for (let i = 0; i < 3; i++) {
      P[i] -= dt;
      if (P[i] > 0 || !live) continue;
      const heel = i < 2;
      const wait = heel ? (running ? 0.32 + 0.45 * r() : 0.8 + 0.8 * r()) : running ? 0.65 + 0.9 * r() : 1.1 + 1.2 * r();
      P[i] = wait;
      this.peelSide = -this.peelSide;
      H.peel(i, heel ? 0.08 + 0.12 * r() : 0.1 + 0.12 * r(), heel ? 0.032 + 0.012 * r() : 0.026 + 0.008 * r(), i === 0 ? -1 : i === 1 ? 1 : this.peelSide);
    }
    H.update(dt, E, _air, 1 - 0.75 * sliding);
  }
}
