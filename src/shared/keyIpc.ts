import type {
  IpcContract,
  KeyRemoveResult,
  KeySetResult,
  KeyStatus,
  KeyTestResult,
} from './ipc.js';

/**
 * The Claude API key's channels (key-01 to key-04). The key feature module: main's half is
 * src/main/key/keyIpc.ts, the window's src/main/key/keyPreload.ts. The key itself crosses IPC
 * once, on key:set; every answer carries only its status.
 */
export const keyChannels = {
  status: 'key:status',
  set: 'key:set',
  test: 'key:test',
  remove: 'key:remove',
} as const;

/**
 * main → window key events. status carries a KeyStatus, sent to every app window when it
 * changes without the window asking: a 401 mid-session made the key invalid (key-04).
 */
export const keyEvents = {
  status: 'key:changed',
} as const;

/** The key feature's part of the IPC contract (src/shared/ipc.ts). */
export const ipcContract = {
  feature: 'key',
  invoke: [keyChannels.status, keyChannels.set, keyChannels.test, keyChannels.remove],
  sync: [],
  events: [keyEvents.status],
} as const satisfies IpcContract;

/** The key part of window.apoco (src/main/key/keyPreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    keyStatus(): Promise<KeyStatus>;
    /** Sends the pasted key to main: the only time it crosses IPC. */
    setKey(key: string): Promise<KeySetResult>;
    /** Asks Anthropic, from main, whether the saved key still works. */
    testKey(): Promise<KeyTestResult>;
    /** Deletes the saved key. The window confirms with the learner first. */
    removeKey(): Promise<KeyRemoveResult>;
    /** Calls listener with each key status main pushes, unparsed; returns unsubscribe. */
    onKeyStatus(listener: (status: unknown) => void): () => void;
  }
}
