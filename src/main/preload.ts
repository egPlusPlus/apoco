import { contextBridge, ipcRenderer } from 'electron';
import type { ApocoBridge, HealthReport, channels } from '../shared/ipc.js';

// Sandboxed preloads can only require 'electron', so channel names are type-checked, not imported.
const HEALTH: (typeof channels)['health'] = 'app:health';

const bridge: ApocoBridge = {
  health: () => ipcRenderer.invoke(HEALTH) as Promise<HealthReport>,
};

contextBridge.exposeInMainWorld('apoco', bridge);
