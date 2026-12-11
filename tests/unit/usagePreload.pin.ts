import { ipcPreload } from '../../src/main/usage/usagePreload.js';
import type { PreloadPin } from './helpers/preloadPin.js';

/** The usage feature's part of window.apoco, in full; usagePreload.test.ts pins it. */
export const pin: PreloadPin = {
  feature: 'usage',
  preload: ipcPreload,
  asks: [{ name: 'usageThisMonth', args: [], via: 'invoke', channel: 'query:usage', sends: [] }],
  subscriptions: [],
  channels: { invoke: ['query:usage'], sendSync: [], on: [] },
  counts: [1, 0, 0],
};
