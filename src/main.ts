import './style.css';
import { Deck } from './app/deck';
import { Session } from './app/session';
import { MixPlayer } from './app/players';
import { toggleLast, resume } from './app/audio';
import { DeckView } from './ui/deckView';
import { MatchView } from './ui/matchView';
import { TransitionView } from './ui/transitionView';
import { LiveView } from './ui/liveView';
import { LiveSet } from './app/liveSet';
import type { RingState } from './ui/platter';
import { h, icons, svg, segmented } from './ui/dom';

const COLORS = { a: '#4db6ff', b: '#ff5fa2' };

const deckA = new Deck('A');
const deckB = new Deck('B');
const session = new Session(deckA, deckB);
const mix = new MixPlayer();
const live = new LiveSet();

type Page = 'transition' | 'live';
let page: Page = location.hash === '#live' ? 'live' : 'transition';

/** What a deck's rings show: its own looper, or — while the mix plays — the transition. */
function ringState(deck: Deck): () => RingState {
  return () => {
    const r = session.rendered;
    if (r && mix.playing && deck.hasLayers) {
      const x = session.barAt(r, mix.position());
      const vs = session.visualState(deck, r, x);
      const level = mix.level();
      const audible = vs.levels.some((v) => v > 0.01);
      return {
        phase: audible ? vs.phase : null,
        levels: vs.levels.map((v) => v * (0.35 + level)),
        presence: vs.levels.map((v) => 0.15 + 0.85 * v),
      };
    }
    return { phase: deck.player.phase(), levels: deck.player.levels() };
  };
}

const logo = () =>
  svg(
    `<svg viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="21" fill="none" stroke="${COLORS.a}" stroke-width="2.4" stroke-dasharray="104 28" stroke-linecap="round" transform="rotate(-70 24 24)"/>
      <circle cx="24" cy="24" r="14.5" fill="none" stroke="#9d6bff" stroke-width="2.4" stroke-dasharray="66 25" stroke-linecap="round" transform="rotate(40 24 24)"/>
      <circle cx="24" cy="24" r="8" fill="none" stroke="${COLORS.b}" stroke-width="2.4" stroke-dasharray="34 16" stroke-linecap="round" transform="rotate(160 24 24)"/>
      <circle cx="24" cy="24" r="2.6" fill="#fff"/>
    </svg>`,
    'logo',
  );

const demoBtn = h(
  'button',
  {
    class: 'btn primary demo-btn',
    type: 'button',
    onclick: () => void (page === 'live' ? loadLiveDemo() : loadDemo()),
  },
  icons.sparkle(),
  h('span', null, 'Try the demo'),
);

async function loadDemo(): Promise<void> {
  demoBtn.disabled = true;
  void resume();
  try {
    await Promise.all([deckA.loadDemo('A'), deckB.loadDemo('B')]);
    // Stay on the decks: watching each loop split into rings is the show.
    await Promise.all([deckA.separate(), deckB.separate()]);
  } finally {
    demoBtn.disabled = false;
  }
}

/**
 * The live demo: both demo songs as sources, split, every layer into the crate,
 * the best matches paired — and a groove queued up so play starts the set.
 */
async function loadLiveDemo(): Promise<void> {
  demoBtn.disabled = true;
  void resume();
  try {
    live.stopAll();
    const s1 = liveView.source();
    liveView.show(s1);
    const loading1 = s1.loadDemo('A');
    const s2 = liveView.source();
    await Promise.all([loading1, s2.loadDemo('B')]);
    await Promise.all([s1.separate(), s2.separate()]);
    for (const d of [s1, s2]) for (const l of d.layers) live.collectLayer(d, l);
    // Pair the rhythm section: kick, bass and drums morph best between songs.
    for (const g of live.suggestions(8)) if (g.a.role === g.b.role && ['kick', 'bass', 'perc', 'hats'].includes(g.a.role)) live.link(g.a.id, g.b.id);
    const pick = (d: typeof s1, ...roles: string[]) => d.layers.filter((l) => roles.includes(l.role)).map((l) => live.clips.find((c) => c.origin === `${d.id}:${l.id}`)?.id);
    live.setScene(pick(s1, 'kick', 'bass', 'hats', 'chords').filter((x): x is string => !!x));
  } finally {
    demoBtn.disabled = false;
  }
}

const viewA = new DeckView(deckA, { title: 'Song A', sub: 'Lead-in · the track you mix out of', accent: COLORS.a }, ringState(deckA));
const viewB = new DeckView(deckB, { title: 'Song B', sub: 'Follow-up · the track you mix into', accent: COLORS.b }, ringState(deckB));
const match = new MatchView(session, COLORS);
const transition = new TransitionView(session, mix, COLORS);
const liveView = new LiveView(live);

const TAGLINES: Record<Page, string> = {
  transition: 'Split two songs into loop rings, line up their layers, stitch a transition.',
  live: 'Pull loops out of any songs, then play them as rings — layered, morphed, recorded.',
};
const tagline = h('p', { class: 'tagline' }, TAGLINES[page]);
const pageSeg = segmented<Page>(
  [
    { value: 'transition', label: 'Transition', title: 'Two songs, one stitched transition' },
    { value: 'live', label: 'Live set', title: 'A crate of loops from any songs, played live' },
  ],
  page,
  (p) => setPage(p),
  'page-toggle',
);

const transitionPage = h(
  'div',
  { class: 'page page-transition' },
  h(
    'section',
    { class: 'decks-section' },
    h(
      'div',
      { class: 'section-head' },
      h('span', { class: 'step' }, '01'),
      h('h2', null, 'Choose a loop in each song'),
      h('span', { class: 'step' }, '02'),
      h('h2', null, 'Split it into rings'),
    ),
    h('div', { class: 'decks' }, viewA.el, viewB.el),
  ),
  match.el,
  transition.el,
);
const livePage = h('div', { class: 'page page-live' }, liveView.el);

const app = document.querySelector<HTMLDivElement>('#app')!;
app.append(
  h(
    'header',
    { class: 'masthead' },
    h('div', { class: 'brand' }, logo(), h('div', null, h('h1', null, 'Song Surgeon'), tagline)),
    pageSeg,
    h('div', { class: 'mast-actions' }, h('span', { class: 'local-note' }, 'Runs entirely in your browser — nothing is uploaded'), demoBtn),
  ),
  transitionPage,
  livePage,
  h(
    'footer',
    { class: 'foot' },
    h(
      'details',
      null,
      h('summary', null, 'How it works'),
      h(
        'ol',
        null,
        h('li', null, h('b', null, 'Beat grid. '), 'Spectral-flux onsets → autocorrelation → a phase-histogram search pins tempo to 0.001 BPM; the downbeat comes from harmonic change, the backbeat and the kick.'),
        h('li', null, h('b', null, 'Key. '), 'A sustain-filtered chromagram scored against Krumhansl–Kessler and Temperley profiles, placed on the Camelot wheel.'),
        h('li', null, h('b', null, 'Layers. '), 'The loop is analysed as a cycle, split harmonic/percussive by median filtering, and factorised with band-informed KL-NMF. A score-informed component returns the kick’s boom to the kick; rhythmic fingerprints group the rest into instruments. Soft masks sum to one, so the rings add back up to the loop exactly.'),
        h('li', null, h('b', null, 'Live set. '), 'Collected loops are conformed in workers to exactly their bar count at the set tempo, pitched onto a Camelot-compatible key, and launched sample-locked on a shared bar grid. Morphs are equal-power or filter-swept hand-overs between matched loops. Every action is logged with its audio-clock time, so a take re-renders offline, sample-exact, for export.'),
        h('li', null, h('b', null, 'Transition. '), 'Layers are conformed with a phase-locked vocoder (transient-preserving, stereo-coherent), arranged by role, swept through resonant filters, then the whole bridge is time-warped so the tempo glides from A to B. A look-ahead limiter keeps the sum clean.'),
      ),
    ),
    h('span', { class: 'foot-note' }, 'Zero runtime dependencies · Web Audio + Web Workers'),
  ),
);

function setPage(p: Page): void {
  page = p;
  pageSeg.set(p);
  transitionPage.hidden = p !== 'transition';
  livePage.hidden = p !== 'live';
  tagline.textContent = TAGLINES[p];
  history.replaceState(null, '', p === 'live' ? '#live' : location.pathname + location.search);
  // One page plays at a time.
  if (p === 'live') {
    deckA.player.stop();
    deckB.player.stop();
    mix.stop();
  } else {
    live.stopAll();
    for (const d of live.sources) d.player.stop();
  }
}
setPage(page);

window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space') return;
  const t = e.target as HTMLElement;
  if (t.closest('input:not([type="range"]), textarea, select, button, [contenteditable]')) return;
  e.preventDefault();
  void resume();
  if (page === 'live') {
    liveView.toggle();
    return;
  }
  if (!toggleLast()) {
    if (session.rendered) mix.toggle();
    else if (deckA.grid) deckA.player.toggle();
  }
});

// Expose for debugging in the console.
Object.assign(window, { songSurgeon: { deckA, deckB, session, mix, viewA, viewB, live, liveView } });
