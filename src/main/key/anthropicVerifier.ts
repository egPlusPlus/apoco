import Anthropic, { APIConnectionError, APIError, AuthenticationError } from '@anthropic-ai/sdk';
import type { ApiKey } from './apiKey.js';
import type { KeyVerifier, VerifyOutcome } from './keyStore.js';

/** Fixed in code: the key is only ever sent here, never to a host from the environment. */
export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Checks a key with models.list(), which costs no tokens. */
export class AnthropicKeyVerifier implements KeyVerifier {
  /** fetch is injectable so tests never touch the network. */
  constructor(private readonly fetchImpl: Fetch = globalThis.fetch) {}

  async verify(key: ApiKey): Promise<VerifyOutcome> {
    const client = new Anthropic({
      apiKey: key.reveal(),
      baseURL: ANTHROPIC_BASE_URL,
      fetch: this.fetchImpl,
      maxRetries: 0,
      timeout: 15_000,
      logLevel: 'off',
      openTelemetry: false,
    });
    try {
      await client.models.list({ limit: 1 });
      return 'ok';
    } catch (error: unknown) {
      if (error instanceof AuthenticationError) return 'rejected';
      if (error instanceof APIConnectionError) return 'unreachable';
      if (error instanceof APIError) return 'failed';
      return 'failed';
    }
  }
}
