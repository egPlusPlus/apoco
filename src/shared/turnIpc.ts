import type { IpcContract } from './ipc.js';
import type {
  SessionRespondRequest,
  SessionRespondResult,
  SessionSendRequest,
  SessionSendResult,
  SessionStopRequest,
  SessionStopResult,
  SessionThread,
  TurnEventType,
  turnChannels,
  turnEvents,
} from './sessionIpc.js';

/**
 * The turns feature module (chat-02): sending a message and streaming the tutor's reply. Its
 * channels and payload schemas are in src/shared/sessionIpc.ts; main's half is
 * src/main/sessions/turnIpc.ts, the window's src/main/sessions/turnPreload.ts.
 *
 * A shared file may only type-import another (the renderer build can't resolve a relative value
 * import), so the names are restated here. The mapped types make them exact: a channel missing,
 * added or misspelled is a compile error.
 */
const invoke: { readonly [K in keyof typeof turnChannels]: (typeof turnChannels)[K] } = {
  send: 'session:send',
  respond: 'session:respond',
  stop: 'session:stop',
  thread: 'query:thread',
};
const events: { readonly [K in keyof typeof turnEvents]: (typeof turnEvents)[K] } = {
  delta: 'turn:delta',
  done: 'turn:done',
  error: 'turn:error',
};

/** The turns feature's part of the IPC contract (src/shared/ipc.ts). */
export const ipcContract = {
  feature: 'turns',
  invoke: Object.values(invoke),
  sync: [],
  events: Object.values(events),
} as const satisfies IpcContract;

/** The turn part of window.apoco (src/main/sessions/turnPreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    sendMessage(request: SessionSendRequest): Promise<SessionSendResult>;
    respond(request: SessionRespondRequest): Promise<SessionRespondResult>;
    stopTurn(request: SessionStopRequest): Promise<SessionStopResult>;
    getThread(sessionId: string): Promise<SessionThread | null>;
    /** Calls listener with each turn event main sends this window, unparsed; returns unsubscribe. */
    onTurnEvent(listener: (event: { type: TurnEventType; payload: unknown }) => void): () => void;
  }
}
