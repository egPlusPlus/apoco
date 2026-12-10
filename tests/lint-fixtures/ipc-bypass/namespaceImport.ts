// Lint fixture: a way around registerIpc's guard. ipcLint.test.ts expects eslint to refuse it.
import * as electron from 'electron';

electron.ipcMain.handle('x', () => 1);
