import type { SafeStorage } from 'electron';
import type { Encryptor } from './keyStore.js';

type Storage = Pick<
  SafeStorage,
  | 'isAsyncEncryptionAvailable'
  | 'encryptStringAsync'
  | 'decryptStringAsync'
  | 'getSelectedStorageBackend'
>;

/**
 * The app's Encryptor: Electron safeStorage, whose key macOS keeps in the Keychain. On Linux the
 * 'basic_text' backend uses a hard-coded password, which is plaintext in all but name, so it
 * counts as unavailable.
 */
export function safeStorageEncryptor(safeStorage: Storage, platform: NodeJS.Platform): Encryptor {
  return {
    async isAvailable() {
      if (platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
        return false;
      }
      return safeStorage.isAsyncEncryptionAvailable();
    },
    encrypt: (plain) => safeStorage.encryptStringAsync(plain),
    decrypt: async (cipher) => (await safeStorage.decryptStringAsync(cipher)).result,
  };
}
