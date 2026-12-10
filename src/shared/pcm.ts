/**
 * The mic's audio on its way to main (architecture "Voice"): float samples from the
 * AudioWorklet, at the AudioContext's rate, become 16 kHz mono Int16 in 100 ms chunks.
 */

const TARGET_RATE = 16_000;
/** 100 ms at 16 kHz: small enough to feel live, few enough to keep IPC quiet. */
export const CHUNK_SAMPLES = 1_600;

/** -1..1 floats to 16-bit samples, clamped; NaN is silence. */
export function floatToInt16(input: Float32Array): Int16Array {
  return Int16Array.from(input, (x) => {
    const s = Number.isNaN(x) ? 0 : Math.max(-1, Math.min(1, x));
    return Math.round(s < 0 ? s * 32_768 : s * 32_767);
  });
}

/**
 * Downsamples to 16 kHz by averaging the input samples that fall in each output sample's
 * span: a box filter, which also damps what 16 kHz can't hold. Keeps its place across pieces.
 */
export class Resampler {
  private readonly ratio: number;
  private next: number;
  private seen = 0;
  private sum = 0;
  private count = 0;

  constructor(inputRate: number) {
    if (inputRate < TARGET_RATE) throw new Error('input rate below 16 kHz');
    this.ratio = inputRate / TARGET_RATE;
    this.next = this.ratio;
  }

  push(input: Float32Array): Float32Array {
    const out: number[] = [];
    for (const x of input) {
      this.sum += x;
      this.count += 1;
      this.seen += 1;
      if (this.seen >= this.next - 1e-9) {
        out.push(this.sum / this.count);
        this.sum = 0;
        this.count = 0;
        this.next += this.ratio;
      }
    }
    return Float32Array.from(out);
  }
}

/** Resamples, converts and cuts audio into CHUNK_SAMPLES chunks of little-endian bytes. */
export class PcmChunker {
  private readonly resampler: Resampler;
  private pending: number[] = [];

  constructor(inputRate: number) {
    this.resampler = new Resampler(inputRate);
  }

  /** The whole chunks this piece completed. */
  push(input: Float32Array): Uint8Array<ArrayBuffer>[] {
    for (const s of floatToInt16(this.resampler.push(input))) this.pending.push(s);
    const out: Uint8Array<ArrayBuffer>[] = [];
    while (this.pending.length >= CHUNK_SAMPLES)
      out.push(bytes(this.pending.splice(0, CHUNK_SAMPLES)));
    return out;
  }

  /** Whatever is left, as a last, shorter chunk. */
  flush(): Uint8Array<ArrayBuffer> | undefined {
    if (this.pending.length === 0) return undefined;
    return bytes(this.pending.splice(0));
  }
}

function bytes(samples: readonly number[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  samples.forEach((s, i) => {
    view.setInt16(i * 2, s, true);
  });
  return out;
}
