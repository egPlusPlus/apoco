/* eslint-disable security/detect-non-literal-fs-filename -- fixed paths inside this repository */
import { ESLint } from 'eslint';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The notes folder is read-only to the app (architecture "On disk"). notesLibrary.test.ts proves
// a run leaves it untouched; these hold the lint rules that keep every means of changing it out
// of src/main/notes: each fixture is one way to write, and eslint must refuse it.

const ROOT = join(__dirname, '..', '..');
const FIXTURES = join(ROOT, 'tests', 'lint-fixtures', 'notes-write');
const OPENER = join(FIXTURES, 'opener');
const NOTES_RULES = new Set(['no-restricted-imports', 'no-restricted-syntax']);

/** Lints files with the repo's own config, including the fixtures it normally ignores. */
async function notesErrors(files: string[]): Promise<Map<string, string[]>> {
  const eslint = new ESLint({ cwd: ROOT, ignore: false });
  const results = await eslint.lintFiles(files);
  return new Map(
    results.map((r) => [
      r.filePath,
      r.messages
        .filter((m) => m.ruleId !== null && NOTES_RULES.has(m.ruleId))
        .map((m) => m.message),
    ]),
  );
}

const ts = (dir: string) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .sort();

describe('lint refuses every way to write to the notes folder', () => {
  it('has the bypass samples', () => {
    expect(ts(FIXTURES)).toEqual([
      'childProcess.ts',
      'dynamicImport.ts',
      'fileHandleType.ts',
      'handleTruncate.ts',
      'handleWrite.ts',
      'namespaceFs.ts',
      'openSyncWrite.ts',
      'originalFs.ts',
      'promisesOpen.ts',
      'promisesWriteFile.ts',
      'requireFs.ts',
      'stringFlag.ts',
    ]);
    // Samples written as if they were readOnlyFs.ts, the one file that may import node:fs.
    expect(ts(OPENER)).toEqual([
      'importOpenSync.ts',
      'importWriteFile.ts',
      'openWithWriteFlag.ts',
      'openWriteConstant.ts',
      'readFlagsWithCreate.ts',
    ]);
  });

  it('reports at least one read-only error in each sample', { timeout: 120_000 }, async () => {
    const files = [
      ...ts(FIXTURES).map((f) => join(FIXTURES, f)),
      ...ts(OPENER).map((f) => join(OPENER, f)),
    ];
    const errors = await notesErrors(files);
    for (const file of files) {
      expect(errors.get(file)?.length ?? 0, file).toBeGreaterThan(0);
    }
  });

  it('applies the rules to every notes module, and the opener’s to readOnlyFs.ts', async () => {
    const eslint = new ESLint({ cwd: ROOT });
    const config = async (file: string) =>
      JSON.stringify(
        ((await eslint.calculateConfigForFile(join(ROOT, file))) as { rules: object }).rules,
      );
    const library = await config('src/main/notes/notesLibrary.ts');
    expect(library).toContain('"name":"node:fs"');
    expect(library).toContain('READ_FLAGS');
    const opener = await config('src/main/notes/readOnlyFs.ts');
    expect(opener).toContain(
      '"allowImportNames":["open","opendir","realpath","stat","FileHandle"]',
    );
    expect(opener).toContain('READ_FLAGS');
  });

  it('src/main/notes itself has no read-only errors', { timeout: 120_000 }, async () => {
    const dir = join(ROOT, 'src', 'main', 'notes');
    const errors = await notesErrors(ts(dir).map((f) => join(dir, f)));
    expect([...errors].filter(([, messages]) => messages.length > 0)).toEqual([]);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
