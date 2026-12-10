/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, openDb } from '../../src/main/db/db.js';
import { KeyStore, keyFile, type Encryptor } from '../../src/main/key/keyStore.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';

// Double failure: the commit fails after the rename, AND putting the earlier file back fails.
// node:fs is wrapped so that only the restore rename (from the .bak backup) can be made to throw.
const fail = vi.hoisted(() => ({ restore: false }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (fail.restore && from.endsWith('.bak')) throw new Error('EIO: restore failed');
      real.renameSync(from, to);
    },
  };
});

const KEY_A = 'sk-ant-fake-first-0123456789-AAAA';
const KEY_B = 'sk-ant-fake-second-0123456789-BBBB';

const encryptor: Encryptor = {
  isAvailable: () => Promise.resolve(true),
  encrypt: (plain) => Promise.resolve(Buffer.from(`enc:${Buffer.from(plain).toString('base64')}`)),
  decrypt: (cipher) =>
    Promise.resolve(Buffer.from(cipher.toString().slice(4), 'base64').toString()),
};

let telemetry: Telemetry | undefined;
afterEach(async () => {
  fail.restore = false;
  await telemetry?.shutdown();
  telemetry = undefined;
});

describe('KeyStore.save when both the commit and the restore fail', () => {
  it('drops the key file so status is missing, never the new key under the old last4', async () => {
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
    });
    expect((await store.save(KEY_A)).ok).toBe(true);

    db.exec(`
      CREATE TABLE p (id INTEGER PRIMARY KEY);
      CREATE TABLE c (pid INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER bad AFTER UPDATE ON settings BEGIN INSERT INTO c VALUES (999); END;
    `);
    fail.restore = true;

    expect(await store.save(KEY_B)).toEqual({ ok: false, error: 'storage-failed' });
    expect(store.status()).toEqual({ state: 'missing' });
    expect(await store.load()).toBeUndefined();
    expect(readdirSync(join(dir, 'secrets'))).toEqual([]);
    expect(keyFile(dir)).toBe(join(dir, 'secrets', 'anthropic.key'));
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
