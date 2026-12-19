// Web Audio plumbing: one shared context, a master bus with a safety limiter,
// and "transport focus" so only one thing plays at a time (deck A's loop,
// deck B's loop, or the rendered transition).

let ctx: AudioContext | null = null;
let masterBus: GainNode | null = null;

/**
 * The master bus: a gain into a fast, hard-kneed compressor acting as a safety
 * limiter. Built the same way for the live context and for offline renders, so
 * an exported set sounds exactly like what was heard.
 */
export function buildMaster(c: BaseAudioContext, dest: AudioNode): GainNode {
  const comp = c.createDynamicsCompressor();
  comp.threshold.value = -1;
  comp.knee.value = 0;
  comp.ratio.value = 20;
  comp.attack.value = 0.002;
  comp.release.value = 0.12;
  const bus = c.createGain();
  bus.connect(comp);
  comp.connect(dest);
  return bus;
}

export function audio(): AudioContext {
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    masterBus = buildMaster(ctx, ctx.destination);
  }
  return ctx;
}

export function master(): GainNode {
  audio();
  return masterBus!;
}

export async function resume(): Promise<void> {
  const c = audio();
  if (c.state !== 'running') await c.resume();
}

export async function decodeFile(file: File): Promise<AudioBuffer> {
  return audio().decodeAudioData(await file.arrayBuffer());
}

export function toBuffer(channels: Float32Array[], sampleRate: number): AudioBuffer {
  const len = Math.max(1, channels[0]?.length ?? 1);
  const buf = audio().createBuffer(Math.max(1, channels.length), len, sampleRate);
  channels.forEach((ch, c) => buf.copyToChannel(ch as Float32Array<ArrayBuffer>, c));
  return buf;
}

export function channelsOf(buf: AudioBuffer): Float32Array[] {
  return Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
}

// --- Transport focus --------------------------------------------------------

export interface Playable {
  stop(): void;
  toggle(): void;
}

let focused: Playable | null = null;
let lastUsed: Playable | null = null;

/** Called by a player as it starts: stops whatever else was playing. */
export function claim(p: Playable): void {
  if (focused && focused !== p) focused.stop();
  focused = p;
  lastUsed = p;
}

export function release(p: Playable): void {
  if (focused === p) focused = null;
}

/** Space bar: toggle whatever played last. */
export function toggleLast(): boolean {
  if (!lastUsed) return false;
  lastUsed.toggle();
  return true;
}

export function markUsed(p: Playable): void {
  lastUsed = p;
}
