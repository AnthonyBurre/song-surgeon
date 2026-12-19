// Track waveform: a whole-song overview strip and a zoomable detail view with
// the beat grid. The loop is a bar-snapped window you drag, stretch, or drop
// anywhere with a click. Colour encodes the spectrum — low end warm, mids gold,
// highs ice — the way DJ software paints its waveforms.

import type { Deck } from '../app/deck';
import { animate, wake } from './ticker';
import { fitCanvas, h, rgba } from './dom';
import { barLength } from '../dsp/tempo';

const LOW = [56, 112, 255];
const MID = [255, 160, 70];
const HIGH = [236, 246, 255];

function colour(l: number, m: number, hi: number, bright: number): string {
  // Sharpen towards the dominant band so colour actually means something.
  l = l ** 2.6;
  m = m ** 2.6;
  hi = (hi * 1.15) ** 2.6;
  const s = l + m + hi + 1e-6;
  const r = (LOW[0] * l + MID[0] * m + HIGH[0] * hi) / s;
  const g = (LOW[1] * l + MID[1] * m + HIGH[1] * hi) / s;
  const b = (LOW[2] * l + MID[2] * m + HIGH[2] * hi) / s;
  return `rgba(${r | 0},${g | 0},${b | 0},${bright})`;
}

export class WaveView {
  readonly el: HTMLElement;
  private overview: HTMLCanvasElement;
  private detail: HTMLCanvasElement;
  private t0 = 0;
  private t1 = 30;
  private drag: { mode: 'move' | 'left' | 'right' | 'pan' | 'overview'; x: number; start: number; bars: number; t0: number; t1: number; moved: boolean } | null = null;
  private hoverEdge: 'left' | 'right' | 'move' | null = null;
  private dirty = true;
  private wasPlaying = false;

  constructor(
    private deck: Deck,
    private accent: string,
  ) {
    this.overview = h('canvas', { class: 'wave-overview', 'aria-label': 'Whole-track overview' });
    this.detail = h('canvas', { class: 'wave-detail', 'aria-label': 'Loop selection — drag to move, drag edges to resize' });
    this.el = h('div', { class: 'wave' }, this.overview, this.detail);
    new ResizeObserver(() => this.invalidate()).observe(this.el);

    deck.on('track', () => {
      this.t0 = 0;
      this.t1 = Math.max(10, deck.duration);
      this.invalidate();
    });
    deck.on('grid', () => this.invalidate());
    deck.on('selection', () => {
      this.reveal();
      this.invalidate();
    });
    deck.on('layers', () => this.invalidate());
    deck.on('status', () => this.invalidate());

    this.detail.addEventListener('pointerdown', (e) => this.down(e));
    this.detail.addEventListener('pointermove', (e) => this.move(e));
    this.detail.addEventListener('pointerup', (e) => this.up(e));
    this.detail.addEventListener('pointercancel', () => (this.drag = null));
    this.detail.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    this.overview.addEventListener('pointerdown', (e) => {
      this.overview.setPointerCapture(e.pointerId);
      this.drag = { mode: 'overview', x: e.clientX, start: 0, bars: 0, t0: this.t0, t1: this.t1, moved: false };
      this.centreAt(e);
    });
    this.overview.addEventListener('pointermove', (e) => this.drag?.mode === 'overview' && this.centreAt(e));
    this.overview.addEventListener('pointerup', () => (this.drag = null));

    animate(() => this.draw());
  }

  /** Frame the loop with context either side. */
  reveal(force = false): void {
    if (!this.deck.grid) return;
    const bar = barLength(this.deck.grid);
    const s = this.deck.barTime(this.deck.selection.start);
    const e = s + this.deck.selection.bars * bar;
    const span = this.t1 - this.t0;
    if (!force && s >= this.t0 + bar * 0.5 && e <= this.t1 - bar * 0.5 && span < bar * 80) return;
    const want = Math.max(bar * 12, (e - s) * 2.6);
    const mid = (s + e) / 2;
    this.setView(mid - want / 2, mid + want / 2);
  }

  private setView(t0: number, t1: number): void {
    const dur = Math.max(1, this.deck.duration);
    let span = Math.max(1, Math.min(dur, t1 - t0));
    span = Math.max(span, 0.5);
    let a = t0;
    if (a < 0) a = 0;
    if (a + span > dur) a = Math.max(0, dur - span);
    this.t0 = a;
    this.t1 = a + span;
    this.invalidate();
  }

  private invalidate(): void {
    this.dirty = true;
    wake();
  }

  private centreAt(e: PointerEvent): void {
    const r = this.overview.getBoundingClientRect();
    const t = ((e.clientX - r.left) / r.width) * this.deck.duration;
    const span = this.t1 - this.t0;
    this.setView(t - span / 2, t + span / 2);
  }

  private xToTime(x: number): number {
    return this.t0 + (x / this.detail.clientWidth) * (this.t1 - this.t0);
  }

  private timeToX(t: number): number {
    return ((t - this.t0) / (this.t1 - this.t0)) * this.detail.clientWidth;
  }

  private selX(): [number, number] {
    const d = this.deck;
    if (!d.grid) return [0, 0];
    const a = this.timeToX(d.barTime(d.selection.start));
    const b = this.timeToX(d.barTime(d.selection.start + d.selection.bars));
    return [a, b];
  }

  private zone(x: number): 'left' | 'right' | 'move' | null {
    const [a, b] = this.selX();
    if (Math.abs(x - a) < 7) return 'left';
    if (Math.abs(x - b) < 7) return 'right';
    if (x > a && x < b) return 'move';
    return null;
  }

  private down(e: PointerEvent): void {
    if (!this.deck.grid) return;
    this.detail.setPointerCapture(e.pointerId);
    const x = e.offsetX;
    const z = this.zone(x);
    const { start, bars } = this.deck.selection;
    this.drag = { mode: z ?? 'pan', x: e.clientX, start, bars, t0: this.t0, t1: this.t1, moved: false };
  }

  private move(e: PointerEvent): void {
    if (!this.drag) {
      const z = this.zone(e.offsetX);
      if (z !== this.hoverEdge) {
        this.hoverEdge = z;
        this.detail.style.cursor = z === 'left' || z === 'right' ? 'ew-resize' : z === 'move' ? 'grab' : 'default';
        this.invalidate();
      }
      return;
    }
    const d = this.drag;
    const dx = e.clientX - d.x;
    if (Math.abs(dx) > 3) d.moved = true;
    if (!d.moved) return;
    const secPerPx = (d.t1 - d.t0) / this.detail.clientWidth;
    const bar = this.deck.barSec;
    const dBars = (dx * secPerPx) / bar;
    if (d.mode === 'pan') {
      this.setView(d.t0 - dx * secPerPx, d.t1 - dx * secPerPx);
    } else if (d.mode === 'move') {
      this.detail.style.cursor = 'grabbing';
      this.deck.setSelection({ start: Math.round(d.start + dBars), bars: d.bars });
    } else if (d.mode === 'left') {
      const end = d.start + d.bars;
      const start = Math.min(end - 1, Math.round(d.start + dBars));
      this.deck.setSelection({ start, bars: end - start });
    } else if (d.mode === 'right') {
      this.deck.setSelection({ start: d.start, bars: Math.max(1, Math.round(d.bars + dBars)) });
    }
  }

  private up(e: PointerEvent): void {
    const d = this.drag;
    this.drag = null;
    this.detail.style.cursor = 'default';
    if (!d || d.moved || d.mode !== 'pan' || !this.deck.grid) return;
    // A plain click drops the loop on the clicked bar.
    const t = this.xToTime(e.offsetX);
    const bar = Math.floor((t - this.deck.grid.downbeat) / this.deck.barSec);
    this.deck.setSelection({ start: bar, bars: this.deck.selection.bars });
  }

  private wheel(e: WheelEvent): void {
    e.preventDefault();
    const span = this.t1 - this.t0;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
      const dt = ((e.shiftKey ? e.deltaY : e.deltaX) / this.detail.clientWidth) * span;
      this.setView(this.t0 + dt, this.t1 + dt);
      return;
    }
    const k = Math.exp(e.deltaY * 0.0022);
    const t = this.xToTime(e.offsetX);
    const ns = Math.max(1, Math.min(this.deck.duration, span * k));
    const f = (t - this.t0) / span;
    this.setView(t - f * ns, t - f * ns + ns);
  }

  // --- Drawing ------------------------------------------------------------------------

  /** One column of the three-band waveform, mirrored about `mid`. */
  private bands(g: CanvasRenderingContext2D, x: number, mid: number, amp: number, l: number, m: number, hi: number, alpha: number): void {
    const draw = (v: number, rgb: number[], a: number) => {
      const hh = Math.max(0.5, Math.min(1, v) * amp);
      g.fillStyle = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a * alpha})`;
      g.fillRect(x, mid - hh, 1, hh * 2);
    };
    draw(l, LOW, 0.85);
    draw(m * 0.8, MID, 0.9);
    draw(hi * 0.6, HIGH, 0.95);
  }

  private draw(): boolean {
    const d = this.deck;
    // Only repaint when something changed or the loop is playing.
    const playing = d.player.phase() !== null;
    if (!this.dirty && !playing && !this.wasPlaying) return false;
    this.dirty = false;
    this.wasPlaying = playing;
    const ov = d.analysis?.overview;
    const og = fitCanvas(this.overview);
    const dg = fitCanvas(this.detail);
    const W = this.overview.clientWidth;
    const OH = this.overview.clientHeight;
    const DW = this.detail.clientWidth;
    const DH = this.detail.clientHeight;
    og.clearRect(0, 0, W, OH);
    dg.clearRect(0, 0, DW, DH);
    if (!ov || !d.grid) return false;

    const dur = d.duration;
    const [sa, sb] = [d.barTime(d.selection.start), d.barTime(d.selection.start + d.selection.bars)];

    // Overview: three nested bands (lows outermost, highs innermost).
    const cols = ov.peak.length;
    for (let x = 0; x < W; x++) {
      const i0 = Math.floor((x / W) * cols);
      const i1 = Math.max(i0 + 1, Math.floor(((x + 1) / W) * cols));
      let l = 0;
      let m = 0;
      let hi = 0;
      for (let i = i0; i < i1 && i < cols; i++) {
        l = Math.max(l, ov.low[i]);
        m = Math.max(m, ov.mid[i]);
        hi = Math.max(hi, ov.high[i]);
      }
      const t = (x / W) * dur;
      const a = t >= sa && t <= sb ? 1 : 0.5;
      this.bands(og, x, OH / 2, OH / 2 - 2, l, m, hi, a);
    }
    const vx0 = (this.t0 / dur) * W;
    const vx1 = (this.t1 / dur) * W;
    og.strokeStyle = 'rgba(255,255,255,0.5)';
    og.lineWidth = 1;
    og.strokeRect(Math.round(vx0) + 0.5, 0.5, Math.max(3, vx1 - vx0) - 1, OH - 1);
    og.fillStyle = rgba(this.accent, 0.9);
    og.fillRect((sa / dur) * W, OH - 2, Math.max(2, ((sb - sa) / dur) * W), 2);

    // Detail.
    const { t0, t1 } = this;
    const span = t1 - t0;
    const sr = d.sampleRate;
    const spp = (span * sr) / DW;
    const mid = DH / 2 + 7;
    const amp = DH / 2 - 12;
    const hopSec = ov.hop;
    for (let x = 0; x < DW; x++) {
      const ta = t0 + (x / DW) * span;
      const tb = t0 + ((x + 1) / DW) * span;
      const c0 = Math.floor(ta / hopSec);
      const c1 = Math.max(c0 + 1, Math.floor(tb / hopSec));
      let l = 0;
      let m = 0;
      let hi = 0;
      for (let i = c0; i < c1 && i < cols; i++) {
        l = Math.max(l, ov.low[i]);
        m = Math.max(m, ov.mid[i]);
        hi = Math.max(hi, ov.high[i]);
      }
      const inSel = ta >= sa && ta < sb;
      const alpha = inSel ? 1 : 0.45;
      if (spp < 400) {
        // Zoomed in: the real sample extremes, tinted by the dominant band.
        const s0 = Math.floor(ta * sr);
        const s1 = Math.max(s0 + 1, Math.floor(tb * sr));
        let top = -1;
        let bot = 1;
        for (let i = s0; i < s1 && i < d.mono.length; i++) {
          const v = d.mono[i];
          if (v > top) top = v;
          if (v < bot) bot = v;
        }
        if (top < bot) top = bot = 0;
        dg.fillStyle = colour(l, m, hi, alpha);
        const y0 = mid - top * amp;
        const y1 = mid - bot * amp;
        dg.fillRect(x, y0, 1, Math.max(1, y1 - y0));
      } else this.bands(dg, x, mid, amp, l, m, hi, alpha);
    }

    // Beat grid.
    const bar = barLength(d.grid);
    const beat = bar / 4;
    const pxPerBar = (bar / span) * DW;
    const firstBar = Math.floor((t0 - d.grid.downbeat) / bar);
    const lastBar = Math.ceil((t1 - d.grid.downbeat) / bar);
    const labelEvery = pxPerBar > 34 ? 1 : pxPerBar > 16 ? 4 : pxPerBar > 6 ? 8 : 16;
    dg.font = '600 9.5px ui-monospace, "SF Mono", Menlo, monospace';
    dg.textBaseline = 'top';
    for (let k = firstBar; k <= lastBar; k++) {
      const tb = d.grid.downbeat + k * bar;
      const x = Math.round(this.timeToX(tb)) + 0.5;
      if (k >= 0) {
        const phrase = k % 8 === 0;
        dg.fillStyle = phrase ? 'rgba(255,255,255,0.2)' : 'rgba(255,255,255,0.09)';
        dg.fillRect(x - 0.5, 14, 1, DH - 14);
        if (k % labelEvery === 0) {
          dg.fillStyle = phrase ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.4)';
          dg.fillText(String(k + 1), x + 3, 2);
        }
      }
      if (pxPerBar > 40)
        for (let b = 1; b < 4; b++) {
          const xb = Math.round(this.timeToX(tb + b * beat)) + 0.5;
          dg.fillStyle = 'rgba(255,255,255,0.04)';
          dg.fillRect(xb - 0.5, 14, 1, DH - 14);
        }
    }
    dg.fillStyle = 'rgba(255,255,255,0.06)';
    dg.fillRect(0, 13, DW, 1);

    // Where the current layers were cut from (if the loop has moved since).
    if (d.hasLayers && d.stale && d.layerSelection && d.layerGrid) {
      const la = this.timeToX(d.barTime(d.layerSelection.start, d.layerGrid));
      const lb = this.timeToX(d.barTime(d.layerSelection.start + d.layerSelection.bars, d.layerGrid));
      dg.setLineDash([3, 3]);
      dg.strokeStyle = 'rgba(255,255,255,0.4)';
      dg.strokeRect(la + 0.5, 15.5, lb - la - 1, DH - 17);
      dg.setLineDash([]);
    }

    // Loop window.
    const [xa, xb] = this.selX();
    dg.fillStyle = rgba(this.accent, 0.1);
    dg.fillRect(xa, 14, xb - xa, DH - 14);
    dg.strokeStyle = rgba(this.accent, 0.95);
    dg.lineWidth = 1.5;
    dg.strokeRect(xa + 0.75, 14.75, xb - xa - 1.5, DH - 15.5);
    for (const [x, edge] of [
      [xa, 'left'],
      [xb, 'right'],
    ] as const) {
      dg.fillStyle = this.hoverEdge === edge || this.drag?.mode === edge ? '#fff' : this.accent;
      dg.fillRect(x - 2, mid - 12, 4, 24);
    }
    dg.font = '700 9.5px ui-sans-serif, system-ui, sans-serif';
    const bars = `${d.selection.bars} BAR${d.selection.bars > 1 ? 'S' : ''}`;
    const room = xb - xa - 6;
    const label = dg.measureText(`LOOP · ${bars}`).width <= room ? `LOOP · ${bars}` : dg.measureText(bars).width <= room ? bars : '';
    if (label) {
      const tw = dg.measureText(label).width + 8;
      dg.fillStyle = this.accent;
      dg.fillRect(xa, 14, tw, 14);
      dg.fillStyle = '#07080b';
      dg.fillText(label, xa + 4, 16.5);
    }

    // Playhead while auditioning.
    const ph = d.player.phase();
    const sel = d.hasLayers && d.layerSelection ? d.layerSelection : d.selection;
    const g = d.hasLayers && d.layerGrid ? d.layerGrid : d.grid;
    if (ph !== null) {
      const ps = d.barTime(sel.start, g) + ph * sel.bars * barLength(g);
      const px = this.timeToX(ps);
      dg.fillStyle = '#fff';
      dg.fillRect(Math.round(px), 14, 1.5, DH - 14);
      og.fillStyle = '#fff';
      og.fillRect((ps / dur) * W, 0, 1, OH);
    }
    return ph !== null;
  }
}
