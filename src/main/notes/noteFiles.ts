/* eslint-disable security/detect-non-literal-fs-filename -- every path is inside the notes folder main's own dialog picked, and is only ever read */
import { constants, type BigIntStats } from 'node:fs';
import { open, opendir, realpath, stat, type FileHandle } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import type { NoteKind } from '../../shared/notesIpc.js';
import { sha256Of, type Hasher } from '../voice/modelFiles.js';

/**
 * The files of the notes folder: which ones count as notes, and their SHA-256. Nothing here
 * writes: files are opened O_RDONLY, and tests/unit/notesReadOnlyLint.test.ts keeps every
 * write, rename, delete and chmod out of src/main/notes.
 */

export interface NoteLimits {
  /** Entries (files and folders) walked before giving up on the folder as too big. */
  readonly maxEntries: number;
  /** Folders below the notes folder that are walked; deeper ones are passed over. */
  readonly maxDepth: number;
  /** Bigger files are not notes; they are passed over without being read. */
  readonly maxBytes: number;
}

export const NOTE_LIMITS: NoteLimits = {
  maxEntries: 20_000,
  maxDepth: 32,
  maxBytes: 256 * 1024 * 1024,
};

const KINDS: ReadonlyMap<string, NoteKind> = new Map([
  ['.md', 'note'],
  ['.markdown', 'note'],
  ['.txt', 'note'],
  ['.pdf', 'pdf'],
]);

/** The source kind for a file name, or undefined if the extractor can't read that type. */
export function noteKindOf(name: string): NoteKind | undefined {
  return KINDS.get(extname(name).toLowerCase());
}

export interface FoundNote {
  /** Its path inside the notes folder, '/'-separated: what the window is shown. */
  readonly rel: string;
  readonly abs: string;
  readonly kind: NoteKind;
}

/** What a walk passed over, by why. */
export interface WalkSkips {
  hidden: number;
  symlink: number;
  special: number;
  unsupported: number;
  unreadable: number;
}

export type WalkResult =
  | { readonly ok: true; readonly notes: FoundNote[]; readonly skipped: WalkSkips }
  | { readonly ok: false; readonly reason: 'unavailable' | 'too-many-files' };

class TooMany extends Error {}

/**
 * Lists the notes under root without following any link: a symlinked file or folder is passed
 * over whether it points in or out, so nothing outside the folder is ever reached through one.
 * Hidden entries (.git, .obsidian, .DS_Store) are passed over, as are pipes, sockets, devices,
 * folders it may not list, and file types that aren't notes.
 */
export async function walkNotes(
  root: string,
  limits: Partial<NoteLimits> = {},
): Promise<WalkResult> {
  const { maxEntries, maxDepth } = { ...NOTE_LIMITS, ...limits };
  try {
    if (!(await stat(root)).isDirectory()) return { ok: false, reason: 'unavailable' };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  const notes: FoundNote[] = [];
  const skipped: WalkSkips = { hidden: 0, symlink: 0, special: 0, unsupported: 0, unreadable: 0 };
  let entries = 0;

  const visit = async (dirRel: string, depth: number): Promise<void> => {
    let dir;
    try {
      dir = await opendir(dirRel === '' ? root : join(root, dirRel));
    } catch (error: unknown) {
      if (dirRel === '') throw error;
      skipped.unreadable++;
      return;
    }
    const subdirs: string[] = [];
    for await (const entry of dir) {
      if (++entries > maxEntries) throw new TooMany();
      const rel = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`;
      if (entry.name.startsWith('.')) skipped.hidden++;
      else if (entry.isSymbolicLink()) skipped.symlink++;
      else if (entry.isDirectory()) {
        if (depth < maxDepth) subdirs.push(rel);
      } else if (!entry.isFile()) skipped.special++;
      else {
        const kind = noteKindOf(entry.name);
        if (kind === undefined) skipped.unsupported++;
        else notes.push({ rel, abs: join(root, ...rel.split('/')), kind });
      }
    }
    for (const sub of subdirs) await visit(sub, depth + 1);
  };

  try {
    await visit('', 0);
  } catch (error: unknown) {
    return { ok: false, reason: error instanceof TooMany ? 'too-many-files' : 'unavailable' };
  }
  notes.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { ok: true, notes, skipped };
}

/** What identifies one version of a file without reading it. */
export interface FileStamp {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface Hashed {
  readonly stamp: FileStamp;
  readonly sha256: string;
}

export type HashFailure =
  | 'gone' // not there any more
  | 'symlink' // the path is now a link
  | 'outside' // the path now leads out of the notes folder (a folder on the way became a link)
  | 'special' // a pipe, socket, device or folder
  | 'unreadable' // permissions, or an I/O error
  | 'too-large' // over NOTE_LIMITS.maxBytes
  | 'unstable'; // it kept changing while being read

export type HashResult =
  ({ readonly ok: true } & Hashed) | { readonly ok: false; readonly reason: HashFailure };

export interface HashOptions {
  readonly maxBytes?: number;
  /** The last hash of this path: reused, without reading, if the file's stamp hasn't moved. */
  readonly previous?: Hashed;
  readonly hasher?: Hasher;
  /** Reads before a file that keeps changing is given up on. */
  readonly attempts?: number;
}

// O_NOFOLLOW: a file swapped for a link fails with ELOOP instead of being read wherever it
// points. O_NONBLOCK: a pipe swapped in can't block the open. The handle is then checked to be
// a regular file, so its type can't change between the check and the read.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function stampOf(st: BigIntStats): FileStamp {
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function openFailure(error: unknown): HashFailure {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'gone';
    case 'ELOOP':
      return 'symlink';
    case 'EISDIR':
    case 'ENXIO': // a socket, or a pipe with no writer on some systems
      return 'special';
    default:
      return 'unreadable';
  }
}

/**
 * The SHA-256 of a note, streamed so a big PDF never sits in memory. The file is opened
 * read-only without following a link, checked to be a regular file still inside root, and
 * hashed until two stamps around a read agree, so bytes changing mid-read are never recorded.
 */
export async function hashNote(
  root: string,
  abs: string,
  options: HashOptions = {},
): Promise<HashResult> {
  const { maxBytes = NOTE_LIMITS.maxBytes, previous, hasher = sha256Of, attempts = 3 } = options;
  let handle: FileHandle;
  try {
    handle = await open(abs, READ_FLAGS);
  } catch (error: unknown) {
    return { ok: false, reason: openFailure(error) };
  }
  try {
    const first = await handle.stat({ bigint: true });
    if (!first.isFile()) return { ok: false, reason: 'special' };
    let before = stampOf(first);
    if (!(await insideRoot(root, abs, before))) return { ok: false, reason: 'outside' };
    if (before.size > BigInt(maxBytes)) return { ok: false, reason: 'too-large' };
    if (previous !== undefined && sameStamp(previous.stamp, before)) {
      return { ok: true, stamp: previous.stamp, sha256: previous.sha256 };
    }
    for (let i = 0; i < attempts; i++) {
      const sha256 = await hasher(handle);
      const after = stampOf(await handle.stat({ bigint: true }));
      if (sameStamp(before, after)) return { ok: true, stamp: after, sha256 };
      if (after.size > BigInt(maxBytes)) return { ok: false, reason: 'too-large' };
      before = after;
    }
    return { ok: false, reason: 'unstable' };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    await handle.close();
  }
}

/**
 * O_NOFOLLOW guards only the last part of the path; a folder on the way could have become a
 * link out of root since the walk. The open file must be the one its real path names, inside
 * root.
 */
async function insideRoot(root: string, abs: string, opened: FileStamp): Promise<boolean> {
  try {
    const real = await realpath(abs);
    if (!real.startsWith(root + sep)) return false;
    const there = await stat(real, { bigint: true });
    return there.dev === opened.dev && there.ino === opened.ino;
  } catch {
    return false;
  }
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
