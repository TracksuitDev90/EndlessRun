// The soundtrack (src/core/music.js) written out to a file, to listen to
// without playing the game: the same code as plays in it, run through an
// offline context in one go.
//
// Serve the repository root (python3 -m http.server 8000), then:
//
//   node tools/music/render.js out.wav [--only bass,kick] [--from 0] [--bars 108]
//                              [--drive 0.7] [--shut]
//
//   --only   just these parts (names as in MIX, music.js); --from, --bars
//   which bars of the song; --drive how fast the run is going, 0..1; --shut
//   as heard on the title screen
//
// It comes out at the level it plays at, brought down only if it wouldn't fit
// (it says by how much): in the game, audio.js sets how loud it is. URL points
// it at another server (default http://127.0.0.1:8000/).
const { chromium } = require('playwright');
const fs = require('fs');

const args = process.argv.slice(2);
const opt = (name, or) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : or);
const file = args[0] && !args[0].startsWith('--') ? args[0] : 'music.wav';
const only = opt('only', '').split(',').filter(Boolean);

(async () => {
  const base = process.env.URL || 'http://127.0.0.1:8000/';
  const browser = await chromium.launch();
  const page = await browser.newPage();
  // (any page of the site will do: the module is imported into it)
  await page.goto(base + 'tools/runner/view.html');
  const got = await page.evaluate(async ({ base, only, from, bars, drive, shut }) => {
    const { Music, STEP, SONG, SONG_BARS } = await import(base + 'src/core/music.js');
    const rate = 44100;
    const n = Math.min(bars || SONG_BARS, SONG_BARS * 2);
    const dur = n * 16 * STEP + 2;
    const ctx = new OfflineAudioContext(2, Math.ceil(dur * rate), rate);
    const music = new Music(ctx, ctx.destination);
    const { kit, keys } = music.load();
    await Promise.all([kit, keys]);
    if (only.length) music.mute = new Proxy({}, { get: (_, k) => !only.includes(k) });
    music.setOpen(!shut, drive, 0.001);
    music.play(0.01);
    // (wound on to where it's to start from)
    for (let i = 0; i < from; i++) if (++music.bar >= SONG[music.section].bars) music.bar = 0, music.section++;
    // (written out a second at a time as it goes, as the game does it)
    const end = 0.01 + n * 16 * STEP;
    music.tick(Math.min(end, 1.5));
    for (let t = 1; t < end; t++) {
      ctx.suspend(t).then(() => {
        music.tick(Math.min(end, t + 1.5));
        ctx.resume();
      });
    }
    const buf = await ctx.startRendering();
    const L = buf.getChannelData(0), R = buf.getChannelData(1);
    const pcm = new Int16Array(L.length * 2);
    let peak = 0;
    for (let i = 0; i < L.length; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
    const fit = Math.min(1, 0.98 / peak);
    for (let i = 0; i < L.length; i++) {
      pcm[i * 2] = L[i] * fit * 32767;
      pcm[i * 2 + 1] = R[i] * fit * 32767;
    }
    const bytes = new Uint8Array(pcm.buffer);
    let s = '';
    for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return { rate, peak, fit, b64: btoa(s), dur, secs: SONG_BARS * 16 * STEP };
  }, {
    base, only, from: Number(opt('from', 0)), bars: Number(opt('bars', 0)), drive: Number(opt('drive', 0.7)), shut: args.includes('--shut'),
  });
  await browser.close();
  const data = Buffer.from(got.b64, 'base64');
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(got.rate, 24); h.writeUInt32LE(got.rate * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
  console.log(`${file}: ${got.dur.toFixed(1)} s (the song is ${got.secs.toFixed(0)} s round), peak ${got.peak.toFixed(2)}${got.fit < 1 ? `, brought down to ${got.fit.toFixed(2)} of its level to fit` : ''}`);
})();
