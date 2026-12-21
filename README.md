# Song Surgeon

Split songs into **loop rings**, then either stitch two of them into a
tempo- and key-matched transition, or pull loops out of any number of songs
and play them as a live set — entirely in the browser.

The header switches between the two pages.

### Transition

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

### Live set

1. **Pull loops out of songs.** Load as many songs as you like (each gets a
   tab). Every song is a full deck: beat grid, loop picker, rings, layers. Send
   a layer to the crate with its **+**, drag it across, take every layer with
   **All to crate**, or keep the whole unsplit loop with **Whole loop**.
2. **The crate.** Every loop is stretched to exactly its bar count at the set
   tempo and, if it's tonal, pitched onto a key that's Camelot-compatible with
   the set's key (auto from the first tonal loop, or pick one). Loops from
   different songs are levelled against each other. Each one is a pad with its
   own ring, a volume fader and a one-knob DJ filter (left low-pass, right
   high-pass). The **⋯** inspector renames, re-pitches, halves (8 → 4 → 2 → 1
   bars), pairs, downloads (as played) or removes it.
3. **Play.** Click a pad's ring and it launches on the next beat, bar or
   phrase; click again to stop on the next one (or take back a pending change).
   The set platter shows every playing loop as a ring with its own comet, so a
   1-bar hat loop laps a 4-bar chord loop four times. The hub is the transport;
   space plays and stops; play after a stop brings back what was playing.
4. **Morph.** Pair two loops (suggested pairs come from the same matching
   that pairs analogues on the transition page, judged after key shifts) and
   one button hands one over to the other across 1–8 bars: an equal-power
   **fade**, a **filter** hand-over (the old loop thins out through a rising
   high-pass while the new one opens through a low-pass), or a clean **swap**
   on the bar. Press it again to go back.
5. **Takes.** Every run of the set is recorded, without your having to
   remember a record button. Each action is logged with its exact audio-clock
   time; **Export WAV** replays the log through an identical audio graph on an
   `OfflineAudioContext`, so the file is a sample-exact, full-quality re-render
   of the performance, not a realtime capture.

Hit **Try the demo** on either page to watch it happen on two synthesised
tracks. On the live page the demo fills the crate, pairs the best matches and
queues a groove: press play, then try the Bass ⇄ Bass morph.

## How it works

Everything is plain TypeScript with zero runtime dependencies. DSP runs in a
pool of Web Workers (`src/worker`), so both decks process in parallel and the
UI never blocks.

| Stage | Where | What |
|---|---|---|
| Beat grid | [`dsp/tempo.ts`](src/dsp/tempo.ts) | Log spectral-flux onsets → autocorrelation with a log-tempo prior → a phase-histogram search pins tempo to 0.001 BPM (with integer snap). Half-beat ambiguity is settled on sub-bass level; the downbeat comes from harmonic change, the backbeat and the kick. |
| Key | [`dsp/key.ts`](src/dsp/key.ts) | Sustain-filtered chromagram scored against Krumhansl–Kessler and Temperley profiles; Camelot codes, compatibility and the smallest compatible shift. |
| Layers | [`dsp/separate.ts`](src/dsp/separate.ts) | The loop is analysed *as a cycle* (padded with its own wrap-around). HPSS splits drums from tones; KL-NMF on a log-frequency band axis factorises each. A score-informed component (activation pinned to the kick's envelope) hands the kick's boom back to the kick; a beat-level repetition model then splits what's left in the sub — the part that's the same on every beat is the kick, the part that follows the chords is the bassline (sidechained, off-beat or rolling); tonal tails that ring after a drum join it; rhythmic fingerprints on the bar grid group the rest into instruments. Soft masks sum to one, so the layers add back to the loop exactly. |
| Rings | [`ui/platter.ts`](src/ui/platter.ts) | Canvas renderer: pre-rendered lit/dim rings, a conic-gradient comet tail behind the sweep arm, per-ring live level from analysers, a split animation that grows the layers out of the source ring. |
| Matching | [`dsp/match.ts`](src/dsp/match.ts) | Role + 24-band timbre + 16-step rhythm (drums) or key-shifted chroma (tones), matched greedily. |
| Conform | [`dsp/stretch.ts`](src/dsp/stretch.ts), [`dsp/conform.ts`](src/dsp/conform.ts) | Phase vocoder with identity phase locking, transient phase reset and stereo-coherent phase, driven by an arbitrary time map; windowed-sinc resampling for pitch. Loops are conformed circularly so they stay seamless. |
| Live engine | [`app/liveEngine.ts`](src/app/liveEngine.ts), [`app/liveSet.ts`](src/app/liveSet.ts) | Looping buffer voices launched on one audio clock; a channel strip per loop (DJ filter, morph sweeps, fader, meter); morph curves drawn with linear segments; pending launches and stops can be withdrawn. The operation log replays offline for export and is tested against a fake audio context ([`app/liveEngine.test.ts`](src/app/liveEngine.test.ts)). |
| Set rings | [`ui/setPlatter.ts`](src/ui/setPlatter.ts), [`ui/ring.ts`](src/ui/ring.ts) | Rings slide into register order as loops come and go; each ring's comet is a single conic-gradient fill. |
| Mixdown | [`dsp/mixdown.ts`](src/dsp/mixdown.ts) | Lanes phase-locked to each song's bar grid, fades and RBJ filter sweeps, the whole bridge warped through a tempo ramp ([`dsp/timeline.ts`](src/dsp/timeline.ts)), junction crossfades, and a look-ahead limiter. |

Separation quality is regression-tested against the demo tracks' true synth
stems ([`dsp/music.test.ts`](src/dsp/music.test.ts)), which go through the same
master filter as the mix: the kick correlates above 0.9 with the real kick,
the clap and hats above 0.75, demo A's off-beat bass above 0.6, and demo B's
rolling bass gets a bass layer of its own.

## What it can and can't do

Pulling a finished mix apart is approximate: drums separate cleanly, tonal
instruments that share a register and rhythm can land in the same ring. Split
and merge are there to fix that by hand. A bassline that plays between the
kicks gets its own ring, but its upper harmonics can stay with a pad in the
same register (demo B's bass layer matches the true bass at about 0.4, demo A's
at about 0.73), and a bassline that repeats the same note on every beat looks
like part of the kick. The beat grid assumes a
steady 4/4 pulse (fix the BPM or downbeat with the grid tools if it's wrong).
The live set's tempo is locked while it plays (stop to change it), and a take
renders in memory, so very long sets need RAM to match (about 0.4 GB per 10
minutes).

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
