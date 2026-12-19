// The transition between two decks: analogue pairs, key/tempo strategy, the
// lane arrangement, and rendering it (in workers) to a playable mix.

import { Emitter } from './emitter';
import type { Deck } from './deck';
import { arrange, type Lane, type Preset } from './presets';
import { matchLayers, type Pair } from '../dsp/match';
import { harmonicShift, shiftKey, compatible, type KeyInfo } from '../dsp/key';
import { rampBars, type Ramp } from '../dsp/timeline';
import { laneLevel, type LanePlan, type MixPlan } from '../dsp/mixdown';
import { barLength } from '../dsp/tempo';
import { pool } from '../worker/pool';
import { toBuffer } from './audio';
import { dbToGain } from './mixutil';

export type TempoMode = 'ramp' | 'A' | 'B';
export type Scope = 'preview' | 'full';

export interface Rendered {
  buffer: AudioBuffer;
  scope: Scope;
  transitionStart: number;
  transitionEnd: number;
  duration: number;
  limiterDb: number;
  /** Bar length (s) of the audio before / after the transition. */
  preBar: number;
  postBar: number;
  ramp: Ramp;
  /** Snapshot of lanes as rendered, for visual sync. */
  lanes: Lane[];
}

const PREVIEW_BARS = 8;
const OVERLAP_SEC = 0.02;

export class Session extends Emitter<{ change: void; lanes: void; render: void }> {
  bars = 16;
  preset: Preset = 'swap';
  tempoMode: TempoMode = 'ramp';
  keyMatch = true;
  autoGain = true;
  lanes: Lane[] = [];
  pairs: Pair[] = [];
  status: 'idle' | 'rendering' | 'ready' | 'error' = 'idle';
  progress = 0;
  rendered: Rendered | null = null;
  exporting = false;
  private timer = 0;
  private generation = 0;
  private cache = new Map<string, Promise<Float32Array[]>>();

  constructor(
    readonly a: Deck,
    readonly b: Deck,
  ) {
    super();
    const onLayers = () => {
      this.cache.clear();
      this.rebuild();
    };
    a.on('layers', onLayers);
    b.on('layers', onLayers);
    a.on('track', () => this.cache.clear());
    b.on('track', () => this.cache.clear());
  }

  get ready(): boolean {
    return this.a.hasLayers && this.b.hasLayers;
  }

  /** Semitones B is shifted by: the smallest move onto a Camelot-compatible key. */
  get shift(): number {
    if (!this.keyMatch || !this.a.key || !this.b.key) return 0;
    return harmonicShift(this.b.key, this.a.key);
  }

  get suggestedShift(): number {
    if (!this.a.key || !this.b.key) return 0;
    return harmonicShift(this.b.key, this.a.key);
  }

  get bKeyShifted(): KeyInfo | null {
    return this.b.key ? shiftKey(this.b.key, this.shift) : null;
  }

  get keysCompatible(): boolean {
    const k = this.bKeyShifted;
    return !!(k && this.a.key && compatible(this.a.key, k));
  }

  /** Tempo the transition's layers are rendered at. */
  get renderBpm(): number {
    return this.tempoMode === 'B' ? this.b.loopBpm : this.a.loopBpm;
  }

  get rampTo(): number {
    return this.tempoMode === 'ramp' ? this.b.loopBpm : this.renderBpm;
  }

  get bGain(): number {
    if (!this.autoGain || !this.a.loopRms || !this.b.loopRms) return 1;
    return Math.max(0.5, Math.min(2, this.a.loopRms / this.b.loopRms));
  }

  // --- Arrangement ----------------------------------------------------------------

  rebuild(): void {
    if (!this.ready) {
      window.clearTimeout(this.timer);
      this.generation++;
      this.lanes = [];
      this.pairs = [];
      this.rendered = null;
      this.status = 'idle';
      this.emit('lanes');
      this.emit('render');
      return;
    }
    this.pairs = matchLayers(this.a.layers, this.b.layers, this.shift);
    this.lanes = arrange(this.preset, this.bars, this.a.layers, this.b.layers, this.pairs, this.lanes);
    this.emit('lanes');
    this.schedule();
  }

  setPreset(p: Preset): void {
    this.preset = p;
    this.lanes = arrange(p, this.bars, this.a.layers, this.b.layers, this.pairs, this.lanes);
    this.emit('change');
    this.emit('lanes');
    this.schedule();
  }

  setBars(n: number): void {
    this.bars = n;
    this.lanes = arrange(this.preset, n, this.a.layers, this.b.layers, this.pairs, this.lanes);
    this.emit('change');
    this.emit('lanes');
    this.schedule();
  }

  set<K extends 'tempoMode' | 'keyMatch' | 'autoGain'>(key: K, value: Session[K]): void {
    (this as Session)[key] = value;
    if (key === 'keyMatch') this.pairs = matchLayers(this.a.layers, this.b.layers, this.shift);
    this.emit('change');
    this.schedule();
  }

  updateLane(id: string, patch: Partial<Lane>): void {
    const lane = this.lanes.find((l) => l.id === id);
    if (!lane) return;
    Object.assign(lane, patch);
    this.emit('lanes');
    this.schedule();
  }

  // --- Rendering ------------------------------------------------------------------

  /** Debounced preview render after any edit. */
  schedule(delay = 320): void {
    window.clearTimeout(this.timer);
    if (!this.ready) return;
    this.timer = window.setTimeout(() => void this.renderPreview(), delay);
  }

  private conformed(kind: string, channels: () => Float32Array[], ratio: number, semis: number, loop: boolean): Promise<Float32Array[]> {
    const key = `${kind}:${ratio.toFixed(7)}:${semis}`;
    let p = this.cache.get(key);
    if (!p) {
      p =
        Math.abs(ratio - 1) < 1e-7 && semis === 0
          ? Promise.resolve(channels())
          : pool.run(loop ? 'conformLoop' : 'conformLinear', { channels: channels(), ratio, semitones: semis });
      this.cache.set(key, p);
      p.catch(() => this.cache.delete(key));
    }
    return p;
  }

  private async plan(scope: Scope, onStep: () => void): Promise<{ plan: MixPlan; meta: Omit<Rendered, 'buffer' | 'transitionStart' | 'transitionEnd' | 'duration' | 'limiterDb' | 'scope'> }> {
    const { a, b } = this;
    const sr = a.sampleRate;
    const T0 = this.renderBpm;
    const shift = this.shift;
    const bGain = this.bGain;
    const lanes = this.lanes.filter((l) => l.on && l.end > l.start);

    const lanePlans: LanePlan[] = await Promise.all(
      lanes.map(async (lane) => {
        const deck = lane.deck === 'A' ? a : b;
        const layer = deck.layers.find((l) => l.id === lane.layerId)!;
        const ratio = deck.loopBpm / T0;
        const semis = lane.deck === 'B' ? shift : 0;
        const channels = await this.conformed(`layer:${layer.id}`, () => layer.channels, ratio, semis, true);
        onStep();
        return {
          channels,
          anchorBar: lane.deck === 'A' ? 0 : this.bars,
          start: lane.start,
          end: lane.end,
          fadeIn: lane.fadeIn,
          fadeOut: lane.fadeOut,
          inShape: lane.inShape,
          outShape: lane.outShape,
          gain: dbToGain(lane.gainDb) * (lane.deck === 'B' ? bGain : 1),
        };
      }),
    );

    // Song audio either side, cut exactly where the loops were taken from.
    const ov = Math.round(OVERLAP_SEC * sr);
    const aSel = a.layerSelection!;
    const bSel = b.layerSelection!;
    const aGrid = a.layerGrid!;
    const bGrid = b.layerGrid!;
    const aBar = barLength(aGrid);
    const bBar = barLength(bGrid);
    const aCut = Math.round((aGrid.downbeat + aSel.start * aBar) * sr);
    const bCut = Math.round((bGrid.downbeat + (bSel.start + bSel.bars) * bBar) * sr);
    const aRatio = this.tempoMode === 'B' ? a.loopBpm / b.loopBpm : 1;
    const bRatio = this.tempoMode === 'A' ? b.loopBpm / a.loopBpm : 1;
    const aFrom = scope === 'full' ? 0 : Math.max(0, aCut - Math.round(PREVIEW_BARS * aBar * sr));
    const aTo = Math.min(a.channels[0].length, aCut + Math.ceil(ov / aRatio));
    const bFrom = Math.max(0, bCut - Math.ceil(ov / bRatio));
    const bTo = scope === 'full' ? b.channels[0].length : Math.min(b.channels[0].length, bCut + Math.round(PREVIEW_BARS * bBar * sr));
    const [pre, post] = await Promise.all([
      this.conformed(`pre:${a.id}:${aFrom}:${aTo}`, () => a.channels.map((c) => c.slice(aFrom, aTo)), aRatio, 0, false),
      this.conformed(`post:${b.id}:${bFrom}:${bTo}`, () => b.channels.map((c) => c.slice(bFrom, bTo)), bRatio, shift, false),
    ]);
    onStep();

    const ramp: Ramp = { bars: this.bars, from: T0, to: this.rampTo, beatsPerBar: 4 };
    return {
      plan: {
        sampleRate: sr,
        bars: this.bars,
        beatsPerBar: 4,
        bpm: T0,
        rampTo: this.tempoMode === 'ramp' ? this.rampTo : null,
        lanes: lanePlans,
        pre,
        post,
        preGain: 1,
        postGain: bGain,
        overlap: ov,
        edgeFade: scope === 'full' ? 0 : Math.round(0.4 * sr),
        limiter: true,
      },
      meta: {
        preBar: (240 / a.loopBpm) * aRatio,
        postBar: (240 / b.loopBpm) * bRatio,
        ramp,
        lanes: lanes.map((l) => ({ ...l })),
      },
    };
  }

  private async render(scope: Scope, onProgress: (f: number) => void): Promise<Rendered> {
    let steps = 0;
    const total = this.lanes.filter((l) => l.on).length + 2;
    const { plan, meta } = await this.plan(scope, () => onProgress((++steps / total) * 0.8));
    const res = await pool.run('mixdown', plan);
    onProgress(1);
    return {
      ...meta,
      scope,
      buffer: toBuffer(res.channels, plan.sampleRate),
      transitionStart: res.transitionStart,
      transitionEnd: res.transitionEnd,
      duration: res.duration,
      limiterDb: res.limiterDb,
    };
  }

  async renderPreview(): Promise<void> {
    if (!this.ready) return;
    const gen = ++this.generation;
    this.status = 'rendering';
    this.progress = 0;
    this.emit('render');
    try {
      const r = await this.render('preview', (f) => {
        if (gen !== this.generation) return;
        this.progress = f;
        this.emit('render');
      });
      if (gen !== this.generation) return;
      this.rendered = r;
      this.status = 'ready';
    } catch (e) {
      console.error(e);
      if (gen !== this.generation) return;
      this.status = 'error';
    }
    this.emit('render');
  }

  /** Render the complete mix (whole of A, transition, whole of B) for export. */
  async renderFull(onProgress: (f: number) => void): Promise<Rendered> {
    this.exporting = true;
    this.emit('render');
    try {
      return await this.render('full', onProgress);
    } finally {
      this.exporting = false;
      this.emit('render');
    }
  }

  // --- Visual sync ------------------------------------------------------------------

  /** Transition bar position at output time t (negative before, > bars after). */
  barAt(r: Rendered, t: number): number {
    if (t < r.transitionStart) return (t - r.transitionStart) / r.preBar;
    if (t <= r.transitionEnd) {
      if (Math.abs(r.ramp.to - r.ramp.from) < 1e-6) return ((t - r.transitionStart) * r.ramp.from) / 240;
      return rampBars(r.ramp, t - r.transitionStart);
    }
    return r.ramp.bars + (t - r.transitionEnd) / r.postBar;
  }

  /** What each deck's rings should show at transition bar x: loop phase + per-layer level. */
  visualState(deck: Deck, r: Rendered, x: number): { phase: number; levels: number[] } {
    const loopBars = deck.layerSelection?.bars ?? 4;
    const anchor = deck.id === 'A' ? 0 : r.ramp.bars;
    const phase = ((((x - anchor) % loopBars) + loopBars) % loopBars) / loopBars;
    const before = x < 0;
    const after = x > r.ramp.bars;
    const levels = deck.layers.map((layer) => {
      if (before) return deck.id === 'A' ? 0.75 : 0;
      if (after) return deck.id === 'B' ? 0.75 : 0;
      const lane = r.lanes.find((l) => l.layerId === layer.id);
      if (!lane) return 0;
      return laneLevel({ ...lane, channels: [], anchorBar: 0, gain: 1 }, x);
    });
    return { phase, levels };
  }
}
