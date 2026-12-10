/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { KeySetResultSchema, KeyStatusSchema } from '../../src/shared/ipc.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import type { ApiKey } from '../../src/main/key/apiKey.js';
import {
  KeyStore,
  keyFile,
  scratchFileName,
  type Encryptor,
  type KeyVerifier,
  type VerifyOutcome,
} from '../../src/main/key/keyStore.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';

// Fake values only. Never a real key (AGENTS.md).
const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';

const encode = (plain: string) => Buffer.from(`enc:${Buffer.from(plain).toString('base64')}`);
const decode = (cipher: Buffer) => Buffer.from(cipher.toString().slice(4), 'base64').toString();

/** Reversible, and its output never contains the plaintext. */
class FakeEncryptor implements Encryptor {
  constructor(private readonly available = true) {}
  isAvailable(): Promise<boolean> {
    return Promise.resolve(this.available);
  }
  encrypt(plain: string): Promise<Buffer> {
    return Promise.resolve(encode(plain));
  }
  decrypt(cipher: Buffer): Promise<string> {
    return Promise.resolve(decode(cipher));
  }
}

class FakeVerifier implements KeyVerifier {
  calls = 0;
  constructor(private readonly outcome: VerifyOutcome | Error) {}
  verify(key: ApiKey): Promise<VerifyOutcome> {
    expect(key.last4).toHaveLength(4);
    this.calls += 1;
    return this.outcome instanceof Error
      ? Promise.reject(this.outcome)
      : Promise.resolve(this.outcome);
  }
}

const SpanRow = z.object({ name: z.string(), attributes: z.string(), status: z.string() });

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup(opts: { verifier?: FakeVerifier; encryptor?: Encryptor } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-key-'));
  const db: Db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const verifier = opts.verifier ?? new FakeVerifier('ok');
  const store = new KeyStore({
    dir,
    db,
    encryptor: opts.encryptor ?? new FakeEncryptor(),
    verifier,
    tracer: telemetry.tracer,
  });
  const spans = () =>
    z
      .array(SpanRow)
      .parse(db.prepare('SELECT name, attributes, status FROM spans ORDER BY start_ms').all());
  return { dir, db, store, verifier, spans, tracer: telemetry.tracer };
}

function nothingWritten(dir: string): void {
  expect(existsSync(keyFile(dir))).toBe(false);
  expect(existsSync(join(dir, 'secrets')) ? readdirSync(join(dir, 'secrets')) : []).toEqual([]);
}

describe('KeyStore.save', () => {
  it('writes encrypted bytes, not plaintext, with mode 0600 and a 0700 folder', async () => {
    const { dir, store, verifier } = setup();
    const result = await store.save(`  ${KEY}\n`);
    expect(result).toEqual({ ok: true, status: { state: 'ok', last4: 'WXYZ' } });
    expect(verifier.calls).toBe(1);

    const bytes = readFileSync(keyFile(dir));
    expect(keyFile(dir)).toBe(join(dir, 'secrets', 'anthropic.key'));
    expect(bytes.equals(encode(KEY))).toBe(true);
    expect(bytes.toString('latin1')).not.toContain(KEY);
    expect(bytes.toString('latin1')).not.toContain('sk-ant-');
    expect(statSync(keyFile(dir)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'secrets')).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, 'secrets'))).toEqual(['anthropic.key']);
  });

  it('replaces an earlier key', async () => {
    const { dir, store } = setup();
    await store.save('sk-ant-fake-first-key-AAAA');
    await store.save(KEY);
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY);
    expect(store.status()).toEqual({ state: 'ok', last4: 'WXYZ' });
    expect(statSync(keyFile(dir)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['no sk-ant- prefix', 'sk-proj-0123456789abcdef'],
    ['prefix only', 'sk-ant-'],
    ['inner whitespace', 'sk-ant-fake 0123456789'],
    ['not a string', 42],
    ['an object', { key: KEY }],
    ['too long', `sk-ant-${'a'.repeat(600)}`],
  ])('rejects %s input without calling the verifier', async (_name, input) => {
    const { dir, store, verifier } = setup();
    expect(await store.save(input)).toEqual({ ok: false, error: 'malformed' });
    expect(verifier.calls).toBe(0);
    nothingWritten(dir);
  });

  it('writes nothing when Anthropic rejects the key (401)', async () => {
    const { dir, store } = setup({ verifier: new FakeVerifier('rejected') });
    expect(await store.save(KEY)).toEqual({ ok: false, error: 'rejected' });
    nothingWritten(dir);
    expect(store.status()).toEqual({ state: 'missing' });
  });

  it('writes nothing when Anthropic cannot be reached', async () => {
    const { dir, store } = setup({ verifier: new FakeVerifier('unreachable') });
    expect(await store.save(KEY)).toEqual({ ok: false, error: 'unreachable' });
    nothingWritten(dir);
  });

  it('writes nothing when the verifier throws', async () => {
    const { dir, store } = setup({ verifier: new FakeVerifier(new Error('boom')) });
    expect(await store.save(KEY)).toEqual({ ok: false, error: 'failed' });
    nothingWritten(dir);
  });

  it('refuses to save when encryption is unavailable, and never asks Anthropic', async () => {
    const { dir, store, verifier } = setup({ encryptor: new FakeEncryptor(false) });
    expect(await store.save(KEY)).toEqual({ ok: false, error: 'encryption-unavailable' });
    expect(verifier.calls).toBe(0);
    nothingWritten(dir);
  });

  it('keeps the earlier key when a later save fails', async () => {
    const verifier = new FakeVerifier('ok');
    const { dir, store, db, tracer } = setup({ verifier });
    await store.save(KEY);
    const rejecting = new KeyStore({
      dir,
      db,
      encryptor: new FakeEncryptor(),
      verifier: new FakeVerifier('rejected'),
      tracer,
    });
    expect(await rejecting.save('sk-ant-fake-other-key-BBBB')).toEqual({
      ok: false,
      error: 'rejected',
    });
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY);
    expect(rejecting.status()).toEqual({ state: 'ok', last4: 'WXYZ' });
  });

  it('traces verification with its outcome only', async () => {
    const { store, spans } = setup({ verifier: new FakeVerifier('rejected') });
    await store.save(KEY);
    const rows = spans();
    const verify = rows.find((r) => r.name === 'key.verify');
    const set = rows.find((r) => r.name === 'key.set');
    expect(JSON.parse(verify?.attributes ?? 'null')).toEqual({ 'key.verify.outcome': 'rejected' });
    expect(JSON.parse(set?.attributes ?? 'null')).toEqual({ 'key.set.outcome': 'rejected' });
    for (const r of rows) expect(r.attributes).not.toContain('WXYZ');
  });
});

describe('KeyStore.load', () => {
  it('decrypts the saved key for main, and has nothing before a save', async () => {
    const { store } = setup();
    expect(await store.load()).toBeUndefined();
    await store.save(KEY);
    const loaded = await store.load();
    expect(loaded?.last4).toBe('WXYZ');
  });
});

describe('KeyStore.status', () => {
  it('is missing before any save', () => {
    const { store } = setup();
    expect(store.status()).toEqual({ state: 'missing' });
  });

  it('is ok with last4 after a save, and never contains the key', async () => {
    const { store, db, dir, tracer } = setup();
    await store.save(KEY);
    const status = store.status();
    expect(status).toEqual({ state: 'ok', last4: 'WXYZ' });
    expect(KeyStatusSchema.parse(status)).toEqual(status);
    expect(JSON.stringify(status)).not.toContain(KEY);
    expect(JSON.stringify(status)).not.toContain('sk-ant-');
    // Same answer from a fresh store over the same disk and database (an app restart).
    const again = new KeyStore({
      dir,
      db,
      encryptor: new FakeEncryptor(),
      verifier: new FakeVerifier('ok'),
      tracer,
    });
    expect(again.status()).toEqual({ state: 'ok', last4: 'WXYZ' });
  });

  it('save results never contain the key', async () => {
    for (const outcome of ['ok', 'rejected', 'unreachable', 'failed'] as const) {
      const { store } = setup({ verifier: new FakeVerifier(outcome) });
      const result = await store.save(KEY);
      expect(KeySetResultSchema.parse(result)).toEqual(result);
      expect(JSON.stringify(result)).not.toContain(KEY.slice(0, -4));
      await telemetry?.shutdown();
      telemetry = undefined;
    }
  });

  it('is missing when the key file is gone, even if last4 is still recorded', async () => {
    const { store, dir } = setup();
    await store.save(KEY);
    const { rmSync } = await import('node:fs');
    rmSync(keyFile(dir));
    expect(store.status()).toEqual({ state: 'missing' });
  });
});

const KEY_A = 'sk-ant-fake-first-0123456789-AAAA';
const KEY_B = 'sk-ant-fake-second-0123456789-BBBB';

/** A verifier whose answers the test releases by hand, to make saves overlap. */
class GatedVerifier implements KeyVerifier {
  readonly pending: { last4: string; release: () => void }[] = [];
  verify(key: ApiKey): Promise<VerifyOutcome> {
    return new Promise((resolve) => {
      this.pending.push({
        last4: key.last4,
        release: () => {
          resolve('ok');
        },
      });
    });
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('KeyStore.save is all-or-nothing', () => {
  it('keeps the old key on disk when recording last4 fails, and reports a failure', async () => {
    const { dir, store, db } = setup();
    expect((await store.save(KEY_A)).ok).toBe(true);
    db.exec(
      "CREATE TRIGGER t BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'disk I/O'); END;",
    );

    expect(await store.save(KEY_B)).toEqual({ ok: false, error: 'storage-failed' });
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY_A);
    expect(store.status()).toEqual({ state: 'ok', last4: 'AAAA' });
    expect(readdirSync(join(dir, 'secrets'))).toEqual(['anthropic.key']);
  });

  it('writes no file when recording last4 fails on the first save', async () => {
    const { dir, store, db } = setup();
    db.exec(
      "CREATE TRIGGER t BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'disk I/O'); END;",
    );
    expect(await store.save(KEY_A)).toEqual({ ok: false, error: 'storage-failed' });
    nothingWritten(dir);
    expect(store.status()).toEqual({ state: 'missing' });
  });

  it('reports a failure, and writes nothing, when encryption throws', async () => {
    const throwing: Encryptor = {
      isAvailable: () => Promise.resolve(true),
      encrypt: () => Promise.reject(new Error('keychain locked')),
      decrypt: () => Promise.reject(new Error('unused')),
    };
    const { dir, store } = setup({ encryptor: throwing });
    expect(await store.save(KEY_A)).toEqual({ ok: false, error: 'storage-failed' });
    nothingWritten(dir);
  });

  it('runs overlapping saves one at a time, so the last key typed wins', async () => {
    const { dir, db, tracer } = setup();
    const verifier = new GatedVerifier();
    const store = new KeyStore({ dir, db, encryptor: new FakeEncryptor(), verifier, tracer });

    const first = store.save(KEY_A);
    const second = store.save(KEY_B);
    const state = { settled: false };
    void Promise.all([first, second]).then(() => (state.settled = true));
    // Always release the newest pending check first: without serialization A would finish last.
    for (let i = 0; i < 50 && !state.settled; i += 1) {
      await tick();
      verifier.pending
        .splice(0)
        .reverse()
        .forEach((p) => {
          p.release();
        });
    }
    expect(await first).toEqual({ ok: true, status: { state: 'ok', last4: 'AAAA' } });
    expect(await second).toEqual({ ok: true, status: { state: 'ok', last4: 'BBBB' } });
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY_B);
    expect(store.status()).toEqual({ state: 'ok', last4: 'BBBB' });
  });

  it('a failed save does not block the next one', async () => {
    const { store } = setup({ verifier: new FakeVerifier(new Error('boom')) });
    expect((await store.save(KEY_A)).ok).toBe(false);
    expect((await store.save(KEY_B)).ok).toBe(false);
  });
});

/**
 * Makes the next write to settings fail at COMMIT, after KeyStore has already renamed the new
 * file into place: a deferred foreign key is only checked when the transaction commits.
 */
function failAtCommit(db: Db, on: 'INSERT' | 'UPDATE'): void {
  db.exec(`
    CREATE TABLE p (id INTEGER PRIMARY KEY);
    CREATE TABLE c (pid INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER bad AFTER ${on} ON settings BEGIN INSERT INTO c VALUES (999); END;
  `);
}

describe('KeyStore.save cleans up after a crashed save', () => {
  it('removes stale temp and backup files, and leaves other files alone', async () => {
    const { dir, store } = setup();
    const secrets = join(dir, 'secrets');
    mkdirSync(secrets, { recursive: true });
    const stale = [scratchFileName('0'.repeat(12), 'tmp'), scratchFileName('f'.repeat(12), 'bak')];
    for (const name of stale) writeFileSync(join(secrets, name), 'leftover');
    writeFileSync(join(secrets, 'other.txt'), 'not ours');

    expect((await store.save(KEY_A)).ok).toBe(true);
    expect(readdirSync(secrets).sort()).toEqual(['anthropic.key', 'other.txt']);
  });
});

describe('KeyStore.save when the commit fails after the rename', () => {
  it('puts the earlier key file back', async () => {
    const { dir, store, db } = setup();
    expect((await store.save(KEY_A)).ok).toBe(true);
    failAtCommit(db, 'UPDATE');

    expect(await store.save(KEY_B)).toEqual({ ok: false, error: 'storage-failed' });
    expect(store.status()).toEqual({ state: 'ok', last4: 'AAAA' });
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY_A);
    expect(statSync(keyFile(dir)).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'secrets'))).toEqual(['anthropic.key']);
  });

  it('removes the new key file on the first-ever save', async () => {
    const { dir, store, db } = setup();
    failAtCommit(db, 'INSERT');

    expect(await store.save(KEY_A)).toEqual({ ok: false, error: 'storage-failed' });
    expect(store.status()).toEqual({ state: 'missing' });
    nothingWritten(dir);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
