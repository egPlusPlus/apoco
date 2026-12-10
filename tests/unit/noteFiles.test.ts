/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashNote, noteKindOf, walkNotes } from '../../src/main/notes/noteFiles.js';
import { sha256Of } from '../../src/main/voice/modelFiles.js';

// Written from the notes-01 entry: each file in the notes folder is recorded with its SHA-256.
// These cover the files themselves: which ones count, and how they are hashed, read-only.

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

function mkfifoWorks(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'apoco-fifo-probe-'));
  try {
    execFileSync('mkfifo', [join(probe, 'p')]);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
const HAS_MKFIFO = mkfifoWorks();
/** chmod 000 doesn't stop root, so the permission tests only mean something for other users. */
const CAN_DENY = process.getuid?.() !== 0;

let root: string;
let outside: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'apoco-notes-')));
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'apoco-outside-')));
});
afterEach(() => {
  for (const dir of [root, outside]) {
    execFileSync('chmod', ['-R', 'u+rwx', dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

function put(rel: string, content: string | Buffer = `# ${rel}\n`): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

describe('noteKindOf', () => {
  it.each([
    ['a.md', 'note'],
    ['A.MD', 'note'],
    ['b.markdown', 'note'],
    ['c.txt', 'note'],
    ['d.pdf', 'pdf'],
    ['e.PDF', 'pdf'],
    ['f.png', undefined],
    ['g.docx', undefined],
    ['md', undefined],
    ['h.md.bak', undefined],
  ])('%s is %s', (name, kind) => {
    expect(noteKindOf(name)).toBe(kind);
  });
});

describe('walkNotes', () => {
  it('lists notes and PDFs at any depth, by their path inside the folder', async () => {
    put('01-intro.md');
    put('ch2/02-caching.markdown');
    put('ch2/deep/03-plain.txt');
    put('papers/dynamo.pdf', '%PDF-1.4');
    put('diagram.png', 'png');
    const result = await walkNotes(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.notes.map((n) => [n.rel, n.kind]).sort()).toEqual([
      ['01-intro.md', 'note'],
      ['ch2/02-caching.markdown', 'note'],
      ['ch2/deep/03-plain.txt', 'note'],
      ['papers/dynamo.pdf', 'pdf'],
    ]);
    expect(result.notes.find((n) => n.rel === 'ch2/02-caching.markdown')?.abs).toBe(
      join(root, 'ch2', '02-caching.markdown'),
    );
    expect(result.skipped.unsupported).toBe(1);
  });

  it('passes over hidden files and everything in hidden folders', async () => {
    put('.secret.md');
    put('.git/notes.md');
    put('.obsidian/workspace/x.md');
    put('seen.md');
    const result = await walkNotes(root);
    if (!result.ok) throw new Error('walk failed');
    expect(result.notes.map((n) => n.rel)).toEqual(['seen.md']);
    expect(result.skipped.hidden).toBe(3);
  });

  it('never follows a link, to a file or a folder, inside the folder or out of it', async () => {
    writeFileSync(join(outside, 'private.md'), 'outside');
    mkdirSync(join(outside, 'dir'));
    writeFileSync(join(outside, 'dir', 'more.md'), 'outside');
    put('real.md');
    symlinkSync(join(outside, 'private.md'), join(root, 'out-file.md'));
    symlinkSync(join(outside, 'dir'), join(root, 'out-dir'));
    symlinkSync(join(root, 'real.md'), join(root, 'in-file.md'));
    symlinkSync(root, join(root, 'loop'));
    const result = await walkNotes(root);
    if (!result.ok) throw new Error('walk failed');
    expect(result.notes.map((n) => n.rel)).toEqual(['real.md']);
    expect(result.skipped.symlink).toBe(4);
  });

  it.skipIf(!HAS_MKFIFO)('passes over a named pipe without opening it', async () => {
    put('a.md');
    execFileSync('mkfifo', [join(root, 'pipe.md')]);
    const result = await walkNotes(root);
    if (!result.ok) throw new Error('walk failed');
    expect(result.notes.map((n) => n.rel)).toEqual(['a.md']);
    expect(result.skipped.special).toBe(1);
  });

  it.skipIf(!CAN_DENY)('counts a folder it may not list, and keeps going', async () => {
    put('a.md');
    put('locked/b.md');
    chmodSync(join(root, 'locked'), 0o000);
    const result = await walkNotes(root);
    if (!result.ok) throw new Error('walk failed');
    expect(result.notes.map((n) => n.rel)).toEqual(['a.md']);
    expect(result.skipped.unreadable).toBe(1);
  });

  it('is unavailable when the folder is gone or is not a folder', async () => {
    expect(await walkNotes(join(root, 'nope'))).toEqual({ ok: false, reason: 'unavailable' });
    expect(await walkNotes(put('file.md'))).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('stops at the entry limit instead of walking a huge tree', async () => {
    for (let i = 0; i < 12; i++) put(`n${String(i)}.md`);
    expect(await walkNotes(root, { maxEntries: 10 })).toEqual({
      ok: false,
      reason: 'too-many-files',
    });
    expect((await walkNotes(root, { maxEntries: 12 })).ok).toBe(true);
  });

  it('stops descending at the depth limit', async () => {
    put('a/b/c/d/deep.md');
    put('a/shallow.md');
    const result = await walkNotes(root, { maxDepth: 2 });
    if (!result.ok) throw new Error('walk failed');
    expect(result.notes.map((n) => n.rel)).toEqual(['a/shallow.md']);
    // a/b/c is not walked, and says so.
    expect(result.skipped.deep).toBe(1);
  });
});

describe('hashNote', () => {
  it('is the SHA-256 of every byte', async () => {
    const path = put('a.md', 'cache-aside reads through\n');
    const result = await hashNote(root, path);
    expect(result).toMatchObject({ ok: true, sha256: sha('cache-aside reads through\n') });
  });

  it('streams a file bigger than any one read', async () => {
    const big = Buffer.alloc(9 * 1024 * 1024 + 17, 'x');
    const path = put('big.txt', big);
    expect(await hashNote(root, path)).toMatchObject({ ok: true, sha256: sha(big) });
  });

  it('refuses a file over the size limit without reading it', async () => {
    const path = put('huge.pdf', '');
    truncateSync(path, 2 * 1024 * 1024 * 1024); // sparse: 2 GB on paper, nothing on disk
    let reads = 0;
    const result = await hashNote(root, path, {
      hasher: (h) => {
        reads++;
        return sha256Of(h);
      },
    });
    expect(result).toEqual({ ok: false, reason: 'too-large' });
    expect(reads).toBe(0);
  });

  it('reports a file that vanished before it was opened', async () => {
    const path = put('a.md');
    unlinkSync(path);
    expect(await hashNote(root, path)).toEqual({ ok: false, reason: 'gone' });
  });

  it('refuses a file swapped for a link, wherever it points', async () => {
    writeFileSync(join(outside, 'private.md'), 'outside');
    const path = join(root, 'a.md');
    symlinkSync(join(outside, 'private.md'), path);
    expect(await hashNote(root, path)).toEqual({ ok: false, reason: 'symlink' });
  });

  it('refuses a file reached through a folder swapped for a link out of the notes folder', async () => {
    mkdirSync(join(outside, 'dir'));
    writeFileSync(join(outside, 'dir', 'a.md'), 'outside');
    symlinkSync(join(outside, 'dir'), join(root, 'dir'));
    expect(await hashNote(root, join(root, 'dir', 'a.md'))).toEqual({
      ok: false,
      reason: 'outside',
    });
  });

  it.skipIf(!HAS_MKFIFO)('refuses a named pipe at once instead of blocking on it', async () => {
    const path = join(root, 'pipe.md');
    execFileSync('mkfifo', [path]);
    expect(await hashNote(root, path)).toEqual({ ok: false, reason: 'special' });
  });

  it.skipIf(!CAN_DENY)('reports a file it may not read', async () => {
    const path = put('a.md');
    chmodSync(path, 0o000);
    expect(await hashNote(root, path)).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('hashes again when the file changes while it is read, and keeps the settled bytes', async () => {
    const path = put('a.md', 'first');
    let calls = 0;
    const result = await hashNote(root, path, {
      hasher: async (h) => {
        calls++;
        const digest = await sha256Of(h);
        if (calls === 1) appendFileSync(path, ' and more');
        return digest;
      },
    });
    expect(result).toMatchObject({ ok: true, sha256: sha('first and more') });
    expect(calls).toBe(2);
  });

  it('gives up on a file that never holds still', async () => {
    const path = put('a.md', 'x');
    let calls = 0;
    const result = await hashNote(root, path, {
      hasher: async (h) => {
        calls++;
        const digest = await sha256Of(h);
        appendFileSync(path, 'x');
        return digest;
      },
    });
    expect(result).toEqual({ ok: false, reason: 'unstable' });
    expect(calls).toBe(3);
  });

  it('reuses the last hash, without reading, while the file is untouched', async () => {
    const path = put('a.md', 'same');
    const first = await hashNote(root, path);
    if (!first.ok) throw new Error('hash failed');
    let reads = 0;
    const counting = {
      hasher: (h: Parameters<typeof sha256Of>[0]) => {
        reads++;
        return sha256Of(h);
      },
    };
    const again = await hashNote(root, path, { previous: first, ...counting });
    expect(again).toEqual(first);
    expect(reads).toBe(0);

    writeFileSync(path, 'different');
    const changed = await hashNote(root, path, { previous: first, ...counting });
    expect(changed).toMatchObject({ ok: true, sha256: sha('different') });
    expect(reads).toBe(1);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
