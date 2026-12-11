import type { IpcRenderer } from 'electron';
import type { ApocoBridge } from '../../shared/ipc.js';
import type {
  ListenResult,
  ListenStartResult,
  VoicePrefs,
  listenChannels,
  voicePrefsChannels,
} from '../../shared/listenIpc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const LISTEN_START: (typeof listenChannels)['start'] = 'voice:listen:start';
const LISTEN_PCM: (typeof listenChannels)['pcm'] = 'voice:pcm';
const LISTEN_STOP: (typeof listenChannels)['stop'] = 'voice:listen:stop';
const VOICE_PREFS: (typeof voicePrefsChannels)['get'] = 'voice:prefs';
const VOICE_PREFS_SET: (typeof voicePrefsChannels)['set'] = 'voice:prefs:set';

/**
 * The listening part of window.apoco. Audio goes to main only while the mic is held; transcripts
 * come back as the replies.
 */
export const ipcPreload = (
  ipc: IpcRenderer,
): Pick<
  ApocoBridge,
  'startListening' | 'sendPcm' | 'stopListening' | 'voicePrefs' | 'setVoicePrefs'
> => ({
  startListening: () => ipc.invoke(LISTEN_START) as Promise<ListenStartResult>,
  sendPcm: (chunk) => ipc.invoke(LISTEN_PCM, chunk) as Promise<ListenResult>,
  stopListening: (listenId) => ipc.invoke(LISTEN_STOP, { listenId }) as Promise<ListenResult>,
  voicePrefs: () => ipc.invoke(VOICE_PREFS) as Promise<VoicePrefs>,
  setVoicePrefs: (prefs) => ipc.invoke(VOICE_PREFS_SET, prefs) as Promise<VoicePrefs>,
});
