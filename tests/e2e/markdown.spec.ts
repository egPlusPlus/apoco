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

// Written from the chat-06 entry: tutor replies render as Markdown with raw HTML stripped, and
// links open in the default browser, never in the app. APOCO_TEST_CLAUDE=fake-markdown makes
// main stream a scripted reply (SCRIPTED_MARKDOWN_REPLY) with Markdown, raw HTML and links in
// it; the key is fake. shell.openExternal is stubbed in main, so no browser opens and nothing
// here reaches the network.

const opened: ElectronApplication[] = [];

test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** What the tests read and write on main's and the page's globals. */
interface Probe {
  __apocoOpened?: string[];
  __apocoInjected?: number;
  /** Every request the app's session made for anything but the app itself (all cancelled). */
  __apocoRequests?: string[];
  /** Every download the app's session started, and whether main refused it. */
  __apocoDownloads?: { url: string; refused: boolean }[];
}

/** The page's window, typed here because the tests compile without the DOM library. */
interface PageWindow {
  open(url: string): unknown;
  location: { href: string };
}

/** The page's document, as far as the download test uses it. */
interface PageDocument {
  createElement(tag: 'a'): { href: string; download: string; click(): void };
  body: { append(node: unknown): void };
}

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
  // Every address main hands to the default browser, instead of opening one.
  await app.evaluate(({ shell }) => {
    const probe = globalThis as unknown as Probe;
    probe.__apocoOpened = [];
    shell.openExternal = (url: string) => {
      probe.__apocoOpened?.push(url);
      return Promise.resolve();
    };
  });
  // Every request leaving the app's session, cancelled so nothing reaches the network, and
  // every download. Main's own will-download listener runs first, so `refused` is what it did.
  // Then this one cancels it too, with its save path in the temp data folder: if main's refusal
  // ever regresses, the test fails without writing into the real ~/Downloads.
  await app.evaluate(({ session }, folder) => {
    const probe = globalThis as unknown as Probe;
    probe.__apocoRequests = [];
    probe.__apocoDownloads = [];
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const outside = !details.url.startsWith('app://');
      if (outside) probe.__apocoRequests?.push(details.url);
      callback({ cancel: outside });
    });
    session.defaultSession.on('will-download', (event, item) => {
      probe.__apocoDownloads?.push({ url: item.getURL(), refused: event.defaultPrevented });
      item.setSavePath(`${folder}/test-download-${String(Date.now())}`);
      event.preventDefault();
      item.cancel();
    });
  }, dataDir);
  return { app, win };
}

function externallyOpened(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as Probe).__apocoOpened ?? []);
}

function outsideTraffic(
  app: ElectronApplication,
): Promise<{ requests: string[]; downloads: { url: string; refused: boolean }[] }> {
  return app.evaluate(() => {
    const probe = globalThis as unknown as Probe;
    return { requests: probe.__apocoRequests ?? [], downloads: probe.__apocoDownloads ?? [] };
  });
}

function windowCount(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
}

/** Asks a question and waits for the whole scripted reply. */
async function askAndWait(win: Page) {
  await win.getByLabel('What’s on your mind?').fill('How does cache-aside work?');
  await win.getByLabel('What’s on your mind?').press('Enter');
  const tutor = win.getByTestId('message-tutor');
  await expect(tutor).toContainText('What happens on a write?', { timeout: 20_000 });
  await expect(win.getByTestId('streaming')).toHaveCount(0);
  return tutor;
}

test('a tutor reply renders as Markdown, and its raw HTML is never rendered', async () => {
  const { win } = await launch();
  await win.getByLabel('What’s on your mind?').fill('How does cache-aside work?');
  await win.getByLabel('What’s on your mind?').press('Enter');

  // While it streams it is already Markdown.
  const streaming = win.getByTestId('streaming');
  await expect(streaming.getByRole('heading', { name: 'Cache-aside' })).toBeVisible();

  const tutor = win.getByTestId('message-tutor');
  await expect(tutor).toContainText('What happens on a write?', { timeout: 20_000 });
  await expect(tutor.getByRole('heading', { name: 'Cache-aside', level: 2 })).toBeVisible();
  await expect(tutor.locator('strong')).toHaveText('cache');
  await expect(tutor.locator('em')).toHaveText('database');
  await expect(tutor.locator('li')).toHaveText(['a miss', 'a fill']);
  await expect(tutor.locator('code')).toHaveText('get(key)');
  await expect(tutor.locator('script, img, iframe, [onerror]')).toHaveCount(0);
  await expect(win.locator('script', { hasText: 'apocoInjected' })).toHaveCount(0);
  expect(await win.evaluate(() => (globalThis as unknown as Probe).__apocoInjected)).toBe(
    undefined,
  );
  // Raw HTML shows as the text it is, never as elements.
  await expect(tutor).toContainText('<script>window.__apocoInjected=1</script>');
  await expect(tutor).toContainText('<img src="x" onerror="window.__apocoInjected=2">');
});

test('clicking a web link opens it in the default browser and the app stays put', async () => {
  const { app, win } = await launch();
  const tutor = await askAndWait(win);
  const appUrl = win.url();

  const link = tutor.getByRole('link', { name: 'the wiki' });
  await expect(link).toHaveAttribute('href', 'https://en.wikipedia.org/wiki/Cache');
  await link.click();

  await expect.poll(() => externallyOpened(app)).toEqual(['https://en.wikipedia.org/wiki/Cache']);
  expect(win.url()).toBe(appUrl);
  expect(await windowCount(app)).toBe(1);
  await expect(tutor.getByRole('heading', { name: 'Cache-aside' })).toBeVisible();
});

test('a javascript: link is plain text and clicking it does nothing', async () => {
  const { app, win } = await launch();
  const tutor = await askAndWait(win);
  const appUrl = win.url();

  await expect(tutor.getByRole('link', { name: 'this' })).toHaveCount(0);
  await tutor.getByText('this', { exact: true }).click();

  // Give a wrongly opened link time to show up before checking it didn't.
  await win.waitForTimeout(500);
  expect(await externallyOpened(app)).toEqual([]);
  expect(win.url()).toBe(appUrl);
  expect(await win.evaluate(() => (globalThis as unknown as Probe).__apocoInjected)).toBe(
    undefined,
  );
});

test('the page can open no windows and navigate nowhere; only web links reach the browser', async () => {
  const { app, win } = await launch();
  const appUrl = win.url();

  const results = await win.evaluate(() =>
    [
      'https://example.com/opened',
      'http://example.com/plain',
      'javascript:void(0)',
      'file:///etc/hosts',
      'app://apoco/',
      'mailto:a@example.com',
    ].map((url) => (globalThis as unknown as PageWindow).open(url) === null),
  );
  expect(results).toEqual([true, true, true, true, true, true]);
  const web = ['https://example.com/opened', 'http://example.com/plain'];
  await expect.poll(() => externallyOpened(app)).toEqual(web);
  expect(await windowCount(app)).toBe(1);

  await win.evaluate(() => {
    (globalThis as unknown as PageWindow).location.href = 'https://example.com/navigated';
  });
  await win.waitForTimeout(500);
  // Playwright keeps waiting for the navigation main cancelled, so ask main where the window is.
  expect(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()),
    ),
  ).toEqual([appUrl]);
  expect(await externallyOpened(app)).toEqual(web);
});

test('a link clicked with any modifier opens in the browser; nothing loads or downloads in the app', async () => {
  const { app, win } = await launch();
  const tutor = await askAndWait(win);
  const appUrl = win.url();
  const link = tutor.getByRole('link', { name: 'the wiki' });
  const wiki = 'https://en.wikipedia.org/wiki/Cache';

  // Alt+click is "download this link" in Chromium; each other way opens it too.
  const clicks: Parameters<typeof link.click>[0][] = [
    { modifiers: ['Alt'] },
    { modifiers: ['Shift'] },
    { modifiers: ['Meta'] },
    // On a Mac, Control+click is a right click: no click at all.
    ...(process.platform === 'darwin' ? [] : [{ modifiers: ['Control' as const] }]),
    { button: 'middle' },
  ];
  const expected: string[] = [];
  for (const click of clicks) {
    await link.click(click);
    expected.push(wiki);
    await expect
      .poll(() => externallyOpened(app), { message: JSON.stringify(click) })
      .toEqual(expected);
  }

  await win.waitForTimeout(500);
  expect(await outsideTraffic(app)).toEqual({ requests: [], downloads: [] });
  expect(win.url()).toBe(appUrl);
  expect(await windowCount(app)).toBe(1);
});

test('main refuses every download', async () => {
  const { app, win } = await launch();
  // A download the page starts itself (replies can't make one; this is main's backstop).
  await win.evaluate(() => {
    const doc = (globalThis as unknown as { document: PageDocument }).document;
    const a = doc.createElement('a');
    a.href = 'data:text/plain,hello';
    a.download = 'hello.txt';
    doc.body.append(a);
    a.click();
  });
  await expect
    .poll(async () => (await outsideTraffic(app)).downloads)
    .toEqual([{ url: 'data:text/plain,hello', refused: true }]);
  expect(await windowCount(app)).toBe(1);
});
