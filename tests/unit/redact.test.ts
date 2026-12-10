import { describe, expect, it } from 'vitest';
import { REDACTED, redactText } from '../../src/main/log/redact.js';

// Built from pieces so no fixture looks like a real key to secret scanners.
const PREFIX = 'sk-' + 'ant-';
const fakeKey = (tail: string): string => PREFIX + 'test-' + tail + '-' + 'x'.repeat(20);

describe('redactText', () => {
  it('replaces anything matching sk-ant-[\\w-]+', () => {
    expect(redactText(`key ${fakeKey('a')} here`)).toBe(`key ${REDACTED} here`);
    expect(redactText(`${fakeKey('a')},${fakeKey('b_C')}`)).toBe(`${REDACTED},${REDACTED}`);
  });

  it('replaces a Bearer token whatever it looks like', () => {
    expect(redactText('Authorization: Bearer abc.DEF-123_x/y+z=')).toBe(
      `Authorization: Bearer ${REDACTED}`,
    );
    expect(redactText(`authorization: bearer ${fakeKey('h')}`)).toBe(
      `authorization: bearer ${REDACTED}`,
    );
  });

  it('replaces x-api-key header values in header and JSON shapes', () => {
    expect(redactText('x-api-key: opaque-value-1')).toBe(`x-api-key: ${REDACTED}`);
    expect(redactText('{"X-Api-Key":"opaque-value-2","n":1}')).toBe(
      `{"X-Api-Key":"${REDACTED}","n":1}`,
    );
  });

  it('leaves ordinary text alone', () => {
    expect(redactText('sk-ant- alone, sk-other, bearer')).toBe('sk-ant- alone, sk-other, bearer');
  });

  it('never lets a key survive, whatever surrounds it', () => {
    const glue = ['', ' ', '"', "'", ':', '=', '\n', '(', '[', ',', 'Bearer ', 'x-api-key: '];
    const tails = ['a', 'A_b-C', '0'.repeat(40), 'z-'.repeat(30)];
    for (const before of glue) {
      for (const after of glue) {
        for (const tail of tails) {
          const key = fakeKey(tail);
          const out = redactText(`${before}${key}${after}`);
          expect(out).not.toContain(PREFIX);
          expect(out).not.toContain('x'.repeat(20));
        }
      }
    }
  });
});
