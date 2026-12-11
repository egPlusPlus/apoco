import { ipcPreload } from '../../src/main/sessions/sessionPreload.js';
import { request, type PreloadPin } from './helpers/preloadPin.js';

/** The session feature's part of window.apoco, in full; tests/unit/preloadSurface.test.ts runs it. */
export const pin: PreloadPin = {
  feature: 'session',
  preload: ipcPreload,
  asks: [
    {
      name: 'createSession',
      args: [request('create')],
      via: 'invoke',
      channel: 'session:create',
      sends: [request('create')],
    },
    {
      name: 'saveDraft',
      args: [request('draft')],
      via: 'invoke',
      channel: 'session:draft',
      sends: [request('draft')],
    },
    {
      name: 'saveDraftNow',
      args: [request('draft now')],
      via: 'sendSync',
      channel: 'session:draft-now',
      sends: [request('draft now')],
    },
    { name: 'getSession', args: ['s1'], via: 'invoke', channel: 'query:session', sends: ['s1'] },
    { name: 'openQuestions', args: [], via: 'invoke', channel: 'query:questions', sends: [] },
  ],
  subscriptions: [],
  channels: {
    invoke: ['query:questions', 'query:session', 'session:create', 'session:draft'],
    sendSync: ['session:draft-now'],
    on: [],
  },
  counts: [4, 1, 0],
};
