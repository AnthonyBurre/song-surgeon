// Analogues: pair every layer of song A with its closest counterpart in song B
// ("A's bass ↔ B's bass"), so a transition can swap like for like.
//
// Similarity blends the layer's role, its timbre (24-band spectral fingerprint)
// and — depending on the stream — its rhythm (16-step hit pattern folded to one
// bar) or its harmony (chroma, after B's planned key shift). Drums never pair
// with tonal layers. Matching is greedy on the best remaining score.

import { cosine } from './features';
import type { Role, Stream } from './separate';

export interface MatchLayer {
  role: Role;
  stream: Stream;
  bands: Float32Array;
  pattern: Float32Array;
  chroma: Float32Array;
}

export interface Pair {
  a: number;
  b: number;
  score: number;
  basis: 'rhythm' | 'harmony' | 'timbre';
}

const GROUP: Record<Role, string> = {
  kick: 'low',
  bass: 'low',
  snare: 'drums',
  hats: 'drums',
  perc: 'drums',
  chords: 'tones',
  lead: 'tones',
  texture: 'tones',
  mix: 'mix',
};

function foldBar(pattern: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let i = 0; i < pattern.length; i++) out[i % 16] += pattern[i];
  return out;
}

function rotate(chroma: Float32Array, semis: number): Float32Array {
  const out = new Float32Array(12);
  for (let i = 0; i < 12; i++) out[(i + semis + 120) % 12] = chroma[i];
  return out;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

export function similarity(a: MatchLayer, b: MatchLayer, bShift: number): { score: number; basis: Pair['basis'] } | null {
  const drumsA = a.stream === 'perc';
  const drumsB = b.stream === 'perc';
  if (a.stream !== 'mixed' && b.stream !== 'mixed' && drumsA !== drumsB) return null;
  const timbre = clamp01((cosine(a.bands, b.bands) - 0.82) / 0.18);
  let detail: number;
  let basis: Pair['basis'];
  if (drumsA && drumsB) {
    detail = cosine(foldBar(a.pattern), foldBar(b.pattern));
    basis = 'rhythm';
  } else if (!drumsA && !drumsB) {
    detail = clamp01((cosine(a.chroma, rotate(b.chroma, bShift)) - 0.5) / 0.5);
    basis = 'harmony';
  } else {
    detail = 0.5;
    basis = 'timbre';
  }
  const role = a.role === b.role ? 0.3 : GROUP[a.role] === GROUP[b.role] ? 0.1 : 0;
  return { score: clamp01(0.4 * timbre + 0.3 * detail + role), basis };
}

export function matchLayers(as: MatchLayer[], bs: MatchLayer[], bShift = 0): Pair[] {
  const cands: Pair[] = [];
  as.forEach((a, i) =>
    bs.forEach((b, j) => {
      const s = similarity(a, b, bShift);
      if (s && s.score >= 0.25) cands.push({ a: i, b: j, ...s });
    }),
  );
  cands.sort((x, y) => y.score - x.score);
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const pairs: Pair[] = [];
  for (const c of cands) {
    if (usedA.has(c.a) || usedB.has(c.b)) continue;
    usedA.add(c.a);
    usedB.add(c.b);
    pairs.push(c);
  }
  return pairs;
}
