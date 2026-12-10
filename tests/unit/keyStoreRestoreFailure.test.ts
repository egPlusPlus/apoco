/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { KeyStore, keyFile, type Encryptor } from '../../src/main/key/keyStore.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';

// File-system failures KeyStore must survive. node:fs is wrapped so a test can make
// linkSync fail (filesystems without hard links, e.g. exFAT) or the restore rename fail.
const fail = vi.hoisted(() => ({ restore: false, link: undefined as string | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    linkSync: (existing: string, created: string) => {
      if (fail.link !== undefined) {
        throw Object.assign(new Error(`${fail.link}: operation not supported, link`), {
          code: fail.link,
        });
      }
      real.linkSync(existing, created);
    },
    renameSync: (from: string, to: string) => {
      if (fail.restore && from.endsWith('.bak')) throw new Error('EIO: restore failed');
      real.renameSync(from, to);
    },
  };
});

const KEY_A = 'sk-ant-fake-first-0123456789-AAAA';
const KEY_B = 'sk-ant-fake-second-0123456789-BBBB';

const encode = (plain: string) => Buffer.from(`enc:${Buffer.from(plain).toString('base64')}`);
const decode = (cipher: Buffer) => Buffer.from(cipher.toString().slice(4), 'base64').toString();

const encryptor: Encryptor = {
  isAvailable: () => Promise.resolve(true),
  encrypt: (plain) => Promise.resolve(encode(plain)),
  decrypt: (cipher) => Promise.resolve(decode(cipher)),
};

let telemetry: Telemetry | undefined;
afterEach(async () => {
  fail.restore = false;
  fail.link = undefined;
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup(): { dir: string; db: Db; store: KeyStore } {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-key-'));
  const db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const store = new KeyStore({
    dir,
    db,
    encryptor,
    verifier: { verify: () => Promise.resolve('ok') },
    tracer: telemetry.tracer,
    forgetKey: () => undefined,
  });
  return { dir, db, store };
}

/** The next UPDATE of settings fails at COMMIT, after the new file was renamed into place. */
function failAtCommit(db: Db): void {
  db.exec(`
    CREATE TABLE p (id INTEGER PRIMARY KEY);
    CREATE TABLE c (pid INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER bad AFTER UPDATE ON settings BEGIN INSERT INTO c VALUES (999); END;
  `);
}

describe('KeyStore.save when both the commit and the restore fail', () => {
  it('drops the key file so status is missing, never the new key under the old last4', async () => {
    const { dir, db, store } = setup();
    expect((await store.save(KEY_A)).ok).toBe(true);
    failAtCommit(db);
    fail.restore = true;

    expect(await store.save(KEY_B)).toEqual({ ok: false, error: 'storage-failed' });
    expect(await store.status()).toEqual({ state: 'missing' });
    expect(await store.load()).toBeUndefined();
    expect(readdirSync(join(dir, 'secrets'))).toEqual([]);
    expect(keyFile(dir)).toBe(join(dir, 'secrets', 'anthropic.key'));
  });
});

describe.each(['ENOTSUP', 'EPERM'])('KeyStore.save where hard links fail (%s)', (code) => {
  it('still replaces an earlier key', async () => {
    const { dir, store } = setup();
    expect((await store.save(KEY_A)).ok).toBe(true);
    fail.link = code;

    expect(await store.save(KEY_B)).toEqual({ ok: true, status: { state: 'ok', last4: 'BBBB' } });
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY_B);
    expect(statSync(keyFile(dir)).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'secrets'))).toEqual(['anthropic.key']);
  });

  it('still puts the earlier key back when the commit fails after the rename', async () => {
    const { dir, db, store } = setup();
    expect((await store.save(KEY_A)).ok).toBe(true);
    fail.link = code;
    failAtCommit(db);

    expect(await store.save(KEY_B)).toEqual({ ok: false, error: 'storage-failed' });
    expect(await store.status()).toEqual({ state: 'ok', last4: 'AAAA' });
    expect(decode(readFileSync(keyFile(dir)))).toBe(KEY_A);
    expect(statSync(keyFile(dir)).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'secrets'))).toEqual(['anthropic.key']);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
