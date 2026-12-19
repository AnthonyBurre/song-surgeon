// Harmony & analogues: a Camelot wheel showing both keys (and where key
// matching moves B), plus the analogue pairs between the two decks' layers.

import type { Session } from '../app/session';
import type { Deck, Layer } from '../app/deck';
import { h, rgba } from './dom';
import { camelotNumber, compatible, tonicAt, shiftKey, NOTE_NAMES, type KeyInfo } from '../dsp/key';
import { trimBpm } from './platter';

const NS = 'http://www.w3.org/2000/svg';

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

function arcPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const p = (r: number, a: number) => `${cx + r * Math.cos(a)} ${cy + r * Math.sin(a)}`;
  return `M ${p(r1, a0)} A ${r1} ${r1} 0 0 1 ${p(r1, a1)} L ${p(r0, a1)} A ${r0} ${r0} 0 0 0 ${p(r0, a0)} Z`;
}

function short(k: KeyInfo | { tonic: number; mode: 'major' | 'minor' }): string {
  return `${NOTE_NAMES[k.tonic]}${k.mode === 'minor' ? 'm' : ''}`;
}

export function camelotWheel(aKey: KeyInfo | null, bKey: KeyInfo | null, bShifted: KeyInfo | null, colors: { a: string; b: string }): SVGSVGElement {
  const S = 220;
  const c = S / 2;
  const svg = el('svg', { viewBox: `0 0 ${S} ${S}`, class: 'camelot', role: 'img', 'aria-label': 'Camelot wheel' });
  const rings = { B: [74, 104], A: [44, 72] } as const;
  for (const mode of ['major', 'minor'] as const) {
    const [r0, r1] = mode === 'major' ? rings.B : rings.A;
    for (let n = 1; n <= 12; n++) {
      const mid = -Math.PI / 2 + (n * Math.PI * 2) / 12;
      const a0 = mid - Math.PI / 12 + 0.012;
      const a1 = mid + Math.PI / 12 - 0.012;
      const tonic = tonicAt(n, mode);
      const k = { tonic, mode };
      const isA = aKey && camelotNumber(aKey.tonic, aKey.mode) === n && aKey.mode === mode;
      const isB = bShifted && camelotNumber(bShifted.tonic, bShifted.mode) === n && bShifted.mode === mode;
      const isBOrig = bKey && camelotNumber(bKey.tonic, bKey.mode) === n && bKey.mode === mode;
      const near = aKey && compatible(aKey, k);
      let fill = near ? 'rgba(255,255,255,0.09)' : 'rgba(255,255,255,0.035)';
      if (isA && isB) fill = `url(#ab-split)`;
      else if (isA) fill = rgba(colors.a, 0.85);
      else if (isB) fill = rgba(colors.b, 0.85);
      const seg = el('path', { d: arcPath(c, c, r0, r1, a0, a1), fill, stroke: isBOrig && !isB ? colors.b : 'none', 'stroke-width': 1.5, 'stroke-dasharray': '3 2' });
      const title = el('title', {});
      title.textContent = `${n}${mode === 'minor' ? 'A' : 'B'} · ${NOTE_NAMES[tonic]} ${mode}`;
      seg.append(title);
      svg.append(seg);
      const tr = (r0 + r1) / 2;
      const txt = el('text', {
        x: c + tr * Math.cos(mid),
        y: c + tr * Math.sin(mid),
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        class: isA || isB ? 'cw-lbl on' : 'cw-lbl',
      });
      txt.textContent = `${n}${mode === 'minor' ? 'A' : 'B'}`;
      svg.append(txt);
    }
  }
  const defs = el('defs', {});
  const grad = el('linearGradient', { id: 'ab-split', x1: 0, y1: 0, x2: 1, y2: 0 });
  grad.append(el('stop', { offset: '0.5', 'stop-color': colors.a }), el('stop', { offset: '0.5', 'stop-color': colors.b }));
  defs.append(grad);
  svg.prepend(defs);
  // Arrow from B's own key to where it's shifted.
  if (bKey && bShifted && (bKey.tonic !== bShifted.tonic || bKey.mode !== bShifted.mode)) {
    const pos = (k: KeyInfo) => {
      const n = camelotNumber(k.tonic, k.mode);
      const [r0, r1] = k.mode === 'major' ? rings.B : rings.A;
      const a = -Math.PI / 2 + (n * Math.PI * 2) / 12;
      const r = r1 + 9;
      return [c + r * Math.cos(a), c + r * Math.sin(a), a, r0] as const;
    };
    const [x0, y0] = pos(bKey);
    const [x1, y1] = pos(bShifted);
    svg.append(el('path', { d: `M ${x0} ${y0} Q ${c + (x0 + x1 - 2 * c) * 0.9} ${c + (y0 + y1 - 2 * c) * 0.9} ${x1} ${y1}`, class: 'cw-arrow', stroke: colors.b }));
  }
  const center = el('text', { x: c, y: c - 6, 'text-anchor': 'middle', class: 'cw-center' });
  center.textContent = aKey ? short(aKey) : '—';
  const center2 = el('text', { x: c, y: c + 10, 'text-anchor': 'middle', class: 'cw-center2' });
  center2.textContent = bShifted ? `→ ${short(bShifted)}` : '';
  svg.append(center, center2);
  return svg;
}

/** A tiny static ring glyph of a layer, for lists. */
function miniRing(layer: Layer, size = 34): HTMLCanvasElement {
  const cv = h('canvas', { class: 'mini-ring', width: size * 2, height: size * 2, style: `width:${size}px;height:${size}px` });
  const g = cv.getContext('2d')!;
  g.scale(2, 2);
  const c = size / 2;
  const rm = size * 0.33;
  const hw = size * 0.14;
  const env = layer.envelope;
  let ep = 0;
  for (const v of env) ep = Math.max(ep, v);
  g.beginPath();
  const M = 256;
  const at = (k: number) => 0.15 + 0.85 * Math.pow(env[Math.floor((k / M) * env.length) % env.length] / (ep || 1), 0.75);
  for (let k = 0; k <= M; k++) {
    const a = -Math.PI / 2 + (k / M) * Math.PI * 2;
    const r = rm + hw * at(k);
    if (k === 0) g.moveTo(c + Math.cos(a) * r, c + Math.sin(a) * r);
    else g.lineTo(c + Math.cos(a) * r, c + Math.sin(a) * r);
  }
  for (let k = M; k >= 0; k--) {
    const a = -Math.PI / 2 + (k / M) * Math.PI * 2;
    const r = rm - hw * at(k);
    g.lineTo(c + Math.cos(a) * r, c + Math.sin(a) * r);
  }
  g.closePath();
  g.fillStyle = layer.color;
  g.shadowColor = layer.color;
  g.shadowBlur = 6;
  g.fill();
  return cv;
}

export class MatchView {
  readonly el: HTMLElement;
  private wheel: HTMLElement;
  private facts: HTMLElement;
  private pairs: HTMLElement;

  constructor(
    private session: Session,
    private colors: { a: string; b: string },
  ) {
    this.wheel = h('div', { class: 'wheel-wrap' });
    this.facts = h('div', { class: 'match-facts' });
    this.pairs = h('div', { class: 'pairs' });
    this.el = h(
      'section',
      { class: 'panel match' },
      h('div', { class: 'section-head' }, h('span', { class: 'step' }, '03'), h('h2', null, 'Line them up'), h('p', null, 'Tempo, key and the layers that mirror each other across the two songs.')),
      h('div', { class: 'match-grid' }, h('div', { class: 'harmony' }, this.wheel, this.facts), this.pairs),
    );
    const sync = () => this.sync();
    for (const d of [session.a, session.b]) for (const ev of ['grid', 'layers', 'track'] as const) d.on(ev, sync);
    session.on('change', sync);
    session.on('lanes', sync);
    this.sync();
  }

  private sync(): void {
    const s = this.session;
    const { a, b } = s;
    this.el.classList.toggle('inactive', !(a.grid && b.grid));
    this.wheel.innerHTML = '';
    this.wheel.append(camelotWheel(a.key, b.key, s.bKeyShifted, this.colors));

    this.facts.innerHTML = '';
    const fact = (deck: Deck, color: string) =>
      h(
        'div',
        { class: 'fact' },
        h('span', { class: 'fact-badge', style: `color:${color}` }, deck.id),
        h('span', { class: 'fact-main' }, deck.grid ? `${trimBpm(deck.loopBpm)} BPM` : '—'),
        h('span', { class: 'fact-sub' }, deck.key ? `${deck.key.camelot} · ${deck.key.name}` : ''),
      );
    this.facts.append(fact(a, this.colors.a), fact(b, this.colors.b));
    if (a.key && b.key) {
      const sh = s.suggestedShift;
      const already = sh === 0 && compatible(a.key, b.key);
      const toggle = h('input', { type: 'checkbox', checked: s.keyMatch, onchange: () => s.set('keyMatch', toggle.checked) });
      this.facts.append(
        h(
          'div',
          { class: `verdict ${s.keysCompatible ? 'good' : 'bad'}` },
          already
            ? h('span', null, 'Keys are already harmonically compatible.')
            : h(
                'label',
                { class: 'switch' },
                toggle,
                h('span', { class: 'switch-ui' }),
                h('span', null, `Shift B ${sh > 0 ? '+' : ''}${sh} semitone${Math.abs(sh) === 1 ? '' : 's'} → ${shiftKey(b.key, sh).camelot} (${shiftKey(b.key, sh).name})`),
              ),
          !already ? h('span', { class: 'verdict-note' }, s.keysCompatible ? 'Harmonically compatible on the Camelot wheel.' : 'Keys clash — expect dissonance where tonal layers overlap.') : null,
        ),
      );
    }

    this.pairs.innerHTML = '';
    if (!s.ready) {
      this.pairs.append(h('div', { class: 'pairs-empty' }, 'Split both loops to see which layers mirror each other.'));
      return;
    }
    this.pairs.append(h('div', { class: 'pairs-title' }, 'Analogues'));
    const usedA = new Set(s.pairs.map((p) => p.a));
    const usedB = new Set(s.pairs.map((p) => p.b));
    const side = (deck: Deck, layer: Layer, align: 'l' | 'r') =>
      h(
        'button',
        { class: `pair-side ${align}`, type: 'button', title: `Solo ${layer.name} on deck ${deck.id}`, onclick: () => deck.audition(layer.id) },
        miniRing(layer),
        h('span', { class: 'pair-name' }, layer.name),
      );
    for (const p of [...s.pairs].sort((x, y) => a.layers[x.a].centroid - a.layers[y.a].centroid)) {
      const la = a.layers[p.a];
      const lb = b.layers[p.b];
      this.pairs.append(
        h(
          'div',
          { class: 'pair' },
          side(a, la, 'l'),
          h(
            'div',
            { class: 'pair-link', title: `${Math.round(p.score * 100)}% alike — by ${p.basis}` },
            h('span', { class: 'pair-line', style: `background:linear-gradient(90deg, ${la.color}, ${lb.color})` }),
            h('span', { class: 'pair-score' }, `${Math.round(p.score * 100)}%`),
          ),
          side(b, lb, 'r'),
        ),
      );
    }
    const lonely = [...a.layers.filter((_, i) => !usedA.has(i)).map((l) => [a, l] as const), ...b.layers.filter((_, i) => !usedB.has(i)).map((l) => [b, l] as const)];
    if (lonely.length)
      this.pairs.append(
        h('div', { class: 'pairs-title' }, 'No counterpart'),
        h('div', { class: 'lonely' }, ...lonely.map(([d, l]) => h('span', { class: 'lonely-chip' }, h('i', { style: `color:${d.id === 'A' ? this.colors.a : this.colors.b}` }, d.id), side(d, l, 'l')))),
      );
  }
}
