# Roadmap

## Status — v3 (rebuild)

The app was rebuilt from the ground up around the idea of **loops as rings**.

- [x] Zero-dependency TypeScript, DSP in a Web Worker pool
- [x] Sub-0.01 BPM beat grid with downbeat detection and grid tools (BPM, ½/2×, beat and 5 ms nudges)
- [x] Key detection on the Camelot wheel; smallest harmonic shift for B
- [x] Layer separation analysed as a cycle; score-informed kick body; co-activation and rhythmic regrouping
- [x] Platter view: concentric layer rings with sweep arm, comet tail and live levels
- [x] Split / merge / rename / solo / mute layers; 24-bit WAV and zipped stem export
- [x] Analogue matching between decks
- [x] Arranger with presets (bass swap, long blend, build & drop), fades and filter sweeps
- [x] Tempo glide (A → B) via a time-mapped phase vocoder; hold-A / hold-B modes
- [x] Background preview renders, synced playback across arranger, mix strip and both platters
- [x] Full-mix export with look-ahead limiting
- [x] Built-in demo tracks with known tempo/key/stems, used as regression tests

## Status — v4 (live set)

- [x] Second page: songs as tabs → crate of loops → live set
- [x] Loops conformed to an exact bar length at the set tempo, key-matched on the Camelot wheel, loudness-levelled across songs
- [x] Quantised launch (beat / bar / phrase), withdrawable pending launches and stops
- [x] Per-loop fader and one-knob DJ filter; re-pitch and halve while playing (swapped in on the next bar)
- [x] Set platter: every playing loop as its own ring, comets at each loop's own rate
- [x] Morph pairs with suggestions from the analogue matcher: fade, filter hand-over, swap
- [x] Automatic takes; offline, sample-exact re-render to 24-bit WAV
- [x] Basslines split off the kick by a beat-level repetition model (rolling and off-beat basses get their own ring)

## Next

- [ ] Pull a bassline's upper harmonics out of a pad in the same register (demo B's bass layer is ~0.4 vs. the true stem)
- [ ] "More" detail can produce two kick layers — merge them
- [ ] Tempo changes while the set plays (re-conform and re-anchor the grid on a bar)
- [ ] MIDI controller mapping for pads, faders and morphs
- [ ] Stream long takes to disk in chunks instead of rendering in memory
- [ ] Save a crate (IndexedDB) so a set survives a reload
- [ ] Tempo ramp in Hold modes for the bodies (currently a constant stretch)
- [ ] Echo-out exit (feedback delay tail) and a reverb wash
- [ ] Per-lane gain handles in the arranger (the model already has `gainDb`)
- [ ] Persist a session (IndexedDB) and restore it on reload
- [ ] Optional neural stem engine (e.g. an ONNX Demucs) as a "high quality" split mode
- [ ] Time signatures other than 4/4

## Tuning knobs

| Knob | Where | Effect |
|---|---|---|
| `DETAIL` presets | `src/dsp/separate.ts` | Drum band priors, upper tonal registers, rhythm-merge threshold, fold threshold per detail level. |
| `STREAM_PRESENCE` | `src/dsp/separate.ts` | Below this perceptual share a stream gets a single component. |
| Kick-body decay | `separate()` in `src/dsp/separate.ts` | Envelope time constant (0.16 s) the kick-body activation is pinned to. |
| Kick / bass split | `src/dsp/separate.ts` | `LOW_TONAL_HZ` 200 (which components are split), `REP_PHASES` 24 per beat, `REP_PERCENTILE` 0.25 across beats, `MIN_BASS_RAW` 2 % unweighted to keep a bassline, `BASS_REGISTER_HZ` 260 (pieces merged into one bass). |
| HPSS widths | `separate()` | `timeWidth` 19 frames, `freqWidth` 21 bins. |
| Tempo prior | `src/dsp/tempo.ts` | `PRIOR_BPM` 122, `PRIOR_OCT` 0.8, search 70–190 BPM. |
| Onset latency | `onsetCurves()` | 0.58 windows — calibrated on material with known onsets. |
| Limiter | `src/dsp/filters.ts` | −0.8 dBFS ceiling, 5 ms look-ahead, 120 ms release. |
| Filter sweep Q | `src/dsp/mixdown.ts` | `FILTER_Q` 1.1 — raise for a more resonant DJ-filter sound. |
| Set loudness | `src/app/liveSet.ts` | `TARGET_RMS` 0.15 per source loop, `MASTER_GAIN` 0.85 into the master limiter. |
| Morph curves | `src/app/liveEngine.ts` | `inCurve` / `outCurve` per style; filter hand-over sweeps 90 Hz → open (in) and 20 Hz → 3.5 kHz (out). |
| DJ filter range | `filterCutoffs()` in `src/app/liveEngine.ts` | Low-pass down to 150 Hz, high-pass up to 6 kHz, Q 1.1. |
