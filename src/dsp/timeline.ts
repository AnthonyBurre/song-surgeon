// Tempo-ramp time mapping, shared by the renderer (worker) and the UI (playhead
// sync). The transition is rendered at a constant tempo `from`; during playback
// its tempo glides linearly (per bar) to `to`.
//
//   tempo(x) = from + (to − from)·x / N            x = position in bars
//   t(x)     = ∫ barSec(tempo) dx = (60·bpb·N / (to − from)) · ln(tempo(x) / from)

export interface Ramp {
  bars: number;
  from: number;
  to: number;
  beatsPerBar: number;
}

const flat = (r: Ramp) => Math.abs(r.to - r.from) < 1e-6;

/** Output seconds at bar position x. */
export function rampTime(r: Ramp, x: number): number {
  if (flat(r)) return (x * 60 * r.beatsPerBar) / r.from;
  const k = (60 * r.beatsPerBar * r.bars) / (r.to - r.from);
  return k * Math.log((r.from + ((r.to - r.from) * x) / r.bars) / r.from);
}

/** Bar position at output seconds t (inverse of rampTime). */
export function rampBars(r: Ramp, t: number): number {
  if (flat(r)) return (t * r.from) / (60 * r.beatsPerBar);
  const k = (60 * r.beatsPerBar * r.bars) / (r.to - r.from);
  return (r.bars * (r.from * Math.exp(t / k) - r.from)) / (r.to - r.from);
}

/** Instantaneous tempo at bar position x. */
export function rampTempo(r: Ramp, x: number): number {
  return r.from + ((r.to - r.from) * Math.max(0, Math.min(r.bars, x))) / r.bars;
}
