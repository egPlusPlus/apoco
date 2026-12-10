import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { z } from 'zod';
import type { VoiceKind, VoiceModelError } from '../../shared/ipc.js';

/** whisper.cpp's GGML_FILE_MAGIC (0x67676d6c), stored as a little-endian uint32: "lmgg". */
const GGML_MAGIC = Buffer.from([0x6c, 0x6d, 0x67, 0x67]);
/** The magic and the 11 int32 hparams whisper.cpp reads before any tensor. */
const WHISPER_HEADER_BYTES = GGML_MAGIC.length + 11 * 4;
/** Whisper always listens at 16 kHz. */
export const WHISPER_SAMPLE_RATE = 16_000;
/** An ONNX ModelProto opens with field 1 (ir_version) as a varint: tag byte 0x08. */
const ONNX_FIRST_BYTE = 0x08;
/** Piper configs are a few kB; anything past this is not one, and is not read. */
const MAX_PIPER_CONFIG_BYTES = 1024 * 1024;

/** The fields of a Piper .onnx.json the app relies on. Other fields are kept by Piper, not us. */
const PiperConfigSchema = z.object({
  audio: z.object({ sample_rate: z.number().int().positive().max(384_000) }),
  phoneme_id_map: z.record(z.string(), z.array(z.number().int())),
});

/** A model file that passed its checks: what voice_models stores. */
export interface CheckedModel {
  readonly kind: VoiceKind;
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly sampleRate: number;
}

export type CheckError = Exclude<VoiceModelError, 'malformed' | 'canceled' | 'storage-failed'>;
export type CheckResult =
  | { readonly ok: true; readonly model: CheckedModel }
  | { readonly ok: false; readonly error: CheckError };

/** Hashes a whole open file. Injected in tests to prove a refused file is never read in full. */
export type Hasher = (handle: FileHandle) => Promise<string>;

class Refused extends Error {
  constructor(readonly reason: CheckError) {
    super(reason);
  }
}

/**
 * Opens a regular file for reading, following symlinks. O_NONBLOCK so a named pipe can't hang
 * the open; the type is then checked on the open handle, so it can't change underneath.
 */
async function openRegular(path: string): Promise<{ handle: FileHandle; size: number }> {
  let handle: FileHandle;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a path main's own file dialog returned
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error: unknown) {
    throw new Refused(openError(error));
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Refused('not-a-file');
    return { handle, size: stat.size };
  } catch (error: unknown) {
    await handle.close();
    throw error instanceof Refused ? error : new Refused('read-failed');
  }
}

function openError(error: unknown): CheckError {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'missing';
    case 'EISDIR':
      return 'not-a-file';
    default:
      return 'read-failed';
  }
}

/** Reads up to n bytes from the start. Never more, whatever the file's size. */
async function readHead(handle: FileHandle, n: number): Promise<Buffer> {
  const buf = Buffer.alloc(n);
  let got = 0;
  while (got < n) {
    const { bytesRead } = await handle.read(buf, got, n - got, got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

/** SHA-256 of every byte, streamed so a multi-GB model never sits in memory. */
export async function sha256Of(handle: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

async function check(
  kind: VoiceKind,
  path: string,
  hash: Hasher,
  inspect: (handle: FileHandle) => Promise<number>,
): Promise<CheckResult> {
  try {
    const { handle, size } = await openRegular(path);
    try {
      const sampleRate = await inspect(handle);
      let sha256: string;
      try {
        sha256 = await hash(handle);
      } catch {
        throw new Refused('read-failed');
      }
      return { ok: true, model: { kind, path, size, sha256, sampleRate } };
    } finally {
      await handle.close();
    }
  } catch (error: unknown) {
    if (error instanceof Refused) return { ok: false, error: error.reason };
    return { ok: false, error: 'read-failed' };
  }
}

/**
 * Checks a Whisper model: a regular file that starts with the GGML magic and holds a full
 * header. Only the header is read before the hash, so a huge wrong file is refused at once.
 */
export function checkWhisper(path: string, hash: Hasher = sha256Of): Promise<CheckResult> {
  return check('whisper', path, hash, async (handle) => {
    const head = await readHead(handle, WHISPER_HEADER_BYTES);
    const magic = head.subarray(0, GGML_MAGIC.length);
    if (!GGML_MAGIC.subarray(0, magic.length).equals(magic)) throw new Refused('wrong-format');
    if (head.length < WHISPER_HEADER_BYTES) throw new Refused('truncated');
    return WHISPER_SAMPLE_RATE;
  });
}

/** Where Piper keeps a voice's config: beside it, named <voice>.onnx.json. */
export function piperConfigPath(onnxPath: string): string {
  return `${onnxPath}.json`;
}

/**
 * Checks a Piper voice: an .onnx that starts like an ONNX model, and its .onnx.json beside it
 * with a sample rate and phoneme map. The json is checked before the voice is hashed.
 */
export function checkPiper(path: string, hash: Hasher = sha256Of): Promise<CheckResult> {
  return check('piper', path, hash, async (handle) => {
    const head = await readHead(handle, 1);
    if (head.length === 0) throw new Refused('truncated');
    if (head[0] !== ONNX_FIRST_BYTE) throw new Refused('wrong-format');
    return readPiperSampleRate(piperConfigPath(path));
  });
}

async function readPiperSampleRate(configPath: string): Promise<number> {
  let config: { handle: FileHandle; size: number };
  try {
    config = await openRegular(configPath);
  } catch (error: unknown) {
    if (error instanceof Refused && error.reason === 'missing') throw new Refused('config-missing');
    if (error instanceof Refused && error.reason === 'not-a-file')
      throw new Refused('config-invalid');
    throw error;
  }
  try {
    if (config.size > MAX_PIPER_CONFIG_BYTES) throw new Refused('config-invalid');
    const text = (await readHead(config.handle, MAX_PIPER_CONFIG_BYTES)).toString('utf8');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Refused('config-invalid');
    }
    const parsed = PiperConfigSchema.safeParse(json);
    if (!parsed.success) throw new Refused('config-invalid');
    return parsed.data.audio.sample_rate;
  } finally {
    await config.handle.close();
  }
}

export function checkModel(kind: VoiceKind, path: string, hash?: Hasher): Promise<CheckResult> {
  return kind === 'whisper' ? checkWhisper(path, hash) : checkPiper(path, hash);
}
