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
import { APP_ARGS_WITH_KEYRING, startWithFakeKey } from './fakeKey';

// bug-027 review: keeping Hold to talk still while a reply streams must not hide what has focus
// or leave no room to read the thread, in short or zoomed windows. APOCO_TEST_CLAUDE=fake-markdown
// streams a reply with links in it; the key is fake and every request leaving the app is
// cancelled, so nothing reaches the network.

const opened: ElectronApplication[] = [];

test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** Thread pixels that must be readable at some scroll position: about three lines. */
const MIN_READABLE_PX = 80;

/** About 170 characters: the pinned question above the thread wraps to several lines. */
const LONG_QUESTION =
  `How does cache-aside work? ${'Explain the read and write paths. '.repeat(5)}`.trim();

async function launch(): Promise<{ app: ElectronApplication; win: Page }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const app = await electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
      APOCO_TEST_CLAUDE: 'fake-markdown',
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await expect(win.getByRole('heading', { level: 1 })).toBeVisible();
  await startWithFakeKey(win);
  await expect(win.getByRole('heading', { name: 'Apoco', level: 1 })).toBeVisible();
  await app.evaluate(({ session }) => {
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !details.url.startsWith('app://') });
    });
  });
  return { app, win };
}

async function resize(app: ElectronApplication, win: Page, height: number) {
  await app.evaluate(({ BrowserWindow }, h) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, h);
  }, height);
  await expect.poll(() => win.evaluate('innerHeight')).toBe(height);
}

async function zoom(app: ElectronApplication, win: Page, factor: number) {
  await app.evaluate(({ BrowserWindow }, f) => {
    BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(f);
  }, factor);
  await expect.poll(() => win.evaluate('devicePixelRatio')).toBe(factor);
}

/** Asks on Home and waits for the whole scripted reply. */
async function askAndWait(win: Page, question = 'What is cache-aside?') {
  const ask = win.getByPlaceholder('What’s on your mind?');
  await ask.fill(question);
  await ask.press('Enter');
  await expect(win.getByTestId('message-tutor')).toHaveCount(1, { timeout: 20_000 });
  await expect(win.getByTestId('streaming')).toHaveCount(0);
}

/** Pastes a small PNG into the reply box, as Cmd+V with an image on the clipboard would. */
async function pasteImage(win: Page) {
  await win.evaluate(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 32;
    canvas.getContext('2d').fillRect(0, 0, 64, 32);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'photo.png', { type: 'image/png' }));
    document.getElementById('reply').dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }),
    );
  })()`);
  await expect(win.getByTestId('attachment-pending').locator('img')).toBeVisible();
}

/**
 * The most thread, in CSS pixels, that shows uncovered at any one scroll position: scrolls the
 * page from top to bottom and, at each stop, hit-tests a column of points down the thread.
 */
function readableThread(win: Page): Promise<number> {
  return win.evaluate(`(() => {
    const thread = document.querySelector('.thread');
    const max = document.documentElement.scrollHeight - innerHeight;
    let best = 0;
    for (let y = 0; y <= max + 10; y += 10) {
      scrollTo(0, Math.min(y, max));
      const x = thread.getBoundingClientRect().left + 24;
      let rows = 0;
      for (let row = 0; row < innerHeight; row += 2) {
        const hit = document.elementFromPoint(x, row);
        if (hit !== null && thread.contains(hit)) rows += 2;
      }
      best = Math.max(best, rows);
    }
    scrollTo(0, 0);
    return best;
  })()`);
}

test('tabbing through a session in a short window never puts focus under anything', async () => {
  const { app, win } = await launch();
  await resize(app, win, 420);
  await askAndWait(win);
  await win.evaluate('scrollTo(0, 0)');
  await win.getByRole('button', { name: '← Home' }).focus();
  const hidden: string[] = [];
  for (let i = 0; i < 12; i++) {
    await win.keyboard.press('Tab');
    const covered = await win.evaluate<string | null>(`(() => {
      const el = document.activeElement;
      if (el === null || el === document.body) return null;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit !== null && el.contains(hit) ? null : el.outerHTML.slice(0, 80);
    })()`);
    if (covered !== null) hidden.push(covered);
  }
  expect(hidden).toEqual([]);
});

test('a short window with a long question and a pending image leaves room to read the reply', async () => {
  const { app, win } = await launch();
  await resize(app, win, 420);
  await askAndWait(win, LONG_QUESTION);
  await pasteImage(win);
  expect(await readableThread(win)).toBeGreaterThanOrEqual(MIN_READABLE_PX);
});

test('at 200% zoom the reply can still be read', async () => {
  const { app, win } = await launch();
  await resize(app, win, 800);
  await zoom(app, win, 2);
  await askAndWait(win, LONG_QUESTION);
  expect(await readableThread(win)).toBeGreaterThanOrEqual(MIN_READABLE_PX);
});

test('a long draft leaves room to read the reply', async () => {
  const { app, win } = await launch();
  await resize(app, win, 800);
  await askAndWait(win);
  await win
    .locator('#reply')
    .fill(Array.from({ length: 15 }, (_, i) => `line ${String(i + 1)}`).join('\n'));
  expect(await readableThread(win)).toBeGreaterThanOrEqual(MIN_READABLE_PX);
});
