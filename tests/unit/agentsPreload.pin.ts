import { ipcPreload } from '../../src/main/claude/agentsPreload.js';
import { request, type PreloadPin } from './helpers/preloadPin.js';

/** The agents feature's part of window.apoco, in full; tests/unit/preloadSurface.test.ts runs it. */
export const pin: PreloadPin = {
  feature: 'agents',
  preload: ipcPreload,
  asks: [
    { name: 'agents', args: [], via: 'invoke', channel: 'query:agents', sends: [] },
    {
      name: 'savePrompt',
      args: [request('prompt')],
      via: 'invoke',
      channel: 'agent:prompt:save',
      sends: [request('prompt')],
    },
    { name: 'builderMode', args: [], via: 'invoke', channel: 'query:builder-mode', sends: [] },
    {
      name: 'setBuilderMode',
      args: ['guided'],
      via: 'invoke',
      channel: 'settings:builder-mode',
      sends: ['guided'],
    },
  ],
  subscriptions: [],
  channels: {
    invoke: ['agent:prompt:save', 'query:agents', 'query:builder-mode', 'settings:builder-mode'],
    sendSync: [],
    on: [],
  },
  counts: [4, 0, 0],
};
