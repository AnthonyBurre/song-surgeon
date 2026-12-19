import type { Deck, Layer } from '../app/deck';
import { ROLE_NAMES } from '../app/deck';
import { h, icons, segmented, rgba } from './dom';
import { Platter, trimBpm, type RingState } from './platter';
import { WaveView } from './waveform';
import { encodeWav, zip, download, slug } from '../app/export';
import { markUsed } from '../app/audio';
import { wake } from './ticker';
import type { Detail } from '../dsp/separate';

const LOOP_LENGTHS = [1, 2, 4, 8, 16];

/** How a deck on the live page hands loops to the crate. */
export interface Collector {
  layer(l: Layer): void;
  loop(): void;
  has(origin: string): boolean;
}

/** Drag payload for a layer row: "<deck id>:<layer id>". */
export const LAYER_DRAG = 'application/x-song-surgeon-layer';
const STREAM_NAMES = { perc: 'Drums', tonal: 'Tonal', mixed: 'Mixed' } as const;

export class DeckView {
  readonly el: HTMLElement;
  readonly platter: Platter;
  private wave: WaveView;
  private nameEl: HTMLElement;
  private chips: HTMLElement;
  private tools: HTMLElement;
  private drop: HTMLElement;
  private dropMsg: HTMLElement;
  private status: HTMLElement;
  private splitBtn: HTMLButtonElement;
  private detailSeg: ReturnType<typeof segmented<Detail>>;
  private loopSeg: ReturnType<typeof segmented<number>>;
  private bpmInput: HTMLInputElement;
  private list: HTMLElement;
  private listHead: HTMLElement;
  private checked = new Set<string>();
  private fileInput: HTMLInputElement;
  private loopBtn: HTMLButtonElement | null;

  constructor(
    private deck: Deck,
    private role: { title: string; sub: string; accent: string },
    ringState: () => RingState,
    private collect: Collector | null = null,
  ) {
    const accent = role.accent;
    this.fileInput = h('input', { type: 'file', accept: 'audio/*', hidden: true, onchange: () => this.pick() });
    this.nameEl = h('div', { class: 'deck-name' }, role.title);
    this.chips = h('div', { class: 'deck-chips' });
    const head = h(
      'header',
      { class: 'deck-head' },
      h('span', { class: 'deck-badge', style: { color: accent, borderColor: rgba(accent, 0.5) } }, deck.id),
      h('div', { class: 'deck-titles' }, this.nameEl, h('div', { class: 'deck-sub' }, role.sub)),
      this.chips,
      h('button', { class: 'icon-btn', type: 'button', title: 'Load a track', onclick: () => this.fileInput.click() }, icons.upload()),
      this.fileInput,
    );

    this.wave = new WaveView(deck, accent);

    // Loop + grid tools.
    this.loopSeg = segmented(
      LOOP_LENGTHS.map((n) => ({ value: n, label: String(n), title: `${n}-bar loop` })),
      4,
      (n) => deck.setSelection({ start: deck.selection.start, bars: n }),
    );
    this.bpmInput = h('input', {
      class: 'bpm-input',
      type: 'number',
      step: '0.01',
      min: '40',
      max: '250',
      title: 'Tempo — type to correct it',
      onchange: () => deck.setBpm(Number(this.bpmInput.value)),
    });
    const btn = (label: string | Node, title: string, fn: () => void) => h('button', { class: 'mini', type: 'button', title, onclick: fn }, label);
    this.tools = h(
      'div',
      { class: 'deck-tools' },
      h('div', { class: 'tool' }, h('span', { class: 'tool-label' }, 'Loop'), this.loopSeg, h('span', { class: 'tool-unit' }, 'bars')),
      h(
        'div',
        { class: 'tool' },
        h('span', { class: 'tool-label' }, 'Grid'),
        btn(icons.left(), 'Move the downbeat one beat earlier', () => deck.nudgeBeat(-1)),
        btn(icons.right(), 'Move the downbeat one beat later', () => deck.nudgeBeat(1)),
        btn('−5ms', 'Shift the grid 5 ms earlier', () => deck.nudgeMs(-5)),
        btn('+5ms', 'Shift the grid 5 ms later', () => deck.nudgeMs(5)),
      ),
      h(
        'div',
        { class: 'tool' },
        h('span', { class: 'tool-label' }, 'BPM'),
        this.bpmInput,
        btn('½', 'Half time', () => deck.setBpm(deck.bpm / 2)),
        btn('2×', 'Double time', () => deck.setBpm(deck.bpm * 2)),
      ),
    );

    // Platter + empty-state drop target.
    this.platter = new Platter(deck, accent, ringState);
    this.dropMsg = h('div', { class: 'drop-msg' });
    this.drop = h('div', { class: 'drop' }, this.dropMsg);
    this.status = h('div', { class: 'deck-status', 'aria-live': 'polite' });
    this.detailSeg = segmented<Detail>(
      [
        { value: 'coarse', label: 'Fewer', title: 'Broad layers: drums, bass, music' },
        { value: 'balanced', label: 'Balanced', title: 'Kick, snare, hats, bass, chords…' },
        { value: 'fine', label: 'More', title: 'As many distinct layers as it can find' },
      ],
      deck.detail,
      (v) => (deck.detail = v),
      'small',
    );
    this.splitBtn = h('button', { class: 'btn primary split-btn', type: 'button', onclick: () => void deck.separate() }, icons.scissors(), h('span', null, 'Split into layers'));
    this.loopBtn = collect
      ? h('button', { class: 'btn collect-loop', type: 'button', title: 'Put the whole loop, unsplit, in the crate', onclick: () => collect.loop() }, icons.plus(), h('span', null, 'Whole loop'))
      : null;
    const platterCol = h(
      'div',
      { class: 'platter-col' },
      h('div', { class: 'platter-wrap' }, this.platter.el, this.drop),
      this.status,
      h('div', { class: 'split-row' }, this.detailSeg, this.splitBtn, this.loopBtn),
    );

    this.listHead = h('div', { class: 'layers-head' });
    this.list = h('div', { class: 'layer-list' });
    const layersCol = h('div', { class: 'layers-col' }, this.listHead, this.list);

    this.el = h(
      'section',
      { class: `deck deck-${deck.id.toLowerCase()}`, style: `--accent:${accent}` },
      head,
      this.wave.el,
      this.tools,
      h('div', { class: 'deck-body' }, platterCol, layersCol),
    );

    // Drag & drop anywhere on the deck.
    this.el.addEventListener('dragover', (e) => {
      e.preventDefault();
      this.el.classList.add('dragging');
    });
    this.el.addEventListener('dragleave', (e) => {
      if (!this.el.contains(e.relatedTarget as Node)) this.el.classList.remove('dragging');
    });
    this.el.addEventListener('drop', (e) => {
      e.preventDefault();
      this.el.classList.remove('dragging');
      const f = e.dataTransfer?.files?.[0];
      if (f) void deck.loadFile(f);
    });
    this.drop.addEventListener('click', () => deck.status === 'empty' && this.fileInput.click());
    deck.player.onState = () => {
      markUsed(deck.player);
      wake();
    };

    for (const ev of ['track', 'grid', 'selection', 'layers', 'status', 'mix'] as const) deck.on(ev, () => this.sync());
    this.sync();
  }

  /** Re-draw (e.g. after the crate changed). */
  refresh(): void {
    this.sync();
  }

  private pick(): void {
    const f = this.fileInput.files?.[0];
    if (f) void this.deck.loadFile(f);
    this.fileInput.value = '';
  }

  private sync(): void {
    const d = this.deck;
    const loaded = !!d.grid;
    this.el.classList.toggle('loaded', loaded);
    this.el.classList.toggle('has-layers', d.hasLayers);
    this.nameEl.textContent = d.name || this.role.title;
    this.nameEl.title = d.name;

    this.chips.innerHTML = '';
    if (d.grid) {
      this.chips.append(
        h('span', { class: 'chip', title: `Detected tempo (confidence ${Math.round(d.grid.confidence * 100)}%)` }, h('b', null, trimBpm(d.bpm)), ' BPM'),
      );
      if (d.key) this.chips.append(h('span', { class: 'chip', title: d.key.name }, h('b', null, d.key.camelot), ` ${d.key.name.replace(' minor', 'm').replace(' major', '')}`));
    }
    if (document.activeElement !== this.bpmInput) this.bpmInput.value = d.grid ? trimBpm(d.bpm) : '';
    this.loopSeg.set(d.selection.bars);
    this.detailSeg.set(d.detail);
    this.tools.classList.toggle('disabled', !loaded);

    // Empty / loading overlay.
    const busy = d.status === 'loading' || d.status === 'analyzing';
    this.drop.classList.toggle('show', d.status === 'empty' || busy);
    this.dropMsg.innerHTML = '';
    if (d.status === 'empty') {
      this.dropMsg.append(
        h('div', { class: 'drop-title' }, `Drop ${this.role.title} here`),
        h('div', { class: 'drop-sub' }, 'or click to browse · WAV, MP3, AAC, FLAC'),
      );
      if (d.error) this.dropMsg.append(h('div', { class: 'drop-err' }, d.error));
    } else if (busy) {
      this.dropMsg.append(h('div', { class: 'drop-title' }, d.progress.stage || 'Loading'), h('div', { class: 'drop-sub' }, `${Math.round(d.progress.fraction * 100)}%`));
    }

    // Status line under the platter.
    const sep = d.status === 'separating';
    this.status.textContent = sep
      ? `${d.progress.stage} · ${Math.round(d.progress.fraction * 100)}%`
      : d.hasLayers && d.stale
        ? 'The loop has moved — split again to update the layers.'
        : d.hasLayers
          ? 'Click a ring to solo it · ⌥-click to mute · click the hub to play'
          : loaded
            ? 'Click the hub to hear the loop, then split it into layers.'
            : '';
    this.status.classList.toggle('warn', d.hasLayers && d.stale && !sep);
    this.splitBtn.disabled = !loaded || sep;
    (this.splitBtn.lastChild as HTMLElement).textContent = sep ? 'Splitting…' : d.hasLayers ? (d.stale ? 'Split new loop' : 'Split again') : 'Split into layers';
    this.splitBtn.classList.toggle('pulse', loaded && !d.hasLayers && !sep);
    if (this.loopBtn) this.loopBtn.disabled = !loaded || sep;

    this.renderList();
  }

  private renderList(): void {
    const d = this.deck;
    this.checked = new Set([...this.checked].filter((id) => d.layers.some((l) => l.id === id)));
    this.listHead.innerHTML = '';
    this.list.innerHTML = '';
    if (!d.hasLayers) {
      this.list.append(
        h(
          'div',
          { class: 'layers-empty' },
          h('div', { class: 'le-rings' }, ...[0, 1, 2, 3].map((i) => h('span', { style: `--i:${i}` }))),
          h('p', null, d.grid ? 'Splitting pulls the loop apart into its layers — kick, snare, hats, bass, chords — each one becomes a ring.' : 'Load a track to begin.'),
        ),
      );
      return;
    }
    const merge = h(
      'button',
      {
        class: 'mini',
        type: 'button',
        title: 'Sum the ticked layers back into one',
        disabled: this.checked.size < 2,
        onclick: () => {
          d.mergeLayers([...this.checked]);
          this.checked.clear();
        },
      },
      icons.merge(),
      this.checked.size >= 2 ? ` Merge ${this.checked.size}` : ' Merge',
    );
    const zipBtn = h('button', { class: 'mini', type: 'button', title: 'Download every layer as a 24-bit WAV, zipped', onclick: () => this.exportStems() }, icons.download(), ' Stems');
    const c = this.collect;
    const collectAll = c
      ? h(
          'button',
          {
            class: 'mini accent',
            type: 'button',
            title: 'Put every layer in the crate',
            disabled: d.stale || d.layers.every((l) => c.has(`${d.id}:${l.id}`)),
            onclick: () => d.layers.forEach((l) => c.layer(l)),
          },
          icons.plus(),
          ' All to crate',
        )
      : null;
    this.listHead.append(h('span', { class: 'layers-title' }, `${d.layers.length} layers`), h('span', { class: 'spacer' }), merge, zipBtn);
    if (collectAll) this.listHead.append(collectAll);

    // Rows run rim → core so the list reads top-down like the rings outside-in.
    const rows = [...d.layers].reverse();
    for (const l of rows) this.list.append(this.row(l));
  }

  private row(l: Layer): HTMLElement {
    const d = this.deck;
    const anySolo = d.layers.some((x) => x.solo);
    const audible = anySolo ? l.solo : !l.muted;
    const check = h('input', {
      type: 'checkbox',
      class: 'row-check',
      title: 'Tick two or more to merge',
      checked: this.checked.has(l.id),
      onchange: () => {
        if (check.checked) this.checked.add(l.id);
        else this.checked.delete(l.id);
        this.renderList();
      },
    });
    const name = h('span', { class: 'row-name', title: 'Double-click to rename' }, l.name);
    name.addEventListener('dblclick', () => {
      const input = h('input', { class: 'rename', value: l.name });
      const done = () => {
        if (input.value.trim()) d.renameLayer(l.id, input.value);
        else this.renderList();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
        if (e.key === 'Escape') {
          input.value = l.name;
          input.blur();
        }
      });
      input.addEventListener('blur', done);
      name.replaceWith(input);
      input.focus();
      input.select();
    });
    const share = Math.round(l.share * 100);
    const toggle = (label: string, on: boolean, title: string, fn: (e: MouseEvent) => void) =>
      h('button', { class: `tog${on ? ' on' : ''}`, type: 'button', title, onclick: fn }, label);
    const row = h(
      'div',
      { class: `layer-row${audible ? '' : ' silent'}${l.solo ? ' solo' : ''}`, style: `--c:${l.color}` },
      check,
      h('span', { class: 'row-ring' }),
      h(
        'div',
        { class: 'row-main' },
        h('div', { class: 'row-top' }, name),
        h(
          'div',
          { class: 'row-meta' },
          h('span', null, l.name.startsWith(ROLE_NAMES[l.role]) ? STREAM_NAMES[l.stream] : ROLE_NAMES[l.role]),
          h('span', { class: 'row-share' }, h('i', { style: `width:${Math.max(3, share)}%` })),
          h('span', null, `${share}%`),
        ),
      ),
      h(
        'div',
        { class: 'row-actions' },
        toggle('S', l.solo, 'Solo (⇧ to add)', (e) => {
          d.toggleSolo(l.id, !e.shiftKey);
          if (!d.player.playing) void d.player.play();
        }),
        toggle('M', l.muted, 'Mute', () => d.toggleMute(l.id)),
        h('button', { class: 'tog icon', type: 'button', title: 'Split this layer in two', onclick: () => void d.splitLayer(l.id) }, icons.scissors()),
        h('button', { class: 'tog icon', type: 'button', title: 'Download WAV', onclick: () => this.exportLayer(l) }, icons.download()),
        this.collectButton(l),
      ),
    );
    if (this.collect && !d.stale) {
      row.draggable = true;
      row.title = 'Drag into the crate';
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer?.setData(LAYER_DRAG, `${d.id}:${l.id}`);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
        row.classList.add('dragged');
      });
      row.addEventListener('dragend', () => row.classList.remove('dragged'));
    }
    return row;
  }

  private collectButton(l: Layer): HTMLElement | null {
    const c = this.collect;
    if (!c) return null;
    const inCrate = c.has(`${this.deck.id}:${l.id}`);
    return h(
      'button',
      {
        class: `tog icon collect${inCrate ? ' on' : ''}`,
        type: 'button',
        title: this.deck.stale ? 'The loop has moved — split again first' : inCrate ? 'In the crate' : 'Add to the crate',
        disabled: this.deck.stale || inCrate,
        onclick: () => c.layer(l),
      },
      inCrate ? icons.check() : icons.plus(),
    );
  }

  private exportLayer(l: Layer): void {
    download(encodeWav(l.channels, this.deck.sampleRate), `${slug(this.deck.name)}-${slug(l.name)}.wav`, 'audio/wav');
  }

  private exportStems(): void {
    const d = this.deck;
    const files = d.layers.map((l, i) => ({ name: `${String(i + 1).padStart(2, '0')}-${slug(l.name)}.wav`, data: encodeWav(l.channels, d.sampleRate) }));
    download(zip(files), `${slug(d.name)}-stems.zip`, 'application/zip');
  }
}
