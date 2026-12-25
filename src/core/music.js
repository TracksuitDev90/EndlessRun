// The soundtrack: an original synth-funk tune, played live (Web Audio, no
// files) - a buzzing mono-synth bass under electro-disco drums and claps,
// electric piano stabs on yacht-rock chords, a talking synth and a whistle
// trading lines in the verse, and a hook that comes round every half minute.
//
// It's in B minor / D major throughout, on purpose: the gems' ladder, the
// doorway's chimes and the fanfares (audio.js) are all D major pentatonic, so
// whatever the player sets off lands in tune with whatever is playing.
//
// How it's kept cheap enough to play under the game:
//   - the drums, chords, plucks and bells are "printed" once, off the main
//     thread (OfflineAudioContext), onto tapes - buffers with a few sounds
//     each, every one in a slot of its own. Playing one is a buffer source
//     and a gain;
//   - the bass, the lead and the whistle are one voice each, always running,
//     and a note only moves their pitch, filter and level;
//   - the song is written out a little ahead of the clock (tick), so a slow
//     frame is never heard.

export const BPM = 124;
export const STEP = 60 / BPM / 4; // a sixteenth, seconds
const BAR = STEP * 16;
// (every other sixteenth a touch late: what makes it a shuffle, not a march)
const SWING = 0.013;
const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);
// the low-pass over everything, shut (any lower, a phone's speaker would play
// nothing at all) and open, Hz
const SHUT = 850;
const OPEN = 19000;

// --- the song -----------------------------------------------------------------------
// A bar of melody is a line of notes, each with its length in sixteenths
// (they have to add up to 16): '-' a rest, ' after the pitch a note cut short,
// ~ before it one slid to from the last. To hear a change without playing the
// game: tools/music/render.js.
const SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
function line(s) {
  const out = [];
  let at = 0;
  for (const tok of s.trim().split(/\s+/)) {
    const m = /^(~?)(?:(-)|([A-G])(#?)(\d))('?):(\d+)$/.exec(tok);
    if (!m) throw new Error(`music: can't read "${tok}"`);
    const len = Number(m[7]);
    if (!m[2]) out.push({ at, len, m: SEMI[m[3]] + (m[4] ? 1 : 0) + 12 * (Number(m[5]) + 1), short: !!m[6], slide: !!m[1] });
    at += len;
  }
  if (at !== 16) throw new Error(`music: "${s}" is ${at} sixteenths long, not 16`);
  return out;
}
const lines = (...a) => a.map(line);

// the chords as the keys play them (the bass has the root)
const CHORDS = {
  Bm9: [57, 61, 62, 66, 69],
  E9: [56, 62, 66, 71],
  G: [59, 62, 66, 69],
  A: [57, 61, 64, 71],
  'F#m': [57, 61, 64, 66],
  Em9: [55, 59, 62, 66],
  Asus: [55, 59, 62, 64, 69],
  D: [54, 57, 61, 64, 69],
};

const BASS = {
  groove: lines(
    "B1:3 B2':1 -:2 B1':1 B2':1 -:2 D2:2 E2:2 F#2':1 A2':1",
    "E2:3 E3':1 -:2 E2':1 E3':1 -:2 A2:2 F#2':1 E2':1 D2':1 A1':1",
    "B1:3 B2':1 -:2 B1':1 B2':1 -:2 D2:2 E2:2 F#2':1 A2':1",
    "E2:3 E3':1 -:2 E2':1 E3':1 D3':1 -:1 B2':1 -:1 A2':1 F#2':1 E2':1 D2':1",
  ),
  chorus: lines(
    "G1:3 G2':1 -:2 G1':1 G2':1 G1:2 D2':1 G2':1 -:2 G1':1 G#1':1",
    "A1:3 A2':1 -:2 A1':1 A2':1 A1:2 E2':1 A2':1 -:2 A1':1 G1':1",
    "F#1:3 F#2':1 -:2 F#1':1 F#2':1 F#1:2 C#2':1 F#2':1 -:2 A1':1 A#1':1",
    "B1:3 B2':1 -:2 B1':1 B2':1 B1:2 F#2':1 B2':1 A2':1 F#2':1 B1':1 A1':1",
    "G1:3 G2':1 -:2 G1':1 G2':1 G1:2 D2':1 G2':1 -:2 G1':1 G#1':1",
    "A1:3 A2':1 -:2 A1':1 A2':1 A1:2 E2':1 A2':1 -:2 A1':1 A#1':1",
    "B1:3 B2':1 -:2 B1':1 B2':1 B1:2 F#2':1 B2':1 -:2 B1':1 D2':1",
    "E2:3 E3':1 -:2 E2':1 E3':1 A1:3 A2':1 -:2 A1':1 F#1':1",
  ),
  // (the last time round: home to B minor, and out)
  home: lines("E2:3 E3':1 -:2 E2':1 E3':1 B1:3 B2':1 -:4"),
  pre: lines(
    "E2':2 E2':2 E2':2 E2':2 E2':2 E2':2 E2':2 E3':1 E2':1",
    "F#2':2 F#2':2 F#2':2 F#2':2 F#2':2 F#2':2 F#2':2 F#3':1 F#2':1",
    "G2':2 G2':2 G2':2 G2':2 G2':2 G2':2 G2':2 G3':1 G2':1",
    "A2':2 A2':2 A2':2 A2':2 -:8",
  ),
  bridge: lines(
    'E2:6 -:2 B2:2 D3:2 ~E3:2 B2:2',
    'A1:6 -:2 E2:2 G2:2 ~A2:2 E2:2',
    'D2:6 -:2 A2:2 C#3:2 ~D3:2 A2:2',
    'G1:6 -:2 D2:2 F#2:2 ~G2:2 D2:2',
    'E2:6 -:2 B2:2 D3:2 ~E3:2 B2:2',
    'F#1:6 -:2 C#2:2 E2:2 ~F#2:2 C#2:2',
    'G1:6 -:2 D2:2 F#2:2 ~G2:2 D2:2',
    "A1:6 -:2 A2':2 A2':2 A2':2 A2':1 A2':1",
  ),
};

// The hook: one little rhythm (long, long, short, lo-ong, short short) handed
// down the scale and then sent back up over the top.
const HOOK = lines(
  "D5':3 D5':3 E5:2 ~F#5:4 E5':2 D5':2",
  "E5':3 E5':3 D5:2 ~C#5:4 A4':2 B4':2",
  "C#5':3 C#5':3 D5:2 ~E5:4 D5':2 C#5':2",
  "D5':3 B4':3 A4:2 ~B4:5 -:3",
  "D5':3 D5':3 E5:2 ~F#5:4 E5':2 F#5':2",
  "A5':3 A5':3 F#5:2 ~E5:4 D5':2 E5':2",
  "F#5':3 F#5':3 E5:2 ~D5:4 B4':2 D5':2",
  "E5':3 D5':3 B4:2 ~D5:6 -:2",
);
const HOOK_HOME = lines("E5':3 D5':3 A4:2 ~B4:6 -:2");
const REST = [];
const bars = (n, v = REST) => Array(n).fill(v);

const LEAD = {
  verse: lines(
    "-:2 B4':1 B4':1 D5:2 B4':2 A4:2 ~B4:4 -:2",
    "-:10 F#4':1 A4':1 B4:2 A4':1 F#4':1",
    "-:2 B4':1 B4':1 D5:2 E5':2 ~F#5:4 E5':2 D5':2",
    "E5:3 D5':1 ~B4:4 -:8",
    "-:2 B4':1 B4':1 D5:2 B4':2 A4:2 ~B4:4 -:2",
    "-:10 B4':1 D5':1 E5:2 D5':1 B4':1",
    "-:2 F#5':1 F#5':1 ~A5:2 F#5':2 E5:2 D5':2 E5':2 D5':2",
    '~B4:6 -:10',
  ),
  pre: lines(
    'B4:6 E5:2 ~D5:6 B4:2',
    'C#5:6 F#5:2 ~E5:6 C#5:2',
    'D5:6 G5:2 ~F#5:6 D5:2',
    "E5:4 ~A5:4 -:8",
  ),
};
const WHISTLE = {
  // (its answers to the verse, and to the first half of the hook)
  verse: [...bars(3), line("-:9 F#5':1 A5':1 ~B5:3 -:2"), ...bars(3), line("-:7 B5':1 A5':1 F#5':1 E5':1 D5':1 ~E5:4")],
  hook: [...bars(3), line("-:10 F#5':1 A5':1 B5':1 A5':1 ~F#5:2"), ...bars(4)],
  bridge: lines(
    '-:4 B4:2 D5:2 ~F#5:6 E5:2',
    '~E5:3 ~D5:5 -:4 A4:2 B4:2',
    '~C#5:6 D5:2 ~E5:4 ~A4:4',
    '~B4:10 -:6',
    '-:4 B4:2 D5:2 ~F#5:4 G5:2 F#5:2',
    '~E5:3 ~C#5:5 -:4 C#5:2 D5:2',
    '~E5:4 ~F#5:4 ~A5:4 ~B5:4',
    '~A5:12 -:4',
  ),
};
const PLUCK = lines(
  "-:2 B3':1 D4':1 -:1 E4':1 -:1 F#4':1 -:2 A4':1 F#4':1 E4':1 -:1 D4':1 -:1",
  "-:2 E4':1 G#4':1 -:1 B4':1 -:1 A4':1 -:2 F#4':1 E4':1 D4':1 -:1 B3':1 -:1",
);

// The drums: a sixteenth a character, how hard it's hit 1..9.
const BEAT = {
  groove: {
    kick: '9...9...9...9..3',
    clap: '....9.......9...',
    ghost: '.......3.2.....2',
    hat: '5.264.265.264.26',
    open: '..6...6...6...6.',
    bell: '6..5..6...5.5...',
  },
  chorus: {
    kick: '9...9...9...9...',
    clap: '....9.......9...',
    ghost: '.......2.2......',
    hat: '5.365.365.365.36',
    open: '..8...8...8...8.',
    tamb: '4264426442644264',
  },
  pre: {
    kick: '9...9...9...9...',
    clap: '....7.......7...',
    hat: '5353535353535353',
    tamb: '..5...5...5...5.',
  },
  build: { kick: '9...9...', clap: '....9.77', ghost: '..5.5.55', hat: '55555555' },
  half: {
    kick: '9.....4...8.....',
    clap: '........9.......',
    hat: '5.4.5.4.5.4.5.42',
    tamb: '..3...3...3...3.',
  },
  intro: { kick: '9...9...9...9...', hat: '4.3.4.3.4.3.4.33', open: '..5...5...5...5.' },
};
// how a section ends: down the toms (over its last two beats)
const FILL = { tomH: '........8.8.....', tomM: '...........77...', tomL: '..............88', clap: '....9...........' };

// the keys' rhythms: [step, how long, how hard, and is it the next bar's
// chord come early?]
const STABS = {
  groove: [[4, 1, 0.55], [9, 2, 0.9], [12, 1, 0.5]],
  chorus: [[0, 2, 1], [3, 1, 0.7], [6, 1, 0.8], [8, 2, 0.95], [11, 1, 0.7], [14, 2, 0.9, 1]],
  pre: [[0, 1, 0.8], [2, 1, 0.6], [4, 1, 0.75], [6, 1, 0.6], [8, 1, 0.8], [10, 1, 0.65], [12, 1, 0.8], [14, 1, 0.7]],
  bridge: [[0, 6, 0.85], [6, 1, 0.5], [10, 3, 0.7], [14, 2, 0.55]],
};

const CH_CHORDS = ['G', 'A', 'F#m', 'Bm9', 'G', 'A', 'Bm9', 'Em9/Asus'];
const VAMP = ['Bm9', 'E9', 'Bm9', 'E9'];
const twice = (a) => [...a, ...a];

const hookHalf = (over, last) => ({
  bars: 8,
  chords: last ? [...CH_CHORDS.slice(0, 7), 'Em9/Bm9'] : CH_CHORDS,
  bass: last ? [...BASS.chorus.slice(0, 7), ...BASS.home] : BASS.chorus,
  lead: last ? [...HOOK.slice(0, 7), ...HOOK_HOME] : HOOK,
  stabs: 'chorus',
  beat: 'chorus',
  ...over,
});
const GROOVE = { bars: 4, chords: VAMP, bass: BASS.groove, pluck: twice(PLUCK), stabs: 'groove', beat: 'groove' };
const VERSE = {
  bars: 8, chords: twice(VAMP), bass: twice(BASS.groove), pluck: twice(twice(PLUCK)), stabs: 'groove', beat: 'groove',
  lead: LEAD.verse, voice: 'talk', whistle: WHISTLE.verse, fill: true,
};
const PRE = { bars: 4, chords: ['Em9', 'F#m', 'G', 'Asus'], bass: BASS.pre, lead: LEAD.pre, stabs: 'pre', beat: 'pre', pad: 1, build: true };

// The song, round and round: the hook's in by the fifth bar, and in between
// its returns something else always has the floor.
export const SONG = [
  { name: 'intro', bars: 4, chords: VAMP, bass: BASS.groove, stabs: null, pluck: [...bars(2), ...PLUCK], beat: 'intro', fill: true },
  { name: 'hook', ...hookHalf({ whistle: WHISTLE.hook, crash: true, fill: true }, true) },
  { name: 'groove', ...GROOVE },
  { name: 'verse', ...VERSE },
  { name: 'pre', ...PRE },
  { name: 'chorus', ...hookHalf({ whistle: WHISTLE.hook, pad: 1, boom: true, crash: true }) },
  { name: 'chorus+', ...hookHalf({ double: true, pad: 1, arp: 0.7, crash: true, fill: true }, true) },
  { name: 'groove', ...GROOVE, pad: 0.6 },
  { name: 'verse', ...VERSE, arp: 0.5 },
  { name: 'pre', ...PRE },
  { name: 'chorus', ...hookHalf({ whistle: WHISTLE.hook, pad: 1, arp: 0.6, boom: true, crash: true }) },
  { name: 'chorus+', ...hookHalf({ double: true, pad: 1, arp: 0.8, crash: true, fill: true }, true) },
  {
    name: 'bridge', bars: 8, chords: ['Em9', 'Asus', 'D', 'G', 'Em9', 'F#m', 'G', 'Asus'], bass: BASS.bridge,
    whistle: WHISTLE.bridge, up: 12, stabs: 'bridge', beat: 'half', pad: 1.2, arp: 1, crash: true,
  },
  { name: 'pre', ...PRE },
  { name: 'chorus', ...hookHalf({ whistle: WHISTLE.hook, pad: 1, arp: 0.7, boom: true, crash: true }) },
  { name: 'chorus+', ...hookHalf({ double: true, pad: 1.2, arp: 1, crash: true, fill: true }, true) },
  { name: 'break', bars: 4, chords: VAMP, bass: BASS.groove, stabs: null, pluck: null, beat: 'groove', fill: true },
];
export const SONG_BARS = SONG.reduce((n, s) => n + s.bars, 0);

// how loud each part is
const MIX = {
  kick: 0.62, clap: 0.56, ghost: 0.34, hat: 0.5, open: 0.42, tamb: 0.32, bell: 0.12,
  tomH: 0.42, tomM: 0.44, tomL: 0.48, crash: 0.24, boom: 0.5, rise: 0.12,
  bass: 0.19, stab: 0.56, pad: 0.16, pluck: 0.17, arp: 0.3, lead: 0.24, talk: 0.62, whistle: 0.085,
};
const PAN = { hat: 0.18, open: 0.18, tamb: -0.3, bell: 0.32, tomH: -0.3, tomM: 0.05, tomL: 0.35, pluck: -0.38 };

// vowels for the talking synth: its three resonances, Hz
const VOWELS = [[700, 1150, 2500], [480, 900, 2450], [560, 1750, 2550], [340, 2100, 2900]];

// White noise, a little over a second of it.
export function whiteNoise(ctx) {
  const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 1.2), ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

export class Music {
  // out: where it's all sent; noise: some white noise, if there's any made
  // already. ctx may be an OfflineAudioContext (tools/music/render.js).
  constructor(ctx, out, noise = whiteNoise(ctx)) {
    this.ctx = ctx;
    // (in stereo: the other side's the same noise from halfway through)
    const mono = noise.getChannelData(0);
    const half = mono.length >> 1;
    this.noise = ctx.createBuffer(2, mono.length, ctx.sampleRate);
    this.noise.getChannelData(0).set(mono);
    this.noise.getChannelData(1).set(mono.subarray(half));
    this.noise.getChannelData(1).set(mono.subarray(0, half), mono.length - half);
    this.slots = {};
    this.playing = false;
    this.section = 0;
    this.bar = 0;
    this.step = 0;
    this.at = 0;
    this.drive = 0.3;
    this.mute = {}; // (parts left out, for listening to one at a time: tools)
    this.wire(out);
  }

  // --- the desk ---------------------------------------------------------------------
  wire(out) {
    const ctx = this.ctx;
    const gain = (v, to) => {
      const g = ctx.createGain();
      g.gain.value = v;
      if (to) g.connect(to);
      return g;
    };
    // (moved in steps of 3 ms, not every sample: it can't be heard, and it's
    // most of what these cost)
    const coarse = (param) => {
      try {
        param.automationRate = 'k-rate';
      } catch {
        /* this browser can't: as it was */
      }
    };
    const filter = (type, f, q, to) => {
      const b = ctx.createBiquadFilter();
      b.type = type;
      b.frequency.value = f;
      b.Q.value = q;
      coarse(b.frequency);
      if (to) b.connect(to);
      return b;
    };
    const osc = (type, f, to) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = f;
      coarse(o.frequency);
      coarse(o.detune);
      o.connect(to);
      o.start();
      return o;
    };
    const shaper = (drive, to) => {
      const w = ctx.createWaveShaper();
      const c = new Float32Array(1025);
      for (let i = 0; i < 1025; i++) c[i] = Math.tanh(((i - 512) / 512) * drive) / Math.tanh(drive);
      w.curve = c;
      w.connect(to);
      return w;
    };

    // everything goes out through one pair of low-passes: shut, it's the
    // party heard through a wall (the title, the crash card); they open as
    // the run begins (see setOpen)
    this.level = gain(1, out);
    const lp2 = filter('lowpass', SHUT, 0.5, this.level);
    const lp1 = filter('lowpass', SHUT, 0.9, lp2);
    this.doors = [lp1.frequency, lp2.frequency];
    this.sum = gain(1, lp1);
    this.drums = gain(1, this.sum);
    // the pump: the kick pushes the keys and (less) the bass down out of its
    // way, and they breathe back in
    this.duck = gain(1, this.sum);
    this.duckBass = gain(1, this.sum);
    // (a layer that comes up with speed: shaker and bells)
    this.rush = gain(0.4, this.sum);
    this.rushDuck = gain(0.4, this.duck);

    // an echo, three sixteenths behind, side to side
    const echo = gain(1);
    const merge = ctx.createChannelMerger(2);
    const dl = ctx.createDelay(1);
    const dr = ctx.createDelay(1);
    dl.delayTime.value = STEP * 3;
    dr.delayTime.value = STEP * 3;
    const damp = filter('lowpass', 2600, 0.5, dl);
    const thin = filter('highpass', 350, 0.5, damp);
    echo.connect(thin);
    dl.connect(dr);
    dr.connect(gain(0.34, thin));
    dl.connect(merge, 0, 0);
    dr.connect(merge, 0, 1);
    merge.connect(gain(0.5, this.duck));
    this.echo = echo;

    // the bass: a saw and a square a hair apart over a sine, pushed into a
    // resonant filter that snaps shut on every note, and driven after it
    const bassOut = gain(MIX.bass, this.duckBass);
    const grit = shaper(3.2, bassOut);
    const bAmp = gain(0, grit);
    const bf2 = filter('lowpass', 300, 0.6, bAmp);
    const bf1 = filter('lowpass', 300, 5, bf2);
    const bSub = gain(0.42, bAmp);
    this.bass = {
      f: [osc('sawtooth', 62, gain(0.42, bf1)), osc('square', 62, gain(0.26, bf1)), osc('sine', 62, bSub)].map((o) => o.frequency),
      cut: [bf1.frequency, bf2.frequency], amp: bAmp.gain, out: bassOut,
    };

    // the lead: two saws and a square an octave down; either straight
    // through a filter, or through three resonances that move like a mouth
    const lAmp = gain(0);
    const lMix = gain(1, lAmp);
    const vib = gain(0);
    const lead = [osc('sawtooth', 440, gain(0.4, lMix)), osc('sawtooth', 440, gain(0.34, lMix)), osc('square', 220, gain(0.2, lMix))];
    lead[1].detune.value = 11;
    for (const o of lead) vib.connect(o.detune);
    osc('sine', 5.6, vib);
    const lSend = gain(0.32, echo);
    const synth = gain(0, this.sum);
    synth.connect(lSend);
    const lf2 = filter('lowpass', 3000, 0.6, synth);
    const lf1 = filter('lowpass', 3000, 2.2, lf2);
    lAmp.connect(lf1);
    const talk = gain(0, this.sum);
    talk.connect(lSend);
    const mouth = [[7, 1], [9, 0.8], [10, 0.45]].map(([q, a], i) => {
      const b = filter('bandpass', VOWELS[0][i], q, gain(a, talk));
      lAmp.connect(b);
      return b.frequency;
    });
    // (some of it straight past the mouth, for body)
    lAmp.connect(filter('lowpass', 900, 0.5, gain(0.16, talk)));
    this.lead = { f: lead.map((o) => o.frequency), amp: lAmp.gain, vib: vib.gain, cut: [lf1.frequency, lf2.frequency], synth: synth.gain, talk: talk.gain, mouth, vowel: 0 };

    // the whistle: a sine with a wobble, and the breath around it
    const wAmp = gain(0, gain(MIX.whistle, this.sum));
    wAmp.connect(gain(MIX.whistle * 0.55, echo));
    const wo = osc('sine', 880, wAmp);
    const wv = gain(9, wo.detune);
    osc('sine', 5.1, wv);
    const wb = filter('bandpass', 880, 12, gain(0.5, wAmp));
    const breath = ctx.createBufferSource();
    breath.buffer = this.noise;
    breath.loop = true;
    breath.connect(wb);
    breath.start();
    this.whistle = { f: [wo.frequency, wb.frequency], amp: wAmp.gain };

    // where each printed sound is put: its place across the stereo and what
    // of it goes to the echo
    this.strips = {};
    const strip = (name, to, send = 0) => {
      const g = gain(MIX[name] ?? 1);
      let end = g;
      if (PAN[name] && ctx.createStereoPanner) {
        end = ctx.createStereoPanner();
        end.pan.value = PAN[name];
        g.connect(end);
      }
      end.connect(to);
      if (send) end.connect(gain(send, echo));
      this.strips[name] = g;
    };
    for (const n of ['kick', 'clap', 'ghost', 'hat', 'open', 'bell', 'tomH', 'tomM', 'tomL', 'crash', 'boom', 'rise']) strip(n, this.drums);
    strip('tamb', this.rush);
    strip('stab', this.duck, 0.12);
    strip('pad', this.duck);
    strip('pluck', this.duck, 0.3);
    strip('arp', this.rushDuck, 0.35);
  }

  // --- the tapes --------------------------------------------------------------------
  // Print the sounds, a few to a tape and one tape after another, so that
  // setting them up never holds the page up for long. The drums come first:
  // the song can start on them (and the voices), the keys joining as theirs
  // come back. Returns a promise for each.
  load() {
    const chords = Object.entries(CHORDS);
    const notes = [...new Set(PLUCK.flat().map((n) => n.m))];
    const arps = [...new Set(chords.flatMap(([, c]) => arpNotes(c)))];
    const tapes = async (list, n) => {
      for (let i = 0; i < list.length; i += n) await this.print(list.slice(i, i + n));
    };
    const kit = tapes(KIT, 5);
    const keys = kit.catch(() => {}).then(async () => {
      await tapes(notes.map((m) => [`pluck:${m}`, 0.42, pluck(m)]), 6);
      await tapes(chords.map(([k, c]) => [`stab:${k}`, 1.15, stab(c)]), 1);
      await tapes(chords.map(([k, c]) => [`pad:${k}`, BAR + 0.2, pad(c)]), 2);
      await tapes(arps.map((m) => [`arp:${m}`, 0.55, bell(m)]), 6);
    });
    return { kit, keys };
  }

  async print(list) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const rate = this.ctx.sampleRate;
    const gap = 0.03;
    const total = list.reduce((t, [, d]) => t + d + gap, 0);
    const tape = new OAC(2, Math.ceil(total * rate), rate);
    const kit = new Printer(tape, this.noise);
    const made = {};
    let t = 0;
    for (const [name, dur, play] of list) {
      // (each fades out by the end of its slot: nothing's cut off, and
      // nothing runs on into its neighbour)
      const g = tape.createGain();
      g.gain.setValueAtTime(1, t);
      g.gain.setValueAtTime(1, t + dur - 0.04);
      g.gain.linearRampToValueAtTime(0, t + dur);
      g.connect(tape.destination);
      play(kit, t, g, dur);
      made[name] = { at: t, dur };
      t += dur + gap;
    }
    const buf = await tape.startRendering();
    for (const k in made) made[k].buf = buf;
    Object.assign(this.slots, made);
  }

  // a printed sound, played (len: let go of after that long)
  hit(strip, slot, t, vol, len = 0) {
    const s = this.slots[slot];
    if (!s || this.mute[strip]) return;
    const src = this.ctx.createBufferSource();
    src.buffer = s.buf;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    let dur = s.dur;
    if (len && len + 0.12 < dur) {
      g.gain.setTargetAtTime(0, t + len, 0.03);
      dur = len + 0.12;
    }
    src.connect(g).connect(this.strips[strip]);
    src.start(t, s.at, dur);
  }

  // --- the voices -------------------------------------------------------------------
  // a note on one of the three standing voices: set its pitch (or slide to
  // it), and open its level for as long as the note lasts
  note(v, n, t, vol, up = 0, attack = 0.003, release = 0.012) {
    const f = hz(n.m + up);
    v.f.forEach((p, i) => {
      const to = v === this.lead && i === 2 ? f / 2 : f;
      if (n.slide) p.setTargetAtTime(to, t, 0.022);
      else p.setValueAtTime(to, t);
    });
    const len = STEP * (n.short ? Math.min(n.len * 0.55, 1.3) : n.len - 0.18);
    v.amp.setTargetAtTime(vol, t, attack);
    v.amp.setTargetAtTime(0, t + len, release);
    return len;
  }

  playBass(n, t) {
    if (this.mute.bass) return;
    const v = this.bass;
    const pop = n.m >= 47; // (the octave's popped: brighter, and gone)
    this.note(v, n, t, pop ? 0.8 : 1);
    const open = (pop ? 4200 : 3000) * (0.75 + 0.5 * this.drive);
    for (const c of v.cut) {
      c.setValueAtTime(open, t);
      c.setTargetAtTime(pop ? 700 : 480, t + 0.015, pop ? 0.055 : 0.095);
    }
  }

  playLead(n, t, talk) {
    if (this.mute.lead) return;
    const v = this.lead;
    const len = this.note(v, n, t, n.short ? 0.9 : 1, 0, 0.005, 0.02);
    // (a held note begins to waver)
    v.vib.setValueAtTime(0, t);
    if (len > STEP * 3) v.vib.setTargetAtTime(16, t + STEP * 2, 0.12);
    if (talk) {
      // each note a syllable: from a closed "w" out to a vowel
      const to = VOWELS[v.vowel++ % VOWELS.length];
      v.mouth.forEach((p, i) => {
        p.setValueAtTime([300, 640, 2200][i], t);
        p.setTargetAtTime(to[i], t + 0.01, n.short ? 0.022 : 0.05);
        if (!n.short) p.setTargetAtTime([330, 760, 2250][i], t + len * 0.7, 0.07);
      });
    } else {
      for (const c of v.cut) {
        c.setValueAtTime(5200, t);
        c.setTargetAtTime(2300, t + 0.01, 0.12);
      }
    }
  }

  playWhistle(n, t, vol, up) {
    if (this.mute.whistle) return;
    this.note(this.whistle, n, t, vol, up, 0.012, 0.03);
  }

  // The bomb: a whistle falling out of the sky over the last two beats before
  // the chorus lands on it.
  bomb(t) {
    if (this.mute.whistle) return;
    const { f, amp } = this.whistle;
    const dur = STEP * 8;
    for (const p of f) {
      p.setValueAtTime(2350, t);
      p.exponentialRampToValueAtTime(330, t + dur * 0.97);
    }
    amp.setTargetAtTime(1.5, t, 0.03);
    amp.setTargetAtTime(0, t + dur * 0.95, 0.015);
  }

  // --- playing ----------------------------------------------------------------------
  // From the top, at time t.
  play(t) {
    this.playing = true;
    this.section = this.bar = this.step = 0;
    this.at = t;
  }

  // Write out everything due before `until`. A step the clock has already
  // passed (the page was held up) is dropped, not played late: the beat goes
  // on where it would have been.
  tick(until) {
    if (!this.playing) return;
    const now = this.ctx.currentTime;
    while (this.at < until) {
      if (this.at >= now) this.playStep(SONG[this.section], this.bar, this.step, this.at + (this.step & 1 ? SWING : 0));
      this.at += STEP;
      if (++this.step < 16) continue;
      this.step = 0;
      if (++this.bar < SONG[this.section].bars) continue;
      this.bar = 0;
      this.section = (this.section + 1) % SONG.length;
    }
  }

  chordAt(S, bar, step) {
    const [a, b] = (S.chords[bar] ?? SONG[(SONG.indexOf(S) + 1) % SONG.length].chords[0]).split('/');
    return b && step >= 8 ? b : a;
  }

  playStep(S, bar, i, t) {
    const last = bar === S.bars - 1;
    if (i === 0 && bar === 0) {
      this.lead.synth.setValueAtTime(S.voice === 'talk' ? 0 : MIX.lead, t);
      this.lead.talk.setValueAtTime(S.voice === 'talk' ? MIX.talk : 0, t);
      if (S.crash) this.hit('crash', 'crash', t, 1);
      if (S.boom) this.hit('boom', 'boom', t, 1);
    }

    // drums (a build's last bar stops dead halfway: only the bomb falls)
    const stop = S.build && last;
    const B = stop ? BEAT.build : BEAT[S.beat];
    const F = S.fill && last && i >= 8 ? FILL : null;
    for (const k in B) {
      if (F && (k === 'clap' || k === 'ghost' || k === 'bell')) continue;
      const v = Number(B[k][i]) || 0;
      if (v) this.hit(k, k === 'ghost' ? 'snare' : k, t, (v / 9) * (k === 'kick' ? 1 : 0.92 + Math.random() * 0.12));
    }
    if (F) for (const k in F) if (Number(F[k][i])) this.hit(k, k, t, F[k][i] / 9);
    if (S.build && bar === S.bars - 2 && i === 0) this.hit('rise', 'rise', t, 1);
    if (stop && i === 8) this.bomb(t);
    if (Number(B.kick?.[i]) > 6) {
      for (const [g, to] of [[this.duck.gain, 0.32], [this.duckBass.gain, 0.6]]) {
        g.setTargetAtTime(to, t, 0.006);
        g.setTargetAtTime(1, t + 0.05, 0.075);
      }
    }

    // bass and tunes
    for (const n of S.bass?.[bar] ?? REST) if (n.at === i) this.playBass(n, t);
    for (const n of S.lead?.[bar] ?? REST) {
      if (n.at !== i) continue;
      this.playLead(n, t, S.voice === 'talk');
      if (S.double) this.playWhistle(n, t, 0.85, 12);
    }
    for (const n of S.whistle?.[bar] ?? REST) if (n.at === i) this.playWhistle(n, t, 1, S.up ?? 12);
    for (const n of S.pluck?.[bar] ?? REST) if (n.at === i) this.hit('pluck', `pluck:${n.m}`, t, 0.8 + 0.2 * ((i + bar) % 3 === 0));

    // chords (the keys stop with the drums)
    if (stop && i >= 8) return;
    const half = S.chords[bar].includes('/');
    for (const [at, len, vol, early] of STABS[S.stabs] ?? REST) {
      if (at !== i) continue;
      const c = early && !half ? this.chordAt(S, bar + 1, 0) : this.chordAt(S, bar, i);
      this.hit('stab', `stab:${c}`, t, vol, STEP * (len === 1 ? 1.25 : len * 0.95));
    }
    if (S.pad && (i === 0 || (half && i === 8))) this.hit('pad', `pad:${this.chordAt(S, bar, i)}`, t, S.pad, STEP * (half || stop ? 8 : 16));
    if (S.arp) {
      const c = arpNotes(CHORDS[this.chordAt(S, bar, i)]);
      const k = i % (2 * c.length - 2);
      this.hit('arp', `arp:${c[k < c.length ? k : 2 * c.length - 2 - k]}`, t, S.arp * (i % 4 === 0 ? 1 : i % 2 ? 0.55 : 0.75));
    }
  }

  // Open (a run) or shut (the title, a crash), and drive: 0..1, how fast it's
  // all going - the bass gets brighter, the shaker and bells come up.
  setOpen(open, drive, over = 0.35) {
    const t = this.ctx.currentTime;
    this.drive = drive;
    for (const f of this.doors) f.setTargetAtTime(open ? OPEN : SHUT, t, open ? over : over * 0.6);
    this.level.gain.setTargetAtTime(open ? 1 : 0.9, t, over);
    for (const g of [this.rush.gain, this.rushDuck.gain]) g.setTargetAtTime(0.45 + 0.55 * drive, t, 1);
  }
}

// --- the sounds ---------------------------------------------------------------------
// What's printed on the tapes: each a function of the printer, the time to
// play at, where to, and how long there is.
function arpNotes(chord) {
  return [...chord.slice(-4).map((m) => m + 12), chord[chord.length - 4] + 24];
}

class Printer {
  constructor(ctx, noise) {
    this.ctx = ctx;
    this.noiseBuf = noise;
  }

  // a gain with a quick attack to v and an exponential fall over dur
  env(to, t, v, dur, attack = 0.001) {
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(v, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + dur);
    g.connect(to);
    return g;
  }

  osc(to, type, f, t, dur, detune = 0) {
    const o = this.ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f, t);
    o.detune.value = detune;
    o.connect(to);
    o.start(t);
    o.stop(t + dur);
    return o;
  }

  filter(to, type, f, q = 0.7) {
    const b = this.ctx.createBiquadFilter();
    b.type = type;
    b.frequency.value = f;
    b.Q.value = q;
    b.connect(to);
    return b;
  }

  hiss(to, t, dur) {
    const s = this.ctx.createBufferSource();
    s.buffer = this.noiseBuf;
    s.loop = true;
    s.connect(to);
    s.start(t, Math.random() * 0.5);
    s.stop(t + dur);
  }

  pan(to, x) {
    if (!this.ctx.createStereoPanner) return to;
    const p = this.ctx.createStereoPanner();
    p.pan.value = x;
    p.connect(to);
    return p;
  }

  drive(to, k) {
    const w = this.ctx.createWaveShaper();
    const c = new Float32Array(1025);
    for (let i = 0; i < 1025; i++) c[i] = Math.tanh(((i - 512) / 512) * k) / Math.tanh(k);
    w.curve = c;
    w.oversample = '2x';
    w.connect(to);
    return w;
  }

  // the clang of cymbals: six squares that don't agree (a few of them upside
  // down: all starting the same way up, they'd click)
  metal(to, t, dur, base = 40) {
    const flip = this.ctx.createGain();
    flip.gain.value = -1;
    flip.connect(to);
    [2, 3, 4.16, 5.43, 6.79, 8.21].forEach((r, i) => this.osc(i & 1 ? flip : to, 'square', base * r, t, dur));
  }
}

const tom = (f) => (p, t, out) => {
  const o = p.osc(p.env(out, t, 0.85, 0.34), 'sine', f * 2.1, t, 0.4);
  o.frequency.exponentialRampToValueAtTime(f, t + 0.13);
  const b = p.osc(p.env(out, t, 0.16, 0.16), 'triangle', f * 3.2, t, 0.2);
  b.frequency.exponentialRampToValueAtTime(f * 1.5, t + 0.1);
  p.hiss(p.filter(p.env(out, t, 0.22, 0.09), 'bandpass', 1700, 0.7), t, 0.12);
};

const KIT = [
  ['kick', 0.36, (p, t, out) => {
    const d = p.drive(out, 1.8);
    const o = p.osc(p.env(d, t, 0.95, 0.3), 'sine', 190, t, 0.35);
    o.frequency.exponentialRampToValueAtTime(62, t + 0.045);
    o.frequency.exponentialRampToValueAtTime(45, t + 0.2);
    p.hiss(p.filter(p.env(out, t, 0.5, 0.014), 'highpass', 1800), t, 0.03);
    p.osc(p.env(d, t, 0.3, 0.03), 'triangle', 420, t, 0.05).frequency.exponentialRampToValueAtTime(120, t + 0.03);
  }],
  ['snare', 0.24, (p, t, out) => {
    p.osc(p.env(out, t, 0.5, 0.1), 'triangle', 235, t, 0.15).frequency.exponentialRampToValueAtTime(185, t + 0.05);
    p.hiss(p.filter(p.env(out, t, 0.7, 0.13), 'highpass', 1500), t, 0.2);
  }],
  // a snare and four hands a few milliseconds apart, in a room that's shut
  // on them (the gated clap of 1982)
  ['clap', 0.42, (p, t, out) => {
    p.osc(p.env(out, t, 0.5, 0.11), 'triangle', 230, t, 0.15).frequency.exponentialRampToValueAtTime(180, t + 0.05);
    p.hiss(p.filter(p.env(out, t, 0.32, 0.1), 'highpass', 3200), t, 0.15);
    for (const [at, v, d] of [[0, 0.8, 0.012], [0.011, 0.7, 0.012], [0.021, 0.8, 0.014], [0.032, 1, 0.2]]) {
      p.hiss(p.filter(p.env(out, t + at, v * 1.5, d), 'bandpass', 1350, 1.1), t + at, d + 0.02);
    }
    const room = p.ctx.createGain();
    room.gain.setValueAtTime(0, t);
    room.gain.linearRampToValueAtTime(0.26, t + 0.04);
    room.gain.linearRampToValueAtTime(0.18, t + 0.19);
    room.gain.linearRampToValueAtTime(0, t + 0.23);
    room.connect(out);
    p.hiss(p.filter(room, 'bandpass', 2400, 0.4), t, 0.3);
  }],
  ['hat', 0.1, (p, t, out) => {
    const hp = p.filter(p.env(out, t, 0.3, 0.07, 0.003), 'highpass', 7600, 0.7);
    p.metal(hp, t, 0.09);
    p.hiss(hp, t, 0.09);
  }],
  ['open', 0.34, (p, t, out) => {
    const hp = p.filter(p.env(out, t, 0.3, 0.3, 0.004), 'highpass', 7000, 0.7);
    p.metal(hp, t, 0.32);
    p.hiss(hp, t, 0.32);
  }],
  ['tamb', 0.14, (p, t, out) => {
    const bp = p.filter(p.env(out, t, 1, 0.075, 0.006), 'bandpass', 9000, 1.2);
    p.hiss(bp, t, 0.12);
    p.metal(p.filter(p.env(out, t, 0.12, 0.09), 'highpass', 8200), t, 0.12, 61);
  }],
  // (tuned: B and the F# over it)
  ['bell', 0.3, (p, t, out) => {
    const bp = p.filter(p.env(out, t, 0.9, 0.2), 'bandpass', 1150, 0.9);
    p.osc(bp, 'square', hz(71), t, 0.28);
    p.osc(bp, 'square', hz(78), t, 0.28);
  }],
  ['tomH', 0.45, tom(165)],
  ['tomM', 0.45, tom(123)],
  ['tomL', 0.45, tom(82)],
  ['crash', 1.7, (p, t, out) => {
    const hp = p.filter(p.env(out, t, 0.6, 1.5, 0.002), 'highpass', 4200, 0.5);
    p.hiss(hp, t, 1.68);
    p.metal(p.filter(p.env(out, t, 0.16, 0.9), 'highpass', 5200), t, 1.1, 57);
  }],
  ['boom', 1.1, (p, t, out) => {
    const d = p.drive(out, 2.2);
    p.osc(p.env(d, t, 0.8, 0.95, 0.004), 'sine', 105, t, 1.08).frequency.exponentialRampToValueAtTime(34, t + 0.5);
    p.hiss(p.filter(p.env(out, t, 0.6, 0.4), 'lowpass', 520), t, 0.5);
  }],
  ['rise', BAR * 1.5, (p, t, out, dur) => {
    const g = p.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(1, t + dur - 0.06);
    g.connect(out);
    const b = p.filter(g, 'bandpass', 500, 1.6);
    b.frequency.setValueAtTime(500, t);
    b.frequency.exponentialRampToValueAtTime(7500, t + dur);
    p.hiss(b, t, dur);
  }],
];

// the electric piano (a sine bent by another, a glint of tine on top) with a
// little synth brass behind it
const stab = (chord) => (p, t, out, dur) => {
  chord.forEach((m, i) => {
    const f = hz(m);
    const side = p.pan(out, ((i / (chord.length - 1)) * 2 - 1) * 0.5);
    const g = p.env(side, t, 0.24, 1.05, 0.002);
    const c = p.osc(g, 'sine', f, t, dur);
    const idx = p.env(c.frequency, t, f * 2.6, 0.42, 0.001);
    p.osc(idx, 'sine', f, t, dur);
    const c2 = p.osc(p.env(side, t, 0.07, 0.5, 0.001), 'sine', f * 2, t, dur);
    p.osc(p.env(c2.frequency, t, f * 3, 0.09), 'sine', f * 7, t, 0.15);
    const lp = p.filter(p.env(side, t, 0.1, 0.7, 0.006), 'lowpass', 1400, 1.4);
    lp.frequency.setValueAtTime(1300, t);
    lp.frequency.linearRampToValueAtTime(4200, t + 0.03);
    lp.frequency.exponentialRampToValueAtTime(900, t + 0.4);
    p.osc(lp, 'sawtooth', f, t, dur, -9);
    p.osc(lp, 'sawtooth', f, t, dur, 9);
  });
};

// string machine: saws a little out of tune with each other, all across the
// stereo
const pad = (chord) => (p, t, out, dur) => {
  const g = p.ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.16, t + 0.09);
  g.connect(out);
  const lp = p.filter(p.filter(g, 'highpass', 420), 'lowpass', 3600, 0.4);
  const L = p.pan(lp, -0.8), R = p.pan(lp, 0.8);
  for (const m of chord) {
    p.osc(L, 'sawtooth', hz(m + 12), t, dur, -10);
    p.osc(R, 'sawtooth', hz(m + 12), t, dur, 10);
    p.osc(lp, 'sawtooth', hz(m), t, dur, 3);
  }
};

// the clavinet: a nasal pulse, bitten off
const pluck = (m) => (p, t, out) => {
  const f = hz(m);
  const e = p.env(out, t, 0.5, 0.38, 0.0015);
  const lp = p.filter(p.filter(e, 'highpass', 260), 'lowpass', 5000, 3);
  lp.frequency.setValueAtTime(5200, t);
  lp.frequency.exponentialRampToValueAtTime(900, t + 0.14);
  p.osc(lp, 'square', f, t, 0.41);
  p.osc(lp, 'sawtooth', f * 2, t, 0.41, 5);
};

const bell = (m) => (p, t, out) => {
  const f = hz(m);
  const c = p.osc(p.env(out, t, 0.5, 0.48, 0.002), 'sine', f, t, 0.54);
  p.osc(p.env(c.frequency, t, f * 1.6, 0.14), 'sine', f * 3, t, 0.3);
};
