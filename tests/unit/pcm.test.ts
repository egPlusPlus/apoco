import { describe, expect, it } from 'vitest';
import { CHUNK_SAMPLES, PcmChunker, Resampler, floatToInt16 } from '../../src/shared/pcm.js';

function sine(rate: number, seconds: number, hz: number, amplitude = 0.5): Float32Array {
  return Float32Array.from(
    { length: Math.round(rate * seconds) },
    (_, i) => Math.sin((2 * Math.PI * hz * i) / rate) * amplitude,
  );
}

/** Splits into pieces of the sizes given, cycling, like an audio thread's render quanta. */
function pieces(samples: Float32Array, sizes: number[]): Float32Array[] {
  const out: Float32Array[] = [];
  let at = 0;
  for (let i = 0; at < samples.length; i++) {
    const n = sizes[i % sizes.length] ?? 128;
    out.push(samples.subarray(at, at + n));
    at += n;
  }
  return out;
}

function crossings(samples: readonly number[]): number {
  let n = 0;
  for (let i = 1; i < samples.length; i++)
    if ((samples.at(i - 1) ?? 0) < 0 !== (samples.at(i) ?? 0) < 0) n += 1;
  return n;
}

const int16 = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.byteLength / 2 }, (_, i) => view.getInt16(i * 2, true));
};

describe('floatToInt16', () => {
  it('maps -1..1 onto the full 16-bit range and clamps beyond it', () => {
    expect(
      Array.from(floatToInt16(Float32Array.from([0, 1, -1, 0.5, -0.5, 2, -2, Number.NaN]))),
    ).toEqual([0, 32767, -32768, 16384, -16384, 32767, -32768, 0]);
  });
});

describe('Resampler', () => {
  it('passes 16 kHz through unchanged', () => {
    const r = new Resampler(16_000);
    const input = sine(16_000, 0.01, 440);
    expect(Array.from(r.push(input))).toEqual(Array.from(input));
  });

  it.each([48_000, 44_100, 22_050])(
    'turns %i Hz into 16 kHz: the right length and pitch, whatever the piece sizes',
    (rate) => {
      const input = sine(rate, 1, 440);
      const r = new Resampler(rate);
      const out = pieces(input, [128, 7, 1, 300]).flatMap((p) => Array.from(r.push(p)));
      expect(Math.abs(out.length - 16_000)).toBeLessThanOrEqual(1);
      // 440 Hz crosses zero 880 times a second, at any rate.
      expect(Math.abs(crossings(out) - 880)).toBeLessThanOrEqual(2);
      // Averaging never adds energy, and keeps a 440 Hz tone nearly whole.
      const peak = Math.max(...out.map(Math.abs));
      expect(peak).toBeLessThanOrEqual(0.5);
      expect(peak).toBeGreaterThan(0.45);
    },
  );

  it('averages away what 16 kHz cannot hold (a 12 kHz tone from 48 kHz)', () => {
    const out = new Resampler(48_000).push(sine(48_000, 0.1, 12_000));
    expect(Math.max(...Array.from(out).map(Math.abs))).toBeLessThan(0.2);
  });

  it('refuses a rate below 16 kHz', () => {
    expect(() => new Resampler(8_000)).toThrow('below 16 kHz');
  });
});

describe('PcmChunker', () => {
  it('sends 100 ms chunks of little-endian Int16 at 16 kHz, and the rest on flush', () => {
    expect(CHUNK_SAMPLES).toBe(1_600);
    const c = new PcmChunker(48_000);
    const sent = pieces(sine(48_000, 0.25, 440), [128]).flatMap((p) => c.push(p));
    expect(sent.map((b) => b.byteLength)).toEqual([3_200, 3_200]);
    const rest = c.flush();
    expect(rest?.byteLength).toBe(1_600);
    expect(c.flush()).toBeUndefined();
    const all = [...sent, rest].flatMap((b) => (b === undefined ? [] : int16(b)));
    expect(all).toHaveLength(4_000);
    expect(Math.max(...all)).toBeLessThanOrEqual(16_384);
    expect(Math.max(...all)).toBeGreaterThan(15_000);
  });

  it('every chunk owns its bytes', () => {
    const c = new PcmChunker(16_000);
    const [a, b] = c.push(new Float32Array(3_200).fill(0.25));
    expect(a?.buffer).not.toBe(b?.buffer);
    expect(a?.byteOffset).toBe(0);
    expect(a?.buffer.byteLength).toBe(3_200);
  });
});
