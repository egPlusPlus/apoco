import { ipcFeatures } from '../generated/ipcFeatures.js';
import type { Closable, FeatureContext } from './features.js';
import { type IpcLike, type IpcListener, type IpcSyncListener } from './ipcGuard.js';
import type { Registered } from './ipcSurface.js';

/**
 * What the handlers call. Each feature module adds its own deps by augmenting this interface
 * (`declare module '../ipcHandlers.js'`); its factory builds them.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled by feature modules' augmentations
export interface IpcDeps {}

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

/**
 * Registers every channel in the contract (src/shared/ipc.ts), each feature module's own, each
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
  for (const feature of ipcFeatures) feature.register(ipc, deps);
  return { invoke, sync };
}
