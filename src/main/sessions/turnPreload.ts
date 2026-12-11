import type { IpcRenderer, IpcRendererEvent } from 'electron';
import type { ApocoBridge } from '../../shared/ipc.js';
import type {
  SessionRespondResult,
  SessionSendResult,
  SessionStopResult,
  SessionThread,
  TurnEventType,
  turnChannels,
  turnEvents,
} from '../../shared/sessionIpc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const SESSION_SEND: (typeof turnChannels)['send'] = 'session:send';
const SESSION_RESPOND: (typeof turnChannels)['respond'] = 'session:respond';
const SESSION_STOP: (typeof turnChannels)['stop'] = 'session:stop';
const QUERY_THREAD: (typeof turnChannels)['thread'] = 'query:thread';
const TURN_EVENTS: readonly [TurnEventType, (typeof turnEvents)[TurnEventType]][] = [
  ['delta', 'turn:delta'],
  ['done', 'turn:done'],
  ['error', 'turn:error'],
];

/** The turn part of window.apoco: send, answer, stop, and the stream of a turn's events. */
export const ipcPreload = (
  ipc: IpcRenderer,
): Pick<ApocoBridge, 'sendMessage' | 'respond' | 'stopTurn' | 'getThread' | 'onTurnEvent'> => ({
  sendMessage: (request) => ipc.invoke(SESSION_SEND, request) as Promise<SessionSendResult>,
  respond: (request) => ipc.invoke(SESSION_RESPOND, request) as Promise<SessionRespondResult>,
  stopTurn: (request) => ipc.invoke(SESSION_STOP, request) as Promise<SessionStopResult>,
  getThread: (id) => ipc.invoke(QUERY_THREAD, id) as Promise<SessionThread | null>,
  // Only the payload is handed over, never the IpcRendererEvent; the window parses it.
  onTurnEvent: (listener) => {
    const subscriptions = TURN_EVENTS.map(([type, channel]) => {
      const handler = (_event: IpcRendererEvent, payload: unknown) => {
        listener({ type, payload });
      };
      ipc.on(channel, handler);
      return () => ipc.removeListener(channel, handler);
    });
    return () => {
      for (const unsubscribe of subscriptions) unsubscribe();
    };
  },
});
