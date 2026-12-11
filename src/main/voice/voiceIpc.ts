import { z } from 'zod';
import {
  NoPayloadSchema,
  VoicePickRequestSchema,
  VoicePickResultSchema,
  VoiceStatusSchema,
  type VoiceKind,
  type VoicePickResult,
  type VoiceStatus,
} from '../../shared/ipc.js';
import { voiceChannels } from '../../shared/voiceIpc.js';
import { guarded, type IpcLike } from '../ipcGuard.js';
import type { IpcFeature } from '../ipcHandlers.js';
import { pickModelFile } from './modelDialog.js';
import { appVoiceModels } from './voiceModels.js';

export interface VoiceModelStore {
  status(): VoiceStatus;
  add(kind: VoiceKind, path: string): Promise<VoicePickResult>;
}

export interface VoiceIpcDeps {
  readonly models: VoiceModelStore;
  /** Shows main's native open dialog; undefined when it is closed without a choice. */
  readonly pickFile: (kind: VoiceKind) => Promise<string | undefined>;
}

/** No arguments, or one undefined (what invoke(channel, undefined) sends). */
const NO_ARGS = z.tuple([NoPayloadSchema.optional()]);

/**
 * voice:status and voice:model:pick, each behind registerIpc's guard (src/main/ipcGuard.ts).
 * The window only names a kind; the path comes from main's own file dialog, so the window
 * can't make main read an arbitrary file.
 */
export function registerVoiceIpc(ipc: IpcLike, deps: VoiceIpcDeps): void {
  guarded(ipc, voiceChannels.status, {
    args: NO_ARGS,
    result: VoiceStatusSchema,
    run: () => deps.models.status(),
  });
  guarded(ipc, voiceChannels.pick, {
    args: z.tuple([VoicePickRequestSchema]),
    result: VoicePickResultSchema,
    refused: { ok: false, error: 'malformed' },
    run: async (_span, request) => {
      const path = await deps.pickFile(request.kind);
      if (path === undefined) return { ok: false, error: 'canceled' };
      return deps.models.add(request.kind, path);
    },
  });
}

declare module '../ipcHandlers.js' {
  interface IpcDeps {
    readonly voice: VoiceIpcDeps;
  }
}

/**
 * The voice models feature: the app's VoiceModels (shared with listen, which needs the Whisper
 * model's path) and main's file dialog. Each run re-checks the stored models in the background;
 * voice:status says 'checking' until that is done. Found by scripts/ipc-registry.mjs.
 */
export const ipcFeature: IpcFeature<'voice'> = {
  open: (app) => {
    const models = appVoiceModels(app);
    void models.verify();
    return { deps: { voice: { models, pickFile: pickModelFile } } };
  },
  register: (ipc, deps) => {
    registerVoiceIpc(ipc, deps.voice);
  },
};
