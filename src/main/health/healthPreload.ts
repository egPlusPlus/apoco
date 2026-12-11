import type { IpcRenderer } from 'electron';
import type { healthChannels } from '../../shared/healthIpc.js';
import type { ApocoBridge, HealthReport } from '../../shared/ipc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const HEALTH: (typeof healthChannels)['check'] = 'app:health';

/** The health part of window.apoco. */
export const ipcPreload = (ipc: IpcRenderer): Pick<ApocoBridge, 'health'> => ({
  health: () => ipc.invoke(HEALTH) as Promise<HealthReport>,
});
