import { ipcPreload } from '../../src/main/sessions/turnPreload.js';
import { request, type PreloadPin } from './helpers/preloadPin.js';

/** Each turn channel and the type its payloads are tagged with. */
const TURN_TYPES = new Map([
  ['turn:delta', 'delta'],
  ['turn:done', 'done'],
  ['turn:error', 'error'],
]);

/** The turn feature's part of window.apoco, in full; tests/unit/preloadSurface.test.ts runs it. */
export const pin: PreloadPin = {
  feature: 'turn',
  preload: ipcPreload,
  asks: [
    {
      name: 'sendMessage',
      args: [request('send')],
      via: 'invoke',
      channel: 'session:send',
      sends: [request('send')],
    },
    {
      name: 'respond',
      args: [request('respond')],
      via: 'invoke',
      channel: 'session:respond',
      sends: [request('respond')],
    },
    {
      name: 'stopTurn',
      args: [request('stop')],
      via: 'invoke',
      channel: 'session:stop',
      sends: [request('stop')],
    },
    { name: 'getThread', args: ['s2'], via: 'invoke', channel: 'query:thread', sends: ['s2'] },
  ],
  subscriptions: [
    {
      name: 'onTurnEvent',
      channels: ['turn:delta', 'turn:done', 'turn:error'],
      // Each payload is tagged with its type; the IpcRendererEvent is never handed over.
      delivers: (channel, payload) => [{ type: TURN_TYPES.get(channel), payload }],
    },
  ],
  channels: {
    invoke: ['query:thread', 'session:respond', 'session:send', 'session:stop'],
    sendSync: [],
    on: ['turn:delta', 'turn:done', 'turn:error'],
  },
  counts: [4, 0, 3],
};
