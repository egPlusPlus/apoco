import { contextBridge, ipcRenderer } from 'electron';
import type {
  ApocoBridge,
  HealthReport,
  KeySetResult,
  KeyStatus,
  VoicePickResult,
  VoiceStatus,
  channels,
} from '../shared/ipc.js';

// Sandboxed preloads can only require 'electron', so channel names are type-checked, not imported.
const HEALTH: (typeof channels)['health'] = 'app:health';
const KEY_STATUS: (typeof channels)['keyStatus'] = 'key:status';
const KEY_SET: (typeof channels)['keySet'] = 'key:set';
const VOICE_STATUS: (typeof channels)['voiceStatus'] = 'voice:status';
const VOICE_PICK: (typeof channels)['voicePick'] = 'voice:model:pick';

const bridge: ApocoBridge = {
  health: () => ipcRenderer.invoke(HEALTH) as Promise<HealthReport>,
  keyStatus: () => ipcRenderer.invoke(KEY_STATUS) as Promise<KeyStatus>,
  setKey: (key) => ipcRenderer.invoke(KEY_SET, key) as Promise<KeySetResult>,
  // Only a kind crosses: main opens the file dialog and reads the file itself.
  voiceStatus: () => ipcRenderer.invoke(VOICE_STATUS) as Promise<VoiceStatus>,
  pickVoiceModel: (kind) => ipcRenderer.invoke(VOICE_PICK, { kind }) as Promise<VoicePickResult>,
};

contextBridge.exposeInMainWorld('apoco', bridge);
