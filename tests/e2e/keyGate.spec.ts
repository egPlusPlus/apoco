/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_ARGS_WITH_KEYRING, FAKE_KEY } from './fakeKey';

// Written from the key-02 entry. The verifier is scripted (APOCO_TEST_KEY_VERIFIER=accept), so
// nothing here reaches Anthropic, and the key is fake.

const GATE_HEADING = 'Add your Claude API key to start';
const HEALTHY = /Database ok · schema v\d+/;

let app: ElectronApplication;
let dataDir: string;

function launch() {
  return electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
    },
  });
}

test.beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  app = await launch();
});

test.afterEach(async () => {
  await app.close();
});

const keyFile = () => join(dataDir, 'secrets', 'anthropic.key');
const sidebar = (win: Page) => win.getByRole('navigation', { name: 'Sidebar' });

async function go(win: Page, item: string) {
  await sidebar(win).getByRole('button', { name: item, exact: true }).click();
}

async function saveKey(win: Page) {
  await go(win, 'Settings');
  await win.getByLabel('API key', { exact: true }).fill(FAKE_KEY.text);
  await win.getByRole('button', { name: 'Save key' }).click();
  await expect(win.getByTestId('key-status')).toHaveText(`Key saved · ending in ${FAKE_KEY.last4}`);
}

test('with no key every screen but Settings shows the gate, and the sidebar still works', async () => {
  const win = await app.firstWindow();
  const gate = win.getByTestId('key-gate');
  await expect(gate.getByRole('heading', { level: 1 })).toHaveText(GATE_HEADING);
  await expect(win.getByTestId('health')).toHaveCount(0);

  for (const item of ['Courses', 'Notes', 'Review', 'Home']) {
    await go(win, item);
    await expect(sidebar(win).locator('[aria-current="page"]')).toHaveText([item]);
    await expect(gate).toBeVisible();
  }

  await go(win, 'Settings');
  await expect(gate).toHaveCount(0);
  await expect(win.getByRole('heading', { level: 1 })).toHaveText('Settings');

  // The gate's own button leads to Settings.
  await go(win, 'Notes');
  await gate.getByRole('button', { name: 'Open settings' }).click();
  await expect(sidebar(win).locator('[aria-current="page"]')).toHaveText(['Settings']);
  await expect(win.getByRole('heading', { name: 'Claude API key' })).toBeVisible();
});

test('saving a key lifts the gate without a restart; removing it, after confirming, brings it back', async () => {
  const win = await app.firstWindow();
  await expect(win.getByTestId('key-gate')).toBeVisible();

  await saveKey(win);
  await go(win, 'Home');
  await expect(win.getByTestId('key-gate')).toHaveCount(0);
  await expect(win.getByRole('heading', { level: 1 })).toHaveText('Apoco');
  await expect(win.getByTestId('health')).toHaveText(HEALTHY);
  expect(existsSync(keyFile())).toBe(true);

  // Cancel keeps the key.
  await go(win, 'Settings');
  await win.getByRole('button', { name: 'Remove', exact: true }).click();
  const confirm = win.getByRole('alertdialog', { name: 'Remove API key' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toHaveCount(0);
  expect(existsSync(keyFile())).toBe(true);
  await expect(win.getByTestId('key-status')).toHaveText(`Key saved · ending in ${FAKE_KEY.last4}`);

  // Confirm removes it.
  await win.getByRole('button', { name: 'Remove', exact: true }).click();
  await confirm.getByRole('button', { name: 'Remove key' }).click();
  await expect(win.getByTestId('key-message')).toHaveText('Key removed from this Mac.');
  await expect(win.getByTestId('key-status')).toHaveCount(0);
  expect(existsSync(keyFile())).toBe(false);
  expect(readdirSync(join(dataDir, 'secrets'))).toEqual([]);

  await go(win, 'Home');
  await expect(win.getByTestId('key-gate')).toBeVisible();
  await expect(win.getByTestId('health')).toHaveCount(0);
  const status = await win.evaluate(() =>
    (globalThis as unknown as { apoco: { keyStatus(): Promise<unknown> } }).apoco.keyStatus(),
  );
  expect(status).toEqual({ state: 'missing' });
});

test('Test connection re-checks the saved key from main', async () => {
  const win = await app.firstWindow();
  await saveKey(win);
  await win.getByRole('button', { name: 'Test connection' }).click();
  await expect(win.getByTestId('key-test-message')).toHaveText(
    'Connected. Anthropic accepted the saved key.',
  );
});

test('a key file this Mac cannot decrypt shows the gate at the next launch', async () => {
  const win = await app.firstWindow();
  await saveKey(win);
  await app.close();
  writeFileSync(keyFile(), 'not ciphertext');

  app = await launch();
  const again = await app.firstWindow();
  await expect(again.getByTestId('key-gate')).toBeVisible();
  await expect(again.getByTestId('health')).toHaveCount(0);
  const status = await again.evaluate(() =>
    (globalThis as unknown as { apoco: { keyStatus(): Promise<unknown> } }).apoco.keyStatus(),
  );
  expect(status).toEqual({ state: 'invalid', last4: FAKE_KEY.last4 });
  await go(again, 'Settings');
  await expect(again.getByTestId('key-status')).toHaveText(
    `The saved key isn’t working · ending in ${FAKE_KEY.last4}`,
  );
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
