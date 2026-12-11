import { ipcPreload } from '../../src/main/health/healthPreload.js';
import type { PreloadPin } from './helpers/preloadPin.js';

/** The health feature's part of window.apoco, in full; healthPreload.test.ts pins it. */
export const pin: PreloadPin = {
  feature: 'health',
  preload: ipcPreload,
  asks: [{ name: 'health', args: [], via: 'invoke', channel: 'app:health', sends: [] }],
  subscriptions: [],
  channels: { invoke: ['app:health'], sendSync: [], on: [] },
  counts: [1, 0, 0],
};
