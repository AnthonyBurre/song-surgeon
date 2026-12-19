import { fft } from './fft';

// Complex short-time Fourier transform, stored frame-major: bin b of frame t is
// at index t * bins + b. Only the non-redundant half spectrum (0..N/2) is kept.
export interface Stft {
  re: Float32Array;
  im: Float32Array;
  frames: number;
  bins: number;
  fftSize: number;
  hop: number;
}

const windows = new Map<number, Float32Array>();

/** Periodic Hann window (cached). Periodic, not symmetric, so hop = N/4 overlaps exactly. */
export function hann(n: number): Float32Array {
  let w = windows.get(n);
  if (!w) {
    w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    windows.set(n, w);
  }
  return w;
}

export function frameCount(length: number, fftSize: number, hop: number): number {
  return length < fftSize ? 0 : Math.floor((length - fftSize) / hop) + 1;
}

export function stft(signal: Float32Array, fftSize = 2048, hop = fftSize / 4): Stft {
  const win = hann(fftSize);
  const bins = fftSize / 2 + 1;
  const frames = frameCount(signal.length, fftSize, hop);
  const re = new Float32Array(frames * bins);
  const im = new Float32Array(frames * bins);
  const fr = new Float64Array(fftSize);
  const fi = new Float64Array(fftSize);

  for (let t = 0; t < frames; t++) {
    const off = t * hop;
    for (let i = 0; i < fftSize; i++) {
      fr[i] = signal[off + i] * win[i];
      fi[i] = 0;
    }
    fft(fr, fi);
    const base = t * bins;
    for (let b = 0; b < bins; b++) {
      re[base + b] = fr[b];
      im[base + b] = fi[b];
    }
  }
  return { re, im, frames, bins, fftSize, hop };
}

/**
 * Inverse STFT by weighted overlap-add. Hann analysis + synthesis windows at
 * hop N/4 sum to a constant, and we divide by the actual squared-window sum so
 * the reconstruction is exact wherever the window coverage is meaningful.
 */
export function istft(s: Stft): Float32Array {
  const { re, im, frames, bins, fftSize, hop } = s;
  const win = hann(fftSize);
  const len = frames > 0 ? (frames - 1) * hop + fftSize : 0;
  const out = new Float32Array(len);
  const norm = new Float32Array(len);
  const fr = new Float64Array(fftSize);
  const fi = new Float64Array(fftSize);

  for (let t = 0; t < frames; t++) {
    const base = t * bins;
    for (let b = 0; b < bins; b++) {
      fr[b] = re[base + b];
      fi[b] = im[base + b];
    }
    for (let b = bins; b < fftSize; b++) {
      const m = fftSize - b;
      fr[b] = re[base + m];
      fi[b] = -im[base + m];
    }
    fft(fr, fi, true);
    const off = t * hop;
    for (let i = 0; i < fftSize; i++) {
      out[off + i] += fr[i] * win[i];
      norm[off + i] += win[i] * win[i];
    }
  }
  // Ignore the very edges where only a sliver of window overlaps — dividing by a
  // near-zero sum there would amplify noise. Callers pad so the edges are unused.
  const floor = 0.1;
  for (let i = 0; i < len; i++) out[i] = norm[i] > floor ? out[i] / norm[i] : out[i] / floor;
  return out;
}

export function magnitude(s: Stft): Float32Array {
  const mag = new Float32Array(s.re.length);
  for (let i = 0; i < mag.length; i++) mag[i] = Math.hypot(s.re[i], s.im[i]);
  return mag;
}

/** Apply a real [0,1] frame-major mask to a complex STFT and invert it. */
export function applyMask(s: Stft, mask: Float32Array): Float32Array {
  const re = new Float32Array(s.re.length);
  const im = new Float32Array(s.im.length);
  for (let i = 0; i < re.length; i++) {
    re[i] = s.re[i] * mask[i];
    im[i] = s.im[i] * mask[i];
  }
  return istft({ ...s, re, im });
}

export function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}
