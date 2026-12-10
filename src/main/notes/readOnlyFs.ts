/* eslint-disable security/detect-non-literal-fs-filename -- paths inside the notes folder main's own dialog picked, only ever read */
/**
 * The only file in src/main/notes that may import node:fs, and then only these read-only
 * names (eslint.config.mjs, NOTES_*; tests/unit/notesWriteLint.test.ts lints the bypass samples
 * in tests/lint-fixtures/notes-write). Every other notes module reaches the disk through here,
 * so the notes folder can only be read.
 *
 * Never hand a path in the notes folder to anything that writes outside this module either:
 * createLogger (src/main/log) writes to whatever folder it is given, for one.
 */
import { constants, watch, type BigIntStats } from 'node:fs';
import { open, opendir, realpath, stat, type FileHandle } from 'node:fs/promises';

export type { BigIntStats } from 'node:fs';
export { opendir, realpath, stat, watch };

/**
 * O_RDONLY: never a write. O_NOFOLLOW: a file swapped for a link fails with ELOOP instead of
 * being read wherever it points. O_NONBLOCK: a pipe swapped in can't block the open. Callers
 * then check the file is a regular one.
 */
export const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * An open note, for reading only. A FileHandle, even on an O_RDONLY descriptor, can chmod,
 * chown and utimes the file, so it stays private here; this offers just the reads.
 */
export class ReadOnlyFile {
  readonly #handle: FileHandle;

  constructor(handle: FileHandle) {
    this.#handle = handle;
  }

  stat(): Promise<BigIntStats> {
    return this.#handle.stat({ bigint: true });
  }

  /** Every byte from the start, streamed. Leaves the file open. */
  async *chunks(): AsyncGenerator<Uint8Array> {
    for await (const chunk of this.#handle.createReadStream({ start: 0, autoClose: false })) {
      yield chunk as Uint8Array;
    }
  }

  close(): Promise<void> {
    return this.#handle.close();
  }
}

/** Opens a file to read it, and only to read it. */
export async function openForRead(path: string): Promise<ReadOnlyFile> {
  return new ReadOnlyFile(await open(path, READ_FLAGS));
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
