/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// bug-001: one Apoco per data folder. A second launch on the same folder quits and brings the
// first one's window forward; launches on different folders (parallel tests) don't block each other.

const GATE_HEADING = 'Add your Claude API key to start';
const ELECTRON = createRequire(__filename)('electron') as string;

function appEnv(dataDir: string): Record<string, string> {
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && entry[0] !== 'ELECTRON_RUN_AS_NODE',
  );
  return { ...Object.fromEntries(inherited), APOCO_DATA_DIR: dataDir, APOCO_ENV: 'ci' };
}

async function launch(dataDir: string): Promise<ElectronApplication> {
  const app = await electron.launch({ args: ['.'], env: appEnv(dataDir) });
  const win = await app.firstWindow();
  await expect(win.getByRole('heading', { name: GATE_HEADING })).toBeVisible();
  return app;
}

/** Starts the app outside Playwright, as a person would, and resolves with its exit code. */
function launchPlain(dataDir: string, timeoutMs: number): Promise<number | 'still running'> {
  const child = spawn(ELECTRON, ['.'], { env: appEnv(dataDir), stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve('still running');
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });
}

test('a second launch on the same data folder quits and restores the first window', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const first = await launch(dataDir);
  try {
    await first.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.minimize();
    });
    await expect
      .poll(() =>
        first.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMinimized()),
      )
      .toBe(true);

    expect(await launchPlain(dataDir, 20_000)).toBe(0);

    await expect
      .poll(() =>
        first.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          return { minimized: win?.isMinimized(), visible: win?.isVisible() };
        }),
      )
      .toEqual({ minimized: false, visible: true });
    // The first instance noted the hand-over; the second wrote nothing to the shared log.
    const lines = readFileSync(join(dataDir, 'logs', 'main.log'), 'utf8')
      .trim()
      .split('\n');
    const msgs = lines.map((line) => (JSON.parse(line) as { msg: string }).msg);
    expect(msgs.filter((msg) => msg === 'app.second_instance')).toHaveLength(1);
    expect(msgs.filter((msg) => msg === 'app.boot')).toHaveLength(1);
    expect(await first.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(
      1,
    );
  } finally {
    await first.close();
  }
});

test('launches on different data folders both run', async () => {
  const first = await launch(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  try {
    const second = await launch(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
    try {
      const alive = await Promise.all(
        [first, second].map((app) => app.evaluate(({ app: a }) => a.isReady())),
      );
      expect(alive).toEqual([true, true]);
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
