/* eslint-disable security/detect-non-literal-fs-filename -- every path is a fixed folder under /tmp/apoco-visual or the capture folder the run names */
import {
  _electron as electron,
  expect,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { FAKE_KEY } from '../../e2e/fakeKey';
import { fakeOnnx, fakePiperConfig, fakeWhisper } from '../../support/voiceFakes';
import { VisualCaptureError } from '../diff';
import { Recorder } from '../recorder';

// What the walk's parts share. Written from the css-01 entry: the *.spec.ts files beside this
// one drive one build (APOCO_VISUAL_APP) through every screen and state the stylesheet styles,
// and record each (Recorder) into APOCO_VISUAL_CAPTURE for compare.spec.ts. Each file is one
// part: one launch of the app with its own data folder, depending on no other part, so the
// parts run side by side (ops/e2e/run.sh, each with its own display and keyring) and one can
// be captured again alone. Run by scripts/check-no-visual-change, inside the e2e container
// only. Both builds walk exactly these steps, so anything that differs between their captures
// is the builds' doing. Every path the app can show is fixed (no mkdtemp), so both show the
// same text. Claude, the key verifier and whisper are the scripted fakes; the key is fake.

const Env = z.object({
  APOCO_VISUAL_APP: z.string().startsWith('/'),
  APOCO_VISUAL_CAPTURE: z.string().startsWith('/'),
  /** The walk file being run (ops/e2e/run.sh): its capture is filed under this name. */
  APOCO_VISUAL_PART: z.string().min(1),
});

/** Undoes Playwright's --password-store=basic so a key can be saved (see tests/e2e/fakeKey.ts). */
const REAL_KEYRING = join(__dirname, '..', '..', 'e2e', 'real-keyring.cjs');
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
export const QUESTION = 'How does cache-aside handle a write?';
/** A key the scripted Claude answers 401, as in tests/e2e/keyRejected.spec.ts. */
export const REVOKED_KEY = 'sk-ant-fake-e2e-revoked-0123456789-abcdefghij-RVKD';

type Verdict = 'accept' | 'reject';
type ClaudeMode = 'fake' | 'fake-markdown-all' | 'fake-stall' | 'offline';

const opened: ElectronApplication[] = [];
/** Closes any app a failed part left open: each part file runs this after its test. */
export async function closeOpened(): Promise<void> {
  for (const app of opened.splice(0)) await app.close();
}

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

/** One part's app, its window, and the recorder its states go to. */
export interface Part {
  readonly app: ElectronApplication;
  readonly win: Page;
  readonly r: Recorder;
}

/** Launches the build for the part `name`, with a fresh data folder of its own. */
export async function startPart(args: {
  name: string;
  verdict: Verdict;
  claude: ClaudeMode;
}): Promise<Part> {
  const env = Env.parse(process.env);
  // A part filed under another part's name would overwrite that part's capture.
  if (args.name !== env.APOCO_VISUAL_PART)
    throw new VisualCaptureError(
      `The walk file ${env.APOCO_VISUAL_PART} names its part ${args.name}; they must match.`,
    );
  const { app, win } = await launch({ ...args, appDir: env.APOCO_VISUAL_APP });
  const r = new Recorder(env.APOCO_VISUAL_CAPTURE, args.name);
  r.usePage(win);
  return { app, win, r };
}

/** Closes the part's app and writes its index: the last line of every part. */
export async function finishPart(part: Part): Promise<void> {
  await part.app.close();
  opened.splice(opened.indexOf(part.app), 1);
  part.r.finish();
}

async function launch(args: {
  appDir: string;
  name: string;
  verdict: Verdict;
  claude: ClaudeMode;
}): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    chromiumSandbox: true,
    args: ['-r', REAL_KEYRING, ...RASTER_SWITCHES, ...FRAME_SWITCHES, args.appDir],
    env: {
      ...process.env,
      APOCO_DATA_DIR: fixedDir(args.name, 'data'),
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

export async function setKey(win: Page, key: string): Promise<void> {
  const result = await win.evaluate(
    (text) =>
      (
        globalThis as unknown as { apoco: { setKey(k: string): Promise<{ ok: boolean }> } }
      ).apoco.setKey(text),
    key,
  );
  expect(result.ok).toBe(true);
}

export async function startWithKey(win: Page): Promise<void> {
  await setKey(win, FAKE_KEY.text);
  await win.reload();
  await expect(win.getByRole('heading', { name: 'Apoco', level: 1 })).toBeVisible();
}

export async function go(
  win: Page,
  screen: 'Home' | 'Notes' | 'Settings' | 'Agents',
): Promise<void> {
  await win
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('button', { name: screen, exact: true })
    .click();
}

/**
 * Makes main's next open dialog return this path, or (null) never answer. The promise that
 * never answers is kept on main's global object: left unreferenced, it is garbage-collected
 * with the IPC reply waiting on it, Electron then rejects the renderer's call ("reply was never
 * sent"), and the busy state being captured ends on its own, sooner on a loaded machine.
 */
export async function nextPick(app: ElectronApplication, path: string | null): Promise<void> {
  await app.evaluate(({ dialog }, picked) => {
    const never = new Promise<never>(() => undefined);
    const main = globalThis as unknown as { apocoVisualNever?: unknown[] };
    (main.apocoVisualNever ??= []).push(never);
    const answer = () =>
      picked === null ? never : Promise.resolve({ canceled: false, filePaths: [picked] });
    Object.assign(dialog, { showOpenDialog: answer });
  }, path);
}

/** Asks from Home; resolves once the session shows. */
export async function ask(win: Page): Promise<void> {
  await go(win, 'Home');
  const field = win.getByLabel('What’s on your mind?');
  await field.fill(QUESTION);
  await field.press('Enter');
  await expect(win.getByTestId('pinned-question')).toHaveText(QUESTION);
}

/** Waits for `count` tutor messages and no reply streaming. */
export async function repliesDone(win: Page, count: number): Promise<void> {
  await expect(win.getByTestId('message-tutor')).toHaveCount(count, { timeout: 60_000 });
  await expect(win.getByTestId('streaming')).toHaveCount(0);
}

/** Pastes a solid-colour PNG into the reply composer, as the OS would. */
export async function pasteImage(win: Page): Promise<void> {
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
export async function silentMicrophone(win: Page): Promise<void> {
  await win.evaluate(`(() => {
    navigator.mediaDevices.getUserMedia = () => {
      const ctx = new AudioContext({ sampleRate: 48000 });
      return Promise.resolve(ctx.createMediaStreamDestination().stream);
    };
  })()`);
}

/**
 * Adds the fake Whisper model and Piper voice through Settings. The models sit in the part's
 * own folder: parts run at the same time, and one must not empty a folder another is reading.
 */
export async function setUpVoice(part: string, app: ElectronApplication, win: Page): Promise<void> {
  const models = fixedDir(part, 'models');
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

/**
 * The state the later tutor parts start from, as the screens part leaves the app: a working
 * key, voice set up and Builder mode on (so the sidebar lists Agents).
 */
export async function tutorReady(part: string, app: ElectronApplication, win: Page): Promise<void> {
  await startWithKey(win);
  await go(win, 'Settings');
  await setUpVoice(part, app, win);
  await win.getByRole('switch', { name: 'Builder mode' }).click();
  await expect(win.getByRole('switch', { name: 'Builder mode' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
}

/** Two notes in a fixed folder (only the notes part uses it). */
export function notesFolder(): string {
  const dir = fixedDir('notes');
  put(dir, '01-caching.md', '# Caching\n\nCache-aside loads the value on a miss.\n');
  put(dir, 'ch2/02-sharding.markdown', '# Sharding\n\nSplit the keys across nodes.\n');
  return dir;
}

/** Page function: each note row's data-state. */
export function statesOf(rows: unknown[]): string[] {
  return rows.map(
    (row) =>
      (row as { getAttribute(name: string): string | null }).getAttribute('data-state') ?? '',
  );
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
