// Loop helpers.

/**
 * Close a crop into a seamless loop of exactly `length` samples.
 *
 * The crop runs `crossfade` samples past the loop end. That tail is the music's
 * natural continuation, so we blend it into the loop head: the last sample of the
 * loop then flows into the first exactly as it flowed into the tail. The loop's
 * end is untouched, which also means the loop's final sample leads straight into
 * the song audio after the crop — useful when the transition hands back to B.
 */
export function loopTrim(x: Float32Array, length: number, crossfade: number): Float32Array {
  const n = Math.min(length, x.length);
  const out = x.slice(0, n);
  const cf = Math.max(0, Math.min(crossfade, n, x.length - n));
  for (let i = 0; i < cf; i++) {
    // Equal-gain (linear) crossfade: the two signals are the same music, so they
    // are strongly correlated and a linear blend keeps the level constant.
    const w = (i + 0.5) / cf;
    out[i] = (1 - w) * x[n + i] + w * x[i];
  }
  return out;
}

/** Pad a periodic signal with its own wrap-around on both sides. */
export function circularPad(x: Float32Array, pad: number): Float32Array {
  const n = x.length;
  const out = new Float32Array(n + 2 * pad);
  if (n === 0) return out;
  for (let i = 0; i < out.length; i++) out[i] = x[(((i - pad) % n) + n) % n];
  return out;
}

/** Read sample `i` of a periodic signal. */
export function wrapIndex(i: number, n: number): number {
  return ((i % n) + n) % n;
}
