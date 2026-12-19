import { describe, it, expect } from 'vitest';
import { fft } from './fft';
import { stft, istft } from './stft';
import { nmf } from './nmf';
import { loopTrim, circularPad } from './loop';
import { resample } from './resample';
import { stretchRatio } from './stretch';
import { conformLoop } from './conform';
import { limit } from './filters';
import { rampBars, rampTime } from './timeline';
import { camelotCode, compatible, harmonicShift, tonicAt, detectKey, chromaOf, makeKey } from './key';

const SR = 44100;

function sine(freq: number, seconds: number, sr = SR, amp = 0.5): Float32Array {
  const x = new Float32Array(Math.round(seconds * sr));
  for (let i = 0; i < x.length; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return x;
}

/** Dominant frequency by zero crossings of a clean tone. */
function zeroCrossFreq(x: Float32Array, sr = SR): number {
  let n = 0;
  let first = -1;
  let last = -1;
  for (let i = 1; i < x.length; i++)
    if (x[i - 1] < 0 && x[i] >= 0) {
      if (first < 0) first = i;
      last = i;
      n++;
    }
  return ((n - 1) * sr) / (last - first);
}

describe('fft', () => {
  it('round-trips', () => {
    const re = Float64Array.from({ length: 1024 }, (_, i) => Math.sin(i * 0.3) + 0.2 * Math.cos(i * 1.7));
    const im = new Float64Array(1024);
    const orig = re.slice();
    fft(re, im);
    fft(re, im, true);
    for (let i = 0; i < 1024; i++) expect(re[i]).toBeCloseTo(orig[i], 9);
  });
  it('finds a bin-centred tone', () => {
    const n = 256;
    const re = Float64Array.from({ length: n }, (_, i) => Math.cos((2 * Math.PI * 10 * i) / n));
    const im = new Float64Array(n);
    fft(re, im);
    expect(Math.hypot(re[10], im[10])).toBeCloseTo(n / 2, 6);
    expect(Math.hypot(re[11], im[11])).toBeLessThan(1e-6);
  });
});

describe('stft', () => {
  it('reconstructs the interior exactly', () => {
    const x = Float32Array.from({ length: 20000 }, (_, i) => Math.sin(i * 0.01) * Math.cos(i * 0.0007));
    const y = istft(stft(x, 1024, 256));
    for (let i = 1024; i < y.length - 1024; i += 97) expect(y[i]).toBeCloseTo(x[i], 4);
  });
});

describe('nmf', () => {
  it('decreases divergence with more iterations and stays non-negative', () => {
    const F = 20;
    const T = 30;
    const V = Float32Array.from({ length: F * T }, (_, i) => ((i * 7919) % 13) / 13 + 0.01);
    const few = nmf(V, F, T, 3, { iterations: 5 });
    const many = nmf(V, F, T, 3, { iterations: 80 });
    expect(many.divergence).toBeLessThan(few.divergence);
    expect(Math.min(...many.W, ...many.H)).toBeGreaterThanOrEqual(0);
  });
});

describe('loops', () => {
  it('closes a loop so the tail flows into the head', () => {
    const x = Float32Array.from({ length: 1100 }, (_, i) => i);
    const l = loopTrim(x, 1000, 100);
    expect(l.length).toBe(1000);
    expect(l[999]).toBe(999);
    expect(l[0]).toBeCloseTo(1000 * (1 - 0.005), 0); // starts on the tail's continuation
    expect(l[100]).toBe(100);
  });
  it('pads circularly', () => {
    const p = circularPad(Float32Array.from([1, 2, 3]), 4);
    expect(Array.from(p)).toEqual([3, 1, 2, 3, 1, 2, 3, 1, 2, 3, 1]);
  });
});

describe('resample', () => {
  it('pitch-shifts a tone by the length ratio', () => {
    const x = sine(440, 1);
    const y = resample(x, Math.round(x.length / 1.5));
    expect(zeroCrossFreq(y.subarray(1000, y.length - 1000))).toBeCloseTo(660, 0);
  });
});

describe('stretch', () => {
  it('is (nearly) the identity at ratio 1 inside the signal', () => {
    const x = sine(330, 1);
    const y = stretchRatio([x], 1.0000001)[0];
    let err = 0;
    for (let i = 4096; i < x.length - 4096; i++) err = Math.max(err, Math.abs(y[i] - x[i]));
    expect(err).toBeLessThan(0.01);
  });
  it('changes length but not pitch', () => {
    const x = sine(440, 2);
    const y = stretchRatio([x], 1.25)[0];
    expect(y.length).toBe(Math.round(x.length * 1.25));
    expect(zeroCrossFreq(y.subarray(4096, y.length - 4096))).toBeCloseTo(440, -0.5);
  });
  it('conforms a loop to an exact length and pitch', () => {
    const x = sine(441, 2); // whole number of cycles → periodic
    const y = conformLoop([x], 0.9, 2)[0];
    expect(y.length).toBe(Math.round(x.length * 0.9));
    expect(zeroCrossFreq(y)).toBeGreaterThan(441 * Math.pow(2, 2 / 12) - 4);
    expect(zeroCrossFreq(y)).toBeLessThan(441 * Math.pow(2, 2 / 12) + 4);
  });
});

describe('limiter', () => {
  it('holds the ceiling', () => {
    const x = sine(100, 0.5, SR, 2);
    limit([x], SR, -1);
    const peak = Math.max(...x.map(Math.abs));
    expect(peak).toBeLessThanOrEqual(Math.pow(10, -1 / 20) + 1e-4);
  });
});

describe('tempo ramp', () => {
  it('inverts', () => {
    const r = { bars: 16, from: 124, to: 128, beatsPerBar: 4 };
    for (const x of [0, 3, 8.5, 16]) expect(rampBars(r, rampTime(r, x))).toBeCloseTo(x, 6);
    // Faster at the end → shorter than at the start tempo.
    expect(rampTime(r, 16)).toBeLessThan((16 * 240) / 124);
    expect(rampTime(r, 16)).toBeGreaterThan((16 * 240) / 128);
  });
});

describe('key & Camelot', () => {
  it('maps keys to the wheel', () => {
    expect(camelotCode(9, 'minor')).toBe('8A');
    expect(camelotCode(0, 'major')).toBe('8B');
    expect(camelotCode(1, 'minor')).toBe('12A');
    expect(camelotCode(0, 'minor')).toBe('5A');
    expect(camelotCode(4, 'major')).toBe('12B');
    for (let n = 1; n <= 12; n++) {
      expect(camelotCode(tonicAt(n, 'minor'), 'minor')).toBe(`${n}A`);
      expect(camelotCode(tonicAt(n, 'major'), 'major')).toBe(`${n}B`);
    }
  });
  it('knows harmonic neighbours', () => {
    const am = makeKey(9, 'minor');
    expect(compatible(am, makeKey(2, 'minor'))).toBe(true); // 7A
    expect(compatible(am, makeKey(4, 'minor'))).toBe(true); // 9A
    expect(compatible(am, makeKey(0, 'major'))).toBe(true); // 8B
    expect(compatible(am, makeKey(1, 'minor'))).toBe(false); // 12A
  });
  it('suggests the smallest compatible shift', () => {
    expect(harmonicShift(makeKey(1, 'minor'), makeKey(9, 'minor'))).toBe(1); // C♯m → Dm (7A)
    expect(harmonicShift(makeKey(9, 'minor'), makeKey(9, 'minor'))).toBe(0);
  });
  it('detects a minor triad progression', () => {
    // A minor: i – iv – V – i (Am Dm E Am) with a bass note
    const chords = [[45, 57, 60, 64], [50, 57, 62, 65], [40, 56, 59, 64], [45, 57, 60, 64]];
    const sec = 1;
    const x = new Float32Array(SR * sec * 8);
    for (let k = 0; k < 8; k++)
      for (const m of chords[k % 4]) {
        const f = 440 * Math.pow(2, (m - 69) / 12);
        for (let i = 0; i < SR * sec; i++) x[k * SR * sec + i] += 0.1 * Math.sin((2 * Math.PI * f * i) / SR);
      }
    const key = detectKey(chromaOf(x, SR));
    expect(key.name).toBe('A minor');
  });
});
