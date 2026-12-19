import type { TrackAnalysis } from '../dsp/analysis';
import type { LayerData, SeparateInput, SplitInput } from '../dsp/separate';
import type { MixPlan, MixResult } from '../dsp/mixdown';
import type { DemoTrack } from '../dsp/demo';

/** Every operation the DSP workers expose: name → [argument, result]. */
export interface Methods {
  analyze: [{ mono: Float32Array; sampleRate: number }, TrackAnalysis];
  separate: [SeparateInput, LayerData[]];
  split: [SplitInput, LayerData[]];
  conformLoop: [{ channels: Float32Array[]; ratio: number; semitones: number }, Float32Array[]];
  conformLinear: [{ channels: Float32Array[]; ratio: number; semitones: number }, Float32Array[]];
  mixdown: [MixPlan, MixResult];
  demo: [{ which: 'A' | 'B'; sampleRate: number }, DemoTrack];
}

export type Method = keyof Methods;

export interface Request<M extends Method = Method> {
  id: number;
  method: M;
  args: Methods[M][0];
}

export type Response =
  | { id: number; type: 'progress'; fraction: number; stage: string }
  | { id: number; type: 'result'; value: unknown }
  | { id: number; type: 'error'; message: string };

/** Collect the ArrayBuffers behind every typed array in a value, for zero-copy transfer. */
export function transferables(value: unknown, out = new Set<ArrayBuffer>()): ArrayBuffer[] {
  if (ArrayBuffer.isView(value)) {
    if (value.buffer instanceof ArrayBuffer && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength) out.add(value.buffer);
  } else if (Array.isArray(value)) {
    for (const v of value) transferables(v, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) transferables(v, out);
  }
  return [...out];
}
