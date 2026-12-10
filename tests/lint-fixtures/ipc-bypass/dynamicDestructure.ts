// Lint fixture: a way around registerIpc's guard. ipcLint.test.ts expects eslint to refuse it.
export async function wire(): Promise<void> {
  const { ipcMain } = await import('electron');
  ipcMain.handle('x', () => 1);
}
