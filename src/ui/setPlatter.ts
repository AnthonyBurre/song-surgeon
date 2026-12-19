// The set display: every loop that's playing, as a ring on one platter.
//
// Rings nest by register (kick and bass at the core, hats and full loops at the
// rim) and slide into place as loops come and go. Each ring has its own comet,
// so a 1-bar hat loop laps a 4-bar chord loop four times. Morphs show as one
// ring dimming while its partner brightens. The rim counts the 4-bar phrase;
// the hub is the transport (bar · beat, click to play or stop).

import type { LiveSet, Clip } from '../app/liveSet';
import type { Role } from '../dsp/separate';
import { animate, wake } from './ticker';
import { fitCanvas, h, rgba } from './dom';
import { comet, headPoint, ringPath, shapeOf, TAU, TOP } from './ring';
import { trimBpm } from './platter';

const RANK: Record<Role, number> = { kick: 0, bass: 1, snare: 2, perc: 3, chords: 4, texture: 5, lead: 6, hats: 7, mix: 8 };

interface Ring {
  clip: Clip;
  rm: number;
  hw: number;
  alpha: number;
  shape: Float32Array;
  shapeOf: Float32Array;
  path: Path2D | null;
  pathRm: number;
  pathHw: number;
}

export class SetPlatter {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private size = 360;
  private rings = new Map<string, Ring>();
  private bg: HTMLCanvasElement | null = null;
  private bgSize = 0;
  private hover: string | 'hub' | null = null;

  constructor(private set: LiveSet) {
    this.canvas = h('canvas', { class: 'set-canvas', 'aria-label': 'The set: every playing loop as a ring' });
    this.el = h('div', { class: 'set-platter' }, this.canvas);
    new ResizeObserver(() => wake()).observe(this.el);
    this.canvas.addEventListener('pointermove', (e) => {
      const hv = this.hit(e);
      if (hv !== this.hover) {
        this.hover = hv;
        this.canvas.style.cursor = hv ? 'pointer' : 'default';
        this.canvas.title = hv === 'hub' ? (set.running ? 'Stop the set' : 'Play') : hv ? `${set.clip(hv)?.name ?? ''} — click to stop` : '';
        wake();
      }
    });
    this.canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      wake();
    });
    this.canvas.addEventListener('click', (e) => {
      const hv = this.hit(e);
      if (hv === 'hub') void set.playPause();
      else if (hv) void set.toggle(hv);
    });
    animate((now) => this.draw(now));
  }

  private get c() {
    return this.size / 2;
  }
  private get R() {
    return this.size / 2 - 30;
  }
  private get hubR() {
    return this.R * 0.27;
  }

  private hit(e: MouseEvent): string | 'hub' | null {
    const r = this.canvas.getBoundingClientRect();
    const d = Math.hypot(e.clientX - r.left - this.c, e.clientY - r.top - this.c);
    if (d <= this.hubR) return 'hub';
    let best: string | null = null;
    let bestD = Infinity;
    for (const ring of this.rings.values()) {
      const dd = Math.abs(d - ring.rm);
      if (ring.alpha > 0.3 && dd <= ring.hw + 3 && dd < bestD) {
        bestD = dd;
        best = ring.clip.id;
      }
    }
    return best;
  }

  private active(c: Clip): boolean {
    const s = this.set.state(c);
    return s === 'playing' || s === 'stopping' || s === 'queued' || this.set.presence(c.id) > 0.01;
  }

  /** Target geometry: rings sorted by register, sized to share the platter. */
  private targets(): Map<string, { rm: number; hw: number }> {
    const live = this.set.clips.filter((c) => this.active(c));
    live.sort((a, b) => RANK[a.role] - RANK[b.role] || this.set.clips.indexOf(a) - this.set.clips.indexOf(b));
    const n = live.length;
    const inner = this.hubR + 12;
    const gap = n > 7 ? 3 : 5;
    const w = n ? Math.min(34, (this.R - inner - gap * (n - 1)) / n) : 0;
    const out = new Map<string, { rm: number; hw: number }>();
    live.forEach((c, i) => out.set(c.id, { rm: inner + i * (w + gap) + w / 2, hw: w / 2 }));
    return out;
  }

  private background(): HTMLCanvasElement {
    if (this.bg && this.bgSize === this.size) return this.bg;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const cv = document.createElement('canvas');
    cv.width = cv.height = Math.round(this.size * dpr);
    const g = cv.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const { c, R, hubR } = this;
    const disc = g.createRadialGradient(c, c, hubR, c, c, R + 12);
    disc.addColorStop(0, '#12151e');
    disc.addColorStop(1, '#08090e');
    g.beginPath();
    g.arc(c, c, R + 10, 0, TAU);
    g.fillStyle = disc;
    g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.022)';
    for (let r = hubR + 6; r < R + 8; r += 4) {
      g.beginPath();
      g.arc(c, c, r, 0, TAU);
      g.stroke();
    }
    g.beginPath();
    g.arc(c, c, R + 10, 0, TAU);
    g.strokeStyle = 'rgba(255,255,255,0.08)';
    g.stroke();
    this.bg = cv;
    this.bgSize = this.size;
    return cv;
  }

  private draw(now: number): boolean {
    const box = this.el.clientWidth;
    if (!box) return false;
    const size = Math.max(200, Math.min(440, box));
    if (size !== this.size) this.size = size;
    this.canvas.style.width = this.canvas.style.height = `${size}px`;
    const g = fitCanvas(this.canvas, size, size);
    const { c, R, hubR } = this;
    g.clearRect(0, 0, size, size);
    g.drawImage(this.background(), 0, 0, size, size);

    // Ease rings toward their slots; fade out the ones that left.
    const targets = this.targets();
    let moving = false;
    for (const clip of this.set.clips) {
      const t = targets.get(clip.id);
      let r = this.rings.get(clip.id);
      if (!t && !r) continue;
      if (!r) {
        r = { clip, rm: t!.rm, hw: 0, alpha: 0, shape: shapeOf(clip.envelope, 512), shapeOf: clip.envelope, path: null, pathRm: 0, pathHw: 0 };
        this.rings.set(clip.id, r);
      }
      if (r.shapeOf !== clip.envelope) {
        r.shape = shapeOf(clip.envelope, 512);
        r.shapeOf = clip.envelope;
        r.path = null;
      }
      const tr = t ?? { rm: r.rm, hw: 0 };
      const ta = t ? 1 : 0;
      r.rm += (tr.rm - r.rm) * 0.18;
      r.hw += (tr.hw - r.hw) * 0.18;
      r.alpha += (ta - r.alpha) * 0.15;
      if (Math.abs(tr.rm - r.rm) > 0.2 || Math.abs(tr.hw - r.hw) > 0.2 || Math.abs(ta - r.alpha) > 0.01) moving = true;
    }
    for (const [id, r] of this.rings) if (!this.set.clip(id) || (r.alpha < 0.01 && !targets.has(id))) this.rings.delete(id);

    const bar = this.set.barPos();
    this.drawRim(g, bar);

    if (!this.rings.size) {
      g.textAlign = 'center';
      g.fillStyle = 'rgba(255,255,255,0.35)';
      g.font = '600 12px ui-sans-serif, system-ui, sans-serif';
      const msg = this.set.clips.length ? 'Launch loops from the crate' : 'Collect loops to build a set';
      g.fillText(msg, c, c + hubR + (R - hubR) / 2);
      for (let i = 1; i <= 3; i++) {
        g.beginPath();
        g.setLineDash([2, 6]);
        g.arc(c, c, hubR + ((R - hubR) * i) / 4, 0, TAU);
        g.strokeStyle = 'rgba(255,255,255,0.08)';
        g.stroke();
      }
      g.setLineDash([]);
    }

    const blink = bar !== null ? 0.35 + 0.35 * Math.cos(TAU * bar * 4) : 0.5;
    for (const id of [...this.rings.keys()]) {
      const r = this.rings.get(id)!;
      if (r.hw < 0.5) continue;
      if (!r.path || Math.abs(r.pathRm - r.rm) > 0.25 || Math.abs(r.pathHw - r.hw) > 0.25) {
        r.path = ringPath(r.shape, c, c, r.rm, r.hw);
        r.pathRm = r.rm;
        r.pathHw = r.hw;
      }
      const clip = r.clip;
      const state = this.set.state(clip);
      const phase = this.set.phase(id);
      const presence = this.set.presence(id);
      const level = this.set.level(id);
      const hovered = this.hover === id;
      if (state === 'queued') {
        g.save();
        g.globalAlpha = r.alpha;
        g.setLineDash([3, 5]);
        g.lineDashOffset = -now / 40;
        g.beginPath();
        g.arc(c, c, r.rm, 0, TAU);
        g.strokeStyle = rgba(clip.color, blink);
        g.lineWidth = Math.max(1.5, r.hw * 0.5);
        g.stroke();
        g.restore();
        continue;
      }
      g.save();
      g.globalAlpha = r.alpha;
      g.fillStyle = rgba(clip.color, 0.16 + 0.3 * presence);
      g.fill(r.path);
      if (phase !== null && presence > 0.005) {
        g.globalCompositeOperation = 'lighter';
        g.shadowColor = rgba(clip.color, 0.9);
        g.shadowBlur = 12;
        g.globalAlpha = r.alpha * presence * (0.55 + 0.45 * Math.min(1, level * 1.4));
        g.fillStyle = comet(g, c, c, phase, clip.color);
        g.fill(r.path);
        g.shadowBlur = 0;
        g.globalAlpha = r.alpha * presence * level * 0.3;
        g.fillStyle = clip.color;
        g.fill(r.path);
        g.globalAlpha = r.alpha * presence;
        const [x, y] = headPoint(r.shape, c, c, r.rm, r.hw, phase);
        g.beginPath();
        g.arc(x, y, 2.2, 0, TAU);
        g.fillStyle = '#fff';
        g.fill();
      }
      if (state === 'stopping') {
        g.globalCompositeOperation = 'source-over';
        g.globalAlpha = r.alpha * blink;
        g.setLineDash([2, 4]);
        g.beginPath();
        g.arc(c, c, r.rm + r.hw + 2, 0, TAU);
        g.strokeStyle = rgba(clip.color, 0.8);
        g.lineWidth = 1;
        g.stroke();
        g.setLineDash([]);
      }
      if (hovered) {
        g.globalCompositeOperation = 'source-over';
        g.globalAlpha = 1;
        g.setLineDash([2, 4]);
        g.strokeStyle = 'rgba(255,255,255,0.6)';
        for (const rr of [r.rm - r.hw - 2, r.rm + r.hw + 2]) {
          g.beginPath();
          g.arc(c, c, rr, 0, TAU);
          g.stroke();
        }
        g.setLineDash([]);
      }
      g.restore();
    }

    this.drawHub(g, bar);
    return this.set.running || moving;
  }

  /** Rim: the 4-bar phrase as 16 beat ticks, filled up to the current beat. */
  private drawRim(g: CanvasRenderingContext2D, bar: number | null): void {
    const { c, R } = this;
    const beats = 16;
    const beatInPhrase = bar !== null ? Math.floor(((bar % 4) + 4) % 4 * 4) : -1;
    for (let k = 0; k < beats; k++) {
      const a0 = TOP + (TAU * k) / beats + 0.025;
      const a1 = TOP + (TAU * (k + 1)) / beats - 0.025;
      const isBar = k % 4 === 0;
      g.beginPath();
      g.arc(c, c, R + 17, a0, a1);
      const lit = k <= beatInPhrase;
      g.strokeStyle = lit ? (k === beatInPhrase ? '#ffffff' : isBar ? 'rgba(255,255,255,0.6)' : 'rgba(255,255,255,0.35)') : isBar ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.07)';
      g.lineWidth = isBar ? 4 : 3;
      g.stroke();
    }
  }

  private drawHub(g: CanvasRenderingContext2D, bar: number | null): void {
    const { c, hubR } = this;
    const grad = g.createRadialGradient(c, c - hubR * 0.4, 2, c, c, hubR);
    grad.addColorStop(0, '#1d2130');
    grad.addColorStop(1, '#0b0d13');
    g.beginPath();
    g.arc(c, c, hubR, 0, TAU);
    g.fillStyle = grad;
    g.fill();
    g.lineWidth = 1.2;
    g.strokeStyle = this.hover === 'hub' ? 'rgba(255,255,255,0.7)' : bar !== null ? 'rgba(255,95,162,0.55)' : 'rgba(255,255,255,0.1)';
    g.stroke();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const showIcon = this.hover === 'hub' || bar === null;
    if (showIcon) {
      const s = hubR * 0.28;
      g.fillStyle = this.set.running || this.set.canResume ? '#fff' : 'rgba(255,255,255,0.3)';
      if (this.set.running) g.fillRect(c - s * 0.8, c - s * 0.8 - hubR * 0.12, s * 1.6, s * 1.6);
      else {
        const y = c - hubR * 0.12;
        g.beginPath();
        g.moveTo(c - s * 0.6, y - s);
        g.lineTo(c + s, y);
        g.lineTo(c - s * 0.6, y + s);
        g.closePath();
        g.fill();
      }
    } else if (bar !== null) {
      const b = Math.floor(bar);
      const beat = Math.floor((bar - b) * 4) + 1;
      g.fillStyle = '#fff';
      g.font = `700 ${Math.round(hubR * 0.46)}px ui-monospace, "SF Mono", Menlo, monospace`;
      g.fillText(`${b + 1}.${beat}`, c, c - hubR * 0.12);
    }
    g.fillStyle = 'rgba(255,255,255,0.5)';
    g.font = `600 ${Math.max(9, Math.round(hubR * 0.2))}px ui-monospace, "SF Mono", Menlo, monospace`;
    g.fillText(this.set.bpm ? `${trimBpm(this.set.bpm)} BPM` : '— BPM', c, c + hubR * 0.45);
  }
}
