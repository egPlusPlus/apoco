import { ipcPreload } from '../../src/main/notes/notesPreload.js';
import type { PreloadPin } from './helpers/preloadPin.js';

/** The notes feature's part of window.apoco, in full; tests/unit/preloadSurface.test.ts runs it. */
export const pin: PreloadPin = {
  feature: 'notes',
  preload: ipcPreload,
  asks: [
    { name: 'notes', args: [], via: 'invoke', channel: 'query:notes', sends: [] },
    { name: 'pickNotesFolder', args: [], via: 'invoke', channel: 'notes:folder:pick', sends: [] },
  ],
  subscriptions: [],
  channels: { invoke: ['notes:folder:pick', 'query:notes'], sendSync: [], on: [] },
  counts: [2, 0, 0],
};
