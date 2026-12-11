import { z } from 'zod';
import {
  channels,
  HealthReportSchema,
  KeyRemoveResultSchema,
  KeySetRequestSchema,
  KeySetResultSchema,
  KeyStatusSchema,
  KeyTestResultSchema,
  NoPayloadSchema,
  type HealthReport,
  type KeyRemoveResult,
  type KeySetResult,
  type KeyStatus,
  type KeyTestResult,
} from '../shared/ipc.js';
import { ipcFeatures } from '../generated/ipcFeatures.js';
import type { Closable, FeatureContext } from './features.js';
import { guarded, type IpcLike, type IpcListener, type IpcSyncListener } from './ipcGuard.js';
import type { Registered } from './ipcSurface.js';
import { registerListenIpc, type ListenIpcDeps } from './voice/listenIpc.js';
import { registerVoiceIpc, type VoiceIpcDeps } from './voice/voiceIpc.js';

/**
 * What the handlers call. KeyStore fits keys. A feature module adds its own deps by augmenting
 * this interface (`declare module '../ipcHandlers.js'`).
 */
export interface IpcDeps {
  health(): Promise<HealthReport>;
  readonly keys: {
    status(): Promise<KeyStatus>;
    save(text: string): Promise<KeySetResult>;
    test(): Promise<KeyTestResult>;
    remove(): Promise<KeyRemoveResult>;
  };
  readonly voice: VoiceIpcDeps;
  readonly listen: ListenIpcDeps;
}

/**
 * A feature module's main half (exported as ipcFeature, found by scripts/ipc-registry.mjs).
 * open is its factory: main calls it once at startup with the app's context, and it builds the
 * feature's services, returning its deps (the IpcDeps keys K) and its close hook for quitting.
 * register registers exactly its contract's channels, each through ipcGuard's guarded().
 */
export interface IpcFeature<K extends keyof IpcDeps> {
  open(app: FeatureContext): OpenedFeature<K>;
  register(ipc: IpcLike, deps: IpcDeps): void;
}

/** What a feature's factory built: its deps, and how it stops when the app quits. */
export interface OpenedFeature<K extends keyof IpcDeps> extends Closable {
  readonly deps: Pick<IpcDeps, K>;
}

/** No arguments, or one undefined (what invoke(channel, undefined) sends). */
const NO_ARGS = z.tuple([NoPayloadSchema.optional()]);

/**
 * Registers every channel in the contract (src/shared/ipc.ts), feature modules' included, each
 * behind the guard in ipcGuard.ts, and returns the exact functions it registered, for main's
 * runtime check that nothing replaced or joined them.
 */
export function registerIpc(target: IpcLike, deps: IpcDeps): Registered {
  const invoke = new Map<string, IpcListener>();
  const sync = new Map<string, IpcSyncListener>();
  const ipc: IpcLike = {
    handle(channel, listener) {
      invoke.set(channel, listener);
      target.handle(channel, listener);
    },
    on(channel, listener) {
      sync.set(channel, listener);
      return target.on(channel, listener);
    },
  };
  guarded(ipc, channels.health, {
    args: NO_ARGS,
    result: HealthReportSchema,
    run: () => deps.health(),
  });
  guarded(ipc, channels.keyStatus, {
    args: NO_ARGS,
    result: KeyStatusSchema,
    run: () => deps.keys.status(),
  });
  guarded(ipc, channels.keySet, {
    args: z.tuple([KeySetRequestSchema]),
    result: KeySetResultSchema,
    // key-01's contract: a payload that isn't one short string is answered as a malformed key.
    refused: { ok: false, error: 'malformed' },
    run: (_span, text) => deps.keys.save(text),
  });
  guarded(ipc, channels.keyTest, {
    args: NO_ARGS,
    result: KeyTestResultSchema,
    run: () => deps.keys.test(),
  });
  guarded(ipc, channels.keyRemove, {
    args: NO_ARGS,
    result: KeyRemoveResultSchema,
    run: () => deps.keys.remove(),
  });
  registerVoiceIpc(ipc, deps.voice);
  registerListenIpc(ipc, deps.listen);
  for (const feature of ipcFeatures) feature.register(ipc, deps);
  return { invoke, sync };
}
