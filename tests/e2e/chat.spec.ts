import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { APP_ARGS_WITH_KEYRING } from './fakeKey';

// Written from the chat-02 entry. APOCO_TEST_CLAUDE=fake makes main stream a scripted reply
// (a word every ~120 ms) instead of calling Anthropic; the key is fake. Nothing here reaches
// the network.
const KEY = 'sk-ant-fake-e2e-0123456789-abcdefghij-WXYZ';
const SCRIPTED =
  'Before we go further, what do you think happens first when a reader asks for that data? ' +
  'Walk me through it one step at a time, in your own words, and tell me where you are unsure.';

interface Bridge {
  setKey(key: string): Promise<{ ok: boolean }>;
}

const opened: ElectronApplication[] = [];

test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function launch(dataDir: string): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
      APOCO_TEST_CLAUDE: 'fake',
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

async function ask(win: Page, question: string) {
  await win.getByLabel('What’s on your mind?').fill(question);
  await win.getByLabel('What’s on your mind?').press('Enter');
  await expect(win.getByTestId('pinned-question')).toHaveText(question);
}

test('asking streams the tutor’s first reply into the thread, then Enter sends a message', async () => {
  const { win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  await ask(win, 'Why does cache-aside go stale?');

  // It arrives in pieces: part of the reply shows before all of it.
  const streaming = win.getByTestId('streaming');
  await expect(streaming).toContainText('Before we go');
  expect((await streaming.innerText()).length).toBeLessThan(SCRIPTED.length);
  await expect(win.getByTestId('message-tutor')).toHaveText(SCRIPTED, { timeout: 15_000 });
  await expect(streaming).toHaveCount(0);

  const reply = win.getByLabel('Reply in your own words');
  await reply.click();
  await win.keyboard.type('The cache keeps the old row');
  await win.keyboard.press('Shift+Enter');
  await win.keyboard.type('after the write');
  await win.keyboard.press('Enter');

  await expect(reply).toHaveValue('');
  await expect(win.getByTestId('message-user')).toHaveText(
    'The cache keeps the old row\nafter the write',
  );
  await expect(win.getByTestId('message-tutor')).toHaveCount(2, { timeout: 15_000 });
  await expect(win.getByTestId('interrupted')).toHaveCount(0);
});

test('Enter while the tutor is replying keeps your text and sends nothing', async () => {
  const { win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  await ask(win, 'What is a write-ahead log?');
  await expect(win.getByTestId('streaming')).toBeVisible();

  const reply = win.getByLabel('Reply in your own words');
  await reply.click();
  await win.keyboard.type('Too early');
  await win.keyboard.press('Enter');
  await expect(reply).toHaveValue('Too early');
  await expect(win.getByTestId('message-user')).toHaveCount(0);
});

test('Stop keeps the partial reply, marked interrupted, and it is still there after relaunch', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const first = await launchWithKey(dataDir);
  await ask(first.win, 'Why shard by user id?');

  const streaming = first.win.getByTestId('streaming');
  await expect(streaming).toContainText('Before we go');
  await first.win.getByRole('button', { name: 'Stop' }).click();

  const tutor = first.win.getByTestId('message-tutor');
  await expect(tutor).toHaveCount(1);
  await expect(streaming).toHaveCount(0);
  await expect(first.win.getByTestId('interrupted')).toBeVisible();
  await expect(first.win.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  const partial = (await tutor.locator('.message-text').innerText()).trim();
  expect(partial.length).toBeGreaterThan(0);
  expect(SCRIPTED.startsWith(partial)).toBe(true);
  expect(partial.length).toBeLessThan(SCRIPTED.length);

  // Nothing more arrives after Stop.
  await first.win.waitForTimeout(600);
  expect((await tutor.locator('.message-text').innerText()).trim()).toBe(partial);

  await first.app.close();
  opened.splice(0);

  const { win } = await launch(dataDir);
  await win.getByRole('button', { name: 'Why shard by user id?' }).click();
  await expect(win.getByTestId('message-tutor').locator('.message-text')).toHaveText(partial);
  await expect(win.getByTestId('interrupted')).toBeVisible();
  // Reopening doesn't start a new reply: it ends with the tutor's (interrupted) turn.
  await expect(win.getByTestId('streaming')).toHaveCount(0);
});

/** Reads the app's database after it has quit (node:sqlite; the app itself is closed). */
function readDb(dataDir: string) {
  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  try {
    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    return {
      tutor: db
        .prepare(`SELECT text, interrupted FROM messages WHERE role = 'tutor'`)
        .all() as unknown as { text: string; interrupted: number }[],
      runs: count(`SELECT COUNT(*) AS n FROM agent_runs WHERE agent = 'tutor'`),
      turnSpans: count(`SELECT COUNT(*) AS n FROM spans WHERE name = 'tutor.turn'`),
    };
  } finally {
    db.close();
  }
}

test('quitting mid-stream keeps the partial reply, its agent_runs row and its span', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const first = await launchWithKey(dataDir);
  await ask(first.win, 'What does fsync guarantee?');
  await expect(first.win.getByTestId('streaming')).toContainText('Before we go');

  opened.splice(0);
  await first.app.close();

  const stored = readDb(dataDir);
  expect(stored.tutor).toHaveLength(1);
  expect(stored.tutor[0]?.interrupted).toBe(1);
  expect(SCRIPTED.startsWith(stored.tutor[0]?.text ?? 'x')).toBe(true);
  expect(stored.tutor[0]?.text.length).toBeLessThan(SCRIPTED.length);
  expect(stored.runs).toBe(1);
  expect(stored.turnSpans).toBe(1);

  const { win } = await launch(dataDir);
  await win.getByRole('button', { name: 'What does fsync guarantee?' }).click();
  await expect(win.getByTestId('interrupted')).toBeVisible();
});

test('a reply started in a window that closed finishes in the window that reopens it', async () => {
  const { app, win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  // A second app window, made as the app makes them, so closing the first doesn't quit (Linux).
  const opening = app.waitForEvent('window');
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    // main.ts's own preload: dist/main/preload.js under the app folder.
    const preload = `${electronApp.getAppPath()}/dist/main/preload.js`;
    const next = new BrowserWindow({
      webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    void next.loadURL('app://apoco/');
  });
  const second = await opening;
  await expect(second.getByRole('heading', { name: 'Apoco', level: 1 })).toBeVisible();

  await ask(win, 'Why is DNS cached?');
  await expect(win.getByTestId('streaming')).toContainText('Before we go');
  await win.close();

  await second.reload();
  await second.getByRole('button', { name: 'Why is DNS cached?' }).click();
  // It picks up the reply mid-stream and sees it through, without reloading.
  await expect(second.getByTestId('streaming')).toBeVisible();
  await expect(second.getByTestId('message-tutor')).toHaveText(SCRIPTED, { timeout: 15_000 });
  await expect(second.getByTestId('streaming')).toHaveCount(0);
  await expect(second.getByTestId('interrupted')).toHaveCount(0);
});
