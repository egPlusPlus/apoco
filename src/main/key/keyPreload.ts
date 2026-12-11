import type { IpcRenderer, IpcRendererEvent } from 'electron';
import type {
  ApocoBridge,
  KeyRemoveResult,
  KeySetResult,
  KeyStatus,
  KeyTestResult,
} from '../../shared/ipc.js';
import type { keyChannels, keyEvents } from '../../shared/keyIpc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const KEY_STATUS: (typeof keyChannels)['status'] = 'key:status';
const KEY_SET: (typeof keyChannels)['set'] = 'key:set';
const KEY_TEST: (typeof keyChannels)['test'] = 'key:test';
const KEY_REMOVE: (typeof keyChannels)['remove'] = 'key:remove';
const KEY_CHANGED: (typeof keyEvents)['status'] = 'key:changed';

/** The key part of window.apoco: the key goes to main once, on setKey; only statuses come back. */
export const ipcPreload = (
  ipc: IpcRenderer,
): Pick<ApocoBridge, 'keyStatus' | 'setKey' | 'testKey' | 'removeKey' | 'onKeyStatus'> => ({
  keyStatus: () => ipc.invoke(KEY_STATUS) as Promise<KeyStatus>,
  setKey: (key) => ipc.invoke(KEY_SET, key) as Promise<KeySetResult>,
  testKey: () => ipc.invoke(KEY_TEST) as Promise<KeyTestResult>,
  removeKey: () => ipc.invoke(KEY_REMOVE) as Promise<KeyRemoveResult>,
  // Only the payload is handed over, never the IpcRendererEvent; the window parses it.
  onKeyStatus: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: unknown) => {
      listener(payload);
    };
    ipc.on(KEY_CHANGED, handler);
    return () => ipc.removeListener(KEY_CHANGED, handler);
  },
});
