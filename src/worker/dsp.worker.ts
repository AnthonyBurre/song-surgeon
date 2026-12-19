/// <reference lib="webworker" />
import { analyzeTrack } from '../dsp/analysis';
import { separate, splitLayer } from '../dsp/separate';
import { conformLoop, conformLinear } from '../dsp/conform';
import { mixdown } from '../dsp/mixdown';
import { demoA, demoB } from '../dsp/demo';
import { transferables, type Request, type Response } from './protocol';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (e: MessageEvent<Request>) => {
  const { id, method, args } = e.data;
  let last = 0;
  const progress = (fraction: number, stage: string) => {
    const now = performance.now();
    if (now - last < 40 && fraction < 1) return; // ~25 updates/s is plenty
    last = now;
    ctx.postMessage({ id, type: 'progress', fraction, stage } satisfies Response);
  };
  try {
    let value: unknown;
    switch (method) {
      case 'analyze': {
        const a = args as Request<'analyze'>['args'];
        value = analyzeTrack(a.mono, a.sampleRate, progress);
        break;
      }
      case 'separate':
        value = separate(args as Request<'separate'>['args'], progress);
        break;
      case 'split':
        value = splitLayer(args as Request<'split'>['args'], progress);
        break;
      case 'conformLoop': {
        const a = args as Request<'conformLoop'>['args'];
        value = conformLoop(a.channels, a.ratio, a.semitones);
        break;
      }
      case 'conformLinear': {
        const a = args as Request<'conformLinear'>['args'];
        value = conformLinear(a.channels, a.ratio, a.semitones);
        break;
      }
      case 'mixdown':
        value = mixdown(args as Request<'mixdown'>['args']);
        break;
      case 'demo': {
        const a = args as Request<'demo'>['args'];
        value = a.which === 'A' ? demoA(a.sampleRate) : demoB(a.sampleRate);
        break;
      }
      default:
        throw new Error(`Unknown method ${String(method)}`);
    }
    ctx.postMessage({ id, type: 'result', value } satisfies Response, transferables(value));
  } catch (err) {
    ctx.postMessage({ id, type: 'error', message: err instanceof Error ? err.message : String(err) } satisfies Response);
  }
};
