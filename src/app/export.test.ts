import { describe, it, expect } from 'vitest';
import { encodeWav, crc32, zip } from './export';

describe('wav', () => {
  it('writes a valid 24-bit stereo header and samples', () => {
    const wav = encodeWav([Float32Array.from([0, 0.5, -1]), Float32Array.from([1, -0.5, 0])], 48000, 24);
    const v = new DataView(wav.buffer);
    const str = (o: number, n: number) => String.fromCharCode(...wav.slice(o, o + n));
    expect(str(0, 4)).toBe('RIFF');
    expect(str(8, 4)).toBe('WAVE');
    expect(v.getUint16(22, true)).toBe(2);
    expect(v.getUint32(24, true)).toBe(48000);
    expect(v.getUint16(34, true)).toBe(24);
    expect(v.getUint32(40, true)).toBe(3 * 2 * 3);
    expect(wav.length).toBe(44 + 18);
    // Right channel, first frame: +1.0 → 0x7FFFFF (±1 LSB of dither).
    const s = wav[47] | (wav[48] << 8) | (wav[49] << 16);
    expect(Math.abs(s - 0x7fffff)).toBeLessThanOrEqual(1);
  });
});

describe('zip', () => {
  it('computes the standard CRC-32', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
  it('lays out local headers, central directory and end record', () => {
    const data = new TextEncoder().encode('hello');
    const z = zip([{ name: 'a.txt', data }, { name: 'b.txt', data }]);
    const v = new DataView(z.buffer);
    expect(v.getUint32(0, true)).toBe(0x04034b50);
    const end = z.length - 22;
    expect(v.getUint32(end, true)).toBe(0x06054b50);
    expect(v.getUint16(end + 10, true)).toBe(2);
    const cdOffset = v.getUint32(end + 16, true);
    expect(v.getUint32(cdOffset, true)).toBe(0x02014b50);
  });
});
