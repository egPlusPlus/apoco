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
  const app = await electron.launch({ args: ['.'], env: appEnv(dataDir), chromiumSandbox: true });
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

/** The first instance's main.log, parsed. */
function logLines(dataDir: string): Record<string, unknown>[] {
  return readFileSync(join(dataDir, 'logs', 'main.log'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The window state the second-instance handler changes. */
function windowState(app: ElectronApplication) {
  return app.evaluate(({ BrowserWindow }) => {
    const wins = BrowserWindow.getAllWindows();
    return {
      count: wins.length,
      visible: wins[0]?.isVisible() ?? false,
      minimized: wins[0]?.isMinimized() ?? false,
    };
  });
}

/**
 * Starts a second instance on the first one's data folder after `before` changed the first's
 * window, and checks that the second quit, the first logged one hand-over (and the second wrote
 * nothing to the shared log), and the window ended up shown and restored.
 */
async function handOver(
  before: (app: ElectronApplication) => Promise<void>,
  reopened: boolean,
): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const first = await launch(dataDir);
  try {
    await before(first);
    expect(await launchPlain(dataDir, 20_000)).toBe(0);
    await expect
      .poll(() => windowState(first))
      .toEqual({ count: 1, visible: true, minimized: false });
    const lines = logLines(dataDir);
    expect(lines.filter((l) => l['msg'] === 'app.second_instance')).toEqual([
      expect.objectContaining({ fields: { 'window.reopened': reopened, deferred: false } }),
    ]);
    expect(lines.filter((l) => l['msg'] === 'app.boot')).toHaveLength(1);
  } finally {
    await first.close();
  }
}

test('a second launch on the same data folder quits and shows the hidden first window', async () => {
  await handOver(async (app) => {
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.hide();
    });
    await expect.poll(async () => (await windowState(app)).visible).toBe(false);
  }, false);
});

test('a second launch restores the minimized first window', async () => {
  test.skip(process.platform !== 'darwin', 'minimizing needs a window manager; CI xvfb has none');
  await handOver(async (app) => {
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.minimize();
    });
    await expect.poll(async () => (await windowState(app)).minimized).toBe(true);
  }, false);
});

test('a second launch reopens a window when the first has none', async () => {
  test.skip(process.platform !== 'darwin', 'off macOS the app quits with its last window');
  await handOver(async (app) => {
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.close();
    });
    await expect.poll(async () => (await windowState(app)).count).toBe(0);
  }, true);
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
