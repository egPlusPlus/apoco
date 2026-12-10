/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeOnnx, fakePiperConfig, fakeWhisper } from '../support/voiceFakes';

// Written from the voice-01 entry. The open dialog is stubbed in main, so the window only ever
// sees what main's dialog returned. Model files are fake: a few bytes with the right magic.

const opened: ElectronApplication[] = [];

test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

async function launch(dataDir: string) {
  const app = await electron.launch({
    args: ['.'],
    env: { ...process.env, APOCO_DATA_DIR: dataDir, APOCO_ENV: 'ci' },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await win
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('button', { name: 'Settings' })
    .click();
  await expect(win.getByRole('heading', { name: 'Voice' })).toBeVisible();
  return { app, win };
}

/** Makes main's next open dialog return this path (or a cancel). */
async function nextPick(app: ElectronApplication, path: string | undefined): Promise<void> {
  await app.evaluate(({ dialog }, picked) => {
    const answer = () =>
      Promise.resolve(
        picked === undefined
          ? { canceled: true, filePaths: [] }
          : { canceled: false, filePaths: [picked] },
      );
    Object.assign(dialog, { showOpenDialog: answer });
  }, path);
}

function models() {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-e2e-models-'));
  const put = (name: string, bytes: Buffer | string) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
  return { dir, put };
}

test('Settings accepts a ggml model and a Piper voice with its json, and keeps them', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { put } = models();
  const bin = put('ggml-tiny.en.bin', fakeWhisper());
  const onnx = put('en_US-test-medium.onnx', fakeOnnx());
  put('en_US-test-medium.onnx.json', fakePiperConfig(22050));

  const { app, win } = await launch(dataDir);
  const status = win.getByTestId('voice-status');
  await expect(status).toHaveText(
    'Voice mode turns on once both models are added and pass their checks.',
  );

  await nextPick(app, bin);
  await win.getByRole('button', { name: 'Choose Whisper model…' }).click();
  await expect(win.getByTestId('voice-whisper-model')).toHaveText('ggml-tiny.en.bin');
  await expect(status).not.toHaveText('Voice mode is ready.');

  await nextPick(app, onnx);
  await win.getByRole('button', { name: 'Choose Piper voice…' }).click();
  await expect(win.getByTestId('voice-piper-model')).toHaveText('en_US-test-medium.onnx');
  await expect(status).toHaveText('Voice mode is ready.');

  // The window never learns the folder.
  const seen = await win.evaluate(() =>
    (globalThis as unknown as { apoco: { voiceStatus(): Promise<unknown> } }).apoco.voiceStatus(),
  );
  expect(seen).toEqual({
    whisper: { name: 'ggml-tiny.en.bin', state: 'ok' },
    piper: { name: 'en_US-test-medium.onnx', state: 'ok' },
  });

  await app.close();
  opened.splice(0);
  const again = await launch(dataDir);
  await expect(again.win.getByTestId('voice-whisper-model')).toHaveText('ggml-tiny.en.bin');
  await expect(again.win.getByTestId('voice-status')).toHaveText('Voice mode is ready.');
});

test('a stored model overwritten between runs turns voice off with a note in Settings', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { put } = models();
  const bin = put('ggml-tiny.en.bin', fakeWhisper());
  const onnx = put('en_US-test-medium.onnx', fakeOnnx());
  put('en_US-test-medium.onnx.json', fakePiperConfig(22050));

  const { app, win } = await launch(dataDir);
  await nextPick(app, bin);
  await win.getByRole('button', { name: 'Choose Whisper model…' }).click();
  await expect(win.getByTestId('voice-whisper-model')).toHaveText('ggml-tiny.en.bin');
  await nextPick(app, onnx);
  await win.getByRole('button', { name: 'Choose Piper voice…' }).click();
  await expect(win.getByTestId('voice-status')).toHaveText('Voice mode is ready.');
  await app.close();
  opened.splice(0);

  writeFileSync(bin, 'junk where the model was');
  const again = await launch(dataDir);
  await expect(again.win.getByTestId('voice-whisper-note')).toHaveText(
    ' · this file changed since you added it, so voice is off. Choose it again.',
  );
  await expect(again.win.getByTestId('voice-piper-note')).toHaveCount(0);
  await expect(again.win.getByTestId('voice-status')).toHaveText(
    'Voice mode turns on once both models are added and pass their checks.',
  );
});

test('Settings refuses a ggml-named file without the GGML bytes, and a voice without its json', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { put } = models();
  const fake = put('ggml-base.en.bin', 'this is not a whisper model, only its name is');
  const lonely = put('en_US-alone.onnx', fakeOnnx());

  const { app, win } = await launch(dataDir);

  await nextPick(app, fake);
  await win.getByRole('button', { name: 'Choose Whisper model…' }).click();
  await expect(win.getByTestId('voice-whisper-message')).toHaveText(
    'That isn’t a Whisper ggml model (it doesn’t start with the GGML bytes). Nothing was changed.',
  );
  await expect(win.getByTestId('voice-whisper-model')).toHaveCount(0);

  await nextPick(app, lonely);
  await win.getByRole('button', { name: 'Choose Piper voice…' }).click();
  await expect(win.getByTestId('voice-piper-message')).toHaveText(
    'Piper needs the voice’s .onnx.json beside it, with the same name. Nothing was changed.',
  );
  await expect(win.getByTestId('voice-piper-model')).toHaveCount(0);

  // Closing the dialog changes nothing and says nothing.
  await nextPick(app, undefined);
  await win.getByRole('button', { name: 'Choose Piper voice…' }).click();
  await expect(win.getByTestId('voice-piper-message')).toHaveText('');
  await expect(win.getByTestId('voice-status')).not.toHaveText('Voice mode is ready.');
});

test('the window cannot hand main a path to read', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const { app, win } = await launch(dataDir);
  // A dialog that opened would reject the call instead of answering malformed.
  await app.evaluate(({ dialog }) => {
    Object.assign(dialog, {
      showOpenDialog: () => Promise.reject(new Error('dialog opened')),
    });
  });
  const result = await win.evaluate(() =>
    (
      globalThis as unknown as { apoco: { pickVoiceModel(k: unknown): Promise<unknown> } }
    ).apoco.pickVoiceModel('/etc/passwd'),
  );
  expect(result).toEqual({ ok: false, error: 'malformed' });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
