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
  saveDraftNow(request: { sessionId: string; draft: string }): { saved: boolean };
}

const opened: ElectronApplication[] = [];

test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function launch(dataDir: string): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    chromiumSandbox: true,
    args: ['-r', REAL_KEYRING, '.'],
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
      // Asking starts the tutor's first reply (chat-02): a scripted one, never Anthropic.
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

const MAX = 20_000;

/** The few DOM names these tests use inside the window (the test tsconfig has no DOM lib). */
interface Dom {
  KeyboardEvent: new (type: string, init: object) => object;
  Event: new (type: string, init: object) => object;
  HTMLTextAreaElement: { prototype: object };
}
interface Target {
  dispatchEvent(event: object): boolean;
}

/** Opens an ask session for `question`; the window stays in the session. */
async function askOnHome(win: Page, question: string) {
  await win.getByLabel('What’s on your mind?').fill(question);
  await win.getByLabel('What’s on your mind?').press('Enter');
  await expect(win.getByTestId('pinned-question')).toHaveText(question);
}

for (const how of ['app.close()', 'app.quit()'] as const) {
  test(`text typed just before ${how} survives quitting`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
    const first = await launchWithKey(dataDir);
    await askOnHome(first.win, 'What is a write-ahead log?');
    await first.win.getByLabel('Reply in your own words').click();
    await first.win.keyboard.type('Changes go to the log first');

    // No wait for the save: quit inside the debounce window.
    opened.splice(0);
    if (how === 'app.close()') await first.app.close();
    else {
      const closed = new Promise<void>((resolve) =>
        first.app.once('close', () => {
          resolve();
        }),
      );
      await first.app.evaluate(({ app }) => {
        app.quit();
      });
      await closed;
    }

    const { win } = await launch(dataDir);
    await win.getByRole('button', { name: 'What is a write-ahead log?' }).click();
    await expect(win.getByLabel('Reply in your own words')).toHaveValue(
      'Changes go to the log first',
    );
  });
}

test('the unload save answers saved for an open session, and the draft is stored', async () => {
  const { win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  await askOnHome(win, 'Is the sync save answered?');
  const [row] = await openQuestions(win);
  const id = row?.id ?? '';
  const reply = await win.evaluate(
    (sid) =>
      (globalThis as unknown as { apoco: Bridge }).apoco.saveDraftNow({
        sessionId: sid,
        draft: 'yes',
      }),
    id,
  );
  expect(reply).toEqual({ saved: true });
  const session = await win.evaluate(
    (sid) => (globalThis as unknown as { apoco: Bridge }).apoco.getSession(sid),
    id,
  );
  expect(session?.draft).toBe('yes');
});

test('text typed just before leaving the session is there when it is reopened', async () => {
  const { win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  await askOnHome(win, 'Why shard by user id?');
  await win.getByLabel('Reply in your own words').click();
  await win.keyboard.type('Hot users');
  // Leave inside the debounce window, then come straight back.
  await win.getByRole('button', { name: '← Home' }).click();
  await win.getByRole('button', { name: 'Why shard by user id?' }).click();
  await expect(win.getByLabel('Reply in your own words')).toHaveValue('Hot users');
});

test('Enter while an input method is composing does not ask', async () => {
  const { win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  const ask = win.getByLabel('What’s on your mind?');
  await ask.fill('きゃっしゅ');
  const enter = (isComposing: boolean) =>
    ask.evaluate((el, composing) => {
      const dom = globalThis as unknown as Dom;
      (el as unknown as Target).dispatchEvent(
        new dom.KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: composing,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, isComposing);

  await enter(true);
  await expect(win.getByTestId('pinned-question')).toHaveCount(0);
  expect(await openQuestions(win)).toEqual([]);

  // The same synthetic Enter, not composing, does ask: the event reaches the handler.
  await enter(false);
  await expect(win.getByTestId('pinned-question')).toHaveText('きゃっしゅ');
});

/** Sets a React-controlled textarea's value past its maxLength, as a script could. */
async function forceValue(win: Page, label: string, value: string) {
  await win.getByLabel(label).evaluate((el, v) => {
    const dom = globalThis as unknown as Dom;
    // The prototype's setter, so React sees a real input event and not its own value.
    Reflect.set(dom.HTMLTextAreaElement.prototype, 'value', v, el);
    (el as unknown as Target).dispatchEvent(new dom.Event('input', { bubbles: true }));
  }, value);
}

test('the question box stops at the limit and counts near it', async () => {
  const { win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  const ask = win.getByLabel('What’s on your mind?');
  await expect(ask).toHaveAttribute('maxlength', String(MAX));
  await expect(win.getByTestId('ask-count')).toHaveCount(0);

  await ask.fill('x'.repeat(MAX - 500));
  await expect(win.getByTestId('ask-count')).toHaveText('19,500 / 20,000');

  await forceValue(win, 'What’s on your mind?', 'x'.repeat(MAX + 1));
  await ask.press('Enter');
  await expect(win.getByRole('main').getByRole('alert')).toHaveText(
    'That’s over 20,000 characters. Shorten it to ask.',
  );
  await expect(win.getByTestId('pinned-question')).toHaveCount(0);
  expect(await openQuestions(win)).toEqual([]);
});

test('a reply over the limit keeps its first 20,000 characters and says so', async () => {
  const { win } = await launchWithKey(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  await askOnHome(win, 'How big can a draft be?');
  const reply = win.getByLabel('Reply in your own words');
  await expect(reply).toHaveAttribute('maxlength', String(MAX));

  await forceValue(win, 'Reply in your own words', 'y'.repeat(MAX + 5));
  await expect(win.getByRole('main').getByRole('alert')).toHaveText(
    'Only the first 20,000 characters are kept.',
  );
  const [row] = await openQuestions(win);
  await expect
    .poll(async () => {
      const s = await win.evaluate(
        (sid) => (globalThis as unknown as { apoco: Bridge }).apoco.getSession(sid),
        row?.id ?? '',
      );
      return s?.draft.length;
    })
    .toBe(MAX);
});
