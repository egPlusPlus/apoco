// Lint fixture: a way around registerIpc's guard. ipcLint.test.ts expects eslint to refuse it.
import { ipcMain as main } from 'electron';

main.handle('x', () => 1);
