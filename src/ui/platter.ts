// The platter: every layer of a deck's loop drawn as a concentric ring.
//
// One revolution = one loop. Angle is time (12 o'clock = the downbeat, running
// clockwise), the ring's thickness is the layer's amplitude, and rings nest
// from sub-bass at the core to air at the rim. While a loop plays, a sweep arm
// turns with the music; the rings light up behind it like a comet tail and
// each one breathes with its own live level. Muted rings go dark, soloed rings
// stay lit while the rest recede.

import type { Deck } from '../app/deck';
import { animate, wake } from './ticker';
import { fitCanvas, h, rgba } from './dom';

export interface RingState {
  /** Loop position 0..1, or null when nothing is playing. */
  phase: number | null;
  /** Live level per layer (0..1). */
  levels: number[];
  /** Overall brightness multiplier per layer (transition lanes fade rings in/out). */
  presence?: number[];
}

interface RingGeom {
  id: string;
  rm: number;
  hw: number;
  color: string;
  env: Float32Array;
  amp: number;
  lit: HTMLCanvasElement;
  dim: HTMLCanvasElement;
}

const TAU = Math.PI * 2;
const TOP = -Math.PI / 2;
const TAIL = Math.PI * 0.62;

function offscreen(size: number, dpr: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.round(size * dpr);
  c.height = Math.round(size * dpr);
  const g = c.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return c;
}

const easeOut = (t: number) => 1 - Math.pow(1 - Math.max(0, Math.min(1, t)), 3);

export class Platter {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private tip: HTMLElement;
  private size = 360;
  private dpr = 1;
  private rings: RingGeom[] = [];
  private bg: HTMLCanvasElement | null = null;
  private tmp: HTMLCanvasElement | null = null;
  private key = '';
  private hover: number | 'hub' | null = null;
  private appearAt = 0;
  private sourceR = { rm: 0, hw: 0 };

  constructor(
    private deck: Deck,
    private accent: string,
    private getState: () => RingState,
  ) {
    this.canvas = h('canvas', { class: 'platter-canvas', 'aria-label': `Deck ${deck.id} loop rings` });
    this.tip = h('div', { class: 'ring-tip', role: 'tooltip' });
    this.el = h('div', { class: 'platter' }, this.canvas, this.tip);
    new ResizeObserver(() => {
      this.key = '';
      wake();
    }).observe(this.el);

    this.canvas.addEventListener('pointermove', (e) => this.onMove(e));
    this.canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      this.tip.classList.remove('show');
      wake();
    });
    this.canvas.addEventListener('click', (e) => this.onClick(e));

    for (const ev of ['layers', 'selection', 'mix', 'status', 'grid'] as const)
      deck.on(ev, () => {
        if (ev === 'layers' && deck.hasLayers) this.appearAt = performance.now();
        if (ev !== 'mix' && ev !== 'status') this.key = '';
        wake();
      });
    animate((now) => this.draw(now));
  }

  // --- Geometry -------------------------------------------------------------------

  private get c() {
    return this.size / 2;
  }
  private get R() {
    return this.size / 2 - 34;
  }
  private get hubR() {
    return this.R * 0.25;
  }

  private layout(): void {
    const box = this.el.clientWidth || 360;
    this.size = Math.max(220, Math.min(460, box));
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.canvas.style.width = `${this.size}px`;
    this.canvas.style.height = `${this.size}px`;
    fitCanvas(this.canvas, this.size, this.size);

    const { R, hubR } = this;
    const inner = hubR + 8;
    this.sourceR = { rm: (inner + R) / 2, hw: (R - inner) * 0.3 };
    const layers = this.deck.layers;
    const n = layers.length;
    const gap = n > 6 ? 3 : 5;
    const w = n ? (R - inner - gap * (n - 1)) / n : 0;
    const maxPeak = Math.max(1e-6, ...layers.map((l) => l.peak));

    if (n) {
      this.rings = layers.map((l, i) => {
        const rm = inner + i * (w + gap) + w / 2;
        let ep = 0;
        for (const v of l.envelope) if (v > ep) ep = v;
        const amp = Math.max(0.38, Math.min(1, Math.sqrt(l.peak / maxPeak)));
        return { id: l.id, rm, hw: w / 2, color: l.color, env: l.envelope.map((v) => v / (ep || 1)), amp, lit: null!, dim: null! };
      });
    } else if (this.deck.sourceEnvelope) {
      const env = this.deck.sourceEnvelope.map((v) => v / this.deck.sourcePeak);
      this.rings = [{ id: 'source', ...this.sourceR, color: this.accent, env, amp: 1, lit: null!, dim: null! }];
    } else this.rings = [];

    for (const r of this.rings) {
      r.lit = this.renderRing(r, true);
      r.dim = this.renderRing(r, false);
    }
    this.bg = this.renderBackground();
    this.tmp = offscreen(this.size, this.dpr);
  }

  private ringPath(r: RingGeom): Path2D {
    const { c } = this;
    const p = new Path2D();
    const M = r.env.length;
    const floor = 0.08;
    const at = (k: number) => floor + (1 - floor) * Math.pow(r.env[k % M], 0.75) * r.amp;
    for (let k = 0; k <= M; k++) {
      const a = TOP + (TAU * k) / M;
      const rr = r.rm + r.hw * at(k);
      const x = c + Math.cos(a) * rr;
      const y = c + Math.sin(a) * rr;
      if (k === 0) p.moveTo(x, y);
      else p.lineTo(x, y);
    }
    for (let k = M; k >= 0; k--) {
      const a = TOP + (TAU * k) / M;
      const rr = r.rm - r.hw * at(k);
      p.lineTo(c + Math.cos(a) * rr, c + Math.sin(a) * rr);
    }
    p.closePath();
    return p;
  }

  private renderRing(r: RingGeom, lit: boolean): HTMLCanvasElement {
    const cv = offscreen(this.size, this.dpr);
    const g = cv.getContext('2d')!;
    const path = this.ringPath(r);
    const { c } = this;
    // Track line under the waveform.
    g.beginPath();
    g.arc(c, c, r.rm, 0, TAU);
    g.strokeStyle = rgba(r.color, lit ? 0.5 : 0.22);
    g.lineWidth = 1;
    g.stroke();
    if (lit) {
      g.shadowColor = rgba(r.color, 0.9);
      g.shadowBlur = 14;
      const grad = g.createRadialGradient(c, c, r.rm - r.hw, c, c, r.rm + r.hw);
      grad.addColorStop(0, rgba(r.color, 0.95));
      grad.addColorStop(0.5, '#ffffff');
      grad.addColorStop(0.53, rgba(r.color, 1));
      grad.addColorStop(1, rgba(r.color, 0.9));
      g.fillStyle = grad;
      g.fill(path);
      g.shadowBlur = 0;
    } else {
      g.fillStyle = rgba(r.color, 0.55);
      g.fill(path);
    }
    return cv;
  }

  private loopBars(): number {
    return (this.deck.hasLayers ? this.deck.layerSelection?.bars : this.deck.selection.bars) ?? 4;
  }

  private renderBackground(): HTMLCanvasElement {
    const cv = offscreen(this.size, this.dpr);
    const g = cv.getContext('2d')!;
    const { c, R, hubR } = this;
    // Platter disc.
    const disc = g.createRadialGradient(c, c, hubR, c, c, R + 14);
    disc.addColorStop(0, '#11141c');
    disc.addColorStop(1, '#090b10');
    g.beginPath();
    g.arc(c, c, R + 12, 0, TAU);
    g.fillStyle = disc;
    g.fill();
    // Fine grooves.
    g.strokeStyle = 'rgba(255,255,255,0.025)';
    g.lineWidth = 1;
    for (let r = hubR + 6; r < R + 10; r += 4) {
      g.beginPath();
      g.arc(c, c, r, 0, TAU);
      g.stroke();
    }
    g.beginPath();
    g.arc(c, c, R + 12, 0, TAU);
    g.strokeStyle = 'rgba(255,255,255,0.08)';
    g.stroke();
    // Beat / bar scale around the rim.
    const bars = this.loopBars();
    const beats = bars * 4;
    g.font = '600 9.5px ui-monospace, "SF Mono", Menlo, monospace';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const labelEvery = bars > 8 ? 4 : bars > 4 ? 2 : 1;
    for (let k = 0; k < beats; k++) {
      const a = TOP + (TAU * k) / beats;
      const isBar = k % 4 === 0;
      const r0 = R + 14;
      const r1 = R + (isBar ? 22 : 18);
      g.beginPath();
      g.moveTo(c + Math.cos(a) * r0, c + Math.sin(a) * r0);
      g.lineTo(c + Math.cos(a) * r1, c + Math.sin(a) * r1);
      g.strokeStyle = isBar ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.16)';
      g.lineWidth = isBar ? 1.5 : 1;
      g.stroke();
      const bar = k / 4;
      if (isBar && bar % labelEvery === 0) {
        g.fillStyle = bar === 0 ? this.accent : 'rgba(255,255,255,0.4)';
        g.fillText(String(bar + 1), c + Math.cos(a) * (R + 29), c + Math.sin(a) * (R + 29) + 0.5);
      }
    }
    return cv;
  }

  // --- Interaction ------------------------------------------------------------------

  private hit(e: PointerEvent | MouseEvent): number | 'hub' | null {
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left - this.c;
    const y = e.clientY - rect.top - this.c;
    const d = Math.hypot(x, y);
    if (d <= this.hubR) return 'hub';
    if (!this.deck.hasLayers) return d <= this.R + 6 && this.rings.length ? 0 : null;
    let best: number | null = null;
    let bestD = Infinity;
    this.rings.forEach((r, i) => {
      const dd = Math.abs(d - r.rm);
      if (dd <= r.hw + 3 && dd < bestD) {
        bestD = dd;
        best = i;
      }
    });
    return best;
  }

  private onMove(e: PointerEvent): void {
    const hv = this.hit(e);
    if (hv !== this.hover) {
      this.hover = hv;
      wake();
    }
    this.canvas.style.cursor = hv === null ? 'default' : 'pointer';
    const layer = typeof hv === 'number' ? this.deck.layers[hv] : null;
    if (layer) {
      const pct = Math.round(layer.share * 100);
      this.tip.innerHTML = '';
      this.tip.append(
        h('span', { class: 'tip-dot', style: { background: layer.color } }),
        h('b', null, layer.name),
        h('span', { class: 'tip-meta' }, `${pct}%${layer.key ? ` · ${layer.key.camelot}` : ''}`),
        h('span', { class: 'tip-hint' }, 'click solo · ⌥ mute'),
      );
      const rect = this.canvas.getBoundingClientRect();
      this.tip.style.left = `${e.clientX - rect.left}px`;
      this.tip.style.top = `${e.clientY - rect.top - 14}px`;
      this.tip.classList.add('show');
    } else this.tip.classList.remove('show');
  }

  private onClick(e: MouseEvent): void {
    const hv = this.hit(e);
    if (hv === 'hub' || (hv !== null && !this.deck.hasLayers)) {
      if (this.deck.status === 'ready') this.deck.player.toggle();
      return;
    }
    if (typeof hv !== 'number') return;
    const layer = this.deck.layers[hv];
    if (!layer) return;
    if (e.altKey) this.deck.toggleMute(layer.id);
    else this.deck.toggleSolo(layer.id, !(e.shiftKey || e.metaKey));
    if (!this.deck.player.playing && !e.altKey) void this.deck.player.play();
  }

  // --- Frame ------------------------------------------------------------------------

  private visibility(i: number): number {
    const layers = this.deck.layers;
    if (!layers.length) return 1;
    const anySolo = layers.some((l) => l.solo);
    const l = layers[i];
    if (!l) return 1;
    if (anySolo) return l.solo ? 1 : 0.16;
    return l.muted ? 0.1 : 1;
  }

  private draw(now: number): boolean {
    const deck = this.deck;
    const key = `${deck.layers.map((l) => l.id + l.color).join(',')}|${deck.sourceEnvelope?.length ?? 0}:${deck.selection.start}:${deck.selection.bars}:${this.el.clientWidth}`;
    if (key !== this.key) {
      this.key = key;
      this.layout();
    }
    const g = this.canvas.getContext('2d')!;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const { size, c, R, hubR } = this;
    g.clearRect(0, 0, size, size);

    const busy = deck.status === 'loading' || deck.status === 'analyzing';
    const separating = deck.status === 'separating';
    if (deck.status === 'empty' || busy) {
      this.drawEmpty(g, now, busy);
      return busy;
    }

    if (this.bg) g.drawImage(this.bg, 0, 0, size, size);
    const st = this.getState();
    const playing = st.phase !== null;
    const appear = deck.hasLayers ? (now - this.appearAt) / 900 : 1;
    const animating = appear < 1.4;

    // Dim layer.
    this.rings.forEach((r, i) => {
      const t = deck.hasLayers ? easeOut((now - this.appearAt - i * 70) / 750) : 1;
      if (t <= 0) return;
      const presence = st.presence?.[i] ?? 1;
      g.save();
      this.morph(g, r, t);
      g.globalAlpha = t * this.visibility(i) * (0.45 + 0.25 * presence);
      g.drawImage(r.dim, 0, 0, size, size);
      g.restore();
    });

    if (playing && this.tmp) {
      const theta = TOP + TAU * st.phase!;
      const tg = this.tmp.getContext('2d')!;
      tg.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      tg.globalCompositeOperation = 'source-over';
      tg.clearRect(0, 0, size, size);
      this.rings.forEach((r, i) => {
        const t = deck.hasLayers ? easeOut((now - this.appearAt - i * 70) / 750) : 1;
        const lv = st.levels[i] ?? 0;
        const presence = st.presence?.[i] ?? 1;
        tg.save();
        this.morph(tg, r, t);
        tg.globalAlpha = t * this.visibility(i) * presence * (0.5 + 0.5 * Math.min(1, lv * 1.4));
        tg.drawImage(r.lit, 0, 0, size, size);
        tg.restore();
      });
      // Comet-tail mask trailing the sweep arm.
      const grad = tg.createConicGradient(theta - TAIL, c, c);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(TAIL / TAU - 0.002, 'rgba(0,0,0,1)');
      grad.addColorStop(TAIL / TAU, 'rgba(0,0,0,0)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      tg.globalCompositeOperation = 'destination-in';
      tg.fillStyle = grad;
      tg.fillRect(0, 0, size, size);
      tg.globalCompositeOperation = 'source-over';
      g.save();
      g.globalCompositeOperation = 'lighter';
      g.drawImage(this.tmp, 0, 0, size, size);
      g.restore();

      // Whole-ring breathing with live level.
      this.rings.forEach((r, i) => {
        const lv = st.levels[i] ?? 0;
        const a = this.visibility(i) * (st.presence?.[i] ?? 1) * lv * 0.32;
        if (a < 0.01) return;
        g.save();
        g.globalAlpha = a;
        g.globalCompositeOperation = 'lighter';
        g.drawImage(r.lit, 0, 0, size, size);
        g.restore();
      });

      // Sweep arm.
      const x0 = c + Math.cos(theta) * (hubR + 2);
      const y0 = c + Math.sin(theta) * (hubR + 2);
      const x1 = c + Math.cos(theta) * (R + 12);
      const y1 = c + Math.sin(theta) * (R + 12);
      g.save();
      g.shadowColor = 'rgba(255,255,255,0.8)';
      g.shadowBlur = 8;
      g.strokeStyle = 'rgba(255,255,255,0.92)';
      g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
      g.restore();
      this.rings.forEach((r, i) => {
        const a = this.visibility(i) * (st.presence?.[i] ?? 1);
        if (a < 0.2) return;
        const k = Math.floor(st.phase! * r.env.length) % r.env.length;
        const rr = r.rm + r.hw * (0.08 + 0.92 * Math.pow(r.env[k], 0.75) * r.amp);
        g.beginPath();
        g.arc(c + Math.cos(theta) * rr, c + Math.sin(theta) * rr, 2.2, 0, TAU);
        g.fillStyle = '#fff';
        g.globalAlpha = a;
        g.fill();
        g.globalAlpha = 1;
      });
    }

    // Hover highlight.
    if (typeof this.hover === 'number' && this.rings[this.hover] && deck.hasLayers) {
      const r = this.rings[this.hover];
      g.strokeStyle = 'rgba(255,255,255,0.55)';
      g.lineWidth = 1;
      g.setLineDash([2, 4]);
      for (const rr of [r.rm - r.hw - 2, r.rm + r.hw + 2]) {
        g.beginPath();
        g.arc(c, c, rr, 0, TAU);
        g.stroke();
      }
      g.setLineDash([]);
    }

    if (separating) this.drawSeparating(g, now);
    this.drawHub(g, playing);
    const levelsActive = playing || st.levels.some((v) => v > 0.01);
    return playing || animating || separating || levelsActive;
  }

  /** Grow a layer ring out of the single source ring when layers first appear. */
  private morph(g: CanvasRenderingContext2D, r: RingGeom, t: number): void {
    if (!this.deck.hasLayers || t >= 1) return;
    const s = (this.sourceR.rm + (r.rm - this.sourceR.rm) * t) / r.rm;
    const { c } = this;
    g.translate(c, c);
    g.scale(s, s);
    g.translate(-c, -c);
  }

  private drawHub(g: CanvasRenderingContext2D, playing: boolean): void {
    const { c, hubR } = this;
    const deck = this.deck;
    const grad = g.createRadialGradient(c, c - hubR * 0.4, 2, c, c, hubR);
    grad.addColorStop(0, '#1b1f2a');
    grad.addColorStop(1, '#0c0e14');
    g.beginPath();
    g.arc(c, c, hubR, 0, TAU);
    g.fillStyle = grad;
    g.fill();
    g.strokeStyle = this.hover === 'hub' ? rgba(this.accent, 0.9) : 'rgba(255,255,255,0.1)';
    g.lineWidth = 1.2;
    g.stroke();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    if (this.hover === 'hub' && deck.status === 'ready') {
      g.fillStyle = '#fff';
      const s = hubR * 0.32;
      if (playing) {
        g.fillRect(c - s * 0.75, c - s, s * 0.5, s * 2);
        g.fillRect(c + s * 0.25, c - s, s * 0.5, s * 2);
      } else {
        g.beginPath();
        g.moveTo(c - s * 0.6, c - s);
        g.lineTo(c + s, c);
        g.lineTo(c - s * 0.6, c + s);
        g.closePath();
        g.fill();
      }
      return;
    }
    g.fillStyle = this.accent;
    g.font = `700 ${Math.round(hubR * 0.62)}px ui-sans-serif, system-ui, -apple-system, sans-serif`;
    g.fillText(deck.id, c, c - hubR * 0.18);
    g.fillStyle = 'rgba(255,255,255,0.55)';
    g.font = `600 ${Math.max(9, Math.round(hubR * 0.2))}px ui-monospace, "SF Mono", Menlo, monospace`;
    const sub = deck.grid ? `${trimBpm(deck.bpm)} · ${deck.key?.camelot ?? '—'}` : '';
    g.fillText(sub, c, c + hubR * 0.42);
  }

  private drawSeparating(g: CanvasRenderingContext2D, now: number): void {
    const { c, hubR, R } = this;
    const f = this.deck.progress.fraction;
    // Progress arc hugging the hub.
    g.beginPath();
    g.arc(c, c, hubR + 4, TOP, TOP + TAU * f);
    g.strokeStyle = this.accent;
    g.lineWidth = 2.5;
    g.lineCap = 'round';
    g.stroke();
    g.lineCap = 'butt';
    // A scanning beam across the source ring — the "surgery".
    const a = TOP + ((now / 900) % 1) * TAU;
    const grad = g.createConicGradient(a - 0.9, c, c);
    grad.addColorStop(0, 'rgba(255,255,255,0)');
    grad.addColorStop(0.142, rgba(this.accent, 0.35));
    grad.addColorStop(0.144, 'rgba(255,255,255,0)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.beginPath();
    g.arc(c, c, R + 10, 0, TAU);
    g.arc(c, c, hubR + 8, 0, TAU, true);
    g.fillStyle = grad;
    g.fill();
  }

  private drawEmpty(g: CanvasRenderingContext2D, now: number, busy: boolean): void {
    if (!this.bg) this.layout();
    const { c, R, hubR } = this;
    const spin = busy ? now / 1400 : 0;
    for (let i = 0; i < 5; i++) {
      const r = hubR + 10 + ((R - hubR - 10) * i) / 4;
      g.beginPath();
      g.setLineDash([2, 6 + i]);
      g.lineDashOffset = -spin * (20 + i * 9) * (i % 2 ? 1 : -1);
      g.arc(c, c, r, 0, TAU);
      g.strokeStyle = busy ? rgba(this.accent, 0.2 + 0.08 * i) : 'rgba(255,255,255,0.09)';
      g.lineWidth = 1.2;
      g.stroke();
    }
    g.setLineDash([]);
    if (busy) {
      const f = this.deck.progress.fraction;
      g.beginPath();
      g.arc(c, c, hubR, TOP, TOP + TAU * Math.max(0.02, f));
      g.strokeStyle = this.accent;
      g.lineWidth = 2.5;
      g.stroke();
    }
  }
}

export function trimBpm(bpm: number): string {
  return Number.isInteger(bpm) ? String(bpm) : bpm.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}
