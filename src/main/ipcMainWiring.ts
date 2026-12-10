import { ipcMain, webContents } from 'electron';
import { registerIpc, type IpcDeps } from './ipcHandlers.js';
import { ipcSurfaceProblems, type Registered } from './ipcSurface.js';

/**
 * The one file that may import Electron's IPC registry. It hands it to registerIpc, whose guard
 * every handler goes through, and to the runtime check that nothing else got registered. Lint
 * refuses the import anywhere else (eslint.config.mjs); tests/unit/ipcLint.test.ts checks this
 * file stays this small.
 */
export function wireIpcMain(deps: IpcDeps): Registered {
  return registerIpc(ipcMain, deps);
}

/** What is wrong with the IPC surface right now (see ipcSurfaceProblems); empty if nothing. */
export function ipcSurfaceNow(registered: Registered): string[] {
  return ipcSurfaceProblems(ipcMain, registered, webContents.getAllWebContents());
}
