import { ipcPreload } from '../../src/main/voice/listenPreload.js';
import { request, type PreloadPin } from './helpers/preloadPin.js';

/** The listen feature's part of window.apoco, in full; tests/unit/preloadSurface.test.ts runs it. */
const pcm = new Uint8Array([1, 2, 3, 4]);

export const pin: PreloadPin = {
  feature: 'listen',
  preload: ipcPreload,
  asks: [
    { name: 'startListening', args: [], via: 'invoke', channel: 'voice:listen:start', sends: [] },
    { name: 'sendPcm', args: [pcm], via: 'invoke', channel: 'voice:pcm', sends: [pcm] },
    {
      name: 'stopListening',
      args: ['l1'],
      via: 'invoke',
      channel: 'voice:listen:stop',
      sends: [{ listenId: 'l1' }],
    },
    { name: 'voicePrefs', args: [], via: 'invoke', channel: 'voice:prefs', sends: [] },
    {
      name: 'setVoicePrefs',
      args: [request('prefs')],
      via: 'invoke',
      channel: 'voice:prefs:set',
      sends: [request('prefs')],
    },
  ],
  subscriptions: [],
  channels: {
    invoke: [
      'voice:listen:start',
      'voice:listen:stop',
      'voice:pcm',
      'voice:prefs',
      'voice:prefs:set',
    ],
    sendSync: [],
    on: [],
  },
  counts: [5, 0, 0],
};
