// Shared drawing for loop rings outside the deck platter: the set display
// and the crate pads. A ring is the loop's envelope wrapped around a circle
// (12 o'clock = the downbeat, clockwise); a playing ring lights up behind its
// playhead with a comet tail, painted with one conic gradient.

import { rgba } from './dom';

export const TAU = Math.PI * 2;
export const TOP = -Math.PI / 2;
export const TAIL = Math.PI * 0.62;

/** Envelope normalised to a peak of 1 and resampled to `points` (peak-preserving). */
export function shapeOf(env: Float32Array, points: number): Float32Array {
  const out = new Float32Array(points);
  const n = env.length;
  let max = 0;
  for (let i = 0; i < points; i++) {
    const a = Math.floor((i * n) / points);
    const b = Math.max(a + 1, Math.floor(((i + 1) * n) / points));
    let m = 0;
    for (let k = a; k < b; k++) if (env[k] > m) m = env[k];
    out[i] = m;
    if (m > max) max = m;
  }
  if (max > 0) for (let i = 0; i < points; i++) out[i] = Math.pow(out[i] / max, 0.75);
  return out;
}

/** Closed band around a circle: inner and outer edges follow the envelope. */
export function ringPath(shape: Float32Array, cx: number, cy: number, rm: number, hw: number, floor = 0.1): Path2D {
  const p = new Path2D();
  const M = shape.length;
  const at = (k: number) => floor + (1 - floor) * shape[k % M];
  for (let k = 0; k <= M; k++) {
    const a = TOP + (TAU * k) / M;
    const r = rm + hw * at(k);
    if (k === 0) p.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    else p.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
  }
  for (let k = M; k >= 0; k--) {
    const a = TOP + (TAU * k) / M;
    const r = rm - hw * at(k);
    p.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
  }
  p.closePath();
  return p;
}

/** Fill style that lights a ring behind the playhead at loop position `phase`. */
export function comet(g: CanvasRenderingContext2D, cx: number, cy: number, phase: number, color: string, tail = TAIL): CanvasGradient {
  const theta = TOP + TAU * phase;
  const grad = g.createConicGradient(theta - tail, cx, cy);
  const t = tail / TAU;
  grad.addColorStop(0, rgba(color, 0));
  grad.addColorStop(t * 0.55, rgba(color, 0.35));
  grad.addColorStop(t * 0.985, rgba(color, 1));
  grad.addColorStop(t, '#ffffff');
  grad.addColorStop(Math.min(1, t + 0.002), rgba(color, 0));
  grad.addColorStop(1, rgba(color, 0));
  return grad;
}

/** Where the playhead meets a ring's outer edge. */
export function headPoint(shape: Float32Array, cx: number, cy: number, rm: number, hw: number, phase: number, floor = 0.1): [number, number] {
  const theta = TOP + TAU * phase;
  const k = Math.floor(phase * shape.length) % shape.length;
  const r = rm + hw * (floor + (1 - floor) * shape[k]);
  return [cx + Math.cos(theta) * r, cy + Math.sin(theta) * r];
}
