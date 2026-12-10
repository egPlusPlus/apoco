import { BrowserWindow, dialog, type OpenDialogOptions } from 'electron';

const OPTIONS: OpenDialogOptions = {
  title: 'Choose your notes folder',
  message: 'Apoco reads the notes and PDFs in it and never changes them.',
  buttonLabel: 'Use this folder',
  properties: ['openDirectory'],
};

/** main's native folder dialog, attached to the focused window. */
export async function pickNotesFolder(): Promise<string | undefined> {
  const win = BrowserWindow.getFocusedWindow();
  const result =
    win === null ? await dialog.showOpenDialog(OPTIONS) : await dialog.showOpenDialog(win, OPTIONS);
  if (result.canceled) return undefined;
  return result.filePaths[0];
}
