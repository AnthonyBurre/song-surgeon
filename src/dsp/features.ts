// Descriptors computed for every extracted layer: what the rings draw (an
// angular amplitude envelope and a 16th-note hit pattern), and what matching
// and role inference use (spectral centroid, low-end ratio, band envelope).

import { stft, magnitude } from './stft';

/** Angular resolution of a ring: envelope samples per loop cycle. */
export const RING_RESOLUTION = 1024;

export function rms(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}

export function peakAbs(x: Float32Array): number {
  let p = 0;
  for (let i = 0; i < x.length; i++) {
    const v = Math.abs(x[i]);
    if (v > p) p = v;
  }
  return p;
}

export function downmix(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) out[i] += ch[i];
  const g = 1 / channels.length;
  for (let i = 0; i < n; i++) out[i] *= g;
  return out;
}

/**
 * Peak envelope folded onto `resolution` angular slots (one per slot), then
 * lightly smoothed circularly so the ring's outline reads as a continuous shape.
 * Returned in absolute amplitude; the renderer normalises.
 */
export function ringEnvelope(x: Float32Array, resolution = RING_RESOLUTION): Float32Array {
  const env = new Float32Array(resolution);
  const n = x.length;
  if (n === 0) return env;
  for (let s = 0; s < resolution; s++) {
    const a = Math.floor((s * n) / resolution);
    const b = Math.max(a + 1, Math.floor(((s + 1) * n) / resolution));
    let p = 0;
    let q = 0;
    for (let i = a; i < b; i++) {
      const v = x[i];
      const av = v < 0 ? -v : v;
      if (av > p) p = av;
      q += v * v;
    }
    // Blend peak and RMS: peak keeps transients crisp, RMS keeps pads from
    // looking like solid bands.
    env[s] = 0.65 * p + 0.35 * Math.sqrt(q / (b - a)) * 1.41;
  }
  const out = new Float32Array(resolution);
  for (let s = 0; s < resolution; s++) {
    const l = env[(s - 1 + resolution) % resolution];
    const r = env[(s + 1) % resolution];
    out[s] = 0.25 * l + 0.5 * env[s] + 0.25 * r;
  }
  return out;
}

export interface SpectralSummary {
  /** Energy-weighted mean frequency, Hz. */
  centroid: number;
  /** Share of energy below 150 Hz. */
  lowRatio: number;
  /** 24 log-spaced band levels (log magnitude, L2-normalised) — a timbre fingerprint. */
  bands: Float32Array;
}

const BAND_COUNT = 24;

export function spectralSummary(x: Float32Array, sampleRate: number): SpectralSummary {
  const fftSize = 2048;
  const bands = new Float32Array(BAND_COUNT);
  if (x.length < fftSize) return { centroid: 0, lowRatio: 0, bands };
  const s = stft(x, fftSize, 1024);
  const mag = magnitude(s);
  const binHz = sampleRate / fftSize;
  const fLo = 30;
  const logLo = Math.log(fLo);
  const logHi = Math.log(sampleRate / 2);
  const counts = new Float32Array(BAND_COUNT);
  let num = 0;
  let den = 0;
  let low = 0;
  for (let t = 0; t < s.frames; t++) {
    const row = t * s.bins;
    for (let b = 1; b < s.bins; b++) {
      const f = b * binHz;
      const m = mag[row + b];
      const e = m * m;
      num += f * e;
      den += e;
      if (f < 150) low += e;
      if (f < fLo) continue;
      const band = Math.min(BAND_COUNT - 1, Math.floor(((Math.log(f) - logLo) / (logHi - logLo)) * BAND_COUNT));
      bands[band] += m;
      counts[band] += 1;
    }
  }
  let norm = 0;
  for (let i = 0; i < BAND_COUNT; i++) {
    bands[i] = Math.log1p(bands[i] / Math.max(1, counts[i]));
    norm += bands[i] * bands[i];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < BAND_COUNT; i++) bands[i] /= norm;
  return { centroid: den > 0 ? num / den : 0, lowRatio: den > 0 ? low / den : 0, bands };
}

/**
 * Onset strength on a 16th-note grid across the loop: `steps` = bars × 16.
 * Spectral flux is accumulated into the step whose window (starting a quarter
 * step early, to catch attacks landing slightly ahead) contains it. Normalised
 * to a max of 1.
 */
export function stepPattern(x: Float32Array, steps: number): Float32Array {
  const out = new Float32Array(steps);
  const fftSize = 1024;
  const hop = 256;
  if (x.length < fftSize || steps <= 0) return out;
  // Circularly pad so attacks on the downbeat are seen with the loop's tail
  // before them, exactly as they will be heard when looping.
  const pad = fftSize;
  const padded = new Float32Array(x.length + 2 * pad);
  padded.set(x.subarray(x.length - pad), 0);
  padded.set(x, pad);
  padded.set(x.subarray(0, pad), pad + x.length);
  const s = stft(padded, fftSize, hop);
  const mag = magnitude(s);
  const stepLen = x.length / steps;
  const prev = new Float32Array(s.bins);
  for (let t = 0; t < s.frames; t++) {
    const row = t * s.bins;
    let flux = 0;
    for (let b = 1; b < s.bins; b++) {
      const v = Math.log1p(10 * mag[row + b]);
      const d = v - prev[b];
      if (d > 0) flux += d;
      prev[b] = v;
    }
    if (t === 0) continue;
    const centre = t * hop + fftSize / 2 - pad;
    if (centre < -stepLen / 4 || centre >= x.length - stepLen / 4) continue;
    const step = Math.floor((centre + stepLen / 4) / stepLen);
    if (step >= 0 && step < steps) out[step] += flux;
  }
  let max = 0;
  for (let i = 0; i < steps; i++) if (out[i] > max) max = out[i];
  if (max > 0) for (let i = 0; i < steps; i++) out[i] /= max;
  return out;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na * nb);
  return d > 1e-12 ? dot / d : 0;
}
