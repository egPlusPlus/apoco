import type { Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import {
  VoicePrefsSchema,
  voicePrefsChannels,
  ListenResultSchema,
  ListenStartResultSchema,
  ListenStopSchema,
  PcmChunkSchema,
  listenChannels,
} from '../../shared/listenIpc.js';
import type { Db } from '../db/db.js';
import { guarded, guardedFrom, type IpcLike } from '../ipcGuard.js';
import type { IpcFeature } from '../ipcHandlers.js';
import { Listener } from './listener.js';
import { selectTranscriber } from './selectTranscriber.js';
import { appVoiceModels } from './voiceModels.js';
import { readVoicePrefs, saveVoicePrefs } from './voicePrefs.js';

export interface ListenIpcDeps {
  readonly listener: Pick<Listener, 'start' | 'push' | 'stop'>;
  /** Where the voice settings live (the settings table). */
  readonly db: Db;
  readonly tracer: Tracer;
}

/**
 * voice:listen:start, voice:pcm and voice:listen:stop, each behind registerIpc's guard
 * (src/main/ipcGuard.ts). Chunks are whole 16-bit samples, at most a second each. A listen
 * belongs to the window that started it, and its transcripts go back as replies, so only that
 * window sees them.
 */
export function registerListenIpc(ipc: IpcLike, deps: ListenIpcDeps): void {
  const malformed = { ok: false, error: 'malformed' } as const;
  guardedFrom(ipc, listenChannels.start, {
    // No arguments, or one undefined (what invoke(channel, undefined) sends).
    args: z.tuple([z.undefined().optional()]),
    result: ListenStartResultSchema,
    run: (_span, window) => deps.listener.start(window),
  });
  guardedFrom(ipc, listenChannels.pcm, {
    args: z.tuple([PcmChunkSchema]),
    result: ListenResultSchema,
    refused: malformed,
    run: (_span, window, chunk) => deps.listener.push(window, chunk.listenId, chunk.pcm),
  });
  guardedFrom(ipc, listenChannels.stop, {
    args: z.tuple([ListenStopSchema]),
    result: ListenResultSchema,
    refused: malformed,
    run: (_span, window, request) => deps.listener.stop(window, request.listenId),
  });
  guarded(ipc, voicePrefsChannels.get, {
    args: z.tuple([z.undefined().optional()]),
    result: VoicePrefsSchema,
    run: () => readVoicePrefs(deps.db),
  });
  guarded(ipc, voicePrefsChannels.set, {
    args: z.tuple([VoicePrefsSchema]),
    result: VoicePrefsSchema,
    trace: { tracer: deps.tracer, span: 'voice.prefs.set' },
    run: (span, prefs) => {
      span?.setAttribute('voice.review_first', prefs.reviewFirst);
      saveVoicePrefs(deps.db, prefs);
      return readVoicePrefs(deps.db);
    },
  });
}

declare module '../ipcHandlers.js' {
  interface IpcDeps {
    readonly listen: ListenIpcDeps;
  }
}

/**
 * The listen feature: the held mic's Listener, which transcribes with whisper-cli and the Whisper
 * model the voice feature checked, and the voice settings. Quitting ends a held mic's listen and
 * kills any whisper-cli still running; there is nothing to wait for. Found by
 * scripts/ipc-registry.mjs.
 */
export const ipcFeature: IpcFeature<'listen'> = {
  open: (app) => {
    const models = appVoiceModels(app);
    const listener = new Listener({
      source: selectTranscriber(app.env, app.host, () => models.whisperPath()),
      tracer: app.tracer,
    });
    return {
      deps: { listen: { listener, db: app.db, tracer: app.tracer } },
      close: () => {
        listener.close();
        return Promise.resolve();
      },
    };
  },
  register: (ipc, deps) => {
    registerListenIpc(ipc, deps.listen);
  },
};
