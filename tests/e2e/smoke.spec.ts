import { _electron as electron, expect, test } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_ARGS_WITH_KEYRING, startWithFakeKey } from './fakeKey';

test('the app opens and its health check reaches the database', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const app = await electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
    },
  });
  try {
    const win = await app.firstWindow();
    await startWithFakeKey(win); // past the key gate (key-02)
    await expect(win.getByRole('heading', { name: 'Apoco' })).toBeVisible();
    await expect(win.getByTestId('health')).toHaveText(/Database ok · schema v\d+/);
    const hasNode = await win.evaluate(() => typeof (globalThis as { require?: unknown }).require);
    expect(hasNode).toBe('undefined');
  } finally {
    await app.close();
  }
});
