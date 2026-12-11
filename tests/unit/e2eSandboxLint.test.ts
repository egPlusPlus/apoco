/* eslint-disable security/detect-non-literal-fs-filename -- fixed paths inside this repository */
import { ESLint } from 'eslint';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// On Linux, Playwright adds --no-sandbox to Electron unless a launch passes chromiumSandbox: true,
// so an e2e test that forgets it exercises renderers without Chromium's sandbox. Each fixture in
// e2e-sandbox/ is one way to launch without it (or to reach _electron past the check);
// e2e-sandbox/allowed/ holds what may stay.

const ROOT = join(__dirname, '..', '..');
const FIXTURES = join(ROOT, 'tests', 'lint-fixtures', 'e2e-sandbox');
const ALLOWED = join(FIXTURES, 'allowed');

/** Messages from the e2e sandbox rule, per file, linted with the repo's own config. */
async function sandboxErrors(files: string[]): Promise<Map<string, string[]>> {
  const eslint = new ESLint({ cwd: ROOT, ignore: false });
  const results = await eslint.lintFiles(files);
  return new Map(
    results.map((r) => [
      r.filePath,
      r.messages
        .filter((m) => m.ruleId === 'no-restricted-syntax' && m.message.includes('chromiumSandbox'))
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

describe('lint refuses e2e launches without the Chromium sandbox', () => {
  it('has the samples', () => {
    expect(tsFiles(FIXTURES).map((f) => f.slice(FIXTURES.length + 1))).toEqual([
      'aliasedImport.ts',
      'computedAccess.ts',
      'destructured.ts',
      'dynamicImport.ts',
      'namespaceImport.ts',
      'nestedSandbox.ts',
      'noOption.ts',
      'optionsVariable.ts',
      'sandboxFalse.ts',
      'spreadOverride.ts',
    ]);
  });

  it('reports each refused sample', { timeout: 120_000 }, async () => {
    const files = tsFiles(FIXTURES);
    const errors = await sandboxErrors(files);
    for (const f of files) expect(errors.get(f)?.length ?? 0, f).toBeGreaterThan(0);
  });

  it('allows a launch with chromiumSandbox: true', { timeout: 120_000 }, async () => {
    const errors = await sandboxErrors(tsFiles(ALLOWED));
    expect([...errors].filter(([, messages]) => messages.length > 0)).toEqual([]);
  });

  it(
    'applies to every e2e spec, and every spec launches sandboxed',
    { timeout: 120_000 },
    async () => {
      const files = tsFiles(join(ROOT, 'tests', 'e2e'));
      expect(files.length).toBeGreaterThan(0);
      const errors = await sandboxErrors(files);
      expect([...errors].filter(([, messages]) => messages.length > 0)).toEqual([]);
      const eslint = new ESLint({ cwd: ROOT });
      for (const file of files) {
        const config = (await eslint.calculateConfigForFile(file)) as {
          rules: Record<string, unknown>;
        };
        expect(JSON.stringify(config.rules['no-restricted-syntax']), file).toContain(
          'chromiumSandbox',
        );
      }
    },
  );
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
