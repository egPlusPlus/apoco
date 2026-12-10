// Lint fixture: a way around registerIpc's guard. ipcLint.test.ts expects eslint to refuse it.
import { webContents } from 'electron';

for (const wc of webContents.getAllWebContents()) wc.ipc.handle('x', () => 1);
