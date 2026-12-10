import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/shared/env.js';
import { AnthropicKeyVerifier } from '../../src/main/key/anthropicVerifier.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import { selectVerifier } from '../../src/main/key/selectVerifier.js';

const key = ApiKey.parse('sk-ant-fake-0123456789-WXYZ');

describe('selectVerifier', () => {
  it('uses the scripted test verifier only in ci and only when the app is not packaged', async () => {
    const env = parseEnv({ APOCO_ENV: 'ci', APOCO_TEST_KEY_VERIFIER: 'reject' });
    const verifier = selectVerifier(env, { isPackaged: false });
    expect(verifier).not.toBeInstanceOf(AnthropicKeyVerifier);
    if (key === undefined) throw new Error('fixture key should parse');
    expect(await verifier.verify(key)).toBe('rejected');
  });

  it.each([
    ['packaged ci build', 'ci', true],
    ['dev', 'dev', false],
    ['prod', 'prod', false],
    ['packaged prod', 'prod', true],
  ] as const)('ignores the switch in a %s and talks to Anthropic', (_n, appEnv, isPackaged) => {
    const env = parseEnv({ APOCO_ENV: appEnv, APOCO_TEST_KEY_VERIFIER: 'accept' });
    expect(selectVerifier(env, { isPackaged })).toBeInstanceOf(AnthropicKeyVerifier);
  });

  it('uses Anthropic in ci when the switch is unset', () => {
    expect(selectVerifier(parseEnv({ APOCO_ENV: 'ci' }), { isPackaged: false })).toBeInstanceOf(
      AnthropicKeyVerifier,
    );
  });

  it('rejects an unknown switch value', () => {
    expect(() => parseEnv({ APOCO_TEST_KEY_VERIFIER: 'yes' })).toThrow();
  });
});
