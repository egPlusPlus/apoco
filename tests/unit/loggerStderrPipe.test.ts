/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeLoggerChild } from './helpers/loggerChild.js';

// The stderr copy runs in a real process whose stderr pipe the reader has closed, as when the app
// is launched with `2>&1 | head`.

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'apoco-log-pipe-'));
  writeLoggerChild(work, [
    "import { writeFileSync } from 'node:fs';",
    "import { createLogger } from './logger.js';",
    'const log = createLogger({ dir: process.argv[2], stderr: true });',
    "const pad = 'p'.repeat(200);",
    'for (let i = 0; i < 20000; i++) log.info(`line ${i}`, { pad });',
    // Give the async EPIPE error events time to fire before declaring success.
    "setTimeout(() => writeFileSync(process.argv[3], 'done'), 200);",
  ]);
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function runWithClosedStderr(): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [join(work, 'child.js'), join(work, 'logs'), join(work, 'done')],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    // Read a few bytes, then close the pipe, like `| head -c 10`.
    child.stderr.once('data', () => {
      child.stderr.destroy();
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      resolve(code);
    });
  });
}

describe('logger stderr copy with a closed pipe', () => {
  it('keeps the process alive and keeps writing main.log', { timeout: 60_000 }, async () => {
    const code = await runWithClosedStderr();
    expect(code).toBe(0);
    expect(readFileSync(join(work, 'done'), 'utf8')).toBe('done');
    const lines = readFileSync(join(work, 'logs', 'main.log'), 'utf8')
      .trimEnd()
      .split('\n');
    expect(lines.at(-1)).toContain('"msg":"line 19999"');
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
