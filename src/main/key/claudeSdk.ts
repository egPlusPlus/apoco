import Anthropic from '@anthropic-ai/sdk';
import { ANTHROPIC_BASE_URL } from './anthropicVerifier.js';
import type { ApiKey } from './apiKey.js';

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ClaudeSdkOptions {
  /** Injected in tests so nothing reaches the network. */
  readonly fetch?: Fetch;
  /** The design's "SDK retries twice" by default; tests set 0. */
  readonly maxRetries?: number;
}

/**
 * The SDK client main's Claude calls go through. The key is passed explicitly, so neither
 * ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN nor an `ant` profile is ever read; the host is
 * fixed in code, so ANTHROPIC_BASE_URL can't redirect the key; SDK logging and the SDK's
 * own tracing are off (our span is claude.call, which carries no request content).
 */
export function createClaudeSdk(key: ApiKey, options: ClaudeSdkOptions = {}): Anthropic {
  return new Anthropic({
    apiKey: key.reveal(),
    baseURL: ANTHROPIC_BASE_URL,
    maxRetries: options.maxRetries ?? 2,
    logLevel: 'off',
    openTelemetry: false,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
}
