// Band-limited resampling with a Blackman-windowed sinc kernel.
//
// Used after the phase vocoder for pitch shifting (stretch by the pitch factor,
// then resample back). The kernel is tabulated at 512 sub-sample phases and
// linearly interpolated, so each output sample costs 2 × HALF_TAPS MACs.

const HALF_TAPS = 16;
const PHASES = 512;

const kernels = new Map<number, Float32Array>();

function kernel(cutoff: number): Float32Array {
  const key = Math.round(cutoff * 1e4);
  let k = kernels.get(key);
  if (k) return k;
  const width = Math.ceil(HALF_TAPS / cutoff);
  k = new Float32Array(width * PHASES + 1);
  for (let i = 0; i <= width * PHASES; i++) {
    const x = i / PHASES;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x * cutoff) / (Math.PI * x * cutoff);
    const w = 0.42 + 0.5 * Math.cos((Math.PI * x) / width) + 0.08 * Math.cos((2 * Math.PI * x) / width);
    k[i] = cutoff * sinc * w;
  }
  kernels.set(key, k);
  return k;
}

/** Resample so that `signal` spans exactly `outLength` samples. */
export function resample(signal: Float32Array, outLength: number): Float32Array {
  const inLen = signal.length;
  const out = new Float32Array(Math.max(0, outLength));
  if (inLen === 0 || outLength === 0) return out;
  if (inLen === outLength) {
    out.set(signal);
    return out;
  }
  const step = inLen / outLength;
  // Downsampling needs the cutoff lowered to the new Nyquist.
  const cutoff = Math.min(1, 1 / step) * 0.97;
  const k = kernel(cutoff);
  const width = Math.ceil(HALF_TAPS / cutoff);
  const maxIdx = k.length - 1;
  for (let j = 0; j < outLength; j++) {
    const x = j * step;
    const i0 = Math.floor(x);
    const frac = x - i0;
    let acc = 0;
    for (let n = -width + 1; n <= width; n++) {
      const idx = i0 + n;
      if (idx < 0 || idx >= inLen) continue;
      const d = Math.abs(n - frac) * PHASES;
      const di = Math.floor(d);
      if (di >= maxIdx) continue;
      const t = d - di;
      acc += signal[idx] * (k[di] * (1 - t) + k[di + 1] * t);
    }
    out[j] = acc;
  }
  return out;
}
