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

## Next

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
| HPSS widths | `separate()` | `timeWidth` 19 frames, `freqWidth` 21 bins. |
| Tempo prior | `src/dsp/tempo.ts` | `PRIOR_BPM` 122, `PRIOR_OCT` 0.8, search 70–190 BPM. |
| Onset latency | `onsetCurves()` | 0.58 windows — calibrated on material with known onsets. |
| Limiter | `src/dsp/filters.ts` | −0.8 dBFS ceiling, 5 ms look-ahead, 120 ms release. |
| Filter sweep Q | `src/dsp/mixdown.ts` | `FILTER_Q` 1.1 — raise for a more resonant DJ-filter sound. |
