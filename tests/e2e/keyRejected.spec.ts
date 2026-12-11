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
import { z } from 'zod';
import { APP_ARGS_WITH_KEYRING, FAKE_KEY } from './fakeKey';

// Written from the key-04 entry and the review of PR #16. APOCO_TEST_CLAUDE=fake streams a
// scripted reply, and answers 401 (after 1.5 s) to a key holding "-revoked-": a key Anthropic
// accepted when it was saved, then stopped accepting. The verifier is scripted to accept. All
// keys are fake; nothing reaches the network.
const REVOKED = { text: 'sk-ant-fake-e2e-revoked-0123456789-abcdefghij-RVKD', last4: 'RVKD' };
const QUESTION = 'Why does cache-aside go stale?';
const ANSWER = 'The cache keeps the old row after the write';
const TYPED = 'and-the-reader-sees-the-stale-row-until-it-expires';
const GATE_HEADING = 'Add your Claude API key to start';

interface Bridge {
  setKey(key: string): Promise<{ ok: boolean }>;
}

const opened: ElectronApplication[] = [];

test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

const sidebar = (win: Page) => win.getByRole('navigation', { name: 'Sidebar' });
const go = (win: Page, item: string) =>
  sidebar(win).getByRole('button', { name: item, exact: true }).click();

async function setKey(win: Page, key: string) {
  const saved = await win.evaluate(
    (k) => (globalThis as unknown as { apoco: Bridge }).apoco.setKey(k),
    key,
  );
  expect(saved.ok).toBe(true);
}

async function launch() {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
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
  return { app, win, dataDir };
}

test('a 401 on a reply shows the gate at once, keeps the reply and what was typed as a draft, and a new key sends it', async () => {
  const { win, dataDir } = await launch();
  await setKey(win, FAKE_KEY.text);
  await win.reload();

  // A working first turn.
  await win.getByLabel('What’s on your mind?').fill(QUESTION);
  await win.getByLabel('What’s on your mind?').press('Enter');
  await expect(win.getByTestId('pinned-question')).toHaveText(QUESTION);
  await expect(win.getByTestId('message-tutor')).toHaveCount(1, { timeout: 15_000 });

  // The saved key stops working (Anthropic now answers 401 to it).
  await setKey(win, REVOKED.text);

  const reply = win.getByLabel('Reply in your own words');
  await reply.fill(ANSWER);
  await reply.press('Enter');
  await expect(reply).toHaveValue('');

  // The 401 takes 1.5 s. Keep typing through it, faster than the draft save's pause, so what
  // was typed is still unsaved when the message comes back; keys after the gate go nowhere.
  await win.keyboard.type(TYPED, { delay: 80 });

  // The gate replaces the session at once: no reload, no relaunch.
  const gate = win.getByTestId('key-gate');
  await expect(gate.getByRole('heading', { level: 1 })).toHaveText(GATE_HEADING);
  await expect(win.getByTestId('pinned-question')).toHaveCount(0);

  await gate.getByRole('button', { name: 'Open settings' }).click();
  await expect(win.getByTestId('key-status')).toHaveText(
    `The saved key isn’t working · ending in ${REVOKED.last4}`,
  );

  // The database agrees: the reply and what was typed after it are the session's draft, not a
  // message, and the failed call has its one agent_runs row.
  let draft: string;
  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  try {
    const [row] = z
      .array(z.object({ draft: z.string() }))
      .parse(db.prepare(`SELECT draft FROM sessions`).all());
    draft = row?.draft ?? '';
    expect(db.prepare(`SELECT role FROM messages ORDER BY created_at, rowid`).all()).toEqual([
      { role: 'user' },
      { role: 'tutor' },
    ]);
    // Each turn is routed first (chat-03), so the revoked key's 401 lands on the router call
    // and the tutor isn't asked.
    expect(
      db.prepare(`SELECT agent, error FROM agent_runs ORDER BY created_at, rowid`).all(),
    ).toEqual([
      { agent: 'router', error: null },
      { agent: 'tutor', error: null },
      { agent: 'router', error: 'AuthenticationError' },
    ]);
  } finally {
    db.close();
  }
  // The message first, then what was typed before the gate: some of it, in order.
  expect(draft.startsWith(`${ANSWER}\n\n`)).toBe(true);
  const typed = draft.slice(ANSWER.length + 2);
  expect(typed.length).toBeGreaterThan(3);
  expect(TYPED.startsWith(typed)).toBe(true);

  // A working key lifts the gate; the draft is waiting in the composer, and it sends.
  await win.getByLabel('API key', { exact: true }).fill(FAKE_KEY.text);
  await win.getByRole('button', { name: 'Save key' }).click();
  await expect(win.getByTestId('key-status')).toHaveText(`Key saved · ending in ${FAKE_KEY.last4}`);
  await go(win, 'Home');
  await expect(gate).toHaveCount(0);
  await win.getByRole('button', { name: QUESTION }).click();
  await expect(win.getByTestId('pinned-question')).toHaveText(QUESTION);
  await expect(reply).toHaveValue(draft);
  await expect(win.getByTestId('message-user')).toHaveCount(0);

  await reply.press('Enter');
  await expect(reply).toHaveValue('');
  await expect(win.getByTestId('message-user')).toHaveText(draft);
  await expect(win.getByTestId('message-tutor')).toHaveCount(2, { timeout: 15_000 });
});

// bug-013: a key that goes in after the 401's restore but before the box re-renders reports the
// box's old text, without the message. Typed at full speed this lands about once in a hundred
// runs; here the window's own turn-event listener, which runs right after the app's, fires that
// key (a real input event, as typing makes) so the timing is the same every run.
test('a key typed as the message comes back, before the box shows it, keeps the message in the draft', async () => {
  const { win, dataDir } = await launch();
  await setKey(win, FAKE_KEY.text);
  await win.reload();
  await win.getByLabel('What’s on your mind?').fill(QUESTION);
  await win.getByLabel('What’s on your mind?').press('Enter');
  await expect(win.getByTestId('message-tutor')).toHaveCount(1, { timeout: 15_000 });
  await setKey(win, REVOKED.text);

  await win.evaluate(() => {
    const g = globalThis as unknown as {
      apoco: { onTurnEvent(listener: (event: { type: string; payload: unknown }) => void): void };
      document: { getElementById(id: string): unknown };
      Event: new (type: string, init: { bubbles: boolean }) => unknown;
      HTMLTextAreaElement: { prototype: object };
    };
    // The native setter, as the browser sets the value for a key: React then sees an input.
    const value = Object.getOwnPropertyDescriptor(g.HTMLTextAreaElement.prototype, 'value');
    g.apoco.onTurnEvent(({ type, payload }) => {
      if (type !== 'error' || (payload as { unsent?: unknown }).unsent === undefined) return;
      const box = g.document.getElementById('reply') as {
        value: string;
        dispatchEvent(event: unknown): void;
      } | null;
      if (box === null || value?.set === undefined) return;
      value.set.call(box, `${box.value}!`);
      box.dispatchEvent(new g.Event('input', { bubbles: true }));
    });
  });

  const reply = win.getByLabel('Reply in your own words');
  await reply.fill(ANSWER);
  await reply.press('Enter');
  await expect(reply).toHaveValue('');
  await reply.pressSequentially('typed');

  const gate = win.getByTestId('key-gate');
  await expect(gate.getByRole('heading', { level: 1 })).toHaveText(GATE_HEADING);
  await gate.getByRole('button', { name: 'Open settings' }).click();
  await expect(win.getByTestId('key-status')).toHaveText(
    `The saved key isn’t working · ending in ${REVOKED.last4}`,
  );

  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  try {
    await expect
      .poll(() => db.prepare(`SELECT draft FROM sessions`).all())
      .toEqual([{ draft: `${ANSWER}\n\ntyped!` }]);
  } finally {
    db.close();
  }
});

test('every key change reaches every window: a save in one lifts the gate in another', async () => {
  const { app, win } = await launch();
  await expect(win.getByTestId('key-gate')).toBeVisible();
  // A second app window, made as the app makes them.
  const opening = app.waitForEvent('window');
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    // main.ts's own preload: dist/main/preload.js under the app folder.
    const preload = `${electronApp.getAppPath()}/dist/main/preload.js`;
    const next = new BrowserWindow({
      webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    void next.loadURL('app://apoco/');
  });
  const other = await opening;
  await expect(other.getByTestId('key-gate')).toBeVisible();

  await go(win, 'Settings');
  await win.getByLabel('API key', { exact: true }).fill(FAKE_KEY.text);
  await win.getByRole('button', { name: 'Save key' }).click();
  await expect(win.getByTestId('key-status')).toHaveText(`Key saved · ending in ${FAKE_KEY.last4}`);
  // No reload in the other window.
  await expect(other.getByTestId('key-gate')).toHaveCount(0);
  await expect(other.getByRole('heading', { name: 'Apoco', level: 1 })).toBeVisible();

  await win.getByRole('button', { name: 'Remove', exact: true }).click();
  await win
    .getByRole('alertdialog', { name: 'Remove API key' })
    .getByRole('button', { name: 'Remove key' })
    .click();
  await expect(other.getByTestId('key-gate')).toBeVisible();
});
