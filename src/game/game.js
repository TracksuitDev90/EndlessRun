import * as THREE from '../../vendor/three/three.module.min.js';
import { CONFIG } from '../config.js';
import { shared, makeEnvUniforms, copyEnvUniforms, lerpEnvUniforms, DRAIN_NONE, DRAIN_ALL } from '../render/shaders.js';
import { Particles } from '../render/particles.js';
import { World } from '../world/world.js';
import { WORLD_ORDER } from '../world/index.js';
import { RNG } from '../core/rng.js';
import { Course } from './course.js';
import { ChunkStreamer, LEAF_SET } from './chunks.js';
import { ObstacleField } from './obstacles.js';
import { GemField } from './gems.js';
import { Sparkles } from '../render/sparkles.js';
import { CHARACTERS, characterById, pickableById } from './characters.js';
import { ChaseCamera } from './camera.js';
import { Portal } from './portal.js';
import { Dream } from './dream.js';
import { WaterFx } from './bubbles.js';
import { Splash } from './splash.js';
import { Warp } from './warp.js';
import { Sands } from './sands.js';
import { COMPANIONS, companionById } from './companions.js';
import { Progress } from './progress.js';
import { Powers, POWERS } from './powers.js';
import { PowerFx } from './powerfx.js';
import { Preparer, warmObjects, compileObjects, uploadObjects, waitFor, HURRY } from './prep.js';
import { WorldBuilds } from '../world/builds.js';

const damp = (a, b, k, dt) => a + (b - a) * (1 - Math.exp(-k * dt));
const smooth01 = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
const NO_MOTES = { color: '#000000', size: 1, drift: [0, 0, 0], opacity: 0 };
// (wonkOf's answer: [how far unstuck, how wonky]; one array, reused)
const NO_WONK = [0, 0];
const _wonk = [0, 0];
const CHEST = 0.9; // a collected gem is sucked into the runner's chest, this high above their feet
// the work done ahead of time, per frame (ms; see prep.js and prepBudget)
const PREP_IDLE = 8;
const PREP_RUNNING = 2.5;
const PREP_URGENT = 6;
const PREP_REST = 1.2; // s with none, as a run starts or a doorway is crossed
// the next world must be ready this far short of its doorway (m), before
// anything of it can be placed or seen (see needWorld); and from this far
// it's hurried
const NEED_BY = CONFIG.viewAhead + 40;
const NEED_SOON = NEED_BY + 220;
const NUMERALS = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
const numeral = (n) => NUMERALS[n - 1] || String(n);

// Where a popping lid (spec.lid: a sunken chest) is in its cycle, keeping
// time exactly as the object shader does (LID): c, seconds into the cycle
// (it pops at POP_AT), and how hard this one pops (0 it stays shut, 0.4 a
// burp, 1 flung wide).
const POP_AT = 0.42;
const _at = { x: 0, y: 0, h: 0 }; // (scratch for Game.collide)
export function lidPop(time, p0, every) {
  const tt = time + p0 * 0.15915 * every;
  const cyc = Math.floor(tt / every);
  const h = (cyc * 0.618034 + p0 * 0.3183) % 1;
  return { c: tt - cyc * every, pop: h < 0.15 ? 0 : h < 0.4 ? 0.4 : 1 };
}

// Who runs as the game starts, and who with (null: alone): the title screen's
// last picks, with ?runner= and ?companion= over them. main.js loads these
// two before the title screen, and everyone else behind it.
export function startingRunner(params) {
  return params.runner ? characterById(params.runner) : pickableById(readString('er.runner'));
}
export function startingCompanion(params) {
  if (params.companion === 'none') return null;
  return companionById(params.companion || readString('er.companion') || CONFIG.companion.id);
}

// Orchestrates one run: streaming, obstacles, the player, doorways between
// worlds, the camera and the two-pass portal render.
export class Game {
  // start: the World the run starts in, already loaded (main.js fetched its
  // module first); every other world is a shell until it's wanted (see
  // prepareWorld)
  constructor({ renderer, ui, audio, params, assets, companionAssets = {}, worlds, start }) {
    this.renderer = renderer;
    this.ui = ui;
    this.audio = audio;
    this.params = params;

    this.worlds = worlds || WORLD_ORDER.map((e) => new World(e));
    this.startWorld = start || this.worlds[0];
    // (whatever lights everything before a world does: overwritten each
    // frame by the world the runner's in)
    const env = this.startWorld.def.env;
    this.env0 = env;
    // The doorways: every world's door - the way INTO it, built in its own
    // style (def.gate, def.door) - in one shared set that always stands in
    // the world you're running through, lit by it (see updateDoors). Each
    // world's is added as that world is prepared.
    this.doors = new World({ id: 'doors', name: 'doors', env, build() {} }, { sky: false });
    // the work done ahead of time, between frames (see prep.js)
    this.prep = new Preparer();
    // (the worlds' builds, off the main thread: see world/builds.js)
    this.builds = new WorldBuilds();
    this.late = 0; // how many times a world had to be finished at once (?debug)
    this.course = new Course(this.worlds, (w) => this.wantWorld(w));
    this.chunks = new ChunkStreamer(this);
    this.obstacles = new ObstacleField(this);
    this.gems = new GemField(this);
    // every runner whose model is here is built before the title screen:
    // whoever's about to run, at least (main.js loads them first; the rest
    // of the cast arrive behind the title screen and are let in by
    // admitRunner). Either way a runner can only be picked once they're
    // built, their shaders compiled and everything of theirs on the GPU, so
    // picking one is instant and never compiles a shader mid-game; only the
    // one you picked is simulated and drawn
    this.runners = {};
    for (const c of CHARACTERS) if (assets[c.id]) this.runners[c.id] = this.makeRunner(c, assets[c.id]);
    // (?runner= runs as anyone, even one still locked; the one remembered
    // only if they can still be picked)
    this.runnerId = startingRunner(params).id;
    if (!this.runners[this.runnerId]) throw new Error(`the runner '${this.runnerId}' has not been loaded`);
    this.player = this.runners[this.runnerId];
    // the animal who runs with you: built up front if their model's here, as
    // the runners are (?companion=none to run alone)
    this.companions = {};
    for (const c of COMPANIONS) if (companionAssets[c.id]) this.companions[c.id] = c.mind(this, c, c.make(env, companionAssets[c.id]));
    this.alone = params.companion === 'none';
    const cdef = startingCompanion(params);
    this.companionId = cdef && this.companions[cdef.id] ? cdef.id : null;
    this.companion = this.companionId ? this.companions[this.companionId] : null;
    this.cam = new ChaseCamera();
    this.portal = new Portal();
    // (room for more: the Frostbound Pass's snowfall, see updateSnow)
    this.particles = new Particles(240, 99, 1400);
    // a second layer some worlds use (env.particles2): Hell's falling ash
    // under its rising embers; invisible elsewhere
    this.particles2 = new Particles(320, 7, 800);
    this.sparkles = new Sparkles();
    this.dream = new Dream();
    // under the sea: the bubbles, swirl and sand round the runner, lit as
    // the runner is (see bubbles.js)
    this.waterU = makeEnvUniforms(env);
    this.water = new WaterFx(this.waterU);
    // coming into a world with env.splash, the screen is splashed with water
    this.splash = new Splash();
    // through a doorway into a world with env.warp, the jump to light speed
    this.warp = new Warp();
    // a world with env.sands: the runner's footprints in it, and the surf
    // before a doorway into the sea (see sands.js); one with env.snow: their
    // footprints in the snow, and the powder they kick up
    this.sands = new Sands();
    // what's kept between runs (the gem bank, each companion's level), the
    // companions' abilities and what they leave in the world to be seen
    this.progress = new Progress(COMPANIONS.map((c) => c.id));
    this.powers = new Powers(this);
    this.powerFx = new PowerFx(this, env);
    this.shieldT = 0; // Pitcher Protection: nothing can hurt the runner while it lasts
    this.folding = false; // World Fold: the portal's closing over the screen

    this.sceneMain = new THREE.Scene();
    this.scenePortal = new THREE.Scene();
    this.sceneMain.add(...this.player.objects, this.portal.depthMesh, this.particles.points, this.particles2.points, this.sparkles.points, ...this.water.objects);
    if (this.companion) this.sceneMain.add(...this.companion.objects);
    this.sceneMain.add(...this.powerFx.objects);
    this.sceneMain.add(this.doors.root);
    this.scenePortal.add(this.portal.stencilMesh);

    this.time = 0;
    this.prepRest = 0; // the work ahead rests until (see prepBudget)
    this.frameStep = 1 / 60; // the usual frame interval (set by the main loop)
    this.god = !!params.god;
    this.tutorialDone = readFlag('er.tutorialDone');
    this.best = readNumber('er.best');
    this.ui.setBest(this.best);
    this.newRun(true);
  }

  makeRunner(c, asset) {
    const r = c.make(this.env0, asset);
    // (a runner whose jump can keep them up longer asks first: see roadClear)
    r.roomAhead = (sec) => this.roadClear(sec);
    // (and one who plays about while cruising asks whether there's nothing
    // at all on the road for a while: see roadOpen)
    r.openRoad = (sec) => this.state === 'running' && this.roadOpen(sec);
    return r;
  }

  // --- the rest of the cast ------------------------------------------------------
  // Someone whose model arrived after the loading screen (main.js, which only
  // lets them in while the title screen's up): built, then their shaders
  // compiled and everything of theirs drawn once out of sight, a step at a
  // time between the title screen's frames (see prep.js), and only then to
  // be picked: nothing of theirs is ever compiled or uploaded mid-run.
  admitRunner(c, asset) {
    if (this.runners[c.id]) return Promise.resolve();
    return this.prep.add(`runner:${c.id}`, (ctx) => this.admitSteps(ctx, () => this.makeRunner(c, asset), (r) => (this.runners[c.id] = r), (r) => r.forCompile?.bind(r), (r) => r.renderShadow(this.renderer)), 1, () => this.state === 'title').done;
  }

  admitCompanion(c, asset) {
    if (this.companions[c.id]) return Promise.resolve();
    return this.prep.add(`companion:${c.id}`, (ctx) => this.admitSteps(ctx, () => c.mind(this, c, c.make(this.env0, asset)), (m) => (this.companions[c.id] = m), (m) => m.forCompile.bind(m), (m) => m.body.renderShadow(this.renderer)), 1, () => this.state === 'title').done;
  }

  *admitSteps(ctx, make, admit, forCompile, shadow) {
    const x = make();
    yield;
    // (their shadow's target allocated now, not the first time it's drawn)
    shadow(x);
    yield* warmObjects(this.renderer, this.cam.camera, x.objects, { ...ctx, get now() { return ctx.now; }, reveal: false, forCompile: forCompile(x) });
    for (const o of x.objects) o.removeFromParent();
    admit(x);
  }

  // --- worlds ahead of time --------------------------------------------------------
  // Only the world the run starts in is built before the title screen. Every
  // other is prepared before its doorway can come into view: its module
  // fetched, every batch built and indexed (a batch a step), the door into
  // it built into the shared doors, then all of it compiled and drawn once
  // out of sight - in small steps between frames (see prep.js). While the
  // title screen (or the crash card) is up, the worlds ahead are prepared
  // one after another, in the order they'll come, as far as the time
  // allows: there a long frame costs nothing. While running, only the next
  // world along is, a sliver of each frame, from the moment it's on the
  // course - a whole world before it's needed (see needWorld). World Fold
  // waits for its world (see powers.js).

  // Fetch a world's module (the course asks, see Course.ensure): once, and
  // if that fails, again a few seconds later.
  wantWorld(w) {
    if (w.def || w.loading || performance.now() < (w.retryAt || 0)) return;
    w.load().catch((e) => {
      w.retryAt = performance.now() + 3000;
      console.warn(`[world] ${w.id} couldn't be fetched`, e);
    });
  }

  worldReady(w) {
    return w.ready && w.doorReady;
  }

  // (the title screen or the crash card: no run to keep smooth)
  idle = () => this.state === 'title' || this.state === 'crashed';

  // Queue a world's preparation; door false: not the door into it (the
  // world the run starts in, before the title screen); idleOnly: only while
  // nobody's running (see idleAhead). Asked for again with more, the queued
  // job does more. Returns the job, or null if there's nothing left to do.
  prepareWorld(w, prio = 0, { door = true, idleOnly = false } = {}) {
    if (w.ready && (w.doorReady || !door)) return null;
    const job = this.prep.add(`world:${w.id}`, (ctx) => this.worldSteps(w, ctx), prio, idleOnly ? this.idle : null);
    job.ctx.door ||= door;
    if (!idleOnly) job.when = null;
    return job;
  }

  *worldSteps(w, ctx) {
    const r = this.renderer;
    const cam = this.cam.camera;
    const o = { get now() { return ctx.now; }, burst: ctx.burst, progress: () => ctx.progress?.('gpu') };
    while (!w.def) {
      try {
        yield waitFor(w.load());
      } catch (e) {
        console.warn(`[world] ${w.id} couldn't be fetched`, e);
        yield waitFor(new Promise((res) => setTimeout(res, 3000)));
      }
    }
    if (!w.built) {
      ctx.stage = 'build';
      // built by the worker while the frames carry on, its batches then made
      // here a prop a step; or here, if it can't be (or it's wanted at once)
      const ops = yield* this.workerBuild(w, false, ctx);
      for (const _ of ops ? w.buildFrom(ops) : w.build()) {
        ctx.progress?.('build');
        yield;
      }
    }
    if (!w.ready) {
      ctx.stage = 'weld';
      for (const _ of w.weldAll()) yield;
      ctx.stage = 'compile';
      yield* compileObjects(r, cam, [...w.root.children], o);
      ctx.stage = 'upload';
      yield* uploadObjects(r, cam, [...w.root.children], o);
      w.ready = true;
    }
    if (ctx.door && !w.doorReady) {
      ctx.stage = 'door';
      if (!w.doorBatches) {
        const ops = yield* this.workerBuild(w, true, ctx);
        w.doorBatches ??= this.doors.addDoor(w.def, ops);
      }
      yield;
      for (const b of w.doorBatches) b.weld();
      const objects = w.doorBatches.flatMap((b) => [b.mesh, b.ink]);
      yield* compileObjects(r, cam, objects, o);
      yield* uploadObjects(r, cam, objects, o);
      w.doorReady = true;
    }
  }

  // A world's build (or with door, the door into it's) from the worker:
  // the list of its steps, or null to build it here - if there's no worker,
  // it failed, or the world's wanted at once (a step that can't wait).
  *workerBuild(w, door, ctx) {
    if (ctx.now || ctx.burst) return null;
    try {
      return yield waitFor(this.builds.build(w.id, door), true);
    } catch (e) {
      if (e !== HURRY) console.warn(`[builds] ${w.id}`, e);
      return null;
    }
  }

  // Every frame: the world through the next doorway must be ready before
  // anything of it can be placed or seen - the doorway's own chunk, its
  // gems, the portal - which starts about viewAhead short of the doorway.
  // By then it always should be, a whole world after it was asked for; if
  // it isn't (a slow phone), it's given more of each frame as the doorway
  // nears, and finished there and then at the last (a hitch, never a blank
  // doorway).
  needWorld() {
    const b = this.course.boundaryAfter(this.dist);
    this.urgent = false;
    if (b && !this.worldReady(b.to.world)) {
      const w = b.to.world;
      const ahead = b.d - this.dist;
      const job = this.prepareWorld(w, ahead < NEED_SOON ? 3 : 2);
      this.urgent = ahead < NEED_SOON;
      if (job && ahead < NEED_BY && !this.idle()) {
        const t0 = performance.now();
        if (this.prep.finish(job.key)) {
          this.late++;
          console.warn(`[world] ${w.id} wasn't ready ${ahead.toFixed(0)} m before its doorway: finished at once (${(performance.now() - t0).toFixed(0)} ms)`);
        }
      }
    }
    if (this.idle()) this.idleAhead();
  }

  // While nobody's running: every world whose module is here prepared, in
  // the order they'll come after this one.
  idleAhead() {
    const n = this.worlds.length;
    const at = this.worlds.indexOf(this.current);
    for (let k = 1; k < n; k++) {
      const w = this.worlds[(at + k) % n];
      if (!w.def || this.worldReady(w) || this.prep.pending(`world:${w.id}`)) continue;
      this.prepareWorld(w, 0, { idleOnly: true });
    }
  }

  // Before the title screen: the world the run starts in (main.js has built
  // it already), whoever runs and with them, the motes, sparkles, doorway,
  // the water round a runner under the sea - all compiled and drawn once out
  // of sight (see prep.js), so the first frames of the run compile and
  // upload nothing. The work is done in slices between frames so the loading
  // screen stays alive; progress(done, total) counts its steps.
  async prepareStart(progress = () => {}) {
    const self = this;
    const r = this.renderer;
    const cam = this.cam.camera;
    const fx = [this.particles.points, this.particles2.points, this.sparkles.points, this.portal.depthMesh, this.portal.stencilMesh, ...this.water.objects, ...this.powerFx.objects, this.splash.mesh];
    const cast = [];
    for (const x of Object.values(this.runners)) cast.push([x.objects, x.forCompile?.bind(x), () => x.renderShadow(r)]);
    for (const c of Object.values(this.companions)) cast.push([c.objects, c.forCompile.bind(c), () => c.body.renderShadow(r)]);
    // (each object is two steps: compiled, then drawn)
    let done = 0;
    const total = 2 * (this.startWorld.root.children.length + fx.length + cast.reduce((n, [o]) => n + o.length, 0));
    const tick = () => progress(Math.min(++done, total), total);
    const first = this.prepareWorld(this.startWorld, 5, { door: false });
    Object.assign(first.ctx, { burst: true, progress: (stage) => stage === 'gpu' && tick() });
    const jobs = [first];
    jobs.push(
      this.prep.add(
        'start:cast',
        function* (ctx) {
          const o = { get now() { return ctx.now; }, reveal: false, burst: true, progress: tick };
          for (const [objects, forCompile, shadow] of cast) {
            shadow();
            yield* warmObjects(r, cam, objects, { ...o, get now() { return ctx.now; }, forCompile });
          }
          self.water.forCompile(true);
          self.powerFx.forCompile(true);
          try {
            yield* warmObjects(r, cam, fx, o);
          } finally {
            self.water.forCompile(false);
            self.powerFx.forCompile(false);
          }
        },
        4
      )
    );
    // (?manual - the automated tests - has every world here up front, as the
    // game always used to, so a test can go anywhere at once)
    if (this.params.manual && !this.params.lazy) for (const w of this.worlds) if (w !== this.startWorld) jobs.push(this.prepareWorld(w, 1));
    if (this.params.manual && !this.params.lazy) jobs.push(this.prepareWorld(this.startWorld, 1));
    let finished = false;
    let failed = null;
    Promise.all(jobs.filter(Boolean).map((j) => j.done)).then(
      () => (finished = true),
      (e) => (failed = e)
    );
    // (nothing's drawn yet: slices of work with the page given back between
    // them, not a frame apiece)
    while (!finished && !failed) {
      this.prep.run(30);
      await new Promise((res) => setTimeout(res, 0));
    }
    if (failed) throw failed;
    // (put back where they're drawn: warmObjects moved each out and back)
    this.sceneMain.add(...this.player.objects, this.portal.depthMesh, this.particles.points, this.particles2.points, this.sparkles.points, ...this.water.objects, ...this.powerFx.objects);
    for (const c of Object.values(this.companions)) for (const o of c.objects) if (c !== this.companion) o.removeFromParent();
    for (const r of Object.values(this.runners)) if (r !== this.player) for (const o of r.objects) o.removeFromParent();
    if (this.companion) this.sceneMain.add(...this.companion.objects);
    this.scenePortal.add(this.portal.stencilMesh);
    this.splash.scene.add(this.splash.mesh);
    this.renderer.clear(true, true, true);
    // (and the splash's copy of the frame allocated now, not the instant the
    // first one hits)
    this.splash.warm(this.renderer);
    this.warp.warm(this.renderer);
  }

  speedAt(t) {
    const s = CONFIG.speed;
    return s.max - (s.max - s.start) * Math.exp(-t / s.ramp);
  }

  worldVisible(world) {
    return world === this.current;
  }

  // --- run lifecycle ----------------------------------------------------------
  newRun(title) {
    const seed = this.params.seed ?? (Math.random() * 1e9) | 0;
    this.seed = seed;
    this.rng = new RNG(seed);
    for (const w of this.worlds) {
      w.clearAll();
      w.setStencil(false);
      w.root.removeFromParent();
    }
    this.doors.clearAll();
    this.portal.active = false;
    this.next = null;
    this.door = null;

    this.course.reset(new RNG(seed ^ 0x5bd1e995), this.params.world, this.params.visit || 0, this.params.dream);
    this.dist = 0;
    this.prevDist = 0;
    this.origin = 0;
    this.runTime = 0;
    this.speed = 0;
    this.speedMul = 1;
    this.stumbleWindow = 0;
    this.continuesLeft = CONFIG.continuesPerRun;
    this.crashTimer = 0;
    this.crashShown = false;
    this.score = 0;
    this.gemCount = 0; // gems in hand (not yet exchanged)
    this.gemWorth = 0; // what they're worth at the exchange, before the haul bonus
    this.bestBefore = this.best;
    this.passedBest = false;
    this.ui.setGems(0);
    this.sparkles.reset();
    this.water.reset();
    this.splash.stop();
    this.warp.stop();
    this.sands.reset(seed);

    this.course.ensure(0, CONFIG.speed.start);
    this.depth = this.course.segAt(0).ordinal;
    this.ui.setScore(0, this.depth - 1);
    this.dream.reset(this.course.segAt(0).dream);
    this.current = this.course.segAt(0).world;
    this.current.applyVisit(this.course.segAt(0).visit);
    this.sceneMain.add(this.current.root);
    this.chunks.reset(seed, 0);
    this.obstacles.reset(this.rng, 0, !this.tutorialDone && !this.params.world);
    this.gems.reset(new RNG(seed ^ 0x2c1b3c6d), 0);
    this.ui.setGemColor(this.current.def.gem?.color, this.current.def.gem?.icon);

    this.player.reset();
    this.heardMoves();
    this.audio.silenceMoves();
    this.companion?.reset(title);
    this.powers.reset();
    this.powerFx.reset();
    this.shieldT = 0;
    this.folding = false;
    this.ui.fold('off');
    this.ui.setDouble(false);
    this.showPowers();
    this.startDrain(this.current, 'settle');
    copyEnvUniforms(this.player.u, this.current.u);
    this.setParticles(this.current.env, this.current.env, 0);

    this.chunks.update(0);
    this.obstacles.update(0, 0);
    this.gems.update(0, 0);
    for (const w of this.worlds) w.flush(this.origin);
    this.doors.flush(this.origin);

    this.state = title ? 'title' : 'running';
    this.player.mode = title ? 'idle' : 'run';
    this.cam.introTarget = title ? 1 : 0;
    if (!title) {
      this.prepRest = this.time + PREP_REST;
      this.cam.intro = 0.35;
      this.speed = CONFIG.speed.start * 0.5;
      this.announceWorld(this.course.segAt(0));
    }
    this.ui.setInk(0);
    this.lesson = null;
    this.lessonsMissed = 0;
    this.ui.hideHint();
    this.ui.resetPowerTips();
  }

  start() {
    if (this.state !== 'title') return;
    this.state = 'running';
    this.player.mode = 'run';
    this.cam.introTarget = 0;
    this.speed = 2;
    this.prepRest = this.time + PREP_REST;
    this.announceWorld(this.course.segAt(0));
    this.companion?.start();
  }

  restart() {
    this.finishRun();
    this.ui.hideCrash();
    this.newRun(false);
  }

  // Back to the title screen (from the pause or crash card), to pick again.
  toTitle() {
    this.finishRun();
    this.ui.hideCrash();
    this.ui.showPause(false);
    this.saveBest();
    this.newRun(true);
  }

  // Leaving a run for good (the crash card, or the pause card's Start over
  // and Choose runner): any gems still in hand - neither exchanged nor
  // banked yet - go into the bank (nobody loses a haul by not pressing a
  // button), and the score's saved.
  finishRun() {
    if (this.state !== 'crashed' && this.state !== 'paused') return;
    this.powers.stop(true);
    if (this.gemCount > 0) this.progress.deposit(this.gemCount);
    this.gemCount = 0;
    this.gemWorth = 0;
    this.saveBest();
  }

  // Pick who runs (title screen only): the new runner steps in where the old
  // one stood, lit by the same world, and says hello.
  selectRunner(id) {
    const def = characterById(id);
    const next = def.id === id && !def.locked ? this.runners[def.id] : null;
    if (this.state !== 'title' || !next) return false;
    if (next !== this.player) {
      this.sceneMain.remove(...this.player.objects);
      this.player = next;
      this.runnerId = characterById(id).id;
      this.player.reset();
      this.player.mode = 'idle';
      copyEnvUniforms(this.player.u, this.current.u);
      this.player.u.uDrain.value.copy(this.current.u.uDrain.value);
      this.sceneMain.add(...this.player.objects);
      writeString('er.runner', this.runnerId);
    }
    this.player.greet();
    this.companion?.greet();
    return true;
  }

  // Pick who runs with you (title screen only): they appear beside the
  // runner, lit by the same world, and say hello.
  selectCompanion(id) {
    const def = companionById(id);
    const next = def && this.companions[def.id];
    if (this.state !== 'title' || !next) return false;
    if (next !== this.companion) {
      if (this.companion) this.sceneMain.remove(...this.companion.objects);
      this.companion = next;
      this.companionId = def.id;
      next.reset(true);
      copyEnvUniforms(next.body.u, this.player.u);
      next.body.u.uDrain.value.copy(this.current.u.uDrain.value);
      this.sceneMain.add(...next.objects);
      writeString('er.companion', def.id);
    }
    this.companion.greet();
    this.showPowers();
    return true;
  }

  pause() {
    if (this.state !== 'running' && this.state !== 'reviving') return;
    this.pausedFrom = this.state;
    this.state = 'paused';
    this.saveBest();
    this.ui.showPause(true, this.score, this.exchangeOffer());
    this.audio.suspend();
  }

  resume() {
    if (this.state !== 'paused') return;
    this.state = this.pausedFrom;
    this.ui.showPause(false);
    this.audio.resume();
  }

  continueRun() {
    if (this.state !== 'crashed' || this.continuesLeft <= 0) return;
    this.continuesLeft--;
    this.ui.hideCrash();
    this.obstacles.clearRange(this.dist - 6, this.dist + 80);
    this.player.revive();
    this.state = 'reviving';
    this.reviveTimer = 0.9;
    this.stumbleWindow = 0;
    this.speedMul = 0.85;
    this.speed = 0;
    this.companion?.revived();
    // (anything bought on the crash card is there to use)
    this.showPowers();
  }

  action(a) {
    if (this.state === 'title') {
      this.start();
      return;
    }
    if (this.state === 'running') {
      if (a.startsWith('power')) this.powers.use(Number(a.slice(5)));
      else this.player.action(a);
    }
  }

  // --- the companions' abilities (powers.js) -------------------------------------
  // The ability buttons for whoever runs with you, as far as they've been
  // brought on.
  showPowers() {
    const def = this.companion ? companionById(this.companionId) : null;
    this.ui.setPowers(def ? this.powers.list() : [], def);
  }

  // Freshen Up: the stumble washed away - its window closed (a hit now is a
  // stumble, not a crash), the runner back on their feet and up to pace.
  freshen() {
    this.stumbleWindow = 0;
    this.speedMul = 1;
    this.player.stumbleT = 0;
    this.speed = Math.max(this.speed, this.speedAt(this.runTime) * 0.88);
  }

  // How long until the runner's body is clear of an obstacle, running on.
  passTime(o) {
    return Math.max(0, o.d + o.len + CONFIG.player.halfDepth - this.dist) / Math.max(this.speed, 4);
  }

  // Pitcher Protection's over: anything the runner is in the middle of
  // running through - or will be in the next moment, too late to do
  // anything about it - lets them through, as it did while the water held.
  endShield() {
    this.shieldT = 0;
    const p = this.player;
    const pw = CONFIG.player.halfWidth + 0.15;
    const pd = CONFIG.player.halfDepth;
    const soon = this.dist + pd + Math.max(this.speed, 4) * 0.22;
    for (const o of this.obstacles.records) {
      if (o.d > soon || o.d + o.len < this.dist - pd) continue;
      if (Math.abs(p.x - o.x) >= o.hw + pw) continue;
      o.grace = Math.max(o.grace || 0, this.time + this.passTime(o) + 0.12);
      o.group.hit = true;
    }
  }

  // Bank the gems in hand (the crash card): into the bank for good, out of
  // hand - so they can't be exchanged as well, or banked again.
  bankGems() {
    if (this.state !== 'crashed' || this.gemCount === 0) return;
    const n = this.gemCount;
    this.progress.deposit(n);
    this.gemCount = 0;
    this.gemWorth = 0;
    this.ui.setGems(0);
    this.ui.banked(n, this.progress.bank);
    this.audio.exchange(n);
  }

  // Everything the UI shows of the companions' progress: the bank, and for
  // each companion their level, what the next costs and every ability.
  progressView() {
    return {
      bank: this.progress.bank,
      current: this.companion ? this.companionId : null,
      pals: COMPANIONS.map((c) => ({
        id: c.id,
        name: c.name,
        title: c.title,
        face: c.face,
        tint: c.tint,
        level: this.progress.level(c.id),
        price: this.progress.price(c.id),
        prices: CONFIG.powers.costs,
        powers: POWERS[c.id] || [],
      })),
    };
  }

  // A companion's next level, bought with banked gems (the crash card or the
  // companion menu).
  buyLevel(id) {
    // (nothing to buy past a companion's last ability: Shoal has two, for
    // now, and Teasel none)
    if (this.progress.level(id) >= (POWERS[id] || []).length) return false;
    if (!this.progress.buy(id)) return false;
    this.audio.fanfare();
    if (id === this.companionId) this.showPowers();
    return true;
  }

  // World Fold: through Iris's portal to just inside the next world (b: the
  // doorway into it), leaving the rest of this one unrun. Everything the
  // doorway would have done is done - the world behind let go, the new one's
  // light, motes, colour, dream and its own way in (the splash, the jump to
  // light speed) - and the runner arrives just as they were, same lane, same
  // stride, mid-jump if they were. The distance skipped scores nothing (the
  // score counts metres as they're run), and its obstacles and gems are gone
  // unrun; the run's clock, which the speed and the difficulty go by, never
  // jumps, and the worlds' depth and laps count on exactly as through a
  // doorway (it's the very next world, its own lap and dream). And for the
  // first few seconds there, the road is clear - nothing laid, nor reaching
  // into it.
  foldTo(b) {
    const seg = b.to;
    this.prepRest = this.time + PREP_REST;
    const C = CONFIG.powers.dragon.fold;
    const d = b.d + seg.world.def.gate.depth + 9;
    for (const w of this.worlds) {
      w.clearAll();
      w.setStencil(false);
      w.root.removeFromParent();
      w.flush(0);
    }
    this.doors.clearAll();
    this.doors.flush(0);
    this.portal.active = false;
    this.next = null;
    this.door = null;
    this.drainWorld = null;
    this.dist = d;
    this.prevDist = d;
    this.origin = Math.floor(d / CONFIG.rebaseStep) * CONFIG.rebaseStep;
    for (const w of this.worlds) w.markAllDirty();
    this.course.ensure(d, Math.max(this.speed, CONFIG.speed.start));
    this.current = seg.world;
    this.current.applyVisit(seg.visit);
    this.sceneMain.add(this.current.root);
    this.depth = seg.ordinal;
    const v = Math.max(this.speed, CONFIG.speed.start);
    this.chunks.reset(this.seed, d);
    this.obstacles.reset(this.rng, d, false);
    this.obstacles.nextD = d + v * C.clear + 6;
    this.gems.reset(new RNG(this.seed ^ 0x2c1b3c6d ^ Math.floor(d)), d);
    this.chunks.update(d);
    this.obstacles.update(d, this.runTime);
    // (and checked: nothing at all on the first stretch - a swinging wall's
    // reach, say)
    this.obstacles.removeWhere((g) => g.d < d + v * C.clear);
    this.gems.update(d, this.runTime);
    this.ui.setGemColor(this.current.def.gem?.color, this.current.def.gem?.icon);
    this.startDrain(this.current, 'in');
    copyEnvUniforms(this.player.u, this.current.u);
    this.setParticles(this.current.env, this.current.env, 0);
    this.water.reset();
    this.sands.reset(this.seed ^ Math.floor(d));
    this.powerFx.reset();
    this.dream.set(seg.dream, seg.dream, 0);
    this.dream.doorway(this.current.def, this.current.env, false);
    this.announceWorld(seg);
    this.audio.door();
    this.splash.stop();
    this.warp.stop();
    if (this.current.def.env.splash) {
      this.splash.start();
      this.audio.splash();
    }
    if (this.current.def.env.warp) this.startWarp();
    this.companion?.folded?.();
    for (const w of this.worlds) w.flush(this.origin);
    this.doors.flush(this.origin);
  }

  announceWorld(seg) {
    this.ui.toast(numeral(seg.ordinal), seg.world.name);
  }

  // --- gems -----------------------------------------------------------------
  // Each gem pays its points × depth with a chime that climbs the scale along
  // its run, and is sucked into the runner with a few motes of its colour;
  // taking a whole run pays a bonus on top. A gem missed costs nothing. And
  // every gem banks a worth toward the exchange at the end of the run: more
  // the more worlds you've come through, and the further into its world it
  // was found.
  collectGems() {
    const got = this.gems.collect(this.player, this.prevDist, this.dist, this.time);
    for (const g of got) this.creditGem(g);
  }

  // A gem is yours: taken by you, or caught by your companion (tossed: she
  // throws it back to you, its motes bursting as it arrives - see
  // companion.js).
  // how: false the runner ran through it; true a companion caught it and
  // tossed it back; 'carried' Sorrel brought it back in her haul (already
  // taken: see GemField.stash); 'pulled' Iris's wind drew it in (Dragon's
  // Gift). Only the gems the runner takes themselves count double under
  // Lucky Find (and never more than double); under Crystal Resonance every
  // gem does, however it comes. quiet: no ting of its own (a
  // haul's handed over all at once). Returns the points it paid.
  creditGem(g, how = false, quiet = false) {
    const p = this.player;
    const S = CONFIG.gems.score;
    if (how === true) this.gems.take(g, this.time, this.dist, true);
    else if (how === 'pulled') this.gems.take(g, this.time, this.dist);
    const mine = how === false;
    const mul = Math.max(mine ? this.powers.gemMul : 1, this.powers.resMul);
    let pts = (g.crown ? S.crown : S.gem) * this.depth * mul;
    this.score += pts;
    this.gemCount += mul;
    this.gemWorth += this.gemWorthAt(g.d, g.crown) * mul;
    if (mine || how === 'pulled' || mul > 1) this.sparkles.emit(g.x - p.x, g.y - (p.y + CHEST), g.light, this.time, (g.crown ? 1.25 : 1) * (mul > 1 || g.lucky ? 1.4 : 1));
    p.onGem?.(g);
    if (!quiet) this.audio.gem(g.index, g.crown);
    if (g.whole) {
      const bonus = S.perfect * g.run.size * this.depth;
      this.score += bonus;
      pts += bonus;
      this.ui.scorePop(bonus);
      this.audio.gemRun();
      this.companion?.wholeRun();
    }
    this.ui.gem(this.gemCount);
    if (g.lucky && mine) this.powers.luckyTaken(g);
    return pts;
  }

  // What a gem found at d is worth at the exchange (see CONFIG.gems.exchange).
  gemWorthAt(d, crown) {
    const X = CONFIG.gems.exchange;
    const seg = this.course.segAt(d);
    const into = Math.min(1, Math.max(0, (d - seg.start) / Math.max(1, seg.end - seg.start)));
    return X.base * (1 + X.perWorld * (seg.ordinal - 1)) * (1 + X.into * into) * (crown ? X.crown : 1);
  }

  // The gems in hand, cashed in: their worth times the haul bonus.
  exchangeOffer() {
    const X = CONFIG.gems.exchange;
    const haul = 1 + X.haul * Math.min(1, this.gemCount / X.big);
    return { gems: this.gemCount, haul, bonus: Math.round((this.gemWorth * haul) / 5) * 5 };
  }

  // Exchange the gems in hand for points (the crash card's button): they're
  // spent, so a Continue picks up with none, and the next crash offers
  // whatever's been found since.
  exchangeGems() {
    if (this.state !== 'crashed' || this.gemCount === 0) return;
    const offer = this.exchangeOffer();
    const from = this.score;
    this.score += offer.bonus;
    this.gemCount = 0;
    this.gemWorth = 0;
    this.saveBest();
    this.ui.setGems(0);
    this.ui.setScore(this.score, this.depth - 1, true);
    this.ui.exchanged(offer, from, this.score, this.best, this.score > this.bestBefore);
    this.audio.exchange(offer.gems);
  }

  // --- score ----------------------------------------------------------------
  // The clear bonus for one obstacle at the current depth: it climbs with
  // every world you've come through (see CONFIG.score).
  clearBonus() {
    const S = CONFIG.score;
    return Math.round((S.clear * this.depth * (1 + S.grow * (this.depth - 1))) / 5) * 5;
  }

  updateScore(dt) {
    const S = CONFIG.score;
    this.score += this.speed * dt * S.perMeter * this.depth;
    const cleared = this.obstacles.collectCleared(this.dist - CONFIG.player.halfDepth);
    if (cleared > 0) {
      const bonus = cleared * this.clearBonus();
      this.score += bonus;
      this.ui.scorePop(bonus);
    }
    if (!this.passedBest && this.bestBefore > 0 && this.score > this.bestBefore) {
      this.passedBest = true;
      this.ui.newBest();
      this.audio.fanfare();
    }
    this.ui.setScore(this.score, this.depth - 1);
  }

  saveBest() {
    if (this.score <= this.best) return;
    this.best = Math.floor(this.score);
    writeNumber('er.best', this.best);
    this.ui.setBest(this.best);
  }

  // Whether the road's clear from just past whatever's being jumped now to
  // sec seconds ahead, in every lane (the bunny only floats - longer in the
  // air than any jump - when it is: so a float never comes down onto a bar
  // or a wall nobody could have seen it was going to).
  roadClear(sec) {
    const v = Math.max(this.speed, CONFIG.speed.start);
    const from = this.dist + v * 0.42;
    const to = this.dist + v * (sec + 0.3);
    for (const o of this.obstacles.records) if (o.d > from && o.d < to) return false;
    return true;
  }

  // Whether there's nothing on the road at all - in any lane, alongside or
  // ahead - from just behind the runner to sec seconds ahead: the skater
  // only plays about on her board (a manual, a shove-it: for show, and none
  // of it moves her) with open road in front of her.
  roadOpen(sec) {
    const v = Math.max(this.speed, CONFIG.speed.start);
    const from = this.dist - 1;
    const to = this.dist + v * sec;
    for (const o of this.obstacles.records) if (o.d + o.len > from && o.d < to) return false;
    return true;
  }

  // --- hits -----------------------------------------------------------------
  // The body is swept along the whole step, not just tested where it ends up:
  // through the part of the step it overlaps an obstacle along the road, at
  // where it really was across the lanes and how high it was then (see
  // Player.sweptAt). So a dodge just past a wall, a jump taken a hair late or
  // a slide that ends just as you come out from under a bar go the same way
  // at 30 fps, at 60 or through a hitch - and a hit is told apart (head-on, or
  // clipped from the side) by how it happened, not by where the frame ended.
  collide() {
    const p = this.player;
    if (p.invulnT > 0 || p.crashed || this.god) return;
    // (Pitcher Protection, or Iris's portal closing over you: nothing hurts -
    // whatever they run through lets them by, and pays no clear bonus)
    // (and riding Teasel's spark: you pass straight through it all)
    const shielded = this.shieldT > 0 || this.folding || this.powers.riding;
    const pw = CONFIG.player.halfWidth;
    const pd = CONFIG.player.halfDepth;
    const a = this.prevDist;
    const span = Math.max(0, this.dist - a);
    const z0 = Math.min(a, this.dist) - pd;
    const z1 = this.dist + pd;
    const prevFront = a + pd;
    const at = _at;
    for (const o of this.obstacles.records) {
      if (o.hit || o.ramp || (o.grace && o.grace > this.time)) continue;
      if (z1 < o.d || z0 > o.d + o.len) continue;
      // (a span overhead - a high route's bridge - is never a hit from
      // below: the road under it is open, even to the highest jump)
      if (o.over && p.y < o.y0) continue;
      // the stretch of the step the body overlaps it along the road, looked at
      // every 5 cm or so of it
      let sa = 1, sb = 1;
      if (span > 1e-6) {
        sa = Math.max(0, Math.min(1, (o.d - pd - a) / span));
        sb = Math.max(0, Math.min(1, (o.d + o.len + pd - a) / span));
      }
      const n = Math.min(48, Math.ceil(((sb - sa) * span) / 0.05));
      let dx = 0, first = false, touched = false, over = false;
      for (let i = 0; i <= n; i++) {
        p.sweptAt(n ? sa + ((sb - sa) * i) / n : sb, at);
        dx = Math.abs(at.x - o.x);
        if (dx >= o.hw + pw) continue;
        // a hurdle they were coming down onto (or were already up on, or
        // stepped onto) when they got over it: they land on it, never in it -
        // just as Player.update lands them, by where they were when they got
        // there rather than wherever a long frame happened to end
        if (!over) {
          over = true;
          if (o.kind === 'L' && !o.wade && at.y >= o.y1 - CONFIG.player.stepUp && (p.grounded || p.vy <= 0)) break;
        }
        if (at.y + at.h <= o.y0 || at.y >= o.y1) continue;
        touched = true;
        first = i === 0;
        break;
      }
      if (!touched) continue;
      // a deck's face, or the drop between two (see placeClimb)
      if (o.climb) {
        this.scramble(o, shielded);
        return;
      }
      // something bouncy caught in the air (a jump taken a hair early or
      // late, coming down on its shoulder or clipping it on the way up):
      // bounced, not tripped
      if (o.bounce && !p.grounded) {
        p.boing(false);
        this.boinged(o);
        continue;
      }
      if (shielded) {
        o.group.hit = true;
        o.grace = this.time + this.passTime(o) + 0.12;
        continue;
      }

      // head-on: the body ran into its front this step (rather than coming
      // at it from the side, or from above or below)
      const frontal = first && prevFront <= o.d + 0.05;
      const glancing = dx > 0.62;
      o.group.hit = true;
      // a tutorial lesson missed: a stumble to feel, never one toward a crash,
      // and the runner let through the rest of it
      if (o.group.hint && !this.tutorialDone) {
        o.grace = this.time + this.passTime(o) + 0.12;
        if (frontal && o.kind === 'L') {
          p.vy = 5.2;
          p.grounded = false;
        } else if (o.kind === 'H') p.slideT = Math.max(p.slideT, 0.35);
        else p.nudgeAwayFrom(o.x);
        this.stumble(true);
        return;
      }
      // dropping into water from a mistimed jump trips you just like running in
      if ((frontal || o.wade) && !glancing) {
        if (o.kind === 'W' && !o.soft) {
          this.crash();
          return;
        }
        if (o.soft) {
          // (a curtain of sand pouring down: it knocks you stumbling
          // through it, never down)
          o.hit = true;
          this.stumble();
          return;
        }
        o.hit = true;
        if (o.kind === 'L') {
          // trip over it with a stumbling hop
          p.vy = 5.2;
          p.grounded = false;
        } else {
          p.slideT = Math.max(p.slideT, 0.35);
        }
        this.stumble();
      } else {
        // clipped it from the side while changing lanes
        o.grace = this.time + 0.6;
        if (o.kind !== 'W') o.hit = true;
        p.nudgeAwayFrom(o.x);
        this.stumble();
      }
      return;
    }
  }

  // Run into the face of a deck, or come down into a gap: a stumble (unless
  // something's keeping you from harm), and you scramble up onto the deck -
  // the one in front of you, or the one across the gap - passing through
  // nothing of the climb while you do (so it's only ever the one hit).
  scramble(o, free) {
    o.group.hit = true;
    if (!free) {
      this.stumble();
      if (this.state !== 'running') return;
    }
    const until = this.time + 0.6;
    for (const r of this.obstacles.records) if (r.group === o.group && r.d + r.len > o.d - 14 && r.d < o.d + o.len + 14) r.grace = until;
    this.player.scramble(o.pit ? o.next : o.y1);
  }

  // soft: a tutorial lesson missed - felt, but it neither ends the run nor
  // leaves the next hit to end it
  stumble(soft = false) {
    if (this.stumbleWindow > 0 && !soft) {
      this.crash();
      return;
    }
    if (!soft) this.stumbleWindow = CONFIG.stumbleWindow;
    this.audio.bump();
    this.speedMul = CONFIG.stumbleSpeedMul;
    this.player.stumble();
    this.cam.kick(0.75);
    this.companion?.stumbled();
  }

  crash() {
    // (whatever a companion was up to ends - and anything owed, Sorrel's
    // haul, is handed over before the card comes up)
    this.powers.crashed();
    this.state = 'crashed';
    this.saveBest();
    // (the score behind the card says what the card does)
    this.ui.setScore(this.score, this.depth - 1, true);
    this.player.crash();
    this.companion?.crashed();
    this.audio.crash();
    this.cam.kick(1.25);
    this.crashTimer = 1.0;
    this.crashShown = false;
  }

  // Ambient motes, blended between two worlds' settings (t = 0..1).
  setParticles(a, b, t) {
    this.particles.set(a.particles, b.particles, t);
    this.particles2.set(a.particles2 || NO_MOTES, b.particles2 || NO_MOTES, t);
  }

  // --- the colour drain ---------------------------------------------------------
  // A world whose env asks for it (Hell) is seen through its doorway in full
  // colour; come through and its colour is sapped away down a plughole in the
  // middle of the screen, the front closing in on it in spiral arms, leaving
  // black, grey and white — only what burns (and the runner's cape) keeps its
  // colour. Leaving, it runs backwards: the world beyond the doorway out is
  // grey too, until, on the last stretch of the run-up, its colour wells up
  // out of the middle of the doorway and spirals out to fill it, sweeping
  // over the runner (see updateDoor).
  // mode: 'in' sap it away, 'settle' just set where it ends up.
  startDrain(world, mode) {
    const u = world.u.uDrain.value;
    const drains = !!world.def.env.drain;
    this.drainWorld = null;
    if (mode !== 'in' || !drains) {
      u.set(drains ? 1 : 0, drains ? DRAIN_ALL : DRAIN_NONE, 0, 0);
      return;
    }
    this.drainWorld = world;
    this.drainT = 0;
    u.set(1, CONFIG.drain.inFrom, 1, 1);
  }

  updateDrain(dt) {
    const w = this.drainWorld;
    if (!w) return;
    const D = CONFIG.drain;
    const u = w.u.uDrain.value;
    this.drainT = Math.min(1, this.drainT + dt / D.inTime);
    // lingering round the edges at first, then sucked away faster and faster
    // down the hole
    u.y = D.inFrom + (DRAIN_ALL - D.inFrom) * Math.pow(this.drainT, D.inEase);
    if (this.drainT >= 1) this.startDrain(w, 'settle');
    // the runner drains with it (while the doorway's still on screen, the
    // runner, already through it, takes the world beyond's uniforms anyway)
    if (w === this.current && !this.portal.active) this.player.u.uDrain.value.copy(u);
  }

  // Out of a drained world (t: 0..1 over the run-up to the doorway): the world
  // beyond stays grey (but for a hint of its colour) until the last stretch,
  // then its colour wells up out of the middle of the doorway — by then
  // filling the screen — and spirals out to the edges, the runner's with it.
  wellUp(t) {
    const D = CONFIG.drain;
    const w = smooth01(D.wellFrom, 1, t);
    const live = w > 0 && w < 1 ? 1 : 0;
    const y = w > 0 ? D.outFrom + (D.outTo - D.outFrom) * Math.pow(w, 1.25) : DRAIN_ALL;
    this.next.u.uDrain.value.set(w > 0 ? 1 : D.hint, y, -1, live);
    this.player.u.uDrain.value.set(1, y, -1, live);
  }

  // --- under the sea -------------------------------------------------------------
  // In a world with env.bubbles the water shows on the runner: from the
  // moment they pass through its doorway until they pass out of it.
  updateWater(dt) {
    const wet = this.course.segAt(this.dist).world.def.env.bubbles || 0;
    if (wet === 0 && this.water.amount === 0) return;
    copyEnvUniforms(this.waterU, this.player.u);
    this.water.update(dt, this, wet);
  }

  // Obstacles that announce themselves (spec.call: the whale's song, a few
  // seconds before it crosses the road).
  callAhead() {
    if (this.state !== 'running') return;
    const ahead = Math.max(this.speed, CONFIG.speed.start) * 3.2;
    for (const g of this.obstacles.groups) {
      if (g.called || !g.spec?.call || g.d < this.dist || g.d - this.dist > ahead) continue;
      g.called = true;
      this.audio.call(g.spec.call);
    }
  }

  // --- the runner heard --------------------------------------------------------------
  // What the runner did this step (their record of it, Player.sfx - so it's
  // what really happened, not what was pressed: a lane change into the
  // side of the road, or a jump in mid-air, isn't heard), passed on to the
  // audio (see Ambient's movement section). A bounce off something springy
  // is heard as its boing, a thruster's boost as its burst, and a crash as
  // the crash, not as a landing or a jump as well; and only while the run's
  // going. The slide's scrape and Hazel's wheels follow along every frame.
  moveSounds() {
    const p = this.player, S = p.sfx, H = this.heard;
    const live = this.state === 'running' && p.mode === 'run' && !p.crashed;
    const board = !!p.onBoard;
    if (live) {
      if (S.lands !== H.lands) this.audio.land(S.landK, board, !!p.wet);
      if (S.jumps !== H.jumps && !S.boost) this.audio.leap(board);
      if (S.dodges !== H.dodges) this.audio.swish(S.dodgeDir, board);
    }
    this.heardMoves();
    const ground = live && p.grounded && !p.bounding;
    const slide = ground && p.sliding ? 1 : 0;
    const sp = Math.min(1, Math.max(0, (this.speed - CONFIG.speed.start) / (CONFIG.speed.max - CONFIG.speed.start)));
    // (her wheels, on the road at least: not on water, and not under the sea)
    const roll = board && ground && !p.wet && !p.submerged ? Math.min(1, this.speed / 8) * (0.55 + 0.45 * sp) : 0;
    this.audio.moving(slide, roll, sp, board);
  }

  // (all that's happened so far, taken as heard)
  heardMoves() {
    const S = this.player.sfx;
    const H = (this.heard ||= {});
    H.lands = S.lands;
    H.jumps = S.jumps;
    H.dodges = S.dodges;
  }

  // --- bouncy things ------------------------------------------------------------
  // The runner's been thrown up off something bouncy (CONFIG.bounce; o its
  // record, if known): it's let by for the rest of the way over it, heard -
  // boing - and squashes flat under them and wobbles back up (see squash).
  boinged(o) {
    const p = this.player;
    p.boingNew = false;
    this.audio.boing(p.boingBig);
    if (!o) return;
    o.grace = this.time + this.passTime(o) + 0.2;
    const g = o.group;
    if (!g.spec) return;
    // (its own prop only, not its shadow; a whole row of them, together)
    const items = [];
    for (const b of g.world.batches.values()) {
      if (b.name !== g.spec.name) continue;
      for (const it of b.items) if (it.owner === g) items.push({ it, b, sx: it.sx, sy: it.sy, sz: it.sz });
    }
    if (!items.length) return;
    (this.squashing ||= []).push({ g, items, t0: this.time, k: p.boingBig ? 1.25 : 1 });
  }

  // Squashed flat and springing back: a damped wobble about its own shape.
  squash() {
    const S = this.squashing;
    if (!S?.length) return;
    let w = 0;
    for (const Q of S) {
      const t = this.time - Q.t0;
      const done = t > 0.9 || Q.g.dead;
      const e = done ? 0 : Q.k * 0.42 * Math.exp(-t * 5.5) * Math.cos(t * 26);
      for (const I of Q.items) {
        if (I.it.owner !== Q.g) continue;
        I.it.sy = I.sy * (1 - e);
        I.it.sx = I.sx * (1 + e * 0.55);
        I.it.sz = I.sz * (1 + e * 0.55);
        I.b.dirty = true;
      }
      if (!done) S[w++] = Q;
    }
    S.length = w;
  }

  // A chest's lid popping open is heard (a muffled clunk and a glug of
  // bubbles, quieter further off) while it's far enough ahead to open.
  lidPops(dt) {
    if (this.state !== 'running' || dt <= 0) return;
    for (const g of this.obstacles.groups) {
      const lid = g.spec?.lid;
      if (!lid || g.world !== this.current) continue;
      const ahead = g.d - this.dist;
      if (ahead < 12 || ahead > 70) continue;
      const now = lidPop(this.time, g.p0, lid[0]);
      if (now.pop > 0 && now.c >= POP_AT && now.c - dt < POP_AT) this.audio.chest(now.pop, ahead);
    }
  }

  // --- time coming unstuck ------------------------------------------------------
  // A world whose env asks for it (env.wonk: [at the start, by the end, the
  // laps it keeps true time], the Gallery of Hours) has clocks that keep the
  // true time - the player's own - the first times it comes round. Then it
  // comes unstuck: over the first stretch of the next visit every hand eases
  // off onto a pace of its own, either way round, and from there they spin
  // wonkier and wonkier the further you run through it — and a little
  // wonkier each time it comes round. Seen through a doorway, it's as calm
  // as it starts.
  // Returns [how far unstuck (0 true time .. 1), how wonky].
  wonkOf(world, seg, t) {
    const w = world.def.env.wonk;
    if (!w) return NO_WONK;
    const v = (seg?.visit || 0) - (w[2] ?? 0);
    if (v < 0) return NO_WONK;
    const k = v > 0 ? 1 : smooth01(0.04, 0.3, t);
    _wonk[0] = k;
    _wonk[1] = k * Math.min(2.2, w[0] + (w[1] - w[0]) * t + 0.3 * v);
    return _wonk;
  }

  // (dt: how long the hands have been unstuck is counted up as they go)
  updateWonk(dt) {
    // the true time, for every clock that keeps it (the local time: the
    // clock's offset from UTC looked up once a minute, so a frame makes no
    // garbage)
    const ms = Date.now();
    if (!(ms < this.tzAt)) {
      this.tzAt = ms + 60000;
      this.tzOff = new Date(ms).getTimezoneOffset() * 60000;
    }
    const day = (((ms - this.tzOff) % 86400000) + 86400000) % 86400000;
    const sec = (day % 60000) / 1000;
    const min = (day % 3600000) / 60000;
    shared.uHours.value.set(sec, min, (day % 43200000) / 3600000, 0);
    const set = (world, k, wonk) => {
      const u = world.u;
      u.uWonk.value = wonk;
      u.uUnstuck.value.x = k;
      u.uUnstuck.value.y += k * dt;
    };
    const seg = this.course.segAt(this.dist);
    if (seg.world === this.current) {
      const t = Math.min(1, Math.max(0, (this.dist - seg.start) / Math.max(1, seg.end - seg.start)));
      const [k, wonk] = this.wonkOf(this.current, seg, t);
      set(this.current, k, wonk);
    }
    if (this.next && this.door) {
      const [k, wonk] = this.wonkOf(this.next, this.door.seg, 0);
      set(this.next, k, wonk);
    }
  }

  // --- snow settling ------------------------------------------------------------
  // A world whose def says how (def.snowAt(visit, t): the Frostbound Pass) has
  // snow settling on it all run long: a little deeper by the end of each
  // visit than at its start, and a good deal deeper each time it comes round
  // again. The course counts the visits - afresh every run, and straight
  // through a Continue - so that is all the remembering it takes. How deep it
  // lies now (0 a dusting, 1 as deep as it gets) goes to the world's shaders
  // (uSnow.x: the snow on the route, its banks, every cap and drift) and
  // thickens its snowfall (env.snow.fall: the share of the motes in the air
  // under a dusting, and at the deepest). Seen through a doorway, it lies as
  // it will the moment you step through.
  snowOf(world, seg) {
    if (!seg || !world.def.snowAt) return 0;
    const t = Math.min(1, Math.max(0, (this.dist - seg.start) / Math.max(1, seg.end - seg.start)));
    return world.def.snowAt(seg.visit || 0, t);
  }

  // How heavy its flakes are (def.snowWeight(visit, t)): heavier every lap,
  // so the more times you've come round, the harder it's coming down. 1
  // anywhere else.
  snowWeightOf(world, seg) {
    if (!seg || !world.def.snowWeight) return 1;
    const t = Math.min(1, Math.max(0, (this.dist - seg.start) / Math.max(1, seg.end - seg.start)));
    return world.def.snowWeight(seg.visit || 0, t);
  }

  updateSnow() {
    const seg = this.course.segAt(this.dist);
    // (the runner through a doorway the camera hasn't followed them through
    // yet: the world still on screen is the stretch before)
    const here = seg.world === this.current ? seg : this.course.prevOf(seg);
    const a = this.snowOf(this.current, here && here.world === this.current ? here : null);
    this.current.u.uSnow.value.x = a;
    let b = a;
    if (this.next && this.door) {
      b = this.snowOf(this.next, this.door.seg);
      this.next.u.uSnow.value.x = b;
    }
    // (a world with no snow can still ask for fewer motes than the rule:
    // env.particles.density - the Deepwood's, so its fireflies aren't crowded)
    const fall = (world, lv) => {
      const f = world.env.snow?.fall;
      return f ? f[0] + (f[1] - f[0]) * lv : world.env.particles?.density ?? 1;
    };
    const wa = this.snowWeightOf(this.current, here && here.world === this.current ? here : null);
    const wb = this.next && this.door ? this.snowWeightOf(this.next, this.door.seg) : wa;
    // (heavier flakes come thicker too)
    const fa = fall(this.current, a) * (1 + 0.6 * (wa - 1));
    const fb = (this.next && this.door ? fall(this.next, b) : fall(this.current, a)) * (1 + 0.6 * (wb - 1));
    // (blended on the run up to a doorway, as the motes themselves are)
    const t = this.portal.active && this.door ? smooth01(55, 0, this.door.quadD - this.dist) : 0;
    this.particles.density = this.particles2.density = fa + (fb - fa) * t;
    const w = wa + (wb - wa) * t;
    if (w !== this.particles.weight) {
      this.particles.weigh(w);
      this.particles2.weigh(w);
    }
    // (the second layer, the Pass's finer, further flakes, thickens too,
    // but only to two and a half times its usual: see particles2's room)
  }

  // --- worlds that keep time with the runner ------------------------------------
  // A world with def.frame(world, game, seg, dt) is handed every frame what
  // it needs to move with the run (the Blue Hour: its lighthouse kept far
  // off on its headland, the beam that sweeps from it, the waves that break
  // over the causeway as the runner comes up to them). seg: its stretch of
  // the course - the one being run through, or, seen through a doorway, the
  // one beyond it (null if neither).
  worldFrames(dt) {
    const seg = this.course.segAt(this.dist);
    const here = seg.world === this.current ? seg : this.course.prevOf(seg);
    if (this.current.def.frame) this.current.def.frame(this.current, this, here && here.world === this.current ? here : null, dt);
    if (this.next && this.next !== this.current && this.next.def?.frame && this.door) this.next.def.frame(this.next, this, this.door.seg, dt);
  }

  // --- doorways ---------------------------------------------------------------
  camDist() {
    return this.origin - this.cam.camera.position.z;
  }

  updateDoor() {
    if (!this.portal.active) {
      const b = this.course.boundaryAfter(this.camDist());
      if (b && b.from.world === this.current && b.d - this.dist < CONFIG.viewAhead + 24) {
        this.next = b.to.world;
        this.next.applyVisit(b.to.visit);
        this.next.u.uDrain.value.set(this.next.def.env.drain ? 1 : 0, DRAIN_NONE, 0, 0);
        // (the doorway is the world it leads into's: its shape and depth)
        const gate = b.to.world.def.gate;
        this.door = { d: b.d, quadD: b.d + gate.depth / 2, seg: b.to };
        this.portal.setShape(gate);
        this.portal.setTrip(this.current.u.uTrip.value);
        this.portal.active = true;
        this.next.setStencil(true);
        this.scenePortal.add(this.next.root);
      }
    }
    if (this.portal.active) {
      const door = this.door;
      this.portal.place(-(door.quadD - this.origin));
      // Whether anything of the world beyond can be seen yet: not while the
      // door's leaves are still shut across the opening (they swing open as
      // the camera nears them, in the vertex shader: see placeGate and mode
      // 3 in VS_OBJECT), so until then it isn't drawn at all (see render).
      this.portal.open = this.leavesOpen(door);
      const t = smooth01(55, 0, door.quadD - this.dist);
      lerpEnvUniforms(this.player.u, this.current.u, this.next.u, t);
      if (this.current.def.env.drain && !this.next.def.env.drain) this.wellUp(t);
      this.setParticles(this.current.env, this.next.env, t);
      this.dream.set(this.course.prevOf(door.seg)?.dream ?? door.seg.dream, door.seg.dream, t);
      // into a world that drains, its colour starts going the moment the
      // runner reaches the doorway, not when the camera follows them through
      if (!door.drained && this.next.def.env.drain && this.dist >= door.d) {
        door.drained = true;
        this.startDrain(this.next, 'in');
      }
      // and into one with env.warp, the jump to light speed: the moment the
      // runner is through
      if (!door.warped && this.next.def.env.warp && this.dist >= door.d) {
        door.warped = true;
        this.startWarp();
      }
      if (this.camDist() >= door.quadD - 0.45) this.crossDoor();
    }
  }

  // Whether the leaves of the door into door.seg's world have begun to swing
  // open. They're shut for as long as the camera is at least uAnim.z from
  // them (their swing, t = 1 - smoothstep(uAnim.y, uAnim.z, aP), is 0 there;
  // aP is the camera's distance to their hinge along the run, exactly as
  // the shader has it), and with them shut the doorway shows nothing of the
  // world beyond: the leaves (which never breathe with the dream, so they
  // stay as the opening is) cover it, edge to edge. A door with no leaves,
  // or anything not as expected, is always open.
  leavesOpen(door) {
    const g = door.seg.world.def.gate;
    const leaf = this.doors.batches.get(`${door.seg.world.id}.gateLeaf`);
    const anim = leaf?.materials[0].uniforms.uAnim?.value;
    if (!anim || Math.round(anim.x) !== 3 || !g) return true;
    const hinge = door.quadD - LEAF_SET; // where placeGate hangs them
    // (a metre to spare: never a frame late)
    return hinge - this.camDist() < anim.z + 1;
  }

  crossDoor() {
    const old = this.current;
    this.prepRest = this.time + PREP_REST;
    this.chunks.dropWorld(old);
    this.obstacles.dropWorld(old);
    this.gems.dropWorld(old);
    old.clearAll();
    old.flush(this.origin);
    old.root.removeFromParent();

    this.current = this.next;
    this.next = null;
    this.current.setStencil(false);
    this.sceneMain.add(this.current.root);
    this.portal.active = false;
    if (!this.door.drained) this.startDrain(this.current, 'in');
    copyEnvUniforms(this.player.u, this.current.u);
    this.setParticles(this.current.env, this.current.env, 0);
    this.announceWorld(this.door.seg);
    this.ui.setGemColor(this.current.def.gem?.color, this.current.def.gem?.icon);
    this.depth = this.door.seg.ordinal;
    this.dream.set(this.door.seg.dream, this.door.seg.dream, 0);
    this.dream.doorway(this.current.def, this.current.env, !!old.def.env.drain);
    this.audio.door();
    if (this.current.def.env.splash) {
      this.splash.start();
      this.audio.splash();
    }
    if (this.current.def.env.warp && !this.door.warped) this.startWarp();
    this.door = null;
  }

  startWarp() {
    this.warp.start();
    this.audio.warp();
  }

  // Jump straight to a distance (debug / tests).
  teleport(d) {
    for (const w of this.worlds) {
      w.clearAll();
      w.setStencil(false);
      w.root.removeFromParent();
      w.flush(0);
    }
    this.doors.clearAll();
    this.doors.flush(0);
    this.portal.active = false;
    this.next = null;
    this.door = null;
    this.dist = d;
    this.prevDist = d;
    this.origin = Math.floor(d / CONFIG.rebaseStep) * CONFIG.rebaseStep;
    this.course.ensure(d, Math.max(this.speed, CONFIG.speed.start));
    this.current = this.course.segAt(d).world;
    // (wherever it lands, that world's there, built at once if it must be)
    const job = this.prepareWorld(this.current, 5, { door: false });
    if (job) this.prep.finish(job.key);
    this.current.applyVisit(this.course.segAt(d).visit);
    this.depth = this.course.segAt(d).ordinal;
    this.dream.reset(this.course.segAt(d).dream);
    this.sceneMain.add(this.current.root);
    this.chunks.reset(this.seed, d);
    this.obstacles.reset(this.rng, d, false);
    this.gems.reset(new RNG(this.seed ^ 0x2c1b3c6d ^ Math.floor(d)), d);
    this.ui.setGemColor(this.current.def.gem?.color, this.current.def.gem?.icon);
    this.startDrain(this.current, 'settle');
    copyEnvUniforms(this.player.u, this.current.u);
    this.setParticles(this.current.env, this.current.env, 0);
    this.water.reset();
    this.splash.stop();
    this.warp.stop();
    this.sands.reset(this.seed ^ Math.floor(d));
  }

  skipToNextDoor(before = 150) {
    const b = this.course.boundaryAfter(this.dist + 1);
    if (b) this.teleport(b.d - before);
  }

  // --- the tutorial -------------------------------------------------------------
  // The first run (until it's been finished once) opens with three lessons,
  // one at a time with room between them: a hurdle across the road to jump, a
  // bar to slide under, a wall to dodge (see TUTORIAL in obstacles.js). Each
  // one's cue holds until the obstacle's behind you, and a lesson missed is
  // only ever a stumble - it never counts toward a crash (see collide).
  updateLesson() {
    const L = this.lesson;
    if (L && (L.dead || L.d + L.len < this.dist - CONFIG.player.halfDepth)) {
      this.lesson = null;
      this.ui.hintEnd(!L.hit);
      if (L.hit) this.lessonsMissed = (this.lessonsMissed || 0) + 1;
      // (missed most of them? they come round again next run)
      if (L.hint === 'side' && this.lessonsMissed < 2) {
        this.tutorialDone = true;
        writeFlag('er.tutorialDone');
      }
    }
    if (this.lesson) return;
    const g = this.obstacles.nextHint(this.dist, this.speed * 1.9 + 6);
    if (g) {
      g.hinted = true;
      this.lesson = g;
      this.ui.hint(g.hint);
    }
  }

  // --- frame ------------------------------------------------------------------
  update(dt) {
    if (this.state === 'paused') return;
    this.time += dt;
    shared.uTime.value = this.time;
    this.splash.update(dt);
    this.warp.update(dt);
    const st = this.state;

    if (st === 'running') {
      this.runTime += dt;
      this.stumbleWindow = Math.max(0, this.stumbleWindow - dt);
      this.speedMul = damp(this.speedMul, 1, 0.8, dt);
      // (Teasel's Electric Bolt and Ride the Spark send you on faster than
      // your pace - see Powers.speedBoost - and back to it as they end)
      const target = Math.min(this.speedAt(this.runTime) * this.speedMul * this.powers.speedBoost, Math.max(this.powers.speedCap, this.speedAt(this.runTime)));
      this.speed = damp(this.speed, target, this.speed < target * 0.8 ? (this.powers.speedBoost > 1.5 ? 6 : 2.2) : 4, dt);
    } else if (st === 'crashed') {
      this.speed = damp(this.speed, 0, 10, dt);
      this.crashTimer -= dt;
      if (this.crashTimer <= 0 && !this.crashShown) {
        this.crashShown = true;
        this.ui.setProgress(this.progressView());
        this.ui.showCrash(this.continuesLeft, this.score, this.best, this.score > this.bestBefore && this.score > 0, this.exchangeOffer());
      }
    } else if (st === 'reviving') {
      this.speed = 0;
      this.reviveTimer -= dt;
      if (this.reviveTimer <= 0) this.state = 'running';
    } else {
      this.speed = 0;
    }

    this.prevDist = this.dist;
    this.dist += this.speed * dt;
    // the ground's patterns blur along the run by the shutter's share of a
    // frame's travel (see runLine in shaders.js) — a usual frame's, not this
    // one's: a late frame mustn't flash the road blurrier for an instant
    shared.uMotion.value = this.speed * Math.min(this.frameStep, 1 / 50) * CONFIG.motionBlur;

    if (this.dist - this.origin > CONFIG.rebaseStep) {
      this.origin += CONFIG.rebaseStep;
      for (const w of this.worlds) w.rebase(this.origin);
      this.doors.rebase(this.origin);
      this.companion?.rebase?.(CONFIG.rebaseStep);
    }

    this.course.ensure(this.dist, Math.max(this.speed, CONFIG.speed.start));
    this.needWorld();
    this.chunks.update(this.dist);
    if (st !== 'title') {
      this.obstacles.update(this.dist, this.runTime);
      this.gems.update(this.dist, this.runTime);
    }

    // (over water nothing kicks up dust; the surf lapping up the sand before
    // a doorway into the sea counts)
    this.sands.surf(dt, this);
    this.player.wet = this.obstacles.wetAt(this.player.x, this.dist) || this.sands.wetAt(this.player.x, this.dist);
    // (under the sea: nothing splashes)
    this.player.submerged = !!this.current?.def.env.bubbles;
    // (this world's stones: the elder's sparks come in their colours)
    this.player.gemSpec = this.current.def.gem;
    // (which world it is: the fisherman's catches run to its own fish)
    this.player.worldId = this.current.def.id;
    // low gravity from the moment the runner is through the doorway into it
    // until they're through the one out (see Player)
    this.player.lowG = st !== 'title' && !!this.course.segAt(this.dist).world.def.lowGravity;
    const boosts = this.player.boosted;
    // (a span overhead anywhere along the next secs of running: see
    // Player.takeOff)
    this.overhead ??= (secs) => {
      const p = this.player;
      const pd = CONFIG.player.halfDepth;
      return this.obstacles.ceilingAt(p.x, this.dist - pd, this.dist + Math.max(this.speed, 1) * secs + pd, p.y);
    };
    this.player.overhead = this.overhead;
    this.player.update(dt, this.speed, (x) => {
      const h = this.obstacles.groundAt(x, this.dist, this.player.y);
      // (on a stair, carried up and down it rather than stepping off it)
      this.player.onRamp = this.obstacles.rampUnder;
      // (on something bouncy, thrown back up off it: see Game.boinged)
      this.player.springy = this.state === 'running' && !this.god ? this.obstacles.bounceUnder : null;
      return h;
    });
    if (this.player.boingNew) this.boinged(this.obstacles.bounceUnder);
    this.moveSounds();
    if (this.player.boosted !== boosts) {
      this.cam.boost(this.player.thrust);
      this.audio.thrust(this.player.thrust);
    }
    // (the companions' abilities: before the hits, so protection that runs
    // out this frame has let go of whatever it was letting through)
    this.powers.update(dt);
    // (riding the spark you're not there to be seen: only the current is)
    if (this.powers.riding && !this.powers.active.back) this.player.root.visible = false;
    if (this.state === 'running') this.collide();
    if (this.state === 'running') this.collectGems();
    if (this.state === 'running') this.updateScore(dt);

    const pz = -(this.dist - this.origin);
    this.player.place(pz, this.dist);
    this.companion?.update(dt);
    this.powerFx.update(dt);
    this.sands.update(dt, this);
    this.updateWater(dt);
    this.callAhead();
    this.lidPops(dt);
    this.squash();
    shared.uGemAt.value.set(this.player.x, this.player.y + CHEST, pz);
    this.dream.update(dt);
    this.updateDrain(dt);
    this.cam.sway = this.dream.sway;
    this.cam.update(dt, this.player, pz, this.speed, this.time);
    if (this.warp.active) this.warp.aim(this.cam.camera, this.player.root.position);
    shared.uCamPos.value.copy(this.cam.camera.position);
    this.updateDoor();
    this.updateWonk(dt);
    this.updateSnow();
    this.worldFrames(dt);
    shared.uCamPos.value.copy(this.cam.camera.position);

    const sway = CONFIG.swayAmount * Math.sin((this.time * Math.PI * 2) / CONFIG.swayPeriod);
    // the world is kept true out to where the runner will be in a few seconds
    const R = CONFIG.dream.read;
    const read = Math.min(R[2], Math.max(R[1], CONFIG.camera.back + Math.max(this.speed, CONFIG.speed.start) * R[0]));
    shared.uBend.value.set(CONFIG.bend, sway, read, CONFIG.bendStart);
    this.particles.update(this.dist);
    this.particles2.update(this.dist);
    for (const w of this.worlds) w.sky?.position.copy(this.cam.camera.position);
    // (the planets hang in the sky round the camera, drifting nearer and
    // further: see world/planets.js)
    this.current.planets?.update(this.cam.camera, this.time);
    if (this.next) this.next.planets?.update(this.cam.camera, this.time);
    // the companion is lit as the runner is, carried between worlds with them
    if (this.companion) copyEnvUniforms(this.companion.body.u, this.player.u);

    this.current.flush(this.origin);
    if (this.next) this.next.flush(this.origin);
    // (the doors stand in the world you're in, lit by it)
    copyEnvUniforms(this.doors.u, this.current.u);
    this.doors.flush(this.origin);
    const camDist = this.camDist();
    const twisting = shared.uDream.value.x !== 0;
    this.current.cull(camDist, twisting);
    if (this.next) this.next.cull(camDist, twisting);
    this.doors.cull(camDist, twisting);

    // tutorial hints: each comes up as its obstacle does and holds until
    // it's behind the runner (with a word of praise if they got it); the
    // tutorial is over once the last of them is
    if (st === 'running' && !this.tutorialDone) this.updateLesson();
    this.ui.setInk(this.stumbleWindow / CONFIG.stumbleWindow);
    if (st !== 'title') this.ui.updatePowers(this.powers, this);
    this.ui.setDouble(this.powers.doubleLeft > 0, this.powers.doubleLeft);
    const sp = (this.speed - CONFIG.speed.start) / (CONFIG.speed.max - CONFIG.speed.start);
    this.audio.setIntensity(this.state === 'running' ? 0.3 + 0.7 * Math.max(0, sp) : 0.15);
  }

  render() {
    const r = this.renderer;
    const camera = this.cam.camera;
    // the runner's and the companion's shadows: their silhouettes this frame
    // (see render/caster.js)
    this.player.renderShadow(r);
    this.companion?.body.renderShadow(r);
    // the work done ahead of time (see prep.js), a few milliseconds of it a
    // frame - here, before the clear below, which wipes the pixel anything
    // being put on the GPU was drawn into
    if (this.prep.busy) this.prep.run(this.prepBudget());
    r.clear(true, true, true);
    // The world beyond the doorway is drawn through it only once its door
    // has begun to open (see leavesOpen): for the seconds of the run-up
    // while the leaves are shut, it would be a whole second world drawn -
    // every draw call and vertex of it - for nothing on screen. (The plug
    // in the depth buffer goes with it: the shut leaves hide whatever's
    // behind them as any wall does.)
    const portal = this.portal;
    const through = portal.active && portal.open !== false;
    portal.drawn = through;
    portal.depthMesh.visible = through;
    if (through) {
      r.render(this.scenePortal, camera);
      r.clearDepth();
    } else if (portal.active && this.next) this.sendUnseen(this.next);
    r.render(this.sceneMain, camera);
    this.splash.render(r);
    this.warp.render(r);
  }

  // A world that isn't to be seen this frame (behind a shut door), its
  // scenery still streaming in: what's changed of its instances put on the
  // GPU as it comes, drawing nothing - every one of its materials hidden
  // for a pass of the renderer, which still brings each object's buffers
  // up to date (three.js does that before it looks at the material) - so
  // the frame its door opens has none of it to send at once.
  sendUnseen(world) {
    const mats = world.allMaterials;
    for (const m of mats) m.visible = false;
    this.portal.stencilMesh.visible = false;
    try {
      this.renderer.render(this.scenePortal, this.cam.camera);
    } finally {
      for (const m of mats) m.visible = true;
      this.portal.stencilMesh.visible = true;
    }
  }

  // How much of this frame the work ahead may have (ms): plenty while the
  // title screen's up or a run's over, a sliver while running - more as a
  // doorway whose world isn't ready yet nears (see needWorld).
  // (And none at all for a moment as a run starts or a doorway is crossed:
  // those frames have enough to do, and there's a whole world to come.)
  prepBudget() {
    const st = this.state;
    if (st === 'title' || st === 'crashed') return PREP_IDLE;
    if (this.urgent) return PREP_URGENT;
    return this.time < this.prepRest ? 0 : PREP_RUNNING;
  }

  resize(w, h) {
    this.cam.resize(w, h);
    // (the splash's and the warp's copies of the frame follow the canvas,
    // now - once they've been warmed - not as the next one starts)
    if (this.splash.tex) this.splash.fit(this.renderer);
    if (this.warp.tex) this.warp.fit(this.renderer);
  }
}

function readFlag(k) {
  try {
    return localStorage.getItem(k) === '1';
  } catch {
    return false;
  }
}
function readNumber(k) {
  try {
    return Math.max(0, Number(localStorage.getItem(k)) || 0);
  } catch {
    return 0;
  }
}
function writeNumber(k, v) {
  try {
    localStorage.setItem(k, String(v));
  } catch {
    /* storage unavailable (private mode) */
  }
}
function readString(k) {
  try {
    return localStorage.getItem(k) || '';
  } catch {
    return '';
  }
}
function writeString(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage unavailable (private mode) */
  }
}
function writeFlag(k) {
  try {
    localStorage.setItem(k, '1');
  } catch {
    /* storage unavailable (private mode) */
  }
}
