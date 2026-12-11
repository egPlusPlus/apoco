import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  ApocoBridge,
  HealthReport,
  KeyRemoveResult,
  KeySetResult,
  KeyStatus,
  VoicePickResult,
  VoiceStatus,
  KeyTestResult,
  channels,
  keyEvents,
} from '../shared/ipc.js';
import { ipcPreloads } from '../generated/ipcPreloads.js';
import type {
  ListenBridge,
  ListenResult,
  ListenStartResult,
  VoicePrefs,
  listenChannels,
  voicePrefsChannels,
} from '../shared/listenIpc.js';

// Bundled into one file (scripts/build-preload.mjs), since a sandboxed preload can only require
// 'electron'. What it bundles imports only types from src/shared, so channel names are
// type-checked, not imported, and no package (zod, say) ends up in the preload.
const HEALTH: (typeof channels)['health'] = 'app:health';
const KEY_STATUS: (typeof channels)['keyStatus'] = 'key:status';
const KEY_SET: (typeof channels)['keySet'] = 'key:set';
const VOICE_STATUS: (typeof channels)['voiceStatus'] = 'voice:status';
const VOICE_PICK: (typeof channels)['voicePick'] = 'voice:model:pick';
const KEY_TEST: (typeof channels)['keyTest'] = 'key:test';
const KEY_REMOVE: (typeof channels)['keyRemove'] = 'key:remove';
const KEY_CHANGED: (typeof keyEvents)['status'] = 'key:changed';

const LISTEN_START: (typeof listenChannels)['start'] = 'voice:listen:start';
const LISTEN_PCM: (typeof listenChannels)['pcm'] = 'voice:pcm';
const LISTEN_STOP: (typeof listenChannels)['stop'] = 'voice:listen:stop';
const VOICE_PREFS: (typeof voicePrefsChannels)['get'] = 'voice:prefs';
const VOICE_PREFS_SET: (typeof voicePrefsChannels)['set'] = 'voice:prefs:set';

// Audio goes to main only while the mic is held; transcripts come back as the replies.
const listen: ListenBridge = {
  startListening: () => ipcRenderer.invoke(LISTEN_START) as Promise<ListenStartResult>,
  sendPcm: (chunk) => ipcRenderer.invoke(LISTEN_PCM, chunk) as Promise<ListenResult>,
  stopListening: (listenId) =>
    ipcRenderer.invoke(LISTEN_STOP, { listenId }) as Promise<ListenResult>,
  voicePrefs: () => ipcRenderer.invoke(VOICE_PREFS) as Promise<VoicePrefs>,
  setVoicePrefs: (prefs) => ipcRenderer.invoke(VOICE_PREFS_SET, prefs) as Promise<VoicePrefs>,
};

const bridge: ApocoBridge = {
  health: () => ipcRenderer.invoke(HEALTH) as Promise<HealthReport>,
  keyStatus: () => ipcRenderer.invoke(KEY_STATUS) as Promise<KeyStatus>,
  setKey: (key) => ipcRenderer.invoke(KEY_SET, key) as Promise<KeySetResult>,
  // Only a kind crosses: main opens the file dialog and reads the file itself.
  voiceStatus: () => ipcRenderer.invoke(VOICE_STATUS) as Promise<VoiceStatus>,
  pickVoiceModel: (kind) => ipcRenderer.invoke(VOICE_PICK, { kind }) as Promise<VoicePickResult>,
  testKey: () => ipcRenderer.invoke(KEY_TEST) as Promise<KeyTestResult>,
  removeKey: () => ipcRenderer.invoke(KEY_REMOVE) as Promise<KeyRemoveResult>,
  // Only the payload is handed over, never the IpcRendererEvent; the window parses it.
  onKeyStatus: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: unknown) => {
      listener(payload);
    };
    ipcRenderer.on(KEY_CHANGED, handler);
    return () => ipcRenderer.removeListener(KEY_CHANGED, handler);
  },
  ...listen,
  // Each feature module's part (exported as ipcPreload, found by scripts/ipc-registry.mjs).
  ...ipcPreloads(ipcRenderer),
};

contextBridge.exposeInMainWorld('apoco', bridge);
