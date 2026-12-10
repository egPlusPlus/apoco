import { z } from 'zod';
import {
  ListenResultSchema,
  ListenStartResultSchema,
  ListenStopSchema,
  PcmChunkSchema,
  listenChannels,
} from '../../shared/listenIpc.js';
import { guarded, type IpcLike } from '../ipcGuard.js';
import type { Listener } from './listener.js';

export interface ListenIpcDeps {
  readonly listener: Pick<Listener, 'start' | 'push' | 'stop'>;
}

/**
 * voice:listen:start, voice:pcm and voice:listen:stop, each behind registerIpc's guard
 * (src/main/ipcGuard.ts). Chunks are whole 16-bit samples, at most a second each; transcripts
 * go back as replies, so only the asking window sees them. registerIpc calls this.
 */
export function registerListenIpc(ipc: IpcLike, deps: ListenIpcDeps): void {
  const malformed = { ok: false, error: 'malformed' } as const;
  guarded(ipc, listenChannels.start, {
    // No arguments, or one undefined (what invoke(channel, undefined) sends).
    args: z.tuple([z.undefined().optional()]),
    result: ListenStartResultSchema,
    run: () => deps.listener.start(),
  });
  guarded(ipc, listenChannels.pcm, {
    args: z.tuple([PcmChunkSchema]),
    result: ListenResultSchema,
    refused: malformed,
    run: (_span, chunk) => deps.listener.push(chunk.listenId, chunk.pcm),
  });
  guarded(ipc, listenChannels.stop, {
    args: z.tuple([ListenStopSchema]),
    result: ListenResultSchema,
    refused: malformed,
    run: (_span, request) => deps.listener.stop(request.listenId),
  });
}
