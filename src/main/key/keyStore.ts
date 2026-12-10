import type { Tracer } from '@opentelemetry/api';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { KeySaveError, KeySetResult, KeyStatus } from '../../shared/ipc.js';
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
 * The Claude API key on disk. save() checks, verifies, encrypts and writes it; status() is
 * all the window may learn. Nothing here returns or logs the key.
 */
export class KeyStore {
  constructor(private readonly deps: KeyStoreDeps) {}

  status(): KeyStatus {
    const last4 = this.readLast4();
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed name under the app's data folder
    if (!existsSync(keyFile(this.deps.dir)) || last4 === undefined) return { state: 'missing' };
    return { state: 'ok', last4 };
  }

  /** The saved key, decrypted, for main's Claude client. Never for the window. */
  async load(): Promise<ApiKey | undefined> {
    const file = keyFile(this.deps.dir);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed name under the app's data folder
    if (!existsSync(file)) return undefined;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed name under the app's data folder
    return ApiKey.parse(await this.deps.encryptor.decrypt(readFileSync(file)));
  }

  /** Saves the pasted key if Anthropic accepts it. On any failure nothing is written. */
  save(raw: unknown): Promise<KeySetResult> {
    return inSpan(this.deps.tracer, 'key.set', async (span) => {
      const result = await this.trySave(raw);
      span.setAttribute('key.set.outcome', result.ok ? 'ok' : result.error);
      return result;
    });
  }

  private async trySave(raw: unknown): Promise<KeySetResult> {
    const key = ApiKey.parse(raw);
    if (key === undefined) return { ok: false, error: 'malformed' };
    // Checked first: no point asking Anthropic about a key we could not store safely.
    if (!(await this.deps.encryptor.isAvailable()))
      return { ok: false, error: 'encryption-unavailable' };

    const outcome = await this.verify(key);
    if (outcome !== 'ok') return { ok: false, error: saveError(outcome) };

    this.write(await this.deps.encryptor.encrypt(key.reveal()));
    this.deps.db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(LAST4_SETTING, JSON.stringify(key.last4));
    return { ok: true, status: this.status() };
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

  /** Writes a temp file at 0600 beside the target, then renames it, so no reader sees half a file. */
  private write(cipher: Buffer): void {
    const secrets = join(this.deps.dir, 'secrets');
    const target = keyFile(this.deps.dir);
    const temp = join(secrets, `.anthropic.key.${randomBytes(6).toString('hex')}.tmp`);
    /* eslint-disable security/detect-non-literal-fs-filename -- fixed names under the app's data folder */
    mkdirSync(secrets, { recursive: true, mode: 0o700 });
    chmodSync(secrets, 0o700);
    try {
      writeFileSync(temp, cipher, { mode: 0o600, flag: 'wx' });
      chmodSync(temp, 0o600);
      renameSync(temp, target);
    } catch (error: unknown) {
      rmSync(temp, { force: true });
      throw error;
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
