import {
  APIConnectionError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  InternalServerError,
  PermissionDeniedError,
  RateLimitError,
} from '@anthropic-ai/sdk';
import type { ErrorType } from '@anthropic-ai/sdk/resources/shared';

/**
 * Why a Claude call didn't produce a usable reply (architecture: "When a call fails").
 * Closed: callers switch on kind, and the compiler checks they handle every case.
 */
export type ClaudeError =
  /** 401: the key was revoked or is wrong. The client has already called onKeyRejected. */
  | { readonly kind: 'auth' }
  /** 403: the key can't use the model. */
  | { readonly kind: 'permission' }
  /** 429 after the SDK's retries. retryAfterSeconds comes from the retry-after header. */
  | { readonly kind: 'rate_limit'; readonly retryAfterSeconds: number | undefined }
  /** 5xx or 529 after the SDK's retries: Anthropic is overloaded or down. */
  | { readonly kind: 'overloaded' }
  /** No connection (offline, DNS, timeout). */
  | { readonly kind: 'connection' }
  /** A safety classifier declined, and the server-side fallback declined too (or had none). */
  | { readonly kind: 'refusal'; readonly category: string | null }
  /** The reply hit max_tokens. partialText is what arrived, for a follow-up to continue. */
  | { readonly kind: 'max_tokens'; readonly partialText: string }
  /** The conversation no longer fits the model's context window. */
  | { readonly kind: 'context_window' }
  /** The input was over the call's maxInputChars, so it was never sent (bug-022). */
  | { readonly kind: 'input_too_large' }
  /** maxTokens or maxInputChars wasn't a positive integer, so nothing was sent: a bug. */
  | { readonly kind: 'invalid_limits' }
  /** Any other stop_reason (tool_use, pause_turn, compaction): this layer sends no tools. */
  | { readonly kind: 'unexpected_stop'; readonly stopReason: string | null }
  /** A structured reply that isn't JSON or doesn't match the caller's schema. */
  | { readonly kind: 'parse' }
  /** The caller's AbortSignal fired. */
  | { readonly kind: 'aborted' }
  /** Any other 4xx (status null when it arrived mid-stream): a bug, not something retrying fixes. */
  | { readonly kind: 'invalid_request'; readonly status: number | null }
  /** Anything else thrown. */
  | { readonly kind: 'unknown' };

/** agent_runs.error for a structured reply that isn't JSON or fails its schema. */
export const PARSE_ERROR_NAME = 'StructuredOutputParseError';

/** Maps what the SDK threw to a ClaudeError. Order matters: subclasses before their parents. */
export function classifyThrown(error: unknown): ClaudeError {
  if (error instanceof APIUserAbortError) return { kind: 'aborted' };
  if (error instanceof APIConnectionError) return { kind: 'connection' };
  if (error instanceof AuthenticationError) return { kind: 'auth' };
  if (error instanceof PermissionDeniedError) return { kind: 'permission' };
  if (error instanceof RateLimitError)
    return { kind: 'rate_limit', retryAfterSeconds: retryAfterSeconds(error.headers) };
  if (error instanceof InternalServerError) return { kind: 'overloaded' };
  if (error instanceof APIError) {
    if (typeof error.status === 'number') {
      if (error.status >= 500) return { kind: 'overloaded' };
      return { kind: 'invalid_request', status: error.status };
    }
    // A mid-stream SSE `event: error` arrives after a 200, so there is no status: map its type.
    return classifyStreamError(
      error.type,
      error.headers instanceof Headers ? error.headers : undefined,
    );
  }
  return { kind: 'unknown' };
}

function classifyStreamError(type: ErrorType | null, headers: Headers | undefined): ClaudeError {
  switch (type) {
    case 'overloaded_error':
    case 'api_error':
    case 'timeout_error':
      return { kind: 'overloaded' };
    case 'rate_limit_error':
      return { kind: 'rate_limit', retryAfterSeconds: retryAfterSeconds(headers) };
    case 'authentication_error':
      return { kind: 'auth' };
    case 'permission_error':
    case 'billing_error':
      return { kind: 'permission' };
    case 'invalid_request_error':
    case 'not_found_error':
    case 'conflict_error':
    case 'memory_precondition_failed_error':
    case 'memory_path_conflict_error':
      return { kind: 'invalid_request', status: null };
    case null:
      return { kind: 'unknown' };
    // The API can send a type newer than the SDK's ErrorType; never fall through to undefined.
    default:
      return { kind: 'unknown' };
  }
}

/**
 * The class name of what was thrown, for agent_runs.error. Only a name: never the message,
 * which can echo request content.
 */
export function errorClassName(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError';
  const name = error.constructor.name;
  return /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(name) ? name : 'UnknownError';
}

/** retry-after in seconds (integer or HTTP date), or retry-after-ms; undefined if absent. */
export function retryAfterSeconds(
  headers: Headers | undefined,
  now = Date.now(),
): number | undefined {
  if (headers === undefined) return undefined;
  const ms = headers.get('retry-after-ms');
  if (ms !== null) {
    const value = Number(ms);
    if (Number.isFinite(value) && value >= 0) return Math.ceil(value / 1000);
  }
  const raw = headers.get('retry-after');
  if (raw === null) return undefined;
  const seconds = Number(raw);
  if (raw.trim() !== '' && Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const date = Date.parse(raw);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - now) / 1000));
}
