// Two original demo tracks, synthesised from scratch in the worker so the app
// can be tried without hunting for files. They're deliberately different:
//
//   A — 124 BPM, A minor (Am F Dm E):   offbeat bass, chord stabs, 16th arp.
//   B — 128 BPM, C♯ minor (C♯m A F♯m G♯): rolling bass, wide pad, plucked lead.
//
// C♯ minor (12A) is not Camelot-compatible with A minor (8A), so the demo also
// shows off key matching: shifting B up a semitone lands on D minor (7A).

import { Biquad, limit } from './filters';
import { mulberry32 } from './nmf';

export interface DemoTrack {
  name: string;
  channels: Float32Array[];
  sampleRate: number;
  /**
   * The individual instrument buses (for evaluating separation), through the
   * same master filter and gain as the mix (no limiter), so they sum to it exactly.
   */
  stems?: Record<string, Float32Array[]>;
}

const mtof = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

class Canvas {
  L: Float32Array;
  R: Float32Array;
  constructor(public sr: number, seconds: number) {
    this.L = new Float32Array(Math.ceil(seconds * sr));
    this.R = new Float32Array(Math.ceil(seconds * sr));
  }
  add(i: number, l: number, r: number) {
    if (i >= 0 && i < this.L.length) {
      this.L[i] += l;
      this.R[i] += r;
    }
  }
}

function blep(t: number, dt: number): number {
  if (t < dt) {
    t /= dt;
    return t + t - t * t - 1;
  }
  if (t > 1 - dt) {
    t = (t - 1) / dt;
    return t * t + t + t + 1;
  }
  return 0;
}

function kick(c: Canvas, at: number, gain = 1) {
  const sr = c.sr;
  const n = Math.floor(0.4 * sr);
  let ph = 0;
  const s0 = Math.round(at * sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 46 + 120 * Math.exp(-t / 0.028) + 40 * Math.exp(-t / 0.004);
    ph += f / sr;
    const amp = Math.exp(-t / 0.2) * Math.min(1, t / 0.0008);
    const v = Math.tanh(1.8 * Math.sin(2 * Math.PI * ph) * amp) * 0.9 * gain;
    c.add(s0 + i, v, v);
  }
}

function noiseHit(c: Canvas, at: number, rng: () => number, opt: { decay: number; hp: number; lp: number; gain: number; pan?: number; bursts?: number }) {
  const sr = c.sr;
  const hp = new Biquad();
  const lp = new Biquad();
  hp.set('highpass', opt.hp, 0.8, sr);
  lp.set('lowpass', opt.lp, 0.7, sr);
  const n = Math.floor((opt.decay * 7 + 0.03) * sr);
  const s0 = Math.round(at * sr);
  const pan = opt.pan ?? 0;
  const gl = opt.gain * Math.cos((Math.PI / 4) * (1 + pan));
  const gr = opt.gain * Math.sin((Math.PI / 4) * (1 + pan));
  const bursts = opt.bursts ?? 1;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let env = Math.exp(-t / opt.decay);
    if (bursts > 1) {
      const gap = 0.011;
      const k = Math.floor(t / gap);
      if (k < bursts - 1) env = Math.exp(-(t - k * gap) / 0.004);
      else env = Math.exp(-(t - (bursts - 1) * gap) / opt.decay);
    }
    const v = lp.process(hp.process(rng() * 2 - 1)) * env * Math.min(1, t / 0.0005);
    c.add(s0 + i, v * gl, v * gr);
  }
}

interface SawOpts {
  detune: number[];
  pan: number[];
  cutoff: number;
  envAmt: number;
  envDecay: number;
  attack: number;
  release: number;
  gain: number;
  q?: number;
  sub?: number;
}

function sawNote(c: Canvas, at: number, dur: number, midi: number, o: SawOpts) {
  const sr = c.sr;
  const s0 = Math.round(at * sr);
  const n = Math.floor((dur + o.release) * sr);
  const f0 = mtof(midi);
  const voices = o.detune.map((d, k) => ({ f: f0 * Math.pow(2, d / 1200), ph: (k * 0.37) % 1, pan: o.pan[k] ?? 0 }));
  const fl = new Biquad();
  const fr = new Biquad();
  let subPh = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    if (i % 32 === 0) {
      const fc = o.cutoff + o.envAmt * Math.exp(-t / o.envDecay);
      fl.set('lowpass', fc, o.q ?? 0.9, sr);
      fr.set('lowpass', fc, o.q ?? 0.9, sr);
    }
    const a = Math.min(1, t / o.attack);
    const r = t > dur ? Math.max(0, 1 - (t - dur) / o.release) : 1;
    const amp = a * r * o.gain;
    let l = 0;
    let rr = 0;
    for (const v of voices) {
      const dt = v.f / sr;
      v.ph += dt;
      if (v.ph >= 1) v.ph -= 1;
      const s = 2 * v.ph - 1 - blep(v.ph, dt);
      l += s * (0.5 - 0.5 * v.pan);
      rr += s * (0.5 + 0.5 * v.pan);
    }
    if (o.sub) {
      subPh += f0 / 2 / sr;
      const s = Math.sin(2 * Math.PI * subPh) * o.sub;
      l += s;
      rr += s;
    }
    c.add(s0 + i, fl.process(l) * amp, fr.process(rr) * amp);
  }
}

/** Stereo feedback delay (ping-pong), in place. */
function pingPong(c: Canvas, delaySec: number, feedback: number, wet: number) {
  const d = Math.round(delaySec * c.sr);
  const n = c.L.length;
  const bl = new Float32Array(n);
  const br = new Float32Array(n);
  const damp = new Biquad();
  damp.set('lowpass', 4500, 0.7, c.sr);
  for (let i = 0; i < n; i++) {
    const inL = c.L[i];
    const inR = c.R[i];
    const fbL = i >= d ? br[i - d] : 0;
    const fbR = i >= d ? bl[i - d] : 0;
    bl[i] = damp.process(0.5 * (inL + inR) + fbL * feedback);
    br[i] = fbR * feedback;
    c.L[i] = inL + wet * bl[i];
    c.R[i] = inR + wet * br[i];
  }
}

function sum(target: Canvas, src: Canvas, gain = 1) {
  for (let i = 0; i < target.L.length; i++) {
    target.L[i] += src.L[i] * gain;
    target.R[i] += src.R[i] * gain;
  }
}

/** Gentle glue: sidechain-style ducking of a bus under the kick (classic house pump). */
function duck(c: Canvas, kicks: number[], depth: number, release: number) {
  const sr = c.sr;
  const env = new Float32Array(c.L.length).fill(1);
  for (const k of kicks) {
    const s0 = Math.round(k * sr);
    const n = Math.floor(release * 3 * sr);
    for (let i = 0; i < n && s0 + i < env.length; i++) {
      const t = i / sr;
      const g = 1 - depth * Math.exp(-t / release) * Math.min(1, t / 0.004 + 0.4);
      env[s0 + i] = Math.min(env[s0 + i], g);
    }
  }
  for (let i = 0; i < env.length; i++) {
    c.L[i] *= env[i];
    c.R[i] *= env[i];
  }
}

interface Section {
  kick?: boolean;
  clap?: boolean;
  hats?: boolean;
  bass?: boolean;
  chords?: boolean;
  lead?: boolean;
}

function arrangement(bars: number, map: [number, Section][]): Section[] {
  const out: Section[] = [];
  for (let b = 0; b < bars; b++) {
    let s: Section = {};
    for (const [from, sec] of map) if (b >= from) s = sec;
    out.push(s);
  }
  return out;
}

function master(mix: Canvas, limiter = true, stems?: Record<string, Float32Array[]>): Float32Array[] {
  // Gentle tilt: trim sub rumble. Linear, so stems get the identical filter.
  const tilt = (ch: Float32Array) => {
    const hp = new Biquad();
    hp.set('highpass', 28, 0.7, mix.sr);
    for (let i = 0; i < ch.length; i++) ch[i] = hp.process(ch[i]);
  };
  tilt(mix.L);
  tilt(mix.R);
  let peak = 0;
  for (let i = 0; i < mix.L.length; i++) peak = Math.max(peak, Math.abs(mix.L[i]), Math.abs(mix.R[i]));
  const g = peak > 0 ? (limiter ? 1.6 : 0.95) / peak : 1;
  for (let i = 0; i < mix.L.length; i++) {
    mix.L[i] *= g;
    mix.R[i] *= g;
  }
  if (stems)
    for (const st of Object.values(stems))
      for (const ch of st) {
        tilt(ch);
        for (let i = 0; i < ch.length; i++) ch[i] *= g;
      }
  if (limiter) limit([mix.L, mix.R], mix.sr, -1, 3, 80);
  return [mix.L, mix.R];
}

export function demoA(sr: number, withStems = false): DemoTrack {
  const bpm = 124;
  const bars = 48;
  const beat = 60 / bpm;
  const bar = beat * 4;
  const step = beat / 4;
  const offset = 0.21;
  const total = offset + bars * bar + 1.5;
  const rng = mulberry32(1234);
  const kicksC = new Canvas(sr, total);
  const claps = new Canvas(sr, total);
  const hats = new Canvas(sr, total);
  const bass = new Canvas(sr, total);
  const keys = new Canvas(sr, total);
  const arp = new Canvas(sr, total);
  const kicks: number[] = [];

  const prog = [
    { root: 33, chord: [57, 60, 64, 69] }, // Am
    { root: 29, chord: [57, 60, 65, 69] }, // F
    { root: 38, chord: [57, 62, 65, 69] }, // Dm
    { root: 40, chord: [56, 59, 64, 68] }, // E (harmonic-minor V)
  ];
  const sections = arrangement(bars, [
    [0, { kick: true, hats: true }],
    [8, { kick: true, hats: true, clap: true, bass: true }],
    [16, { kick: true, hats: true, clap: true, bass: true, chords: true, lead: true }],
    [32, { chords: true, lead: true, hats: true }],
    [40, { kick: true, hats: true, clap: true, bass: true, chords: true, lead: true }],
  ]);

  for (let b = 0; b < bars; b++) {
    const s = sections[b];
    const t0 = offset + b * bar;
    const { root, chord } = prog[b % 4];
    for (let q = 0; q < 16; q++) {
      const t = t0 + q * step;
      if (s.kick && q % 4 === 0) {
        kick(kicksC, t);
        kicks.push(t);
      }
      if (s.clap && (q === 4 || q === 12)) noiseHit(claps, t, rng, { decay: 0.09, hp: 900, lp: 5200, gain: 0.55, bursts: 3 });
      if (s.hats && q % 4 === 2) noiseHit(hats, t, rng, { decay: 0.06, hp: 7500, lp: 16000, gain: 0.32, pan: 0.25 });
      if (s.hats && q % 2 === 1 && b % 2 === 1) noiseHit(hats, t, rng, { decay: 0.018, hp: 9000, lp: 17000, gain: 0.14, pan: -0.3 });
      if (s.bass && q % 4 === 2)
        sawNote(bass, t, step * 1.6, root + 12, { detune: [0], pan: [0], cutoff: 260, envAmt: 1400, envDecay: 0.07, attack: 0.004, release: 0.05, gain: 0.42, q: 1.4, sub: 0.6 });
      if (s.chords && [0, 3, 6, 10, 14].includes(q))
        for (const m of chord)
          sawNote(keys, t, step * (q === 14 ? 2 : 1.2), m, { detune: [-14, 0, 13], pan: [-0.8, 0, 0.8], cutoff: 700, envAmt: 3800, envDecay: 0.09, attack: 0.003, release: 0.12, gain: 0.07 });
      if (s.lead) {
        const tones = [chord[0] + 12, chord[1] + 12, chord[2] + 12, chord[3] + 12, chord[2] + 12, chord[1] + 12];
        const m = tones[(q + b * 3) % tones.length] + (q % 8 === 7 ? 12 : 0);
        sawNote(arp, t, step * 0.6, m, { detune: [-6, 6], pan: [-0.3, 0.3], cutoff: 900, envAmt: 5200, envDecay: 0.05, attack: 0.002, release: 0.06, gain: 0.08 });
      }
    }
  }
  pingPong(arp, step * 3, 0.38, 0.45);
  pingPong(keys, step * 3, 0.25, 0.25);
  duck(bass, kicks, 0.7, 0.09);
  duck(keys, kicks, 0.55, 0.12);
  duck(arp, kicks, 0.35, 0.1);
  const mix = new Canvas(sr, total);
  sum(mix, kicksC, 1);
  sum(mix, claps, 1);
  sum(mix, hats, 1);
  sum(mix, bass, 1);
  sum(mix, keys, 1);
  sum(mix, arp, 1);
  const stems = withStems ? { kick: [kicksC.L, kicksC.R], clap: [claps.L, claps.R], hats: [hats.L, hats.R], bass: [bass.L, bass.R], chords: [keys.L, keys.R], arp: [arp.L, arp.R] } : undefined;
  return { name: 'Demo A · Glasswork', channels: master(mix, !withStems, stems), sampleRate: sr, stems };
}

export function demoB(sr: number, withStems = false): DemoTrack {
  const bpm = 128;
  const bars = 48;
  const beat = 60 / bpm;
  const bar = beat * 4;
  const step = beat / 4;
  const offset = 0.48;
  const total = offset + bars * bar + 1.5;
  const rng = mulberry32(98765);
  const kicksC = new Canvas(sr, total);
  const claps = new Canvas(sr, total);
  const hats = new Canvas(sr, total);
  const bass = new Canvas(sr, total);
  const pad = new Canvas(sr, total);
  const lead = new Canvas(sr, total);
  const kicks: number[] = [];

  const prog = [
    { root: 37, chord: [61, 64, 68, 73] }, // C♯m
    { root: 33, chord: [61, 64, 69, 73] }, // A
    { root: 42, chord: [61, 66, 69, 73] }, // F♯m
    { root: 44, chord: [60, 63, 68, 72] }, // G♯ (harmonic-minor V)
  ];
  const melody = [3, 2, 1, 2, 0, 1, 2, 1]; // indices into the current chord's tones
  const sections = arrangement(bars, [
    [0, { kick: true, hats: true, clap: true }],
    [8, { kick: true, hats: true, clap: true, bass: true }],
    [16, { kick: true, hats: true, clap: true, bass: true, chords: true, lead: true }],
    [32, { chords: true, lead: true }],
    [40, { kick: true, hats: true, clap: true, bass: true, chords: true, lead: true }],
  ]);

  for (let b = 0; b < bars; b++) {
    const s = sections[b];
    const t0 = offset + b * bar;
    const { root, chord } = prog[b % 4];
    if (s.chords)
      for (const m of chord)
        sawNote(pad, t0, bar * 0.98, m, { detune: [-18, -6, 7, 19], pan: [-1, -0.4, 0.4, 1], cutoff: 1100, envAmt: 900, envDecay: 0.6, attack: 0.06, release: 0.25, gain: 0.045 });
    for (let q = 0; q < 16; q++) {
      const t = t0 + q * step;
      if (s.kick && q % 4 === 0) {
        kick(kicksC, t, 1);
        kicks.push(t);
      }
      if (s.clap && (q === 4 || q === 12)) noiseHit(claps, t, rng, { decay: 0.12, hp: 1100, lp: 6000, gain: 0.5, bursts: 4 });
      if (s.hats) {
        const accent = q % 4 === 2 ? 1 : q % 2 === 1 ? 0.55 : 0.35;
        noiseHit(hats, t, rng, { decay: q % 4 === 2 ? 0.1 : 0.022, hp: 8000, lp: 18000, gain: 0.22 * accent, pan: q % 2 ? 0.35 : -0.2 });
      }
      if (s.bass && q % 4 !== 0)
        sawNote(bass, t, step * 0.8, root, { detune: [0, 9], pan: [0, 0], cutoff: 180, envAmt: 900, envDecay: 0.05, attack: 0.003, release: 0.03, gain: 0.3, q: 1.2, sub: 0.55 });
      if (s.lead && q % 2 === 0 && (q !== 8 || b % 2 === 0)) {
        const m = chord[melody[(q / 2 + b) % melody.length]] + 12;
        sawNote(lead, t, step * 0.9, m, { detune: [-4, 4], pan: [-0.2, 0.2], cutoff: 1200, envAmt: 4500, envDecay: 0.08, attack: 0.002, release: 0.1, gain: 0.075 });
      }
    }
  }
  pingPong(lead, step * 3, 0.42, 0.5);
  pingPong(pad, beat * 0.75, 0.3, 0.3);
  duck(bass, kicks, 0.6, 0.08);
  duck(pad, kicks, 0.65, 0.16);
  duck(lead, kicks, 0.3, 0.1);
  const mix = new Canvas(sr, total);
  sum(mix, kicksC, 1);
  sum(mix, claps, 1);
  sum(mix, hats, 1);
  sum(mix, bass, 1);
  sum(mix, pad, 1);
  sum(mix, lead, 1);
  const stems = withStems ? { kick: [kicksC.L, kicksC.R], clap: [claps.L, claps.R], hats: [hats.L, hats.R], bass: [bass.L, bass.R], pad: [pad.L, pad.R], lead: [lead.L, lead.R] } : undefined;
  return { name: 'Demo B · Undertow', channels: master(mix, !withStems, stems), sampleRate: sr, stems };
}
