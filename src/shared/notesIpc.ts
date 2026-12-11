import { z } from 'zod';
import type { IpcContract } from './ipc.js';

/**
 * Notes folder channels (architecture "IPC": query:notes is one of the read-only screen
 * queries). The notes feature module: main's half is src/main/notes/notesIpc.ts, the window's
 * src/main/notes/notesPreload.ts. The window never sends a path: main opens the folder dialog
 * itself.
 */
export const notesChannels = {
  pick: 'notes:folder:pick',
  get: 'query:notes',
} as const;

/** The notes feature's part of the IPC contract (src/shared/ipc.ts). */
export const ipcContract = {
  feature: 'notes',
  invoke: [notesChannels.pick, notesChannels.get],
  sync: [],
  events: [],
} as const satisfies IpcContract;

/** Source ids: ULIDs. Defined here, not imported: shared files only import types from each other. */
const NoteIdSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

/** sources.kind for a file in the notes folder. */
export const NOTE_KINDS = ['note', 'pdf'] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

/** The most files query:notes lists; `total` still counts them all. */
export const MAX_LISTED_NOTES = 5_000;

/**
 * Why the extractor gave up on a note's current bytes (extraction_queue.failure). A closed set
 * of codes: never note text or an error message.
 * - too-large: more text than one note may send, or over the read limit
 * - cut-off: the reply hit its token cap or the context window, twice
 * - refused: Claude declined, twice
 * - unusable-reply: the reply wasn't the JSON asked for, twice
 * - rejected: the API refused this note's request (a 400 other notes didn't get), twice
 * - not-saved: the result couldn't be written, twice
 */
export const NOTE_FAILURES = [
  'too-large',
  'cut-off',
  'refused',
  'unusable-reply',
  'rejected',
  'not-saved',
] as const;
export type NoteFailure = (typeof NOTE_FAILURES)[number];

/**
 * One recorded file as the window sees it: its path inside the notes folder ('/'-separated),
 * never the folder's own location (paths hold the user's name).
 * - queued: waiting for extraction, because it is new or its SHA-256 changed
 * - current: its bytes are the ones last queued, so nothing is waiting
 * - failed: the extractor gave up on these bytes (reason says why); it waits for them to change
 */
export const NoteFileSchema = z.strictObject({
  id: NoteIdSchema,
  path: z.string().min(1),
  kind: z.enum(NOTE_KINDS),
  state: z.enum(['queued', 'current', 'failed']),
  /** Only for state 'failed'. */
  reason: z.enum(NOTE_FAILURES).optional(),
});
export type NoteFile = z.infer<typeof NoteFileSchema>;

/**
 * - scanning: the first pass over the folder hasn't finished
 * - watching: scanned, and changes are picked up as they happen
 * - unavailable: the folder is gone or can't be read or watched; recorded files are kept
 * - too-many-files: more entries than the app will walk; nothing was changed
 */
export const NotesFolderStateSchema = z.enum([
  'scanning',
  'watching',
  'unavailable',
  'too-many-files',
]);
export type NotesFolderState = z.infer<typeof NotesFolderStateSchema>;

export const NotesViewSchema = z.strictObject({
  /** null until a folder is chosen. name is the folder's own name, not its path. */
  folder: z.strictObject({ name: z.string(), state: NotesFolderStateSchema }).nullable(),
  files: z.array(NoteFileSchema).max(MAX_LISTED_NOTES),
  /** Recorded files in the folder, listed or not. */
  total: z.number().int().nonnegative(),
  /** Entries the last scan passed over: other types, hidden, links, unreadable, too big, too deep. */
  skipped: z.number().int().nonnegative(),
  /** Recorded files whose current bytes have been extracted (nothing waiting). */
  extracted: z.number().int().nonnegative(),
  /** Recorded files waiting for the extractor (PDFs stay here: they aren't extracted yet). */
  queued: z.number().int().nonnegative(),
  /** Recorded files the extractor gave up on until their bytes change. */
  failed: z.number().int().nonnegative(),
});
export type NotesView = z.infer<typeof NotesViewSchema>;

/** Why a folder was not chosen. In every case the earlier folder (if any) is kept. */
export const NotesPickErrorSchema = z.enum([
  'malformed', // the request itself was not valid
  'canceled', // the dialog was closed without a choice
  'not-a-folder', // gone, or not a directory
  'unreadable', // its entries could not be listed
  'overlaps-app-data', // it holds Apoco's own data folder, or sits inside it
  'storage-failed', // saving the choice failed
]);
export type NotesPickError = z.infer<typeof NotesPickErrorSchema>;

export const NotesPickResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), view: NotesViewSchema }),
  z.strictObject({ ok: z.literal(false), error: NotesPickErrorSchema }),
]);
export type NotesPickResult = z.infer<typeof NotesPickResultSchema>;

/** The notes part of window.apoco (src/main/notes/notesPreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    /** The chosen folder and its recorded files. */
    notes(): Promise<NotesView>;
    /** Asks main to open a folder dialog, then record and watch the choice. */
    pickNotesFolder(): Promise<NotesPickResult>;
  }
}
