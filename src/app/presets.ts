// Arrangement presets: classic DJ transition shapes, expressed per layer role.

import type { Layer, DeckId } from './deck';
import type { EdgeShape } from '../dsp/mixdown';
import type { Pair } from '../dsp/match';
import type { Role } from '../dsp/separate';

export type Preset = 'swap' | 'blend' | 'drop';

export interface Lane {
  id: string;
  deck: DeckId;
  layerId: string;
  start: number;
  end: number;
  fadeIn: number;
  fadeOut: number;
  inShape: EdgeShape;
  outShape: EdgeShape;
  gainDb: number;
  on: boolean;
}

export const PRESETS: { id: Preset; name: string; hint: string }[] = [
  { id: 'swap', name: 'Bass swap', hint: 'Drums cross-fade, tones filter across, and the low end swaps cleanly at the halfway bar.' },
  { id: 'blend', name: 'Long blend', hint: 'Everything glides — a slow equal-power cross-fade with the lows trading over two bars.' },
  { id: 'drop', name: 'Build & drop', hint: 'A filters up and loses its kick; B slams in on the final phrase.' },
];

type Group = 'low' | 'drums' | 'tones';

const GROUP: Record<Role, Group> = {
  kick: 'low',
  bass: 'low',
  snare: 'drums',
  hats: 'drums',
  perc: 'drums',
  chords: 'tones',
  lead: 'tones',
  texture: 'tones',
  mix: 'tones',
};

type Shape = Omit<Lane, 'id' | 'deck' | 'layerId' | 'gainDb' | 'on'>;

function shape(preset: Preset, deck: DeckId, group: Group, N: number): Shape {
  const q = N / 4;
  const h = N / 2;
  const S = (start: number, end: number, fadeIn: number, inShape: EdgeShape, fadeOut: number, outShape: EdgeShape): Shape => ({
    start,
    end,
    fadeIn,
    fadeOut,
    inShape,
    outShape,
  });
  if (preset === 'swap') {
    if (deck === 'A') {
      if (group === 'low') return S(0, h, 0, 'cut', 0, 'cut');
      if (group === 'drums') return S(0, 3 * q, 0, 'cut', q, 'fade');
      return S(0, 3 * q, 0, 'cut', 2 * q, 'filter');
    }
    if (group === 'low') return S(h, N, 0, 'cut', 0, 'cut');
    if (group === 'drums') return S(q, N, q, 'fade', 0, 'cut');
    return S(q, N, 2 * q, 'filter', 0, 'cut');
  }
  if (preset === 'blend') {
    const lowX = Math.min(2, q);
    if (deck === 'A') {
      if (group === 'low') return S(0, h + lowX / 2, 0, 'cut', lowX, 'fade');
      return S(0, N, 0, 'cut', N * 0.75, 'fade');
    }
    if (group === 'low') return S(h - lowX / 2, N, lowX, 'fade', 0, 'cut');
    return S(0, N, N * 0.75, 'fade', 0, 'cut');
  }
  // drop
  if (deck === 'A') {
    if (group === 'low') return S(0, h, 0, 'cut', 0, 'cut');
    if (group === 'drums') return S(0, 3 * q, 0, 'cut', 0, 'cut');
    return S(0, 3 * q, 0, 'cut', 3 * q, 'filter');
  }
  return S(3 * q, N, 0, 'cut', 0, 'cut');
}

/**
 * Lanes for every layer of both decks. Lanes are ordered by analogue pair (A's
 * kick right above B's kick, …) so swaps read top-to-bottom at a glance.
 */
export function arrange(preset: Preset, N: number, a: Layer[], b: Layer[], pairs: Pair[], keep?: Lane[]): Lane[] {
  const lanes: Lane[] = [];
  const prev = new Map(keep?.map((l) => [l.layerId, l]));
  const add = (deck: DeckId, layer: Layer) => {
    const s = shape(preset, deck, GROUP[layer.role], N);
    const old = prev.get(layer.id);
    lanes.push({ id: `lane-${layer.id}`, deck, layerId: layer.id, ...s, gainDb: old?.gainDb ?? 0, on: old?.on ?? true });
  };
  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const sorted = [...pairs].sort((x, y) => a[x.a].centroid - a[y.a].centroid);
  for (const p of sorted) {
    add('A', a[p.a]);
    add('B', b[p.b]);
    usedA.add(p.a);
    usedB.add(p.b);
  }
  a.forEach((l, i) => !usedA.has(i) && add('A', l));
  b.forEach((l, i) => !usedB.has(i) && add('B', l));
  return lanes;
}
