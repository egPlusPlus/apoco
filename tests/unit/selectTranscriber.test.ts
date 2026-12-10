/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/shared/env.js';
import {
  FAKE_TRANSCRIPT,
  selectTranscriber,
  whisperBinary,
} from '../../src/main/voice/selectTranscriber.js';
import { tone } from '../support/pcm.js';

const MODEL = '/models/ggml-tiny.en.bin';

function host(isPackaged: boolean, root = '/nowhere') {
  return { isPackaged, getAppPath: () => join(root, 'app'), resourcesPath: join(root, 'res') };
}

/** An app folder whose vendor/whisper/whisper-cli is a stub that prints a fixed line. */
function appWithStub(): string {
  const root = mkdtempSync(join(tmpdir(), 'apoco-select-'));
  const dir = join(root, 'app', 'vendor', 'whisper');
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, 'whisper-cli');
  writeFileSync(bin, "#!/bin/sh\ncat > /dev/null\nprintf ' From the stub.\\n'\n");
  chmodSync(bin, 0o700);
  return root;
}

describe('selectTranscriber', () => {
  it('reads APOCO_TEST_WHISPER, and only "fake"', () => {
    expect(parseEnv({ APOCO_TEST_WHISPER: 'fake' }).APOCO_TEST_WHISPER).toBe('fake');
    expect(() => parseEnv({ APOCO_TEST_WHISPER: 'real' })).toThrow();
  });

  it('fakes whisper only with APOCO_ENV=ci, APOCO_TEST_WHISPER=fake and an unpackaged app', async () => {
    const fake = selectTranscriber(
      parseEnv({ APOCO_ENV: 'ci', APOCO_TEST_WHISPER: 'fake' }),
      host(false),
      () => MODEL,
    );
    expect(await (await fake.open())?.transcribe(tone(600))).toBe(FAKE_TRANSCRIPT);

    for (const [env, packaged] of [
      [{ APOCO_ENV: 'ci', APOCO_TEST_WHISPER: 'fake' }, true],
      [{ APOCO_ENV: 'ci' }, false],
    ] as const) {
      // Even with a whisper-cli in place: CI never runs a real one.
      const source = selectTranscriber(parseEnv(env), host(packaged, appWithStub()), () => MODEL);
      expect(await source.open()).toBeUndefined();
    }
  });

  it('the fake still needs a Whisper model that passed its check', async () => {
    const source = selectTranscriber(
      parseEnv({ APOCO_ENV: 'ci', APOCO_TEST_WHISPER: 'fake' }),
      host(false),
      () => undefined,
    );
    expect(await source.open()).toBeUndefined();
  });

  it('runs the whisper-cli that ships with the app, and the fake flag means nothing outside CI', async () => {
    expect(whisperBinary(host(true, '/r'))).toBe('/r/res/whisper/whisper-cli');
    expect(whisperBinary(host(false, '/r'))).toBe('/r/app/vendor/whisper/whisper-cli');
    const source = selectTranscriber(
      parseEnv({ APOCO_ENV: 'dev', APOCO_TEST_WHISPER: 'fake' }),
      host(false, appWithStub()),
      () => MODEL,
    );
    expect(await (await source.open())?.transcribe(tone(600))).toBe('From the stub.');
    source.close();
    expect(await source.open()).toBeUndefined();
  });

  it('is unavailable without the binary, or without a checked model', async () => {
    const dev = parseEnv({ APOCO_ENV: 'dev' });
    expect(await selectTranscriber(dev, host(false), () => MODEL).open()).toBeUndefined();
    expect(
      await selectTranscriber(dev, host(false, appWithStub()), () => undefined).open(),
    ).toBeUndefined();
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
