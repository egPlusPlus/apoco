import type { Tracer } from '@opentelemetry/api';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type {
  KeyRemoveResult,
  KeySaveError,
  KeySetResult,
  KeyStatus,
  KeyTestError,
  KeyTestResult,
} from '../../shared/ipc.js';
import type { Db } from '../db/db.js';
import { inSpan } from '../telemetry/tracing.js';
import { ApiKey } from './apiKey.js';

/** OS-backed encryption: Electron's safeStorage in the app, a fake in tests. */
export interface Encryptor {
  isAvailable(): Promise<boolean>;
  encrypt(plain: string): Promise<Buffer>;
  decrypt(cipher: Buffer): Promise<string>;
}

/** What Anthropic said about a key. Only 'ok' lets a save go on. */
export type VerifyOutcome = 'ok' | 'rejected' | 'unreachable' | 'failed';

/** Asks Anthropic whether a key works: models.list() in the app, a fake in tests. */
export interface KeyVerifier {
  verify(key: ApiKey): Promise<VerifyOutcome>;
}

export interface KeyStoreDeps {
  /** The app's data folder; the key goes in <dir>/secrets/anthropic.key. */
  readonly dir: string;
  readonly db: Db;
  readonly encryptor: Encryptor;
  readonly verifier: KeyVerifier;
  readonly tracer: Tracer;
  /**
   * Runs first when the key is removed: cancels in-flight Claude requests and drops main's
   * in-memory copy of the key. main doesn't hold a ClaudeClient yet, so it passes a no-op;
   * whatever creates one must hook in here.
   */
  readonly forgetKey: () => void;
}

export function keyFile(dir: string): string {
  return join(dir, 'secrets', 'anthropic.key');
}

/** last4 is not secret, so it lives in the settings table; the key itself never does. */
const LAST4_SETTING = 'key_last4';
const Last4 = z.string().length(4);

function saveError(outcome: Exclude<VerifyOutcome, 'ok'>): KeySaveError {
  switch (outcome) {
    case 'rejected':
      return 'rejected';
    case 'unreachable':
      return 'unreachable';
    case 'failed':
      return 'failed';
  }
}

/**
 * Which saved key a client was made from. Bumped by every save and removal, so a 401 for a key
 * that has since been replaced or removed can be told apart from one for the key in use now.
 */
export type KeyGeneration = number & { readonly __brand: 'KeyGeneration' };

/** The saved key, decrypted, with the generation it belongs to. For main's Claude client only. */
export interface LoadedKey {
  readonly key: ApiKey;
  readonly generation: KeyGeneration;
}

/** What markRejected found. The first two mean the 401 was for the key saved now. */
export type RejectedOutcome = 'invalidated' | 'already-invalid' | 'stale' | 'missing';

/** Whether a 401 was for the key saved now (so its turn's message goes back to the draft). */
export function rejectedCurrentKey(outcome: RejectedOutcome): boolean {
  return outcome === 'invalidated' || outcome === 'already-invalid';
}

/** What reading the saved key found. */
type Read =
  | { kind: 'ok'; key: ApiKey }
  | { kind: 'none' } // no key file
  | { kind: 'bad' } // permanent: not ciphertext this Mac can open, or not a key inside
  | { kind: 'unavailable' }; // transient: the OS can't decrypt right now (locked Keychain, say)

/**
 * The Claude API key on disk. save() checks, verifies, encrypts and writes it; status() is
 * all the window may learn. Nothing here returns or logs the key.
 */
export class KeyStore {
  /** The tail of the queue that every operation runs on. Never rejects. */
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * Set when the saved key is no good for good: Anthropic rejected it, or the file can't be
   * decrypted into a key while encryption works. Cleared by a good save, a good test or a
   * removal. Kept in memory only: after a restart status() reads the file again.
   */
  private invalid = false;
  /** The last read failed only because the OS couldn't decrypt then. Not kept: retried. */
  private unavailable = false;
  /** The current file has been decrypted into a key, so status() needn't read it again. */
  private readable = false;
  /** The saved key's generation (see KeyGeneration). */
  private generation = 0;

  constructor(private readonly deps: KeyStoreDeps) {}

  /**
   * All the window may learn. The first call after launch (and after a transient failure)
   * decrypts the file once, so a key this Mac can't use says invalid instead of ok.
   */
  status(): Promise<KeyStatus> {
    return this.enqueue(async () => {
      // A permanent failure isn't retried; a transient one (unavailable) is.
      if (this.fileStatus().state !== 'missing' && !this.readable && !this.invalid) {
        await this.read();
      }
      return this.fileStatus();
    });
  }

  /** The status from disk and memory alone, for code already on the queue. */
  private fileStatus(): KeyStatus {
    const last4 = this.readLast4();
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed name under the app's data folder
    if (!existsSync(keyFile(this.deps.dir)) || last4 === undefined) return { state: 'missing' };
    return { state: this.invalid || this.unavailable ? 'invalid' : 'ok', last4 };
  }

  /** Runs work after everything asked for earlier, so no two operations ever overlap. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /**
   * The saved key, decrypted, for main's Claude client. Never for the window. Undefined when
   * there is none or it can't be decrypted; see read() for what that does to the status. On
   * the queue, so a failed read of an old file can't land after a newer key is saved.
   */
  load(): Promise<ApiKey | undefined> {
    return this.enqueue(async () => {
      const read = await this.read();
      return read.kind === 'ok' ? read.key : undefined;
    });
  }

  /**
   * The saved key and its generation, for main's Claude client: undefined when there is none,
   * it can't be decrypted, or it is invalid (Anthropic rejected it), so no call is made with a
   * key the gate is up for. On the queue, so the key and generation always belong together.
   */
  loadCurrent(): Promise<LoadedKey | undefined> {
    return this.enqueue(async () => {
      const read = await this.read();
      if (read.kind !== 'ok' || this.invalid) return undefined;
      return { key: read.key, generation: this.generation as KeyGeneration };
    });
  }

  /**
   * Anthropic answered 401 to a call made with this generation's key: it becomes invalid and
   * the gate shows ('invalidated'). Nothing changes when the key has been replaced ('stale': a
   * stale 401 must not invalidate a newer key) or removed ('missing') since, or when it was
   * already invalid ('already-invalid': calls that were in flight together).
   */
  markRejected(generation: KeyGeneration): Promise<RejectedOutcome> {
    return this.enqueue(() =>
      inSpan(this.deps.tracer, 'key.rejected', (span) => {
        let outcome: RejectedOutcome;
        if (generation !== this.generation) outcome = 'stale';
        else if (this.fileStatus().state === 'missing') outcome = 'missing';
        else if (this.invalid) outcome = 'already-invalid';
        else {
          this.invalid = true;
          outcome = 'invalidated';
        }
        span.setAttribute('key.rejected.outcome', outcome);
        return Promise.resolve(outcome);
      }),
    );
  }

  /**
   * Decrypts the key file. A failure while the OS says encryption works is permanent (the
   * file is not this Mac's ciphertext, or holds no key) and marks the key invalid; a failure
   * while it doesn't is transient and is tried again next time. Only call on the queue.
   */
  private async read(): Promise<Read> {
    const file = keyFile(this.deps.dir);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed name under the app's data folder
    if (!existsSync(file)) return { kind: 'none' };
    let text: string | undefined;
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed name under the app's data folder
      text = await this.deps.encryptor.decrypt(readFileSync(file));
    } catch {
      text = undefined;
    }
    if (text === undefined && !(await this.encryptionWorks())) {
      this.unavailable = true;
      return { kind: 'unavailable' };
    }
    this.unavailable = false;
    const key = text === undefined ? undefined : ApiKey.parse(text);
    if (key === undefined) {
      this.invalid = true;
      return { kind: 'bad' };
    }
    this.readable = true;
    return { kind: 'ok', key };
  }

  private async encryptionWorks(): Promise<boolean> {
    try {
      return await this.deps.encryptor.isAvailable();
    } catch {
      return false;
    }
  }

  /** After a good save or a removal: nothing known against the (new or absent) file. */
  private reset(readable: boolean): void {
    this.invalid = false;
    this.unavailable = false;
    this.readable = readable;
  }

  /**
   * Saves the pasted key if Anthropic accepts it. On any failure nothing changes: an earlier
   * key stays on disk and in status(). Saves run one at a time, in the order they were asked
   * for, so a slow check of an older key can't land after a newer one.
   */
  save(raw: unknown): Promise<KeySetResult> {
    return this.enqueue(() =>
      inSpan(this.deps.tracer, 'key.set', async (span) => {
        const result = await this.trySave(raw);
        span.setAttribute('key.set.outcome', result.ok ? 'ok' : result.error);
        return result;
      }),
    );
  }

  /** Asks Anthropic whether the saved key still works. A 401 marks it invalid. */
  test(): Promise<KeyTestResult> {
    return this.enqueue(() =>
      inSpan(this.deps.tracer, 'key.test', async (span) => {
        const result = await this.tryTest();
        span.setAttribute('key.test.outcome', result.ok ? 'ok' : result.error);
        return result;
      }),
    );
  }

  private async tryTest(): Promise<KeyTestResult> {
    const fail = (error: KeyTestError): KeyTestResult => ({
      ok: false,
      error,
      status: this.fileStatus(),
    });
    if (this.fileStatus().state === 'missing') return fail('missing');
    const read = await this.read();
    switch (read.kind) {
      case 'none':
        return fail('missing');
      case 'bad':
        return fail('unreadable');
      case 'unavailable':
        return fail('encryption-unavailable');
      case 'ok':
        break;
    }

    const outcome = await this.verify(read.key);
    if (outcome === 'ok') this.invalid = false;
    if (outcome === 'rejected') this.invalid = true;
    return outcome === 'ok' ? { ok: true, status: this.fileStatus() } : fail(outcome);
  }

  /**
   * Deletes the saved key: forgetKey() first, then any temp and backup files, then last4 and
   * the key file together. Removing when there is no key succeeds. On failure the result says
   * so, with the status as it now stands; status() needs both the file and last4, so it can
   * never say ok once the file is gone.
   */
  remove(): Promise<KeyRemoveResult> {
    return this.enqueue(() =>
      inSpan(this.deps.tracer, 'key.remove', (span) => {
        const result = this.tryRemove();
        span.setAttribute('key.remove.outcome', result.ok ? 'ok' : result.error);
        return Promise.resolve(result);
      }),
    );
  }

  private tryRemove(): KeyRemoveResult {
    this.deps.forgetKey();
    // No generation bump: once the file is gone markRejected says 'missing', and the next save
    // bumps it. If the removal fails the key is still the saved one, and a 401 for it counts.
    const secrets = join(this.deps.dir, 'secrets');
    const target = keyFile(this.deps.dir);
    /* eslint-disable security/detect-non-literal-fs-filename -- fixed names under the app's data folder */
    try {
      if (existsSync(secrets)) removeLeftovers(secrets);
      // The row goes first and the file inside the same transaction: if the delete fails the
      // row comes back, so status() never says missing while the key is still on disk.
      this.deps.db.transaction(() => {
        this.deps.db.prepare('DELETE FROM settings WHERE key = ?').run(LAST4_SETTING);
        rmSync(target, { force: true });
      })();
    } catch {
      return { ok: false, error: 'storage-failed', status: this.fileStatus() };
    }
    /* eslint-enable security/detect-non-literal-fs-filename -- end of the block above */
    this.reset(false);
    return { ok: true, status: { state: 'missing' } };
  }

  private async trySave(raw: unknown): Promise<KeySetResult> {
    const key = ApiKey.parse(raw);
    if (key === undefined) return { ok: false, error: 'malformed' };
    // Checked first: no point asking Anthropic about a key we could not store safely.
    if (!(await this.deps.encryptor.isAvailable()))
      return { ok: false, error: 'encryption-unavailable' };

    const outcome = await this.verify(key);
    if (outcome !== 'ok') return { ok: false, error: saveError(outcome) };

    try {
      this.commit(await this.deps.encryptor.encrypt(key.reveal()), key.last4);
    } catch {
      return { ok: false, error: 'storage-failed' };
    }
    this.generation += 1;
    this.reset(true);
    return { ok: true, status: this.fileStatus() };
  }

  private verify(key: ApiKey): Promise<VerifyOutcome> {
    return inSpan(this.deps.tracer, 'key.verify', async (span) => {
      let outcome: VerifyOutcome;
      try {
        outcome = await this.deps.verifier.verify(key);
      } catch {
        outcome = 'failed';
      }
      span.setAttribute('key.verify.outcome', outcome);
      return outcome;
    });
  }

  /**
   * Puts the ciphertext and last4 in place together or not at all. The ciphertext goes to a
   * 0600 temp file first; then, in one transaction, last4 is recorded and the temp file is
   * renamed over the key. If the row fails the rename never happens; if the rename fails the
   * row rolls back; if the commit itself fails after the rename, the earlier file is put back
   * from a backup taken just before.
   */
  private commit(cipher: Buffer, last4: string): void {
    const secrets = join(this.deps.dir, 'secrets');
    const target = keyFile(this.deps.dir);
    /* eslint-disable security/detect-non-literal-fs-filename -- fixed names under the app's data folder */
    mkdirSync(secrets, { recursive: true, mode: 0o700 });
    chmodSync(secrets, 0o700);
    removeLeftovers(secrets);
    const temp = writePrivate(secrets, cipher, 'tmp');
    let backup: string | undefined;
    const done = { rename: false };
    try {
      if (existsSync(target)) backup = backUp(secrets, target);
      this.deps.db.transaction(() => {
        this.deps.db
          .prepare(
            'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          )
          .run(LAST4_SETTING, JSON.stringify(last4));
        renameSync(temp, target);
        done.rename = true;
      })();
    } catch (error: unknown) {
      rmSync(temp, { force: true });
      if (done.rename) restore(target, backup);
      throw error;
    } finally {
      if (backup !== undefined) rmSync(backup, { force: true });
    }
    /* eslint-enable security/detect-non-literal-fs-filename -- end of the block above */
  }

  private readLast4(): string | undefined {
    const row: unknown = this.deps.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(LAST4_SETTING);
    const parsed = z.object({ value: z.string() }).safeParse(row);
    if (!parsed.success) return undefined;
    const last4 = Last4.safeParse(JSON.parse(parsed.data.value));
    return last4.success ? last4.data : undefined;
  }
}

export type Scratch = 'tmp' | 'bak';

/** Temp and backup files are named .anthropic.key.<12 hex>.<tmp|bak> beside the key. */
const SCRATCH_NAME = /^\.anthropic\.key\.[0-9a-f]{12}\.(?:tmp|bak)$/;

/** The file name of a temp or backup file; id is 12 hex digits. Exported for tests. */
export function scratchFileName(id: string, ext: Scratch): string {
  return `.anthropic.key.${id}.${ext}`;
}

function tempName(dir: string, ext: Scratch): string {
  return join(dir, scratchFileName(randomBytes(6).toString('hex'), ext));
}

/** Deletes temp and backup files a crashed save left behind. Saves are queued, so none is live. */
function removeLeftovers(dir: string): void {
  /* eslint-disable security/detect-non-literal-fs-filename -- names under the app's data folder, matched by SCRATCH_NAME */
  for (const name of readdirSync(dir)) {
    if (SCRATCH_NAME.test(name)) rmSync(join(dir, name), { force: true });
  }
  /* eslint-enable security/detect-non-literal-fs-filename -- end of the block above */
}

/**
 * A backup of the current key file. A hard link needs no space, and putting it back is a
 * rename; where hard links aren't supported (exFAT, some network shares) it falls back to
 * copying the bytes into a new 0600 file.
 */
function backUp(dir: string, target: string): string {
  const link = tempName(dir, 'bak');
  /* eslint-disable security/detect-non-literal-fs-filename -- fixed names under the app's data folder */
  try {
    linkSync(target, link);
    return link;
  } catch {
    return writePrivate(dir, readFileSync(target), 'bak');
  }
  /* eslint-enable security/detect-non-literal-fs-filename -- end of the block above */
}

/**
 * Puts the earlier key file back after a failed commit, or removes the new one if there was
 * none. If putting it back fails too, the key file is deleted: status() then says missing,
 * which is honest, rather than ok with the old last4 over the new key. (If even the delete
 * fails, the error propagates and the save still reports storage-failed.)
 */
function restore(target: string, backup: string | undefined): void {
  /* eslint-disable security/detect-non-literal-fs-filename -- fixed names under the app's data folder */
  if (backup === undefined) {
    rmSync(target, { force: true });
    return;
  }
  try {
    renameSync(backup, target);
  } catch {
    rmSync(target, { force: true });
  }
  /* eslint-enable security/detect-non-literal-fs-filename -- end of the block above */
}

/** Writes bytes to a new 0600 temp or backup file in dir and returns its path. */
function writePrivate(dir: string, bytes: Buffer, ext: Scratch): string {
  const temp = tempName(dir, ext);
  /* eslint-disable security/detect-non-literal-fs-filename -- a fresh name under the app's data folder */
  try {
    writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' });
    chmodSync(temp, 0o600);
  } catch (error: unknown) {
    rmSync(temp, { force: true });
    throw error;
  }
  /* eslint-enable security/detect-non-literal-fs-filename -- end of the block above */
  return temp;
}
