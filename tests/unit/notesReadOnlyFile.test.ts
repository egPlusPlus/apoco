/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openForRead } from '../../src/main/notes/readOnlyFs.js';

// openForRead is how notes code opens a note. A FileHandle on an O_RDONLY fd can still chmod,
// chown and utimes the file, so what it returns offers only reads: anything else is a type
// error here (tsc checks the @ts-expect-error lines) and absent at run time.

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'apoco-readonly-'));
  path = join(dir, 'a.md');
  writeFileSync(path, 'hello');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('openForRead', () => {
  it('reads the bytes, stats and closes', async () => {
    const file = await openForRead(path);
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of file.chunks()) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe('hello');
      expect((await file.stat()).size).toBe(5n);
    } finally {
      await file.close();
    }
  });

  it('offers nothing that changes the file, to the type checker or at run time', async () => {
    const before = lstatSync(path, { bigint: true });
    const file = await openForRead(path);
    try {
      // @ts-expect-error -- a read-only note has no chmod
      expect(file.chmod).toBeUndefined();
      // @ts-expect-error -- nor chown
      expect(file.chown).toBeUndefined();
      // @ts-expect-error -- nor utimes
      expect(file.utimes).toBeUndefined();
      // @ts-expect-error -- nor write
      expect(file.write).toBeUndefined();
      // @ts-expect-error -- nor truncate
      expect(file.truncate).toBeUndefined();
      // @ts-expect-error -- nor the descriptor, which fs.fchmod would take
      expect(file.fd).toBeUndefined();
      const names = new Set<string>();
      for (let o: object | null = file; o !== null && o !== Object.prototype;) {
        for (const n of Object.getOwnPropertyNames(o)) names.add(n);
        o = Object.getPrototypeOf(o) as object | null;
      }
      expect([...names].sort()).toEqual(['chunks', 'close', 'constructor', 'stat']);
    } finally {
      await file.close();
    }
    const after = lstatSync(path, { bigint: true });
    expect([after.mode, after.mtimeNs, after.ctimeNs]).toEqual([
      before.mode,
      before.mtimeNs,
      before.ctimeNs,
    ]);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
