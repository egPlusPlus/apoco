/* eslint-disable security/detect-non-literal-fs-filename -- every path is a fixed folder under /tmp/apoco-visual or the capture folder the run names */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { FAKE_KEY } from '../e2e/fakeKey';
import { fakeOnnx, fakePiperConfig, fakeWhisper } from '../support/voiceFakes';
import { Recorder } from './recorder';

// Written from the css-01 entry: drives one build (APOCO_VISUAL_APP) through every screen and
// state the stylesheet styles, and records each (Recorder) into APOCO_VISUAL_CAPTURE for
// compare.spec.ts. Run by scripts/check-no-visual-change, inside the e2e container only. Both
// builds walk exactly these steps, so anything that differs between their captures is the
// builds' doing. Every path the app can show is fixed (no mkdtemp), so both show the same text.
// Claude, the key verifier and whisper are the scripted fakes; the key is fake.

const Env = z.object({
  APOCO_VISUAL_APP: z.string().startsWith('/'),
  APOCO_VISUAL_CAPTURE: z.string().startsWith('/'),
});

/** Undoes Playwright's --password-store=basic so a key can be saved (see tests/e2e/fakeKey.ts). */
const REAL_KEYRING = join(__dirname, '..', 'e2e', 'real-keyring.cjs');
/**
 * Chromium switches that make each frame's pixels depend only on the page: software rendering,
 * and every changed tile rasterized whole. Without them, the same tree rendered twice differed
 * by a few levels of anti-aliasing at rounded corners after a hover or focus change.
 */
const RASTER_SWITCHES = ['--disable-gpu', '--disable-partial-raster'];
/**
 * Frames as fast as they can be drawn, not 60 a second: every moment waits several frames for
 * the page to settle, so the display's pace was a sixth of a capture's time. The pixels are the
 * same either way.
 */
const FRAME_SWITCHES = ['--disable-frame-rate-limit', '--disable-gpu-vsync'];
/** Everything the app is pointed at lives here, at the same paths for both builds. */
const FIXED = '/tmp/apoco-visual';
const QUESTION = 'How does cache-aside handle a write?';
/** A key the scripted Claude answers 401, as in tests/e2e/keyRejected.spec.ts. */
const REVOKED_KEY = 'sk-ant-fake-e2e-revoked-0123456789-abcdefghij-RVKD';

type Verdict = 'accept' | 'reject';
type ClaudeMode = 'fake' | 'fake-markdown-all' | 'fake-stall' | 'offline';

const opened: ElectronApplication[] = [];
test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

/** A fresh, empty folder at a fixed path. */
function fixedDir(...parts: string[]): string {
  const dir = join(FIXED, ...parts);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function put(root: string, rel: string, content: string | Buffer): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

async function launch(args: {
  appDir: string;
  scenario: string;
  verdict: Verdict;
  claude: ClaudeMode;
}): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    chromiumSandbox: true,
    args: ['-r', REAL_KEYRING, ...RASTER_SWITCHES, ...FRAME_SWITCHES, args.appDir],
    env: {
      ...process.env,
      APOCO_DATA_DIR: fixedDir(args.scenario, 'data'),
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: args.verdict,
      APOCO_TEST_CLAUDE: args.claude === 'offline' ? '' : args.claude,
      APOCO_TEST_WHISPER: 'fake',
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await expect(win.getByRole('heading', { level: 1 })).toBeVisible();
  // Nothing leaves the app: a link would open the default browser.
  await app.evaluate(({ shell }) => {
    shell.openExternal = () => Promise.resolve();
  });
  return { app, win };
}

async function close(app: ElectronApplication): Promise<void> {
  await app.close();
  opened.splice(opened.indexOf(app), 1);
}

async function setKey(win: Page, key: string): Promise<void> {
  const result = await win.evaluate(
    (text) =>
      (
        globalThis as unknown as { apoco: { setKey(k: string): Promise<{ ok: boolean }> } }
      ).apoco.setKey(text),
    key,
  );
  expect(result.ok).toBe(true);
}

async function startWithKey(win: Page): Promise<void> {
  await setKey(win, FAKE_KEY.text);
  await win.reload();
  await expect(win.getByRole('heading', { name: 'Apoco', level: 1 })).toBeVisible();
}

async function go(win: Page, screen: 'Home' | 'Notes' | 'Settings' | 'Agents'): Promise<void> {
  await win
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('button', { name: screen, exact: true })
    .click();
}

/** Makes main's next open dialog return this path, or (null) never answer. */
async function nextPick(app: ElectronApplication, path: string | null): Promise<void> {
  await app.evaluate(({ dialog }, picked) => {
    const answer = () =>
      picked === null
        ? new Promise<never>(() => undefined)
        : Promise.resolve({ canceled: false, filePaths: [picked] });
    Object.assign(dialog, { showOpenDialog: answer });
  }, path);
}

/** Asks from Home; resolves once the session shows. */
async function ask(win: Page): Promise<void> {
  await go(win, 'Home');
  const field = win.getByLabel('What’s on your mind?');
  await field.fill(QUESTION);
  await field.press('Enter');
  await expect(win.getByTestId('pinned-question')).toHaveText(QUESTION);
}

/** Waits for `count` tutor messages and no reply streaming. */
async function repliesDone(win: Page, count: number): Promise<void> {
  await expect(win.getByTestId('message-tutor')).toHaveCount(count, { timeout: 60_000 });
  await expect(win.getByTestId('streaming')).toHaveCount(0);
}

/** Pastes a solid-colour PNG into the reply composer, as the OS would. */
async function pasteImage(win: Page): Promise<void> {
  await win.evaluate(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 200;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#2a9d8f';
    ctx.fillRect(0, 0, 320, 200);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'sketch.png', { type: 'image/png' }));
    document.getElementById('reply').dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }),
    );
  })()`);
  await expect(win.getByTestId('attachment-pending').locator('img')).toBeVisible();
}

/** Makes the page's microphone a silent stream (as tests/e2e/holdToTalk.spec.ts, minus the tone). */
async function silentMicrophone(win: Page): Promise<void> {
  await win.evaluate(`(() => {
    navigator.mediaDevices.getUserMedia = () => {
      const ctx = new AudioContext({ sampleRate: 48000 });
      return Promise.resolve(ctx.createMediaStreamDestination().stream);
    };
  })()`);
}

/** Adds the fake Whisper model and Piper voice through Settings. */
async function setUpVoice(app: ElectronApplication, win: Page): Promise<void> {
  const models = fixedDir('models');
  const bin = put(models, 'ggml-tiny.en.bin', fakeWhisper());
  const onnx = put(models, 'en_US-test-medium.onnx', fakeOnnx());
  put(models, 'en_US-test-medium.onnx.json', fakePiperConfig(22050));
  await nextPick(app, bin);
  await win.getByRole('button', { name: 'Choose Whisper model…' }).click();
  await expect(win.getByTestId('voice-whisper-model')).toHaveText('ggml-tiny.en.bin');
  await nextPick(app, onnx);
  await win.getByRole('button', { name: 'Choose Piper voice…' }).click();
  await expect(win.getByTestId('voice-status')).toHaveText('Voice mode is ready.');
}

/** Two notes in a fixed folder. */
function notesFolder(): string {
  const dir = fixedDir('notes');
  put(dir, '01-caching.md', '# Caching\n\nCache-aside loads the value on a miss.\n');
  put(dir, 'ch2/02-sharding.markdown', '# Sharding\n\nSplit the keys across nodes.\n');
  return dir;
}

test('captures every screen and state', async () => {
  const env = Env.parse(process.env);
  const appDir = env.APOCO_VISUAL_APP;
  const recorder = new Recorder(env.APOCO_VISUAL_CAPTURE);
  // Each scenario is a fresh app with its own data folder, so a new window to record.
  const recorderFor = (win: Page): Recorder => {
    recorder.usePage(win);
    return recorder;
  };

  await test.step('first run: no key, a key Anthropic rejects', async () => {
    const { app, win } = await launch({
      appDir,
      scenario: 'first-run',
      verdict: 'reject',
      claude: 'offline',
    });
    const r = recorderFor(win);
    await expect(win.getByTestId('key-gate')).toBeVisible();
    await r.state('key-gate');
    await go(win, 'Settings');
    await expect(win.getByRole('heading', { name: 'Claude API key' })).toBeVisible();
    await r.state('settings-key-missing');
    await win.getByLabel('API key', { exact: true }).fill(FAKE_KEY.text);
    await win.getByRole('button', { name: 'Save key' }).click();
    await expect(win.getByTestId('key-message')).toHaveText(
      'Anthropic rejected that key. Nothing was saved.',
    );
    await r.state('settings-key-invalid');
    await close(app);
  });

  await test.step('tutor: every screen with a working key', async () => {
    const { app, win } = await launch({
      appDir,
      scenario: 'tutor',
      verdict: 'accept',
      claude: 'fake-markdown-all',
    });
    const r = recorderFor(win);
    await startWithKey(win);
    await r.state('home');

    // A question near the length limit shows its count.
    const askField = win.getByLabel('What’s on your mind?');
    await askField.fill('cache '.repeat(3_300));
    await expect(win.getByTestId('ask-count')).toHaveText('19,800 / 20,000');
    await r.state('home-long-question');
    await askField.fill('');

    const mic = win.getByRole('button', { name: 'Voice mode' });
    await mic.click();
    await expect(win.getByTestId('mic-notice')).toBeVisible();
    await r.state('home-mic-notice');

    await go(win, 'Settings');
    await expect(win.getByTestId('key-status')).toHaveText(
      `Key saved · ending in ${FAKE_KEY.last4}`,
    );
    await expect(win.getByRole('region', { name: 'Usage this month' })).toBeVisible();
    await r.state('settings-key-ok');

    await win.getByRole('button', { name: 'Remove', exact: true }).click();
    const confirm = win.getByRole('alertdialog', { name: 'Remove API key' });
    await expect(confirm).toBeVisible();
    await r.state('settings-confirm-removal');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toHaveCount(0);

    await setUpVoice(app, win);
    await r.state('settings-voice-ready');

    await win.getByRole('switch', { name: 'Builder mode' }).click();
    await expect(win.getByRole('switch', { name: 'Builder mode' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await r.state('settings-builder-on');
    await go(win, 'Agents');
    await expect(win.getByRole('heading', { name: 'Agents', level: 1 })).toBeVisible();
    await expect(win.getByTestId('prompt-version')).toHaveText('Version 1 · default');
    await r.state('agents');

    await ask(win);
    await repliesDone(win, 1);
    await expect(win.getByTestId('message-tutor').locator('table')).toBeVisible();
    await r.state('session-markdown');

    await pasteImage(win);
    await r.state('session-pending-attachment');

    const reply = win.getByLabel('Reply in your own words');
    await reply.fill('Here is my sketch.');
    await reply.press('Enter');
    await repliesDone(win, 2);
    await expect(win.getByTestId('message-tutor').nth(1)).toContainText('I see your image/png');
    await r.state('session-image-sent');

    await win.getByRole('button', { name: 'Voice mode' }).click();
    await expect(win.getByTestId('hold-to-talk')).toBeVisible();
    await r.state('session-hold-to-talk');

    // Held from the keyboard, with a silent microphone so nothing is heard or transcribed.
    // Focus moving or the pointer leaving would release it, so only the state is captured.
    await silentMicrophone(win);
    const hold = win.getByTestId('hold-to-talk');
    await hold.focus();
    await win.keyboard.down('Space');
    await expect(hold).toHaveAttribute('aria-pressed', 'true');
    await r.state('session-holding', { still: true });
    await win.keyboard.up('Space');
    await expect(hold).toHaveAttribute('aria-pressed', 'false');

    await win.getByRole('button', { name: '← Home' }).click();
    await expect(win.getByRole('heading', { name: 'Your questions' })).toBeVisible();
    await r.state('home-questions');

    await go(win, 'Notes');
    await expect(win.getByRole('heading', { name: 'Notes folder' })).toBeVisible();
    await r.state('notes-empty');
    await nextPick(app, notesFolder());
    await win.getByRole('button', { name: 'Choose notes folder…' }).click();
    await expect(win.getByTestId('note-file')).toHaveCount(2);
    // Extraction runs on its own; wait until it is done so both builds show the same counts.
    await expect
      .poll(async () => win.getByTestId('note-file').evaluateAll(statesOf), { timeout: 60_000 })
      .toEqual(['current', 'current']);
    await expect(win.getByTestId('notes-extraction')).toHaveText('2 extracted · 0 queued', {
      timeout: 60_000,
    });
    await r.state('notes');

    // Controls disabled while main is busy: a folder dialog that never answers.
    await nextPick(app, null);
    await win.getByRole('button', { name: 'Change folder…' }).click();
    await expect(win.getByRole('button', { name: 'Choosing…' })).toBeDisabled();
    await r.state('notes-choosing');

    // And a key test that never answers.
    await go(win, 'Settings');
    // A stub for this capture only, as dialog is stubbed above: the app's own handler, which
    // registerIpc guards, is swapped for one that never answers so the busy state stays.
    // eslint-disable-next-line no-restricted-syntax -- test stub of a handler registerIpc made
    await app.evaluate(({ ipcMain }) => {
      // eslint-disable-next-line no-restricted-syntax -- test stub of a handler registerIpc made
      ipcMain.removeHandler('key:test');
      // eslint-disable-next-line no-restricted-syntax -- test stub of a handler registerIpc made
      ipcMain.handle('key:test', () => new Promise<never>(() => undefined));
    });
    await win.getByRole('button', { name: 'Test connection' }).click();
    await expect(win.getByRole('button', { name: 'Testing…' })).toBeDisabled();
    await r.state('settings-key-busy');
    await close(app);
  });

  await test.step('offline: a reply that could not be fetched', async () => {
    const { app, win } = await launch({
      appDir,
      scenario: 'offline',
      verdict: 'accept',
      claude: 'offline',
    });
    const r = recorderFor(win);
    await startWithKey(win);
    await ask(win);
    await expect(win.getByTestId('turn-problem')).toBeVisible({ timeout: 30_000 });
    await r.state('session-problem');
    await close(app);
  });

  await test.step('stall: a reply mid-stream', async () => {
    const { app, win } = await launch({
      appDir,
      scenario: 'stall',
      verdict: 'accept',
      claude: 'fake-stall',
    });
    const r = recorderFor(win);
    await startWithKey(win);
    await ask(win);
    await expect(win.getByRole('button', { name: 'Stop' })).toBeVisible();
    await r.state('session-streaming');
    await win.getByRole('button', { name: 'Stop' }).click();
    await expect(win.getByTestId('interrupted')).toBeVisible();
    await r.state('session-stopped');
    await close(app);
  });

  await test.step('revoked: a saved key Anthropic stops accepting', async () => {
    const { app, win } = await launch({
      appDir,
      scenario: 'revoked',
      verdict: 'accept',
      claude: 'fake',
    });
    const r = recorderFor(win);
    await startWithKey(win);
    await ask(win);
    await repliesDone(win, 1);
    await setKey(win, REVOKED_KEY);
    const reply = win.getByLabel('Reply in your own words');
    await reply.fill('It writes the database first.');
    await reply.press('Enter');
    const gate = win.getByTestId('key-gate');
    await expect(gate).toBeVisible();
    await r.state('key-gate-rejected');
    await gate.getByRole('button', { name: 'Open settings' }).click();
    await expect(win.getByTestId('key-status')).toHaveText(
      'The saved key isn’t working · ending in RVKD',
    );
    await r.state('settings-key-rejected');
    await close(app);
  });

  recorder.finish();
});

/** Page function: each note row's data-state. */
function statesOf(rows: unknown[]): string[] {
  return rows.map(
    (row) =>
      (row as { getAttribute(name: string): string | null }).getAttribute('data-state') ?? '',
  );
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
