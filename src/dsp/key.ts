// Pitch-class (chroma) analysis, musical key estimation and the Camelot wheel.

import { stft, magnitude } from './stft';

export const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];

export type Mode = 'major' | 'minor';

export interface KeyInfo {
  tonic: number;
  mode: Mode;
  /** Correlation of the chroma with the winning key profile (−1..1). */
  confidence: number;
  /** e.g. "A minor". */
  name: string;
  /** e.g. "8A". */
  camelot: string;
}

// Krumhansl–Kessler probe-tone profiles and Temperley's corpus-derived profiles.
// Scores from both are summed: KK is robust on sparse material, Temperley on
// dense chordal mixes.
const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const TP_MAJOR = [0.748, 0.06, 0.488, 0.082, 0.67, 0.46, 0.096, 0.715, 0.104, 0.366, 0.057, 0.4];
const TP_MINOR = [0.712, 0.084, 0.474, 0.618, 0.049, 0.46, 0.105, 0.747, 0.404, 0.067, 0.133, 0.33];

/**
 * Per-frame chroma from a magnitude spectrogram. Each bin contributes to its
 * nearest semitone with a raised-cosine weight (bins between semitones count
 * little), magnitudes are square-root compressed, and every frame is normalised
 * so loud passages don't dominate the average.
 */
export function chromagram(
  mag: Float32Array,
  frames: number,
  bins: number,
  sampleRate: number,
  fftSize: number,
  fMin = 50,
  fMax = 2500,
): Float32Array {
  const binHz = sampleRate / fftSize;
  const lo = Math.max(1, Math.floor(fMin / binHz));
  const hi = Math.min(bins - 1, Math.ceil(fMax / binHz));
  const pc = new Int8Array(bins);
  const wt = new Float32Array(bins);
  for (let b = lo; b <= hi; b++) {
    const midi = 69 + 12 * Math.log2((b * binHz) / 440);
    const nearest = Math.round(midi);
    const d = midi - nearest;
    pc[b] = ((nearest % 12) + 12) % 12;
    wt[b] = Math.cos(Math.PI * d) ** 2;
    // Low bins are wide relative to a semitone and smear across neighbours.
    if (binHz / (b * binHz * (Math.pow(2, 1 / 12) - 1)) > 1) wt[b] *= 0.5;
  }
  const out = new Float32Array(frames * 12);
  const sums = new Float32Array(frames);
  let maxSum = 0;
  for (let t = 0; t < frames; t++) {
    const row = t * bins;
    const o = t * 12;
    let sum = 0;
    for (let b = lo; b <= hi; b++) {
      const v = Math.sqrt(mag[row + b]) * wt[b];
      out[o + pc[b]] += v;
      sum += v;
    }
    sums[t] = sum;
    if (sum > maxSum) maxSum = sum;
  }
  // Frames far below the loudest are gaps between notes: their near-flat noise
  // chroma would wash out the average, so they're dropped.
  const gate = maxSum * 0.15;
  for (let t = 0; t < frames; t++) {
    const o = t * 12;
    const sum = sums[t];
    for (let i = 0; i < 12; i++) out[o + i] = sum > gate && sum > 1e-9 ? out[o + i] / sum : 0;
  }
  return out;
}

/**
 * Average chroma of a whole signal, normalised to unit sum. Drum hits are
 * suppressed first by clamping every bin to its running median over ~0.4 s
 * (sustained notes survive, transients don't), and the band is limited to
 * 90 Hz – 2 kHz where pitch is clear and overtones haven't piled up yet.
 */
export function chromaOf(signal: Float32Array, sampleRate: number, opts: { maxSeconds?: number; sustainOnly?: boolean } = {}): Float32Array {
  const maxSeconds = opts.maxSeconds ?? 120;
  const fftSize = sampleRate > 60000 ? 16384 : 8192;
  const clip = signal.length > maxSeconds * sampleRate ? signal.subarray(0, Math.floor(maxSeconds * sampleRate)) : signal;
  const avg = new Float32Array(12);
  if (clip.length < fftSize) return avg;
  const s = stft(clip, fftSize, fftSize / 4);
  const mag = magnitude(s);
  const top = Math.min(s.bins - 1, Math.ceil((2100 * fftSize) / sampleRate));
  if (opts.sustainOnly ?? true) sustainOnly(mag, s.frames, s.bins, top, 4);
  const ch = chromagram(mag, s.frames, s.bins, sampleRate, fftSize, 90, 2000);
  for (let t = 0; t < s.frames; t++) for (let i = 0; i < 12; i++) avg[i] += ch[t * 12 + i];
  return normalise(avg);
}

function sustainOnly(mag: Float32Array, frames: number, bins: number, top: number, half: number): void {
  const col = new Float32Array(frames);
  const win = new Float32Array(2 * half + 1);
  for (let b = 0; b <= top; b++) {
    for (let t = 0; t < frames; t++) col[t] = mag[t * bins + b];
    for (let t = 0; t < frames; t++) {
      let n = 0;
      for (let d = -half; d <= half; d++) {
        const tt = t + d;
        if (tt >= 0 && tt < frames) win[n++] = col[tt];
      }
      const sorted = win.subarray(0, n).sort();
      const med = sorted[n >> 1];
      if (med < col[t]) mag[t * bins + b] = med;
    }
  }
}

export function normalise(v: Float32Array): Float32Array {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i];
  if (s > 1e-12) for (let i = 0; i < v.length; i++) v[i] /= s;
  return v;
}

/** 0..1: how concentrated the chroma is. Noise and drums sit near 0. */
export function tonality(chroma: Float32Array): number {
  let h = 0;
  for (let i = 0; i < 12; i++) if (chroma[i] > 0) h -= chroma[i] * Math.log(chroma[i]);
  return Math.max(0, 1 - h / Math.log(12));
}

function pearson(chroma: ArrayLike<number>, profile: number[], tonic: number): number {
  let mc = 0;
  let mp = 0;
  for (let i = 0; i < 12; i++) {
    mc += chroma[i];
    mp += profile[i];
  }
  mc /= 12;
  mp /= 12;
  let num = 0;
  let dc = 0;
  let dp = 0;
  for (let i = 0; i < 12; i++) {
    const c = chroma[i] - mc;
    const p = profile[(i - tonic + 12) % 12] - mp;
    num += c * p;
    dc += c * c;
    dp += p * p;
  }
  const den = Math.sqrt(dc * dp);
  return den > 0 ? num / den : 0;
}

export function detectKey(chroma: ArrayLike<number>): KeyInfo {
  let best = -Infinity;
  let tonic = 0;
  let mode: Mode = 'minor';
  for (let k = 0; k < 12; k++) {
    const maj = 0.5 * (pearson(chroma, KK_MAJOR, k) + pearson(chroma, TP_MAJOR, k));
    const min = 0.5 * (pearson(chroma, KK_MINOR, k) + pearson(chroma, TP_MINOR, k));
    if (maj > best) {
      best = maj;
      tonic = k;
      mode = 'major';
    }
    if (min > best) {
      best = min;
      tonic = k;
      mode = 'minor';
    }
  }
  return makeKey(tonic, mode, best);
}

export function makeKey(tonic: number, mode: Mode, confidence = 1): KeyInfo {
  const t = ((tonic % 12) + 12) % 12;
  return { tonic: t, mode, confidence, name: `${NOTE_NAMES[t]} ${mode}`, camelot: camelotCode(t, mode) };
}

// --- Camelot wheel ----------------------------------------------------------
// Moving a fifth up is one step clockwise. A minor = 8A, C major = 8B.

export function camelotNumber(tonic: number, mode: Mode): number {
  const ref = mode === 'minor' ? 9 : 0; // A minor / C major sit at 8
  return ((((7 + 7 * (tonic - ref)) % 12) + 12) % 12) + 1;
}

export function camelotCode(tonic: number, mode: Mode): string {
  return `${camelotNumber(tonic, mode)}${mode === 'minor' ? 'A' : 'B'}`;
}

/** Inverse of camelotNumber: the tonic pitch class at a wheel position. */
export function tonicAt(number: number, mode: Mode): number {
  const ref = mode === 'minor' ? 9 : 0;
  // number-1 ≡ 7 + 7·(t − ref)  (mod 12); 7 is its own inverse mod 12.
  return ((((7 * (number - 1 - 7)) % 12) + 12 + ref) % 12 + 12) % 12;
}

/** Harmonic-mixing compatibility: same slot, ±1 on the same ring, or relative major/minor. */
export function compatible(a: { tonic: number; mode: Mode }, b: { tonic: number; mode: Mode }): boolean {
  const na = camelotNumber(a.tonic, a.mode);
  const nb = camelotNumber(b.tonic, b.mode);
  if (a.mode === b.mode) {
    const d = (((na - nb) % 12) + 12) % 12;
    return d === 0 || d === 1 || d === 11;
  }
  return na === nb;
}

/**
 * Smallest pitch shift (semitones, −6..+6) that makes `from` harmonically
 * compatible with `to`. Prefers no shift, then the smallest magnitude, then an
 * exact key match over a neighbour.
 */
export function harmonicShift(from: { tonic: number; mode: Mode }, to: { tonic: number; mode: Mode }): number {
  let best = 0;
  let bestCost = Infinity;
  for (let s = -6; s <= 6; s++) {
    const shifted = { tonic: (from.tonic + s + 12) % 12, mode: from.mode };
    if (!compatible(shifted, to)) continue;
    const exact = shifted.tonic === to.tonic && shifted.mode === to.mode;
    const cost = Math.abs(s) * 10 + (exact ? 0 : 1) + (s < 0 ? 0.5 : 0);
    if (cost < bestCost) {
      bestCost = cost;
      best = s;
    }
  }
  return best;
}

export function shiftKey(key: KeyInfo, semitones: number): KeyInfo {
  return makeKey(key.tonic + semitones, key.mode, key.confidence);
}
