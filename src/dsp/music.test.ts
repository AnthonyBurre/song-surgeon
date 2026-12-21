// End-to-end checks on the synthesised demo tracks: they have a known tempo,
// downbeat and key, so the analysis has to land on them exactly.
import { describe, it, expect } from 'vitest';
import { demoA, demoB } from './demo';
import { analyzeTrack } from './analysis';
import { barLength } from './tempo';
import { separate } from './separate';
import { downmix, rms } from './features';
import { matchLayers } from './match';
import { mixdown } from './mixdown';

const SR = 44100;
const A = demoA(SR);
const B = demoB(SR);
const monoA = downmix(A.channels);
const monoB = downmix(B.channels);
const anA = analyzeTrack(monoA, SR);
const anB = analyzeTrack(monoB, SR);

function phaseError(found: number, truth: number, bar: number) {
  const d = (((found - truth) % bar) + bar) % bar;
  return Math.min(d, bar - d);
}

describe('beat grid', () => {
  it('finds exact tempi', () => {
    expect(anA.grid.bpm).toBe(124);
    expect(anB.grid.bpm).toBe(128);
  });
  it('finds the downbeat within 12 ms', () => {
    expect(phaseError(anA.grid.downbeat, 0.21, barLength(anA.grid))).toBeLessThan(0.012);
    expect(phaseError(anB.grid.downbeat, 0.48, barLength(anB.grid))).toBeLessThan(0.012);
  });
});

describe('key', () => {
  it('reads the demo keys', () => {
    expect(anA.key.camelot).toBe('8A');
    expect(anB.key.camelot).toBe('12A');
  });
});

function cropLoop(channels: Float32Array[], startSec: number, bars: number, bpm: number) {
  const len = Math.round(((bars * 240) / bpm) * SR);
  const xf = Math.round(0.012 * SR);
  const a = Math.round(startSec * SR);
  return { len, xf, channels: channels.map((c) => c.slice(a, a + len + xf)) };
}

describe('separation', () => {
  const crop = cropLoop(A.channels, 0.21 + 40 * (240 / 124), 4, 124);
  const layers = separate({ channels: crop.channels, sampleRate: SR, loopLength: crop.len, crossfade: crop.xf, bars: 4, detail: 'balanced' });

  it('produces several musically labelled layers', () => {
    const roles = layers.map((l) => l.role);
    expect(layers.length).toBeGreaterThanOrEqual(4);
    expect(roles).toContain('kick');
    expect(roles).toContain('bass');
    expect(layers.every((l) => l.channels.length === 2 && l.channels[0].length === crop.len)).toBe(true);
  });

  it('layers sum back to the loop', () => {
    const sum = new Float32Array(crop.len);
    for (const l of layers) for (let i = 0; i < crop.len; i++) sum[i] += l.channels[0][i];
    const ref = crop.channels[0];
    let err = 0;
    for (let i = 1000; i < crop.len; i++) err += (sum[i] - ref[i]) ** 2;
    const snr = 10 * Math.log10((rms(ref.subarray(1000, crop.len)) ** 2 * (crop.len - 1000)) / err);
    expect(snr).toBeGreaterThan(40);
  });

  it('pairs analogues across songs', () => {
    const cropB = cropLoop(B.channels, 0.48 + 16 * (240 / 128), 4, 128);
    const lb = separate({ channels: cropB.channels, sampleRate: SR, loopLength: cropB.len, crossfade: cropB.xf, bars: 4, detail: 'balanced' });
    const pairs = matchLayers(layers, lb, 1);
    const kickPair = pairs.find((p) => layers[p.a].role === 'kick');
    expect(kickPair && lb[kickPair.b].role).toBe('kick');
  });
});

describe('mixdown', () => {
  it('lays out pre → transition → post with a ramp', () => {
    const bar = Math.round((240 / 124) * SR);
    const lane = { channels: [new Float32Array(bar * 4).fill(0.1)], anchorBar: 0, start: 0, end: 8, fadeIn: 0, fadeOut: 4, inShape: 'cut' as const, outShape: 'fade' as const, gain: 1 };
    const res = mixdown({
      sampleRate: SR,
      bars: 8,
      beatsPerBar: 4,
      bpm: 124,
      rampTo: 128,
      lanes: [lane],
      pre: [new Float32Array(SR)],
      post: [new Float32Array(SR)],
      preGain: 1,
      postGain: 1,
      overlap: 441,
      edgeFade: 0,
      limiter: true,
    });
    expect(res.transitionStart).toBeCloseTo((SR - 441) / SR, 4);
    const t = res.transitionEnd - res.transitionStart;
    expect(t).toBeLessThan((8 * 240) / 124);
    expect(t).toBeGreaterThan((8 * 240) / 128);
  });
});

describe('separation quality vs. the true stems', () => {
  // Unlimited masters so correlation isn't distorted by the limiter.
  const track = demoA(SR, true);
  const crop = cropLoop(track.channels, 0.21 + 40 * (240 / 124), 4, 124);
  const layers = separate({ channels: crop.channels, sampleRate: SR, loopLength: crop.len, crossfade: crop.xf, bars: 4, detail: 'balanced' });
  const a = Math.round((0.21 + 40 * (240 / 124)) * SR);
  const stem = (name: string) => downmix(track.stems![name]).slice(a, a + crop.len);
  const corr = (x: Float32Array, y: Float32Array) => {
    let d = 0;
    let nx = 0;
    let ny = 0;
    for (let i = 2000; i < x.length; i++) {
      d += x[i] * y[i];
      nx += x[i] * x[i];
      ny += y[i] * y[i];
    }
    return d / Math.sqrt(nx * ny);
  };
  const best = (name: string) => Math.max(...layers.map((l) => corr(downmix(l.channels), stem(name))));

  it('isolates the drums', () => {
    expect(best('kick')).toBeGreaterThan(0.9);
    expect(best('clap')).toBeGreaterThan(0.75);
    expect(best('hats')).toBeGreaterThan(0.75);
  });
  it('finds the bass and the chords', () => {
    expect(best('bass')).toBeGreaterThan(0.6);
    expect(best('chords')).toBeGreaterThan(0.3);
  });
});

describe('a rolling bassline gets a layer of its own', () => {
  // Demo B's bass plays the 16ths between kicks, sharing the kick's sub bins.
  const track = demoB(SR, true);
  const start = 0.48 + 16 * (240 / 128);
  const crop = cropLoop(track.channels, start, 4, 128);
  const layers = separate({ channels: crop.channels, sampleRate: SR, loopLength: crop.len, crossfade: crop.xf, bars: 4, detail: 'balanced' });
  const a = Math.round(start * SR);
  const stem = (name: string) => downmix(track.stems![name]).slice(a, a + crop.len);
  const corr = (x: Float32Array, y: Float32Array) => {
    let d = 0;
    let nx = 0;
    let ny = 0;
    for (let i = 2000; i < x.length; i++) {
      d += x[i] * y[i];
      nx += x[i] * x[i];
      ny += y[i] * y[i];
    }
    return d / Math.sqrt(nx * ny);
  };
  it('separates bass from kick', () => {
    const bass = layers.find((l) => l.role === 'bass');
    expect(bass).toBeTruthy();
    expect(corr(downmix(bass!.channels), stem('bass'))).toBeGreaterThan(0.35);
    const kick = layers.find((l) => l.role === 'kick')!;
    expect(corr(downmix(kick.channels), stem('kick'))).toBeGreaterThan(0.9);
  });
});
