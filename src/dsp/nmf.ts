// Non-negative matrix factorisation, KL divergence, multiplicative updates.
//
// V (F × T) ≈ W (F × K) · H (K × T). W's columns are spectral templates ("what a
// layer sounds like"), H's rows are their activations ("when it plays"). The KL
// cost suits magnitude spectra. W columns are renormalised to unit sum after each
// step (scale moved into H) so the factors stay well conditioned.
//
// Layout (row-major): V[f*T + t], W[f*K + k], H[k*T + t].

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface NmfResult {
  W: Float32Array;
  H: Float32Array;
  F: number;
  K: number;
  T: number;
  /** Final generalised KL divergence D(V‖WH). */
  divergence: number;
}

export interface NmfOptions {
  iterations?: number;
  seed?: number;
  /** Initial templates (F × K). Random when omitted. */
  initW?: Float32Array;
  /** Initial activations (K × T); rows that are all zero fall back to random. */
  initH?: Float32Array;
  /** Components whose activations stay fixed at their initial value (score-informed NMF). */
  fixedH?: boolean[];
  onProgress?: (fraction: number) => void;
}

const EPS = 1e-12;

function product(W: Float32Array, H: Float32Array, F: number, T: number, K: number, out: Float32Array): void {
  out.fill(0);
  for (let f = 0; f < F; f++) {
    const o = f * T;
    for (let k = 0; k < K; k++) {
      const w = W[f * K + k];
      if (w === 0) continue;
      const h = k * T;
      for (let t = 0; t < T; t++) out[o + t] += w * H[h + t];
    }
  }
}

export function klDivergence(V: Float32Array, WH: Float32Array): number {
  let d = 0;
  for (let i = 0; i < V.length; i++) {
    const v = V[i];
    const x = WH[i] + EPS;
    d += (v > 0 ? v * Math.log((v + EPS) / x) : 0) - v + x;
  }
  return d;
}

export function nmf(V: Float32Array, F: number, T: number, K: number, opts: NmfOptions = {}): NmfResult {
  const iterations = opts.iterations ?? 100;
  const rng = mulberry32(opts.seed ?? 1);

  let mean = 0;
  for (let i = 0; i < V.length; i++) mean += V[i];
  mean = mean / Math.max(1, V.length) + EPS;

  const W = new Float32Array(F * K);
  if (opts.initW) {
    for (let i = 0; i < W.length; i++) W[i] = opts.initW[i] * (0.9 + 0.2 * rng()) + 1e-4;
  } else {
    for (let i = 0; i < W.length; i++) W[i] = 0.1 + rng();
  }
  normaliseColumns(W, F, K, null, T);
  const H = new Float32Array(K * T);
  for (let i = 0; i < H.length; i++) H[i] = (mean * F * (0.5 + rng())) / K;
  if (opts.initH) {
    for (let k = 0; k < K; k++) {
      let any = false;
      for (let t = 0; t < T; t++) if (opts.initH[k * T + t] > 0) any = true;
      if (any) for (let t = 0; t < T; t++) H[k * T + t] = ((mean * F) / K) * (0.05 + opts.initH[k * T + t]);
    }
  }

  const WH = new Float32Array(F * T);
  const R = new Float32Array(F * T);
  const colSum = new Float64Array(K);
  const rowSum = new Float64Array(K);
  const acc = new Float64Array(T);

  for (let it = 0; it < iterations; it++) {
    // H ← H ⊙ (Wᵀ (V / WH)) / (Wᵀ 1)
    product(W, H, F, T, K, WH);
    for (let i = 0; i < R.length; i++) R[i] = V[i] / (WH[i] + EPS);
    colSum.fill(0);
    for (let f = 0; f < F; f++) for (let k = 0; k < K; k++) colSum[k] += W[f * K + k];
    for (let k = 0; k < K; k++) {
      acc.fill(0);
      for (let f = 0; f < F; f++) {
        const w = W[f * K + k];
        if (w === 0) continue;
        const r = f * T;
        for (let t = 0; t < T; t++) acc[t] += w * R[r + t];
      }
      if (opts.fixedH?.[k]) continue;
      const inv = 1 / (colSum[k] + EPS);
      const h = k * T;
      for (let t = 0; t < T; t++) H[h + t] *= acc[t] * inv;
    }

    // W ← W ⊙ ((V / WH) Hᵀ) / (1 Hᵀ)
    product(W, H, F, T, K, WH);
    for (let i = 0; i < R.length; i++) R[i] = V[i] / (WH[i] + EPS);
    for (let k = 0; k < K; k++) {
      let s = 0;
      const h = k * T;
      for (let t = 0; t < T; t++) s += H[h + t];
      rowSum[k] = s;
    }
    for (let f = 0; f < F; f++) {
      const r = f * T;
      for (let k = 0; k < K; k++) {
        let s = 0;
        const h = k * T;
        for (let t = 0; t < T; t++) s += R[r + t] * H[h + t];
        W[f * K + k] *= s / (rowSum[k] + EPS);
      }
    }
    normaliseColumns(W, F, K, H, T, opts.fixedH);
    if (opts.onProgress && (it % 4 === 3 || it === iterations - 1)) opts.onProgress((it + 1) / iterations);
  }

  product(W, H, F, T, K, WH);
  return { W, H, F, K, T, divergence: klDivergence(V, WH) };
}

function normaliseColumns(W: Float32Array, F: number, K: number, H: Float32Array | null, T: number, fixed?: boolean[]): void {
  for (let k = 0; k < K; k++) {
    if (H && fixed?.[k]) continue; // a fixed activation keeps its scale; W carries the level
    let s = 0;
    for (let f = 0; f < F; f++) s += W[f * K + k];
    if (s <= EPS) continue;
    const inv = 1 / s;
    for (let f = 0; f < F; f++) W[f * K + k] *= inv;
    if (H) for (let t = 0; t < T; t++) H[k * T + t] *= s;
  }
}
