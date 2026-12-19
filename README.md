# Song Surgeon

Split two songs into **loop rings**, line up the layers that mirror each other,
and stitch a tempo- and key-matched transition — entirely in the browser.

1. **Choose a loop** in each song. The beat grid, key and a good starting
   phrase are found for you; drag the loop, stretch it, or click a bar.
2. **Split it into rings.** The loop is pulled apart into its layers — kick,
   snare, hats, bass, chords, lead — and every layer becomes a concentric ring:
   one revolution is one loop, angle is time, thickness is amplitude, sub-bass
   at the core and air at the rim. Click a ring to solo it, ⌥-click to mute,
   click the hub to play. Split a layer further, merge layers back, rename them,
   export them as 24-bit WAV stems.
3. **Line them up.** Both keys sit on a Camelot wheel with the smallest
   harmonic shift for B, and each layer of A is paired with its analogue in B.
4. **Build the transition.** Classic shapes (bass swap, long blend, build &
   drop) arrange every layer on a bar grid; move and trim clips, and give each
   entry and exit a cut, an equal-power fade or a resonant filter sweep. The
   tempo glides from A to B across the bridge. Every edit re-renders in the
   background; play it with both platters spinning in sync, or export the
   preview or the full mix.

Hit **Try the demo** to watch the whole thing happen on two synthesised tracks.

## How it works

Everything is plain TypeScript with zero runtime dependencies. DSP runs in a
pool of Web Workers (`src/worker`), so both decks process in parallel and the
UI never blocks.

| Stage | Where | What |
|---|---|---|
| Beat grid | [`dsp/tempo.ts`](src/dsp/tempo.ts) | Log spectral-flux onsets → autocorrelation with a log-tempo prior → a phase-histogram search pins tempo to 0.001 BPM (with integer snap). Half-beat ambiguity is settled on sub-bass level; the downbeat comes from harmonic change, the backbeat and the kick. |
| Key | [`dsp/key.ts`](src/dsp/key.ts) | Sustain-filtered chromagram scored against Krumhansl–Kessler and Temperley profiles; Camelot codes, compatibility and the smallest compatible shift. |
| Layers | [`dsp/separate.ts`](src/dsp/separate.ts) | The loop is analysed *as a cycle* (padded with its own wrap-around). HPSS splits drums from tones; KL-NMF on a log-frequency band axis factorises each. A score-informed component (activation pinned to the kick's envelope) hands the kick's boom back to the kick; tonal tails that ring after a drum join it; rhythmic fingerprints on the bar grid group the rest into instruments. Soft masks sum to one, so the layers add back to the loop exactly. |
| Rings | [`ui/platter.ts`](src/ui/platter.ts) | Canvas renderer: pre-rendered lit/dim rings, a conic-gradient comet tail behind the sweep arm, per-ring live level from analysers, a split animation that grows the layers out of the source ring. |
| Matching | [`dsp/match.ts`](src/dsp/match.ts) | Role + 24-band timbre + 16-step rhythm (drums) or key-shifted chroma (tones), matched greedily. |
| Conform | [`dsp/stretch.ts`](src/dsp/stretch.ts), [`dsp/conform.ts`](src/dsp/conform.ts) | Phase vocoder with identity phase locking, transient phase reset and stereo-coherent phase, driven by an arbitrary time map; windowed-sinc resampling for pitch. Loops are conformed circularly so they stay seamless. |
| Mixdown | [`dsp/mixdown.ts`](src/dsp/mixdown.ts) | Lanes phase-locked to each song's bar grid, fades and RBJ filter sweeps, the whole bridge warped through a tempo ramp ([`dsp/timeline.ts`](src/dsp/timeline.ts)), junction crossfades, and a look-ahead limiter. |

Separation quality is regression-tested against the demo tracks' true synth
stems ([`dsp/music.test.ts`](src/dsp/music.test.ts)): the drum layers correlate
above 0.75 with the real clap and hats, the kick above 0.6.

## What it can and can't do

Pulling a finished mix apart is approximate: drums separate cleanly, tonal
instruments that share a register and rhythm can land in the same ring. Split
and merge are there to fix that by hand. The beat grid assumes a steady 4/4
pulse (fix the BPM or downbeat with the grid tools if it's wrong).

## Develop

```bash
npm install
npm run dev      # Vite dev server
npm test         # DSP + export tests
npm run build    # typecheck + production build to dist/
npm run preview  # serve the production build at /song-surgeon/
```

## Deploy

Pushing to `main` runs `.github/workflows/deploy.yml`, which builds and
publishes `dist/` to GitHub Pages under `/song-surgeon/` (see
`vite.config.ts`).
