import { z } from 'zod';
import type { IpcContract } from './ipc.js';

/**
 * Held-mic listening (architecture "Voice"): the window streams 16 kHz mono PCM to main while
 * the mic is held, and main answers with what whisper.cpp heard. Every channel is an invoke, so
 * a transcript goes back as a reply, to the asking window only. The listen feature module, with
 * the voice settings: main's half is src/main/voice/listenIpc.ts, the window's
 * src/main/voice/listenPreload.ts.
 */
export const listenChannels = {
  start: 'voice:listen:start',
  pcm: 'voice:pcm',
  stop: 'voice:listen:stop',
} as const;

/** Whisper listens at 16 kHz; the window sends 16-bit mono samples at this rate. */
export const LISTEN_SAMPLE_RATE = 16_000;
/** The largest chunk main accepts: one second of 16-bit mono. The window sends about 100 ms. */
export const MAX_PCM_CHUNK_BYTES = 2 * LISTEN_SAMPLE_RATE;
/** The longest transcript that crosses IPC; anything past it is cut. */
export const MAX_TRANSCRIPT_CHARS = 4_000;

export const ListenIdSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

/** unavailable: no whisper-cli, or no Whisper model that passed this run's check. */
export const ListenStartResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), listenId: ListenIdSchema }),
  z.strictObject({ ok: z.literal(false), error: z.literal('unavailable') }),
]);
export type ListenStartResult = z.infer<typeof ListenStartResultSchema>;

/** Little-endian 16-bit samples: a whole number of them, at most MAX_PCM_CHUNK_BYTES. */
export const PcmBytesSchema = z
  .instanceof(Uint8Array)
  .refine((b) => b.byteLength > 0 && b.byteLength <= MAX_PCM_CHUNK_BYTES, 'chunk size')
  .refine((b) => b.byteLength % 2 === 0, 'whole samples');

export const PcmChunkSchema = z.strictObject({ listenId: ListenIdSchema, pcm: PcmBytesSchema });
export type PcmChunk = z.infer<typeof PcmChunkSchema>;

export const ListenStopSchema = z.strictObject({ listenId: ListenIdSchema });

/**
 * What one utterance came to: its text, or why there is none. An utterance that held no
 * speech, or was too short to be one, gives no transcript at all (null below).
 */
export const TranscriptSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), text: z.string().min(1).max(MAX_TRANSCRIPT_CHARS) }),
  z.strictObject({ ok: z.literal(false), error: z.enum(['failed', 'busy']) }),
]);
export type Transcript = z.infer<typeof TranscriptSchema>;

/**
 * A chunk's or a stop's answer. transcript is set when an utterance ended with it: after a
 * pause (a chunk) or on release (a stop). not-listening: no such listen for this window (it
 * ended, went idle, or another window started it); replaced: a newer start took the mic; too-long: this listen reached its length cap and has ended;
 * malformed: the request itself was not valid (main's guard refused it).
 */
export const ListenResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), transcript: TranscriptSchema.nullable() }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum(['not-listening', 'replaced', 'too-long', 'malformed']),
  }),
]);
export type ListenResult = z.infer<typeof ListenResultSchema>;

/** The voice settings channels: one setting so far, kept in the settings table. */
export const voicePrefsChannels = {
  get: 'voice:prefs',
  set: 'voice:prefs:set',
} as const;

/** reviewFirst: a transcript waits in the composer instead of sending after the pause. */
export const VoicePrefsSchema = z.strictObject({ reviewFirst: z.boolean() });
export type VoicePrefs = z.infer<typeof VoicePrefsSchema>;

/** The listen feature's part of the IPC contract (src/shared/ipc.ts): listening and its settings. */
export const ipcContract = {
  feature: 'listen',
  invoke: [
    listenChannels.start,
    listenChannels.pcm,
    listenChannels.stop,
    voicePrefsChannels.get,
    voicePrefsChannels.set,
  ],
  sync: [],
  events: [],
} as const satisfies IpcContract;

/** The listening part of window.apoco (src/main/voice/listenPreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    /** Starts a listen, replacing any earlier one. */
    startListening(): Promise<ListenStartResult>;
    /** One chunk of 16 kHz mono Int16 (little-endian) samples. */
    sendPcm(chunk: PcmChunk): Promise<ListenResult>;
    /** Ends the listen; whatever speech is left is transcribed. */
    stopListening(listenId: string): Promise<ListenResult>;
    voicePrefs(): Promise<VoicePrefs>;
    setVoicePrefs(prefs: VoicePrefs): Promise<VoicePrefs>;
  }
}
