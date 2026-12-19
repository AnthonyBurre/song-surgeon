// The live engine against a fake audio context that records what gets
// scheduled: launch/stop timing, withdrawing pending changes, swaps, morphs,
// and that replaying a logged performance reproduces the live schedule exactly.
import { describe, it, expect } from 'vitest';
import { Engine, replay, filterCutoffs } from './liveEngine';

class FakeParam {
  events: [string, number, number][] = [];
  constructor(public value: number) {}
  setValueAtTime(v: number, t: number) {
    this.events.push(['set', v, t]);
    return this;
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.events.push(['lin', v, t]);
    return this;
  }
  exponentialRampToValueAtTime(v: number, t: number) {
    this.events.push(['exp', v, t]);
    return this;
  }
  setTargetAtTime(v: number, t: number) {
    this.events.push(['target', v, t]);
    return this;
  }
  cancelScheduledValues(t: number) {
    this.events = this.events.filter((e) => e[2] < t);
    return this;
  }
}

class FakeNode {
  connect<T>(n: T): T {
    return n;
  }
  disconnect() {}
}

class FakeSource extends FakeNode {
  buffer: { duration: number } | null = null;
  loop = false;
  started: [number, number] | null = null;
  stopped: number | null = null;
  onended: (() => void) | null = null;
  start(t: number, o: number) {
    this.started = [t, o];
  }
  stop(t = 0) {
    this.stopped = t;
  }
}

function fakeContext() {
  const sources: FakeSource[] = [];
  const ctx = {
    sampleRate: 48000,
    currentTime: 0,
    createGain: () => Object.assign(new FakeNode(), { gain: new FakeParam(1) }),
    createBiquadFilter: () => Object.assign(new FakeNode(), { type: '', frequency: new FakeParam(350), Q: new FakeParam(1) }),
    createAnalyser: () => Object.assign(new FakeNode(), { fftSize: 2048, getFloatTimeDomainData() {} }),
    createBufferSource: () => {
      const s = new FakeSource();
      sources.push(s);
      return s;
    },
  };
  const engine = new Engine(ctx as unknown as BaseAudioContext, new FakeNode() as unknown as AudioNode);
  return { engine, sources, ctx };
}

const buf = (duration: number) => ({ duration }) as AudioBuffer;
const r9 = (x: number) => Math.round(x * 1e9) / 1e9;
const schedule = (sources: FakeSource[], shift = 0) => sources.map((s) => [r9(s.started![0] - shift), r9(s.started![1]), s.stopped === null ? null : r9(s.stopped - shift)]);

describe('live engine', () => {
  it('launches on the grid and reports state and phase', () => {
    const { engine, sources } = fakeContext();
    engine.start('a', buf(2), 1, 0);
    expect(engine.state('a', 0.5)).toBe('queued');
    expect(engine.state('a', 1.2)).toBe('playing');
    expect(engine.phase('a', 1.5)).toBeCloseTo(0.25, 9);
    expect(engine.phase('a', 3.5)).toBeCloseTo(0.25, 9);
    expect(sources[0].started).toEqual([1, 0]);
    expect(sources[0].loop).toBe(true);
  });

  it('stops at a boundary with a short fade', () => {
    const { engine, sources } = fakeContext();
    engine.start('a', buf(2), 0);
    engine.stop('a', 4, 0.012);
    expect(engine.state('a', 3)).toBe('stopping');
    expect(engine.state('a', 4)).toBe('idle');
    expect(sources[0].stopped).toBeCloseTo(4.014, 9);
  });

  it('withdraws a launch that has not sounded, and a pending stop', () => {
    const { engine } = fakeContext();
    engine.beginLog();
    engine.start('a', buf(2), 0);
    engine.start('b', buf(2), 2);
    expect(engine.cancel('b', 1)).toBe(true);
    expect(engine.state('b', 3)).toBe('idle');
    engine.stop('a', 4);
    expect(engine.unstop('a', 1)).toBe(true);
    expect(engine.state('a', 5)).toBe('playing');
    expect(engine.endLog().map((o) => o.m)).toEqual(['start']);
  });

  it('swaps audio without losing the place or a pending stop', () => {
    const { engine, sources } = fakeContext();
    engine.start('a', buf(2), 0);
    engine.stop('a', 8);
    engine.swap('a', buf(2), 3);
    expect(sources[1].started![0]).toBe(3);
    expect(sources[1].started![1]).toBeCloseTo(1, 9);
    expect(engine.state('a', 5)).toBe('stopping');
    expect(engine.state('a', 8)).toBe('idle');
    expect(sources[1].stopped).toBeGreaterThanOrEqual(8);
  });

  it('morphs with an equal-power crossfade', () => {
    const { engine } = fakeContext();
    engine.start('a', buf(2), 0);
    engine.morph('a', 'b', buf(2), 4, 8, 'fade');
    expect(engine.state('b', 5)).toBe('playing');
    expect(engine.state('a', 5)).toBe('stopping');
    expect(engine.state('a', 12)).toBe('idle');
    for (const t of [4, 6, 8, 10, 11.9]) {
      const sum = engine.presence('a', t) ** 2 + engine.presence('b', t) ** 2;
      expect(sum).toBeCloseTo(1, 6);
    }
    expect(engine.morphOf('b', 8)).toEqual({ progress: 0.5, dir: 'in' });
  });

  it('swap style cuts cleanly on the boundary', () => {
    const { engine } = fakeContext();
    engine.start('a', buf(2), 0);
    engine.morph('a', 'b', buf(2), 4, 0, 'swap');
    expect(engine.state('a', 4.001)).toBe('idle');
    expect(engine.state('b', 4.001)).toBe('playing');
  });

  it('replays a logged performance to the identical schedule', () => {
    const live = fakeContext();
    const e = live.engine;
    const t0 = 100;
    e.beginLog();
    e.gain('a', 0.8, t0);
    e.filter('a', -0.3, t0);
    e.start('a', buf(2), t0);
    e.start('b', buf(4), t0 + 2);
    e.start('c', buf(1), t0 + 3);
    e.cancel('c', t0 + 2.5);
    e.morph('a', 'd', buf(2), t0 + 4, 4, 'filter');
    e.swap('b', buf(4), t0 + 6);
    e.stop('b', t0 + 10);
    e.unstop('b', t0 + 9);
    e.stopAll(t0 + 12);
    const ops = e.endLog();

    const off = fakeContext();
    replay(off.engine, ops, t0);
    const liveSched = schedule(live.sources.filter((s) => s.stopped !== 0 || s.started![0] !== t0 + 3), t0);
    expect(schedule(off.sources)).toEqual(liveSched);
  });

  it('maps the one-knob filter to cutoffs', () => {
    expect(filterCutoffs(0, 24000)).toEqual({ lp: 24000, hp: 0 });
    expect(filterCutoffs(-1, 24000).lp).toBeCloseTo(150, 6);
    expect(filterCutoffs(1, 24000).hp).toBeCloseTo(6000, 6);
    expect(filterCutoffs(-0.5, 24000).lp).toBeGreaterThan(1000);
  });
});
