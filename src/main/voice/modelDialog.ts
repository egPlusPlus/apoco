import { BrowserWindow, dialog, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron';
import type { VoiceKind } from '../../shared/ipc.js';

function options(kind: VoiceKind): OpenDialogOptions {
  switch (kind) {
    case 'whisper':
      return {
        title: 'Choose a Whisper model',
        buttonLabel: 'Add model',
        filters: [{ name: 'Whisper ggml model', extensions: ['bin'] }],
        properties: ['openFile'],
      };
    case 'piper':
      return {
        title: 'Choose a Piper voice',
        message: 'Its .onnx.json must be in the same folder.',
        buttonLabel: 'Add voice',
        filters: [{ name: 'Piper voice', extensions: ['onnx'] }],
        properties: ['openFile'],
      };
  }
}

/**
 * main's native open dialog, attached to the asking window. The filter is a convenience: the
 * file's bytes are checked after, whatever its name.
 */
export async function pickModelFile(
  kind: VoiceKind,
  event: IpcMainInvokeEvent,
): Promise<string | undefined> {
  const win = BrowserWindow.fromWebContents(event.sender);
  const opts = options(kind);
  const result =
    win === null ? await dialog.showOpenDialog(opts) : await dialog.showOpenDialog(win, opts);
  if (result.canceled) return undefined;
  return result.filePaths[0];
}
