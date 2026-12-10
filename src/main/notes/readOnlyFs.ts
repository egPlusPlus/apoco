/* eslint-disable security/detect-non-literal-fs-filename -- paths inside the notes folder main's own dialog picked, only ever read */
/**
 * The only file in src/main/notes that may import node:fs, and then only these read-only
 * names (eslint.config.mjs, NOTES_*; tests/unit/notesWriteLint.test.ts lints the bypass samples
 * in tests/lint-fixtures/notes-write). Every other notes module reaches the disk through here,
 * so the notes folder can only be read.
 */
import { constants, watch } from 'node:fs';
import { open, opendir, realpath, stat, type FileHandle } from 'node:fs/promises';

export type { BigIntStats } from 'node:fs';
export type { FileHandle } from 'node:fs/promises';
export { opendir, realpath, stat, watch };

/**
 * O_RDONLY: never a write. O_NOFOLLOW: a file swapped for a link fails with ELOOP instead of
 * being read wherever it points. O_NONBLOCK: a pipe swapped in can't block the open. Callers
 * then check the handle is a regular file.
 */
export const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Opens a file to read it, and only to read it. */
export function openForRead(path: string): Promise<FileHandle> {
  return open(path, READ_FLAGS);
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
