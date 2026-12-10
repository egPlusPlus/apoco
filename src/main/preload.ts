import { contextBridge, ipcRenderer } from 'electron';
import type {
  ApocoBridge,
  HealthReport,
  KeySetResult,
  KeyStatus,
  channels,
} from '../shared/ipc.js';

// Sandboxed preloads can only require 'electron', so channel names are type-checked, not imported.
const HEALTH: (typeof channels)['health'] = 'app:health';
const KEY_STATUS: (typeof channels)['keyStatus'] = 'key:status';
const KEY_SET: (typeof channels)['keySet'] = 'key:set';

const bridge: ApocoBridge = {
  health: () => ipcRenderer.invoke(HEALTH) as Promise<HealthReport>,
  keyStatus: () => ipcRenderer.invoke(KEY_STATUS) as Promise<KeyStatus>,
  setKey: (key) => ipcRenderer.invoke(KEY_SET, key) as Promise<KeySetResult>,
};

contextBridge.exposeInMainWorld('apoco', bridge);
