import { ipcPreload } from '../../src/main/attachments/attachmentPreload.js';
import type { PreloadPin } from './helpers/preloadPin.js';

/** The attachment feature's part of window.apoco, in full; tests/unit/preloadSurface.test.ts runs it. */
const image = new Uint8Array([9, 8, 7]);

export const pin: PreloadPin = {
  feature: 'attachment',
  preload: ipcPreload,
  asks: [
    {
      name: 'addAttachment',
      args: [image],
      via: 'invoke',
      channel: 'attachment:add',
      sends: [image],
    },
    {
      name: 'getAttachment',
      args: ['a1'],
      via: 'invoke',
      channel: 'query:attachment',
      sends: ['a1'],
    },
  ],
  subscriptions: [],
  channels: { invoke: ['attachment:add', 'query:attachment'], sendSync: [], on: [] },
  counts: [2, 0, 0],
};
