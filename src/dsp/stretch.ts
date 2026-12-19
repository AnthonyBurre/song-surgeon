// Phase-vocoder time stretching with identity phase locking, transient phase
// reset, stereo-coherent phase, and an arbitrary time map.
//
// The synthesis hop is fixed; every output frame asks the time map which input
// position it should read, so constant ratios, tempo ramps and exact target
// lengths all fall out of the same loop — no "stretch then resample to fix the
// length" step, and no pitch error from rounding the hop.
//
//  • Identity phase locking (Laroche & Dolson 1999): only spectral peaks get
//    phase-propagated; the bins around each peak keep their original phase
//    offset from it. This removes most of the classic "phasiness".
//  • Transient reset: on a sharp onset the synthesis phase snaps back to the
//    analysis phase above ~150 Hz, so drum hits stay crisp instead of smeared.
//  • Stereo: phase decisions are made on the mid signal and the same rotation is
//    applied to every channel, so the stereo image doesn't wander.

import { fft } from './fft';
import { hann } from './stft';

const N = 2048;
const HS = N / 4;
const TWO_PI = Math.PI * 2;

/** Maps an output sample position to an input sample position. */
export type TimeMap = (outSample: number) => number;

function principal(x: number): number {
  return x - TWO_PI * Math.round(x / TWO_PI);
}

export function stretchChannels(channels: Float32Array[], outLength: number, map: TimeMap): Float32Array[] {
  const C = channels.length;
  const inLen = channels[0]?.length ?? 0;
  const out = Array.from({ length: C }, () => new Float32Array(outLength));
  if (inLen === 0 || outLength === 0) return out;

  const win = hann(N);
  const bins = N / 2 + 1;
  const norm = new Float32Array(outLength);
  const re = Array.from({ length: C }, () => new Float64Array(N));
  const im = Array.from({ length: C }, () => new Float64Array(N));
  const monoMag = new Float64Array(bins);
  const monoPhase = new Float64Array(bins);
  const prevPhase = new Float64Array(bins);
  const synthPhase = new Float64Array(bins);
  const prevLogMag = new Float64Array(bins);
  const isPeak = new Uint8Array(bins);
  const owner = new Int32Array(bins);
  const resetBin = Math.round((150 * N) / 48000);
  let prevPos = 0;
  let fluxAvg = 0;
  let first = true;

  const mStart = -Math.ceil(N / HS);
  const mEnd = Math.ceil(outLength / HS) + 1;
  for (let m = mStart; m <= mEnd; m++) {
    const centreOut = m * HS;
    const pos = Math.round(map(centreOut) - N / 2);
    const outStart = centreOut - N / 2;

    // Analysis: window every channel, FFT.
    for (let c = 0; c < C; c++) {
      const src = channels[c];
      const r = re[c];
      const ii = im[c];
      for (let i = 0; i < N; i++) {
        const j = pos + i;
        r[i] = j >= 0 && j < inLen ? src[j] * win[i] : 0;
        ii[i] = 0;
      }
      fft(r, ii);
    }

    // Mid-signal magnitude / phase drive all phase decisions.
    let flux = 0;
    for (let b = 0; b < bins; b++) {
      let sr = 0;
      let si = 0;
      for (let c = 0; c < C; c++) {
        sr += re[c][b];
        si += im[c][b];
      }
      const mag = Math.hypot(sr, si);
      monoMag[b] = mag;
      monoPhase[b] = Math.atan2(si, sr);
      const lm = Math.log1p(mag);
      if (b >= resetBin) {
        const d = lm - prevLogMag[b];
        if (d > 0) flux += d;
      }
      prevLogMag[b] = lm;
    }
    const transient = !first && flux > 2.2 * fluxAvg && flux > 0.5 * bins * 0.02;
    fluxAvg = first ? flux : 0.9 * fluxAvg + 0.1 * flux;

    const ha = pos - prevPos;
    if (first) {
      for (let b = 0; b < bins; b++) synthPhase[b] = monoPhase[b];
    } else {
      // Peaks: local maxima over ±2 bins.
      for (let b = 0; b < bins; b++) {
        const v = monoMag[b];
        isPeak[b] =
          v > 1e-9 &&
          (b < 1 || v >= monoMag[b - 1]) &&
          (b < 2 || v >= monoMag[b - 2]) &&
          (b > bins - 2 || v > monoMag[b + 1]) &&
          (b > bins - 3 || v > monoMag[b + 2])
            ? 1
            : 0;
      }
      // Each bin belongs to the nearest peak (region boundaries at midpoints).
      let last = -1;
      for (let b = 0; b < bins; b++) {
        if (isPeak[b]) {
          if (last < 0) for (let k = 0; k < b; k++) owner[k] = b;
          else {
            const mid = (last + b) >> 1;
            for (let k = last; k <= mid; k++) owner[k] = last;
            for (let k = mid + 1; k < b; k++) owner[k] = b;
          }
          owner[b] = b;
          last = b;
        }
      }
      if (last < 0) for (let k = 0; k < bins; k++) owner[k] = k;
      else for (let k = last; k < bins; k++) owner[k] = last;

      for (let b = 0; b < bins; b++) {
        if (owner[b] !== b) continue;
        const omega = (TWO_PI * b) / N;
        if (ha > 0) {
          const dev = principal(monoPhase[b] - prevPhase[b] - omega * ha);
          synthPhase[b] = synthPhase[b] + (omega + dev / ha) * HS;
        } else {
          synthPhase[b] = synthPhase[b] + omega * HS;
        }
      }
      for (let b = 0; b < bins; b++) {
        const p = owner[b];
        if (p !== b) synthPhase[b] = synthPhase[p] + (monoPhase[b] - monoPhase[p]);
      }
      if (transient) for (let b = resetBin; b < bins; b++) synthPhase[b] = monoPhase[b];
      for (let b = 0; b < bins; b++) synthPhase[b] = principal(synthPhase[b]);
    }
    for (let b = 0; b < bins; b++) prevPhase[b] = monoPhase[b];
    prevPos = pos;
    first = false;

    // Rotate every channel by the same correction, inverse FFT, overlap-add.
    for (let c = 0; c < C; c++) {
      const r = re[c];
      const ii = im[c];
      for (let b = 0; b < bins; b++) {
        const rot = synthPhase[b] - monoPhase[b];
        const cr = Math.cos(rot);
        const ci = Math.sin(rot);
        const xr = r[b] * cr - ii[b] * ci;
        const xi = r[b] * ci + ii[b] * cr;
        r[b] = xr;
        ii[b] = xi;
      }
      for (let b = bins; b < N; b++) {
        r[b] = r[N - b];
        ii[b] = -ii[N - b];
      }
      fft(r, ii, true);
      const dst = out[c];
      for (let i = 0; i < N; i++) {
        const j = outStart + i;
        if (j >= 0 && j < outLength) dst[j] += r[i] * win[i];
      }
    }
    for (let i = 0; i < N; i++) {
      const j = outStart + i;
      if (j >= 0 && j < outLength) norm[j] += win[i] * win[i];
    }
  }
  for (let c = 0; c < C; c++) {
    const dst = out[c];
    for (let i = 0; i < outLength; i++) if (norm[i] > 1e-6) dst[i] /= norm[i];
  }
  return out;
}

/** Constant-ratio stretch: output length = round(len · ratio), pitch preserved. */
export function stretchRatio(channels: Float32Array[], ratio: number): Float32Array[] {
  const len = channels[0]?.length ?? 0;
  const outLen = Math.max(1, Math.round(len * ratio));
  if (Math.abs(ratio - 1) < 1e-9) return channels.map((c) => c.slice());
  return stretchChannels(channels, outLen, (t) => t / ratio);
}
