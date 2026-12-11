import type { IpcRenderer } from 'electron';
import type { ApocoBridge, VoicePickResult, VoiceStatus } from '../../shared/ipc.js';
import type { voiceChannels } from '../../shared/voiceIpc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const VOICE_STATUS: (typeof voiceChannels)['status'] = 'voice:status';
const VOICE_PICK: (typeof voiceChannels)['pick'] = 'voice:model:pick';

/** The voice models part of window.apoco. Only a kind crosses: main opens the dialog and reads the file. */
export const ipcPreload = (
  ipc: IpcRenderer,
): Pick<ApocoBridge, 'voiceStatus' | 'pickVoiceModel'> => ({
  voiceStatus: () => ipc.invoke(VOICE_STATUS) as Promise<VoiceStatus>,
  pickVoiceModel: (kind) => ipc.invoke(VOICE_PICK, { kind }) as Promise<VoicePickResult>,
});
