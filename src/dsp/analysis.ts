// Whole-track analysis run once per loaded file: a three-band colour waveform
// overview, the beat grid, the key, and per-bar loudness (used to suggest a
// good loop to start from).

import { stft, magnitude } from './stft';
import { analyzeGrid, barLength, type Grid } from './tempo';
import { chromaOf, detectKey, type KeyInfo } from './key';

export interface Overview {
  /** Seconds per column. */
  hop: number;
  /** Peak |x| per column (0..1). */
  peak: Float32Array;
  /** Band levels per column, each normalised to its own 99th percentile. */
  low: Float32Array;
  mid: Float32Array;
  high: Float32Array;
}

export interface TrackAnalysis {
  grid: Grid;
  key: KeyInfo;
  overview: Overview;
  /** RMS of every bar from the first downbeat. */
  barEnergy: Float32Array;
}

export function overview(mono: Float32Array, sampleRate: number): Overview {
  const fftSize = 1024;
  const hop = 512;
  const s = stft(mono, fftSize, hop);
  const mag = magnitude(s);
  const { frames, bins } = s;
  const binHz = sampleRate / fftSize;
  const lowTop = Math.ceil(200 / binHz);
  const midTop = Math.ceil(2800 / binHz);
  const low = new Float32Array(frames);
  const mid = new Float32Array(frames);
  const high = new Float32Array(frames);
  const peak = new Float32Array(frames);
  for (let t = 0; t < frames; t++) {
    const row = t * bins;
    let l = 0;
    let m = 0;
    let h = 0;
    for (let b = 1; b < bins; b++) {
      const e = mag[row + b] * mag[row + b];
      if (b <= lowTop) l += e;
      else if (b <= midTop) m += e;
      else h += e;
    }
    low[t] = Math.sqrt(l);
    mid[t] = Math.sqrt(m);
    high[t] = Math.sqrt(h);
    let p = 0;
    const off = t * hop;
    for (let i = 0; i < hop; i++) {
      const v = Math.abs(mono[off + i] ?? 0);
      if (v > p) p = v;
    }
    peak[t] = p;
  }
  for (const band of [low, mid, high]) {
    const sorted = Float32Array.from(band).sort();
    const ref = sorted[Math.floor(sorted.length * 0.99)] || 1;
    for (let i = 0; i < band.length; i++) band[i] = Math.min(1.2, band[i] / ref);
  }
  return { hop: hop / sampleRate, peak, low, mid, high };
}

export function barEnergies(mono: Float32Array, sampleRate: number, grid: Grid): Float32Array {
  const bar = barLength(grid);
  const count = Math.max(0, Math.floor((mono.length / sampleRate - grid.downbeat) / bar));
  const out = new Float32Array(count);
  for (let k = 0; k < count; k++) {
    const a = Math.floor((grid.downbeat + k * bar) * sampleRate);
    const b = Math.min(mono.length, Math.floor((grid.downbeat + (k + 1) * bar) * sampleRate));
    let s = 0;
    for (let i = a; i < b; i += 4) s += mono[i] * mono[i];
    out[k] = Math.sqrt((4 * s) / Math.max(1, b - a));
  }
  return out;
}

export function analyzeTrack(mono: Float32Array, sampleRate: number, progress: (f: number, s: string) => void = () => {}): TrackAnalysis {
  progress(0.05, 'Drawing waveform');
  const ov = overview(mono, sampleRate);
  progress(0.3, 'Finding the beat');
  const grid = analyzeGrid(mono, sampleRate);
  progress(0.8, 'Reading the key');
  const key = detectKey(chromaOf(mono, sampleRate, { maxSeconds: 180 }));
  const barEnergy = barEnergies(mono, sampleRate, grid);
  progress(1, 'Done');
  return { grid, key, overview: ov, barEnergy };
}
