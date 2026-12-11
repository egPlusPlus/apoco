import { z } from 'zod';
import type { IpcContract } from './ipc.js';

/**
 * Image attachments (architecture "attachments", chat-05): the window sends a pasted or dropped
 * image's bytes; main checks, resizes, stores it by hash and answers with its id.
 */
export const attachmentChannels = {
  add: 'attachment:add',
  /** A stored image as a data: URL, which the window's CSP allows (img-src 'self' data:). */
  get: 'query:attachment',
} as const;

/**
 * The attachments feature's part of the IPC contract (src/shared/ipc.ts). Main's half is
 * src/main/attachments/attachmentIpc.ts, the window's src/main/attachments/attachmentPreload.ts.
 */
export const ipcContract = {
  feature: 'attachments',
  invoke: [attachmentChannels.add, attachmentChannels.get],
  sync: [],
  events: [],
} as const satisfies IpcContract;

export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageMime = (typeof IMAGE_MIMES)[number];

/** The longest edge Claude takes without scaling it down itself. */
export const MAX_IMAGE_EDGE = 1568;
/** The largest file the window reads, checked before reading it. */
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
/**
 * The API refuses an image whose base64 is over 5 MB, so a stored image is at most 3/4 of that:
 * main shrinks one that is bigger, and refuses it if it still is at its smallest size.
 */
export const MAX_IMAGE_STORED_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);

/**
 * What the bytes are, by their magic numbers, never by name or MIME type: PNG, JPEG, GIF87a/89a,
 * or a RIFF…WEBP container. Null for anything else.
 */
export function sniffImage(b: Uint8Array): ImageMime | null {
  const at = (offset: number, ascii: string) => {
    for (let i = 0; i < ascii.length; i += 1)
      if (b[offset + i] !== ascii.charCodeAt(i)) return false;
    return true;
  };
  if (b.length >= 8 && at(0, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && (at(0, 'GIF87a') || at(0, 'GIF89a'))) return 'image/gif';
  if (b.length >= 12 && at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  return null;
}

/** attachment:add's payload: the file's bytes, never empty, never over the input cap. */
export const AttachmentAddRequestSchema = z
  .instanceof(Uint8Array)
  .refine((b) => b.byteLength > 0 && b.byteLength <= MAX_IMAGE_INPUT_BYTES);

/** Why an image was not stored. In every case nothing was written. */
export const AttachmentErrorSchema = z.enum([
  'unsupported', // not a PNG, JPEG, WebP or GIF by its bytes, or it doesn't decode as one
  'too-large', // over the input cap, or still over MAX_IMAGE_STORED_BYTES at its smallest
  'too-many-pixels', // its header claims more pixels than main will decode
  'storage-failed', // writing the file or its row failed
]);
export type AttachmentError = z.infer<typeof AttachmentErrorSchema>;

export const AttachmentAddResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    attachmentId: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/),
  }),
  z.strictObject({ ok: z.literal(false), error: AttachmentErrorSchema }),
]);
export type AttachmentAddResult = z.infer<typeof AttachmentAddResultSchema>;

/** query:attachment's answer: the stored image, or null when it is unknown or its file is gone. */
export const AttachmentDataUrlSchema = z
  .string()
  .max(32 + Math.ceil(MAX_IMAGE_STORED_BYTES / 3) * 4)
  .regex(/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/);
export const AttachmentGetResultSchema = AttachmentDataUrlSchema.nullable();

export const ATTACHMENT_PROBLEMS: Record<AttachmentError | 'failed', string> = {
  unsupported: 'Only PNG, JPEG, WebP or GIF images can be attached.',
  'too-large': 'That image is too large to attach.',
  'too-many-pixels': 'That image has too many pixels to attach.',
  'storage-failed': 'Couldn’t save that image. Try again.',
  failed: 'Couldn’t attach that image. Try again.',
};

/** The attachment part of window.apoco (src/main/attachments/attachmentPreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    addAttachment(bytes: Uint8Array): Promise<AttachmentAddResult>;
    getAttachment(attachmentId: string): Promise<string | null>;
  }
}
