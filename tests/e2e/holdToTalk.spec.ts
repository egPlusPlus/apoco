/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page,
} from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { APP_ARGS_WITH_KEYRING, startWithFakeKey } from './fakeKey';
import { fakeOnnx, fakePiperConfig, fakeWhisper } from '../support/voiceFakes';

// Written from the voice-02b entry. The page's mic is a synthesized stream (see speak(): a
// second of tone, then silence, looped); APOCO_TEST_WHISPER=fake turns every utterance into a
// fixed line, and APOCO_TEST_CLAUDE=fake streams a scripted tutor reply. No real mic, model
// or key.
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
  navigator: {
    mediaDevices: {
      getUserMedia(c: unknown): Promise<Stream>;
      enumerateDevices(): Promise<{ kind: string; label: string }[]>;
    };
    permissions: { query(d: { name: string }): Promise<{ state: string }> };
  };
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
    chromiumSandbox: true,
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

/** Asks a question, waits for the tutor's scripted reply (unless told not to), and turns voice mode on. */
async function openSession(win: Page, waitForReply = true) {
  await nav(win, 'Home');
  const ask = win.getByPlaceholder('What’s on your mind?');
  await ask.fill('What is cache-aside?');
  await ask.press('Enter');
  if (waitForReply) {
    await expect(win.getByTestId('message-tutor')).toHaveCount(1, { timeout: 20_000 });
    await expect(win.getByTestId('streaming')).toHaveCount(0);
  }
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

test('letting go anywhere in the window ends the hold, even off the button without capture', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, true);
  const hold = await openSession(win);
  await speak(win);

  await hold.hover();
  await win.mouse.down();
  await expect.poll(() => liveTracks(win)).toBe(1);
  // The layout can move the button from under the pointer (a sent message lands above it);
  // the release must not depend on pointer capture carrying the up back to it.
  await hold.evaluate((b) => {
    (b as unknown as { releasePointerCapture(id: number): void }).releasePointerCapture(1);
  });
  const box = await hold.boundingBox();
  await win.mouse.move((box?.x ?? 0) - 200, (box?.y ?? 0) - 150);
  await win.mouse.up();
  await expect(hold).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => liveTracks(win)).toBe(0);
});

test('leaving the screen while holding stops the mic (unmount), with no blur first', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, true);
  const hold = await openSession(win);
  await speak(win);

  await hold.focus();
  await win.keyboard.down('Space');
  await expect.poll(() => liveTracks(win)).toBe(1);
  // A synthetic click: the sidebar navigates without taking focus from the held control.
  await win
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('button', { name: 'Settings' })
    .dispatchEvent('click');
  await expect(win.getByTestId('hold-to-talk')).toHaveCount(0);
  await expect.poll(() => liveTracks(win)).toBe(0);
  await win.keyboard.up('Space');
});

test('the page going away while holding stops the mic (pagehide)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, true);
  const hold = await openSession(win);
  await speak(win);

  await hold.focus();
  await win.keyboard.down('Space');
  await expect.poll(() => liveTracks(win)).toBe(1);
  await win.evaluate(() => {
    const g = globalThis as unknown as Page$;
    g.dispatchEvent(new g.Event('pagehide'));
  });
  await expect(hold).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => liveTracks(win)).toBe(0);
  await win.keyboard.up('Space');
});

test('quick taps, released while the mic is still opening, leave no mic running', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, true);
  const hold = await openSession(win);
  await speak(win);

  await hold.hover();
  for (const ms of [0, 15, 30, 45, 60, 75]) {
    await win.mouse.down();
    if (ms > 0) await win.waitForTimeout(ms);
    await win.mouse.up();
  }
  await expect(hold).toHaveAttribute('aria-pressed', 'false');
  await win.waitForTimeout(1_000);
  expect(await liveTracks(win)).toBe(0);
});

test('a transcript that lands while the tutor is still replying waits in the composer', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, false);
  const hold = await openSession(win, false);
  await speak(win);
  await expect(win.getByTestId('streaming')).toHaveCount(1);

  await hold.hover();
  await win.mouse.down();
  await expect(win.locator('#reply')).toHaveValue(SAID, { timeout: 15_000 });
  // Still replying when it landed, so it was kept, not sent: no send was even tried.
  await expect(win.getByTestId('streaming')).toHaveCount(1);
  await win.mouse.up();
  expect(userMessages(dataDir)).toEqual([]);
  await expect(win.getByTestId('streaming')).toHaveCount(0, { timeout: 20_000 });
  await expect(win.locator('#reply')).toHaveValue(SAID);
  expect(userMessages(dataDir)).toEqual([]);
  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  const sends = db.prepare("SELECT count(*) AS n FROM spans WHERE name = 'session.send'").get();
  db.close();
  expect(sends).toEqual({ n: 0 });
});

/**
 * How far Hold to talk drifts from where it first sat, sampled until the tutor's reply finishes
 * streaming: a press aimed at the button while text streams in must land on it (bug-027). Page
 * scrolling moves in whole pixels, so a fraction of one is the most a still button can drift.
 */
async function holdDriftWhileStreaming(win: Page, hold: Locator, from?: { x: number; y: number }) {
  await expect(win.getByTestId('streaming')).toHaveCount(1);
  const first = from ?? (await hold.boundingBox());
  expect(first).not.toBeNull();
  let drift = 0;
  let samples = 0;
  while ((await win.getByTestId('streaming').count()) > 0) {
    const box = await hold.boundingBox();
    if (box !== null && first !== null) {
      drift = Math.max(drift, Math.abs(box.x - first.x), Math.abs(box.y - first.y));
      samples++;
    }
    await win.waitForTimeout(50);
  }
  expect(samples).toBeGreaterThan(10);
  return drift;
}

// bug-027: each streamed line used to push the composer down, so a press aimed at the button
// could land beside it.
test('Hold to talk stays put while the tutor’s reply streams in', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, false);
  const hold = await openSession(win, false);
  expect(await holdDriftWhileStreaming(win, hold)).toBeLessThan(1);
});

test('in a window too short for the thread, Hold to talk stays in view and put while it streams', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, false);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 420);
  });
  await expect.poll(() => win.evaluate('innerHeight')).toBe(420);
  const hold = await openSession(win, false);
  expect(await holdDriftWhileStreaming(win, hold)).toBeLessThan(1);
  const box = await hold.boundingBox();
  expect(box).not.toBeNull();
  expect((box?.y ?? Infinity) + (box?.height ?? 0)).toBeLessThanOrEqual(420);
});

async function windowHeight(app: ElectronApplication, win: Page, height: number) {
  await app.evaluate(({ BrowserWindow }, h) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, h);
  }, height);
  await expect.poll(() => win.evaluate('innerHeight')).toBe(height);
}

// bug-027 review: a later turn's message and reply land above an on-screen composer; the press
// that comes the moment the reply starts must still find Hold to talk where it was.
test('on a second and third turn, a press as the reply starts lands on Hold to talk', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, false);
  await windowHeight(app, win, 500);
  const hold = await openSession(win);
  await win.evaluate('scrollTo(0, 1e6)');
  for (const turn of ['A second message', 'A third message']) {
    const before = await hold.boundingBox();
    expect(before).not.toBeNull();
    if (before === null) return;
    const x = before.x + before.width / 2;
    const y = before.y + before.height / 2;
    await win.locator('#reply').fill(turn);
    await win.locator('#reply').press('Enter');
    await expect(win.getByTestId('streaming')).toHaveCount(1);
    const landsOn = await win.evaluate(
      `document.elementFromPoint(${String(x)}, ${String(y)})?.closest('[data-testid=hold-to-talk]') !== null`,
    );
    expect(landsOn).toBe(true);
    expect(await holdDriftWhileStreaming(win, hold, before)).toBeLessThan(1);
  }
});

// bug-027 review: page scroll offsets snap to device pixels, so each correction is off by a
// fraction; the fractions must not add up over a long reply. Lines 17.19 px tall are added
// straight to the last message, 40 of them, a frame apart.
for (const factor of [1, 1.25]) {
  test(`at ${String(factor * 100)}% zoom, 40 lines streamed in leave Hold to talk within a pixel`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
    const { app, win } = await launch(dataDir);
    await setUpVoice(app, win, false);
    await windowHeight(app, win, 420);
    await app.evaluate(({ BrowserWindow }, f) => {
      BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(f);
    }, factor);
    await expect.poll(() => win.evaluate('devicePixelRatio')).toBe(factor);
    await openSession(win);
    await win.evaluate('scrollTo(0, 1e6)');
    const drift = await win.evaluate<number>(`new Promise((done) => {
      const hold = document.querySelector('[data-testid=hold-to-talk]');
      const last = document.querySelector('.thread > li:last-child');
      const start = hold.getBoundingClientRect().top;
      let worst = 0;
      let lines = 0;
      const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const step = async () => {
        const line = document.createElement('div');
        line.style.height = '17.19px';
        last.appendChild(line);
        await frame();
        worst = Math.max(worst, Math.abs(hold.getBoundingClientRect().top - start));
        if (++lines < 40) void step();
        else done(worst);
      };
      void step();
    })`);
    expect(drift).toBeLessThan(1);
  });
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

// bug-018: voice replies are text-only (owner decision 2026-12-10).
test('a spoken reply leaves a pasted image in the composer for the next typed send', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  await setUpVoice(app, win, false);
  const hold = await openSession(win);
  await pasteImage(win);
  await speak(win);

  await hold.hover();
  await win.mouse.down();
  await expect(win.getByTestId('message-user')).toHaveText([SAID], { timeout: 15_000 });
  await win.mouse.up();
  await expect(hold).toHaveAttribute('aria-pressed', 'false');
  await expect(win.getByTestId('streaming')).toHaveCount(0, { timeout: 20_000 });

  const linked = (via: string) => {
    const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
    const rows = db
      .prepare("SELECT attachment_id FROM messages WHERE role = 'user' AND via = ?")
      .all(via) as unknown as { attachment_id: string | null }[];
    db.close();
    return rows.map((r) => r.attachment_id);
  };
  expect(linked('voice')).toEqual([null]);
  await expect(win.getByTestId('attachment-pending').locator('img')).toBeVisible();

  const reply = win.locator('#reply');
  await reply.fill('And here is my sketch');
  await reply.press('Enter');
  await expect(win.getByTestId('attachment-pending')).toHaveCount(0);
  await expect.poll(() => linked('typed').filter((id) => id !== null).length).toBe(1);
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

  // Checks answer the same way: nothing but the mic shows as granted, no camera is named.
  const checks = await win.evaluate(async () => {
    const g = globalThis as unknown as Page$;
    const state = async (name: string) => (await g.navigator.permissions.query({ name })).state;
    const devices = await g.navigator.mediaDevices.enumerateDevices();
    return {
      microphone: await state('microphone'),
      camera: await state('camera'),
      notifications: await state('notifications'),
      geolocation: await state('geolocation'),
      cameras: devices.filter((d) => d.kind === 'videoinput').map((d) => d.label),
    };
  });
  expect(checks).toMatchObject({
    microphone: 'granted',
    camera: 'denied',
    notifications: 'denied',
    geolocation: 'denied',
  });
  expect(checks.cameras.every((label) => label === '')).toBe(true);
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
