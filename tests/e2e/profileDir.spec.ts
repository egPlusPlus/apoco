/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { _electron as electron, expect, test } from '@playwright/test';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

// bug-004: Electron's own profile (GPUCache, Local Storage, DevToolsActivePort…) must live in the
// data folder, so a run with APOCO_DATA_DIR never writes to the real app-data folder.
test('the Chromium profile lives inside APOCO_DATA_DIR', async () => {
  const home = mkdtempSync(join(tmpdir(), 'apoco-home-'));
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  const app = await electron.launch({
    chromiumSandbox: true,
    args: ['.'],
    env: { ...process.env, HOME: home, APOCO_DATA_DIR: dataDir, APOCO_ENV: 'ci' },
  });
  try {
    const win = await app.firstWindow();
    await expect(
      win.getByRole('heading', { name: 'Add your Claude API key to start' }),
    ).toBeVisible();
    const paths = await app.evaluate(({ app: a }) => ({
      userData: a.getPath('userData'),
      sessionData: a.getPath('sessionData'),
      crashDumps: a.getPath('crashDumps'),
    }));
    expect(paths.userData).toBe(join(dataDir, 'chromium'));
    expect(paths.sessionData.startsWith(dataDir + sep)).toBe(true);
    expect(paths.crashDumps.startsWith(dataDir + sep)).toBe(true);
    // Playwright launches with a debugging port, which Chromium records in the profile it uses.
    expect(existsSync(join(paths.userData, 'DevToolsActivePort'))).toBe(true);
    // On Linux Electron derives app data from $HOME; macOS ignores $HOME, where the checks above
    // carry the test.
    for (const name of ['Apoco', 'apoco']) {
      expect(existsSync(join(home, 'Library', 'Application Support', name)), name).toBe(false);
      expect(existsSync(join(home, '.config', name)), name).toBe(false);
    }
  } finally {
    await app.close();
  }
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
