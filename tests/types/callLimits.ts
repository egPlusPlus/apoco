/**
 * bug-022: every Claude call states its max_tokens and its input cap, or it doesn't compile.
 * tsc checks this file (scripts/check); nothing runs it. Each @ts-expect-error must stay
 * needed: if CallInput ever lets a limit go unstated again, the directive is unused and tsc fails.
 */
import type { CallInput } from '../../src/main/claude/claudeClient.js';

const messages = [{ role: 'user' as const, content: 'hi' }];

export const bounded: CallInput = {
  system: 'system',
  messages,
  maxTokens: 1_024,
  maxInputChars: 10_000,
};

// @ts-expect-error -- no max_tokens: the reply would be unbounded.
export const noMaxTokens: CallInput = { system: 'system', messages, maxInputChars: 10_000 };

// @ts-expect-error -- no input cap: the request would be unbounded.
export const noInputCap: CallInput = { system: 'system', messages, maxTokens: 1_024 };

export const undefinedMaxTokens: CallInput = {
  system: 'system',
  messages,
  // @ts-expect-error -- a limit can't be stated as undefined either.
  maxTokens: undefined,
  maxInputChars: 10_000,
};
