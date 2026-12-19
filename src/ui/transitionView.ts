// The transition editor: an arranger with one lane per layer (A's and B's
// analogues interleaved), each a looping clip you can move, trim, and give a
// cut / fade / filter-sweep entry and exit. Every edit re-renders the preview
// in the background; the mix strip below plays it with a synced playhead.

import type { Session, Rendered } from '../app/session';
import type { Deck, Layer } from '../app/deck';
import type { Lane } from '../app/presets';
import { PRESETS, type Preset } from '../app/presets';
import type { MixPlayer } from '../app/players';
import { h, icons, segmented, fitCanvas, rgba } from './dom';
import { animate, wake } from './ticker';
import { laneLevel, type EdgeShape } from '../dsp/mixdown';
import { rampTime } from '../dsp/timeline';
import { trimBpm } from './platter';
import { formatTime, gainToDb } from '../app/mixutil';
import { encodeWav, download, slug } from '../app/export';
import { channelsOf, markUsed } from '../app/audio';

const SHAPES: EdgeShape[] = ['cut', 'fade', 'filter'];
const SHAPE_LABEL: Record<EdgeShape, string> = { cut: 'CUT', fade: 'FADE', filter: 'FILTER' };

export class TransitionView {
  readonly el: HTMLElement;
  private presetSeg: ReturnType<typeof segmented<Preset>>;
  private barsSeg: ReturnType<typeof segmented<number>>;
  private tempoSeg: ReturnType<typeof segmented<'ramp' | 'A' | 'B'>>;
  private gainToggle: HTMLInputElement;
  private gainNote: HTMLElement;
  private hint: HTMLElement;
  private ruler: HTMLElement;
  private lanesEl: HTMLElement;
  private playhead: HTMLElement;
  private arranger: HTMLElement;
  private strip: HTMLCanvasElement;
  private playBtn: HTMLButtonElement;
  private clock: HTMLElement;
  private renderState: HTMLElement;
  private exportBtn: HTMLButtonElement;
  private previewBtn: HTMLButtonElement;
  private peaks: { min: Float32Array; max: Float32Array; width: number; buf: AudioBuffer } | null = null;
  private dragging = false;

  constructor(
    private session: Session,
    private player: MixPlayer,
    private colors: { a: string; b: string },
  ) {
    const s = session;
    this.presetSeg = segmented(
      PRESETS.map((p) => ({ value: p.id, label: p.name, title: p.hint })),
      s.preset,
      (p) => s.setPreset(p),
    );
    this.barsSeg = segmented(
      [8, 16, 32].map((n) => ({ value: n, label: String(n) })),
      s.bars,
      (n) => s.setBars(n),
    );
    this.tempoSeg = segmented<'ramp' | 'A' | 'B'>(
      [
        { value: 'ramp', label: 'Glide', title: 'Tempo glides from A to B across the transition — neither song is stretched outside it' },
        { value: 'A', label: 'Hold A', title: 'Everything at A’s tempo (B is stretched for the rest of the mix)' },
        { value: 'B', label: 'Hold B', title: 'Everything at B’s tempo (A is stretched before the transition)' },
      ],
      s.tempoMode,
      (m) => s.set('tempoMode', m),
    );
    this.gainToggle = h('input', { type: 'checkbox', checked: s.autoGain, onchange: () => s.set('autoGain', this.gainToggle.checked) });
    this.gainNote = h('span', { class: 'ctl-note' });
    this.hint = h('p', { class: 'preset-hint' });

    this.ruler = h('div', { class: 'ruler' });
    this.lanesEl = h('div', { class: 'lanes' });
    this.playhead = h('div', { class: 'arr-playhead' });
    this.arranger = h('div', { class: 'arranger' }, this.ruler, this.lanesEl, this.playhead);

    this.playBtn = h('button', { class: 'play-btn', type: 'button', title: 'Play / pause (space)', onclick: () => this.togglePlay() }, icons.play());
    this.clock = h('span', { class: 'clock' }, '0:00.0');
    this.renderState = h('span', { class: 'render-state' });
    this.strip = h('canvas', { class: 'mix-strip', 'aria-label': 'Rendered transition — click to seek' });
    this.previewBtn = h('button', { class: 'btn', type: 'button', title: 'Download what you hear: 8 bars either side of the transition', onclick: () => this.exportPreview() }, icons.download(), h('span', null, 'Preview WAV'));
    this.exportBtn = h('button', { class: 'btn primary', type: 'button', title: 'Render the whole of A, the transition, and the whole of B', onclick: () => void this.exportFull() }, icons.download(), h('span', null, 'Full mix WAV'));

    this.el = h(
      'section',
      { class: 'panel transition' },
      h('div', { class: 'section-head' }, h('span', { class: 'step' }, '04'), h('h2', null, 'Build the transition'), h('p', null, 'Drag clips to move them, their ends to trim, the knobs to set fade length. Click a CUT / FADE / FILTER tag to change how a layer enters or leaves.')),
      h(
        'div',
        { class: 'controls' },
        h('div', { class: 'ctl' }, h('span', { class: 'tool-label' }, 'Shape'), this.presetSeg),
        h('div', { class: 'ctl' }, h('span', { class: 'tool-label' }, 'Length'), this.barsSeg, h('span', { class: 'tool-unit' }, 'bars')),
        h('div', { class: 'ctl' }, h('span', { class: 'tool-label' }, 'Tempo'), this.tempoSeg),
        h('label', { class: 'ctl switch' }, this.gainToggle, h('span', { class: 'switch-ui' }), h('span', null, 'Match loudness'), this.gainNote),
      ),
      this.hint,
      this.arranger,
      h(
        'div',
        { class: 'output' },
        h('div', { class: 'transport' }, this.playBtn, this.clock, this.renderState, h('span', { class: 'spacer' }), this.previewBtn, this.exportBtn),
        this.strip,
      ),
    );

    this.strip.addEventListener('pointerdown', (e) => {
      const r = this.session.rendered;
      if (!r) return;
      const rect = this.strip.getBoundingClientRect();
      this.player.seek(((e.clientX - rect.left) / rect.width) * r.duration);
      if (!this.player.playing) void this.player.play();
    });
    new ResizeObserver(() => {
      this.peaks = null;
      this.renderLanes();
      wake();
    }).observe(this.arranger);

    s.on('change', () => this.syncControls());
    s.on('lanes', () => {
      if (!this.dragging) this.renderLanes();
      this.syncControls();
    });
    s.on('render', () => this.onRender());
    for (const d of [s.a, s.b]) d.on('layers', () => this.syncControls());
    player.onState = () => {
      markUsed(player);
      this.playBtn.replaceChildren(player.playing ? icons.pause() : icons.play());
      wake();
    };
    animate(() => this.frame());
    this.syncControls();
    this.renderLanes();
  }

  private togglePlay(): void {
    if (!this.session.rendered) return;
    this.player.toggle();
  }

  private syncControls(): void {
    const s = this.session;
    this.el.classList.toggle('inactive', !s.ready);
    this.presetSeg.set(s.preset);
    this.barsSeg.set(s.bars);
    this.tempoSeg.set(s.tempoMode);
    this.gainToggle.checked = s.autoGain;
    const db = gainToDb(s.bGain);
    this.gainNote.textContent = s.autoGain && Math.abs(db) > 0.05 ? `B ${db > 0 ? '+' : ''}${db.toFixed(1)} dB` : '';
    const bpmA = trimBpm(s.a.loopBpm);
    const bpmB = trimBpm(s.b.loopBpm);
    const tempo = s.tempoMode === 'ramp' ? `${bpmA} → ${bpmB} BPM` : `${trimBpm(s.renderBpm)} BPM throughout`;
    this.hint.textContent = s.ready ? `${PRESETS.find((p) => p.id === s.preset)!.hint}  ·  ${tempo}` : 'Split both loops into layers to start building.';
  }

  // --- Lanes ---------------------------------------------------------------------------

  private layerOf(lane: Lane): { deck: Deck; layer: Layer } | null {
    const deck = lane.deck === 'A' ? this.session.a : this.session.b;
    const layer = deck.layers.find((l) => l.id === lane.layerId);
    return layer ? { deck, layer } : null;
  }

  private renderLanes(): void {
    const s = this.session;
    const N = s.bars;
    this.arranger.style.setProperty('--bars', String(N));
    this.ruler.innerHTML = '';
    this.lanesEl.innerHTML = '';
    if (!s.ready) {
      this.lanesEl.append(h('div', { class: 'lanes-empty' }, ...[0, 1, 2, 3, 4].map((i) => h('div', { class: 'ghost-lane', style: `--i:${i}` }))));
      return;
    }
    const track = h('div', { class: 'ruler-track' });
    const step = N > 16 ? 4 : N > 8 ? 2 : 1;
    for (let k = 0; k <= N; k++) {
      const x = (k / N) * 100;
      track.append(h('span', { class: `tick${k % 4 === 0 ? ' major' : ''}`, style: `left:${x}%` }));
      if (k % step === 0 && k < N) track.append(h('span', { class: 'tick-label', style: `left:${x}%` }, String(k + 1)));
    }
    track.append(
      h('span', { class: 'edge-label a', style: `color:${this.colors.a}` }, `◀ ${s.a.name || 'A'}`),
      h('span', { class: 'edge-label b', style: `color:${this.colors.b}` }, `${s.b.name || 'B'} ▶`),
    );
    if (s.tempoMode === 'ramp' && Math.abs(s.a.loopBpm - s.b.loopBpm) > 0.01)
      track.append(h('span', { class: 'tempo-glide' }, `${trimBpm(s.a.loopBpm)}`, h('i'), `${trimBpm(s.b.loopBpm)} BPM`));
    this.ruler.append(h('div', { class: 'lane-head ruler-head' }), track);

    for (const lane of s.lanes) {
      const info = this.layerOf(lane);
      if (!info) continue;
      this.lanesEl.append(this.laneRow(lane, info.deck, info.layer));
    }
  }

  private laneRow(lane: Lane, deck: Deck, layer: Layer): HTMLElement {
    const s = this.session;
    const accent = deck.id === 'A' ? this.colors.a : this.colors.b;
    const onBtn = h(
      'button',
      {
        class: `lane-on${lane.on ? ' on' : ''}`,
        type: 'button',
        title: lane.on ? 'Mute this lane' : 'Unmute this lane',
        style: `--c:${layer.color}`,
        onclick: () => s.updateLane(lane.id, { on: !lane.on }),
      },
    );
    const head = h(
      'div',
      { class: 'lane-head' },
      onBtn,
      h('span', { class: 'lane-deck', style: `color:${accent}` }, deck.id),
      h('span', { class: 'lane-name', title: layer.name }, layer.name),
    );
    const canvas = h('canvas', { class: 'clip-canvas' });
    const inTag = h('button', { class: 'edge-tag in', type: 'button', title: 'How this layer enters — click to change' }, SHAPE_LABEL[lane.fadeIn > 0 ? lane.inShape : 'cut']);
    const outTag = h('button', { class: 'edge-tag out', type: 'button', title: 'How this layer leaves — click to change' }, SHAPE_LABEL[lane.fadeOut > 0 ? lane.outShape : 'cut']);
    const knobIn = h('span', { class: 'knob in', title: 'Drag to set the entry length' });
    const knobOut = h('span', { class: 'knob out', title: 'Drag to set the exit length' });
    const block = h(
      'div',
      { class: 'clip', style: `--c:${layer.color}` },
      canvas,
      h('span', { class: 'grip l' }),
      h('span', { class: 'grip r' }),
      knobIn,
      knobOut,
      inTag,
      outTag,
    );
    const trackEl = h('div', { class: 'lane-track' }, block);
    const row = h('div', { class: `lane${lane.on ? '' : ' off'}` }, head, trackEl);

    const place = () => {
      const N = s.bars;
      block.style.left = `${(lane.start / N) * 100}%`;
      block.style.width = `${((lane.end - lane.start) / N) * 100}%`;
      const len = lane.end - lane.start;
      knobIn.style.left = `${(Math.min(len, lane.inShape === 'cut' ? 0 : lane.fadeIn) / len) * 100}%`;
      knobOut.style.left = `${(1 - Math.min(len, lane.outShape === 'cut' ? 0 : lane.fadeOut) / len) * 100}%`;
      inTag.textContent = SHAPE_LABEL[lane.fadeIn > 0 ? lane.inShape : 'cut'];
      outTag.textContent = SHAPE_LABEL[lane.fadeOut > 0 ? lane.outShape : 'cut'];
      requestAnimationFrame(() => this.drawClip(canvas, lane, deck, layer));
    };
    place();

    const cycle = (edge: 'in' | 'out') => {
      const shapeKey = edge === 'in' ? 'inShape' : 'outShape';
      const lenKey = edge === 'in' ? 'fadeIn' : 'fadeOut';
      const cur: EdgeShape = lane[lenKey] > 0 ? lane[shapeKey] : 'cut';
      const next = SHAPES[(SHAPES.indexOf(cur) + 1) % SHAPES.length];
      const len = lane.end - lane.start;
      const patch: Partial<Lane> = { [shapeKey]: next };
      if (next === 'cut') patch[lenKey] = 0;
      else if (lane[lenKey] <= 0) patch[lenKey] = Math.max(1, Math.min(4, Math.floor(len / 2)));
      s.updateLane(lane.id, patch);
    };
    for (const tag of [inTag, outTag]) tag.addEventListener('pointerdown', (e) => e.stopPropagation());
    inTag.addEventListener('click', (e) => {
      e.stopPropagation();
      cycle('in');
    });
    outTag.addEventListener('click', (e) => {
      e.stopPropagation();
      cycle('out');
    });

    // Drag: move / trim / fade lengths, snapped to the bar (fades to half bars).
    const startDrag = (e: PointerEvent, mode: 'move' | 'l' | 'r' | 'fin' | 'fout') => {
      e.preventDefault();
      e.stopPropagation();
      const target = e.currentTarget as HTMLElement;
      target.setPointerCapture(e.pointerId);
      const pxPerBar = trackEl.clientWidth / s.bars;
      const x0 = e.clientX;
      const orig = { ...lane };
      this.dragging = true;
      block.classList.add('active');
      const mv = (ev: PointerEvent) => {
        const db = (ev.clientX - x0) / pxPerBar;
        const N = s.bars;
        const snap = (v: number, q = 1) => Math.round(v / q) * q;
        const patch: Partial<Lane> = {};
        if (mode === 'move') {
          const len = orig.end - orig.start;
          const st = Math.max(0, Math.min(N - len, snap(orig.start + db)));
          patch.start = st;
          patch.end = st + len;
        } else if (mode === 'l') {
          patch.start = Math.max(0, Math.min(orig.end - 1, snap(orig.start + db)));
        } else if (mode === 'r') {
          patch.end = Math.min(N, Math.max(orig.start + 1, snap(orig.end + db)));
        } else if (mode === 'fin') {
          const v = Math.max(0, Math.min(orig.end - orig.start, snap(orig.fadeIn + db, 0.5)));
          patch.fadeIn = v;
          if (v > 0 && orig.inShape === 'cut') patch.inShape = 'fade';
        } else {
          const v = Math.max(0, Math.min(orig.end - orig.start, snap(orig.fadeOut - db, 0.5)));
          patch.fadeOut = v;
          if (v > 0 && orig.outShape === 'cut') patch.outShape = 'fade';
        }
        Object.assign(lane, patch);
        const len = lane.end - lane.start;
        lane.fadeIn = Math.min(lane.fadeIn, len);
        lane.fadeOut = Math.min(lane.fadeOut, len);
        place();
      };
      const up = () => {
        target.removeEventListener('pointermove', mv);
        target.removeEventListener('pointerup', up);
        target.removeEventListener('pointercancel', up);
        block.classList.remove('active');
        this.dragging = false;
        s.updateLane(lane.id, {});
      };
      target.addEventListener('pointermove', mv);
      target.addEventListener('pointerup', up);
      target.addEventListener('pointercancel', up);
    };
    block.addEventListener('pointerdown', (e) => startDrag(e, 'move'));
    block.querySelector<HTMLElement>('.grip.l')!.addEventListener('pointerdown', (e) => startDrag(e, 'l'));
    block.querySelector<HTMLElement>('.grip.r')!.addEventListener('pointerdown', (e) => startDrag(e, 'r'));
    knobIn.addEventListener('pointerdown', (e) => startDrag(e, 'fin'));
    knobOut.addEventListener('pointerdown', (e) => startDrag(e, 'fout'));
    return row;
  }

  /** The clip's content: the layer's envelope tiled across the lane, shaped by its fades. */
  private drawClip(canvas: HTMLCanvasElement, lane: Lane, deck: Deck, layer: Layer): void {
    const W = canvas.clientWidth;
    const H = canvas.clientHeight;
    if (!W || !H) return;
    const g = fitCanvas(canvas);
    g.clearRect(0, 0, W, H);
    const len = lane.end - lane.start;
    const loopBars = deck.layerSelection?.bars ?? 4;
    const anchor = deck.id === 'A' ? 0 : this.session.bars;
    const env = layer.envelope;
    let ep = 0;
    for (const v of env) ep = Math.max(ep, v);
    const plan = { ...lane, channels: [], anchorBar: anchor, gain: 1 };
    const mid = H / 2;
    for (let x = 0; x < W; x++) {
      const bx = lane.start + ((x + 0.5) / W) * len;
      const ph = ((((bx - anchor) % loopBars) + loopBars) % loopBars) / loopBars;
      const e = Math.pow(env[Math.floor(ph * env.length) % env.length] / (ep || 1), 0.8);
      const gl = laneLevel(plan, bx);
      const hh = Math.max(0.5, e * gl * (H / 2 - 3));
      g.fillStyle = rgba(layer.color, 0.3 + 0.55 * gl);
      g.fillRect(x, mid - hh, 1, hh * 2);
    }
    // Filter sweeps: hatched overlay.
    const hatch = (x0: number, x1: number, dir: 1 | -1) => {
      g.save();
      g.beginPath();
      g.rect(x0, 0, x1 - x0, H);
      g.clip();
      g.strokeStyle = 'rgba(255,255,255,0.13)';
      g.lineWidth = 1;
      for (let x = x0 - H; x < x1 + H; x += 5) {
        g.beginPath();
        g.moveTo(x, dir > 0 ? H : 0);
        g.lineTo(x + H, dir > 0 ? 0 : H);
        g.stroke();
      }
      g.restore();
    };
    if (lane.inShape === 'filter' && lane.fadeIn > 0) hatch(0, (lane.fadeIn / len) * W, 1);
    if (lane.outShape === 'filter' && lane.fadeOut > 0) hatch(W - (lane.fadeOut / len) * W, W, -1);
    // Gain curve.
    g.beginPath();
    for (let x = 0; x <= W; x += 2) {
      const gl = laneLevel(plan, lane.start + (Math.min(x, W - 0.5) / W) * len);
      const y = H - 2 - gl * (H - 4);
      if (x === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.strokeStyle = 'rgba(255,255,255,0.75)';
    g.lineWidth = 1.2;
    g.stroke();
  }

  // --- Output -------------------------------------------------------------------------

  private onRender(): void {
    const s = this.session;
    const r = s.rendered;
    if (r && this.peaks?.buf !== r.buffer) {
      this.peaks = null;
      this.player.setBuffer(r.buffer);
    } else if (!r && this.player.hasBuffer) {
      this.peaks = null;
      this.player.setBuffer(null);
    }
    if (s.exporting) this.renderState.textContent = 'Rendering the full mix…';
    else if (s.status === 'rendering') this.renderState.textContent = `Rendering ${Math.round(s.progress * 100)}%`;
    else if (s.status === 'error') this.renderState.textContent = 'Render failed';
    else if (r) this.renderState.textContent = r.limiterDb < -0.5 ? `Ready · limiter ${r.limiterDb.toFixed(1)} dB` : 'Ready';
    else this.renderState.textContent = '';
    this.renderState.classList.toggle('busy', s.status === 'rendering' || s.exporting);
    this.exportBtn.disabled = !r || s.exporting;
    this.previewBtn.disabled = !r;
    this.playBtn.disabled = !r;
    wake();
  }

  private computePeaks(r: Rendered, W: number): void {
    const chs = channelsOf(r.buffer);
    const n = r.buffer.length;
    const min = new Float32Array(W);
    const max = new Float32Array(W);
    for (let x = 0; x < W; x++) {
      const a = Math.floor((x / W) * n);
      const b = Math.max(a + 1, Math.floor(((x + 1) / W) * n));
      let lo = 0;
      let hi = 0;
      for (const ch of chs)
        for (let i = a; i < b; i += 4) {
          const v = ch[i];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      min[x] = lo;
      max[x] = hi;
    }
    this.peaks = { min, max, width: W, buf: r.buffer };
  }

  private frame(): boolean {
    const s = this.session;
    const r = s.rendered;
    const g = fitCanvas(this.strip);
    const W = this.strip.clientWidth;
    const H = this.strip.clientHeight;
    g.clearRect(0, 0, W, H);
    const t = this.player.position();
    this.clock.textContent = r ? `${formatTime(t)} / ${formatTime(r.duration)}` : '0:00.0';
    if (!r || !W) {
      this.playhead.style.display = 'none';
      return false;
    }
    if (!this.peaks || this.peaks.width !== W || this.peaks.buf !== r.buffer) this.computePeaks(r, W);
    const pk = this.peaks!;
    const xs = (r.transitionStart / r.duration) * W;
    const xe = (r.transitionEnd / r.duration) * W;
    // Sections.
    const grad = g.createLinearGradient(xs, 0, xe, 0);
    grad.addColorStop(0, rgba(this.colors.a, 0.16));
    grad.addColorStop(1, rgba(this.colors.b, 0.16));
    g.fillStyle = rgba(this.colors.a, 0.06);
    g.fillRect(0, 0, xs, H);
    g.fillStyle = grad;
    g.fillRect(xs, 0, xe - xs, H);
    g.fillStyle = rgba(this.colors.b, 0.06);
    g.fillRect(xe, 0, W - xe, H);
    // Bar ticks through the transition (they tighten as the tempo glides up).
    for (let k = 0; k <= r.ramp.bars; k++) {
      const x = ((r.transitionStart + rampTime(r.ramp, k)) / r.duration) * W;
      g.fillStyle = k % 4 === 0 ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.08)';
      g.fillRect(Math.round(x), 0, 1, H);
    }
    const mid = H / 2 + 6;
    const amp = H / 2 - 9;
    for (let x = 0; x < W; x++) {
      const col = x < xs ? this.colors.a : x > xe ? this.colors.b : '#ffffff';
      const played = x / W <= t / r.duration;
      g.fillStyle = rgba(col, played ? 0.95 : 0.5);
      const y0 = mid - pk.max[x] * amp;
      const y1 = mid - pk.min[x] * amp;
      g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
    g.font = '700 9.5px ui-sans-serif, system-ui, sans-serif';
    g.textBaseline = 'top';
    g.fillStyle = rgba(this.colors.a, 0.9);
    g.fillText('A', 6, 4);
    g.fillStyle = 'rgba(255,255,255,0.75)';
    g.fillText(`TRANSITION · ${r.ramp.bars} BARS`, xs + 6, 4);
    g.fillStyle = rgba(this.colors.b, 0.9);
    g.fillText('B', xe + 6, 4);
    const px = (t / r.duration) * W;
    g.fillStyle = '#fff';
    g.fillRect(Math.round(px), 0, 1.5, H);

    // Arranger playhead.
    const x = s.barAt(r, t);
    const show = (this.player.playing || t > 0) && x >= 0 && x <= s.bars;
    this.playhead.style.display = show ? 'block' : 'none';
    if (show) {
      const head = this.arranger.querySelector<HTMLElement>('.ruler-head');
      const off = head ? head.offsetWidth : 0;
      const tw = this.arranger.clientWidth - off;
      this.playhead.style.left = `${off + (x / s.bars) * tw}px`;
    }
    return this.player.playing;
  }

  private exportPreview(): void {
    const r = this.session.rendered;
    if (!r) return;
    download(encodeWav(channelsOf(r.buffer), r.buffer.sampleRate), `${this.fileBase()}-preview.wav`, 'audio/wav');
  }

  private async exportFull(): Promise<void> {
    const label = this.exportBtn.lastChild as HTMLElement;
    try {
      const r = await this.session.renderFull((f) => (label.textContent = `Rendering ${Math.round(f * 100)}%`));
      label.textContent = 'Encoding…';
      await new Promise((res) => setTimeout(res, 30));
      download(encodeWav(channelsOf(r.buffer), r.buffer.sampleRate), `${this.fileBase()}.wav`, 'audio/wav');
    } catch (e) {
      console.error(e);
    } finally {
      label.textContent = 'Full mix WAV';
    }
  }

  private fileBase(): string {
    return `${slug(this.session.a.name)}-into-${slug(this.session.b.name)}`;
  }
}
