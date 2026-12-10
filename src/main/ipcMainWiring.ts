import { ipcMain } from 'electron';
import { registerIpc, type IpcDeps } from './ipcHandlers.js';

/**
 * The one file that may import Electron's IPC registry, and all it does is hand it to
 * registerIpc, whose guard every handler goes through. Lint refuses the import anywhere else
 * (eslint.config.mjs); tests/unit/ipcLint.test.ts checks this file stays this small.
 */
export function wireIpcMain(deps: IpcDeps): void {
  registerIpc(ipcMain, deps);
}
