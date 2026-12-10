import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Written from the chat-01 entry. No Claude call happens in chat-01. A fake key is saved first
// (scripted verifier, real keyring as in key.spec.ts) so Home is reachable once the key gate
// lands; nothing here reaches Anthropic.
const KEY = 'sk-ant-fake-e2e-0123456789-abcdefghij-WXYZ';
const REAL_KEYRING = join(__dirname, 'real-keyring.cjs');

interface Bridge {
  setKey(key: string): Promise<{ ok: boolean }>;
  openQuestions(): Promise<{ id: string; originText: string }[]>;
  getSession(id: string): Promise<{ draft: string } | null>;
}

const opened: ElectronApplication[] = [];

test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function launch(dataDir: string): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    args: ['-r', REAL_KEYRING, '.'],
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await expect(win.getByRole('heading', { level: 1 })).toBeVisible();
  return { app, win };
}

async function launchWithKey(dataDir: string) {
  const { app, win } = await launch(dataDir);
  const saved = await win.evaluate(
    (key) => (globalThis as unknown as { apoco: Bridge }).apoco.setKey(key),
    KEY,
  );
  expect(saved.ok).toBe(true);
  await win.reload();
  await expect(win.getByRole('heading', { name: 'Apoco', level: 1 })).toBeVisible();
  return { app, win };
}

const openQuestions = (win: Page) =>
  win.evaluate(() => (globalThis as unknown as { apoco: Bridge }).apoco.openQuestions());

test('Enter on Home opens an ask session with the question pinned; Shift+Enter adds a line', async () => {
  const { win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  const ask = win.getByLabel('What’s on your mind?');

  await ask.click();
  await win.keyboard.type('What is cache-aside?');
  await win.keyboard.press('Shift+Enter');
  await win.keyboard.type('When does it go stale?');
  await expect(ask).toHaveValue('What is cache-aside?\nWhen does it go stale?');
  await expect(win.getByTestId('pinned-question')).toHaveCount(0);

  await win.keyboard.press('Enter');

  const pinned = win.getByTestId('pinned-question');
  await expect(pinned).toBeVisible();
  expect(await pinned.innerText()).toBe('What is cache-aside?\nWhen does it go stale?');
  await expect(win.getByLabel('Reply in your own words')).toHaveValue('');
  const questions = await openQuestions(win);
  expect(questions.map((q) => q.originText)).toEqual([
    'What is cache-aside?\nWhen does it go stale?',
  ]);
});

test('Enter on blank or whitespace-only input does nothing', async () => {
  const { win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  const ask = win.getByLabel('What’s on your mind?');

  await ask.click();
  await win.keyboard.press('Enter');
  await expect(ask).toHaveValue('');

  await win.keyboard.type('   ');
  await win.keyboard.press('Enter');
  await expect(ask).toHaveValue('   ');

  await expect(win.getByRole('heading', { name: 'Apoco', level: 1 })).toBeVisible();
  await expect(win.getByTestId('pinned-question')).toHaveCount(0);
  expect(await openQuestions(win)).toEqual([]);
});

test('unsent text in a session survives quitting the app', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const first = await launchWithKey(dataDir);
  await first.win.getByLabel('What’s on your mind?').fill('Why does WAL help readers?');
  await first.win.getByLabel('What’s on your mind?').press('Enter');
  await expect(first.win.getByTestId('pinned-question')).toHaveText('Why does WAL help readers?');

  const reply = first.win.getByLabel('Reply in your own words');
  await reply.click();
  await first.win.keyboard.type('Readers see a snapshot');
  await first.win.keyboard.press('Shift+Enter');
  await first.win.keyboard.type('and never wait');
  const [row] = await openQuestions(first.win);
  const id = row?.id ?? '';
  await expect
    .poll(() =>
      first.win.evaluate(
        (sid) => (globalThis as unknown as { apoco: Bridge }).apoco.getSession(sid),
        id,
      ),
    )
    .toEqual(expect.objectContaining({ draft: 'Readers see a snapshot\nand never wait' }));

  await first.app.close();
  opened.splice(0);

  const { win } = await launch(dataDir);
  await win.getByRole('button', { name: 'Why does WAL help readers?' }).click();
  await expect(win.getByTestId('pinned-question')).toHaveText('Why does WAL help readers?');
  await expect(win.getByLabel('Reply in your own words')).toHaveValue(
    'Readers see a snapshot\nand never wait',
  );
});
