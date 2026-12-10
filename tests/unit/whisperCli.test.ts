/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WhisperCli,
  transcriptText,
  wavBytes,
  whisperArgs,
} from '../../src/main/voice/whisperCli.js';
import { tone } from '../support/pcm.js';

// whisper-cli is replaced by a small shell script: no real binary or model is ever run.

const clis: WhisperCli[] = [];
afterEach(() => {
  for (const cli of clis.splice(0)) cli.close();
});

/** The stub's own folder, as the shell sees it. */
const HERE = '$(dirname "$0")';

function stub(body: string): { binary: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-whisper-'));
  const binary = join(dir, 'whisper-cli');
  writeFileSync(binary, `#!/bin/sh\n${body}\n`);
  chmodSync(binary, 0o700);
  return { binary, dir };
}

function cli(binary: string, timeoutMs?: number): WhisperCli {
  const c = new WhisperCli({ binary, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  clis.push(c);
  return c;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('wavBytes', () => {
  it('is a 16 kHz mono 16-bit PCM WAV holding the samples', () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768]);
    const wav = wavBytes(samples);
    expect(wav.length).toBe(44 + 10);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(36 + 10);
    expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect(wav.readUInt32LE(16)).toBe(16);
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(28)).toBe(32_000);
    expect(wav.readUInt16LE(32)).toBe(2);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.toString('ascii', 36, 40)).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(10);
    expect([0, 1, 2, 3, 4].map((i) => wav.readInt16LE(44 + i * 2))).toEqual([
      0, 1, -1, 32767, -32768,
    ]);
  });
});

describe('transcriptText', () => {
  it('joins the lines and drops blank-audio markers', () => {
    expect(transcriptText(' Hello there.\n and again\n[BLANK_AUDIO]\n\n')).toBe(
      'Hello there. and again',
    );
    expect(transcriptText(' [BLANK_AUDIO]\n')).toBe('');
  });
});

describe('WhisperCli', () => {
  it('runs with fixed arguments, the audio as a WAV on stdin, and no shell', async () => {
    const { binary, dir } = stub(
      `printf '%s\\n' "$@" > "${HERE}/args"\nwc -c | tr -d ' ' > "${HERE}/bytes"\nprintf ' Cache-aside loads on a miss.\\n'`,
    );
    const samples = tone(100);
    const text = await cli(binary).transcribe('/models/ggml tiny; rm -rf.bin', samples);
    expect(text).toBe('Cache-aside loads on a miss.');
    expect(readFileSync(join(dir, 'args'), 'utf8').trimEnd().split('\n')).toEqual(
      whisperArgs('/models/ggml tiny; rm -rf.bin'),
    );
    expect(whisperArgs('m.bin')).toEqual([
      '-m',
      'm.bin',
      '-f',
      '-',
      '-np',
      '-nt',
      '-otxt',
      '-of',
      '-',
    ]);
    expect(Number(readFileSync(join(dir, 'bytes'), 'utf8'))).toBe(44 + samples.length * 2);
  });

  it('rejects when whisper-cli fails, and keeps working after', async () => {
    const { binary } = stub('cat > /dev/null\nexit 3');
    const c = cli(binary);
    await expect(c.transcribe('m.bin', tone(50))).rejects.toThrow('whisper-cli failed');
    await expect(c.transcribe('m.bin', tone(50))).rejects.toThrow('whisper-cli failed');
    expect(c.running).toBe(0);
  });

  it('rejects when the binary is gone', async () => {
    await expect(cli('/nonexistent/whisper-cli').transcribe('m.bin', tone(50))).rejects.toThrow(
      'whisper-cli failed',
    );
  });

  it('kills a run that passes its timeout', async () => {
    const { binary, dir } = stub(`echo $$ > "${HERE}/pid"\nexec sleep 30`);
    const started = Date.now();
    await expect(cli(binary, 300).transcribe('m.bin', tone(50))).rejects.toThrow(
      'whisper-cli failed',
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    await until(() => !alive(pid));
  });

  it('close() kills every running process and refuses new runs', async () => {
    const { binary, dir } = stub(`echo $$ > "${HERE}/pid"\nexec sleep 30`);
    const c = cli(binary);
    const run = c.transcribe('m.bin', tone(50));
    await until(() => {
      try {
        return readFileSync(join(dir, 'pid'), 'utf8').trim() !== '';
      } catch {
        return false;
      }
    });
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    expect(c.running).toBe(1);
    c.close();
    await expect(run).rejects.toThrow('whisper-cli failed');
    await until(() => !alive(pid));
    expect(c.running).toBe(0);
    await expect(c.transcribe('m.bin', tone(50))).rejects.toThrow('closed');
  });

  it('refuses output past 256 KB instead of buffering it', async () => {
    const { binary } = stub(`cat > /dev/null\nhead -c 300000 /dev/zero | tr '\\0' 'a'`);
    await expect(cli(binary).transcribe('m.bin', tone(50))).rejects.toThrow('whisper-cli failed');
  });

  it('times out with SIGKILL, so a run that ignores SIGTERM still dies', async () => {
    const { binary, dir } = stub(
      `trap '' TERM\necho $$ > "${HERE}/pid"\nwhile :; do sleep 0.05; done`,
    );
    const run = cli(binary, 300).transcribe('m.bin', tone(50));
    await expect(run).rejects.toThrow('whisper-cli failed');
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    await until(() => !alive(pid));
  });

  it('survives a whisper-cli that exits without reading its input', async () => {
    const { binary } = stub(`printf ' Early.\\n'\nexit 0`);
    // 30 s of audio: far more than a pipe holds, so writing it fails once the process is gone.
    const settled = await cli(binary)
      .transcribe('m.bin', tone(30_000))
      .then(
        (text) => text,
        (error: unknown) => (error instanceof Error ? error.message : 'rejected'),
      );
    expect(['Early.', 'whisper-cli failed']).toContain(settled);
  });

  it('cuts a transcript past the IPC limit', async () => {
    const { binary } = stub(`cat > /dev/null\nhead -c 9000 /dev/zero | tr '\\0' 'a'`);
    const text = await cli(binary).transcribe('m.bin', tone(50));
    expect(text.length).toBe(4_000);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
