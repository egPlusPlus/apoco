import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ApiKey } from '../../src/main/key/apiKey.js';

const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';

describe('ApiKey', () => {
  it('trims, and keeps only sk-ant- keys', () => {
    expect(ApiKey.parse(`\t${KEY} \n`)?.last4).toBe('WXYZ');
    expect(ApiKey.parse('sk-proj-abc')).toBeUndefined();
    expect(ApiKey.parse('sk-ant-')).toBeUndefined();
    expect(ApiKey.parse('sk-ant-a b')).toBeUndefined();
    expect(ApiKey.parse(undefined)).toBeUndefined();
    expect(ApiKey.parse(['sk-ant-fake-123456'])).toBeUndefined();
  });

  it('does not show the key when logged, stringified, inspected or cloned', () => {
    const key = ApiKey.parse(KEY);
    expect(key).toBeDefined();
    const shown = [
      String(key),
      JSON.stringify(key),
      JSON.stringify({ key }),
      inspect(key),
      inspect({ nested: { key } }, { depth: 5, showHidden: true }),
      JSON.stringify(structuredClone(key)),
    ];
    for (const text of shown) {
      expect(text).not.toContain('sk-ant');
      expect(text).not.toContain('0123456789');
    }
    expect(Object.keys(key ?? {})).toEqual([]);
  });

  it('reveals the key only through reveal()', () => {
    expect(ApiKey.parse(` ${KEY} `)?.reveal()).toBe(KEY);
  });
});
