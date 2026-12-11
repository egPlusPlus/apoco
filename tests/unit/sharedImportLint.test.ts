/* eslint-disable security/detect-non-literal-fs-filename -- fixed paths inside this repository */
import { ESLint } from 'eslint';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The renderer imports src/shared, and Next/Turbopack can't resolve relative value imports between
// those files; tsc and vitest can, so without this rule only `npm run build` notices. Each fixture
// in shared-imports/ is one form of such an import; shared-imports/allowed/ holds what may stay.

const ROOT = join(__dirname, '..', '..');
const FIXTURES = join(ROOT, 'tests', 'lint-fixtures', 'shared-imports');
const ALLOWED = join(FIXTURES, 'allowed');

/** Messages from the src/shared import rule, per file, linted with the repo's own config. */
async function importErrors(files: string[]): Promise<Map<string, string[]>> {
  const eslint = new ESLint({ cwd: ROOT, ignore: false });
  const results = await eslint.lintFiles(files);
  return new Map(
    results.map((r) => [
      r.filePath,
      r.messages
        .filter((m) => m.ruleId === 'no-restricted-syntax' && m.message.includes('import type'))
        .map((m) => m.message),
    ]),
  );
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .sort()
    .map((f) => join(dir, f));
}

describe('lint refuses relative value imports in src/shared', () => {
  it('has the samples', () => {
    expect(tsFiles(FIXTURES).map((f) => f.slice(FIXTURES.length + 1))).toEqual([
      'dynamicImport.ts',
      'exportAll.ts',
      'generatedContractsImport.ts',
      'inlineTypeImport.ts',
      'parentValueImport.ts',
      'reExport.ts',
      'sideEffectImport.ts',
      'valueImport.ts',
    ]);
  });

  it('reports each refused sample', { timeout: 120_000 }, async () => {
    const files = tsFiles(FIXTURES);
    const errors = await importErrors(files);
    for (const f of files) expect(errors.get(f)?.length ?? 0, f).toBeGreaterThan(0);
  });

  it('allows type-only imports and package imports', { timeout: 120_000 }, async () => {
    const errors = await importErrors(tsFiles(ALLOWED));
    expect([...errors].filter(([, messages]) => messages.length > 0)).toEqual([]);
  });

  it('applies to every file in src/shared, and src/shared has no such import', async () => {
    const files = tsFiles(join(ROOT, 'src', 'shared'));
    expect(files.length).toBeGreaterThan(0);
    const errors = await importErrors(files);
    expect([...errors].filter(([, messages]) => messages.length > 0)).toEqual([]);
    const eslint = new ESLint({ cwd: ROOT });
    for (const file of files) {
      const config = (await eslint.calculateConfigForFile(file)) as {
        rules: Record<string, unknown>;
      };
      expect(JSON.stringify(config.rules['no-restricted-syntax']), file).toContain('import type');
    }
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
