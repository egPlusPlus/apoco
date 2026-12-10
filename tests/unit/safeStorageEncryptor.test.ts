import { describe, expect, it } from 'vitest';
import { safeStorageEncryptor } from '../../src/main/key/safeStorageEncryptor.js';

type Backend = 'basic_text' | 'gnome_libsecret' | 'kwallet' | 'kwallet5' | 'kwallet6' | 'unknown';

/** Stands in for Electron's safeStorage; records what it was asked. */
function fakeSafeStorage(opts: { available?: boolean; backend?: Backend; fail?: Error } = {}) {
  const calls: string[] = [];
  const storage = {
    isAsyncEncryptionAvailable: () => {
      calls.push('isAsyncEncryptionAvailable');
      return Promise.resolve(opts.available ?? true);
    },
    getSelectedStorageBackend: (): Backend => {
      calls.push('getSelectedStorageBackend');
      return opts.backend ?? 'gnome_libsecret';
    },
    encryptStringAsync: (plain: string) => {
      calls.push('encryptStringAsync');
      return opts.fail ? Promise.reject(opts.fail) : Promise.resolve(Buffer.from(`x${plain}`));
    },
    decryptStringAsync: (cipher: Buffer) => {
      calls.push('decryptStringAsync');
      return opts.fail
        ? Promise.reject(opts.fail)
        : Promise.resolve({ shouldReEncrypt: false, result: cipher.toString().slice(1) });
    },
  };
  return { storage, calls };
}

describe('safeStorageEncryptor', () => {
  it.each([true, false])('on macOS, isAvailable is isAsyncEncryptionAvailable (%s)', async (v) => {
    const { storage, calls } = fakeSafeStorage({ available: v });
    expect(await safeStorageEncryptor(storage, 'darwin').isAvailable()).toBe(v);
    expect(calls).toEqual(['isAsyncEncryptionAvailable']);
  });

  it('on Linux, the basic_text backend counts as unavailable', async () => {
    const { storage, calls } = fakeSafeStorage({ available: true, backend: 'basic_text' });
    expect(await safeStorageEncryptor(storage, 'linux').isAvailable()).toBe(false);
    expect(calls).not.toContain('isAsyncEncryptionAvailable');
  });

  it('on Linux, a real keyring backend defers to isAsyncEncryptionAvailable', async () => {
    const { storage } = fakeSafeStorage({ available: true, backend: 'gnome_libsecret' });
    expect(await safeStorageEncryptor(storage, 'linux').isAvailable()).toBe(true);
  });

  it('encrypts with encryptStringAsync and decrypt returns .result', async () => {
    const { storage } = fakeSafeStorage();
    const enc = safeStorageEncryptor(storage, 'darwin');
    const cipher = await enc.encrypt('secret');
    expect(cipher.toString()).toBe('xsecret');
    expect(await enc.decrypt(cipher)).toBe('secret');
  });

  it('lets encryption and decryption failures through', async () => {
    const { storage } = fakeSafeStorage({ fail: new Error('keychain locked') });
    const enc = safeStorageEncryptor(storage, 'darwin');
    await expect(enc.encrypt('secret')).rejects.toThrow('keychain locked');
    await expect(enc.decrypt(Buffer.from('xsecret'))).rejects.toThrow('keychain locked');
  });
});
