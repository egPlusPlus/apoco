/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { APP_ARGS_WITH_KEYRING, startWithFakeKey } from './fakeKey';
import { fakeOnnx, fakePiperConfig, fakeWhisper } from '../support/voiceFakes';

// Written from the voice-02b entry. Chromium's fake mic plays a WAV this test writes (a second
// of tone, then silence, looped); APOCO_TEST_WHISPER=fake turns every utterance into a fixed
// line, and APOCO_TEST_CLAUDE=fake streams a scripted tutor reply. No real mic, model or key.
const SAID = 'Cache-aside loads the value on a miss.';

// The page's DOM, typed by hand: the e2e project has no DOM lib.
interface Track {
  readonly readyState: string;
  stop(): void;
}
interface Stream {
  getTracks(): Track[];
}
interface Page$ {
  streams: Stream[];
  navigator: { mediaDevices: { getUserMedia(c: unknown): Promise<Stream> } };
  AudioContext: new (o: { sampleRate: number }) => {
    createBuffer(
      channels: number,
      length: number,
      rate: number,
    ): { copyToChannel(d: Float32Array, ch: number): void };
    createBufferSource(): {
      buffer: unknown;
      loop: boolean;
      connect(n: unknown): void;
      start(): void;
    };
    createMediaStreamDestination(): { stream: Stream };
  };
  dispatchEvent(e: unknown): boolean;
  Event: new (type: string) => unknown;
}

const opened: ElectronApplication[] = [];
test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function launch(dataDir: string, whisper: 'fake' | 'none' = 'fake') {
  const app = await electron.launch({
    // Chromium's fake capture device, so getUserMedia works without a real mic or a prompt.
    args: ['--use-fake-device-for-media-stream', ...APP_ARGS_WITH_KEYRING],
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
      APOCO_TEST_CLAUDE: 'fake',
      // With APOCO_ENV=ci and no fake, main never runs whisper: listening is unavailable.
      APOCO_TEST_WHISPER: whisper === 'fake' ? 'fake' : '',
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await startWithFakeKey(win);
  return { app, win };
}

/**
 * Makes the page's mic play a second of a 300 Hz tone at -10 dBFS, then two seconds of
 * silence, looped, and keeps every stream it hands out so the test can see the tracks stop.
 * (Chromium's --use-file-for-fake-audio-capture can't be used: Electron's sandboxed audio
 * service is refused the file.) Everything after getUserMedia is the app's own path.
 */
async function speak(win: Page) {
  await win.evaluate(() => {
    const g = globalThis as unknown as Page$;
    g.streams = [];
    g.navigator.mediaDevices.getUserMedia = () => {
      const ctx = new g.AudioContext({ sampleRate: 48_000 });
      const buffer = ctx.createBuffer(1, 48_000 * 3, 48_000);
      buffer.copyToChannel(
        Float32Array.from({ length: 48_000 * 3 }, (_, i) =>
          i < 48_000 ? Math.sin((2 * Math.PI * 300 * i) / 48_000) * 0.3 : 0,
        ),
        0,
      );
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      const out = ctx.createMediaStreamDestination();
      source.connect(out);
      source.start();
      g.streams.push(out.stream);
      return Promise.resolve(out.stream);
    };
  });
}

async function nav(win: Page, screen: 'Settings' | 'Home') {
  await win
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('button', { name: screen })
    .click();
}

/** Adds both fake models through Settings with main's dialog stubbed. */
async function setUpVoice(app: ElectronApplication, win: Page, reviewFirst: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-e2e-models-'));
  const bin = join(dir, 'ggml-tiny.en.bin');
  const onnx = join(dir, 'v.onnx');
  writeFileSync(bin, fakeWhisper());
  writeFileSync(onnx, fakeOnnx());
  writeFileSync(`${onnx}.json`, fakePiperConfig());
  await nav(win, 'Settings');
  for (const [path, button] of [
    [bin, 'Choose Whisper model…'],
    [onnx, 'Choose Piper voice…'],
  ] as const) {
    await app.evaluate(({ dialog }, picked) => {
      Object.assign(dialog, {
        showOpenDialog: () => Promise.resolve({ canceled: false, filePaths: [picked] }),
      });
    }, path);
    await win.getByRole('button', { name: button }).click();
  }
  await expect(win.getByTestId('voice-status')).toHaveText('Voice mode is ready.');
  const box = win.getByRole('checkbox', { name: 'Review what I said before sending' });
  await expect(box).toBeEnabled();
  await expect(box).not.toBeChecked();
  if (reviewFirst) {
    await box.check();
    await expect(box).toBeChecked();
  }
}

/** Asks a question, waits for the tutor's scripted reply, and turns voice mode on. */
async function openSession(win: Page) {
  await nav(win, 'Home');
  const ask = win.getByPlaceholder('What’s on your mind?');
  await ask.fill('What is cache-aside?');
  await ask.press('Enter');
  await expect(win.getByTestId('message-tutor')).toHaveCount(1, { timeout: 20_000 });
  await expect(win.getByTestId('streaming')).toHaveCount(0);
  await win.getByRole('button', { name: 'Voice mode' }).click();
  const hold = win.getByTestId('hold-to-talk');
  await expect(hold).toHaveText('Hold to talk');
  return hold;
}

const liveTracks = (win: Page) =>
  win.evaluate(
    () =>
      (globalThis as unknown as Page$).streams
        .flatMap((s) => s.getTracks())
        .filter((t) => t.readyState === 'live').length,
  );

/** What was sent as a spoken reply (the question asked on Home is the first, typed, message). */
const userMessages = (dataDir: string) => {
  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  const rows = db
    .prepare("SELECT text, via FROM messages WHERE role = 'user' AND via = 'voice'")
    .all();
  db.close();
  return rows;
};

test('holding the mic puts the transcript in the composer and sends it after the pause', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, false);
  const hold = await openSession(win);
  await speak(win);

  await hold.hover();
  await win.mouse.down();
  await expect(hold).toHaveAttribute('aria-pressed', 'true');
  await expect(win.getByTestId('message-user')).toHaveText([SAID], { timeout: 15_000 });
  expect(await liveTracks(win)).toBe(1);
  await win.mouse.up();

  await expect(hold).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => liveTracks(win)).toBe(0);
  await expect(win.locator('#reply')).toHaveValue('');
  expect(userMessages(dataDir)).toEqual([{ text: SAID, via: 'voice' }]);
});

test('with review-first on, the transcript waits in the composer until you send it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, true);
  const hold = await openSession(win);
  await speak(win);

  await hold.hover();
  await win.mouse.down();
  await expect(win.locator('#reply')).toHaveValue(SAID, { timeout: 15_000 });
  await win.mouse.up();
  await expect.poll(() => liveTracks(win)).toBe(0);
  // Well past the pause, nothing has been sent.
  await win.waitForTimeout(1_500);
  await expect(win.getByTestId('message-user')).toHaveCount(0);
  expect(userMessages(dataDir)).toEqual([]);

  await win.locator('#reply').press('Enter');
  await expect(win.getByTestId('message-user')).toHaveText([SAID]);
});

test('the window losing focus stops listening, like a release', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, true);
  const hold = await openSession(win);
  await speak(win);

  await hold.focus();
  await win.keyboard.down('Space');
  await expect(hold).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => liveTracks(win)).toBe(1);
  await win.evaluate(() => {
    const g = globalThis as unknown as Page$;
    g.dispatchEvent(new g.Event('blur'));
  });
  await expect(hold).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => liveTracks(win)).toBe(0);
  await win.keyboard.up('Space');
});

test('when main can’t listen, holding says voice isn’t set up, as the mic does', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir, 'none');
  await setUpVoice(app, win, false);
  const hold = await openSession(win);
  await speak(win);

  await hold.hover();
  await win.mouse.down();
  await expect(win.getByTestId('mic-notice')).toContainText('Voice mode isn’t set up yet.');
  await expect(win.getByRole('button', { name: 'Voice mode' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(hold).toHaveCount(0);
  await win.mouse.up();
  expect(await liveTracks(win)).toBe(0);
});

test('the app’s pages get the microphone and nothing else', async () => {
  const { win } = await launch(mkdtempSync(join(tmpdir(), 'apoco-e2e-')));
  const outcome = await win.evaluate(async () => {
    const g = globalThis as unknown as Page$;
    const tryGet = (c: unknown) =>
      g.navigator.mediaDevices.getUserMedia(c).then(
        (s) => {
          for (const t of s.getTracks()) t.stop();
          return 'allowed';
        },
        (e: unknown) => (e instanceof Error ? e.name : 'refused'),
      );
    return {
      audio: await tryGet({ audio: true }),
      video: await tryGet({ video: true }),
      both: await tryGet({ audio: true, video: true }),
    };
  });
  expect(outcome).toEqual({ audio: 'allowed', video: 'NotAllowedError', both: 'NotAllowedError' });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
