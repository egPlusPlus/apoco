/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkPiper, checkWhisper, sha256Of } from '../../src/main/voice/modelFiles.js';
import { fakeOnnx, fakePiperConfig, fakeWhisper, GGML, HPARAMS } from '../support/voiceFakes.js';

// Fake models only: a few bytes with the right magic. Real models are never downloaded.

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'apoco-voice-'));
}

function file(dir: string, name: string, bytes: Buffer | string): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

/** A sparse file: huge on paper, nothing on disk. Reading it all would take minutes. */
function sparse(dir: string, name: string, head: Buffer, size: number): string {
  const path = join(dir, name);
  const fd = openSync(path, 'w');
  writeSync(fd, head, 0, head.length, 0);
  ftruncateSync(fd, size);
  closeSync(fd);
  return path;
}

const HUGE = 64 * 1024 ** 3;

describe('checkWhisper', () => {
  it('accepts a ggml file and reports its hash, size and 16 kHz rate', async () => {
    const bytes = fakeWhisper();
    const path = file(tmp(), 'ggml-tiny.en.bin', bytes);
    expect(await checkWhisper(path)).toEqual({
      ok: true,
      model: { kind: 'whisper', path, size: bytes.length, sha256: sha(bytes), sampleRate: 16000 },
    });
  });

  it('goes by the magic bytes, not the name', async () => {
    const dir = tmp();
    expect((await checkWhisper(file(dir, 'my-model.dat', fakeWhisper()))).ok).toBe(true);
    const named = file(dir, 'ggml-base.en.bin', Buffer.concat([Buffer.from('GGUF'), HPARAMS]));
    expect(await checkWhisper(named)).toEqual({ ok: false, error: 'wrong-format' });
  });

  it.each([
    ['empty', Buffer.alloc(0)],
    ['part of the magic', GGML.subarray(0, 2)],
    ['the magic but not the hparams', Buffer.concat([GGML, HPARAMS.subarray(0, 20)])],
  ])('refuses a truncated file: %s', async (_label, bytes) => {
    const path = file(tmp(), 'ggml-tiny.bin', bytes);
    expect(await checkWhisper(path)).toEqual({ ok: false, error: 'truncated' });
  });

  it.each([
    ['big-endian magic', Buffer.concat([Buffer.from('ggml'), HPARAMS])],
    ['an ONNX file', Buffer.concat([fakeOnnx(), HPARAMS])],
    ['text', Buffer.from('not a model at all, just some words in a file')],
  ])('refuses the wrong magic: %s', async (_label, bytes) => {
    const path = file(tmp(), 'ggml-tiny.bin', bytes);
    expect(await checkWhisper(path)).toEqual({ ok: false, error: 'wrong-format' });
  });

  it('refuses a missing file, a folder and a pipe', async () => {
    const dir = tmp();
    expect(await checkWhisper(join(dir, 'nope.bin'))).toEqual({ ok: false, error: 'missing' });
    const folder = join(dir, 'ggml-folder.bin');
    mkdirSync(folder);
    expect(await checkWhisper(folder)).toEqual({ ok: false, error: 'not-a-file' });
    const fifo = join(dir, 'ggml-fifo.bin');
    execFileSync('mkfifo', [fifo]);
    // Opening a pipe for reading would block forever without a writer; it must not.
    expect(await checkWhisper(fifo)).toEqual({ ok: false, error: 'not-a-file' });
  });

  it('follows a symlink to a model, and refuses one to a folder or nowhere', async () => {
    const dir = tmp();
    const target = file(dir, 'real.bin', fakeWhisper());
    const link = join(dir, 'ggml-link.bin');
    symlinkSync(target, link);
    const result = await checkWhisper(link);
    expect(result.ok && result.model.path).toBe(link);

    const toFolder = join(dir, 'ggml-to-folder.bin');
    mkdirSync(join(dir, 'folder'));
    symlinkSync(join(dir, 'folder'), toFolder);
    expect(await checkWhisper(toFolder)).toEqual({ ok: false, error: 'not-a-file' });

    const dangling = join(dir, 'ggml-dangling.bin');
    symlinkSync(join(dir, 'gone.bin'), dangling);
    expect(await checkWhisper(dangling)).toEqual({ ok: false, error: 'missing' });
  });

  it('reads only the header of a huge file with the wrong magic, and never hashes it', async () => {
    const path = sparse(tmp(), 'ggml-huge.bin', Buffer.from('nope'), HUGE);
    let hashed = 0;
    const hash = (h: FileHandle) => {
      hashed += 1;
      return sha256Of(h);
    };
    expect(await checkWhisper(path, hash)).toEqual({ ok: false, error: 'wrong-format' });
    expect(hashed).toBe(0);
  });

  it('hashes the whole file only after the header passes', async () => {
    const path = sparse(tmp(), 'ggml-huge.bin', fakeWhisper(), HUGE);
    const result = await checkWhisper(path, () => Promise.resolve('a'.repeat(64)));
    expect(result).toEqual({
      ok: true,
      model: { kind: 'whisper', path, size: HUGE, sha256: 'a'.repeat(64), sampleRate: 16000 },
    });
  });

  it('reports a hash that fails as read-failed', async () => {
    const path = file(tmp(), 'ggml-tiny.bin', fakeWhisper());
    const result = await checkWhisper(path, () => Promise.reject(new Error('EIO')));
    expect(result).toEqual({ ok: false, error: 'read-failed' });
  });
});

describe('checkPiper', () => {
  function voice(config: string | null = fakePiperConfig(), onnx = fakeOnnx()) {
    const dir = tmp();
    const path = file(dir, 'en_US-test-medium.onnx', onnx);
    if (config !== null) file(dir, 'en_US-test-medium.onnx.json', config);
    return path;
  }

  it('accepts an .onnx with its .onnx.json and takes the sample rate from the json', async () => {
    const path = voice(fakePiperConfig(22050));
    expect(await checkPiper(path)).toEqual({
      ok: true,
      model: {
        kind: 'piper',
        path,
        size: fakeOnnx().length,
        sha256: sha(fakeOnnx()),
        sampleRate: 22050,
      },
    });
  });

  it('refuses a voice without its .onnx.json', async () => {
    expect(await checkPiper(voice(null))).toEqual({ ok: false, error: 'config-missing' });
  });

  it('refuses a .onnx.json that is a folder or a pipe as not a config file', async () => {
    const dir = tmp();
    const path = file(dir, 'v.onnx', fakeOnnx());
    mkdirSync(join(dir, 'v.onnx.json'));
    expect(await checkPiper(path)).toEqual({ ok: false, error: 'config-invalid' });

    const piped = file(dir, 'p.onnx', fakeOnnx());
    execFileSync('mkfifo', [join(dir, 'p.onnx.json')]);
    // A pipe in the json's place must not hang the open, and is not a missing config.
    expect(await checkPiper(piped)).toEqual({ ok: false, error: 'config-invalid' });
  });

  it.each([
    ['not JSON', '{ audio: '],
    ['no audio', JSON.stringify({ phoneme_id_map: { a: [1] } })],
    ['no sample rate', JSON.stringify({ audio: {}, phoneme_id_map: { a: [1] } })],
    ['a zero sample rate', fakePiperConfig(0)],
    ['a fractional sample rate', fakePiperConfig(22050.5)],
    [
      'a string sample rate',
      JSON.stringify({ audio: { sample_rate: '22050' }, phoneme_id_map: {} }),
    ],
    ['no phoneme map', JSON.stringify({ audio: { sample_rate: 22050 } })],
    ['an array', '[]'],
  ])('refuses a malformed .onnx.json: %s', async (_label, config) => {
    expect(await checkPiper(voice(config))).toEqual({ ok: false, error: 'config-invalid' });
  });

  it('refuses a valid config padded past 1 MiB', async () => {
    const padded = fakePiperConfig() + ' '.repeat(1024 * 1024);
    expect(JSON.parse(padded)).toBeTruthy();
    expect(await checkPiper(voice(padded))).toEqual({ ok: false, error: 'config-invalid' });
  });

  it('accepts a valid config padded to just under 1 MiB', async () => {
    const config = fakePiperConfig();
    const padded = config + ' '.repeat(1024 * 1024 - config.length);
    expect((await checkPiper(voice(padded))).ok).toBe(true);
  });

  it('refuses an oversized .onnx.json without parsing it', async () => {
    const dir = tmp();
    const path = file(dir, 'v.onnx', fakeOnnx());
    sparse(dir, 'v.onnx.json', Buffer.from('{'), HUGE);
    expect(await checkPiper(path)).toEqual({ ok: false, error: 'config-invalid' });
  });

  it('refuses an .onnx that is empty or does not start like ONNX', async () => {
    expect(await checkPiper(voice(fakePiperConfig(), Buffer.alloc(0)))).toEqual({
      ok: false,
      error: 'truncated',
    });
    expect(await checkPiper(voice(fakePiperConfig(), fakeWhisper()))).toEqual({
      ok: false,
      error: 'wrong-format',
    });
  });

  it('refuses a missing .onnx and a folder', async () => {
    const dir = tmp();
    expect(await checkPiper(join(dir, 'gone.onnx'))).toEqual({ ok: false, error: 'missing' });
    mkdirSync(join(dir, 'f.onnx'));
    file(dir, 'f.onnx.json', fakePiperConfig());
    expect(await checkPiper(join(dir, 'f.onnx'))).toEqual({ ok: false, error: 'not-a-file' });
  });

  it('follows a symlinked .onnx and looks for the json beside the link', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    const target = file(join(dir, 'store'), 'blob', fakeOnnx());
    const link = join(dir, 'v.onnx');
    symlinkSync(target, link);
    file(dir, 'v.onnx.json', fakePiperConfig(16000));
    const result = await checkPiper(link);
    expect(result.ok && result.model.sampleRate).toBe(16000);
  });

  it('reads only the first byte of a huge .onnx that is not ONNX, and never hashes it', async () => {
    const dir = tmp();
    const path = sparse(dir, 'v.onnx', Buffer.from('x'), HUGE);
    file(dir, 'v.onnx.json', fakePiperConfig());
    let hashed = 0;
    const result = await checkPiper(path, () => {
      hashed += 1;
      return Promise.resolve('b'.repeat(64));
    });
    expect(result).toEqual({ ok: false, error: 'wrong-format' });
    expect(hashed).toBe(0);
  });
});

describe('sha256Of', () => {
  it('hashes every byte of a file bigger than one read', async () => {
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 0xab);
    const path = file(tmp(), 'big.bin', bytes);
    const { open } = await import('node:fs/promises');
    const handle = await open(path, 'r');
    try {
      expect(await sha256Of(handle)).toBe(sha(bytes));
    } finally {
      await handle.close();
    }
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
