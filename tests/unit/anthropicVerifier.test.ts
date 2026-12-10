import { describe, expect, it } from 'vitest';
import { ApiKey } from '../../src/main/key/apiKey.js';
import { ANTHROPIC_BASE_URL, AnthropicKeyVerifier } from '../../src/main/key/anthropicVerifier.js';

// A fake fetch stands in for the network: these tests never reach Anthropic.
const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';

interface Seen {
  url: string;
  method: string;
  auth: string | null;
}

function fakeFetch(respond: () => Response | Promise<Response>, seen: Seen[] = []) {
  return (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    seen.push({
      url: req.url,
      method: req.method,
      auth: req.headers.get('x-api-key') ?? req.headers.get('authorization'),
    });
    return Promise.resolve(respond());
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const key = (): ApiKey => {
  const k = ApiKey.parse(KEY);
  if (k === undefined) throw new Error('fixture key should parse');
  return k;
};

describe('AnthropicKeyVerifier', () => {
  it('calls GET /v1/models on the fixed base URL with the key, once', async () => {
    const seen: Seen[] = [];
    const verifier = new AnthropicKeyVerifier(
      fakeFetch(
        () => json(200, { data: [], has_more: false, first_id: null, last_id: null }),
        seen,
      ),
    );
    expect(await verifier.verify(key())).toBe('ok');
    expect(ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe('GET');
    expect(seen[0]?.url.startsWith('https://api.anthropic.com/v1/models')).toBe(true);
    expect([KEY, `Bearer ${KEY}`]).toContain(seen[0]?.auth);
  });

  it('maps 401 to rejected without retrying', async () => {
    const seen: Seen[] = [];
    const verifier = new AnthropicKeyVerifier(
      fakeFetch(
        () =>
          json(401, {
            type: 'error',
            error: { type: 'authentication_error', message: 'invalid x-api-key' },
          }),
        seen,
      ),
    );
    expect(await verifier.verify(key())).toBe('rejected');
    expect(seen).toHaveLength(1);
  });

  it('maps a network failure to unreachable without retrying', async () => {
    let calls = 0;
    const verifier = new AnthropicKeyVerifier(() => {
      calls += 1;
      return Promise.reject(new TypeError('fetch failed'));
    });
    expect(await verifier.verify(key())).toBe('unreachable');
    expect(calls).toBe(1);
  });

  it.each([403, 429, 500, 529])('maps HTTP %i to failed', async (status) => {
    const verifier = new AnthropicKeyVerifier(
      fakeFetch(() => json(status, { type: 'error', error: { type: 'x', message: 'x' } })),
    );
    expect(await verifier.verify(key())).toBe('failed');
  });
});
