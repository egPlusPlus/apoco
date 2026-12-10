import { z } from 'zod';
import type { SessionBridge } from './sessionIpc.js';

/** Every channel the window may use. main validates each payload with these schemas. */
export const HealthReportSchema = z.object({
  db: z.enum(['ok', 'error']),
  schemaVersion: z.number().int().nonnegative(),
  version: z.string(),
});
export type HealthReport = z.infer<typeof HealthReportSchema>;

/**
 * All the window ever learns about the Claude API key. Strict, so a stray field (the key, say)
 * fails the parse in main instead of crossing IPC.
 */
export const KeyStatusSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('missing') }),
  z.strictObject({ state: z.enum(['ok', 'invalid']), last4: z.string().length(4) }),
]);
export type KeyStatus = z.infer<typeof KeyStatusSchema>;

/** The longest text key:set accepts. Real keys are about 108 characters. */
export const MAX_KEY_INPUT = 512;

/** key:set's payload: the pasted text, sent once. main trims and checks it. */
export const KeySetRequestSchema = z.string().max(MAX_KEY_INPUT);

/** Why a save did not happen. In every case nothing was written. */
export const KeySaveErrorSchema = z.enum([
  'malformed', // not an sk-ant- key; Anthropic was not asked
  'rejected', // Anthropic answered 401
  'unreachable', // no answer from Anthropic
  'failed', // Anthropic answered with some other error
  'encryption-unavailable', // the OS can't encrypt it, and there is no plaintext fallback
  'storage-failed', // encrypting or writing it failed; any earlier key is untouched
]);
export type KeySaveError = z.infer<typeof KeySaveErrorSchema>;

export const KeySetResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), status: KeyStatusSchema }),
  z.strictObject({ ok: z.literal(false), error: KeySaveErrorSchema }),
]);
export type KeySetResult = z.infer<typeof KeySetResultSchema>;

export const channels = {
  health: 'app:health',
  keyStatus: 'key:status',
  keySet: 'key:set',
} as const;

/** The API the preload script exposes as window.apoco. */
export interface ApocoBridge extends SessionBridge {
  health(): Promise<HealthReport>;
  keyStatus(): Promise<KeyStatus>;
  /** Sends the pasted key to main: the only time it crosses IPC. */
  setKey(key: string): Promise<KeySetResult>;
}
