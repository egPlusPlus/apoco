// Lint fixture: a way around registerIpc's guard. ipcLint.test.ts expects eslint to refuse it.
import { BrowserWindow } from 'electron';

const { ipc } = new BrowserWindow().webContents;
ipc.handle('x', () => 1);
