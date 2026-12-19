// RBJ-cookbook biquads with per-block coefficient updates for filter sweeps,
// and a stereo-linked lookahead peak limiter for the master bus.

export type FilterType = 'lowpass' | 'highpass';

export class Biquad {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  set(type: FilterType, freq: number, q: number, sampleRate: number): void {
    const f = Math.min(Math.max(freq, 10), sampleRate * 0.49);
    const w = (2 * Math.PI * f) / sampleRate;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    if (type === 'lowpass') {
      this.b0 = (1 - cos) / 2 / a0;
      this.b1 = (1 - cos) / a0;
      this.b2 = this.b0;
    } else {
      this.b0 = (1 + cos) / 2 / a0;
      this.b1 = -(1 + cos) / a0;
      this.b2 = this.b0;
    }
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  reset(): void {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }

  process(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

/**
 * Lookahead limiter. The required gain per sample is min-filtered over the
 * lookahead window and box-smoothed across the same window, so gain reduction
 * is fully in place by the time a peak arrives (no overshoot) and ramps in
 * smoothly (no clicks). Release is exponential.
 */
export function limit(channels: Float32Array[], sampleRate: number, ceilingDb = -0.8, lookaheadMs = 5, releaseMs = 120): number {
  const n = channels[0]?.length ?? 0;
  if (n === 0) return 1;
  const ceiling = Math.pow(10, ceilingDb / 20);
  const L = Math.max(1, Math.round((lookaheadMs / 1000) * sampleRate));
  const rel = Math.exp(-1 / ((releaseMs / 1000) * sampleRate));
  const req = new Float32Array(n);
  let minGain = 1;
  for (let i = 0; i < n; i++) {
    let p = 0;
    for (const ch of channels) {
      const v = Math.abs(ch[i]);
      if (v > p) p = v;
    }
    req[i] = p > ceiling ? ceiling / p : 1;
  }
  // Sliding-window minimum over [i, i + L] (monotonic deque).
  const minAhead = new Float32Array(n);
  const dq = new Int32Array(n + L + 1);
  let head = 0;
  let tail = 0;
  for (let i = n - 1; i >= 0; i--) {
    while (tail > head && req[dq[tail - 1]] >= req[i]) tail--;
    dq[tail++] = i;
    while (dq[head] > i + L) head++;
    minAhead[i] = req[dq[head]];
  }
  // Release smoothing (instant attack — the lookahead handles the attack).
  let env = 1;
  for (let i = 0; i < n; i++) {
    const g = minAhead[i];
    env = g < env ? g : g + (env - g) * rel;
    minAhead[i] = env;
  }
  // Box filter over L samples for a smooth attack ramp; since the input was
  // min-filtered over the same window the result never exceeds the requirement.
  let acc = 0;
  const box = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    acc += minAhead[i];
    if (i >= L) acc -= minAhead[i - L];
    box[i] = acc / Math.min(i + 1, L);
  }
  for (let i = 0; i < n; i++) {
    const g = box[i];
    if (g < minGain) minGain = g;
    for (const ch of channels) ch[i] *= g;
  }
  return minGain;
}
