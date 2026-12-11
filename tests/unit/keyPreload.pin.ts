import { ipcPreload } from '../../src/main/key/keyPreload.js';
import type { PreloadPin } from './helpers/preloadPin.js';

/** The key feature's part of window.apoco, in full; tests/unit/preloadSurface.test.ts runs it. */
export const pin: PreloadPin = {
  feature: 'key',
  preload: ipcPreload,
  asks: [
    { name: 'keyStatus', args: [], via: 'invoke', channel: 'key:status', sends: [] },
    {
      name: 'setKey',
      // Whitespace around it, so a trim or any other change in the preload shows.
      args: ['  pasted text\n'],
      via: 'invoke',
      channel: 'key:set',
      sends: ['  pasted text\n'],
    },
    { name: 'testKey', args: [], via: 'invoke', channel: 'key:test', sends: [] },
    { name: 'removeKey', args: [], via: 'invoke', channel: 'key:remove', sends: [] },
  ],
  subscriptions: [
    {
      name: 'onKeyStatus',
      channels: ['key:changed'],
      // Only the payload is handed over, never the IpcRendererEvent.
      delivers: (_channel, payload) => [payload],
    },
  ],
  channels: {
    invoke: ['key:remove', 'key:set', 'key:status', 'key:test'],
    sendSync: [],
    on: ['key:changed'],
  },
  counts: [4, 0, 1],
};
