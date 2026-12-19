// The live engine: loop voices on one audio clock, a channel strip per loop
// (volume, a DJ-style filter, morph sweeps, a level meter), and morphs that
// hand one loop over to another.
//
// Every call is scheduled at an exact audio-clock time and nothing here reads
// the clock, so the same sequence of calls always produces the same audio. While
// a set plays, the calls are kept as a log. Exporting replays that log on an
// OfflineAudioContext through an identical graph: the file is a sample-exact
// re-render of the performance, with no realtime capture, dropouts or lossy codec.

export type MorphStyle = 'fade' | 'filter' | 'swap';

export type Op =
  | { uid: number; m: 'start'; id: string; buffer: AudioBuffer; at: number; offset: number }
  | { uid: number; m: 'stop'; id: string; at: number; fade: number }
  | { uid: number; m: 'swap'; id: string; buffer: AudioBuffer; at: number }
  | { uid: number; m: 'gain'; id: string; value: number; at: number }
  | { uid: number; m: 'filter'; id: string; value: number; at: number }
  | { uid: number; m: 'morph'; from: string; to: string; buffer: AudioBuffer | null; at: number; dur: number; style: MorphStyle };

export type VoiceState = 'idle' | 'queued' | 'playing' | 'stopping';

interface Strip {
  input: GainNode;
  sweepHp: BiquadFilterNode;
  sweepLp: BiquadFilterNode;
  hp: BiquadFilterNode;
  lp: BiquadFilterNode;
  vol: GainNode;
  analyser: AnalyserNode | null;
  data: Float32Array<ArrayBuffer> | null;
  level: number;
  touched: Set<'gain' | 'filter'>;
}

interface Morph {
  at: number;
  dur: number;
  style: MorphStyle;
  dir: 'in' | 'out';
  /** Gain the curve starts from (a voice can morph out while still morphing in). */
  from: number;
}

interface Voice {
  id: string;
  /** Log entry that created this voice (to withdraw a launch that never sounded). */
  opUid: number;
  /** Log entry of a pending stop (to withdraw it). */
  stopUid: number;
  src: AudioBufferSourceNode;
  env: GainNode;
  morphGain: GainNode;
  buffer: AudioBuffer;
  startAt: number;
  offset: number;
  stopAt: number;
  morph: Morph | null;
}

const HALF_PI = Math.PI / 2;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Gain of an incoming loop, x = morph progress 0..1. */
function inCurve(style: MorphStyle, x: number): number {
  x = clamp01(x);
  if (style === 'filter') return x < 0.3 ? Math.sin((HALF_PI * x) / 0.3) : 1;
  if (style === 'swap') return 1;
  return Math.sin(HALF_PI * x);
}

/** Gain of an outgoing loop. Equal-power against inCurve for 'fade'. */
function outCurve(style: MorphStyle, x: number): number {
  x = clamp01(x);
  if (style === 'filter') return x < 0.55 ? 1 : Math.cos((HALF_PI * (x - 0.55)) / 0.45);
  if (style === 'swap') return x > 0 ? 0 : 1;
  return Math.cos(HALF_PI * x);
}

function morphValue(m: Morph | null, t: number): number {
  if (!m) return 1;
  const x = (t - m.at) / m.dur;
  return m.dir === 'in' ? inCurve(m.style, x) : m.from * outCurve(m.style, x);
}

/** Cutoffs for the one-knob DJ filter: −1 = low-pass closed, 0 = open, +1 = high-pass closed. */
export function filterCutoffs(v: number, nyquist: number): { lp: number; hp: number } {
  if (v < -0.02) return { lp: Math.min(nyquist, 20000 * Math.pow(150 / 20000, Math.min(1, -v))), hp: 0 };
  if (v > 0.02) return { lp: nyquist, hp: 20 * Math.pow(6000 / 20, Math.min(1, v)) };
  return { lp: nyquist, hp: 0 };
}

export class Engine {
  /** Every scheduled call since `beginLog`, or null when not recording. */
  log: Op[] | null = null;
  private strips = new Map<string, Strip>();
  private voices = new Map<string, Voice>();
  private uid = 0;
  private readonly nyquist: number;

  constructor(
    readonly ctx: BaseAudioContext,
    private out: AudioNode,
    private metered = false,
  ) {
    this.nyquist = ctx.sampleRate / 2;
  }

  beginLog(): void {
    this.log = [];
  }

  endLog(): Op[] {
    const log = this.log ?? [];
    this.log = null;
    return log;
  }

  private withdraw(uid: number): void {
    if (!this.log || !uid) return;
    const i = this.log.findIndex((o) => o.uid === uid);
    if (i >= 0) this.log.splice(i, 1);
  }

  // --- Graph ----------------------------------------------------------------------

  private strip(id: string): Strip {
    let s = this.strips.get(id);
    if (s) return s;
    const c = this.ctx;
    const biquad = (type: BiquadFilterType, f: number, q: number) => {
      const b = c.createBiquadFilter();
      b.type = type;
      b.frequency.value = f;
      b.Q.value = q;
      return b;
    };
    const input = c.createGain();
    const sweepHp = biquad('highpass', 0, 0.75);
    const sweepLp = biquad('lowpass', this.nyquist, 0.75);
    const hp = biquad('highpass', 0, 1.1);
    const lp = biquad('lowpass', this.nyquist, 1.1);
    const vol = c.createGain();
    input.connect(sweepHp).connect(sweepLp).connect(hp).connect(lp).connect(vol).connect(this.out);
    let analyser: AnalyserNode | null = null;
    if (this.metered) {
      analyser = c.createAnalyser();
      analyser.fftSize = 1024;
      vol.connect(analyser);
    }
    s = { input, sweepHp, sweepLp, hp, lp, vol, analyser, data: analyser ? new Float32Array(1024) : null, level: 0, touched: new Set() };
    this.strips.set(id, s);
    return s;
  }

  private static hold(p: AudioParam, value: number, at: number): void {
    p.cancelScheduledValues(at);
    p.setValueAtTime(value, at);
  }

  /** Draw a gain curve with short linear segments (never throws on overlap, unlike value curves). */
  private static curve(p: AudioParam, f: (x: number) => number, at: number, dur: number, steps = 48): void {
    Engine.hold(p, f(0), at);
    for (let k = 1; k <= steps; k++) p.linearRampToValueAtTime(f(k / steps), at + (dur * k) / steps);
  }

  private startVoice(id: string, buffer: AudioBuffer, at: number, offset: number, opUid: number, resetSweeps: boolean): Voice {
    const prev = this.voices.get(id);
    if (prev && prev.stopAt > at) this.fadeOut(prev, at, 0.006);
    const s = this.strip(id);
    const c = this.ctx;
    const src = c.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    const env = c.createGain();
    const morphGain = c.createGain();
    src.connect(env).connect(morphGain).connect(s.input);
    const dur = buffer.duration;
    const off = ((offset % dur) + dur) % dur;
    // Entering mid-loop: a 4 ms ramp so the cut can't click. From the top, the
    // loop's own seam is already clean.
    if (off > 0.0005) {
      env.gain.setValueAtTime(0, at);
      env.gain.linearRampToValueAtTime(1, at + 0.004);
    }
    if (resetSweeps) {
      Engine.hold(s.sweepHp.frequency, 0, at);
      Engine.hold(s.sweepLp.frequency, this.nyquist, at);
    }
    src.start(at, off);
    const v: Voice = { id, opUid, stopUid: 0, src, env, morphGain, buffer, startAt: at, offset: off, stopAt: Infinity, morph: null };
    src.onended = () => {
      src.disconnect();
      env.disconnect();
      morphGain.disconnect();
    };
    this.voices.set(id, v);
    return v;
  }

  private fadeOut(v: Voice, at: number, fade: number): void {
    const g = v.env.gain;
    g.cancelScheduledValues(at);
    g.setValueAtTime(1, at);
    g.linearRampToValueAtTime(0, at + fade);
    try {
      v.src.stop(at + fade + 0.002);
    } catch {
      /* already stopped */
    }
    v.stopAt = Math.min(v.stopAt, at);
  }

  // --- Performance calls (logged) -----------------------------------------------------

  /** Launch a loop at `at`, `offset` seconds into it. */
  start(id: string, buffer: AudioBuffer, at: number, offset = 0): void {
    const uid = ++this.uid;
    this.log?.push({ uid, m: 'start', id, buffer, at, offset });
    this.startVoice(id, buffer, at, offset, uid, true);
  }

  stop(id: string, at: number, fade = 0.012): void {
    const v = this.voices.get(id);
    if (!v || v.stopAt <= at) return;
    const uid = ++this.uid;
    this.log?.push({ uid, m: 'stop', id, at, fade });
    v.stopUid = uid;
    this.fadeOut(v, at, fade);
  }

  /** Replace a playing loop's audio (new pitch or length) without losing its place. */
  swap(id: string, buffer: AudioBuffer, at: number): void {
    const v = this.voices.get(id);
    if (!v || v.stopAt <= at) return;
    const uid = ++this.uid;
    this.log?.push({ uid, m: 'swap', id, buffer, at });
    const pendingStop = v.stopAt;
    const when = Math.max(at, v.startAt);
    const next = this.startVoice(id, buffer, when, when - v.startAt + v.offset, uid, false);
    next.stopUid = v.stopUid;
    // Carry an unfinished morph over to the new voice.
    const m = v.morph;
    if (m && when < m.at + m.dur) {
      next.morph = m;
      Engine.curve(next.morphGain.gain, (x) => (m.dir === 'in' ? inCurve(m.style, x) : m.from * outCurve(m.style, x)), m.at, m.dur);
    }
    if (pendingStop < Infinity) this.fadeOut(next, pendingStop, 0.012);
  }

  gain(id: string, value: number, at: number): void {
    const uid = ++this.uid;
    this.log?.push({ uid, m: 'gain', id, value, at });
    const s = this.strip(id);
    if (s.touched.has('gain')) s.vol.gain.setTargetAtTime(value, at, 0.02);
    else Engine.hold(s.vol.gain, value, at);
    s.touched.add('gain');
  }

  filter(id: string, value: number, at: number): void {
    const uid = ++this.uid;
    this.log?.push({ uid, m: 'filter', id, value, at });
    const s = this.strip(id);
    const { lp, hp } = filterCutoffs(value, this.nyquist);
    if (s.touched.has('filter')) {
      s.lp.frequency.setTargetAtTime(lp, at, 0.03);
      s.hp.frequency.setTargetAtTime(hp, at, 0.03);
    } else {
      Engine.hold(s.lp.frequency, lp, at);
      Engine.hold(s.hp.frequency, hp, at);
    }
    s.touched.add('filter');
  }

  /**
   * Hand `from` over to `to` across `dur` seconds starting at `at`.
   * fade: equal-power crossfade. filter: the outgoing loop thins out through a
   * rising high-pass while the incoming one opens up through a low-pass.
   * swap: a clean cut on the boundary. `buffer` null = `to` is already playing.
   */
  morph(from: string, to: string, buffer: AudioBuffer | null, at: number, dur: number, style: MorphStyle): void {
    const uid = ++this.uid;
    this.log?.push({ uid, m: 'morph', from, to, buffer, at, dur, style });
    const a = this.voices.get(from);
    const aActive = !!a && a.stopAt > at && a.stopAt > a.startAt;
    if (style === 'swap' || dur <= 0) {
      if (buffer) this.startVoice(to, buffer, at, 0, uid, true);
      if (aActive) this.fadeOut(a!, at, 0.006);
      return;
    }
    if (buffer) {
      const b = this.startVoice(to, buffer, at, 0, uid, false);
      const m: Morph = { at, dur, style, dir: 'in', from: 1 };
      b.morph = m;
      Engine.curve(b.morphGain.gain, (x) => inCurve(style, x), at, dur);
      const sb = this.strip(to);
      Engine.hold(sb.sweepHp.frequency, 0, at);
      if (style === 'filter') {
        Engine.hold(sb.sweepLp.frequency, 90, at);
        sb.sweepLp.frequency.exponentialRampToValueAtTime(this.nyquist * 0.98, at + dur);
        sb.sweepLp.frequency.setValueAtTime(this.nyquist, at + dur);
      } else Engine.hold(sb.sweepLp.frequency, this.nyquist, at);
    }
    if (aActive) {
      const v = a!;
      const m: Morph = { at, dur, style, dir: 'out', from: morphValue(v.morph, at) };
      v.morph = m;
      Engine.curve(v.morphGain.gain, (x) => m.from * outCurve(style, x), at, dur);
      if (style === 'filter') {
        const sa = this.strip(from);
        Engine.hold(sa.sweepHp.frequency, 20, at);
        sa.sweepHp.frequency.exponentialRampToValueAtTime(3500, at + dur);
      }
      this.fadeOut(v, at + dur, 0.01);
    }
  }

  // --- Live-only controls (they edit the log instead of adding to it) ---------------------

  /** Withdraw a launch that hasn't sounded yet. */
  cancel(id: string, now: number): boolean {
    const v = this.voices.get(id);
    if (!v || v.startAt <= now || v.morph) return false;
    try {
      v.src.stop();
    } catch {
      /* not started */
    }
    this.voices.delete(id);
    this.withdraw(v.opUid);
    return true;
  }

  /** Withdraw a pending stop: the loop simply keeps going. */
  unstop(id: string, now: number): boolean {
    const v = this.voices.get(id);
    if (!v || v.stopAt === Infinity || v.stopAt <= now + 0.005 || v.morph) return false;
    const g = v.env.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(1, now);
    try {
      v.src.stop(now + 1e7);
    } catch {
      return false;
    }
    v.stopAt = Infinity;
    this.withdraw(v.stopUid);
    v.stopUid = 0;
    return true;
  }

  stopAll(at: number, fade = 0.03): void {
    for (const id of [...this.voices.keys()]) this.stop(id, at, fade);
  }

  // --- Queries ------------------------------------------------------------------------

  state(id: string, t: number): VoiceState {
    const v = this.voices.get(id);
    if (!v || t >= v.stopAt || v.stopAt <= v.startAt) return 'idle';
    if (t < v.startAt) return 'queued';
    return v.stopAt < Infinity ? 'stopping' : 'playing';
  }

  /** Position in the loop 0..1, or null when silent. */
  phase(id: string, t: number): number | null {
    const v = this.voices.get(id);
    if (!v || t < v.startAt || t >= v.stopAt + 0.02) return null;
    const d = v.buffer.duration;
    return (((t - v.startAt + v.offset) % d) + d) % d / d;
  }

  /** How present a loop is right now (0..1), following morph curves. */
  presence(id: string, t: number): number {
    const v = this.voices.get(id);
    if (!v || t < v.startAt || t >= v.stopAt + 0.02 || v.stopAt <= v.startAt) return 0;
    return clamp01(morphValue(v.morph, t));
  }

  /** The morph a loop is part of at time t, if any. */
  morphOf(id: string, t: number): { progress: number; dir: 'in' | 'out' } | null {
    const v = this.voices.get(id);
    const m = v?.morph;
    if (!m || t >= m.at + m.dur || t >= v!.stopAt + 0.02) return null;
    return { progress: clamp01((t - m.at) / m.dur), dir: m.dir };
  }

  /** When the last sounding loop falls silent (−Infinity if none ever played, Infinity if one still loops). */
  silentFrom(): number {
    let t = -Infinity;
    for (const v of this.voices.values()) if (v.stopAt > v.startAt) t = Math.max(t, v.stopAt);
    return t;
  }

  /** Smoothed post-fader RMS for a loop's ring (metered engines only). */
  level(id: string): number {
    const s = this.strips.get(id);
    if (!s || !s.analyser || !s.data) return 0;
    s.analyser.getFloatTimeDomainData(s.data);
    let sum = 0;
    for (let i = 0; i < s.data.length; i++) sum += s.data[i] * s.data[i];
    const v = Math.min(1, Math.sqrt(sum / s.data.length) * 3.2);
    s.level = v > s.level ? v : s.level * 0.86 + v * 0.14;
    return s.level;
  }

  /** Forget a loop entirely (it was removed from the crate). */
  drop(id: string, now: number): void {
    this.stop(id, now, 0.02);
    this.voices.delete(id);
    const s = this.strips.get(id);
    if (s) window.setTimeout(() => s.vol.disconnect(), 200);
    this.strips.delete(id);
  }
}

/** Re-run a logged performance on another engine, with time measured from `t0`. */
export function replay(engine: Engine, ops: Op[], t0: number): void {
  for (const op of ops) {
    const at = op.at - t0;
    switch (op.m) {
      case 'start':
        engine.start(op.id, op.buffer, at, op.offset);
        break;
      case 'stop':
        engine.stop(op.id, at, op.fade);
        break;
      case 'swap':
        engine.swap(op.id, op.buffer, at);
        break;
      case 'gain':
        engine.gain(op.id, op.value, at);
        break;
      case 'filter':
        engine.filter(op.id, op.value, at);
        break;
      case 'morph':
        engine.morph(op.from, op.to, op.buffer, at, op.dur, op.style);
        break;
    }
  }
}
