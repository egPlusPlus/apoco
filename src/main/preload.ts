import { contextBridge, ipcRenderer } from 'electron';
import type {
  ApocoBridge,
  HealthReport,
  KeyRemoveResult,
  KeySetResult,
  KeyStatus,
  KeyTestResult,
  channels,
} from '../shared/ipc.js';

// Sandboxed preloads can only require 'electron', so channel names are type-checked, not imported.
const HEALTH: (typeof channels)['health'] = 'app:health';
const KEY_STATUS: (typeof channels)['keyStatus'] = 'key:status';
const KEY_SET: (typeof channels)['keySet'] = 'key:set';
const KEY_TEST: (typeof channels)['keyTest'] = 'key:test';
const KEY_REMOVE: (typeof channels)['keyRemove'] = 'key:remove';

const bridge: ApocoBridge = {
  health: () => ipcRenderer.invoke(HEALTH) as Promise<HealthReport>,
  keyStatus: () => ipcRenderer.invoke(KEY_STATUS) as Promise<KeyStatus>,
  setKey: (key) => ipcRenderer.invoke(KEY_SET, key) as Promise<KeySetResult>,
  testKey: () => ipcRenderer.invoke(KEY_TEST) as Promise<KeyTestResult>,
  removeKey: () => ipcRenderer.invoke(KEY_REMOVE) as Promise<KeyRemoveResult>,
};

contextBridge.exposeInMainWorld('apoco', bridge);
