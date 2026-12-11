import type { IpcRenderer } from 'electron';
import type { ApocoBridge } from '../../shared/ipc.js';
import type { NotesPickResult, NotesView, notesChannels } from '../../shared/notesIpc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const NOTES_PICK: (typeof notesChannels)['pick'] = 'notes:folder:pick';
const QUERY_NOTES: (typeof notesChannels)['get'] = 'query:notes';

/** The notes part of window.apoco. Nothing but the channel crosses: main opens the dialog. */
export const ipcPreload = (ipc: IpcRenderer): Pick<ApocoBridge, 'notes' | 'pickNotesFolder'> => ({
  notes: () => ipc.invoke(QUERY_NOTES) as Promise<NotesView>,
  pickNotesFolder: () => ipc.invoke(NOTES_PICK) as Promise<NotesPickResult>,
});
