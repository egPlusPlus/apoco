// Synthesized 16 kHz mono Int16 audio for voice tests. No recording is ever used.

export const RATE = 16_000;

/** A sine at this fraction of full scale; loud enough to count as speech above 0.01. */
export function tone(ms: number, amplitude = 0.3, hz = 220): Int16Array {
  const n = Math.round((ms * RATE) / 1000);
  return Int16Array.from({ length: n }, (_, i) =>
    Math.round(Math.sin((2 * Math.PI * hz * i) / RATE) * amplitude * 32767),
  );
}

export function silence(ms: number): Int16Array {
  return new Int16Array(Math.round((ms * RATE) / 1000));
}

export function concat(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Splits samples into chunks of `size` samples (the last may be shorter). */
export function chunks(samples: Int16Array, size: number): Int16Array[] {
  const out: Int16Array[] = [];
  for (let at = 0; at < samples.length; at += size) out.push(samples.subarray(at, at + size));
  return out;
}

/** The little-endian bytes IPC carries. */
export function bytes(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  samples.forEach((s, i) => {
    view.setInt16(i * 2, s, true);
  });
  return out;
}
