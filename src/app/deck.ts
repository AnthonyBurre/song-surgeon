// One song: its audio, beat grid, key, chosen loop, and the layers the loop
// was split into — plus the looper that auditions them.

import { Emitter } from './emitter';
import { decodeFile, toBuffer, audio } from './audio';
import { LoopPlayer } from './players';
import { pool } from '../worker/pool';
import type { TrackAnalysis } from '../dsp/analysis';
import { barLength, type Grid } from '../dsp/tempo';
import type { KeyInfo } from '../dsp/key';
import type { Detail, LayerData, Role, Stream } from '../dsp/separate';
import { loopTrim } from '../dsp/loop';
import { downmix, ringEnvelope, rms } from '../dsp/features';
import { mixChannels } from './mixutil';

export type DeckId = 'A' | 'B';

export interface Layer extends LayerData {
  id: string;
  name: string;
  /** Named by the user (or by a split/merge) — automatic relabelling leaves it alone. */
  custom: boolean;
  color: string;
  muted: boolean;
  solo: boolean;
}

export interface Selection {
  /** First bar (index from the first downbeat). */
  start: number;
  bars: number;
}

export type Status = 'empty' | 'loading' | 'analyzing' | 'ready' | 'separating';

export const ROLE_NAMES: Record<Role, string> = {
  kick: 'Kick',
  snare: 'Snare',
  hats: 'Hats',
  perc: 'Perc',
  bass: 'Bass',
  chords: 'Chords',
  lead: 'Lead',
  texture: 'Texture',
  mix: 'Mix',
};

export const ROLE_COLORS: Record<Role, string> = {
  kick: '#ff4f6d',
  snare: '#ff9a3d',
  hats: '#ffd84a',
  perc: '#ff7ad9',
  bass: '#9d6bff',
  chords: '#33c8ff',
  lead: '#38f0b0',
  texture: '#7d9bff',
  mix: '#e6ebf5',
};

export const LOOP_CROSSFADE = 0.012;
export const MAX_LOOP_SECONDS = 34;

let layerCounter = 0;

function shade(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const f = (c: number) => Math.round(Math.max(0, Math.min(255, c + (amount > 0 ? (255 - c) * amount : c * amount))));
  const r = f((n >> 16) & 255);
  const g = f((n >> 8) & 255);
  const b = f(n & 255);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}

/** "Chords · low" + "Chords · high" → "Chords"; otherwise "Kick + Bass". */
function mergedName(names: string[]): string {
  const bases = new Set(names.map((n) => n.split(' · ')[0]));
  return bases.size === 1 ? [...bases][0] : names.join(' + ');
}

export class Deck extends Emitter<{
  track: void;
  grid: void;
  selection: void;
  layers: void;
  status: void;
  mix: void;
}> {
  /** 'A' / 'B' on the transition page; a number for live-page sources. */
  readonly id: string;
  name = '';
  buffer: AudioBuffer | null = null;
  channels: Float32Array[] = [];
  mono: Float32Array = new Float32Array(0);
  sampleRate = 48000;
  analysis: TrackAnalysis | null = null;
  grid: Grid | null = null;
  key: KeyInfo | null = null;
  selection: Selection = { start: 0, bars: 4 };
  /** The selection the current layers were cut from (layers stay valid if the selection moves). */
  layerSelection: Selection | null = null;
  layerGrid: Grid | null = null;
  layers: Layer[] = [];
  detail: Detail = 'balanced';
  status: Status = 'empty';
  progress = { fraction: 0, stage: '' };
  error = '';
  readonly player = new LoopPlayer();
  /** Envelope of the raw (unsplit) loop, for the single source ring. */
  sourceEnvelope: Float32Array | null = null;
  sourcePeak = 1;
  loopRms = 0;
  private sourceKey = '';
  private generation = 0;

  constructor(id: string) {
    super();
    this.id = id;
  }

  get duration(): number {
    return this.mono.length / this.sampleRate;
  }
  get bpm(): number {
    return this.grid?.bpm ?? 120;
  }
  /** Tempo the current layers were cut at. */
  get loopBpm(): number {
    return this.layerGrid?.bpm ?? this.bpm;
  }
  get barSec(): number {
    return this.grid ? barLength(this.grid) : 2;
  }
  get totalBars(): number {
    if (!this.grid) return 0;
    return Math.max(0, Math.floor((this.duration - this.grid.downbeat - LOOP_CROSSFADE) / this.barSec));
  }
  /** RMS of the loop the layers were cut from (the layers' powers add up to it). */
  get layersRms(): number {
    return Math.sqrt(this.layers.reduce((a, l) => a + l.energy * l.energy, 0)) || this.loopRms;
  }
  get hasLayers(): boolean {
    return this.layers.length > 0;
  }
  /** True when the loop has moved since the layers were made. */
  get stale(): boolean {
    if (!this.layerSelection || !this.layerGrid || !this.grid) return false;
    return (
      this.layerSelection.start !== this.selection.start ||
      this.layerSelection.bars !== this.selection.bars ||
      this.layerGrid.bpm !== this.grid.bpm ||
      Math.abs(this.layerGrid.downbeat - this.grid.downbeat) > 1e-6
    );
  }

  barTime(bar: number, grid: Grid | null = this.grid): number {
    return grid ? grid.downbeat + bar * barLength(grid) : 0;
  }

  // --- Loading ----------------------------------------------------------------

  private reset(name: string): number {
    this.player.stop();
    this.name = name;
    this.layers = [];
    this.layerSelection = null;
    this.layerGrid = null;
    this.analysis = null;
    this.grid = null;
    this.key = null;
    this.sourceEnvelope = null;
    this.sourceKey = '';
    this.error = '';
    this.generation++;
    this.emit('layers');
    return this.generation;
  }

  async loadFile(file: File): Promise<void> {
    const gen = this.reset(file.name.replace(/\.[^.]+$/, ''));
    this.setStatus('loading', 0.05, 'Decoding audio');
    try {
      const buf = await decodeFile(file);
      if (gen !== this.generation) return;
      await this.setAudio(buf, gen);
    } catch (e) {
      if (gen !== this.generation) return;
      this.error = `Couldn't read “${file.name}”. Try WAV, MP3, AAC or FLAC.`;
      this.setStatus('empty');
      console.error(e);
    }
  }

  async loadDemo(which: 'A' | 'B'): Promise<void> {
    const gen = this.reset(which === 'A' ? 'Demo A' : 'Demo B');
    this.setStatus('loading', 0.1, 'Synthesising demo track');
    const sr = audio().sampleRate;
    const demo = await pool.run('demo', { which, sampleRate: sr });
    if (gen !== this.generation) return;
    this.name = demo.name;
    await this.setAudio(toBuffer(demo.channels, sr), gen);
  }

  private async setAudio(buf: AudioBuffer, gen: number): Promise<void> {
    this.buffer = buf;
    this.sampleRate = buf.sampleRate;
    this.channels = Array.from({ length: Math.min(2, buf.numberOfChannels) }, (_, c) => buf.getChannelData(c));
    this.mono = downmix(this.channels);
    this.emit('track');
    this.setStatus('analyzing', 0, 'Reading the track');
    const analysis = await pool.run(
      'analyze',
      { mono: this.mono, sampleRate: this.sampleRate },
      { onProgress: (f, s) => gen === this.generation && this.setStatus('analyzing', f, s) },
    );
    if (gen !== this.generation) return;
    this.analysis = analysis;
    this.grid = { ...analysis.grid };
    this.key = analysis.key;
    this.selection = this.suggestLoop(4);
    this.emit('grid');
    this.emit('selection');
    this.setStatus('ready');
    this.refreshSource();
  }

  /**
   * A good starting loop: the lead-in (A) mixes out of its last *full* phrase,
   * the follow-up (B) mixes in from its first one. "Full" means every band is
   * busy (kick + bass + music + tops), not just loud — an intro that's only
   * drums can be as loud as the drop.
   */
  suggestLoop(bars: number): Selection {
    const ov = this.analysis?.overview;
    const total = this.totalBars;
    if (!ov || !this.grid || total < bars) return { start: 0, bars: Math.max(1, Math.min(bars, total)) };
    const bandsPerBar = [ov.low, ov.mid, ov.high].map((band) => {
      const out = new Float32Array(total);
      for (let k = 0; k < total; k++) {
        const a = Math.floor(this.barTime(k) / ov.hop);
        const b = Math.floor(this.barTime(k + 1) / ov.hop);
        let s = 0;
        for (let i = a; i < b && i < band.length; i++) s += band[i];
        out[k] = s / Math.max(1, b - a);
      }
      const max = Math.max(1e-9, ...out);
      return out.map((v) => v / max);
    });
    const fullness = (k: number) => bandsPerBar.reduce((acc, b) => acc + Math.min(b[k], 1), 0);
    const windows: { start: number; e: number }[] = [];
    for (let s = 0; s + bars <= total; s += bars) {
      let e = 0;
      for (let k = s; k < s + bars; k++) e += fullness(k);
      windows.push({ start: s, e: e / bars });
    }
    const max = Math.max(...windows.map((w) => w.e));
    const strong = windows.filter((w) => w.e >= 0.9 * max);
    const pick = this.id === 'A' ? strong[strong.length - 1] : strong[0];
    return { start: pick.start, bars };
  }

  private setStatus(status: Status, fraction = 0, stage = ''): void {
    this.status = status;
    this.progress = { fraction, stage };
    this.emit('status');
  }

  // --- Grid & selection ------------------------------------------------------

  private keepSelectionAt(time: number, apply: () => void): void {
    apply();
    if (!this.grid) return;
    const bar = Math.round((time - this.grid.downbeat) / this.barSec);
    this.selection = this.clampSelection({ start: bar, bars: this.selection.bars });
    this.emit('grid');
    this.emit('selection');
    this.refreshSource();
  }

  setBpm(bpm: number): void {
    if (!this.grid || !(bpm >= 40 && bpm <= 250)) return;
    const t = this.barTime(this.selection.start);
    this.keepSelectionAt(t, () => {
      this.grid!.bpm = Math.round(bpm * 1000) / 1000;
      this.grid!.downbeat %= this.barSec;
    });
  }

  /** Shift the downbeat by whole beats (fixes "the one is in the wrong place"). */
  nudgeBeat(beats: number): void {
    if (!this.grid) return;
    const t = this.barTime(this.selection.start) + (beats * 60) / this.bpm;
    this.keepSelectionAt(t, () => {
      const bar = this.barSec;
      this.grid!.downbeat = ((((this.grid!.downbeat + (beats * 60) / this.bpm) % bar) + bar) % bar);
    });
  }

  /** Fine grid offset in milliseconds. */
  nudgeMs(ms: number): void {
    if (!this.grid) return;
    const t = this.barTime(this.selection.start) + ms / 1000;
    this.keepSelectionAt(t, () => {
      const bar = this.barSec;
      this.grid!.downbeat = (((this.grid!.downbeat + ms / 1000) % bar) + bar) % bar;
    });
  }

  clampSelection(s: Selection): Selection {
    const maxBars = Math.max(1, Math.floor(MAX_LOOP_SECONDS / this.barSec));
    const bars = Math.max(1, Math.min(s.bars, maxBars, this.totalBars || 1));
    const start = Math.max(0, Math.min(Math.round(s.start), Math.max(0, this.totalBars - bars)));
    return { start, bars };
  }

  setSelection(s: Selection): void {
    const next = this.clampSelection(s);
    if (next.start === this.selection.start && next.bars === this.selection.bars) return;
    this.selection = next;
    this.emit('selection');
    this.refreshSource();
  }

  // --- The raw loop -------------------------------------------------------------

  loopSamples(grid: Grid = this.grid!, sel: Selection = this.selection) {
    const sr = this.sampleRate;
    const start = Math.round((grid.downbeat + sel.start * barLength(grid)) * sr);
    const length = Math.round(sel.bars * barLength(grid) * sr);
    const crossfade = Math.min(Math.round(LOOP_CROSSFADE * sr), Math.max(0, this.channels[0].length - start - length));
    return { start, length, crossfade };
  }

  /** The selected loop, closed into a seamless cycle. */
  rawLoop(): Float32Array[] {
    const { start, length, crossfade } = this.loopSamples();
    return this.channels.map((c) => loopTrim(c.subarray(start, start + length + crossfade), length, crossfade));
  }

  /** Recompute the single "source ring" and, if no layers, what the looper plays. */
  private refreshSource(): void {
    if (!this.grid || !this.channels.length) return;
    const key = `${this.selection.start}:${this.selection.bars}:${this.grid.bpm}:${this.grid.downbeat}`;
    if (key === this.sourceKey) return;
    this.sourceKey = key;
    const loop = this.rawLoop();
    const mono = downmix(loop);
    this.sourceEnvelope = ringEnvelope(mono);
    this.sourcePeak = Math.max(1e-6, ...this.sourceEnvelope);
    this.loopRms = rms(mono);
    if (!this.hasLayers) this.player.setTracks([toBuffer(loop, this.sampleRate)]);
    this.emit('mix');
  }

  // --- Layers ---------------------------------------------------------------------

  private toLayers(data: LayerData[]): Layer[] {
    return data.map((d) => ({ ...d, id: `${this.id}${++layerCounter}`, name: '', custom: false, color: '', muted: false, solo: false }));
  }

  /** Give layers readable names ("Chords 2") and distinct colours. */
  private relabel(): void {
    const count = new Map<Role, number>();
    for (const l of this.layers) count.set(l.role, (count.get(l.role) ?? 0) + 1);
    const seen = new Map<Role, number>();
    for (const l of this.layers) {
      const n = (seen.get(l.role) ?? 0) + 1;
      seen.set(l.role, n);
      if (!l.custom) l.name = count.get(l.role)! > 1 ? `${ROLE_NAMES[l.role]} ${n}` : ROLE_NAMES[l.role];
      l.color = shade(ROLE_COLORS[l.role], (n - 1) * 0.28 * (n % 2 ? 1 : -1));
    }
  }

  async separate(): Promise<void> {
    if (!this.grid || this.status === 'separating') return;
    const gen = this.generation;
    const grid = { ...this.grid };
    const sel = { ...this.selection };
    const { start, length, crossfade } = this.loopSamples(grid, sel);
    const channels = this.channels.map((c) => c.slice(start, start + length + crossfade));
    this.player.stop();
    this.setStatus('separating', 0, 'Preparing');
    try {
      const data = await pool.run(
        'separate',
        { channels, sampleRate: this.sampleRate, loopLength: length, crossfade, bars: sel.bars, detail: this.detail },
        { onProgress: (f, s) => gen === this.generation && this.setStatus('separating', f, s), transfer: channels.map((c) => c.buffer) },
      );
      if (gen !== this.generation) return;
      this.layers = this.toLayers(data);
      this.layerSelection = sel;
      this.layerGrid = grid;
      this.relabel();
      this.syncPlayer();
      this.setStatus('ready');
      this.emit('layers');
    } catch (e) {
      console.error(e);
      this.error = 'Splitting failed — try a different loop.';
      this.setStatus('ready');
    }
  }

  async splitLayer(id: string, count = 2): Promise<void> {
    const layer = this.layers.find((l) => l.id === id);
    if (!layer || this.status === 'separating') return;
    const gen = this.generation;
    this.setStatus('separating', 0, `Splitting ${layer.name}`);
    const totalPower = this.loopRms ** 2;
    try {
      const data = await pool.run(
        'split',
        { channels: layer.channels, sampleRate: this.sampleRate, bars: this.layerSelection?.bars ?? 4, stream: layer.stream, count, totalPower },
        { onProgress: (f, s) => gen === this.generation && this.setStatus('separating', f, s) },
      );
      if (gen !== this.generation) return;
      // Pieces keep their parent's identity: same role and colour family,
      // named by register so it's obvious where they came from.
      const tags = count === 2 ? ['low', 'high'] : ['low', 'mid', 'high', 'top'].slice(0, count);
      const parts = this.toLayers(data).map((p, k) => ({ ...p, role: layer.role, name: `${layer.name} · ${tags[k] ?? k + 1}`, custom: true }));
      const i = this.layers.findIndex((l) => l.id === id);
      this.layers.splice(i, 1, ...parts);
      this.relabel();
      this.syncPlayer();
      this.setStatus('ready');
      this.emit('layers');
    } catch (e) {
      console.error(e);
      this.setStatus('ready');
    }
  }

  /** Sum layers back into one (the inverse of split — no re-analysis needed). */
  mergeLayers(ids: string[]): void {
    const parts = this.layers.filter((l) => ids.includes(l.id));
    if (parts.length < 2) return;
    const channels = mixChannels(parts.map((p) => p.channels));
    const mono = downmix(channels);
    const streams = new Set(parts.map((p) => p.stream));
    const stream: Stream = streams.size === 1 ? parts[0].stream : 'mixed';
    const loud = parts.reduce((a, b) => (b.share > a.share ? b : a));
    const env = ringEnvelope(mono);
    const steps = parts[0].pattern.length;
    const pattern = new Float32Array(steps);
    for (const p of parts) for (let i = 0; i < steps; i++) pattern[i] = Math.max(pattern[i], p.pattern[i]);
    const merged: Layer = {
      ...loud,
      id: `${this.id}${++layerCounter}`,
      name: mergedName(parts.map((p) => p.name)),
      custom: true,
      channels,
      stream,
      role: stream === 'mixed' ? 'mix' : loud.role,
      energy: rms(mono),
      share: parts.reduce((a, p) => a + p.share, 0),
      peak: Math.max(...parts.map((p) => p.peak)),
      centroid: parts.reduce((a, p) => a + p.centroid * p.share, 0) / Math.max(1e-9, parts.reduce((a, p) => a + p.share, 0)),
      envelope: env,
      pattern,
      muted: false,
      solo: false,
    };
    const first = this.layers.findIndex((l) => ids.includes(l.id));
    this.layers = this.layers.filter((l) => !ids.includes(l.id));
    this.layers.splice(first, 0, merged);
    this.layers.sort((a, b) => a.centroid - b.centroid);
    this.relabel();
    this.syncPlayer();
    this.emit('layers');
  }

  renameLayer(id: string, name: string): void {
    const l = this.layers.find((x) => x.id === id);
    if (!l || !name.trim()) return;
    l.name = name.trim();
    l.custom = true;
    this.emit('layers');
  }

  clearLayers(): void {
    this.layers = [];
    this.layerSelection = null;
    this.layerGrid = null;
    this.sourceKey = '';
    this.refreshSource();
    this.emit('layers');
  }

  // --- Solo / mute -----------------------------------------------------------------

  gains(): number[] {
    const anySolo = this.layers.some((l) => l.solo);
    return this.layers.map((l) => (anySolo ? (l.solo ? 1 : 0) : l.muted ? 0 : 1));
  }

  toggleSolo(id: string, exclusive = true): void {
    const l = this.layers.find((x) => x.id === id);
    if (!l) return;
    const next = !l.solo;
    if (exclusive) for (const x of this.layers) x.solo = false;
    l.solo = next;
    this.player.setGains(this.gains());
    this.emit('mix');
  }

  toggleMute(id: string): void {
    const l = this.layers.find((x) => x.id === id);
    if (!l) return;
    l.muted = !l.muted;
    this.player.setGains(this.gains());
    this.emit('mix');
  }

  /** Solo exactly one layer and start the loop (used by the analogue list). */
  audition(id: string): void {
    for (const x of this.layers) x.solo = x.id === id;
    this.player.setGains(this.gains());
    this.emit('mix');
    if (!this.player.playing) void this.player.play();
  }

  private syncPlayer(): void {
    if (this.hasLayers) this.player.setTracks(this.layers.map((l) => toBuffer(l.channels, this.sampleRate)), this.gains());
    else this.refreshSource();
  }
}
