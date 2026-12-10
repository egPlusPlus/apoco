/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by the calling test */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const SRC = join(__dirname, '..', '..', '..', 'src', 'main', 'log');

/**
 * Writes the logger's two modules, transpiled to plain JS, plus `child.js` with the given body,
 * into `work`, so a test can run the real logger in a child process it can watch or kill.
 */
export function writeLoggerChild(work: string, childLines: readonly string[]): string {
  for (const name of ['logger', 'redact']) {
    const source = readFileSync(join(SRC, `${name}.ts`), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(work, `${name}.js`), outputText);
  }
  writeFileSync(join(work, 'package.json'), '{"type":"module"}');
  const child = join(work, 'child.js');
  writeFileSync(child, childLines.join('\n'));
  return child;
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
