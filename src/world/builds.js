// Worlds built off the main thread (see world/build-worker.js): the main
// thread's end. One worker, made the first time a world's wanted, builds
// them one after another; each build's answer is the list of what the
// world's build() asked for (see World.buildFrom), or null if it couldn't
// be built there - then the main thread builds that world itself, as it
// always has. Once the worker has failed to start at all (a browser with no
// module workers, say) it isn't asked again.
//
// ?mainbuild builds every world on the main thread, as before (to compare).

const TIMEOUT = 15000;

export class WorldBuilds {
  constructor() {
    this.worker = null;
    this.broken = typeof Worker !== 'function' || /[?&]mainbuild\b/.test(location.search);
    this.next = 1;
    this.waiting = new Map(); // the build the worker's on (id -> its job)
    this.queue = []; // the builds waiting their turn
    this.ms = 0; // the worker's time on the last build (for ?debug)
  }

  start() {
    if (this.worker || this.broken) return !this.broken;
    try {
      // (its own URL versioned too, from the table index.html carries)
      const url = window.__erUrl ? window.__erUrl('src/world/build-worker.js') : 'src/world/build-worker.js';
      this.worker = new Worker(url, { type: 'module', name: 'world builds' });
    } catch (e) {
      console.warn('[builds] no worker: worlds are built here', e);
      this.broken = true;
      return false;
    }
    this.worker.onmessage = (e) => {
      const d = e.data;
      const w = this.waiting.get(d.id);
      if (!w) return;
      this.waiting.delete(d.id);
      if (d.error) {
        console.warn(`[builds] ${w.what} couldn't be built off the main thread: built here`, d.error);
        w.done(null);
      } else {
        this.ms = d.ms;
        w.done(d.ops);
      }
      this.pump();
    };
    // (a worker that can't even load - its script missing, module workers
    // unsupported - fails every build waiting on it, and is let go)
    this.worker.onerror = (e) => {
      e.preventDefault?.();
      console.warn('[builds] the worker failed: worlds are built here', e.message || e);
      this.broken = true;
      this.worker?.terminate();
      this.worker = null;
      for (const w of [...this.waiting.values(), ...this.queue]) w.done(null);
      this.waiting.clear();
      this.queue.length = 0;
    };
    // the page's import map, so the worker loads the very modules the page
    // does (a worker doesn't see it)
    let map = null;
    try {
      const imports = JSON.parse(document.querySelector('script[type=importmap]')?.textContent || 'null')?.imports;
      if (imports) {
        map = {};
        for (const [k, v] of Object.entries(imports)) map[k] = new URL(v, document.baseURI).href;
      }
    } catch {
      map = null;
    }
    this.worker.postMessage({ type: 'init', root: new URL('./', document.baseURI).href, map });
    return true;
  }

  // The world (by id) built - or with door, the door into it - as a list
  // of steps (a promise; null: build it on the main thread). The worker is
  // given one at a time, in the order they were asked for, and one it
  // hasn't answered TIMEOUT ms after it was given it (a worker stuck, never
  // erring) is built on the main thread - between frames, rather than
  // waited on until its doorway and then built there in one go.
  build(world, door = false) {
    if (!this.start()) return Promise.resolve(null);
    return new Promise((done) => {
      this.queue.push({ id: this.next++, world, door, done, what: door ? `the door into ${world}` : world });
      this.pump();
    });
  }

  pump() {
    if (!this.worker || this.waiting.size || !this.queue.length) return;
    const job = this.queue.shift();
    this.waiting.set(job.id, job);
    this.worker.postMessage({ type: 'build', id: job.id, world: job.world, door: job.door });
    setTimeout(() => {
      if (!this.waiting.delete(job.id)) return;
      console.warn(`[builds] ${job.what} took too long off the main thread: built here`);
      job.done(null);
      this.pump();
    }, TIMEOUT);
  }
}
