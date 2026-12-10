// Lint fixture: a way around registerIpc's guard. ipcLint.test.ts expects eslint to refuse it.
import { ipcMain } from 'electron';

ipcMain.prependListener('x', () => undefined);
