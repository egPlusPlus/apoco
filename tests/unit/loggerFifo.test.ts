/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeLoggerChild } from './helpers/loggerChild.js';

// A FIFO named main.log must not freeze the main process (an open for writing with no reader
// blocks forever) nor receive log lines. The logger runs in a child process so a hang shows up as
// a timeout here instead of freezing the test runner.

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

let work: string;
let logs: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'apoco-log-fifo-'));
  logs = join(work, 'logs');
  mkdirSync(logs, { mode: 0o700 });
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

/** Runs child.js; resolves with its exit code, or 'timeout' if it is still running after 10 s. */
function run(child: string): Promise<number | null | 'timeout'> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [child, logs, join(work, 'out')], { stdio: 'ignore' });
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve('timeout');
    }, 10_000);
    proc.on('error', reject);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe('logger with a FIFO named main.log', () => {
  it.skipIf(!HAS_MKFIFO)(
    'does not hang when nothing reads the FIFO',
    { timeout: 30_000 },
    async () => {
      execFileSync('mkfifo', [join(logs, 'main.log')]);
      const child = writeLoggerChild(work, [
        "import { writeFileSync } from 'node:fs';",
        "import { createLogger } from './logger.js';",
        'createLogger({ dir: process.argv[2] }).info("app.boot");',
        "writeFileSync(process.argv[3], 'done');",
      ]);
      expect(await run(child)).toBe(0);
      expect(readFileSync(join(work, 'out'), 'utf8')).toBe('done');
    },
  );

  it.skipIf(!HAS_MKFIFO)(
    'writes nothing into a FIFO that has a reader',
    { timeout: 30_000 },
    async () => {
      execFileSync('mkfifo', [join(logs, 'main.log')]);
      const child = writeLoggerChild(work, [
        "import { closeSync, constants, openSync, readSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "import { createLogger } from './logger.js';",
        "const reader = openSync(join(process.argv[2], 'main.log'), constants.O_RDONLY | constants.O_NONBLOCK);",
        'createLogger({ dir: process.argv[2] }).info("app.boot");',
        'let got = 0;',
        'try { got = readSync(reader, Buffer.alloc(4096)); } catch { got = 0; }',
        'closeSync(reader);',
        'writeFileSync(process.argv[3], String(got));',
      ]);
      expect(await run(child)).toBe(0);
      expect(existsSync(join(work, 'out'))).toBe(true);
      expect(readFileSync(join(work, 'out'), 'utf8')).toBe('0');
    },
  );
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
