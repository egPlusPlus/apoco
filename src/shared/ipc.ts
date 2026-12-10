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

/** The two local voice models: Whisper turns speech into text, Piper reads replies aloud. */
export const VoiceKindSchema = z.enum(['whisper', 'piper']);
export type VoiceKind = z.infer<typeof VoiceKindSchema>;

/**
 * A chosen model as the window sees it: the file's name, never its folder (paths hold the
 * user's name). Each run re-checks a stored model once, in the background:
 * - checking: that check (header, then a full hash) hasn't finished yet
 * - ok: it passed and the hash matches the one stored when it was added
 * - missing: the file, or a Piper voice's .onnx.json, is gone
 * - changed: it's there but no longer passes, or its bytes or sample rate differ
 */
export const VoiceModelSchema = z.strictObject({
  name: z.string().min(1),
  state: z.enum(['checking', 'ok', 'missing', 'changed']),
});
export type VoiceModel = z.infer<typeof VoiceModelSchema>;

/** Each kind is null until a model of that kind passes its checks. */
export const VoiceStatusSchema = z.strictObject({
  whisper: VoiceModelSchema.nullable(),
  piper: VoiceModelSchema.nullable(),
});
export type VoiceStatus = z.infer<typeof VoiceStatusSchema>;

/** Voice turns on only when both models are there and pass. */
export function voiceReady(status: VoiceStatus): boolean {
  return status.whisper?.state === 'ok' && status.piper?.state === 'ok';
}

/** voice:model:pick's payload. main opens the file dialog itself; the window never sends a path. */
export const VoicePickRequestSchema = z.strictObject({ kind: VoiceKindSchema });

/** Why a model was not added. In every case the earlier model of that kind is kept. */
export const VoiceModelErrorSchema = z.enum([
  'malformed', // the request itself was not valid
  'canceled', // the file dialog was closed without a choice
  'missing', // the file is not there
  'not-a-file', // a folder, device or pipe, not a regular file
  'truncated', // shorter than the format's header
  'wrong-format', // the first bytes are not GGML (Whisper) or ONNX (Piper)
  'config-missing', // a Piper voice without its .onnx.json beside it
  'config-invalid', // the .onnx.json is not a regular file, does not parse, or lacks what Piper needs
  'read-failed', // the file could not be read (permissions, I/O)
  'storage-failed', // checks passed but saving the choice failed
]);
export type VoiceModelError = z.infer<typeof VoiceModelErrorSchema>;

export const VoicePickResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), status: VoiceStatusSchema }),
  z.strictObject({ ok: z.literal(false), error: VoiceModelErrorSchema }),
]);
export type VoicePickResult = z.infer<typeof VoicePickResultSchema>;

export const channels = {
  health: 'app:health',
  keyStatus: 'key:status',
  keySet: 'key:set',
  voiceStatus: 'voice:status',
  voicePick: 'voice:model:pick',
} as const;

/** The API the preload script exposes as window.apoco. */
export interface ApocoBridge extends SessionBridge {
  health(): Promise<HealthReport>;
  keyStatus(): Promise<KeyStatus>;
  /** Sends the pasted key to main: the only time it crosses IPC. */
  setKey(key: string): Promise<KeySetResult>;
  voiceStatus(): Promise<VoiceStatus>;
  /** Asks main to open a file dialog for this kind of model, then check and save the choice. */
  pickVoiceModel(kind: VoiceKind): Promise<VoicePickResult>;
}
