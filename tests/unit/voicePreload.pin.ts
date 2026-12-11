import { ipcPreload } from '../../src/main/voice/voicePreload.js';
import type { PreloadPin } from './helpers/preloadPin.js';

/** The voice feature's part of window.apoco, in full; tests/unit/preloadSurface.test.ts runs it. */
export const pin: PreloadPin = {
  feature: 'voice',
  preload: ipcPreload,
  asks: [
    { name: 'voiceStatus', args: [], via: 'invoke', channel: 'voice:status', sends: [] },
    {
      name: 'pickVoiceModel',
      args: ['piper'],
      via: 'invoke',
      channel: 'voice:model:pick',
      sends: [{ kind: 'piper' }],
    },
  ],
  subscriptions: [],
  channels: { invoke: ['voice:model:pick', 'voice:status'], sendSync: [], on: [] },
  counts: [2, 0, 0],
};
