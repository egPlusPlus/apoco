import type { IpcRenderer } from 'electron';
import type { ApocoBridge } from '../../shared/ipc.js';
import type { UsageMonth, usageChannels } from '../../shared/usageIpc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const QUERY_USAGE: (typeof usageChannels)['month'] = 'query:usage';

/** The usage part of window.apoco: this month's token sums, read-only. */
export const ipcPreload = (ipc: IpcRenderer): Pick<ApocoBridge, 'usageThisMonth'> => ({
  usageThisMonth: () => ipc.invoke(QUERY_USAGE) as Promise<UsageMonth>,
});
