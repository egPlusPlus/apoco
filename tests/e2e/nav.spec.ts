import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_ARGS_WITH_KEYRING, startWithFakeKey } from './fakeKey';

// Written from the ui-01 entry, not from the implementation: sidebar item -> its screen's heading.
// Each test starts with a fake key saved (scripted verifier), since key-02 gates the screens.
const SCREENS = [
  { item: 'Courses', heading: 'Courses' },
  { item: 'Notes', heading: 'Notes' },
  { item: 'Review', heading: 'Review' },
  { item: 'Settings', heading: 'Settings' },
  { item: 'Home', heading: 'Apoco' },
] as const;

const HEALTHY = /Database ok · schema v\d+/;

let app: ElectronApplication;

test.beforeEach(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  app = await electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
    },
  });
  await startWithFakeKey(await app.firstWindow());
});

test.afterEach(async () => {
  await app.close();
});

test('the sidebar lists Home, Courses, Notes, Review and Settings, with Home selected', async () => {
  const win = await app.firstWindow();
  const sidebar = win.getByRole('navigation', { name: 'Sidebar' });
  await expect(sidebar.getByRole('button')).toHaveText([
    'Home',
    'Courses',
    'Notes',
    'Review',
    'Settings',
  ]);
  await expect(sidebar.locator('[aria-current="page"]')).toHaveText(['Home']);
  await expect(win.getByRole('heading', { level: 1 })).toHaveText('Apoco');
  await expect(win.getByTestId('health')).toHaveText(HEALTHY);
});

test('clicking each sidebar item switches to that screen and marks only it as current', async () => {
  const win = await app.firstWindow();
  const sidebar = win.getByRole('navigation', { name: 'Sidebar' });
  await expect(win.getByTestId('health')).toHaveText(HEALTHY);

  for (const { item, heading } of SCREENS) {
    await sidebar.getByRole('button', { name: item }).click();
    await expect(win.getByRole('heading', { level: 1 })).toHaveText(heading);
    await expect(sidebar.locator('[aria-current="page"]')).toHaveText([item]);
    if (item === 'Home') await expect(win.getByTestId('health')).toHaveText(HEALTHY);
    else await expect(win.getByTestId('health')).toHaveCount(0);
  }
});
