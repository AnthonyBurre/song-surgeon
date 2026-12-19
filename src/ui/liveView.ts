// The live page. Left: songs you pull loops from (each a full deck: beat
// grid, loop picker, rings, layers). Right: the set: a transport, the set
// platter, morph pairs, the crate of loops as pads, the selected loop's
// inspector, and the takes every performance leaves behind.

import type { Deck } from '../app/deck';
import { ROLE_NAMES } from '../app/deck';
import type { LiveSet, Clip, Link, Quantize, MorphStyle } from '../app/liveSet';
import { DeckView, LAYER_DRAG } from './deckView';
import { SetPlatter } from './setPlatter';
import { h, icons, segmented, fitCanvas, rgba } from './dom';
import { animate, wake } from './ticker';
import { comet, headPoint, ringPath, shapeOf, TAU } from './ring';
import { trimBpm } from './platter';
import { channelsOf, resume } from '../app/audio';
import { encodeWav, download, slug } from '../app/export';
import { formatTime } from '../app/mixutil';
import { camelotNumber, makeKey, NOTE_NAMES } from '../dsp/key';

const STYLE_LABEL: Record<MorphStyle, string> = { fade: 'Fade', filter: 'Filter', swap: 'Swap' };
const STYLE_TITLE: Record<MorphStyle, string> = {
  fade: 'Equal-power crossfade',
  filter: 'The old loop thins out through a rising high-pass while the new one opens up',
  swap: 'A clean cut on the next bar',
};
/** "Demo B · Undertow" → "Undertow". */
const songShort = (s: string) => s.split(' · ').pop() ?? s;

const ACCENTS = ['#4db6ff', '#ff5fa2', '#38f0b0', '#ffb84d', '#9d6bff', '#ff7a5c'];

interface Pad {
  clip: Clip;
  el: HTMLElement;
  canvas: HTMLCanvasElement;
  name: HTMLElement;
  src: HTMLElement;
  meta: HTMLElement;
  vol: HTMLInputElement;
  flt: HTMLInputElement;
  state: string;
  shape: Float32Array;
  shapeFor: Float32Array;
  path: Path2D | null;
}

export class LiveView {
  readonly el: HTMLElement;
  private views = new Map<Deck, DeckView>();
  private active: Deck;
  private tabs: HTMLElement;
  private slot: HTMLElement;
  private fileInput: HTMLInputElement;
  private platter: SetPlatter;
  private playBtn: HTMLButtonElement;
  private pos: HTMLElement;
  private bpmInput: HTMLInputElement;
  private keySel: HTMLSelectElement;
  private keyMatch: HTMLInputElement;
  private quant: ReturnType<typeof segmented<Quantize>>;
  private rec: HTMLElement;
  private linksEl: HTMLElement;
  private crate: HTMLElement;
  private crateCount: HTMLElement;
  private inspector: HTMLElement;
  private takesEl: HTMLElement;
  private pads = new Map<string, Pad>();
  private selected: string | null = null;
  private linkEls = new Map<string, { el: HTMLElement; bar: HTMLElement; a: HTMLElement; b: HTMLElement; btn: HTMLButtonElement }>();
  private fadeFrames = 0;

  constructor(private set: LiveSet) {
    // --- Sources ---------------------------------------------------------------------
    this.fileInput = h('input', { type: 'file', accept: 'audio/*', hidden: true, onchange: () => this.pickFile() });
    this.tabs = h('div', { class: 'source-tabs', role: 'tablist' });
    this.slot = h('div', { class: 'source-slot' });
    const sources = h(
      'section',
      { class: 'sources' },
      h('div', { class: 'section-head' }, h('span', { class: 'step' }, '01'), h('h2', null, 'Pull loops out of songs'), h('p', null, 'Load as many songs as you like. Split a loop into rings, then send the layers you love to the crate — the + on a layer, or drag it across.')),
      this.tabs,
      this.slot,
      this.fileInput,
    );
    sources.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    });
    sources.addEventListener('drop', (e) => {
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      e.preventDefault();
      e.stopPropagation();
      this.loadInto(f);
    }, true);

    this.active = set.sources[0] ?? set.addSource();

    // --- Transport -----------------------------------------------------------------------
    this.playBtn = h('button', { class: 'play-btn', type: 'button', title: 'Play / stop the set (space)', onclick: () => void set.playPause() }, icons.play());
    this.pos = h('div', { class: 'set-pos' });
    this.bpmInput = h('input', {
      class: 'bpm-input',
      type: 'number',
      step: '0.01',
      min: '60',
      max: '200',
      onchange: () => set.setBpm(Number(this.bpmInput.value)),
    });
    this.keySel = h('select', { class: 'key-select', title: 'The key tonal loops are matched to', onchange: () => this.onKey() });
    this.keyMatch = h('input', { type: 'checkbox', checked: set.keyMatch, onchange: () => set.setKeyMatch(this.keyMatch.checked) });
    this.quant = segmented<Quantize>(
      [
        { value: 'beat', label: 'Beat', title: 'Launch on the next beat' },
        { value: 'bar', label: 'Bar', title: 'Launch on the next bar' },
        { value: 'phrase', label: 'Phrase', title: 'Launch on the loop’s own phrase (up to 4 bars), so it lines up with the set' },
      ],
      set.quantize,
      (q) => set.setQuantize(q),
      'small',
    );
    this.rec = h('div', { class: 'rec' });
    const transport = h(
      'div',
      { class: 'set-transport' },
      this.playBtn,
      this.pos,
      h('div', { class: 'tool' }, h('span', { class: 'tool-label' }, 'BPM'), this.bpmInput),
      h('div', { class: 'tool' }, h('span', { class: 'tool-label' }, 'Key'), this.keySel, h('label', { class: 'switch', title: 'Pitch tonal loops onto keys that fit the set' }, this.keyMatch, h('span', { class: 'switch-ui' }), 'Match')),
      h('div', { class: 'tool' }, h('span', { class: 'tool-label' }, 'Launch'), this.quant),
      h('span', { class: 'spacer' }),
      this.rec,
    );

    // --- Stage: platter + morph pairs -------------------------------------------------------
    this.platter = new SetPlatter(set);
    this.linksEl = h('div', { class: 'links' });
    const stage = h('div', { class: 'set-stage' }, this.platter.el, h('div', { class: 'links-col' }, h('div', { class: 'col-title' }, icons.swap(), 'Morph pairs'), this.linksEl));

    // --- Crate ---------------------------------------------------------------------------------
    this.crateCount = h('span', { class: 'col-title' });
    this.crate = h('div', { class: 'crate' });
    this.inspector = h('div', { class: 'inspector' });
    this.takesEl = h('div', { class: 'takes' });
    const crateWrap = h(
      'div',
      { class: 'crate-wrap' },
      h('div', { class: 'crate-head' }, this.crateCount, h('span', { class: 'crate-hint' }, 'Click a ring to launch on the next bar · click again to stop · ⋯ to edit')),
      this.crate,
    );
    crateWrap.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes(LAYER_DRAG)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      crateWrap.classList.add('drop-on');
    });
    crateWrap.addEventListener('dragleave', (e) => {
      if (!crateWrap.contains(e.relatedTarget as Node)) crateWrap.classList.remove('drop-on');
    });
    crateWrap.addEventListener('drop', (e) => {
      crateWrap.classList.remove('drop-on');
      const data = e.dataTransfer?.getData(LAYER_DRAG);
      if (!data) return;
      e.preventDefault();
      const [deckId, layerId] = data.split(':');
      const deck = set.sources.find((d) => d.id === deckId);
      const layer = deck?.layers.find((l) => l.id === layerId);
      if (deck && layer) this.flash(set.collectLayer(deck, layer));
    });

    const setPanel = h(
      'section',
      { class: 'set-panel' },
      h('div', { class: 'section-head' }, h('span', { class: 'step' }, '02'), h('h2', null, 'Play them as a set'), h('p', null, 'Every loop is stretched to the set’s tempo and pitched into a compatible key. Launch, layer, filter and morph them — each run of the set is recorded as a take.')),
      transport,
      stage,
      crateWrap,
      this.inspector,
      this.takesEl,
    );

    this.el = h('div', { class: 'live' }, sources, setPanel);

    set.on('sources', () => this.renderTabs());
    set.on('clips', () => {
      this.renderPads();
      this.renderLinks();
      this.renderInspector();
      this.refreshViews();
      this.syncTransport();
    });
    set.on('clip', (id) => {
      this.updatePad(id);
      if (id === this.selected) this.renderInspector();
    });
    set.on('links', () => this.renderLinks());
    set.on('settings', () => {
      this.syncTransport();
      this.set.clips.forEach((c) => this.updatePad(c.id));
      this.renderLinks();
      this.renderInspector();
    });
    set.on('transport', () => {
      this.syncTransport();
      this.fadeFrames = 40;
      wake();
    });
    set.on('takes', () => this.renderTakes());

    animate(() => this.frame());
    this.select(this.active);
    this.renderPads();
    this.renderLinks();
    this.renderTakes();
    this.syncTransport();
  }

  // --- Sources ------------------------------------------------------------------------------

  private viewFor(d: Deck): DeckView {
    let v = this.views.get(d);
    if (!v) {
      const accent = ACCENTS[(Number(d.id) - 1) % ACCENTS.length];
      v = new DeckView(
        d,
        { title: `Song ${d.id}`, sub: 'Source · pull loops out of it', accent },
        () => ({ phase: d.player.phase(), levels: d.player.levels() }),
        {
          layer: (l) => this.flash(this.set.collectLayer(d, l)),
          loop: () => this.flash(this.set.collectLoop(d)),
          has: (o) => this.set.has(o),
        },
      );
      for (const ev of ['track', 'grid', 'status'] as const) d.on(ev, () => this.renderTabs());
      this.views.set(d, v);
    }
    return v;
  }

  private select(d: Deck): void {
    if (this.active !== d) this.active.player.stop();
    this.active = d;
    this.slot.replaceChildren(this.viewFor(d).el);
    this.renderTabs();
  }

  private refreshViews(): void {
    for (const v of this.views.values()) v.refresh();
  }

  private renderTabs(): void {
    this.tabs.replaceChildren(
      ...this.set.sources.map((d) => {
        const accent = ACCENTS[(Number(d.id) - 1) % ACCENTS.length];
        const busy = d.status === 'loading' || d.status === 'analyzing' || d.status === 'separating';
        const tab = h(
          'button',
          {
            class: `source-tab${d === this.active ? ' on' : ''}${busy ? ' busy' : ''}`,
            type: 'button',
            role: 'tab',
            'aria-selected': String(d === this.active),
            style: `--accent:${accent}`,
            onclick: () => this.select(d),
          },
          h('span', { class: 'tab-badge' }, d.id),
          h('span', { class: 'tab-name' }, d.name || 'Empty'),
          d.grid ? h('span', { class: 'tab-meta' }, `${trimBpm(d.bpm)} · ${d.key?.camelot ?? '—'}`) : null,
        );
        if (this.set.sources.length > 1) {
          const x = h('span', { class: 'tab-x', title: 'Close this song (its loops stay in the crate)', role: 'button' }, icons.x());
          x.addEventListener('click', (e) => {
            e.stopPropagation();
            this.closeSource(d);
          });
          tab.append(x);
        }
        return tab;
      }),
      h('button', { class: 'source-add', type: 'button', title: 'Load another song', onclick: () => this.fileInput.click() }, icons.plus(), 'Add song'),
    );
  }

  private closeSource(d: Deck): void {
    this.set.removeSource(d);
    this.views.delete(d);
    if (this.active === d) this.select(this.set.sources[this.set.sources.length - 1]);
    else this.renderTabs();
  }

  private pickFile(): void {
    const f = this.fileInput.files?.[0];
    if (f) this.loadInto(f);
    this.fileInput.value = '';
  }

  /** Load into the current song if it's empty, otherwise into a new one. */
  private loadInto(f: File): void {
    const target = this.active.status === 'empty' ? this.active : this.set.addSource();
    this.select(target);
    void target.loadFile(f);
  }

  /** Make (or reuse) an empty source for the demo. */
  source(): Deck {
    const empty = this.set.sources.find((d) => d.status === 'empty');
    const d = empty ?? this.set.addSource();
    return d;
  }

  show(d: Deck): void {
    this.select(d);
  }

  // --- Transport ----------------------------------------------------------------------------

  private syncTransport(): void {
    const s = this.set;
    this.playBtn.replaceChildren(s.running ? icons.stop() : icons.play());
    this.playBtn.disabled = !s.running && !s.canResume;
    this.playBtn.title = s.running ? 'Stop the set (space)' : s.canResume ? 'Play what was playing (space)' : 'Launch a loop from the crate to start';
    if (document.activeElement !== this.bpmInput) this.bpmInput.value = s.bpm ? trimBpm(s.bpm) : '';
    this.bpmInput.disabled = s.running || !s.clips.length;
    this.bpmInput.title = s.running ? 'Stop the set to change its tempo' : 'Set tempo — every loop is stretched to it';
    this.keyMatch.checked = s.keyMatch;
    this.quant.set(s.quantize);
    // Key options: auto, then the wheel in order.
    const k = s.key;
    const opts: HTMLOptionElement[] = [h('option', { value: 'auto' }, k ? `Auto · ${k.camelot} ${k.name}` : 'Auto')];
    const all = [];
    for (let t = 0; t < 12; t++) for (const mode of ['minor', 'major'] as const) all.push(makeKey(t, mode));
    all.sort((a, b) => camelotNumber(a.tonic, a.mode) - camelotNumber(b.tonic, b.mode) || (a.mode === 'minor' ? -1 : 1));
    for (const key of all) opts.push(h('option', { value: `${key.tonic}:${key.mode}` }, `${key.camelot} · ${NOTE_NAMES[key.tonic]} ${key.mode}`));
    this.keySel.replaceChildren(...opts);
    this.keySel.value = s.keyIsAuto || !k ? 'auto' : `${k.tonic}:${k.mode}`;
    this.keySel.disabled = !s.keyMatch;
  }

  private onKey(): void {
    const v = this.keySel.value;
    if (v === 'auto') this.set.setKey(null);
    else {
      const [t, mode] = v.split(':');
      this.set.setKey(makeKey(Number(t), mode as 'major' | 'minor'));
    }
  }

  // --- Crate pads ----------------------------------------------------------------------------

  private flash(c: Clip | null): void {
    if (!c) return;
    this.refreshViews();
    const pad = this.pads.get(c.id);
    if (!pad) return;
    pad.el.classList.remove('fresh');
    void pad.el.offsetWidth;
    pad.el.classList.add('fresh');
  }

  private renderPads(): void {
    const s = this.set;
    this.crateCount.replaceChildren(icons.layers(), `Crate · ${s.clips.length} loop${s.clips.length === 1 ? '' : 's'}`);
    for (const [id] of this.pads) if (!s.clip(id)) this.pads.delete(id);
    if (this.selected && !s.clip(this.selected)) this.selected = null;
    if (!s.clips.length) {
      this.crate.replaceChildren(
        h(
          'div',
          { class: 'crate-empty' },
          h('div', { class: 'le-rings' }, ...[0, 1, 2, 3].map((i) => h('span', { style: `--i:${i}` }))),
          h('p', null, 'Your crate is empty. Split a loop on the left and press + on the layers you want — or drag them here.'),
        ),
      );
      return;
    }
    this.crate.replaceChildren(...s.clips.map((c) => (this.pads.get(c.id) ?? this.makePad(c)).el));
    s.clips.forEach((c) => this.updatePad(c.id));
    wake();
  }

  private makePad(c: Clip): Pad {
    const s = this.set;
    const canvas = h('canvas', { class: 'pad-ring', title: 'Launch / stop' });
    const name = h('div', { class: 'pad-name' });
    const src = h('div', { class: 'pad-src' });
    const meta = h('div', { class: 'pad-meta' });
    const vol = h('input', { type: 'range', class: 'fader', min: '0', max: '1', step: '0.01', title: 'Volume', 'aria-label': 'Volume' });
    const flt = h('input', { type: 'range', class: 'fader filter', min: '-1', max: '1', step: '0.01', title: 'Filter: left = low-pass, right = high-pass. Double-click to reset', 'aria-label': 'Filter' });
    vol.addEventListener('input', () => s.setVolume(c.id, Number(vol.value)));
    flt.addEventListener('input', () => s.setFilter(c.id, Number(flt.value)));
    flt.addEventListener('dblclick', () => {
      flt.value = '0';
      s.setFilter(c.id, 0);
    });
    vol.addEventListener('dblclick', () => {
      vol.value = '0.8';
      s.setVolume(c.id, 0.8);
    });
    const more = h('button', { class: 'pad-more', type: 'button', title: 'Edit this loop', onclick: () => this.toggleSelect(c.id) }, '⋯');
    const el = h(
      'div',
      { class: 'pad', style: `--c:${c.color}` },
      h('div', { class: 'pad-top' }, canvas, more),
      name,
      src,
      meta,
      h('div', { class: 'pad-faders' }, h('span', { class: 'fader-label' }, 'VOL'), vol, h('span', { class: 'fader-label' }, 'FLT'), flt),
    );
    canvas.addEventListener('click', () => void s.toggle(c.id));
    name.addEventListener('click', () => this.toggleSelect(c.id));
    const pad: Pad = { clip: c, el, canvas, name, src, meta, vol, flt, state: '', shape: shapeOf(c.envelope, 160), shapeFor: c.envelope, path: null };
    this.pads.set(c.id, pad);
    return pad;
  }

  private toggleSelect(id: string): void {
    this.selected = this.selected === id ? null : id;
    for (const [pid, p] of this.pads) p.el.classList.toggle('selected', pid === this.selected);
    this.renderInspector();
  }

  private updatePad(id: string): void {
    const p = this.pads.get(id);
    const c = this.set.clip(id);
    if (!p || !c) return;
    p.name.textContent = c.name;
    const key = this.set.playedKey(c);
    const semis = this.set.semis(c);
    p.src.textContent = c.source;
    p.src.title = c.source;
    p.meta.replaceChildren(h('span', null, `${c.bars} bar${c.bars === 1 ? '' : 's'}`));
    if (key) p.meta.append(h('span', { class: 'pad-key', title: `${key.name}${semis ? ` (moved ${semis > 0 ? '+' : ''}${semis} st)` : ''}` }, `${key.camelot}${semis ? '*' : ''}`));
    if (document.activeElement !== p.vol) p.vol.value = String(c.volume);
    if (document.activeElement !== p.flt) p.flt.value = String(c.filter);
    p.el.classList.toggle('selected', id === this.selected);
    if (p.shapeFor !== c.envelope) {
      p.shape = shapeOf(c.envelope, 160);
      p.shapeFor = c.envelope;
      p.path = null;
    }
    p.state = '';
    wake();
  }

  private drawPad(p: Pad, now: number): boolean {
    const s = this.set;
    const c = p.clip;
    const state = s.state(c);
    if (state !== p.state) {
      p.el.dataset.state = state;
      p.state = state;
    } else if (state === 'idle' && !p.path) {
      /* fall through to first draw */
    } else if (state === 'idle' && s.presence(c.id) === 0) return false;
    const size = 64;
    const g = fitCanvas(p.canvas, size, size);
    const cx = size / 2;
    const rm = size * 0.33;
    const hw = size * 0.13;
    if (!p.path) p.path = ringPath(p.shape, cx, cx, rm, hw, 0.14);
    g.clearRect(0, 0, size, size);
    const phase = s.phase(c.id);
    const presence = s.presence(c.id);
    const bar = s.barPos() ?? 0;
    const blink = 0.35 + 0.35 * Math.cos(TAU * bar * 4);
    g.fillStyle = rgba(c.color, state === 'loading' ? 0.15 : 0.3 + 0.25 * presence);
    g.fill(p.path);
    if (state === 'queued') {
      g.setLineDash([2, 3]);
      g.lineDashOffset = -now / 50;
      g.beginPath();
      g.arc(cx, cx, rm + hw + 4, 0, TAU);
      g.strokeStyle = rgba(c.color, 0.4 + blink);
      g.lineWidth = 1.5;
      g.stroke();
      g.setLineDash([]);
    }
    if (phase !== null && presence > 0.005) {
      g.save();
      g.globalCompositeOperation = 'lighter';
      g.shadowColor = c.color;
      g.shadowBlur = 8;
      g.globalAlpha = presence * (0.6 + 0.4 * Math.min(1, s.level(c.id) * 1.4));
      g.fillStyle = comet(g, cx, cx, phase, c.color);
      g.fill(p.path);
      g.restore();
      const [x, y] = headPoint(p.shape, cx, cx, rm, hw, phase, 0.14);
      g.beginPath();
      g.arc(x, y, 1.8, 0, TAU);
      g.fillStyle = '#fff';
      g.fill();
    }
    // Hub glyph: play / stop / waiting.
    g.fillStyle = state === 'loading' ? 'rgba(255,255,255,0.25)' : state === 'playing' || state === 'stopping' ? '#fff' : 'rgba(255,255,255,0.7)';
    const k = 5;
    if (state === 'playing' || state === 'stopping') g.fillRect(cx - k * 0.8, cx - k * 0.8, k * 1.6, k * 1.6);
    else if (state === 'loading') {
      g.beginPath();
      g.arc(cx, cx, k, now / 200, now / 200 + 4);
      g.strokeStyle = 'rgba(255,255,255,0.5)';
      g.lineWidth = 1.5;
      g.stroke();
    } else {
      g.beginPath();
      g.moveTo(cx - k * 0.6, cx - k);
      g.lineTo(cx + k, cx);
      g.lineTo(cx - k * 0.6, cx + k);
      g.closePath();
      g.fill();
    }
    return state !== 'idle' || presence > 0;
  }

  // --- Inspector ---------------------------------------------------------------------------

  private renderInspector(): void {
    const s = this.set;
    const c = this.selected ? s.clip(this.selected) : null;
    this.inspector.classList.toggle('show', !!c);
    if (!c) {
      this.inspector.replaceChildren();
      return;
    }
    const nameIn = h('input', { class: 'insp-name', value: c.name, 'aria-label': 'Loop name' });
    nameIn.addEventListener('change', () => s.rename(c.id, nameIn.value));
    nameIn.addEventListener('keydown', (e) => e.key === 'Enter' && nameIn.blur());
    const semis = s.semis(c);
    const auto = semis - c.transpose;
    const key = s.playedKey(c);
    const stretch = s.bpm ? (s.bpm / c.sourceBpm - 1) * 100 : 0;
    const fact = (label: string, value: string | Node) => h('div', { class: 'insp-fact' }, h('span', null, label), h('b', null, value));
    const partners = s.partners(c.id).filter((p) => !s.linked(c.id, p.clip.id));
    const pairSel = h(
      'select',
      { class: 'key-select', 'aria-label': 'Pair with', disabled: !partners.length },
      h('option', { value: '' }, partners.length ? 'Pair with…' : 'Nothing to pair with'),
      ...partners.map((p) => h('option', { value: p.clip.id }, `${p.clip.name} · ${p.clip.source} · ${Math.round(p.score * 100)}%`)),
    );
    pairSel.addEventListener('change', () => {
      if (pairSel.value) s.link(c.id, pairSel.value);
    });
    this.inspector.replaceChildren(
      h(
        'div',
        { class: 'insp-head', style: `--c:${c.color}` },
        h('span', { class: 'row-ring' }),
        nameIn,
        h('span', { class: 'insp-role' }, ROLE_NAMES[c.role]),
        h('button', { class: 'icon-btn', type: 'button', title: 'Close', onclick: () => this.toggleSelect(c.id) }, icons.x()),
      ),
      h(
        'div',
        { class: 'insp-facts' },
        fact('From', c.source),
        fact('Length', `${c.bars} bar${c.bars === 1 ? '' : 's'}`),
        fact('Tempo', `${trimBpm(c.sourceBpm)} → ${trimBpm(s.bpm)} BPM${Math.abs(stretch) > 0.05 ? ` (${stretch > 0 ? '+' : ''}${stretch.toFixed(1)}%)` : ''}`),
        fact('Key', c.key ? `${c.key.camelot} → ${key!.camelot}${semis ? ` (${semis > 0 ? '+' : ''}${semis} st)` : ''}` : 'Drums — not pitched'),
      ),
      h(
        'div',
        { class: 'insp-actions' },
        h(
          'div',
          { class: 'tool', title: auto ? `Key matching moves it ${auto > 0 ? '+' : ''}${auto}; this adds to that` : 'Pitch offset' },
          h('span', { class: 'tool-label' }, 'Pitch'),
          h('button', { class: 'mini', type: 'button', onclick: () => s.setTranspose(c.id, c.transpose - 1) }, '−'),
          h('span', { class: 'insp-val' }, `${c.transpose > 0 ? '+' : ''}${c.transpose} st`),
          h('button', { class: 'mini', type: 'button', onclick: () => s.setTranspose(c.id, c.transpose + 1) }, '+'),
        ),
        h('button', { class: 'mini', type: 'button', disabled: c.bars < 2, title: 'Keep only the first half of the loop', onclick: () => s.halve(c.id) }, '½ Halve'),
        pairSel,
        h('span', { class: 'spacer' }),
        h('button', { class: 'mini', type: 'button', disabled: !c.buffer, title: 'Download this loop as played (tempo + key matched), 24-bit WAV', onclick: () => c.buffer && download(encodeWav(channelsOf(c.buffer), c.buffer.sampleRate), `${slug(c.source)}-${slug(c.name)}-${trimBpm(s.bpm)}bpm.wav`, 'audio/wav') }, icons.download(), ' WAV'),
        h('button', { class: 'mini danger', type: 'button', title: 'Remove from the crate', onclick: () => s.remove(c.id) }, icons.trash(), ' Remove'),
      ),
    );
  }

  // --- Morph pairs ---------------------------------------------------------------------------

  private renderLinks(): void {
    const s = this.set;
    this.linkEls.clear();
    const items: HTMLElement[] = s.links.map((l) => this.linkCard(l));
    const sugg = s.suggestions();
    if (sugg.length) {
      items.push(
        h('div', { class: 'sugg-title' }, s.links.length ? 'More matches' : 'Suggested pairs'),
        ...sugg.map((g) =>
          h(
            'div',
            { class: 'sugg' },
            h('span', { class: 'dot', style: { background: g.a.color } }),
            h('span', { class: 'sugg-name', title: g.a.source }, g.a.name),
            h('span', { class: 'sugg-x' }, '⇄'),
            h('span', { class: 'dot', style: { background: g.b.color } }),
            h('span', { class: 'sugg-name', title: g.b.source }, g.b.name),
            h('span', { class: 'pair-score', title: `Match on ${g.basis}` }, `${Math.round(g.score * 100)}%`),
            h('button', { class: 'mini', type: 'button', title: 'Pair them for morphing', onclick: () => s.link(g.a.id, g.b.id) }, icons.link(), ' Pair'),
          ),
        ),
      );
    }
    if (!items.length)
      items.push(
        h(
          'div',
          { class: 'links-empty' },
          s.clips.length < 2
            ? 'Pair two loops — say, the bass from one song and the bass from another — and morph between them with one button.'
            : 'No close matches yet. Pair any two loops from a loop’s ⋯ menu, or collect loops from another song for suggestions.',
        ),
      );
    this.linksEl.replaceChildren(...items);
    wake();
  }

  private linkCard(l: Link): HTMLElement {
    const s = this.set;
    const a = s.clip(l.a)!;
    const b = s.clip(l.b)!;
    const side = (c: Clip) =>
      h(
        'button',
        { class: 'link-side', type: 'button', style: `--c:${c.color}`, title: `${c.name} · ${c.source} — click to launch / stop`, onclick: () => void s.toggle(c.id) },
        h('span', { class: 'dot' }),
        h('span', { class: 'link-name' }, c.name),
        h('span', { class: 'link-src' }, c.source),
      );
    const sa = side(a);
    const sb = side(b);
    const style = segmented<MorphStyle>(
      (['fade', 'filter', 'swap'] as MorphStyle[]).map((v) => ({ value: v, label: STYLE_LABEL[v], title: STYLE_TITLE[v] })),
      l.style,
      (v) => s.updateLink(l.id, { style: v }),
      'small',
    );
    const bars = segmented<number>(
      [1, 2, 4, 8].map((n) => ({ value: n, label: String(n), title: `Morph over ${n} bar${n === 1 ? '' : 's'}` })),
      l.bars,
      (n) => s.updateLink(l.id, { bars: n }),
      'small',
    );
    bars.classList.toggle('disabled', l.style === 'swap');
    const btn = h('button', { class: 'btn morph-btn', type: 'button', onclick: () => void s.morph(l.id) }, icons.swap(), h('span', null, 'Morph'));
    const bar = h('i');
    const el = h(
      'div',
      { class: 'link' },
      h('div', { class: 'link-pair' }, sa, h('span', { class: 'link-arrow' }, '⇄'), sb, h('span', { class: 'pair-score', title: `Match on ${l.basis}` }, `${Math.round(l.score * 100)}%`)),
      h('div', { class: 'link-ctl' }, style, bars, h('span', { class: 'tool-unit' }, 'bars')),
      h('div', { class: 'link-go' }, btn, h('button', { class: 'tog icon', type: 'button', title: 'Unpair', onclick: () => s.unlink(l.id) }, icons.x())),
      h('div', { class: 'link-progress' }, bar),
    );
    this.linkEls.set(l.id, { el, bar, a: sa, b: sb, btn });
    return el;
  }

  private updateLinks(): boolean {
    let animating = false;
    for (const l of this.set.links) {
      const ui = this.linkEls.get(l.id);
      if (!ui) continue;
      const st = this.set.linkState(l);
      ui.a.classList.toggle('on', st.on === l.a);
      ui.b.classList.toggle('on', st.on === l.b);
      ui.el.classList.toggle('morphing', st.progress !== null);
      ui.bar.style.width = `${(st.progress ?? 0) * 100}%`;
      const ca = this.set.clip(l.a);
      const cb = this.set.clip(l.b);
      const target = st.on === l.a ? cb : st.on === l.b ? ca : ca;
      // Same-named loops ("Kick" ⇄ "Kick") are told apart by their song.
      const tname = target ? (ca?.name === cb?.name ? `${target.name} · ${songShort(target.source)}` : target.name) : '';
      const label = st.progress !== null ? 'Morphing…' : st.on ? `Morph → ${tname}` : `Play ${tname}`;
      const span = ui.btn.lastChild as HTMLElement;
      if (span.textContent !== label) span.textContent = label;
      if (st.progress !== null) animating = true;
    }
    return animating;
  }

  // --- Takes ---------------------------------------------------------------------------------

  private renderTakes(): void {
    const s = this.set;
    const rows: HTMLElement[] = s.takes.map((t) =>
      h(
        'div',
        { class: 'take' },
        h('span', { class: 'take-n' }, `Take ${t.n}`),
        h('span', { class: 'take-meta' }, `${formatTime(t.duration).replace(/\.\d$/, '')} · ${t.loops} loop${t.loops === 1 ? '' : 's'} · ${t.when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`),
        h('span', { class: 'spacer' }),
        h(
          'button',
          {
            class: 'mini accent',
            type: 'button',
            disabled: s.exporting !== null,
            title: 'Re-render this performance at full quality and download it (24-bit WAV)',
            onclick: async () => {
              const wav = await s.renderTake(t.n);
              download(wav, `song-surgeon-set-take-${t.n}.wav`, 'audio/wav');
            },
          },
          icons.download(),
          s.exporting === t.n ? ' Rendering…' : ' Export WAV',
        ),
        h('button', { class: 'tog icon', type: 'button', title: 'Discard this take', onclick: () => s.deleteTake(t.n) }, icons.x()),
      ),
    );
    this.takesEl.replaceChildren(
      h('div', { class: 'col-title' }, icons.disc(), 'Takes'),
      ...(rows.length ? rows : [h('div', { class: 'links-empty' }, 'Every time you play the set it’s recorded. Stop it and the take appears here, ready to export.')]),
    );
  }

  // --- Frame ----------------------------------------------------------------------------------

  private frame(): boolean {
    const s = this.set;
    const now = performance.now();
    let again = false;
    for (const p of this.pads.values()) if (this.drawPad(p, now)) again = true;
    if (this.updateLinks()) again = true;
    const bar = s.barPos();
    if (bar !== null) {
      const b = Math.floor(bar);
      this.pos.textContent = `${String(b + 1).padStart(3, ' ')}.${Math.floor((bar - b) * 4) + 1}`;
      this.rec.replaceChildren(h('span', { class: 'rec-dot' }), `REC ${formatTime(s.now - s.t0).replace(/\.\d$/, '')}`);
      this.rec.classList.add('on');
    } else {
      this.pos.textContent = '  —';
      this.rec.classList.remove('on');
      this.rec.textContent = 'Takes record themselves';
    }
    if (this.fadeFrames > 0) {
      this.fadeFrames--;
      again = true;
    }
    return again || s.running;
  }

  /** Space bar on this page. */
  toggle(): void {
    void resume();
    void this.set.playPause();
  }
}
