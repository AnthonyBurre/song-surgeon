import { audio, master, claim, release, resume, type Playable } from './audio';

interface Track {
  buffer: AudioBuffer;
  gain: GainNode;
  analyser: AnalyserNode;
  data: Float32Array<ArrayBuffer>;
  level: number;
}

/**
 * Sample-locked multi-track looper for a deck's layers. Every layer has the
 * same length, so they start together and stay phase-locked forever. Each layer
 * has its own gain (solo / mute) and analyser (drives the ring's glow).
 */
export class LoopPlayer implements Playable {
  private tracks: Track[] = [];
  private sources: AudioBufferSourceNode[] = [];
  private bus: GainNode;
  private startAt = 0;
  playing = false;
  onState?: () => void;

  constructor() {
    this.bus = audio().createGain();
    this.bus.connect(master());
  }

  get duration(): number {
    return this.tracks[0]?.buffer.duration ?? 0;
  }

  setTracks(buffers: AudioBuffer[], gains?: number[]): void {
    const phase = this.phase();
    const wasPlaying = this.playing;
    this.stopSources();
    for (const t of this.tracks) t.gain.disconnect();
    const c = audio();
    this.tracks = buffers.map((buffer, i) => {
      const gain = c.createGain();
      gain.gain.value = gains?.[i] ?? 1;
      const analyser = c.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0;
      gain.connect(this.bus);
      gain.connect(analyser);
      return { buffer, gain, analyser, data: new Float32Array(1024), level: 0 };
    });
    if (wasPlaying && buffers.length) this.start(phase ?? 0);
    else this.playing = false;
  }

  setGains(gains: number[]): void {
    const now = audio().currentTime;
    this.tracks.forEach((t, i) => t.gain.gain.setTargetAtTime(gains[i] ?? 1, now, 0.015));
  }

  async play(fromPhase = 0): Promise<void> {
    await resume();
    this.start(fromPhase);
  }

  private start(fromPhase: number): void {
    if (!this.tracks.length) return;
    claim(this);
    this.stopSources();
    const c = audio();
    const dur = this.duration;
    const t0 = c.currentTime + 0.03;
    const offset = ((fromPhase % 1) + 1) % 1 * dur;
    this.sources = this.tracks.map((t) => {
      const s = c.createBufferSource();
      s.buffer = t.buffer;
      s.loop = true;
      s.connect(t.gain);
      s.start(t0, offset);
      return s;
    });
    this.startAt = t0 - offset;
    this.playing = true;
    this.onState?.();
  }

  private stopSources(): void {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
      s.disconnect();
    }
    this.sources = [];
  }

  stop(): void {
    const was = this.playing;
    this.stopSources();
    this.playing = false;
    release(this);
    if (was) this.onState?.();
  }

  toggle(): void {
    if (this.playing) this.stop();
    else void this.play();
  }

  /** Position in the loop, 0..1, or null when stopped. */
  phase(): number | null {
    if (!this.playing) return null;
    const dur = this.duration;
    if (dur <= 0) return null;
    const e = audio().currentTime - this.startAt;
    return e < 0 ? 0 : (e % dur) / dur;
  }

  /** Smoothed RMS per layer, 0..~1 — what each ring glows with. */
  levels(): number[] {
    return this.tracks.map((t) => {
      if (!this.playing) {
        t.level *= 0.85;
        return t.level;
      }
      t.analyser.getFloatTimeDomainData(t.data);
      let s = 0;
      for (let i = 0; i < t.data.length; i++) s += t.data[i] * t.data[i];
      const rms = Math.sqrt(s / t.data.length);
      const v = Math.min(1, rms * 3.2);
      t.level = v > t.level ? v : t.level * 0.86 + v * 0.14;
      return t.level;
    });
  }
}

/** Plays a rendered mix with seeking; position drives every visual in sync. */
export class MixPlayer implements Playable {
  private source: AudioBufferSourceNode | null = null;
  private buffer: AudioBuffer | null = null;
  private startAt = 0;
  private pausedAt = 0;
  private analyser: AnalyserNode;
  private data = new Float32Array(1024);
  private lvl = 0;
  playing = false;
  onState?: () => void;

  constructor() {
    const c = audio();
    this.analyser = c.createAnalyser();
    this.analyser.fftSize = 1024;
  }

  get duration(): number {
    return this.buffer?.duration ?? 0;
  }

  get hasBuffer(): boolean {
    return !!this.buffer;
  }

  /** Swap in a newly rendered buffer, keeping the playhead where it was. */
  setBuffer(buf: AudioBuffer | null): void {
    const pos = this.position();
    const was = this.playing;
    this.stopSource();
    this.buffer = buf;
    this.pausedAt = buf ? Math.min(pos, buf.duration) : 0;
    if (was && buf) this.start(this.pausedAt);
    else {
      this.playing = false;
      this.onState?.();
    }
  }

  async play(at?: number): Promise<void> {
    await resume();
    this.start(at ?? (this.pausedAt >= this.duration - 0.05 ? 0 : this.pausedAt));
  }

  private start(at: number): void {
    if (!this.buffer) return;
    claim(this);
    this.stopSource();
    const c = audio();
    const s = c.createBufferSource();
    s.buffer = this.buffer;
    s.connect(master());
    s.connect(this.analyser);
    const t0 = c.currentTime + 0.03;
    s.start(t0, at);
    s.onended = () => {
      if (this.source !== s) return;
      this.source = null;
      this.playing = false;
      this.pausedAt = this.duration;
      release(this);
      this.onState?.();
    };
    this.source = s;
    this.startAt = t0 - at;
    this.playing = true;
    this.onState?.();
  }

  private stopSource(): void {
    if (!this.source) return;
    const s = this.source;
    this.source = null;
    try {
      s.stop();
    } catch {
      /* already stopped */
    }
    s.disconnect();
  }

  seek(t: number): void {
    const at = Math.max(0, Math.min(this.duration, t));
    if (this.playing) this.start(at);
    else {
      this.pausedAt = at;
      this.onState?.();
    }
  }

  stop(): void {
    if (!this.playing) return;
    this.pausedAt = this.position();
    this.stopSource();
    this.playing = false;
    release(this);
    this.onState?.();
  }

  toggle(): void {
    if (this.playing) this.stop();
    else void this.play();
  }

  position(): number {
    if (!this.playing) return this.pausedAt;
    return Math.max(0, Math.min(this.duration, audio().currentTime - this.startAt));
  }

  level(): number {
    if (!this.playing) {
      this.lvl *= 0.85;
      return this.lvl;
    }
    this.analyser.getFloatTimeDomainData(this.data);
    let s = 0;
    for (let i = 0; i < this.data.length; i++) s += this.data[i] * this.data[i];
    const v = Math.min(1, Math.sqrt(s / this.data.length) * 2.5);
    this.lvl = v > this.lvl ? v : this.lvl * 0.88 + v * 0.12;
    return this.lvl;
  }
}
