// The live set: a crate of loops pulled from any number of songs, all
// conformed to one tempo and (for tonal loops) one key, launched on a shared
// bar grid, paired into morphs, and recorded as takes you can export.

import { Emitter } from './emitter';
import { audio, buildMaster, master, resume, toBuffer } from './audio';
import { Engine, replay, type MorphStyle, type Op, type VoiceState } from './liveEngine';
import { Deck, type Layer } from './deck';
import { pool } from '../worker/pool';
import { chromaOf, harmonicShift, shiftKey, type KeyInfo } from '../dsp/key';
import { similarity, type Pair } from '../dsp/match';
import type { Role, Stream } from '../dsp/separate';
import { downmix, ringEnvelope, spectralSummary, stepPattern } from '../dsp/features';
import { loopTrim } from '../dsp/loop';
import { limit } from '../dsp/filters';
import { encodeWav } from './export';

export type Quantize = 'beat' | 'bar' | 'phrase';
export type ClipState = VoiceState | 'loading';
export type { MorphStyle };

export interface Clip {
  id: string;
  name: string;
  role: Role;
  stream: Stream;
  color: string;
  /** Song it came from. */
  source: string;
  sourceId: string;
  /** What it was collected from, so the source list can show it's in the crate. */
  origin: string;
  bars: number;
  sourceBpm: number;
  /** The song's key for tonal loops; null for drums. */
  key: KeyInfo | null;
  channels: Float32Array[];
  sampleRate: number;
  envelope: Float32Array;
  bands: Float32Array;
  pattern: Float32Array;
  chroma: Float32Array;
  /** Loudness normalisation across songs. */
  trim: number;
  /** Fader position 0..1 (0.8 = unity). */
  volume: number;
  /** DJ filter −1..1. */
  filter: number;
  /** Manual pitch offset on top of key matching, semitones. */
  transpose: number;
  buffer: AudioBuffer | null;
  renderKey: string;
  pendingKey: string;
}

/** Two loops linked for morphing back and forth. */
export interface Link {
  id: string;
  a: string;
  b: string;
  bars: number;
  style: MorphStyle;
  score: number;
  basis: Pair['basis'];
  /** Side the last morph went to. */
  lastTo: string | null;
}

export interface Suggestion {
  a: Clip;
  b: Clip;
  score: number;
  basis: Pair['basis'];
}

export interface Take {
  n: number;
  ops: Op[];
  t0: number;
  duration: number;
  loops: number;
  when: Date;
}

const TARGET_RMS = 0.15;
const MASTER_GAIN = 0.85;
const LOW_ROLES = new Set<Role>(['kick', 'bass']);

/** Fader taper: 0.8 is unity, the top of the throw is about +4 dB. */
export const volumeGain = (p: number) => Math.pow(Math.max(0, p) / 0.8, 2);

let clipCounter = 0;
let linkCounter = 0;

export class LiveSet extends Emitter<{ clips: void; clip: string; transport: void; links: void; takes: void; settings: void; sources: void }> {
  clips: Clip[] = [];
  links: Link[] = [];
  takes: Take[] = [];
  sources: Deck[] = [];
  bpm = 0;
  keyMatch = true;
  quantize: Quantize = 'bar';
  running = false;
  t0 = 0;
  exporting: number | null = null;
  private userKey: KeyInfo | null = null;
  private engine: Engine | null = null;
  private renderTimer = 0;
  private takeCount = 0;
  private sourceCount = 0;
  /** What was playing when the set last stopped — play brings it back. */
  private lastScene: string[] = [];

  private get eng(): Engine {
    if (!this.engine) {
      const c = audio();
      const bus = c.createGain();
      bus.gain.value = MASTER_GAIN;
      bus.connect(master());
      this.engine = new Engine(c, bus, true);
    }
    return this.engine;
  }

  get now(): number {
    return audio().currentTime;
  }
  get barSec(): number {
    return 240 / (this.bpm || 120);
  }
  get key(): KeyInfo | null {
    return this.userKey ?? this.clips.find((c) => c.key)?.key ?? null;
  }
  get keyIsAuto(): boolean {
    return !this.userKey;
  }
  get canResume(): boolean {
    return this.lastScene.some((id) => this.clip(id)?.buffer);
  }

  clip(id: string): Clip | undefined {
    return this.clips.find((c) => c.id === id);
  }

  // --- Sources ----------------------------------------------------------------------

  addSource(): Deck {
    const d = new Deck(String(++this.sourceCount));
    this.sources.push(d);
    this.emit('sources');
    return d;
  }

  removeSource(d: Deck): void {
    d.player.stop();
    this.sources = this.sources.filter((s) => s !== d);
    this.emit('sources');
  }

  // --- Settings ---------------------------------------------------------------------

  setBpm(bpm: number): void {
    if (this.running || !(bpm >= 60 && bpm <= 200)) return;
    this.bpm = Math.round(bpm * 100) / 100;
    this.emit('settings');
    this.rerender();
  }

  setKey(k: KeyInfo | null): void {
    this.userKey = k;
    this.emit('settings');
    this.rerender();
  }

  setKeyMatch(on: boolean): void {
    this.keyMatch = on;
    this.emit('settings');
    this.rerender();
  }

  setQuantize(q: Quantize): void {
    this.quantize = q;
    this.emit('settings');
  }

  /** Semitones a clip is moved by: onto a key compatible with the set's, plus any manual offset. */
  semis(c: Clip): number {
    const k = this.key;
    const auto = this.keyMatch && c.key && k ? harmonicShift(c.key, k) : 0;
    return auto + c.transpose;
  }

  playedKey(c: Clip): KeyInfo | null {
    return c.key ? shiftKey(c.key, this.semis(c)) : null;
  }

  // --- Collecting ------------------------------------------------------------------------

  has(origin: string): boolean {
    return this.clips.some((c) => c.origin === origin);
  }

  private trimFor(loopRms: number): number {
    return loopRms > 1e-6 ? Math.max(0.25, Math.min(2.5, TARGET_RMS / loopRms)) : 1;
  }

  collectLayer(deck: Deck, layer: Layer): Clip | null {
    if (!deck.layerSelection || !deck.layerGrid) return null;
    const origin = `${deck.id}:${layer.id}`;
    const existing = this.clips.find((c) => c.origin === origin);
    if (existing) return existing;
    return this.add({
      id: `L${++clipCounter}`,
      name: layer.name,
      role: layer.role,
      stream: layer.stream,
      color: layer.color,
      source: deck.name,
      sourceId: deck.id,
      origin,
      bars: deck.layerSelection.bars,
      sourceBpm: deck.loopBpm,
      key: layer.stream === 'perc' ? null : deck.key,
      channels: layer.channels,
      sampleRate: deck.sampleRate,
      envelope: layer.envelope,
      bands: layer.bands,
      pattern: layer.pattern,
      chroma: layer.chroma,
      trim: this.trimFor(deck.layersRms),
      volume: 0.8,
      filter: 0,
      transpose: 0,
      buffer: null,
      renderKey: '',
      pendingKey: '',
    });
  }

  /** The whole selected loop, unsplit. */
  collectLoop(deck: Deck): Clip | null {
    if (!deck.grid || !deck.channels.length) return null;
    const sel = deck.selection;
    const origin = `${deck.id}:loop:${sel.start}:${sel.bars}:${deck.grid.bpm}:${deck.grid.downbeat.toFixed(4)}`;
    const existing = this.clips.find((c) => c.origin === origin);
    if (existing) return existing;
    const channels = deck.rawLoop();
    const mono = downmix(channels);
    const sr = deck.sampleRate;
    return this.add({
      id: `L${++clipCounter}`,
      name: 'Full loop',
      role: 'mix',
      stream: 'mixed',
      color: '#e6ebf5',
      source: deck.name,
      sourceId: deck.id,
      origin,
      bars: sel.bars,
      sourceBpm: deck.bpm,
      key: deck.key,
      channels,
      sampleRate: sr,
      envelope: ringEnvelope(mono),
      bands: spectralSummary(mono, sr).bands,
      pattern: stepPattern(mono, sel.bars * 16),
      chroma: chromaOf(mono, sr),
      trim: this.trimFor(deck.loopRms),
      volume: 0.8,
      filter: 0,
      transpose: 0,
      buffer: null,
      renderKey: '',
      pendingKey: '',
    });
  }

  private add(c: Clip): Clip {
    if (!this.bpm) this.bpm = Math.round(c.sourceBpm * 100) / 100;
    const hadKey = !!this.key;
    this.clips.push(c);
    this.emit('clips');
    if (!hadKey && this.key) this.emit('settings');
    void this.render(c);
    return c;
  }

  remove(id: string): void {
    this.engine?.drop(id, this.now);
    this.clips = this.clips.filter((c) => c.id !== id);
    const before = this.links.length;
    this.links = this.links.filter((l) => l.a !== id && l.b !== id);
    this.lastScene = this.lastScene.filter((x) => x !== id);
    this.emit('clips');
    if (this.links.length !== before) this.emit('links');
    this.emit('settings');
    this.rerender();
  }

  rename(id: string, name: string): void {
    const c = this.clip(id);
    if (!c || !name.trim()) return;
    c.name = name.trim();
    this.emit('clip', id);
    this.emit('links');
  }

  setVolume(id: string, p: number): void {
    const c = this.clip(id);
    if (!c) return;
    c.volume = p;
    this.eng.gain(id, c.trim * volumeGain(p), this.now);
    this.emit('clip', id);
  }

  setFilter(id: string, v: number): void {
    const c = this.clip(id);
    if (!c) return;
    c.filter = Math.abs(v) < 0.03 ? 0 : v;
    this.eng.filter(id, c.filter, this.now);
    this.emit('clip', id);
  }

  setTranspose(id: string, semis: number): void {
    const c = this.clip(id);
    if (!c) return;
    c.transpose = Math.max(-12, Math.min(12, Math.round(semis)));
    this.emit('clip', id);
    void this.render(c);
  }

  /** Keep the first half of a loop (8 bars → 4 → 2 → 1). */
  halve(id: string): void {
    const c = this.clip(id);
    if (!c || c.bars < 2) return;
    const len = c.channels[0].length;
    const half = Math.round(len / 2);
    const xf = Math.min(Math.round(0.012 * c.sampleRate), len - half);
    c.channels = c.channels.map((ch) => loopTrim(ch.subarray(0, half + xf), half, xf));
    c.bars /= 2;
    c.envelope = ringEnvelope(downmix(c.channels));
    c.pattern = c.pattern.slice(0, Math.max(16, Math.round(c.pattern.length / 2)));
    c.origin += ':half';
    this.emit('clip', id);
    this.emit('clips');
    void this.render(c);
  }

  // --- Conforming ---------------------------------------------------------------------------

  private rerender(): void {
    window.clearTimeout(this.renderTimer);
    this.renderTimer = window.setTimeout(() => this.clips.forEach((c) => void this.render(c)), 180);
  }

  /** Stretch (and pitch) a clip to exactly its bar count at the set tempo, in a worker. */
  private async render(c: Clip): Promise<void> {
    const bpm = this.bpm || c.sourceBpm;
    const semis = this.semis(c);
    const len = c.channels[0].length;
    const key = `${bpm}:${semis}:${c.bars}:${len}`;
    if ((key === c.renderKey && c.buffer) || key === c.pendingKey) return;
    c.pendingKey = key;
    this.emit('clip', c.id);
    const target = Math.round(((c.bars * 240) / bpm) * c.sampleRate);
    const ratio = target / len;
    try {
      const out =
        Math.abs(ratio - 1) < 1e-9 && semis === 0 ? c.channels : await pool.run('conformLoop', { channels: c.channels, ratio, semitones: semis });
      if (c.pendingKey !== key || !this.clips.includes(c)) return;
      const buf = toBuffer(out, c.sampleRate);
      c.buffer = buf;
      c.renderKey = key;
      c.pendingKey = '';
      // A loop that's playing picks up its new pitch or length on the next bar.
      if (this.running && this.eng.state(c.id, this.now) !== 'idle') this.eng.swap(c.id, buf, this.boundary(1));
    } catch (e) {
      console.error(e);
      if (c.pendingKey === key) c.pendingKey = '';
    }
    this.emit('clip', c.id);
  }

  // --- Transport -------------------------------------------------------------------------------

  private qBars(c?: Clip): number {
    if (this.quantize === 'beat') return 0.25;
    if (this.quantize === 'bar') return 1;
    return Math.min(4, c?.bars ?? 4);
  }

  /** Next grid point `qBars` apart, at least 30 ms out (needs a running transport). */
  private boundary(qBars: number): number {
    const step = qBars * this.barSec;
    const t = this.now + 0.03;
    const k = Math.max(0, Math.ceil((t - this.t0) / step - 1e-9));
    return this.t0 + k * step;
  }

  private startTransport(): number {
    const e = this.eng;
    this.t0 = this.now + 0.08;
    this.running = true;
    e.beginLog();
    // Everything a take needs to be re-rendered starts here: current fader and filter positions.
    for (const c of this.clips) {
      e.gain(c.id, c.trim * volumeGain(c.volume), this.t0);
      e.filter(c.id, c.filter, this.t0);
    }
    this.emit('transport');
    return this.t0;
  }

  state(c: Clip): ClipState {
    if (!c.buffer) return 'loading';
    if (!this.engine) return 'idle';
    return this.engine.state(c.id, this.now);
  }

  /** Click a pad: launch on the next grid point, stop on the next one, or take back a pending change. */
  async toggle(id: string): Promise<void> {
    const c = this.clip(id);
    if (!c?.buffer) return;
    await resume();
    const e = this.eng;
    const now = this.now;
    const st = this.running ? e.state(id, now) : 'idle';
    if (st === 'queued') e.cancel(id, now);
    else if (st === 'stopping') e.unstop(id, now);
    else if (st === 'playing') e.stop(id, this.boundary(this.qBars(c)));
    else {
      const at = this.running ? this.boundary(this.qBars(c)) : this.startTransport();
      e.start(id, c.buffer, at, 0);
    }
    this.emit('transport');
  }

  /** What play brings in when the set is stopped. */
  setScene(ids: string[]): void {
    this.lastScene = ids;
    this.emit('transport');
  }

  /** Play button / space: stop everything, or bring back what was playing. */
  async playPause(): Promise<void> {
    if (this.running) {
      this.stopAll();
      return;
    }
    const scene = this.lastScene.map((id) => this.clip(id)).filter((c): c is Clip => !!c?.buffer);
    if (!scene.length) return;
    await resume();
    const at = this.startTransport();
    for (const c of scene) this.eng.start(c.id, c.buffer!, at, 0);
    this.emit('transport');
  }

  stopAll(): void {
    if (!this.running || !this.engine) return;
    const e = this.engine;
    const now = this.now;
    const at = now + 0.01;
    this.lastScene = this.clips.filter((c) => ['playing', 'queued'].includes(e.state(c.id, now))).map((c) => c.id);
    e.stopAll(at, 0.03);
    const ops = e.endLog();
    const silent = e.silentFrom();
    const duration = Math.min(at, silent) + 0.06 - this.t0;
    const loops = new Set(ops.flatMap((o) => (o.m === 'start' ? [o.id] : o.m === 'morph' && o.buffer ? [o.to] : [])));
    if (duration > 1 && loops.size) {
      this.takes.unshift({ n: ++this.takeCount, ops, t0: this.t0, duration, loops: loops.size, when: new Date() });
      this.takes = this.takes.slice(0, 6);
      this.emit('takes');
    }
    this.running = false;
    this.emit('transport');
  }

  /** Bars since the transport started, or null. */
  barPos(): number | null {
    return this.running ? (this.now - this.t0) / this.barSec : null;
  }

  phase(id: string): number | null {
    return this.engine?.phase(id, this.now) ?? null;
  }
  presence(id: string): number {
    return this.engine?.presence(id, this.now) ?? 0;
  }
  level(id: string): number {
    return this.engine?.level(id) ?? 0;
  }
  morphOf(id: string): { progress: number; dir: 'in' | 'out' } | null {
    return this.engine?.morphOf(id, this.now) ?? null;
  }

  // --- Links & matching -------------------------------------------------------------------------

  /** Similarity of two loops as they will actually sound (after key shifts). */
  score(a: Clip, b: Clip): { score: number; basis: Pair['basis'] } | null {
    return similarity(a, b, this.semis(b) - this.semis(a));
  }

  linked(a: string, b: string): Link | undefined {
    return this.links.find((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a));
  }

  link(a: string, b: string): Link | null {
    const ca = this.clip(a);
    const cb = this.clip(b);
    if (!ca || !cb || a === b) return null;
    const existing = this.linked(a, b);
    if (existing) return existing;
    const s = this.score(ca, cb) ?? { score: 0, basis: 'timbre' as const };
    const low = LOW_ROLES.has(ca.role) || LOW_ROLES.has(cb.role);
    const l: Link = { id: `K${++linkCounter}`, a, b, bars: low ? 4 : 8, style: low ? 'filter' : 'fade', score: s.score, basis: s.basis, lastTo: null };
    this.links.push(l);
    this.emit('links');
    return l;
  }

  unlink(id: string): void {
    this.links = this.links.filter((l) => l.id !== id);
    this.emit('links');
  }

  updateLink(id: string, patch: Partial<Pick<Link, 'bars' | 'style'>>): void {
    const l = this.links.find((x) => x.id === id);
    if (!l) return;
    Object.assign(l, patch);
    this.emit('links');
  }

  /** Loops from different songs that would morph well, best first, each loop used once. */
  suggestions(limitTo = 4): Suggestion[] {
    const cands: Suggestion[] = [];
    for (let i = 0; i < this.clips.length; i++)
      for (let j = i + 1; j < this.clips.length; j++) {
        const a = this.clips[i];
        const b = this.clips[j];
        if (a.sourceId === b.sourceId || this.linked(a.id, b.id)) continue;
        const s = this.score(a, b);
        if (s && s.score >= 0.5) cands.push({ a, b, ...s });
      }
    cands.sort((x, y) => y.score - x.score);
    const used = new Set<string>();
    const out: Suggestion[] = [];
    for (const c of cands) {
      if (used.has(c.a.id) || used.has(c.b.id)) continue;
      used.add(c.a.id);
      used.add(c.b.id);
      out.push(c);
      if (out.length >= limitTo) break;
    }
    return out;
  }

  /** Best partners for one loop (for pairing from a pad). */
  partners(id: string): { clip: Clip; score: number }[] {
    const c = this.clip(id);
    if (!c) return [];
    return this.clips
      .filter((o) => o.id !== id)
      .map((o) => ({ clip: o, score: this.score(c, o)?.score ?? 0 }))
      .sort((x, y) => y.score - x.score);
  }

  /** Which side of a link is sounding, and how far a morph between them has got. */
  linkState(l: Link): { on: string | null; progress: number | null; to: string | null } {
    const e = this.engine;
    if (!e || !this.running) return { on: null, progress: null, to: null };
    const now = this.now;
    for (const id of [l.a, l.b]) {
      const m = e.morphOf(id, now);
      if (m && m.dir === 'in') return { on: id, progress: m.progress, to: id };
    }
    const live = (id: string) => ['playing', 'queued'].includes(e.state(id, now));
    const on = live(l.a) ? l.a : live(l.b) ? l.b : null;
    return { on, progress: null, to: null };
  }

  /** Morph across a link: whichever side is playing hands over to the other. */
  async morph(linkId: string): Promise<void> {
    const l = this.links.find((x) => x.id === linkId);
    const ca = l && this.clip(l.a);
    const cb = l && this.clip(l.b);
    if (!l || !ca?.buffer || !cb?.buffer) return;
    await resume();
    const e = this.eng;
    const now = this.now;
    const on = (id: string) => this.running && ['playing', 'queued'].includes(e.state(id, now));
    const aOn = on(l.a);
    const bOn = on(l.b);
    if (!aOn && !bOn) {
      await this.toggle(l.lastTo === l.b ? l.b : l.a);
      return;
    }
    let from: Clip;
    let to: Clip;
    if (aOn && bOn) [from, to] = l.lastTo === l.a ? [cb, ca] : [ca, cb];
    else [from, to] = aOn ? [ca, cb] : [cb, ca];
    const at = this.boundary(this.quantize === 'phrase' ? 4 : 1);
    const dur = l.style === 'swap' ? 0 : l.bars * this.barSec;
    e.morph(from.id, to.id, on(to.id) ? null : to.buffer, at, dur, l.style);
    l.lastTo = to.id;
    this.emit('transport');
    this.emit('links');
  }

  // --- Takes ---------------------------------------------------------------------------------------

  /** Re-render a take offline through the same graph, then 24-bit WAV it. */
  async renderTake(n: number): Promise<Uint8Array> {
    const take = this.takes.find((t) => t.n === n);
    if (!take) throw new Error('No such take');
    this.exporting = n;
    this.emit('takes');
    try {
      const sr = audio().sampleRate;
      const off = new OfflineAudioContext(2, Math.ceil(take.duration * sr), sr);
      const bus = off.createGain();
      bus.gain.value = MASTER_GAIN;
      bus.connect(buildMaster(off, off.destination));
      replay(new Engine(off, bus), take.ops, take.t0);
      const out = await off.startRendering();
      const channels = [out.getChannelData(0), out.getChannelData(1)];
      limit(channels, sr, -0.3);
      return encodeWav(channels, sr);
    } finally {
      this.exporting = null;
      this.emit('takes');
    }
  }

  deleteTake(n: number): void {
    this.takes = this.takes.filter((t) => t.n !== n);
    this.emit('takes');
  }
}
