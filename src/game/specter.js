import * as THREE from '../../vendor/three/three.module.min.js';
import { makeCharacterMaterials, makeSpecterGhostMaterial, makeSpecterEchoMaterial } from '../render/shaders.js';
import { TAU, clamp, smooth, Spring } from './rig.js';
import { palette } from './kit.js';
import { Player, C } from './player.js';
import { Dust } from './dust.js';
import { Haunt } from './haunt.js';
import { Ecto, TAIL_N } from './ecto.js';

// The ghost detective: Specter, a Victorian detective dead since the 1800s
// and still on the case - a crooked tweed deerstalker, an Inverness
// greatcoat with its shoulder cape, an ochre waistcoat and a brass watch
// chain, rolled shirtsleeves; a brass magnifying glass in his right hand and
// a bent briar pipe at the corner of his smile (sculpted in
// tools/runner/specter.py). Everything he wears and carries is solid; the
// rest of him is a ghost's - his face and hands drawn translucent and
// glowing by a pass of their own (FS_SPECTER_GHOST), and below his coat no
// legs at all, only a long glowing tail of him (ecto.js) streaming away
// behind. (And a boy's head on him, a size up, hat and all: the one thing to
// read first down the road.)
//
// He runs on the shared runner (player.js) exactly as everyone else does:
// the same lanes on the same spring, the same jump (apex and airtime), the
// same slide, the same box to be hit in - nothing below is anything but how
// he looks. And he never runs. He moves like what he is:
//   - the glide (in place of a run): he hangs a hand's breadth over the road
//     and is carried along it, rising and settling on the air, his tail
//     swimming behind him in a slow S that runs down to its tip - a sleuth on
//     the scent: hunched forward, his free hand clasped behind his back
//     under the cape, the glass held up before him to the road ahead; every
//     few seconds he sweeps it to one side to look into something, or snaps
//     it up to his eye - aha! - and stretches tall;
//   - the phase-dash (a lane change): he doesn't step across, he slips - all
//     of him smearing sideways along the dash and leaving pale echoes of
//     himself where he was, his tail and coat whipping out behind and
//     catching up, his hat a beat late;
//   - over a jump, a spectral flourish in turn: a twirl (spun right round,
//     the greatcoat flaring out like a bell, the tail winding into a
//     corkscrew, a hand clapped to his hat) or a loop (curled into a ball
//     and turned head over heels, the tail drawn round after him);
//   - under a slide, on the trail: laid out flat along the road like a
//     swimmer, nose down, the glass thrust out ahead of him a few inches
//     over the road reading the ground, a hand on his hat, coat and tail
//     streaming straight back;
//   - standing about, lounging on the air: leant back as if in an armchair,
//     a hand behind his head, his tail curled under him, the glass up; and
//     picked on the title screen, he tips his hat to you, peers at you
//     through the glass and blows a smoke ring of a puff;
//   - and everything about him streams and ripples: the coat's skirt in four
//     panels on springs, the cape on three, waves running down both (in the
//     vertex shader); toward its hem the coat thins into the stuff of him
//     and burns away into ghost-flame licking up it; the pipe
//     smoking; wisps peeling off the coat's hem, his nape and his tail's tip
//     (haunt.js).

// Palette slots: 1-12 are the garment ids baked into the mesh, the rest are
// colours the character shader draws his details with.
export const COL = {
  1: '#97d9cb', // his flesh (a ghost's aquamarine)
  2: '#3c2a26', // hair, mustache (dark brown)
  3: '#efe2c6', // shirt (cream linen)
  4: '#d39a34', // waistcoat (ochre)
  5: '#a0582f', // capelet (brown check)
  6: '#94502b', // greatcoat (the same check)
  7: '#3df2d2', // ghost-flame (where his coat burns away)
  8: '#a95e33', // deerstalker (rust check)
  9: '#cf9d3f', // brass
  10: '#dff1ee', // the lens
  11: '#7a4423', // briar, the glass's handle
  12: '#262021', // the pipe's stem (vulcanite)
  13: '#4f2716', // the check's dark lines
  14: '#c48a52', // (light check)
  15: '#c9663a', // the check's rust overcheck
  16: '#cdb995', // shirt, deep
  17: '#3f8f8c', // flesh, deep
  18: '#defff7', // flesh, light
  19: '#6ff8de', // his glow
  20: '#a3661d', // waistcoat, deep
  21: '#fbe39a', // brass, light
  22: '#f4fffc', // eye whites
  23: '#3fb5ab', // irises (a ghost's: glowing)
  24: '#1c1714', // ink
  25: '#2c5f5a', // mouth
  26: '#2b1d17', // brows
  27: '#a96d3e', // briar, light
  28: '#d8fff7', // the flame's hot edge
  29: '#1f6f6a', // his edge (deep teal)
  30: '#83604e', // hair, light
  31: '#ff8a32', // the ember in the pipe
};

// His tail's colours: [its edge, him, its rim and the light in it]
const TAIL_COL = ['#1d7b75', '#7ff0dc', '#eafffb'];

// How high he hangs over the road (m): a hand's breadth gliding, lower
// sliding, higher lounging about.
const HOVER = 0.13;
const HOVER_SLIDE = 0.07;
const HOVER_IDLE = 0.24;

// His glide: no stride at all - the phase is only the slow rise and fall
// of him on the air (cycles a second: base + per m/s).
const GAIT = {
  cadence: [0.55, 0.018],
  stride: { hipY: 0.8, bob: 0.03 },
  arm: { amp: [0, 0] },
};

// How he handles: the shared lanes and jump (CONFIG's own spring, apex and
// airtime: nothing here changes them); leaning further into a lane than a
// runner would, and settling softly out of the air.
const FEEL = {
  lean: [0.05, 0.5],
  turn: [0.03, 0.42],
  blend: [4.2, 6, 6],
  land: { freq: 2.2, zeta: 0.55, thud: 0 },
};

// His head and hat, drawn a size up on him: the boy under the hat reads at
// a glance, down the road.
const HEAD_SCALE = 1.12;

// The tail (m): how long, how thick (at his hips, inside his clothes).
const TAIL_LEN = 0.98;
const TAIL_R = 0.15;
function tailRadius(s) {
  // full through his hips, swelling a touch just under the coat, then
  // tapering away to a fine point
  const body = s < 0.1 ? 1 : Math.pow(1 - (s - 0.1) / 0.9, 1.25);
  // (drawn in at his hips, clear of the coat and the shirt's tails over it)
  const hips = 0.66 + 0.34 * smooth(0.03, 0.24, s);
  const swell = 1 + 0.08 * Math.exp(-(((s - 0.2) / 0.1) ** 2));
  return TAIL_R * body * swell * hips + 0.004 * (1 - s);
}

// how many echoes of him a dash leaves behind, and how long each lasts (s)
const ECHOES = 3;
const ECHO_LIFE = 0.32;

const mix = (a, b, k) => a + (b - a) * k;
const bump = (a, b, c, d, x) => smooth(a, b, x) * (1 - smooth(c, d, x));
const ease = (x) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m4 = new THREE.Matrix4();
const _air = new THREE.Vector3();
const _acc = new THREE.Vector3();
const _force = new THREE.Vector3();
const _piv = new THREE.Vector3();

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

// A skeleton that holds the pose it was given (an echo's): the renderer's
// per-frame update leaves its matrices as they are.
class Frozen extends THREE.Skeleton {
  update() {}
}

export class Specter extends Player {
  constructor(envDef, asset) {
    super(envDef, asset, { gait: GAIT, feel: FEEL });
    // (his hat floats a little over everyone's crown: what a span overhead
    // has to clear is the top of it, floating, by the shared rule)
    const top = (this.rig.hat?.top ?? 1.53) + HOVER;
    this.headroom = Math.max(this.headroom, top + 0.14);
    // (his coat and his tail reach out behind him)
    this.castR = 1.0;
    this.castTop = top + 0.1;
    this.trickN = 0;
  }

  // --- the look ---------------------------------------------------------------------
  buildLook() {
    const R = this.rig;
    const rig = [
      new THREE.Vector4(R.eye[0], R.eye[1], -0.082, R.mouth[0]),
      new THREE.Vector4(R.cuffU, R.skirt.waist, R.skirt.vent, 0),
      new THREE.Vector4(...R.hat.c, R.glass.r),
    ];
    // x how solid he is, y his own clock, z how far his fades have wandered,
    // w how bright the pipe's ember is
    this.ghostU = new THREE.Vector4(1, 0, 0, 0.6);
    // the waves running down his coat and cape: x how far (m), y their
    // clock, z how hard the wind, w how much of his hem is burning
    this.flutterU = new THREE.Vector4(0, 0, 0, 1);
    const mats = makeCharacterMaterials(this.u, palette(COL), rig, 0.006, null, { style: 'specter', uniforms: { uGhost: { value: this.ghostU }, uFlutter: { value: this.flutterU } } });
    this.mat = mats.mat;
    this.inkMat = mats.ink;
    this.buildBody();
    // his flesh and the glass's lens: the same body again, drawn after
    // everything solid, translucent. (Each pass is handed only its own
    // triangles - the same vertices, two lists of them - so neither does
    // the other's work.)
    const whole = this.mesh.geometry;
    const [solidGeo, ghostGeo] = splitGhost(whole);
    this.mesh.geometry = solidGeo;
    this.inkMesh.geometry = solidGeo;
    this.ghostMat = makeSpecterGhostMaterial(this.mat.uniforms);
    this.ghost = new THREE.SkinnedMesh(ghostGeo, this.ghostMat);
    this.ghost.frustumCulled = false;
    this.ghost.renderOrder = 3;
    this.root.add(this.ghost);
    this.root.updateMatrixWorld(true);
    this.ghost.bind(this.skeleton, this.mesh.bindMatrix);
    // his tail
    this.ecto = new Ecto(this.u, TAIL_LEN, tailRadius, TAIL_COL);
    this.root.add(...this.ecto.objects);
    this.tailRoot = new THREE.Vector3(...R.tailRoot);
    this.tailDir = Array.from({ length: TAIL_N }, () => new THREE.Vector3());
    // the echoes a dash leaves: the whole of him again, each on a skeleton
    // of its own frozen in the pose it was left in, drawn in one pale flat
    // pass (see FS_SPECTER_ECHO); and his tail's tube as it was
    this.echoU = Array.from({ length: ECHOES }, () => new THREE.Vector4(0, 0, 0, 0));
    this.echoes = this.echoU.map((u) => {
      const sk = new Frozen(this.bones, this.skeleton.boneInverses);
      const m = new THREE.SkinnedMesh(whole, makeSpecterEchoMaterial(this.mat.uniforms, u));
      // (its pose is held in his own space, wherever it's left: see echoStep)
      m.bindMode = THREE.DetachedBindMode;
      m.frustumCulled = false;
      m.renderOrder = 0;
      m.visible = false;
      m.userData.noCast = true;
      this.root.add(m);
      m.bind(sk, this.mesh.bindMatrix);
      return { mesh: m, sk, u, t: 9, x: 0 };
    });
    this.echoNext = 0;
    // the smoke and the wisps, in his own space
    this.haunt = new Haunt(this.u, ['#2c958a', '#a5f5e6']);
    this.root.add(...this.haunt.objects);
    // (the thruster's vapour in low gravity, as everyone has)
    this.dust = new Dust(this.u, 48);
    // where things come off him (bind space, carried by their bones)
    this.pipeTop = new THREE.Vector3(...R.pipe.top);
    this.hem = R.hem.map(([bone, p]) => ({ bone, p: new THREE.Vector3(...p) }));
    this.nape = new THREE.Vector3(...R.nape);
    this.puffAt = new THREE.Vector3(0.022, R.mouth[0] + 0.002, R.mouth[1] + 0.006);
    this.emitAt = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    // the hat as it sits on his head (its bone's own place)
    this.hatP0 = this.b.hat.position.clone();
  }

  get objects() {
    return [this.root, this.shadow, this.dust.points];
  }

  forCompile(on) {
    this.dust.forCompile(on);
    this.haunt.forCompile(on);
    for (const e of this.echoes) e.mesh.visible = on;
  }

  // --- state ------------------------------------------------------------------------
  buildSim() {
    super.buildSim();
    this.capeS = { bx: new Spring(), lz: new Spring(), rz: new Spring(), lx: new Spring(), rx: new Spring() };
    this.tailS = { f: new Spring(), b: new Spring(), z: new Spring() };
    // the skirt's four panels, each a waist spring and a lower one: back
    // (x) and out (z)
    this.skirtS = {};
    for (const n of ['skL', 'skR', 'skBL', 'skBR']) this.skirtS[n] = { x: new Spring(), z: new Spring(), x2: new Spring(), z2: new Spring() };
    this.glassS = new Spring();
    this.hatS = { y: new Spring(), x: new Spring(), z: new Spring() };
    this.hoverS = new Spring(HOVER_IDLE);
    this.smearS = new Spring();
    this.chestPos = new THREE.Vector3();
    this.chestVel = new THREE.Vector3();
    this.chestAcc = new THREE.Vector3();
    this.headVy = 0;
  }

  resetSim() {
    super.resetSim();
    this.lastDt = 0;
    this.greetT = 9;
    this.dodgeT = 9;
    this.dodgeDir = 1;
    this.smokeAcc = 0;
    this.puffT = 1.5 + Math.random();
    this.peelT = [0.3, 0.55, 0.8, 0.4];
    this.peelSide = 1;
    this.ember = 0.6;
    this.beat = { t: 2.5 + 2 * Math.random(), kind: 0, k: 0, dir: 1, dur: 1 };
    this.spinY = 0;
    this.loopX = 0;
    this.spinRate = 0;
    for (const s of Object.values(this.capeS || {})) s.reset();
    for (const s of Object.values(this.tailS || {})) s.reset();
    for (const p of Object.values(this.skirtS || {})) for (const s of Object.values(p)) s.reset();
    for (const s of Object.values(this.hatS || {})) s.reset();
    this.glassS?.reset();
    this.hoverS?.reset(HOVER_IDLE);
    this.smearS?.reset();
    this.chestReady = false;
    this.ecto?.reset();
    this.haunt?.clear();
    this.dust?.clear();
    for (const e of this.echoes || []) {
      e.t = 9;
      e.mesh.visible = false;
    }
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
      alpha: 0.75 * clamp(1 - h * 0.16, 0.5, 1),
      contact: 0.08 * clamp(1 - h * 2.5, 0, 1),
      reach: 0.3,
      blur: 0.018,
    });
    this.dust.update(this.lastDt, this.root, z, dist);
    this.lastDt = 0;
  }

  onLand() {}

  onDodge(dir) {
    this.dodgeT = 0;
    this.dodgeDir = dir;
    this.echoSpawn = 0;
  }

  onFastFall() {}

  // Every jump a flourish, in turn: a twirl, then a loop, then a twirl the
  // other way...
  jump() {
    super.jump();
    const n = this.trickN++;
    this.trick = n % 2 === 0 ? 'twirl' : 'loop';
    this.trickDir = n % 4 < 2 ? 1 : -1;
  }

  // Picked on the title screen: he tips his hat to you, peers at you
  // through his glass and blows a puff of smoke.
  greet() {
    this.greetT = 0;
    this.puffT = 1.25;
    this.capeS.bx.v -= 2;
  }

  // --- poses --------------------------------------------------------------------------
  // No legs to pose: under his coat there's only his tail. (The skeleton's
  // legs are held folded out of the way.)
  noLegs(r) {
    r[C.thLx] = 0.2;
    r[C.thRx] = 0.2;
    r[C.thLz] = 0.04;
    r[C.thRz] = 0.04;
    r[C.thLy] = 0;
    r[C.thRy] = 0;
    r[C.knL] = 0.3;
    r[C.knR] = 0.3;
    r[C.anL] = -0.4;
    r[C.anR] = -0.4;
    r[C.toL] = 0;
    r[C.toR] = 0;
  }

  runLegs(r) {
    this.noLegs(r);
  }

  // His free (left) hand clasped behind his back, under the cape - the
  // sleuth's own stance. k: how far into it.
  handBehind(r, k) {
    r[C.shLx] = mix(r[C.shLx], -0.42, k);
    r[C.shLz] = mix(r[C.shLz], 0.16, k);
    r[C.shLy] = mix(r[C.shLy], 1.25, k);
    r[C.elL] = mix(r[C.elL], 1.75, k);
    r[C.wrL] = mix(r[C.wrL], 0.2, k);
    r[C.wrLz] = mix(r[C.wrLz], 0.3, k);
    r[C.clL] = mix(r[C.clL], -0.02, k);
    r[C.clLy] = mix(r[C.clLy], -0.1, k);
  }

  // The glass held up and out before him at the height of his chin, the lens
  // turned to the road ahead (and clear of his face: from behind you see it
  // past his shoulder). k: how far into that hold; bob: a little bounce.
  glassUp(r, k, bob) {
    r[C.shRx] = mix(r[C.shRx], 1.05 + 0.04 * bob, k);
    r[C.shRz] = mix(r[C.shRz], 0.34, k);
    r[C.shRy] = mix(r[C.shRy], -0.25, k);
    r[C.elR] = mix(r[C.elR], 0.95 + 0.05 * bob, k);
    r[C.wrR] = mix(r[C.wrR], -0.55, k);
    r[C.wrRz] = mix(r[C.wrRz], 0.25, k);
    r[C.clR] = mix(r[C.clR], 0.06, k);
    r[C.clRy] = mix(r[C.clRy], 0.05, k);
  }

  // The glass up to his eye, peering through it. k: how far.
  glassEye(r, k) {
    r[C.shRx] = mix(r[C.shRx], 1.12, k);
    r[C.shRz] = mix(r[C.shRz], 0.08, k);
    r[C.shRy] = mix(r[C.shRy], 0.55, k);
    r[C.elR] = mix(r[C.elR], 2.2, k);
    r[C.wrR] = mix(r[C.wrR], -0.75, k);
    r[C.wrRz] = mix(r[C.wrRz], 0.1, k);
  }

  // A hand (left) up to his hat's brim, holding it on.
  handHat(r, k) {
    r[C.shLx] = mix(r[C.shLx], 2.55, k);
    r[C.shLz] = mix(r[C.shLz], 0.55, k);
    r[C.shLy] = mix(r[C.shLy], -0.2, k);
    r[C.elL] = mix(r[C.elL], 2.05, k);
    r[C.wrL] = mix(r[C.wrL], 0.3, k);
    r[C.wrLz] = mix(r[C.wrLz], 0.2, k);
  }

  // The glide (in place of a run): hunched forward on the scent, rising and
  // settling on the air in a slow figure-eight; the glass up before him, a
  // hand behind his back; and now and then a beat of the case - a look
  // aside, glass and all, or the glass snapped up to his eye (see beatStep).
  poseRun(r, f, sp) {
    r.fill(0);
    r[C.sq] = 1;
    const G = this.gait;
    const s1 = Math.sin(f), c1 = Math.cos(f);
    r[C.hipY] = G.stride.hipY + G.stride.bob * s1;
    r[C.hipX] = 0.035 * Math.sin(0.5 * f);
    r[C.hipRoll] = 0.05 * Math.sin(0.5 * f + 0.4);
    r[C.hipYaw] = 0.05 * Math.sin(0.5 * f - 0.3);
    r[C.hipPitch] = 0.12 + 0.03 * c1;
    r[C.spLean] = 0.28 + 0.08 * sp + 0.03 * Math.sin(f - 0.6);
    r[C.chLean] = 0.12;
    r[C.spSide] = -0.5 * r[C.hipRoll];
    r[C.chSide] = -0.3 * r[C.hipRoll];
    r[C.spTwist] = -0.3 * r[C.hipYaw];
    // (chin out, eyes on the road ahead)
    r[C.hdPitch] = -(r[C.hipPitch] + r[C.spLean] + r[C.chLean]) + 0.1 + 0.03 * Math.sin(f - 1.2);
    r[C.hdYaw] = -0.6 * r[C.hipYaw];
    r[C.hdRoll] = 0.14 - 0.4 * r[C.hipRoll];
    this.noLegs(r);
    this.handBehind(r, 1);
    this.glassUp(r, 1, Math.sin(2 * f + 0.8));
    // the beats of the case
    const B = this.beat;
    if (B.k > 0) {
      if (B.kind === 0) {
        // a look aside: head, shoulders and glass swept round, leaning in
        const k = B.k;
        r[C.hdYaw] += 0.62 * B.dir * k;
        r[C.chTwist] += 0.22 * B.dir * k;
        r[C.spTwist] += 0.1 * B.dir * k;
        r[C.hdPitch] += 0.12 * k;
        r[C.shRy] += -0.5 * B.dir * k;
        r[C.shRz] += 0.2 * Math.max(0, B.dir) * k;
        r[C.spSide] -= 0.1 * B.dir * k;
      } else {
        // aha! - the glass up to his eye, drawn up tall
        const k = B.k;
        this.glassEye(r, k);
        r[C.spLean] -= 0.12 * k;
        r[C.hdPitch] += 0.1 * k;
        r[C.sq] += 0.06 * k;
        r[C.hipY] += 0.03 * k;
      }
    }
  }

  // Standing about: lounging on the air, leant back as if in an armchair,
  // a hand behind his head, the glass up turning to look at this and that;
  // drifting and bobbing. (Picked: he tips his hat to you, then peers at
  // you through the glass.)
  poseIdle(id, t) {
    id.fill(0);
    id[C.sq] = 1;
    const br = Math.sin(t * 1.3);
    id[C.hipY] = this.HIP_Y + 0.02 * br;
    id[C.hipX] = 0.02 * Math.sin(t * 0.4);
    id[C.hipRoll] = 0.04 * Math.sin(t * 0.45);
    id[C.hipYaw] = 0.1 * Math.sin(t * 0.27);
    id[C.hipPitch] = -0.16;
    id[C.spLean] = -0.1 + 0.02 * br;
    id[C.chLean] = -0.04;
    id[C.spSide] = 0.04;
    id[C.hdPitch] = 0.2 + 0.05 * Math.sin(t * 0.6);
    id[C.hdYaw] = 0.25 * Math.sin(t * 0.33);
    id[C.hdRoll] = 0.12;
    this.noLegs(id);
    // a hand behind his head
    id[C.shLx] = 0.8;
    id[C.shLz] = 2.45 + 0.04 * br;
    id[C.shLy] = 1.5;
    id[C.elL] = 2.65;
    id[C.wrL] = 0.3;
    id[C.wrLz] = 0.2;
    // the glass up, turning it this way and that
    this.glassUp(id, 1, 0.6 * Math.sin(t * 0.8));
    id[C.shRx] -= 0.25;
    id[C.shRy] += 0.2 * Math.sin(t * 0.5);
    id[C.wrRz] += 0.2 * Math.sin(t * 0.7);
    // the greeting: the hat tipped (by the hand that was behind his head),
    // a little bow; then the glass up to his eye, leaning in to peer at you
    const gt = this.greetT;
    const tip = bump(0.0, 0.3, 0.95, 1.3, gt);
    this.handHat(id, tip);
    id[C.spLean] += 0.22 * tip;
    id[C.hdPitch] += 0.1 * tip;
    const peer = bump(1.15, 1.5, 2.8, 3.4, gt);
    this.glassEye(id, peer);
    id[C.spLean] += 0.2 * peer;
    id[C.hdYaw] = mix(id[C.hdYaw], 0.06, Math.max(tip, peer));
    id[C.hdPitch] += -0.15 * peer;
    return 0;
  }

  // How far through the jump he is (0 take-off .. 1 landing), by the plain
  // arc's speed (a fast-fall hurries it round).
  jumpU() {
    return clamp((this.V0 - this.vyPose) / (2 * this.V0), 0, 1);
  }

  // How far through the jump's flourish (0 .. 1: half a second, from just
  // after he leaves the road).
  trickU() {
    return this.trick ? clamp((this.jumpT - 0.05) / 0.5, 0, 1) : 1;
  }

  // A jump, and its flourish (see applyPose for the turn itself): the twirl
  // drawn up straight and tall to spin, the glass out to one side, a hand
  // clapped to his hat; the loop curled up tight into a ball.
  poseJump(j) {
    const u = this.trickU();
    j.fill(0);
    j[C.sq] = 1;
    this.noLegs(j);
    j[C.hipY] = this.HIP_Y;
    const loop = this.trick === 'loop';
    if (!loop) {
      const k = bump(0.02, 0.18, 0.72, 0.95, u);
      j[C.hipPitch] = mix(0.12, -0.02, k);
      j[C.spLean] = mix(0.25, 0.02, k);
      j[C.chLean] = mix(0.1, 0.0, k);
      j[C.hdPitch] = mix(-0.4, -0.05, k);
      j[C.hdRoll] = 0.1;
      // the take-off stretch, and settling back toward his glide
      j[C.sq] = 1 + 0.12 * bump(0.0, 0.08, 0.2, 0.42, u);
      this.handBehind(j, 1 - k);
      this.handHat(j, k);
      // the glass flung out to the side as he spins
      this.glassUp(j, 1, 0);
      j[C.shRz] = mix(j[C.shRz], 1.3, k);
      j[C.shRx] = mix(j[C.shRx], 0.5, k);
      j[C.elR] = mix(j[C.elR], 0.35, k);
    } else {
      const k = bump(0.04, 0.24, 0.66, 0.92, u);
      j[C.hipPitch] = mix(0.12, 0.55, k);
      j[C.spLean] = mix(0.28, 0.85, k);
      j[C.chLean] = mix(0.1, 0.35, k);
      j[C.hdPitch] = mix(-0.42, 0.3, k);
      j[C.hdRoll] = 0.1;
      j[C.sq] = 1 + 0.1 * bump(0.0, 0.08, 0.2, 0.4, u) - 0.06 * k;
      this.handBehind(j, 1 - k);
      this.handHat(j, k);
      // the glass tucked to his chest
      this.glassUp(j, 1 - k, 0);
      j[C.shRx] = mix(j[C.shRx], 0.55, k);
      j[C.shRz] = mix(j[C.shRz], 0.08, k);
      j[C.shRy] = mix(j[C.shRy], 0.9, k);
      j[C.elR] = mix(j[C.elR], 2.3, k);
      j[C.wrR] = mix(j[C.wrR], 0.2, k);
    }
  }

  // A slide: on the trail - laid out flat along the road, nose down, the
  // glass thrust out ahead of him over the road, a hand holding his hat on;
  // coat and tail streaming straight back.
  poseSlide(s, t) {
    if (this.slideT > 0) this.slideU = this.slideProgress();
    const u = this.slideU ?? 1;
    const k = smooth(0.0, 0.16, u) * (1 - smooth(0.74, 0.96, u));
    s.fill(0);
    s[C.sq] = 1;
    this.noLegs(s);
    const wob = Math.sin(t * 7.5);
    s[C.hipY] = mix(this.gait.stride.hipY, 0.36, k);
    s[C.hipPitch] = mix(0.12, 1.2, k);
    s[C.spLean] = mix(0.28, 0.2, k);
    s[C.chLean] = mix(0.12, 0.06, k);
    // (looking along the road ahead)
    s[C.hdPitch] = mix(-0.4, -1.15, k);
    s[C.hdRoll] = 0.06;
    s[C.hipRoll] = 0.03 * wob * k;
    this.handBehind(s, 1 - k);
    this.handHat(s, k);
    // the glass out ahead, low over the road
    this.glassUp(s, 1, 0);
    s[C.shRx] = mix(s[C.shRx], 2.75, k);
    s[C.shRz] = mix(s[C.shRz], 0.12, k);
    s[C.shRy] = mix(s[C.shRy], 0.0, k);
    s[C.elR] = mix(s[C.elR], 0.15, k);
    s[C.wrR] = mix(s[C.wrR], -0.35 + 0.05 * wob, k);
    s[C.wrRz] = mix(s[C.wrRz], 0.1, k);
  }

  // Out of the air he doesn't land so much as settle: a soft give through
  // his middle, and up again.
  landOverlay(Pz, land) {
    const d = Math.max(0, land), p = Math.max(0, -land);
    Pz[C.hipY] += -0.04 * d + 0.012 * p;
    Pz[C.spLean] += 0.12 * d;
    Pz[C.hdPitch] -= 0.06 * d;
    Pz[C.sq] += -0.05 * d + 0.025 * p;
    Pz[C.shLz] += 0.1 * d;
  }

  // Across a lane: his head and shoulders lead the dash, leaning into it
  // and looking where he's going (see applyPose for the smear; the tail and
  // the coat whip out behind of themselves).
  laneOverlay(Pz, lc) {
    const live = 1 - (this.crashW || 0);
    Pz[C.hdYaw] -= 0.3 * lc * live;
    Pz[C.spSide] -= 0.22 * lc * live;
    Pz[C.chSide] -= 0.14 * lc * live;
    Pz[C.hdRoll] -= 0.12 * lc * live;
    Pz[C.hipRoll] -= 0.16 * lc * live;
    Pz[C.chTwist] -= 0.1 * lc * live;
  }

  // (an elbow never bends backward.) All of him lifted off the road on the
  // air; turned through a jump's flourish; and smeared along a dash.
  applyPose(Pz, roll) {
    Pz[C.elL] = Math.max(0, Pz[C.elL]);
    Pz[C.elR] = Math.max(0, Pz[C.elR]);
    super.applyPose(Pz, roll);
    const b = this.b;
    const dt = this.lastDt || 0;
    const want = this.crashed ? 0.03 : mix(mix(HOVER, HOVER_IDLE, this.w.idle), HOVER_SLIDE, this.w.slide);
    const h = this.hoverS.step(want, 1.4, 0.7, dt);
    b.body.position.y += h + 0.01 * Math.sin(this.time * 1.9);
    // the jump's flourish: the twirl turns him right round about himself;
    // the loop turns him head over heels about his middle
    // (by the time since he took off, so a turn begun always comes right
    // round, landing or not - and once round is round: nothing left over)
    const tu = this.trickU();
    const turn = tu > 0 && tu < 1 && !this.crashed ? ease(tu) * TAU : 0;
    const prevY = this.spinY, prevX = this.loopX;
    this.spinY = this.trick === 'twirl' ? turn * this.trickDir : 0;
    this.loopX = this.trick === 'loop' ? turn : 0;
    const spin = this.spinY, loop = this.loopX;
    this.spinRate = dt > 0 ? Math.min(40, Math.abs(this.spinY - prevY + this.loopX - prevX) / dt) : 0;
    if (spin !== 0) b.body.rotation.y += spin;
    if (loop !== 0) {
      // about his middle
      _piv.set(0, 0.82 + h, 0);
      b.body.rotation.x += loop;
      _q.setFromAxisAngle(_v.set(1, 0, 0), loop);
      _p.copy(_piv).applyQuaternion(_q);
      b.body.position.add(_d.subVectors(_piv, _p));
    }
    // the smear: stretched along the dash as he slips across, the faster
    // the more (and squeezed thin up and down to keep his size)
    const sm = this.smearS.step(clamp(Math.abs(this.vx) / 14, 0, 1) * (1 - (this.crashW || 0)), 6, 0.7, dt);
    if (sm > 0.002) {
      b.body.scale.x *= 1 + 0.32 * sm;
      b.body.scale.y *= 1 - 0.08 * sm;
    }
    // (a boy's head: a size bigger than a man's on him, the hat with it)
    b.head.scale.setScalar(HEAD_SCALE);
    // the hat: sat on his head, lifting off it a moment as he falls away
    // under it (and settling back), tipped back by the headwind
    const H = this.hatS;
    b.hat.position.copy(this.hatP0);
    b.hat.position.y += Math.max(0, H.y.x);
    b.hat.rotation.set(H.x.x, 0, H.z.x);
  }

  // --- secondary motion -------------------------------------------------------------
  simulate(dt, steps, sp, airSpeed) {
    const b = this.b;
    // how the chest moves (his space): what the capelet, the coat and the
    // hat answer to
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
    this.beatStep(dt);
    this.clothStep(dt, airSpeed);
    this.tailStep(dt);
    this.ghostStep(dt);
    this.hauntStep(dt);
    this.echoStep(dt);
  }

  // The beats of the case while he glides: every few seconds, a look aside
  // (glass and all) or - now and then - the glass snapped up to his eye.
  beatStep(dt) {
    const B = this.beat;
    const gliding = this.mode === 'run' && this.w.run > 0.6 && !this.crashed;
    B.t -= dt;
    if (B.t <= 0 && gliding) {
      B.kind = Math.random() < 0.3 ? 1 : 0;
      B.dir = Math.random() < 0.5 ? -1 : 1;
      B.dur = B.kind ? 1.1 : 1.4;
      B.age = 0;
      B.t = 3.5 + 3.5 * Math.random();
      if (B.kind === 1) this.puffT = Math.min(this.puffT, B.dur * 0.8);
    }
    if (B.age !== undefined) {
      B.age += dt;
      const u = B.age / B.dur;
      B.k = (B.kind ? bump(0, 0.18, 0.62, 1, u) : bump(0, 0.3, 0.68, 1, u)) * this.w.run;
      if (u >= 1) {
        B.age = undefined;
        B.k = 0;
      }
    }
  }

  // The capelet, the coat's skirt and the shirt's tails: each a hanging
  // panel on springs, pushed back by the headwind and away from his own
  // acceleration - so they lift a beat after he moves, float up as he rises
  // over a jump and settle as he comes down, flare out as he spins - with a
  // flutter running down them. And the glass's bob, and the hat.
  clothStep(dt, airSpeed) {
    const b = this.b, A = this.chestAcc, S = this.capeS, T = this.tailS, K = this.skirtS;
    const wind = clamp(airSpeed / 26, 0, 1);
    const t = this.time;
    const live = 1 - (this.crashW || 0);
    const flut = 0.035 * wind * Math.sin(t * 9.3) + 0.025 * wind * Math.sin(t * 13.7 + 1);
    const lift = clamp(-A.y * 0.012, -0.2, 0.35);
    const duck = 1 - 0.5 * this.w.slide;
    // (spinning, everything hanging off him flies out)
    const fling = clamp(this.spinRate * this.spinRate * 0.004, 0, 1) * (this.trick === 'twirl' ? 1 : 0.4);
    // the cape (back: + lifts its hem back and up)
    const back = (0.12 + 0.45 * wind * duck + clamp(A.z * 0.01, -0.25, 0.25) + lift + flut + 0.5 * fling) * live;
    const bx = S.bx.step(back, 2.2, 0.32, dt);
    b.capeB.rotation.x = -clamp(bx, -0.15, 0.95);
    const side = clamp(A.x * 0.012, -0.3, 0.3);
    const lx = S.lx.step((0.06 + 0.28 * wind + 0.5 * lift) * live, 2.4, 0.34, dt);
    const rx = S.rx.step((0.06 + 0.28 * wind + 0.5 * lift) * live, 2.5, 0.34, dt);
    const lz = S.lz.step((0.05 + 0.3 * Math.max(0, lift) + side + 0.6 * flut + 0.7 * fling) * live, 2.6, 0.3, dt);
    const rz = S.rz.step((0.05 + 0.3 * Math.max(0, lift) - side - 0.6 * flut + 0.7 * fling) * live, 2.7, 0.3, dt);
    b.capeL.rotation.set(-clamp(lx, -0.2, 0.8), 0, -clamp(lz, -0.2, 0.9));
    b.capeR.rotation.set(-clamp(rx, -0.2, 0.8), 0, clamp(rz, -0.2, 0.9));
    // the skirt: four panels, each bending at the waist and again lower down
    // (the lower spring a little softer and later: the wave runs down it)
    const knee = 1 - 0.7 * this.w.slide;
    for (const n of ['skL', 'skR', 'skBL', 'skBR']) {
      const P = K[n];
      const sx = n === 'skL' || n === 'skBL' ? -1 : 1;
      const isBack = n === 'skBL' || n === 'skBR';
      const ph = (sx < 0 ? 0 : 1.7) + (isBack ? 0.9 : 0);
      const fl = wind * (0.05 * Math.sin(t * 8.1 + ph) + 0.035 * Math.sin(t * 12.9 + 2 * ph));
      const bk = (isBack ? 0.14 + 0.5 * wind : 0.05 + 0.32 * wind) * knee + clamp(A.z * 0.012, -0.3, 0.3) + 0.8 * lift + fl;
      const out = (isBack ? 0.04 : 0.08) + 0.35 * Math.max(0, lift) + clamp(-sx * A.x * 0.014, -0.3, 0.35) + 0.5 * fling + 0.6 * fl;
      const x1 = P.x.step(bk * live, isBack ? 2.0 : 2.3, 0.3, dt);
      const z1 = P.z.step(out * live, 2.4, 0.3, dt);
      const x2 = P.x2.step((0.4 * bk + 1.4 * fl) * live, 1.7, 0.26, dt);
      const z2 = P.z2.step((0.35 * out - 0.8 * fl - 0.25 * fling) * live, 1.9, 0.26, dt);
      b[n].rotation.set(-clamp(x1, -0.35, 1.1), 0, sx * clamp(z1, -0.15, 0.62));
      b[n + '2'].rotation.set(-clamp(x2, -0.4, 0.7), 0, sx * clamp(z2, -0.3, 0.6));
    }
    // the shirt's tails, under it all: barely
    const fb = T.f.step((0.08 * wind + 0.4 * lift) * live, 2.6, 0.3, dt);
    const tb = T.b.step((0.08 + 0.12 * wind + 0.3 * lift) * live, 2.3, 0.3, dt);
    const tz = T.z.step(side * live, 2.4, 0.35, dt);
    b.tailF.rotation.set(-clamp(fb, -0.3, 0.4), 0, clamp(tz, -0.2, 0.2));
    b.tailB.rotation.set(-clamp(tb, -0.1, 0.3), 0, clamp(tz, -0.2, 0.2));
    // the glass bobs in his grip a moment behind his hand
    const g = this.glassS.step(clamp(-A.y * 0.006, -0.15, 0.15), 3.2, 0.3, dt);
    b.glass.rotation.set(g, 0, 0);
    // the hat: lifted off his head as he drops away under it, tipped back
    // by the wind and his own surge, swung across by a dash; held on by his
    // hand (when it's there) and settling back
    const held = Math.max(this.w.slide, this.w.jump);
    const H = this.hatS;
    H.y.step(clamp(-A.y * 0.0022, -0.02, 0.06) * (1 - held) * live, 2.6, 0.28, dt);
    H.x.step((-0.03 - 0.05 * wind + clamp(A.z * 0.004, -0.1, 0.1)) * (1 - 0.7 * held) * live, 2.8, 0.35, dt);
    H.z.step(clamp(A.x * 0.006, -0.2, 0.2) * (1 - held) * live, 2.6, 0.3, dt);
    // the waves running down the coat and cape
    const F = this.flutterU;
    F.x = 0.004 + 0.012 * wind + 0.01 * fling;
    F.y += dt * (3 + 9 * wind);
    F.z = wind;
  }

  // The tail: where the pose holds it, then the spine swung (ecto.js).
  // Held in a long curve out of his hips - falling straight under the coat,
  // then streaming back and curling up at its tip as he glides, swimming in
  // a slow S running down it; coiled loosely under him as he lounges; curled
  // up after him through a jump; and laid straight back along the road as
  // he slides.
  tailStep(dt) {
    const E = this.ecto;
    const t = this.time;
    const W = this.w;
    const tot = W.run + W.jump + W.slide + W.idle || 1;
    const wr = W.run / tot, wj = W.jump / tot, ws = W.slide / tot, wi = W.idle / tot;
    const spd = clamp(this.speed / 24, 0, 1);
    const live = 1 - (this.crashW || 0);
    // the hips: where it starts, and how they're turned
    const M = this.boneM('hips');
    E.tgt[0].copy(this.tailRoot).applyMatrix4(M);
    _q.setFromRotationMatrix(_m4.extractRotation(this.b.hips.matrixWorld));
    const n = TAIL_N;
    const swim = t * TAU * (0.9 + 0.5 * spd);
    for (let k = 1; k < n; k++) {
      const s = (k - 0.5) / (n - 1);
      // pitch: 0 straight down, + back; yaw: round about him
      const wave = Math.sin(swim - s * 4.2);
      const run = 0.08 + 1.25 * smooth(0.18, 0.78, s) + 0.45 * smooth(0.82, 1, s) + 0.12 * spd * s + 0.1 * s * Math.sin(swim * 0.7 - s * 3 + 1);
      const runY = (0.05 + 0.52 * s) * wave;
      const idle = 0.06 + 1.05 * smooth(0.15, 1, s) + 0.08 * Math.sin(t * 1.1 - s * 3);
      const idleY = (2.4 * Math.pow(s, 1.5) + 0.3 * Math.sin(t * 0.4)) * (0.6 + 0.4 * smooth(0.2, 0.6, s)) + 0.12 * s * Math.sin(t * 1.3 - s * 4);
      const jmp = 0.25 + 1.9 * smooth(0.1, 1, s);
      const jmpY = 1.2 * s * (this.trickDir || 1) + 0.2 * s * wave;
      const sld = 0.12 + 0.18 * s;
      const sldY = 0.16 * s * wave;
      const pitch = (wr * run + wi * idle + wj * jmp + ws * sld) * live + 0.15 * (1 - live);
      const yaw = wr * runY + wi * idleY + wj * jmpY + ws * sldY;
      const sp = Math.sin(pitch);
      _v.set(sp * Math.sin(yaw), -Math.cos(pitch), sp * Math.cos(yaw)).applyQuaternion(_q);
      E.tgt[k].copy(E.tgt[k - 1]).addScaledVector(_v, E.seg);
    }
    // swung by his own acceleration (felt backward), a breath of gravity and
    // the air streaming past
    _force.copy(this.accLocal).multiplyScalar(-0.55);
    _force.y -= 1.2;
    _air.copy(this.air).multiplyScalar(0.6);
    const floor = (this.groundY || 0) - this.y;
    E.step(dt, _force, _air, 0.5, (s) => 0.34 * Math.pow(1 - s, 1.3) + 0.022, floor);
    E.u.x = t;
    E.u.z = 0.6 + 0.6 * spd * W.run + 0.4 * W.idle;
    // (burning brighter through a dash or a flourish)
    E.u.y = Math.max(this.smearS.x, clamp(this.spinRate / 12, 0, 1));
  }

  // How solid he is: breathing a little; flickering when he's hit; his
  // own clock for the drifting clouds of him; the pipe's ember drawing up as
  // he puffs.
  ghostStep(dt) {
    const t = this.time;
    const G = this.ghostU;
    const hit = this.crashed ? Math.exp(-this.crashT * 2) : 0;
    const flick = hit > 0.01 ? 0.6 + 0.4 * Math.sin(t * 47) * Math.sin(t * 29) : 1;
    G.x = (0.95 + 0.05 * Math.sin(t * 1.9)) * (1 - 0.5 * hit) * flick;
    G.y = t;
    G.z = Math.sin(t * 0.37) * 0.8 + 0.2 * Math.sin(t * 1.1);
    this.ember = Math.max(0.35, this.ember - dt * 0.7);
    G.w = this.ember * (0.85 + 0.15 * Math.sin(t * 11));
    this.ecto.u.w = G.x;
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
      this.puffT = running ? 1.8 + 1.8 * r() : 2.6 + 2.4 * r();
      this.ember = 1;
      _p.copy(this.puffAt).applyMatrix4(M);
      const n = 6 + Math.floor(r() * 3);
      _q.setFromRotationMatrix(_m4.extractRotation(this.b.head.matrixWorld));
      for (let i = 0; i < n; i++) {
        // (out to his right and up, clear of his face, then off back
        // over his shoulder)
        _v.set(0.45 + 0.35 * r(), 0.18 + 0.2 * r(), 0.05 + 0.15 * r()).applyQuaternion(_q);
        _v.x += (r() - 0.5) * 0.15;
        H.emitSmoke(_p, _v, 0.05 + 0.025 * r(), 6 + 2 * r(), 0.78, 1.5 + 0.5 * r(), 1);
      }
    }
    // the wisps: where they come off him now - the coat's hem behind him,
    // his nape, his tail's tip
    const E = this.emitAt;
    E[0].copy(this.hem[0].p).applyMatrix4(this.boneM(this.hem[0].bone));
    E[1].copy(this.hem[1].p).applyMatrix4(this.boneM(this.hem[1].bone));
    E[2].copy(this.nape).applyMatrix4(M);
    E[3].copy(this.ecto.p[TAIL_N - 1]);
    // the hem's every fraction of a second as he goes (one side then the
    // other), the tail's often, the nape less; fewer standing about
    const P = this.peelT;
    const spinning = this.spinRate > 2.5;
    if (spinning) for (const w of H.w) if (w.src >= 0 && w.src !== 2) w.src = -1;
    for (let i = 0; i < 4; i++) {
      P[i] -= dt;
      if (P[i] > 0 || !live || (spinning && i !== 2)) continue;
      const hem = i < 2, tip = i === 3;
      const wait = hem ? (running ? 0.28 + 0.4 * r() : 0.8 + 0.8 * r()) : tip ? (running ? 0.22 + 0.3 * r() : 0.5 + 0.6 * r()) : running ? 0.65 + 0.9 * r() : 1.1 + 1.2 * r();
      P[i] = wait;
      this.peelSide = -this.peelSide;
      H.peel(i, hem ? 0.1 + 0.14 * r() : tip ? 0.14 + 0.14 * r() : 0.1 + 0.12 * r(), hem ? 0.034 + 0.014 * r() : tip ? 0.03 + 0.012 * r() : 0.026 + 0.008 * r(), i === 0 ? -1 : i === 1 ? 1 : this.peelSide);
    }
    H.update(dt, E, _air, 1 - 0.75 * sliding);
  }

  // The echoes of him a dash leaves behind: every few hundredths of a
  // second through it one is left where he is - the pose of that moment,
  // frozen - standing in the air at that place across the road as he slips
  // on, and fading.
  echoStep(dt) {
    const dashing = this.dodgeT < 0.22 && Math.abs(this.vx) > 3 && !this.crashed;
    if (dashing) {
      this.echoSpawn = (this.echoSpawn ?? 0) - dt;
      if (this.echoSpawn <= 0) {
        this.echoSpawn = 0.06;
        const e = this.echoes[this.echoNext];
        this.echoNext = (this.echoNext + 1) % ECHOES;
        // (the bones' matrices as they are now: the renderer won't touch
        // them again)
        this.skeleton.update();
        e.sk.boneMatrices.set(this.skeleton.boneMatrices.subarray(0, this.bones.length * 16));
        if (e.sk.boneTexture) e.sk.boneTexture.needsUpdate = true;
        e.t = 0;
        e.x = this.x;
        e.mesh.quaternion.identity();
      }
    }
    for (const e of this.echoes) {
      if (e.t >= ECHO_LIFE) {
        e.mesh.visible = false;
        continue;
      }
      e.t += dt;
      const u = e.t / ECHO_LIFE;
      e.mesh.visible = u < 1;
      // (where it was left across the road, in his space: he's carried on)
      e.mesh.position.set(e.x - this.x, 0, 0).applyQuaternion(this.invQ);
      e.u.x = (1 - u) * (1 - u) * 0.55;
      e.u.y = this.time;
    }
  }
}
