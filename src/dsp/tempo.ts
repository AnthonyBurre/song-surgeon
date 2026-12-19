// Beat grid analysis: tempo to a hundredth of a BPM, beat phase, and downbeat.
//
// 1. Onset strength: log-compressed spectral flux (plus a low and a mid band).
// 2. Coarse tempo: autocorrelation of the onset curve with a log-tempo prior,
//    refined to a fractional lag by parabolic interpolation.
// 3. Fine tempo: fold the onset curve onto the beat cycle for candidate tempi
//    in ±1.5 % around the coarse estimate (0.01 BPM steps) and keep the tempo
//    whose folded histogram is sharpest. Over a whole track this pins tempo far
//    tighter than any single lag can, which matters: a 0.2 % tempo error drifts
//    a full 16th note over 16 bars.
// 4. Integer snap: produced music sits on whole BPMs; take the nearest integer
//    when it fits essentially as well.
// 5. Phase: the peak of the folded histogram.
// 6. Downbeat: of the four beat positions, the one where harmony changes most,
//    where the backbeat (claps on 2 & 4) implies, and where low-end hits land.

import { stft, magnitude } from './stft';
import { chromagram } from './key';

export interface Grid {
  bpm: number;
  /** Time of the first downbeat, in [0, barLength). */
  downbeat: number;
  beatsPerBar: number;
  /** 0..1 — how clearly the beat stood out. */
  confidence: number;
}

export function beatLength(g: Pick<Grid, 'bpm'>): number {
  return 60 / g.bpm;
}

export function barLength(g: Pick<Grid, 'bpm' | 'beatsPerBar'>): number {
  return (g.beatsPerBar * 60) / g.bpm;
}

export function barTime(g: Grid, bar: number): number {
  return g.downbeat + bar * barLength(g);
}

const MIN_BPM = 70;
const MAX_BPM = 190;
const PRIOR_BPM = 122;
const PRIOR_OCT = 0.8;
const PHASE_BINS = 96;

export interface OnsetCurves {
  all: Float32Array;
  /** Sub-bass energy (< 120 Hz) per frame — kicks are the loudest low hits. */
  sub: Float32Array;
  low: Float32Array;
  mid: Float32Array;
  frameRate: number;
  /** Seconds from a frame index to the onset time it represents. */
  latency: number;
  hop: number;
}

export function onsetCurves(signal: Float32Array, sampleRate: number): OnsetCurves {
  const fftSize = 1024;
  const hop = Math.max(64, Math.round(sampleRate / 172.265625));
  const s = stft(signal, fftSize, hop);
  const mag = magnitude(s);
  const { frames, bins } = s;
  const binHz = sampleRate / fftSize;
  const lowTop = Math.ceil(150 / binHz);
  const midLo = Math.floor(1000 / binHz);
  const midHi = Math.ceil(5000 / binHz);
  const all = new Float32Array(frames);
  const low = new Float32Array(frames);
  const mid = new Float32Array(frames);
  const sub = new Float32Array(frames);
  const subTop = Math.ceil(120 / binHz);
  const prev = new Float32Array(bins);
  for (let t = 0; t < frames; t++) {
    const row = t * bins;
    let fa = 0;
    let fl = 0;
    let fm = 0;
    let e = 0;
    for (let b = 1; b <= subTop; b++) e += mag[row + b] * mag[row + b];
    sub[t] = e;
    for (let b = 1; b < bins; b++) {
      const v = Math.log1p(20 * mag[row + b]);
      const d = v - prev[b];
      prev[b] = v;
      if (t === 0 || d <= 0) continue;
      fa += d;
      if (b <= lowTop) fl += d;
      if (b >= midLo && b <= midHi) fm += d;
    }
    all[t] = fa;
    low[t] = fl;
    mid[t] = fm;
  }
  const frameRate = sampleRate / hop;
  for (const c of [all, low, mid]) highpass(c, Math.round(frameRate * 0.4));
  // Measured on synthetic material with known onsets: a flux peak lands about
  // 0.58 windows after the frame start (log compression reacts early).
  return { all, sub, low, mid, frameRate, latency: (fftSize * 0.58) / sampleRate, hop };
}

/** Subtract a centred moving average and half-wave rectify. */
function highpass(c: Float32Array, win: number): void {
  const n = c.length;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + c[i];
  const h = win >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - h);
    const b = Math.min(n, i + h + 1);
    const v = c[i] - (prefix[b] - prefix[a]) / (b - a);
    out[i] = v > 0 ? v : 0;
  }
  c.set(out);
}

function coarseTempo(env: Float32Array, frameRate: number): { bpm: number; strength: number } {
  const minLag = Math.floor((frameRate * 60) / MAX_BPM);
  const maxLag = Math.ceil((frameRate * 60) / MIN_BPM);
  const n = env.length;
  let e0 = 0;
  for (let t = 0; t < n; t++) e0 += env[t] * env[t];
  e0 = e0 || 1;
  const ac = new Float32Array(2 * maxLag + 2);
  for (let lag = minLag; lag < ac.length; lag++) {
    let s = 0;
    for (let t = lag; t < n; t++) s += env[t] * env[t - lag];
    ac[lag] = s / e0;
  }
  let best = minLag;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (frameRate * 60) / lag;
    const oct = Math.log2(bpm / PRIOR_BPM);
    const prior = Math.exp(-0.5 * (oct / PRIOR_OCT) ** 2);
    // Reward lags whose double is also periodic (bars are made of beats).
    const score = (ac[lag] + 0.5 * ac[2 * lag]) * prior;
    if (score > bestScore) {
      bestScore = score;
      best = lag;
    }
  }
  const y0 = ac[best - 1] ?? ac[best];
  const y1 = ac[best];
  const y2 = ac[best + 1] ?? ac[best];
  const den = y0 - 2 * y1 + y2;
  const delta = den !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
  return { bpm: (frameRate * 60) / (best + delta), strength: Math.max(0, Math.min(1, y1)) };
}

/** Fold the onset curve onto one beat cycle at `bpm`; returns the circular histogram. */
function foldPhase(env: Float32Array, frameRate: number, bpm: number): Float32Array {
  const hist = new Float32Array(PHASE_BINS);
  const beatsPerFrame = bpm / 60 / frameRate;
  for (let t = 0; t < env.length; t++) {
    const v = env[t];
    if (v === 0) continue;
    const p = t * beatsPerFrame;
    const bin = Math.floor((p - Math.floor(p)) * PHASE_BINS) % PHASE_BINS;
    hist[bin] += v;
  }
  // Circular smoothing over ±2 bins (~±4 % of a beat).
  const sm = new Float32Array(PHASE_BINS);
  for (let i = 0; i < PHASE_BINS; i++) {
    let s = 0;
    for (let d = -2; d <= 2; d++) s += hist[(i + d + PHASE_BINS) % PHASE_BINS] * (3 - Math.abs(d));
    sm[i] = s;
  }
  return sm;
}

function sharpness(hist: Float32Array): { score: number; peak: number } {
  let max = 0;
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < hist.length; i++) {
    sum += hist[i];
    if (hist[i] > max) {
      max = hist[i];
      peak = i;
    }
  }
  return { score: sum > 0 ? max / sum : 0, peak };
}

function refineTempo(env: Float32Array, frameRate: number, bpm0: number): { bpm: number; score: number } {
  let best = bpm0;
  let bestScore = -Infinity;
  const lo = bpm0 * 0.985;
  const hi = bpm0 * 1.015;
  for (let bpm = lo; bpm <= hi; bpm += 0.01) {
    const { score } = sharpness(foldPhase(env, frameRate, bpm));
    if (score > bestScore) {
      bestScore = score;
      best = bpm;
    }
  }
  // Second pass at 0.001 BPM around the winner.
  for (let bpm = best - 0.012; bpm <= best + 0.012; bpm += 0.001) {
    const { score } = sharpness(foldPhase(env, frameRate, bpm));
    if (score > bestScore) {
      bestScore = score;
      best = bpm;
    }
  }
  const rounded = Math.round(best);
  if (Math.abs(best - rounded) < 0.12) {
    const { score } = sharpness(foldPhase(env, frameRate, rounded));
    if (score >= bestScore * 0.97) return { bpm: rounded, score };
  }
  return { bpm: Math.round(best * 1000) / 1000, score: bestScore };
}

function phaseOf(env: Float32Array, frameRate: number, bpm: number): number {
  const hist = foldPhase(env, frameRate, bpm);
  const { peak } = sharpness(hist);
  const y0 = hist[(peak - 1 + PHASE_BINS) % PHASE_BINS];
  const y1 = hist[peak];
  const y2 = hist[(peak + 1) % PHASE_BINS];
  const den = y0 - 2 * y1 + y2;
  const delta = den !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
  return ((peak + delta + 0.5) / PHASE_BINS) % 1; // fraction of a beat
}

function sampleAt(c: Float32Array, frame: number, radius: number): number {
  let m = 0;
  const a = Math.max(0, Math.floor(frame - radius));
  const b = Math.min(c.length - 1, Math.ceil(frame + radius));
  for (let i = a; i <= b; i++) if (c[i] > m) m = c[i];
  return m;
}

function zscore(v: number[]): number[] {
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length) || 1;
  return v.map((x) => (x - m) / sd);
}

/** Pick which of the beatsPerBar beat positions is the downbeat. */
function downbeatSlot(
  signal: Float32Array,
  sampleRate: number,
  curves: OnsetCurves,
  firstBeat: number,
  beat: number,
  beatsPerBar: number,
): number {
  const { low, mid, frameRate, latency } = curves;
  const nBeats = Math.floor((signal.length / sampleRate - firstBeat) / beat);
  if (nBeats < beatsPerBar * 2) return 0;

  // Per-beat chroma for harmonic-change detection.
  const fftSize = sampleRate > 60000 ? 8192 : 4096;
  const hop = fftSize / 2;
  const s = stft(signal, fftSize, hop);
  const ch = chromagram(magnitude(s), s.frames, s.bins, sampleRate, fftSize, 50, 2000);
  const beatChroma: Float32Array[] = [];
  for (let k = 0; k < nBeats; k++) {
    const t0 = firstBeat + k * beat;
    const a = Math.max(0, Math.floor((t0 * sampleRate) / hop));
    const b = Math.min(s.frames - 1, Math.floor(((t0 + beat) * sampleRate - fftSize) / hop));
    const v = new Float32Array(12);
    for (let f = a; f <= b; f++) for (let i = 0; i < 12; i++) v[i] += ch[f * 12 + i];
    beatChroma.push(v);
  }
  const change = beatChroma.map((v, k) => {
    if (k === 0) return 0;
    const u = beatChroma[k - 1];
    let dot = 0;
    let nu = 0;
    let nv = 0;
    for (let i = 0; i < 12; i++) {
      dot += u[i] * v[i];
      nu += u[i] * u[i];
      nv += v[i] * v[i];
    }
    const d = Math.sqrt(nu * nv);
    return d > 0 ? 1 - dot / d : 0;
  });

  const H = new Array(beatsPerBar).fill(0);
  const M = new Array(beatsPerBar).fill(0);
  const L = new Array(beatsPerBar).fill(0);
  const C = new Array(beatsPerBar).fill(0);
  for (let k = 0; k < nBeats; k++) {
    const slot = k % beatsPerBar;
    const frame = ((firstBeat + k * beat - latency) * frameRate);
    H[slot] += change[k];
    M[slot] += sampleAt(mid, frame, 3);
    L[slot] += sampleAt(low, frame, 3);
    C[slot] += 1;
  }
  for (let i = 0; i < beatsPerBar; i++) {
    H[i] /= C[i] || 1;
    M[i] /= C[i] || 1;
    L[i] /= C[i] || 1;
  }
  const backbeat = Array.from({ length: beatsPerBar }, (_, s0) => {
    if (beatsPerBar !== 4) return 0;
    return M[(s0 + 1) % 4] + M[(s0 + 3) % 4] - M[s0] - M[(s0 + 2) % 4];
  });
  const h = zscore(H);
  const b = zscore(backbeat);
  const l = zscore(L);
  let best = 0;
  let bestScore = -Infinity;
  for (let s0 = 0; s0 < beatsPerBar; s0++) {
    const score = 1.0 * h[s0] + 0.6 * b[s0] + 0.35 * l[s0];
    if (score > bestScore) {
      bestScore = score;
      best = s0;
    }
  }
  return best;
}

/** Evidence that beats sit at `phase` (fraction of a beat): peak sub-bass level just after. */
function halfBeatScore(c: OnsetCurves, bpm: number, phase: number): number {
  const beatFrames = (60 / bpm) * c.frameRate;
  const look = Math.max(1, Math.round(0.06 * c.frameRate));
  const lat = c.latency * c.frameRate;
  let sub = 0;
  let n = 0;
  for (let f = phase * beatFrames - lat; f < c.sub.length - look; f += beatFrames) {
    if (f < 0) continue;
    const i0 = Math.round(f);
    let m = 0;
    for (let i = i0; i < i0 + look; i++) if (c.sub[i] > m) m = c.sub[i];
    sub += m;
    n++;
  }
  return n ? sub / n : 0;
}

/** all / mean(all) + w · low / mean(low) */
function blend(all: Float32Array, low: Float32Array, w: number): Float32Array {
  let ma = 0;
  let ml = 0;
  for (let i = 0; i < all.length; i++) {
    ma += all[i];
    ml += low[i];
  }
  ma = ma / all.length || 1;
  ml = ml / low.length || 1;
  const out = new Float32Array(all.length);
  for (let i = 0; i < all.length; i++) out[i] = all[i] / ma + (w * low[i]) / ml;
  return out;
}

export interface TempoOptions {
  maxSeconds?: number;
  beatsPerBar?: number;
}

export function analyzeGrid(signal: Float32Array, sampleRate: number, opts: TempoOptions = {}): Grid {
  const beatsPerBar = opts.beatsPerBar ?? 4;
  const maxSeconds = opts.maxSeconds ?? 240;
  const clip = signal.length > maxSeconds * sampleRate ? signal.subarray(0, Math.floor(maxSeconds * sampleRate)) : signal;
  const curves = onsetCurves(clip, sampleRate);
  const { all, frameRate, latency } = curves;

  const coarse = coarseTempo(all, frameRate);
  const { bpm } = refineTempo(all, frameRate, coarse.bpm);
  const beat = 60 / bpm;
  // Phase leans on the low band: beats are where the kicks are, while the
  // broadband curve is often dominated by off-beat hats.
  let phase = phaseOf(blend(all, curves.low, 2), frameRate, bpm);
  // The classic ambiguity is half a beat (kick vs. off-beat bass / hats).
  // Settle it on sub-bass level: the kick is the loudest low hit, on the beat.
  if (halfBeatScore(curves, bpm, phase + 0.5) > halfBeatScore(curves, bpm, phase)) phase = (phase + 0.5) % 1;
  let firstBeat = phase * beat + latency;
  firstBeat = ((firstBeat % beat) + beat) % beat;

  const slot = downbeatSlot(clip, sampleRate, curves, firstBeat, beat, beatsPerBar);
  const bar = beat * beatsPerBar;
  const downbeat = (((firstBeat + slot * beat) % bar) + bar) % bar;
  return { bpm, downbeat, beatsPerBar, confidence: coarse.strength };
}
