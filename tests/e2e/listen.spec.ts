/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fakeWhisper } from '../support/voiceFakes';

// Written from the voice-02a entry. APOCO_TEST_WHISPER=fake makes main answer every utterance
// with a fixed line instead of running whisper-cli; the model file is a few fake bytes. The
// audio is synthesized in the window, so no microphone is used.
const FAKE_TRANSCRIPT = 'Cache-aside loads the value on a miss.';

const opened: ElectronApplication[] = [];
test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function launch(dataDir: string, whisper: 'fake' | undefined) {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env['APOCO_TEST_WHISPER'];
  const app = await electron.launch({
    chromiumSandbox: true,
    args: ['.'],
    env: {
      ...env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      ...(whisper === undefined ? {} : { APOCO_TEST_WHISPER: whisper }),
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  return { app, win };
}

/** Adds a fake Whisper model through main's own dialog, stubbed to pick it. */
async function addWhisper(
  app: ElectronApplication,
  win: Awaited<ReturnType<typeof launch>>['win'],
) {
  const path = join(mkdtempSync(join(tmpdir(), 'apoco-e2e-models-')), 'ggml-tiny.en.bin');
  writeFileSync(path, fakeWhisper());
  await app.evaluate(({ dialog }, picked) => {
    Object.assign(dialog, {
      showOpenDialog: () => Promise.resolve({ canceled: false, filePaths: [picked] }),
    });
  }, path);
  const added = await win.evaluate(() =>
    (
      globalThis as unknown as { apoco: { pickVoiceModel(k: string): Promise<{ ok: boolean }> } }
    ).apoco.pickVoiceModel('whisper'),
  );
  expect(added.ok).toBe(true);
}

interface Heard {
  start: unknown;
  answers: unknown[];
  stop: unknown;
}

/**
 * In the window: starts a listen, sends a second of a tone then 900 ms of silence in 100 ms
 * chunks of 16 kHz Int16, then releases, and returns every answer.
 */
function holdAndSpeak(win: Awaited<ReturnType<typeof launch>>['win']): Promise<Heard> {
  return win.evaluate(async () => {
    interface Bridge {
      startListening(): Promise<{ ok: boolean; listenId?: string }>;
      sendPcm(c: { listenId: string; pcm: Uint8Array }): Promise<unknown>;
      stopListening(id: string): Promise<unknown>;
    }
    const bridge = (globalThis as unknown as { apoco: Bridge }).apoco;
    const start = await bridge.startListening();
    if (!start.ok || start.listenId === undefined) return { start, answers: [], stop: null };
    const answers: unknown[] = [];
    for (let chunk = 0; chunk < 19; chunk++) {
      const pcm = new Uint8Array(3_200);
      const view = new DataView(pcm.buffer);
      for (let i = 0; i < 1_600; i++) {
        const t = chunk * 1_600 + i;
        const s = chunk < 10 ? Math.round(Math.sin((2 * Math.PI * 220 * t) / 16_000) * 9_000) : 0;
        view.setInt16(i * 2, s, true);
      }
      answers.push(await bridge.sendPcm({ listenId: start.listenId, pcm }));
    }
    const stop = await bridge.stopListening(start.listenId);
    return { start, answers, stop };
  });
}

test('held-mic audio comes back as a transcript to the window, and nothing of it is kept', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir, 'fake');
  await addWhisper(app, win);

  const heard = await holdAndSpeak(win);
  expect(heard.start).toMatchObject({ ok: true });
  const said = heard.answers.filter((a) => (a as { transcript: unknown }).transcript !== null);
  expect(said).toEqual([{ ok: true, transcript: { ok: true, text: FAKE_TRANSCRIPT } }]);
  // The 18th chunk ends at 1.8 s: a second of speech, then the 800 ms pause.
  expect(heard.answers.findIndex((a) => a === said[0])).toBe(17);
  // Released after the pause: nothing left to transcribe, and the listen is over.
  expect(heard.stop).toEqual({ ok: true, transcript: null });

  await app.close();
  opened.splice(0);

  // Spans keep sizes and durations; neither the logs nor the database hold the words.
  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  const spans = db
    .prepare("SELECT name, attributes FROM spans WHERE name LIKE 'voice.%' ORDER BY start_ms")
    .all() as { name: string; attributes: string }[];
  db.close();
  expect(spans.map((s) => s.name)).toEqual(['voice.model.add', 'voice.listen', 'voice.transcribe']);
  expect(JSON.parse(spans[2]?.attributes ?? '{}')).toEqual({
    'voice.audio_ms': 1_800,
    'voice.text_chars': FAKE_TRANSCRIPT.length,
    'voice.outcome': 'ok',
  });
  const stored = [
    readFileSync(join(dataDir, 'tutor.db')),
    ...readdirSync(join(dataDir, 'logs')).map((f) => readFileSync(join(dataDir, 'logs', f))),
  ];
  for (const bytes of stored) expect(bytes.includes(FAKE_TRANSCRIPT)).toBe(false);
  // No audio file was written anywhere in the data folder.
  const files = readdirSync(dataDir, { recursive: true }).map(String);
  expect(files.filter((f) => /\.(wav|pcm|raw)$/i.test(f))).toEqual([]);
});

test('without a Whisper model, or in CI without the fake, listening is unavailable', async () => {
  const noModel = await launch(mkdtempSync(join(tmpdir(), 'apoco-e2e-')), 'fake');
  expect((await holdAndSpeak(noModel.win)).start).toEqual({ ok: false, error: 'unavailable' });
  await noModel.app.close();
  opened.splice(0);

  // CI never runs a real whisper-cli, even with a model in place.
  const noFake = await launch(mkdtempSync(join(tmpdir(), 'apoco-e2e-')), undefined);
  await addWhisper(noFake.app, noFake.win);
  expect((await holdAndSpeak(noFake.win)).start).toEqual({ ok: false, error: 'unavailable' });
});

test('a chunk that is not whole samples is refused at the boundary', async () => {
  const { app, win } = await launch(mkdtempSync(join(tmpdir(), 'apoco-e2e-')), 'fake');
  await addWhisper(app, win);
  const answers = await win.evaluate(async () => {
    interface Bridge {
      startListening(): Promise<{ ok: boolean; listenId: string }>;
      sendPcm(c: unknown): Promise<unknown>;
    }
    const bridge = (globalThis as unknown as { apoco: Bridge }).apoco;
    const { listenId } = await bridge.startListening();
    return [
      await bridge.sendPcm({ listenId, pcm: new Uint8Array(3) }),
      await bridge.sendPcm({ listenId, pcm: new Uint8Array(40_000) }),
      await bridge.sendPcm({ listenId, pcm: [1, 2] }),
      await bridge.sendPcm({ listenId, pcm: new Uint8Array(2) }),
    ];
  });
  expect(answers).toEqual([
    { ok: false, error: 'malformed' },
    { ok: false, error: 'malformed' },
    { ok: false, error: 'malformed' },
    { ok: true, transcript: null },
  ]);
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
