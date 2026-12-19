/** Sum multi-channel parts sample-wise; a mono part folds into every output channel. */
export function mixChannels(parts: Float32Array[][]): Float32Array[] {
  const C = Math.max(1, ...parts.map((p) => p.length));
  const n = Math.max(0, ...parts.map((p) => p[0]?.length ?? 0));
  return Array.from({ length: C }, (_, c) => {
    const out = new Float32Array(n);
    for (const p of parts) {
      const ch = p[Math.min(c, p.length - 1)];
      if (ch) for (let i = 0; i < ch.length; i++) out[i] += ch[i];
    }
    return out;
  });
}

export const dbToGain = (db: number) => Math.pow(10, db / 20);
export const gainToDb = (g: number) => 20 * Math.log10(Math.max(1e-9, g));

export function formatTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}
