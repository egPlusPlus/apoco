/* eslint-disable security/detect-non-literal-fs-filename -- fixed paths inside this repository */
import { ESLint } from 'eslint';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every IPC handler must go through registerIpc's guard (src/main/ipcHandlers.ts). These tests
// hold the lint rules that make the other ways in fail: each fixture is one way around it.

const ROOT = join(__dirname, '..', '..');
const FIXTURES = join(ROOT, 'tests', 'lint-fixtures', 'ipc-bypass');
const WIRING = join(ROOT, 'src', 'main', 'ipcMainWiring.ts');
const IPC_RULES = new Set(['no-restricted-imports', 'no-restricted-syntax']);

/** Lints files with the repo's own config, including the fixtures it normally ignores. */
async function ipcErrors(files: string[]): Promise<Map<string, string[]>> {
  const eslint = new ESLint({ cwd: ROOT, ignore: false });
  const results = await eslint.lintFiles(files);
  return new Map(
    results.map((r) => [
      r.filePath,
      r.messages.filter((m) => m.ruleId !== null && IPC_RULES.has(m.ruleId)).map((m) => m.message),
    ]),
  );
}

describe('lint refuses every way around registerIpc', () => {
  const fixtures = readdirSync(FIXTURES)
    .filter((f) => f.endsWith('.ts'))
    .sort();

  it('has the bypass samples', () => {
    expect(fixtures).toEqual([
      'aliasedImport.ts',
      'computedMember.ts',
      'constAlias.ts',
      'dynamicDestructure.ts',
      'dynamicMember.ts',
      'namespaceImport.ts',
      'prependListener.ts',
      'webContentsIpc.ts',
      'webContentsIpcComputed.ts',
      'webContentsIpcDestructure.ts',
    ]);
  });

  it('reports at least one IPC error in each sample', { timeout: 120_000 }, async () => {
    const errors = await ipcErrors(fixtures.map((f) => join(FIXTURES, f)));
    for (const f of fixtures) {
      expect(errors.get(join(FIXTURES, f))?.length ?? 0, f).toBeGreaterThan(0);
    }
  });

  it('the real main process has no IPC lint errors', { timeout: 120_000 }, async () => {
    const main = join(ROOT, 'src', 'main');
    const files = readdirSync(main, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts'))
      .map((f) => join(main, f));
    const errors = await ipcErrors(files);
    expect([...errors].filter(([, messages]) => messages.length > 0)).toEqual([]);
  });
});

/** Source without comments, so doc comments that name ipcMain don't count as uses. */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

describe('the one file allowed to import ipcMain', () => {
  it('only hands it to registerIpc', () => {
    const source = code(WIRING);
    const uses = source.match(/\bipcMain\b/g) ?? [];
    // The import, the two hand-overs, and nothing else.
    expect(uses).toHaveLength(3);
    expect(source).toMatch(/^import \{ ipcMain, webContents \} from 'electron';$/m);
    expect(source).toMatch(/return registerIpc\(ipcMain, deps\);/);
    expect(source).toMatch(/return ipcSurfaceProblems\(ipcMain, registered, /);
  });

  it('is the only file in src/ that mentions ipcMain', () => {
    const src = join(ROOT, 'src');
    const mentions = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts'))
      // String literals (labels in error messages) aren't uses either.
      .filter((f) => /\bipcMain\b/.test(code(join(src, f)).replace(/'[^'\n]*'|`[^`]*`/g, "''")));
    expect(mentions).toEqual([join('main', 'ipcMainWiring.ts')]);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
