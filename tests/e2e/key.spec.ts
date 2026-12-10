/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Written from the key-01 entry. The verifier is scripted (APOCO_TEST_KEY_VERIFIER, honoured only
// in an unpackaged ci run), so nothing here reaches Anthropic. The key is fake.
const KEY = 'sk-ant-fake-e2e-0123456789-abcdefghij-WXYZ';

type Verdict = 'accept' | 'reject' | 'unreachable';

const opened: ElectronApplication[] = [];

// Undo Playwright's --password-store=basic so the key is encrypted by the OS keyring, as for a user.
const REAL_KEYRING = join(__dirname, 'real-keyring.cjs');

async function launch(dataDir: string, verdict: Verdict) {
  const app = await electron.launch({
    chromiumSandbox: true,
    args: ['-r', REAL_KEYRING, '.'],
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: verdict,
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await win
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('button', { name: 'Settings' })
    .click();
  await expect(win.getByRole('heading', { name: 'Claude API key' })).toBeVisible();
  return { app, win };
}

test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

const keyFile = (dir: string) => join(dir, 'secrets', 'anthropic.key');

test('saving an accepted key stores it encrypted at 0600 and shows only its last 4', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir, 'accept');
  await expect(win.getByTestId('key-status')).toHaveCount(0);

  const field = win.getByLabel('API key', { exact: true });
  await field.fill(KEY);
  await win.getByRole('button', { name: 'Save key' }).click();

  await expect(win.getByTestId('key-status')).toHaveText('Key saved · ending in WXYZ');
  await expect(field).toHaveValue('');

  const bytes = readFileSync(keyFile(dataDir));
  expect(bytes.length).toBeGreaterThan(0);
  expect(bytes.toString('latin1')).not.toContain('sk-ant-');
  expect(statSync(keyFile(dataDir)).mode & 0o777).toBe(0o600);

  // key-03: the app log exists, is owner-only, and never holds the key.
  const mainLog = join(dataDir, 'logs', 'main.log');
  const logText = readFileSync(mainLog, 'utf8');
  expect(logText).toContain('"msg":"app.boot"');
  expect(logText).not.toContain('sk-ant-');
  expect(statSync(mainLog).mode & 0o777).toBe(0o600);
  expect(statSync(join(dataDir, 'logs')).mode & 0o777).toBe(0o700);

  const status = await win.evaluate(() =>
    (globalThis as unknown as { apoco: { keyStatus(): Promise<unknown> } }).apoco.keyStatus(),
  );
  expect(status).toEqual({ state: 'ok', last4: 'WXYZ' });

  // After a restart the saved state is still there.
  await app.close();
  opened.splice(0);
  const again = await launch(dataDir, 'accept');
  await expect(again.win.getByTestId('key-status')).toHaveText('Key saved · ending in WXYZ');
});

test('a rejected key is not saved and says so', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { win } = await launch(dataDir, 'reject');
  await win.getByLabel('API key', { exact: true }).fill(KEY);
  await win.getByRole('button', { name: 'Save key' }).click();
  await expect(win.getByTestId('key-message')).toHaveText(
    'Anthropic rejected that key. Nothing was saved.',
  );
  await expect(win.getByTestId('key-status')).toHaveCount(0);
  expect(existsSync(keyFile(dataDir))).toBe(false);
});

test('an unreachable Anthropic saves nothing', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { win } = await launch(dataDir, 'unreachable');
  await win.getByLabel('API key', { exact: true }).fill(KEY);
  await win.getByRole('button', { name: 'Save key' }).click();
  await expect(win.getByTestId('key-message')).toContainText(
    'Couldn’t reach Anthropic, so nothing was saved.',
  );
  expect(existsSync(keyFile(dataDir))).toBe(false);
});

test('text that is not an sk-ant- key is refused', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { win } = await launch(dataDir, 'accept');
  await win.getByLabel('API key', { exact: true }).fill('sk-proj-not-a-claude-key');
  await win.getByRole('button', { name: 'Save key' }).click();
  await expect(win.getByTestId('key-message')).toHaveText(
    'That doesn’t look like a Claude API key. Keys start with sk-ant-.',
  );
  expect(existsSync(keyFile(dataDir))).toBe(false);
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
