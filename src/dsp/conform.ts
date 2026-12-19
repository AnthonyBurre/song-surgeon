// Conform audio to a new tempo and key.
//
// `ratio` scales duration (source BPM / target BPM); `semitones` shifts pitch.
// Both happen in one phase-vocoder pass: stretch by ratio × pitch factor, then
// resample by 1 / pitch factor. With no pitch shift there is no resampling at all.

import { stretchChannels, type TimeMap } from './stretch';
import { resample } from './resample';
import { circularPad, loopTrim } from './loop';

const SEAM = 256;

/** Conform a periodic loop. The output is exactly round(len · ratio) samples and loops seamlessly. */
export function conformLoop(channels: Float32Array[], ratio: number, semitones: number): Float32Array[] {
  const len = channels[0].length;
  const target = Math.max(1, Math.round(len * ratio));
  if (Math.abs(ratio - 1) < 1e-9 && Math.abs(semitones) < 1e-9) return channels.map((c) => c.slice());
  const pf = Math.pow(2, semitones / 12);
  // Process the loop with its own wrap-around on both sides so the vocoder is
  // fully warmed up across the seam, then cut one cycle out of the middle.
  const pad = 8192;
  const padded = channels.map((c) => circularPad(c, pad));
  const factor = ratio * pf;
  const stretchedLen = Math.round(padded[0].length * factor);
  let y = stretchChannels(padded, stretchedLen, (t) => t / factor);
  if (Math.abs(pf - 1) > 1e-9) {
    const finalLen = Math.round(padded[0].length * ratio);
    y = y.map((c) => resample(c, finalLen));
  }
  const offset = Math.round(pad * ratio);
  return y.map((c) => loopTrim(c.subarray(offset, offset + target + SEAM), target, SEAM));
}

/** Conform a stretch of linear (non-looping) audio. */
export function conformLinear(channels: Float32Array[], ratio: number, semitones: number): Float32Array[] {
  const len = channels[0].length;
  if (Math.abs(ratio - 1) < 1e-9 && Math.abs(semitones) < 1e-9) return channels.map((c) => c.slice());
  const pf = Math.pow(2, semitones / 12);
  const factor = ratio * pf;
  let y = stretchChannels(channels, Math.round(len * factor), (t) => t / factor);
  if (Math.abs(pf - 1) > 1e-9) y = y.map((c) => resample(c, Math.round(len * ratio)));
  return y;
}

/** Warp audio through an arbitrary time map (output sample → input sample). */
export function warp(channels: Float32Array[], outLength: number, map: TimeMap): Float32Array[] {
  return stretchChannels(channels, outLength, map);
}
