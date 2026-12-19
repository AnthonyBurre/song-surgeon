// Offline transition renderer. Pure sample math — no Web Audio — so the mix is
// deterministic, unit-testable, and identical for playback and export.
//
// Layout of the output:
//   [ pre (song A up to its loop) ] ⨯ [ transition ] ⨯ [ post (song B after its loop) ]
// where ⨯ is a short linear crossfade over audio the two sides share.
//
// Inside the transition each lane plays one layer, phase-locked to its song's
// bar grid (A's layers start their cycle at bar 0, B's finish theirs at the
// last bar so B's song continues seamlessly), with entry/exit as a cut, an
// equal-power fade, or a resonant filter sweep. The whole transition is
// rendered at one tempo and can then be warped through a tempo ramp.

import { Biquad } from './filters';
import { limit } from './filters';
import { warp } from './conform';
import { rampBars, rampTime, type Ramp } from './timeline';

export type EdgeShape = 'cut' | 'fade' | 'filter';

export interface LanePlan {
  channels: Float32Array[];
  /** Bar position at which the loop's cycle begins (mod loopBars). */
  anchorBar: number;
  start: number;
  end: number;
  fadeIn: number;
  fadeOut: number;
  inShape: EdgeShape;
  outShape: EdgeShape;
  gain: number;
}

export interface MixPlan {
  sampleRate: number;
  bars: number;
  beatsPerBar: number;
  /** Tempo the lanes are conformed to. */
  bpm: number;
  /** If set (and different from bpm), the transition glides to this tempo. */
  rampTo: number | null;
  lanes: LanePlan[];
  pre: Float32Array[] | null;
  post: Float32Array[] | null;
  preGain: number;
  postGain: number;
  /** Samples of shared audio at each junction. */
  overlap: number;
  /** Fade the very start of `pre` / end of `post` (previews start mid-song). */
  edgeFade: number;
  limiter: boolean;
}

export interface MixResult {
  channels: Float32Array[];
  /** Output seconds where the transition starts / ends. */
  transitionStart: number;
  transitionEnd: number;
  duration: number;
  /** Max gain reduction applied by the limiter, dB (≤ 0). */
  limiterDb: number;
}

const FILTER_Q = 1.1;
const CONTROL_BLOCK = 32;

function laneGainAt(l: LanePlan, x: number): number {
  if (x < l.start || x >= l.end) return 0;
  let g = 1;
  if (l.inShape !== 'cut' && l.fadeIn > 0 && x < l.start + l.fadeIn) {
    const u = (x - l.start) / l.fadeIn;
    g *= l.inShape === 'fade' ? Math.sin((Math.PI / 2) * u) : Math.min(1, 2.5 * u);
  }
  if (l.outShape !== 'cut' && l.fadeOut > 0 && x > l.end - l.fadeOut) {
    const u = (l.end - x) / l.fadeOut;
    g *= l.outShape === 'fade' ? Math.sin((Math.PI / 2) * u) : Math.min(1, 2.5 * u);
  }
  return g;
}

/** Envelope value of a lane at bar position x (for UI drawing and ring brightness). */
export const laneLevel = laneGainAt;

function renderLane(l: LanePlan, out: Float32Array[], barSamples: number, sampleRate: number): void {
  const L = l.channels[0]?.length ?? 0;
  if (L === 0) return;
  const total = out[0].length;
  const s0 = Math.max(0, Math.round(l.start * barSamples));
  const s1 = Math.min(total, Math.round(l.end * barSamples));
  if (s1 <= s0) return;
  const anchor = Math.round(l.anchorBar * barSamples);
  const C = out.length;
  const lp = Array.from({ length: C }, () => new Biquad());
  const hp = Array.from({ length: C }, () => new Biquad());
  const nyq = sampleRate / 2;
  let lpOn = false;
  let hpOn = false;

  for (let blk = s0; blk < s1; blk += CONTROL_BLOCK) {
    const end = Math.min(s1, blk + CONTROL_BLOCK);
    const x0 = blk / barSamples;
    const x1 = end / barSamples;
    const g0 = laneGainAt(l, x0) * l.gain;
    const g1 = laneGainAt(l, Math.min(x1, l.end - 1e-9)) * l.gain;

    // Filter sweeps: LPF opening on entry, HPF closing in on exit.
    const inFilter = l.inShape === 'filter' && l.fadeIn > 0 && x0 < l.start + l.fadeIn;
    const outFilter = l.outShape === 'filter' && l.fadeOut > 0 && x0 > l.end - l.fadeOut;
    if (inFilter) {
      const u = Math.max(0, (x0 - l.start) / l.fadeIn);
      const fc = 180 * Math.pow((nyq * 0.9) / 180, u * u);
      for (const f of lp) f.set('lowpass', fc, FILTER_Q, sampleRate);
      if (!lpOn) for (const f of lp) f.reset();
      lpOn = true;
    } else lpOn = false;
    if (outFilter) {
      const u = Math.max(0, (l.end - x0) / l.fadeOut);
      const fc = 25 * Math.pow(7000 / 25, Math.pow(1 - u, 1.6));
      for (const f of hp) f.set('highpass', fc, FILTER_Q, sampleRate);
      if (!hpOn) for (const f of hp) f.reset();
      hpOn = true;
    } else hpOn = false;

    const span = end - blk;
    for (let c = 0; c < C; c++) {
      const src = l.channels[Math.min(c, l.channels.length - 1)];
      const dst = out[c];
      const lpc = lp[c];
      const hpc = hp[c];
      let idx = (((blk - anchor) % L) + L) % L;
      for (let i = 0; i < span; i++) {
        let v = src[idx];
        if (lpOn) v = lpc.process(v);
        if (hpOn) v = hpc.process(v);
        dst[blk + i] += v * (g0 + ((g1 - g0) * i) / span);
        if (++idx === L) idx = 0;
      }
    }
  }
}

function mono2(chs: Float32Array[] | null, C: number): Float32Array[] | null {
  if (!chs) return null;
  return Array.from({ length: C }, (_, c) => chs[Math.min(c, chs.length - 1)]);
}

export function mixdown(plan: MixPlan): MixResult {
  const { sampleRate: sr, bars, beatsPerBar, bpm } = plan;
  const C = 2;
  const barSec = (60 * beatsPerBar) / bpm;
  const barSamples = barSec * sr;
  const transLen = Math.round(bars * barSamples);

  let trans: Float32Array[] = Array.from({ length: C }, () => new Float32Array(transLen));
  for (const lane of plan.lanes) renderLane({ ...lane, channels: mono2(lane.channels, C)! }, trans, barSamples, sr);

  if (plan.rampTo && Math.abs(plan.rampTo - bpm) > 1e-6) {
    const ramp: Ramp = { bars, from: bpm, to: plan.rampTo, beatsPerBar };
    const outLen = Math.round(rampTime(ramp, bars) * sr);
    trans = warp(trans, outLen, (t) => rampBars(ramp, t / sr) * barSamples);
  }

  const pre = mono2(plan.pre, C);
  const post = mono2(plan.post, C);
  const ov = plan.overlap;
  const preLen = pre ? pre[0].length : 0;
  const postLen = post ? post[0].length : 0;
  const tLen = trans[0].length;
  const preOv = pre ? Math.min(ov, preLen, tLen) : 0;
  const postOv = post ? Math.min(ov, postLen, tLen) : 0;
  const tStart = preLen - preOv;
  const total = tStart + tLen + postLen - postOv;
  const out = Array.from({ length: C }, () => new Float32Array(total));

  for (let c = 0; c < C; c++) {
    const o = out[c];
    if (pre) {
      const p = pre[c];
      const g = plan.preGain;
      for (let i = 0; i < preLen; i++) {
        let w = g;
        if (i < plan.edgeFade) w *= i / plan.edgeFade;
        if (i >= tStart) w *= 1 - (i - tStart + 0.5) / preOv;
        o[i] += p[i] * w;
      }
    }
    const t = trans[c];
    for (let i = 0; i < tLen; i++) {
      let w = 1;
      if (i < preOv) w = (i + 0.5) / preOv;
      if (i >= tLen - postOv) w *= (tLen - i - 0.5) / postOv;
      o[tStart + i] += t[i] * w;
    }
    if (post) {
      const p = post[c];
      const g = plan.postGain;
      const off = tStart + tLen - postOv;
      for (let i = 0; i < postLen; i++) {
        let w = g;
        if (i < postOv) w *= (i + 0.5) / postOv;
        const fromEnd = postLen - i;
        if (fromEnd < plan.edgeFade) w *= fromEnd / plan.edgeFade;
        o[off + i] += p[i] * w;
      }
    }
  }

  const minGain = plan.limiter ? limit(out, sr) : 1;
  return {
    channels: out,
    transitionStart: tStart / sr,
    transitionEnd: (tStart + tLen) / sr,
    duration: total / sr,
    limiterDb: 20 * Math.log10(minGain),
  };
}
