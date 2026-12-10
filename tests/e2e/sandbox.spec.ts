/* eslint-disable security/detect-non-literal-fs-filename -- /proc paths built from pids the app reports */
import { _electron as electron, expect, test } from '@playwright/test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The /proc status lines this test reads: one entry per PID namespace, and seccomp filters. */
function procStatus(pid: number): { pidNamespaces: number; seccompFilters: number } {
  const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
  const field = (name: string): string => {
    const line = status.split('\n').find((l) => l.startsWith(`${name}:`));
    if (line === undefined) throw new Error(`/proc/${String(pid)}/status has no ${name}`);
    return line.slice(name.length + 1).trim();
  };
  return {
    pidNamespaces: field('NSpid').split(/\s+/).length,
    seccompFilters: Number(field('Seccomp_filters')),
  };
}

// main.ts calls app.enableSandbox(); the window's renderer must really run in Chromium's OS
// sandbox, the way the shipped app does, not just with contextIsolation.
test('the window’s renderer runs inside Chromium’s sandbox', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const app = await electron.launch({
    chromiumSandbox: true,
    args: ['.'],
    env: { ...process.env, APOCO_DATA_DIR: dataDir, APOCO_ENV: 'ci' },
  });
  try {
    const win = await app.firstWindow();
    await expect(win.getByRole('heading', { level: 1 })).toBeVisible();
    const renderer = await app.evaluate(({ app: a, BrowserWindow }) => {
      const [first] = BrowserWindow.getAllWindows();
      if (first === undefined) throw new Error('no window');
      const pid = first.webContents.getOSProcessId();
      return { pid, sandboxed: a.getAppMetrics().find((m) => m.pid === pid)?.sandboxed };
    });
    if (process.platform === 'linux') {
      // The namespace sandbox gives each renderer its own PID namespace, and Chromium stacks its
      // seccomp-bpf policy on whatever filters the test process already has.
      const mine = procStatus(process.pid);
      const theirs = procStatus(renderer.pid);
      expect(theirs.pidNamespaces).toBeGreaterThan(mine.pidNamespaces);
      expect(theirs.seccompFilters).toBeGreaterThan(mine.seccompFilters);
    } else {
      // getAppMetrics reports `sandboxed` on macOS and Windows.
      expect(renderer.sandboxed).toBe(true);
    }
  } finally {
    await app.close();
  }
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
