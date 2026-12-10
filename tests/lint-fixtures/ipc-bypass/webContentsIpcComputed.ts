// Lint fixture: a way around registerIpc's guard. ipcLint.test.ts expects eslint to refuse it.
import { BrowserWindow } from 'electron';

const win = new BrowserWindow();
win.webContents['ipc'].handle('x', () => 1);
