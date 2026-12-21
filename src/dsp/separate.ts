// Loop → layers.
//
// 1. The bar-aligned crop is closed into a seamless loop (wrap crossfade) and
//    analysed *as a cycle*: it is padded with its own wrap-around, so the first
//    and last STFT frames see exactly what a listener hears at the loop seam.
// 2. HPSS splits the spectrogram into a percussive and a tonal stream.
// 3. Each stream is factorised with KL-NMF on a log-frequency band axis (6–7×
//    cheaper than linear bins, same musical resolution). Drum templates are
//    seeded with sub / body / top priors; tone templates with register priors.
// 4. Score-informed kick body: one tonal component's activation is pinned to
//    the kick's decaying envelope, so the kick's sustained boom (which HPSS
//    calls "harmonic") is pulled back into the kick.
// 4b. Kick vs. bassline in the sub: the low tonal component that remains still
//    holds both (same few bins). A beat-level repetition model separates them —
//    the kick is the same on every beat, the bassline follows the chords — so
//    the kick's part goes to the kick and the rest stays a bassline.
// 5. Regrouping by co-activation: tonal components that ring out after a drum
//    hit join that drum; tonal components sharing a rhythmic fingerprint on the
//    bar grid fuse into one instrument; inaudible scraps are folded away.
// 6. Each group becomes a soft mask over the original complex STFT of every
//    channel. Masks sum to one everywhere, so the layers add back up to the
//    loop exactly — nothing is lost.

import { stft, magnitude, applyMask, type Stft } from './stft';
import { hpss } from './hpss';
import { nmf, mulberry32, type NmfResult } from './nmf';
import { loopTrim, circularPad } from './loop';
import {
  ringEnvelope,
  spectralSummary,
  stepPattern,
  rms,
  peakAbs,
  downmix,
  cosine,
} from './features';
import { chromaOf, tonality as tonalityOf, detectKey, type KeyInfo } from './key';

export type Stream = 'perc' | 'tonal' | 'mixed';
export type Role = 'kick' | 'snare' | 'hats' | 'perc' | 'bass' | 'chords' | 'lead' | 'texture' | 'mix';
export type Detail = 'coarse' | 'balanced' | 'fine';

export interface LayerData {
  channels: Float32Array[];
  stream: Stream;
  role: Role;
  /** RMS of the mono layer. */
  energy: number;
  /** Fraction of the loop's power carried by this layer. */
  share: number;
  peak: number;
  centroid: number;
  lowRatio: number;
  bands: Float32Array;
  envelope: Float32Array;
  pattern: Float32Array;
  chroma: Float32Array;
  tonality: number;
  key: KeyInfo | null;
}

export interface SeparateInput {
  /** Crop of every channel: `loopLength + crossfade` samples starting on a downbeat. */
  channels: Float32Array[];
  sampleRate: number;
  loopLength: number;
  crossfade: number;
  bars: number;
  detail: Detail;
}

export type Progress = (fraction: number, stage: string) => void;

const FFT = 2048;
const HOP = 512;
const ITERATIONS = 140;
const MASK_POWER = 2;

interface DetailConfig {
  /** Frequency priors (Hz) for the drum components. */
  perc: [number, number][];
  /** Register priors (Hz) for the over-segmented upper tonal components. */
  upper: [number, number][];
  /** Rhythmic-fingerprint correlation above which tonal components fuse. */
  rhythmSim: number;
  mergeSim: number;
  /** Layers below this perceptual share are folded into a neighbour. */
  minShare: number;
}

const DETAIL: Record<Detail, DetailConfig> = {
  coarse: {
    perc: [[0, 180], [180, 20000]],
    upper: [[200, 20000]],
    rhythmSim: 0.8,
    mergeSim: 0.9,
    minShare: 0.03,
  },
  balanced: {
    perc: [[0, 150], [150, 4500], [4500, 20000]],
    upper: [[200, 900], [700, 3000], [2500, 20000]],
    rhythmSim: 0.93,
    mergeSim: 0.93,
    minShare: 0.01,
  },
  fine: {
    perc: [[0, 120], [120, 1500], [1500, 6000], [6000, 20000]],
    upper: [[200, 600], [500, 1400], [1200, 3500], [3000, 20000]],
    rhythmSim: 0.97,
    mergeSim: 0.97,
    minShare: 0.004,
  },
};

const STREAM_PRESENCE = 0.03;

// --- Log-frequency band axis ----------------------------------------------

interface BandMap {
  /** Band index for every linear bin. */
  bandOf: Int32Array;
  /** Centre frequency of every band. */
  centre: Float32Array;
  count: number;
}

const bandMaps = new Map<string, BandMap>();

/** Bins below 400 Hz are kept individually; above, grouped into 1/24-octave bands. */
export function bandMap(bins: number, sampleRate: number, fftSize: number): BandMap {
  const key = `${bins}:${sampleRate}:${fftSize}`;
  const cached = bandMaps.get(key);
  if (cached) return cached;
  const binHz = sampleRate / fftSize;
  const split = 400;
  const perOctave = 24;
  const bandOf = new Int32Array(bins);
  const centres: number[] = [];
  let lastBand = -1;
  let lastKey = '';
  for (let b = 0; b < bins; b++) {
    const f = b * binHz;
    const k = f < split ? `b${b}` : `l${Math.floor(Math.log2(f / split) * perOctave)}`;
    if (k !== lastKey) {
      lastBand++;
      lastKey = k;
      centres.push(f);
    } else {
      centres[lastBand] = 0.5 * (centres[lastBand] + f);
    }
    bandOf[b] = lastBand;
  }
  const map = { bandOf, centre: Float32Array.from(centres), count: lastBand + 1 };
  bandMaps.set(key, map);
  return map;
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

function template(map: BandMap, lo: number, hi: number): Float32Array {
  const w = new Float32Array(map.count);
  for (let j = 0; j < map.count; j++) {
    const f = Math.max(10, map.centre[j]);
    const a = lo <= 0 ? 1 : sigmoid((Math.log2(f) - Math.log2(lo)) / 0.12);
    const b = hi >= 20000 ? 1 : sigmoid((Math.log2(hi) - Math.log2(f)) / 0.12);
    w[j] = 0.015 + a * b;
  }
  return w;
}

// --- Core -----------------------------------------------------------------

interface Candidate {
  mask: Float32Array; // frame-major, linear bins
  stream: Stream;
  /** Mean linear band magnitude — for similarity. */
  spectrum: Float32Array;
  /** Perceptual (A-weighted) power share of the loop. */
  share: number;
  /** Perceptual level per frame — for co-activation. */
  act: Float32Array;
  centroid: number;
  /**
   * Unweighted power share, set on a bassline split off the kick: A-weighting
   * all but mutes sub-bass, which mustn't make the bass look too quiet to keep.
   */
  rawShare?: number;
}

/** How STFT frames map onto the loop, for folding activations onto the bar grid. */
interface Fold {
  pad: number;
  loopLength: number;
  bars: number;
}

const RHYTHM_STEPS = 32;

/** Fold a 32-step bar fingerprint onto one beat (8 steps). */
function beatShape(r: Float32Array): Float32Array {
  const out = new Float32Array(8);
  for (let i = 0; i < r.length; i++) out[i % 8] += r[i];
  return out;
}

/**
 * Rhythmic fingerprint: activation folded onto a 32-step bar (averaged over the
 * loop's bars). Instruments in loop music have characteristic gates — off-beat
 * bass, chord stabs, 16th arps, sustained pads — that survive chord changes,
 * which is exactly what spectral templates alone can't see.
 */
function rhythmOf(act: Float32Array, fold: Fold): Float32Array {
  const out = new Float32Array(RHYTHM_STEPS);
  const cnt = new Float32Array(RHYTHM_STEPS);
  const barLen = fold.loopLength / fold.bars;
  for (let t = 0; t < act.length; t++) {
    const centre = t * HOP + FFT / 2 - fold.pad;
    if (centre < 0 || centre >= fold.loopLength) continue;
    const step = Math.floor(((centre % barLen) / barLen) * RHYTHM_STEPS) % RHYTHM_STEPS;
    out[step] += act[t];
    cnt[step] += 1;
  }
  for (let i = 0; i < RHYTHM_STEPS; i++) out[i] /= cnt[i] || 1;
  return out;
}

/** A-weighting power gain per linear bin, so shares reflect what we hear, not sub-bass power. */
function aWeights(bins: number, sampleRate: number, fftSize: number): Float32Array {
  const w = new Float32Array(bins);
  for (let b = 1; b < bins; b++) {
    const f = (b * sampleRate) / fftSize;
    const f2 = f * f;
    const ra = (12194 ** 2 * f2 * f2) / ((f2 + 20.6 ** 2) * Math.sqrt((f2 + 107.7 ** 2) * (f2 + 737.9 ** 2)) * (f2 + 12194 ** 2));
    w[b] = (ra * 1.2589) ** 2;
  }
  return w;
}

function weightedPower(mag: Float32Array, mask: Float32Array | null, aw: Float32Array, bins: number): number {
  let s = 0;
  for (let i = 0; i < mag.length; i++) {
    const v = mask ? mag[i] * mask[i] : mag[i];
    s += v * v * aw[i % bins];
  }
  return s;
}

function bandMatrix(mag: Float32Array, mask: Float32Array | null, frames: number, bins: number, map: BandMap): Float32Array {
  const F = map.count;
  const V = new Float32Array(F * frames);
  for (let t = 0; t < frames; t++) {
    const row = t * bins;
    for (let b = 0; b < bins; b++) {
      const v = mask ? mag[row + b] * mask[row + b] : mag[row + b];
      V[map.bandOf[b] * frames + t] += v;
    }
  }
  return V;
}

/** Turn grouped NMF components into linear-bin masks, scaled by the stream mask. */
function groupMasks(
  fit: NmfResult,
  groups: number[][],
  streamMask: Float32Array,
  frames: number,
  bins: number,
  map: BandMap,
): Float32Array[] {
  const { W, H, K, F } = fit;
  const T = frames;
  const contrib = new Float32Array(K * F * T);
  const total = new Float32Array(F * T);
  for (let k = 0; k < K; k++) {
    for (let f = 0; f < F; f++) {
      const w = W[f * K + k];
      const base = (k * F + f) * T;
      for (let t = 0; t < T; t++) {
        const v = Math.pow(w * H[k * T + t], MASK_POWER);
        contrib[base + t] = v;
        total[f * T + t] += v;
      }
    }
  }
  return groups.map((g) => {
    const mask = new Float32Array(frames * bins);
    for (let t = 0; t < T; t++) {
      for (let b = 0; b < bins; b++) {
        const f = map.bandOf[b];
        const tot = total[f * T + t];
        let share: number;
        if (tot <= 1e-30) share = 1 / groups.length;
        else {
          let s = 0;
          for (const k of g) s += contrib[(k * F + f) * T + t];
          share = s / tot;
        }
        const i = t * bins + b;
        mask[i] = streamMask[i] * share;
      }
    }
    return mask;
  });
}

function pearson(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  const d = Math.sqrt(da * db);
  return d > 0 ? num / d : 0;
}

/** Tonal components centred below this (Hz) can hold a kick's sub tail. */
const LOW_TONAL_HZ = 200;
/** Tonal pieces centred below this (Hz) are one bass instrument. */
const BASS_REGISTER_HZ = 260;
/** A bassline split off the kick stands on its own above this unweighted share. */
const MIN_BASS_RAW = 0.02;
/** Repetition model: positions per beat, and the percentile taken across beats. */
const REP_PHASES = 24;
const REP_PERCENTILE = 0.25;

/** The share that decides whether a layer is too quiet to stand on its own. */
function keepShare(c: Candidate): number {
  const raw = c.rawShare ?? 0;
  return Math.max(c.share, raw >= MIN_BASS_RAW ? raw : 0);
}

/** Unweighted power of a mask's portion of the loop. */
function plainShare(mask: Float32Array, mag: Float32Array): number {
  let num = 0;
  let den = 0;
  for (let i = 0; i < mag.length; i++) {
    const p = mag[i] * mag[i];
    num += p * mask[i] * mask[i];
    den += p;
  }
  return den > 0 ? num / den : 0;
}

/**
 * Beat-level repetition model of one component (cf. REPET). For every bin and
 * position in the beat, take the level the component reaches on nearly every
 * beat of the loop (a low percentile across beats). A kick is the same on every
 * beat; a bassline follows the chords, so in any one bin it's missing on some
 * beats. Returns, per STFT cell, the share (0..1) the repeating part explains —
 * the kick's — or null if the loop has too few beats to tell them apart.
 */
function repetitionGate(mask: Float32Array, mag: Float32Array, frames: number, bins: number, fold: Fold): Float32Array | null {
  const beats = fold.bars * 4;
  if (beats < 8) return null;
  const beatLen = fold.loopLength / beats;
  const P = REP_PHASES;
  const phaseOf = new Int32Array(frames);
  const beatOf = new Int32Array(frames);
  for (let t = 0; t < frames; t++) {
    const centre = t * HOP + FFT / 2 - fold.pad;
    const pos = ((centre % fold.loopLength) + fold.loopLength) % fold.loopLength;
    beatOf[t] = Math.min(beats - 1, Math.floor(pos / beatLen));
    phaseOf[t] = Math.min(P - 1, Math.floor(((pos - beatOf[t] * beatLen) / beatLen) * P));
  }
  // Average each (beat, phase) cell first, so every beat counts once.
  const sum = new Float32Array(beats * P * bins);
  const cnt = new Float32Array(beats * P);
  for (let t = 0; t < frames; t++) {
    const cell = beatOf[t] * P + phaseOf[t];
    cnt[cell]++;
    for (let b = 0; b < bins; b++) sum[cell * bins + b] += mag[t * bins + b] * mask[t * bins + b];
  }
  const repeating = new Float32Array(P * bins);
  const vals = new Float32Array(beats);
  for (let p = 0; p < P; p++)
    for (let b = 0; b < bins; b++) {
      let n = 0;
      for (let k = 0; k < beats; k++) {
        const c = cnt[k * P + p];
        if (c > 0) vals[n++] = sum[(k * P + p) * bins + b] / c;
      }
      if (!n) continue;
      const sorted = vals.subarray(0, n).sort();
      repeating[p * bins + b] = sorted[Math.floor(REP_PERCENTILE * (n - 1))];
    }
  const gate = new Float32Array(frames * bins);
  for (let t = 0; t < frames; t++)
    for (let b = 0; b < bins; b++) {
      const y = mag[t * bins + b] * mask[t * bins + b];
      gate[t * bins + b] = y > 1e-12 ? Math.min(1, repeating[phaseOf[t] * bins + b] / y) : 1;
    }
  return gate;
}

/** Peak-hold with exponential decay: turns attack spikes into note envelopes. */
function decayed(x: Float32Array, frames: number): Float32Array {
  const k = Math.exp(-1 / frames);
  const out = new Float32Array(x.length);
  let e = 0;
  for (let pass = 0; pass < 2; pass++)
    for (let i = 0; i < x.length; i++) {
      e = Math.max(x[i], e * k);
      out[i] = e;
    }
  return out;
}

function candidate(
  mask: Float32Array,
  stream: Stream,
  mag: Float32Array,
  aw: Float32Array,
  total: number,
  frames: number,
  bins: number,
  map: BandMap,
  binHz: number,
): Candidate {
  const spectrum = new Float32Array(map.count);
  const act = new Float32Array(frames);
  let power = 0;
  let num = 0;
  let den = 0;
  for (let t = 0; t < frames; t++) {
    const row = t * bins;
    let a = 0;
    for (let b = 0; b < bins; b++) {
      const v = mag[row + b] * mask[row + b];
      spectrum[map.bandOf[b]] += v;
      const p = v * v * aw[b];
      a += p;
      num += b * binHz * v * v;
      den += v * v;
    }
    act[t] = Math.sqrt(a);
    power += a;
  }
  return { mask, stream, spectrum, share: total > 0 ? power / total : 0, act, centroid: den > 0 ? num / den : 0 };
}

function merge(into: Candidate, from: Candidate, stream: Stream): Candidate {
  for (let i = 0; i < into.mask.length; i++) into.mask[i] += from.mask[i];
  for (let i = 0; i < into.spectrum.length; i++) into.spectrum[i] += from.spectrum[i];
  const act = new Float32Array(into.act.length);
  for (let i = 0; i < act.length; i++) act[i] = Math.hypot(into.act[i], from.act[i]);
  const w = into.share + from.share || 1;
  return {
    mask: into.mask,
    stream,
    spectrum: into.spectrum,
    share: into.share + from.share,
    act,
    centroid: (into.centroid * into.share + from.centroid * from.share) / w,
  };
}

function mergedStream(a: Candidate, b: Candidate): Stream {
  if (a.stream === b.stream) return a.stream;
  const minor = Math.min(a.share, b.share) / (a.share + b.share || 1);
  return minor < 0.25 ? (a.share >= b.share ? a.stream : b.stream) : 'mixed';
}

/**
 * Regroup and tidy candidates:
 *  1. Co-activation: low tonal components that pulse with the kick are the
 *     kick's sustained body (HPSS calls any decaying sine "harmonic") — give
 *     them back to the kick.
 *  2. Merge near-identical spectra within a stream.
 *  3. Fold layers too quiet to matter into their most similar neighbour.
 */
function regroup(cands: Candidate[], cfg: DetailConfig, fold: Fold): Candidate[] {
  let list = [...cands];
  // The kick: the lowest drum component (its centroid includes the click, so
  // it can sit well above the body's fundamental).
  let kick: Candidate | null = null;
  for (const c of list) if (c.stream === 'perc' && c.centroid < 400 && (!kick || c.centroid < kick.centroid)) kick = c;
  if (kick) {
    // The body rings on after the click. Two tests: frame-by-frame
    // co-activation with the kick's decaying envelope, or — for a sub tail that
    // swells a step after the attack — a per-beat shape that sits mostly in the
    // half-beat following the kick.
    const env = decayed(kick.act, 12);
    const kickBeat = beatShape(rhythmOf(kick.act, fold));
    const kickPeak = kickBeat.indexOf(Math.max(...kickBeat));
    const body = list.filter((c) => {
      if (c.stream !== 'tonal' || c.centroid >= 130) return false;
      if (pearson(c.act, env) > 0.5) return true;
      // Already split against the kick: what's left off the beat is the bassline.
      if (c.rawShare !== undefined) return false;
      const shape = beatShape(rhythmOf(c.act, fold));
      let after = 0;
      let total = 0;
      for (let i = 0; i < 8; i++) {
        total += shape[i];
        if ((i - kickPeak + 8) % 8 < 4) after += shape[i];
      }
      return total > 0 && after / total > 0.62;
    });
    let merged = kick;
    for (const c of body) merged = merge(merged, c, 'perc');
    list = list.filter((c) => !body.includes(c)).map((c) => (c === kick ? merged : c));
  }

  // Same idea for every other drum: a tonal component that rises and decays
  // with a drum hit is that hit's ring-out (clap reverb, tom tone, hat sizzle).
  for (const drum of list.filter((c) => c.stream === 'perc')) {
    const env = decayed(drum.act, 10);
    const tails = list.filter((c) => c.stream === 'tonal' && pearson(c.act, env) > 0.6);
    if (!tails.length) continue;
    let merged = drum;
    for (const t of tails) merged = merge(merged, t, 'perc');
    list = list.filter((c) => !tails.includes(c)).map((c) => (c === drum ? merged : c));
  }

  // Tonal components → instruments: agglomerate by rhythmic fingerprint,
  // within a plausible register span.
  for (;;) {
    let best = -Infinity;
    let bi = -1;
    let bj = -1;
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.stream !== 'tonal' || b.stream !== 'tonal') continue;
        if (Math.abs(Math.log2((a.centroid + 1) / (b.centroid + 1))) > 1) continue;
        const sim = pearson(rhythmOf(a.act, fold), rhythmOf(b.act, fold));
        if (sim > best) {
          best = sim;
          bi = i;
          bj = j;
        }
      }
    if (bi < 0 || best < cfg.rhythmSim) break;
    list[bi] = merge(list[bi], list[bj], 'tonal');
    list = list.filter((_, k) => k !== bj);
  }

  // One bassline, one ring: tonal pieces in the bass register (the sub split
  // off the kick, the body above it) are the same instrument.
  const bassReg = list.filter((c) => c.stream === 'tonal' && c.centroid < BASS_REGISTER_HZ);
  if (bassReg.length > 1) {
    let bass = bassReg[0];
    for (const c of bassReg.slice(1)) {
      const raw = Math.max(bass.rawShare ?? 0, c.rawShare ?? 0);
      bass = { ...merge(bass, c, 'tonal'), rawShare: raw || undefined };
    }
    list = [...list.filter((c) => !bassReg.includes(c)), bass];
  }

  let changed = true;
  while (changed && list.length > 1) {
    changed = false;
    outer: for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.stream !== b.stream) continue;
        if (cosine(a.spectrum, b.spectrum) > cfg.mergeSim && pearson(a.act, b.act) > 0.6) {
          list[i] = merge(a, b, a.stream);
          list.splice(j, 1);
          changed = true;
          break outer;
        }
      }
  }

  while (list.length > 1) {
    let mi = 0;
    list.forEach((c, i) => {
      if (keepShare(c) < keepShare(list[mi])) mi = i;
    });
    if (keepShare(list[mi]) >= cfg.minShare) break;
    const small = list[mi];
    let target = -1;
    let best = -Infinity;
    list.forEach((c, i) => {
      if (i === mi) return;
      const s = cosine(small.spectrum, c.spectrum) + (c.stream === small.stream ? 0.3 : 0);
      if (s > best) {
        best = s;
        target = i;
      }
    });
    list[target] = merge(list[target], small, mergedStream(list[target], small));
    list = list.filter((_, i) => i !== mi);
  }
  return list;
}

export function inferRole(stream: Stream, centroid: number, lowRatio: number, tonality: number): Role {
  if (stream === 'perc') {
    if (lowRatio > 0.45 || centroid < 260) return 'kick';
    if (centroid > 6500) return 'hats';
    if (centroid > 3200) return 'perc';
    return 'snare';
  }
  if (stream === 'tonal') {
    if (lowRatio > 0.4 || centroid < 320) return 'bass';
    if (tonality < 0.035) return 'texture';
    if (centroid < 1600) return 'chords';
    return 'lead';
  }
  return 'mix';
}

/** Everything the UI and matcher need to know about one rendered layer. */
export function describeLayer(
  channels: Float32Array[],
  stream: Stream,
  sampleRate: number,
  bars: number,
  totalPower: number,
): LayerData {
  const mono = downmix(channels);
  const energy = rms(mono);
  const { centroid, lowRatio, bands } = spectralSummary(mono, sampleRate);
  const chroma = chromaOf(mono, sampleRate, { sustainOnly: false });
  const tonality = tonalityOf(chroma);
  const role = inferRole(stream, centroid, lowRatio, tonality);
  const key = stream !== 'perc' && tonality > 0.035 && role !== 'texture' ? detectKey(chroma) : null;
  return {
    channels,
    stream,
    role,
    energy,
    share: totalPower > 0 ? (energy * energy) / totalPower : 0,
    peak: peakAbs(mono),
    centroid,
    lowRatio,
    bands,
    envelope: ringEnvelope(mono),
    pattern: stepPattern(mono, Math.max(1, Math.round(bars * 16))),
    chroma,
    tonality,
    key,
  };
}

function circularStfts(loops: Float32Array[], pad: number): Stft[] {
  return loops.map((l) => stft(circularPad(l, pad), FFT, HOP));
}

function renderLayer(stfts: Stft[], mask: Float32Array, pad: number, length: number): Float32Array[] {
  return stfts.map((s) => applyMask(s, mask).slice(pad, pad + length));
}

function priorMatrix(map: BandMap, priors: Float32Array[]): Float32Array {
  const K = priors.length;
  const W = new Float32Array(map.count * K);
  priors.forEach((t, k) => {
    for (let f = 0; f < map.count; f++) W[f * K + k] = t[f];
  });
  return W;
}

export function separate(input: SeparateInput, progress: Progress = () => {}): LayerData[] {
  const { sampleRate, loopLength, crossfade, bars } = input;
  const cfg = DETAIL[input.detail];
  progress(0.01, 'Closing the loop');
  const loops = input.channels.map((ch) => loopTrim(ch, loopLength, crossfade));
  const mono = downmix(loops);
  // Two windows of wrap-around on each side: every real sample is covered by
  // full-weight frames that see the loop exactly as it will be heard.
  const pad = 2 * FFT;
  const stfts = circularStfts(loops, pad);
  const monoStft = loops.length === 1 ? stfts[0] : stft(circularPad(mono, pad), FFT, HOP);
  const mag = magnitude(monoStft);
  const { frames, bins } = monoStft;
  const map = bandMap(bins, sampleRate, FFT);
  const aw = aWeights(bins, sampleRate, FFT);
  const totalPower = weightedPower(mag, null, aw, bins);
  const binHz = sampleRate / FFT;

  progress(0.06, 'Splitting drums from tones');
  const { percussive, harmonic } = hpss(mag, frames, bins, { timeWidth: 19, freqWidth: 21, power: 2 });
  const percShare = weightedPower(mag, percussive, aw, bins) / totalPower;
  const tonalShare = weightedPower(mag, harmonic, aw, bins) / totalPower;

  // Drum templates: sub / body / top bands.
  const percPriors = percShare < STREAM_PRESENCE ? [template(map, 0, 20000)] : cfg.perc.map(([lo, hi]) => template(map, lo, hi));
  // Tone templates: a "kick body" seeded with the kick's own timing, a bass
  // band, and N upper components that start from the same broad template with
  // random tilt — they separate by *when* they play (chords vs. lead), which
  // frequency bands alone can't do.
  const rng = mulberry32(29);
  const upper = ([lo, hi]: [number, number]) => {
    const t = template(map, lo, hi);
    for (let f = 0; f < t.length; f++) t[f] *= 0.4 + 1.2 * rng();
    return t;
  };
  const tonalPresent = tonalShare >= STREAM_PRESENCE;
  const tonalPriors = tonalPresent
    ? [template(map, 0, 110), template(map, 0, 260), ...cfg.upper.map(upper)]
    : [template(map, 0, 20000)];
  const totalK = percPriors.length + tonalPriors.length;
  const stage = (offset: number, k: number, label: string) => (f: number) => progress(0.12 + 0.66 * ((offset + f * k) / totalK), label);

  const percV = bandMatrix(mag, percussive, frames, bins, map);
  const percFit = nmf(percV, map.count, frames, percPriors.length, {
    iterations: ITERATIONS,
    seed: 11,
    initW: priorMatrix(map, percPriors),
    onProgress: stage(0, percPriors.length, 'Factorising drums'),
  });

  const tonalV = bandMatrix(mag, harmonic, frames, bins, map);
  // Score-informed kick body: component 0's activation is *fixed* to the kick's
  // decaying envelope, so it can only absorb low energy that rings on after
  // each kick — the sustained body HPSS wrongly calls "harmonic".
  let initH: Float32Array | undefined;
  let fixedH: boolean[] | undefined;
  if (tonalPresent && percShare >= STREAM_PRESENCE) {
    initH = new Float32Array(tonalPriors.length * frames);
    const kickAct = percFit.H.subarray(0, frames);
    const env = decayed(kickAct, Math.max(2, (0.16 * sampleRate) / HOP));
    let max = 0;
    for (let t = 0; t < frames; t++) max = Math.max(max, env[t]);
    for (let t = 0; t < frames; t++) initH[t] = max > 0 ? env[t] / max : 0;
    fixedH = tonalPriors.map((_, k) => k === 0);
  }
  const tonalFit = nmf(tonalV, map.count, frames, tonalPriors.length, {
    iterations: ITERATIONS,
    seed: 23,
    initW: priorMatrix(map, tonalPriors),
    initH,
    fixedH,
    onProgress: stage(percPriors.length, tonalPriors.length, 'Factorising tones'),
  });

  progress(0.8, 'Grouping layers');
  const singles = (k: number) => Array.from({ length: k }, (_, i) => [i]);
  const percMasks = groupMasks(percFit, singles(percPriors.length), percussive, frames, bins, map);
  const tonalMasks = groupMasks(tonalFit, singles(tonalPriors.length), harmonic, frames, bins, map);
  const make = (m: Float32Array, s: Stream) => candidate(m, s, mag, aw, totalPower, frames, bins, map, binHz);
  const percCands = percMasks.map((m) => make(m, 'perc'));
  const tonalCands = tonalMasks.map((m) => make(m, 'tonal'));
  if (fixedH) {
    // Hand the kick body straight back to the kick.
    const body = tonalCands.shift()!;
    percCands[0] = merge(percCands[0], body, 'perc');
  }
  const fold: Fold = { pad, loopLength, bars };
  if (percPriors.length > 1) {
    // Split each low tonal component into the kick's part and the bassline's.
    for (let i = 0; i < tonalCands.length; i++) {
      const c = tonalCands[i];
      if (c.centroid >= LOW_TONAL_HZ) continue;
      const gate = repetitionGate(c.mask, mag, frames, bins, fold);
      if (!gate) continue;
      const toKick = new Float32Array(c.mask.length);
      const rest = new Float32Array(c.mask.length);
      for (let j = 0; j < gate.length; j++) {
        toKick[j] = c.mask[j] * gate[j];
        rest[j] = c.mask[j] - toKick[j];
      }
      percCands[0] = merge(percCands[0], make(toKick, 'tonal'), 'perc');
      tonalCands[i] = { ...make(rest, 'tonal'), rawShare: plainShare(rest, mag) };
    }
  }
  const groups = regroup([...percCands, ...tonalCands], cfg, fold);

  progress(0.86, 'Rendering layers');
  const loopPower = rms(mono) ** 2;
  const shareSum = groups.reduce((a, g) => a + g.share, 0) || 1;
  const layers = groups.map((g, i) => {
    const channels = renderLayer(stfts, g.mask, pad, loopLength);
    progress(0.86 + (0.13 * (i + 1)) / groups.length, 'Measuring layers');
    const layer = describeLayer(channels, g.stream, sampleRate, bars, loopPower);
    layer.share = g.share / shareSum;
    return layer;
  });
  progress(1, 'Done');
  return sortLayers(layers);
}

/** Innermost ring first: sort by spectral centroid (sub → air). */
export function sortLayers(layers: LayerData[]): LayerData[] {
  return layers.sort((a, b) => a.centroid - b.centroid);
}

export interface SplitInput {
  channels: Float32Array[];
  sampleRate: number;
  bars: number;
  stream: Stream;
  count: number;
  /** Power of the whole loop, so shares stay comparable with sibling layers. */
  totalPower: number;
}

/**
 * Break one layer into `count` finer layers: NMF on the layer itself (no HPSS),
 * best of three random restarts by KL divergence. The pieces sum back to the
 * layer, so the loop is still conserved.
 */
export function splitLayer(input: SplitInput, progress: Progress = () => {}): LayerData[] {
  const { channels, sampleRate, bars, count } = input;
  const length = channels[0].length;
  const pad = Math.min(2 * FFT, length);
  const stfts = circularStfts(channels, pad);
  const mono = downmix(channels);
  const monoStft = channels.length === 1 ? stfts[0] : stft(circularPad(mono, pad), FFT, HOP);
  const mag = magnitude(monoStft);
  const { frames, bins } = monoStft;
  const map = bandMap(bins, sampleRate, FFT);
  const V = bandMatrix(mag, null, frames, bins, map);

  let best: NmfResult | null = null;
  const seeds = [3, 17, 41];
  seeds.forEach((seed, i) => {
    const fit = nmf(V, map.count, frames, count, {
      iterations: ITERATIONS,
      seed,
      onProgress: (f) => progress(0.05 + 0.8 * ((i + f) / seeds.length), 'Splitting layer'),
    });
    if (!best || fit.divergence < best.divergence) best = fit;
  });
  const ones = new Float32Array(frames * bins).fill(1);
  const groups = Array.from({ length: count }, (_, k) => [k]);
  const masks = groupMasks(best!, groups, ones, frames, bins, map);
  progress(0.9, 'Rendering layers');
  const layers = masks.map((m) => describeLayer(renderLayer(stfts, m, pad, length), input.stream, sampleRate, bars, input.totalPower));
  progress(1, 'Done');
  return sortLayers(layers);
}
