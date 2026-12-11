import { ESLint } from 'eslint';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every window.apoco pin runs from tests/unit/preloadSurface.test.ts (ipc-05), so a .only there,
// in a pin or in the pin harness would drop every other pin in a local run; vitest refuses .only
// only under CI. Each fixture in pin-only/ is one way to write it, each reported once.

const ROOT = join(__dirname, '..', '..');
const FIXTURES = join(ROOT, 'tests', 'lint-fixtures', 'pin-only');

/** The .only messages per file, linted with the repo's own config. */
async function onlyErrors(files: string[]): Promise<Map<string, number>> {
  const eslint = new ESLint({ cwd: ROOT, ignore: false });
  const results = await eslint.lintFiles(files);
  return new Map(
    results.map((r) => [
      r.filePath,
      r.messages.filter(
        (m) =>
          m.ruleId === 'no-restricted-syntax' &&
          m.message.includes('No .only where window.apoco is pinned'),
      ).length,
    ]),
  );
}

describe('lint refuses .only where window.apoco is pinned', () => {
  const samples = readdirSync(FIXTURES)
    .filter((f) => f.endsWith('.ts'))
    .sort();

  it('has the samples', () => {
    expect(samples).toEqual([
      'aliasedOnly.ts',
      'chainedOnly.ts',
      'computedOnly.ts',
      'describeOnly.ts',
      'destructuredOnly.ts',
      'itOnly.ts',
      'testOnly.ts',
    ]);
  });

  it('reports each sample once', { timeout: 120_000 }, async () => {
    const errors = await onlyErrors(samples.map((f) => join(FIXTURES, f)));
    expect(new Map([...errors].map(([file, n]) => [file.slice(FIXTURES.length + 1), n]))).toEqual(
      new Map(samples.map((f) => [f, 1])),
    );
  });

  it('covers the pins, their harness and preloadSurface', { timeout: 120_000 }, async () => {
    const eslint = new ESLint({ cwd: ROOT });
    const pinned = [
      'tests/unit/healthPreload.pin.ts',
      'tests/unit/helpers/preloadPin.ts',
      'tests/unit/preloadSurface.test.ts',
    ];
    for (const file of pinned) {
      const config: unknown = await eslint.calculateConfigForFile(join(ROOT, file));
      expect(JSON.stringify(config), file).toContain('No .only where window.apoco is pinned');
    }
  });
});
