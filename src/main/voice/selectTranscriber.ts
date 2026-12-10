import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppEnv } from '../../shared/env.js';
import type { Transcriber, TranscriberSource } from './listener.js';
import { WhisperCli } from './whisperCli.js';

/** What the fake transcriber hears in every utterance. */
export const FAKE_TRANSCRIPT = 'Cache-aside loads the value on a miss.';

/** Where the app finds whisper-cli: Electron's app and resources folders. */
export interface WhisperHost {
  readonly isPackaged: boolean;
  getAppPath(): string;
  readonly resourcesPath: string;
}

/** The arm64 whisper-cli that ships inside the app; unpackaged, the copy under vendor/. */
export function whisperBinary(host: WhisperHost): string {
  return host.isPackaged
    ? join(host.resourcesPath, 'whisper', 'whisper-cli')
    : join(host.getAppPath(), 'vendor', 'whisper', 'whisper-cli');
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Real whisper-cli, except with APOCO_ENV=ci, where it never runs: a fake that answers
 * FAKE_TRANSCRIPT when APOCO_TEST_WHISPER=fake and the app is unpackaged, otherwise nothing.
 * Either way voice needs a Whisper model that passed this run's check (whisperModel's path).
 */
export function selectTranscriber(
  env: AppEnv,
  host: WhisperHost,
  whisperModel: () => string | undefined,
): TranscriberSource {
  let closed = false;
  const ci = env.APOCO_ENV === 'ci';
  const fake = ci && env.APOCO_TEST_WHISPER === 'fake' && !host.isPackaged;
  const binary = whisperBinary(host);
  const cli = new WhisperCli({ binary });
  return {
    open: async (): Promise<Transcriber | undefined> => {
      const model = whisperModel();
      if (closed || model === undefined) return undefined;
      if (fake) return { transcribe: () => Promise.resolve(FAKE_TRANSCRIPT) };
      if (ci || !(await executable(binary))) return undefined;
      return { transcribe: (samples) => cli.transcribe(model, samples) };
    },
    close: () => {
      closed = true;
      cli.close();
    },
  };
}
