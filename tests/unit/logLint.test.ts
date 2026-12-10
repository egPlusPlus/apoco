/* eslint-disable security/detect-non-literal-fs-filename -- fixed paths inside this repository */
import { ESLint } from 'eslint';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Main-process output goes through src/main/log/logger.ts, which redacts API keys. These tests hold
// the lint rules that make the other ways out fail: each fixture is one way around the logger.

const ROOT = join(__dirname, '..', '..');
const FIXTURES = join(ROOT, 'tests', 'lint-fixtures', 'log-bypass');
const LOG_RULES = new Set([
  'no-console',
  'no-restricted-globals',
  'no-restricted-imports',
  'no-restricted-properties',
  'no-restricted-syntax',
]);

/** Lints files with the repo's own config, including the fixtures it normally ignores. */
async function logErrors(files: string[]): Promise<Map<string, string[]>> {
  const eslint = new ESLint({ cwd: ROOT, ignore: false });
  const results = await eslint.lintFiles(files);
  return new Map(
    results.map((r) => [
      r.filePath,
      r.messages.filter((m) => m.ruleId !== null && LOG_RULES.has(m.ruleId)).map((m) => m.message),
    ]),
  );
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => join(dir, f));
}

describe('lint refuses every way around the logger', () => {
  const fixtures = readdirSync(FIXTURES)
    .filter((f) => f.endsWith('.ts'))
    .sort();

  it('has the bypass samples', () => {
    expect(fixtures).toEqual([
      'consoleAlias.ts',
      'consoleDestructure.ts',
      'globalThisConsole.ts',
      'globalThisConsoleComputed.ts',
      'globalThisConsoleDestructure.ts',
      'globalThisProcess.ts',
      'importConsole.ts',
      'importConsoleBare.ts',
      'importStderrBare.ts',
      'importStdout.ts',
      'plainConsole.ts',
      'processAlias.ts',
      'processComputed.ts',
      'processDestructure.ts',
      'reflectGetConsole.ts',
      'reflectGetProcess.ts',
      'writeFileSyncFd.ts',
      'writeSyncFd.ts',
    ]);
  });

  it('reports at least one logging error in each sample', { timeout: 120_000 }, async () => {
    const errors = await logErrors(fixtures.map((f) => join(FIXTURES, f)));
    for (const f of fixtures) {
      expect(errors.get(join(FIXTURES, f))?.length ?? 0, f).toBeGreaterThan(0);
    }
  });

  it('applies the same rules to src/main and src/shared', async () => {
    const eslint = new ESLint({ cwd: ROOT });
    for (const file of ['src/main/main.ts', 'src/shared/env.ts']) {
      const config = (await eslint.calculateConfigForFile(join(ROOT, file))) as {
        rules: Record<string, unknown>;
      };
      const rules = new Map(Object.entries(config.rules));
      for (const rule of LOG_RULES) {
        expect(JSON.stringify(rules.get(rule)), `${file} ${rule}`).toMatch(/^\[2/);
      }
    }
  });

  it('src/main and src/shared have no logging lint errors', { timeout: 120_000 }, async () => {
    const files = [...tsFiles(join(ROOT, 'src', 'main')), ...tsFiles(join(ROOT, 'src', 'shared'))];
    const errors = await logErrors(files);
    expect([...errors].filter(([, messages]) => messages.length > 0)).toEqual([]);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
