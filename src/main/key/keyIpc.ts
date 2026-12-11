import { z } from 'zod';
import {
  KeyRemoveResultSchema,
  KeySetRequestSchema,
  KeySetResultSchema,
  KeyStatusSchema,
  KeyTestResultSchema,
  NoPayloadSchema,
  type KeyRemoveResult,
  type KeySetResult,
  type KeyStatus,
  type KeyTestResult,
} from '../../shared/ipc.js';
import { keyChannels } from '../../shared/keyIpc.js';
import { guarded, type IpcLike } from '../ipcGuard.js';
import type { IpcFeature } from '../ipcHandlers.js';

/** What the key channels call. main's keyService fits. */
export interface KeyIpcDeps {
  status(): Promise<KeyStatus>;
  save(text: string): Promise<KeySetResult>;
  test(): Promise<KeyTestResult>;
  remove(): Promise<KeyRemoveResult>;
}

/** No arguments, or one undefined (what invoke(channel, undefined) sends). */
const NO_ARGS = z.tuple([NoPayloadSchema.optional()]);

/**
 * key:status, key:set, key:test and key:remove, each behind registerIpc's guard
 * (src/main/ipcGuard.ts). Every result is parsed strictly, so the key itself never crosses IPC
 * back to the window.
 */
export function registerKeyIpc(ipc: IpcLike, keys: KeyIpcDeps): void {
  guarded(ipc, keyChannels.status, {
    args: NO_ARGS,
    result: KeyStatusSchema,
    run: () => keys.status(),
  });
  guarded(ipc, keyChannels.set, {
    args: z.tuple([KeySetRequestSchema]),
    result: KeySetResultSchema,
    // key-01's contract: a payload that isn't one short string is answered as a malformed key.
    refused: { ok: false, error: 'malformed' },
    run: (_span, text) => keys.save(text),
  });
  guarded(ipc, keyChannels.test, {
    args: NO_ARGS,
    result: KeyTestResultSchema,
    run: () => keys.test(),
  });
  guarded(ipc, keyChannels.remove, {
    args: NO_ARGS,
    result: KeyRemoveResultSchema,
    run: () => keys.remove(),
  });
}

declare module '../ipcHandlers.js' {
  interface IpcDeps {
    readonly keys: KeyIpcDeps;
  }
}

/**
 * The key feature: its channels call main's keyService (the app context's key), which the Claude
 * client shares, so this factory builds nothing. Found by scripts/ipc-registry.mjs.
 */
export const ipcFeature: IpcFeature<'keys'> = {
  open: (app) => ({ deps: { keys: app.key } }),
  register: (ipc, deps) => {
    registerKeyIpc(ipc, deps.keys);
  },
};
