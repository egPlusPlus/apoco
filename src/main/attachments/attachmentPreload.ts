import type { IpcRenderer } from 'electron';
import type { ApocoBridge } from '../../shared/ipc.js';
import type { AttachmentAddResult, attachmentChannels } from '../../shared/attachmentIpc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const ATTACHMENT_ADD: (typeof attachmentChannels)['add'] = 'attachment:add';
const QUERY_ATTACHMENT: (typeof attachmentChannels)['get'] = 'query:attachment';

/** The attachment part of window.apoco. Only the image's bytes cross; main checks and stores them. */
export const ipcPreload = (
  ipc: IpcRenderer,
): Pick<ApocoBridge, 'addAttachment' | 'getAttachment'> => ({
  addAttachment: (bytes) => ipc.invoke(ATTACHMENT_ADD, bytes) as Promise<AttachmentAddResult>,
  getAttachment: (id) => ipc.invoke(QUERY_ATTACHMENT, id) as Promise<string | null>,
});
