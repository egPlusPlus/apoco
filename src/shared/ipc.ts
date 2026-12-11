import { z } from 'zod';
// The one relative value import a shared file has: the generated list of feature contracts
// (scripts/ipc-registry.mjs). No extension, which Turbopack resolves and tsc allows here.
import { ipcContracts } from '../generated/ipcContracts';

/**
 * The payload schemas the health, key and voice features share with the window (their channels
 * are in healthIpc.ts, keyIpc.ts and voiceIpc.ts), and the IPC contract every feature module's
 * channels make up. main validates each payload with these schemas.
 */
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

/** The longest text setKey's channel accepts. Real keys are about 108 characters. */
export const MAX_KEY_INPUT = 512;

/** setKey's payload: the pasted text, sent once. main trims and checks it. */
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

/** pickVoiceModel's payload. main opens the file dialog itself; the window never sends a path. */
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
/** The key status, test and remove channels carry nothing; anything else is refused. */
export const NoPayloadSchema = z.undefined();

/** Why a test of the saved key did not pass. 'rejected' and 'unreadable' make the state invalid. */
export const KeyTestErrorSchema = z.enum([
  'missing', // no key is saved; Anthropic was not asked
  'unreadable', // the saved key could not be decrypted on this Mac (now invalid); Anthropic was not asked
  'encryption-unavailable', // the OS can't decrypt right now (locked Keychain, say); tried again later
  'rejected', // Anthropic answered 401: the key is now invalid
  'unreachable', // no answer from Anthropic
  'failed', // Anthropic answered with some other error
]);
export type KeyTestError = z.infer<typeof KeyTestErrorSchema>;

/** Every result carries the status after the test, so the window can show or drop the gate. */
export const KeyTestResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), status: KeyStatusSchema }),
  z.strictObject({ ok: z.literal(false), error: KeyTestErrorSchema, status: KeyStatusSchema }),
]);
export type KeyTestResult = z.infer<typeof KeyTestResultSchema>;

/**
 * A removal either worked (missing) or failed with the status as it now stands: still ok if
 * nothing was deleted, missing if the file went but the database didn't follow.
 */
export const KeyRemoveResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), status: z.strictObject({ state: z.literal('missing') }) }),
  z.strictObject({
    ok: z.literal(false),
    error: z.literal('storage-failed'),
    status: KeyStatusSchema,
  }),
]);
export type KeyRemoveResult = z.infer<typeof KeyRemoveResultSchema>;

/**
 * A feature module's channels (src/shared/<feature>Ipc.ts exports one as ipcContract), found by
 * scripts/ipc-registry.mjs. Its main module exports ipcFeature, which registers them, and its
 * preload module exports ipcPreload, its part of window.apoco (declared there by augmenting
 * ApocoBridge).
 */
export interface IpcContract {
  /** What scripts/check-ipc-registry is given to check this feature. */
  readonly feature: string;
  readonly invoke: readonly string[];
  readonly sync: readonly string[];
  readonly events: readonly string[];
}

/**
 * The whole IPC contract: every channel main answers, and how. registerIpc registers exactly
 * these, and main's runtime check refuses to run with anything else. Every channel comes from a
 * feature module's ipcContract (the generated ipcContracts); this file lists none.
 */
export const contract = {
  /** ipcRenderer.invoke channels: ipcMain.handle. */
  invoke: ipcContracts.flatMap((c) => c.invoke),
  /** ipcRenderer.sendSync channels: one ipcMain.on listener each. */
  sync: ipcContracts.flatMap((c) => c.sync),
  /**
   * main → window events (webContents.send). Nothing is registered for these in main; they are
   * listed so every name crossing IPC is in one place.
   */
  events: ipcContracts.flatMap((c) => c.events),
} as const;
export type InvokeChannel = (typeof contract.invoke)[number];
export type SyncChannel = (typeof contract.sync)[number];
export type EventChannel = (typeof contract.events)[number];

/**
 * The API the preload script exposes as window.apoco. Each feature module adds its methods by
 * augmenting this interface (`declare module './ipc.js'`); the preload's bridge must have them all.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled by feature modules' augmentations
export interface ApocoBridge {}
