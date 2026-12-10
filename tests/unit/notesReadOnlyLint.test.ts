/* eslint-disable security/detect-non-literal-fs-filename, security/detect-non-literal-regexp -- reads this repo's own source files, with patterns built from the fixed lists below */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The notes folder is read-only to the app (architecture "On disk"). The behavior test in
// notesLibrary.test.ts proves a run leaves the folder untouched; this keeps the means of
// changing it out of the notes code altogether, so a later edit can't add one quietly.

const NOTES_DIR = join(__dirname, '..', '..', 'src', 'main', 'notes');

/** fs calls that create, change, move or delete a file or folder. */
const WRITERS = [
  'writeFile',
  'appendFile',
  'createWriteStream',
  'mkdir',
  'mkdtemp',
  'rename',
  'unlink',
  'rmdir',
  'rm',
  'chmod',
  'fchmod',
  'lchmod',
  'chown',
  'fchown',
  'lchown',
  'utimes',
  'futimes',
  'lutimes',
  'truncate',
  'ftruncate',
  'copyFile',
  'cp',
  'symlink',
  'link',
  'write',
  'writev',
];
/** open() flags that could create or change a file. */
const WRITE_FLAGS = ['O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_TRUNC', 'O_APPEND'];

function sources(): { name: string; text: string }[] {
  return readdirSync(NOTES_DIR)
    .filter((n) => n.endsWith('.ts'))
    .map((name) => ({ name, text: readFileSync(join(NOTES_DIR, name), 'utf8') }));
}

/** Code only: comments may say what the module never does. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('src/main/notes never writes', () => {
  it('has modules to check', () => {
    expect(sources().map((s) => s.name)).toContain('noteFiles.ts');
  });

  it.each(WRITERS)('no notes module calls or imports %s', (writer) => {
    // A call (fs.x(, x(, xSync() or a named import of it.
    const call = `\\b${writer}(Sync)?\\s*\\(`;
    const imported = `import\\s*{[^}]*\\b${writer}(Sync)?\\b[^}]*}`;
    const pattern = new RegExp(`${call}|${imported}`);
    const offenders = sources()
      .filter((s) => pattern.test(code(s.text)))
      .map((s) => s.name);
    expect(offenders).toEqual([]);
  });

  it.each(WRITE_FLAGS)('no notes module names the %s flag', (flag) => {
    const offenders = sources()
      .filter((s) => new RegExp(`\\b${flag}\\b`).test(code(s.text)))
      .map((s) => s.name);
    expect(offenders).toEqual([]);
  });

  it('opens files only with READ_FLAGS: read-only, never through a link, never blocking', () => {
    const files = code(sources().find((s) => s.name === 'noteFiles.ts')?.text ?? '');
    expect(files).toMatch(
      /const READ_FLAGS = constants\.O_RDONLY \| constants\.O_NOFOLLOW \| constants\.O_NONBLOCK;/,
    );
    let opens = 0;
    for (const s of sources()) {
      for (const match of code(s.text).matchAll(/\bopen\(([^)]*)\)/g)) {
        opens++;
        expect(match[1], s.name).toMatch(/^[^,]+, READ_FLAGS$/);
      }
    }
    expect(opens).toBeGreaterThan(0);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename, security/detect-non-literal-regexp -- end of file */
