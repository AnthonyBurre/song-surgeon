// A small pool of DSP workers. Jobs go to the least-busy worker, so both decks
// analyse in parallel and a transition's layer conforms fan out across cores.

import type { Method, Methods, Request, Response } from './protocol';

export type ProgressFn = (fraction: number, stage: string) => void;

interface Job {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  onProgress?: ProgressFn;
  worker: Slot;
}

interface Slot {
  worker: Worker;
  busy: number;
}

class Pool {
  private slots: Slot[] = [];
  private jobs = new Map<number, Job>();
  private nextId = 1;

  constructor(size: number) {
    for (let i = 0; i < size; i++) {
      const worker = new Worker(new URL('./dsp.worker.ts', import.meta.url), { type: 'module' });
      const slot: Slot = { worker, busy: 0 };
      worker.onmessage = (e: MessageEvent<Response>) => this.onMessage(e.data);
      worker.onerror = (e) => console.error('DSP worker error', e);
      this.slots.push(slot);
    }
  }

  private onMessage(msg: Response): void {
    const job = this.jobs.get(msg.id);
    if (!job) return;
    if (msg.type === 'progress') {
      job.onProgress?.(msg.fraction, msg.stage);
      return;
    }
    this.jobs.delete(msg.id);
    job.worker.busy--;
    if (msg.type === 'result') job.resolve(msg.value);
    else job.reject(new Error(msg.message));
  }

  /**
   * Run `method` on a worker. Typed arrays in `args` are copied (structured
   * clone) unless listed in `transfer`, which hands them over without a copy.
   */
  run<M extends Method>(method: M, args: Methods[M][0], opts: { onProgress?: ProgressFn; transfer?: Transferable[] } = {}): Promise<Methods[M][1]> {
    const slot = this.slots.reduce((a, b) => (b.busy < a.busy ? b : a));
    const id = this.nextId++;
    slot.busy++;
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress: opts.onProgress, worker: slot });
      const req: Request<M> = { id, method, args };
      slot.worker.postMessage(req, opts.transfer ?? []);
    });
  }
}

const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
export const pool = new Pool(Math.max(2, Math.min(6, cores - 1)));
