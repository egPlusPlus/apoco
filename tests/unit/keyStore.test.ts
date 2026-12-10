/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import {
  chmodSync,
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
import {
  KeyRemoveResultSchema,
  KeySetResultSchema,
  KeyStatusSchema,
  KeyTestResultSchema,
} from '../../src/shared/ipc.js';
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
import type { Tracer } from '@opentelemetry/api';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { mainArea } from '../../src/shared/keyGate.js';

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

/**
 * Like FakeEncryptor, with two ways to fail. locked: encryption is available but decrypt
 * fails, as for ciphertext this Mac's key can't open (permanent). unavailable: the OS can't
 * encrypt or decrypt right now, as for a locked Keychain or a denied prompt (transient).
 */
class LockableEncryptor extends FakeEncryptor {
  locked = false;
  unavailable = false;
  decrypts = 0;
  override isAvailable(): Promise<boolean> {
    return Promise.resolve(!this.unavailable);
  }
  override decrypt(cipher: Buffer): Promise<string> {
    this.decrypts += 1;
    return this.locked || this.unavailable
      ? Promise.reject(new Error('keychain locked'))
      : super.decrypt(cipher);
  }
}

/** Holds each decrypt until the test releases it, to make a load overlap a save. */
class GatedDecryptEncryptor extends FakeEncryptor {
  readonly pending: (() => void)[] = [];
  override decrypt(cipher: Buffer): Promise<string> {
    return new Promise((resolve, reject) => {
      this.pending.push(() => {
        super.decrypt(cipher).then(resolve, reject);
      });
    });
  }
}

class FakeVerifier implements KeyVerifier {
  calls = 0;
  constructor(public outcome: VerifyOutcome | Error) {}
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
  /** Each call of the forgetKey hook, with whether the key file still existed at that moment. */
  const forgotten: { fileExisted: boolean }[] = [];
  const store = new KeyStore({
    dir,
    db,
    encryptor: opts.encryptor ?? new FakeEncryptor(),
    verifier,
    tracer: telemetry.tracer,
    forgetKey: () => {
      forgotten.push({ fileExisted: existsSync(keyFile(dir)) });
    },
  });
  const spans = () =>
    z
      .array(SpanRow)
      .parse(db.prepare('SELECT name, attributes, status FROM spans ORDER BY start_ms').all());
  return { dir, db, store, verifier, spans, forgotten, tracer: telemetry.tracer };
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
    expect(await store.status()).toEqual({ state: 'ok', last4: 'WXYZ' });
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
    expect(await store.status()).toEqual({ state: 'missing' });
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
      forgetKey: () => undefined,
    });
    expect(await rejecting.save('sk-ant-fake-other-key-BBBB')).toEqual({
      ok: false,
      error: 'rejected',
    });
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY);
    expect(await rejecting.status()).toEqual({ state: 'ok', last4: 'WXYZ' });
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

  it('has nothing, and marks the key invalid, when the file cannot be decrypted', async () => {
    const encryptor = new LockableEncryptor();
    const { store } = setup({ encryptor });
    await store.save(KEY);
    encryptor.locked = true;
    expect(await store.load()).toBeUndefined();
    expect(await store.status()).toEqual({ state: 'invalid', last4: 'WXYZ' });
  });

  it('has nothing, and marks the key invalid, when the file decrypts to something not a key', async () => {
    const { dir, store } = setup();
    await store.save(KEY);
    writeFileSync(keyFile(dir), encode('not a claude key'));
    expect(await store.load()).toBeUndefined();
    expect(await store.status()).toEqual({ state: 'invalid', last4: 'WXYZ' });
  });
});

describe('KeyStore.status', () => {
  it('is missing before any save', async () => {
    const { store } = setup();
    expect(await store.status()).toEqual({ state: 'missing' });
  });

  it('is ok with last4 after a save, and never contains the key', async () => {
    const { store, db, dir, tracer } = setup();
    await store.save(KEY);
    const status = await store.status();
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
      forgetKey: () => undefined,
    });
    expect(await again.status()).toEqual({ state: 'ok', last4: 'WXYZ' });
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
    expect(await store.status()).toEqual({ state: 'missing' });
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
    expect(await store.status()).toEqual({ state: 'ok', last4: 'AAAA' });
    expect(readdirSync(join(dir, 'secrets'))).toEqual(['anthropic.key']);
  });

  it('writes no file when recording last4 fails on the first save', async () => {
    const { dir, store, db } = setup();
    db.exec(
      "CREATE TRIGGER t BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'disk I/O'); END;",
    );
    expect(await store.save(KEY_A)).toEqual({ ok: false, error: 'storage-failed' });
    nothingWritten(dir);
    expect(await store.status()).toEqual({ state: 'missing' });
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
    const store = new KeyStore({
      dir,
      db,
      encryptor: new FakeEncryptor(),
      verifier,
      tracer,
      forgetKey: () => undefined,
    });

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
    expect(await store.status()).toEqual({ state: 'ok', last4: 'BBBB' });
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
function failAtCommit(db: Db, on: 'INSERT' | 'UPDATE' | 'DELETE'): void {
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
    expect(await store.status()).toEqual({ state: 'ok', last4: 'AAAA' });
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY_A);
    expect(statSync(keyFile(dir)).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'secrets'))).toEqual(['anthropic.key']);
  });

  it('removes the new key file on the first-ever save', async () => {
    const { dir, store, db } = setup();
    failAtCommit(db, 'INSERT');

    expect(await store.save(KEY_A)).toEqual({ ok: false, error: 'storage-failed' });
    expect(await store.status()).toEqual({ state: 'missing' });
    nothingWritten(dir);
  });
});

describe('KeyStore.remove', () => {
  it('deletes the key file and last4, so status is missing, after cancelling in-flight work', async () => {
    const { dir, db, store, forgotten } = setup();
    expect((await store.save(KEY)).ok).toBe(true);

    expect(await store.remove()).toEqual({ ok: true, status: { state: 'missing' } });
    expect(existsSync(keyFile(dir))).toBe(false);
    expect(readdirSync(join(dir, 'secrets'))).toEqual([]);
    expect(db.prepare("SELECT value FROM settings WHERE key = 'key_last4'").get()).toBeUndefined();
    expect(await store.status()).toEqual({ state: 'missing' });
    expect(await store.load()).toBeUndefined();
    // The hook ran once, while the file was still there: requests stop before the key goes.
    expect(forgotten).toEqual([{ fileExisted: true }]);
  });

  it('is idempotent: removing with no key, or twice, succeeds and stays missing', async () => {
    const { store } = setup();
    expect(await store.remove()).toEqual({ ok: true, status: { state: 'missing' } });
    expect((await store.save(KEY)).ok).toBe(true);
    expect(await store.remove()).toEqual({ ok: true, status: { state: 'missing' } });
    expect(await store.remove()).toEqual({ ok: true, status: { state: 'missing' } });
  });

  it('also deletes temp and backup files, which hold ciphertext, and leaves other files', async () => {
    const { dir, store } = setup();
    expect((await store.save(KEY)).ok).toBe(true);
    const secrets = join(dir, 'secrets');
    writeFileSync(join(secrets, scratchFileName('a'.repeat(12), 'bak')), 'old ciphertext');
    writeFileSync(join(secrets, 'other.txt'), 'not ours');

    expect((await store.remove()).ok).toBe(true);
    expect(readdirSync(secrets)).toEqual(['other.txt']);
  });

  it('keeps the key, and says so, when deleting last4 fails', async () => {
    const { dir, store, db } = setup();
    expect((await store.save(KEY)).ok).toBe(true);
    db.exec(
      "CREATE TRIGGER t BEFORE DELETE ON settings BEGIN SELECT RAISE(ABORT, 'disk I/O'); END;",
    );

    expect(await store.remove()).toEqual({
      ok: false,
      error: 'storage-failed',
      status: { state: 'ok', last4: 'WXYZ' },
    });
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY);
    expect(await store.status()).toEqual({ state: 'ok', last4: 'WXYZ' });
  });

  it('keeps last4, and says so, when the key file cannot be deleted', async () => {
    const { dir, store, db } = setup();
    expect((await store.save(KEY)).ok).toBe(true);
    const secrets = join(dir, 'secrets');
    chmodSync(secrets, 0o500); // the file can't be unlinked from a read-only folder
    try {
      expect(await store.remove()).toEqual({
        ok: false,
        error: 'storage-failed',
        status: { state: 'ok', last4: 'WXYZ' },
      });
    } finally {
      chmodSync(secrets, 0o700);
    }
    expect(existsSync(keyFile(dir))).toBe(true);
    expect(db.prepare("SELECT value FROM settings WHERE key = 'key_last4'").get()).toEqual({
      value: JSON.stringify('WXYZ'),
    });
    expect(await store.status()).toEqual({ state: 'ok', last4: 'WXYZ' });
  });

  it('reports missing, never ok, when the file was deleted but the database commit failed', async () => {
    const { dir, store, db } = setup();
    expect((await store.save(KEY)).ok).toBe(true);
    failAtCommit(db, 'DELETE');

    const result = await store.remove();
    expect(result).toEqual({ ok: false, error: 'storage-failed', status: { state: 'missing' } });
    expect(existsSync(keyFile(dir))).toBe(false);
    expect(await store.status()).toEqual({ state: 'missing' });
  });

  it('waits for a save in progress, so a slow save cannot bring the key back afterwards', async () => {
    const { dir, db, tracer } = setup();
    const verifier = new GatedVerifier();
    const store = new KeyStore({
      dir,
      db,
      encryptor: new FakeEncryptor(),
      verifier,
      tracer,
      forgetKey: () => undefined,
    });
    const saving = store.save(KEY_A);
    const removing = store.remove();
    for (let i = 0; i < 50 && verifier.pending.length === 0; i += 1) await tick();
    verifier.pending.splice(0).forEach((p) => {
      p.release();
    });
    expect((await saving).ok).toBe(true);
    expect(await removing).toEqual({ ok: true, status: { state: 'missing' } });
    expect(existsSync(keyFile(dir))).toBe(false);
    expect(await store.status()).toEqual({ state: 'missing' });
  });

  it('results match the IPC schema and are traced with their outcome only', async () => {
    const { store, spans } = setup();
    expect((await store.save(KEY)).ok).toBe(true);
    const result = await store.remove();
    expect(KeyRemoveResultSchema.parse(result)).toEqual(result);
    const span = spans().find((r) => r.name === 'key.remove');
    expect(JSON.parse(span?.attributes ?? 'null')).toEqual({ 'key.remove.outcome': 'ok' });
  });
});

describe('KeyStore.test', () => {
  it('re-verifies the saved key and reports ok', async () => {
    const { store, verifier, spans } = setup();
    expect((await store.save(KEY)).ok).toBe(true);
    expect(await store.test()).toEqual({ ok: true, status: { state: 'ok', last4: 'WXYZ' } });
    expect(verifier.calls).toBe(2);
    const span = spans().find((r) => r.name === 'key.test');
    expect(JSON.parse(span?.attributes ?? 'null')).toEqual({ 'key.test.outcome': 'ok' });
  });

  it('reports missing, and asks no one, when there is no key', async () => {
    const { store, verifier, spans } = setup();
    expect(await store.test()).toEqual({
      ok: false,
      error: 'missing',
      status: { state: 'missing' },
    });
    expect(verifier.calls).toBe(0);
    const span = spans().find((r) => r.name === 'key.test');
    expect(JSON.parse(span?.attributes ?? 'null')).toEqual({ 'key.test.outcome': 'missing' });
  });

  it('marks the key invalid when Anthropic now rejects it, until a good save or a remove', async () => {
    const { store, verifier } = setup();
    expect((await store.save(KEY)).ok).toBe(true);
    verifier.outcome = 'rejected';
    expect(await store.test()).toEqual({
      ok: false,
      error: 'rejected',
      status: { state: 'invalid', last4: 'WXYZ' },
    });
    expect(await store.status()).toEqual({ state: 'invalid', last4: 'WXYZ' });

    verifier.outcome = 'ok';
    expect(await store.save(KEY_B)).toEqual({ ok: true, status: { state: 'ok', last4: 'BBBB' } });

    verifier.outcome = 'rejected';
    await store.test();
    expect((await store.status()).state).toBe('invalid');
    expect((await store.remove()).ok).toBe(true);
    expect(await store.status()).toEqual({ state: 'missing' });
  });

  it('leaves the state alone when Anthropic cannot be reached or errors', async () => {
    for (const outcome of ['unreachable', 'failed'] as const) {
      const { store, verifier } = setup();
      expect((await store.save(KEY)).ok).toBe(true);
      verifier.outcome = outcome;
      expect(await store.test()).toEqual({
        ok: false,
        error: outcome,
        status: { state: 'ok', last4: 'WXYZ' },
      });
      await telemetry?.shutdown();
      telemetry = undefined;
    }
  });

  // Deliberate change from the first version of this PR: a key this Mac can't decrypt is not a
  // valid key, so it is invalid (and the gate shows), not ok.
  it('marks the key invalid when it cannot be decrypted, until a good save or a remove', async () => {
    const encryptor = new LockableEncryptor();
    const { store, verifier } = setup({ encryptor });
    expect((await store.save(KEY)).ok).toBe(true);
    encryptor.locked = true;
    const calls = verifier.calls;

    const result = await store.test();
    expect(result).toEqual({
      ok: false,
      error: 'unreadable',
      status: { state: 'invalid', last4: 'WXYZ' },
    });
    expect(verifier.calls).toBe(calls);
    expect(mainArea({ kind: 'known', status: result.status }, false)).toBe('gate');
    expect(mainArea({ kind: 'known', status: await store.status() }, false)).toBe('gate');

    encryptor.locked = false;
    expect(await store.save(KEY_B)).toEqual({ ok: true, status: { state: 'ok', last4: 'BBBB' } });
    encryptor.locked = true;
    await store.test();
    expect((await store.status()).state).toBe('invalid');
    expect((await store.remove()).ok).toBe(true);
    expect(await store.status()).toEqual({ state: 'missing' });
  });

  it('results match the IPC schema and never contain the key', async () => {
    for (const outcome of ['ok', 'rejected', 'unreachable', 'failed'] as const) {
      const { store, verifier } = setup();
      await store.save(KEY);
      verifier.outcome = outcome;
      const result = await store.test();
      expect(KeyTestResultSchema.parse(result)).toEqual(result);
      expect(JSON.stringify(result)).not.toContain(KEY.slice(0, -4));
      await telemetry?.shutdown();
      telemetry = undefined;
    }
  });
});

describe('KeyStore.status checks the key can be decrypted', () => {
  /** A fresh store over the same disk and database: what an app restart sees. */
  function relaunch(dir: string, db: Db, encryptor: Encryptor, tracer: Tracer): KeyStore {
    return new KeyStore({
      dir,
      db,
      encryptor,
      verifier: new FakeVerifier('ok'),
      tracer,
      forgetKey: () => undefined,
    });
  }

  it('says invalid at launch when the key file is not ciphertext', async () => {
    const { dir, db, store, tracer } = setup();
    expect((await store.save(KEY)).ok).toBe(true);
    writeFileSync(keyFile(dir), 'not ciphertext');

    const again = relaunch(dir, db, new FakeEncryptor(), tracer);
    expect(await again.status()).toEqual({ state: 'invalid', last4: 'WXYZ' });
    expect(mainArea({ kind: 'known', status: await again.status() }, false)).toBe('gate');
  });

  it('says invalid at launch when this Mac cannot decrypt the file, and it stays so', async () => {
    const encryptor = new LockableEncryptor();
    const { dir, db, store, tracer } = setup({ encryptor });
    expect((await store.save(KEY)).ok).toBe(true);
    encryptor.locked = true;
    const again = relaunch(dir, db, encryptor, tracer);
    expect(await again.status()).toEqual({ state: 'invalid', last4: 'WXYZ' });
    const decrypts = encryptor.decrypts;
    expect(await again.status()).toEqual({ state: 'invalid', last4: 'WXYZ' });
    expect(encryptor.decrypts).toBe(decrypts); // a permanent failure isn't retried
  });

  it('does not keep a transient failure: once the Keychain opens, the key is ok again', async () => {
    const encryptor = new LockableEncryptor();
    const { dir, db, store, tracer } = setup({ encryptor });
    expect((await store.save(KEY)).ok).toBe(true);
    encryptor.unavailable = true;
    const again = relaunch(dir, db, encryptor, tracer);
    expect(await again.status()).toEqual({ state: 'invalid', last4: 'WXYZ' });
    expect(await again.load()).toBeUndefined();
    expect(await again.test()).toEqual({
      ok: false,
      error: 'encryption-unavailable',
      status: { state: 'invalid', last4: 'WXYZ' },
    });

    encryptor.unavailable = false;
    expect(await again.status()).toEqual({ state: 'ok', last4: 'WXYZ' });
    expect((await again.load())?.last4).toBe('WXYZ');
  });

  it('decrypts once per good key, not on every status call', async () => {
    const encryptor = new LockableEncryptor();
    const { dir, db, store, tracer } = setup({ encryptor });
    expect((await store.save(KEY)).ok).toBe(true);
    const again = relaunch(dir, db, encryptor, tracer);
    await again.status();
    await again.status();
    await again.status();
    expect(encryptor.decrypts).toBe(1);
  });

  it('a failed decrypt of an old key that overlaps a save cannot mark the new key invalid', async () => {
    const encryptor = new GatedDecryptEncryptor();
    const { dir, db, tracer } = setup();
    const store = relaunch(dir, db, encryptor, tracer);
    // An old, broken key file, as left by another Mac.
    expect((await store.save(KEY_A)).ok).toBe(true);
    writeFileSync(keyFile(dir), 'not ciphertext');

    const loading = store.load();
    const saving = store.save(KEY_B);
    for (let i = 0; i < 50; i += 1) {
      await tick();
      encryptor.pending.splice(0).forEach((release) => {
        release();
      });
    }
    expect(await loading).toBeUndefined();
    expect(await saving).toEqual({ ok: true, status: { state: 'ok', last4: 'BBBB' } });
    expect(await store.status()).toEqual({ state: 'ok', last4: 'BBBB' });
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
