import type { IpcContract, VoiceKind, VoicePickResult, VoiceStatus } from './ipc.js';

/**
 * The local voice models' channels (voice-01): which Whisper and Piper models are chosen, and
 * choosing one. The voice feature module: main's half is src/main/voice/voiceIpc.ts, the
 * window's src/main/voice/voicePreload.ts. The window never sends a path: main opens the file
 * dialog itself.
 */
export const voiceChannels = {
  status: 'voice:status',
  pick: 'voice:model:pick',
} as const;

/** The voice feature's part of the IPC contract (src/shared/ipc.ts). */
export const ipcContract = {
  feature: 'voice',
  invoke: [voiceChannels.status, voiceChannels.pick],
  sync: [],
  events: [],
} as const satisfies IpcContract;

/** The voice models part of window.apoco (src/main/voice/voicePreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    voiceStatus(): Promise<VoiceStatus>;
    /** Asks main to open a file dialog for this kind of model, then check and save the choice. */
    pickVoiceModel(kind: VoiceKind): Promise<VoicePickResult>;
  }
}
