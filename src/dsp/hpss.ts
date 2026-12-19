// Harmonic / percussive source separation by median filtering (Fitzgerald 2010).
//
// Sustained, tonal sound forms horizontal ridges in a spectrogram; drums form
// vertical ones. Median filtering along time keeps the former, along frequency
// keeps the latter. The two estimates become complementary soft (Wiener-style)
// masks that sum to exactly one, so nothing is lost between the streams.

function median(buf: Float32Array, len: number): number {
  for (let i = 1; i < len; i++) {
    const v = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > v) {
      buf[j + 1] = buf[j];
      j--;
    }
    buf[j + 1] = v;
  }
  const m = len >> 1;
  return len & 1 ? buf[m] : 0.5 * (buf[m - 1] + buf[m]);
}

export interface HpssMasks {
  harmonic: Float32Array;
  percussive: Float32Array;
}

export interface HpssOptions {
  /** Median length across time, in frames (odd). */
  timeWidth?: number;
  /** Median length across frequency, in bins (odd). */
  freqWidth?: number;
  /** Mask exponent: 2 = Wiener-like, higher = harder decisions. */
  power?: number;
  /** Treat the time axis as periodic (the input is one cycle of a loop). */
  circular?: boolean;
}

export function hpss(mag: Float32Array, frames: number, bins: number, opts: HpssOptions = {}): HpssMasks {
  const timeWidth = opts.timeWidth ?? 17;
  const freqWidth = opts.freqWidth ?? 17;
  const power = opts.power ?? 2;
  const circular = opts.circular ?? false;
  const H = new Float32Array(mag.length);
  const P = new Float32Array(mag.length);
  const ht = timeWidth >> 1;
  const hf = freqWidth >> 1;
  const buf = new Float32Array(Math.max(timeWidth, freqWidth));

  for (let b = 0; b < bins; b++) {
    for (let t = 0; t < frames; t++) {
      let n = 0;
      for (let d = -ht; d <= ht; d++) {
        let tt = t + d;
        if (circular) tt = ((tt % frames) + frames) % frames;
        else if (tt < 0 || tt >= frames) continue;
        buf[n++] = mag[tt * bins + b];
      }
      H[t * bins + b] = median(buf, n);
    }
  }

  for (let t = 0; t < frames; t++) {
    const row = t * bins;
    for (let b = 0; b < bins; b++) {
      let n = 0;
      const lo = Math.max(0, b - hf);
      const hi = Math.min(bins - 1, b + hf);
      for (let bb = lo; bb <= hi; bb++) buf[n++] = mag[row + bb];
      P[row + b] = median(buf, n);
    }
  }

  const harmonic = new Float32Array(mag.length);
  const percussive = new Float32Array(mag.length);
  for (let i = 0; i < mag.length; i++) {
    const h = Math.pow(H[i], power);
    const p = Math.pow(P[i], power);
    const d = h + p;
    if (d <= 1e-20) {
      harmonic[i] = 0.5;
      percussive[i] = 0.5;
    } else {
      harmonic[i] = h / d;
      percussive[i] = p / d;
    }
  }
  return { harmonic, percussive };
}
