import { contract } from '../shared/ipc.js';
import type { Logger } from './log/logger.js';

/**
 * The runtime half of "every handler goes through registerIpc": lint catches the plain ways
 * around it, and this catches the rest by looking at what is actually registered. It runs at
 * startup and whenever a webContents or frame appears; main's own later code is trusted.
 */

/** Invoke channels Electron registers itself (seen in Electron 45). Recheck on upgrade. */
export const ELECTRON_INVOKE_CHANNELS: readonly string[] = [
  'IMPORT_SHARED_TEXTURE_RELEASE_RENDERER_TO_MAIN',
];
/** EventEmitter events Electron listens for on its IPC registries itself. */
const ELECTRON_EVENTS: readonly string[] = ['error'];
/** webContents events that deliver ipcRenderer.send messages; app code must not listen. */
const MESSAGE_EVENTS = ['ipc-message', 'ipc-message-sync'] as const;

/** What registerIpc registered: the exact listener function for each channel. */
export interface Registered {
  readonly invoke: ReadonlyMap<string, unknown>;
  readonly sync: ReadonlyMap<string, unknown>;
}

/** ipcMain, webContents.ipc or a frame's ipc: an EventEmitter that also keeps invoke handlers. */
export interface RegistryLike {
  eventNames(): (string | symbol)[];
  listeners(event: string): unknown[];
}

interface HasIpc {
  readonly ipc: RegistryLike;
}

export interface ContentsLike extends HasIpc {
  isDestroyed(): boolean;
  listenerCount(event: string): number;
  /** framesInSubtree includes the main frame itself. */
  readonly mainFrame: { readonly framesInSubtree: readonly HasIpc[] };
}

// eslint-disable-next-line no-restricted-syntax -- reads an ipc registry only to check it is empty
const ipcOf = (owner: HasIpc): RegistryLike => owner.ipc;

/**
 * Electron's handler map is private (_invokeHandlers); there is no public list. If it ever
 * disappears the check reports that, so an upgrade can't silently turn it off.
 */
function invokeHandlers(registry: RegistryLike): Map<unknown, unknown> | undefined {
  const handlers: unknown = Reflect.get(registry, '_invokeHandlers');
  return handlers instanceof Map ? handlers : undefined;
}

const NOTHING: Registered = { invoke: new Map(), sync: new Map() };

/**
 * Problems with one registry: it must hold, for each channel of `want`, exactly the function
 * registerIpc registered (as handler, or as the one listener), and nothing else but Electron's own.
 */
function registryProblems(
  name: string,
  registry: RegistryLike,
  channels: { readonly invoke: readonly string[]; readonly sync: readonly string[] },
  want: Registered,
): string[] {
  const problems: string[] = [];
  const handlers = invokeHandlers(registry);
  if (handlers === undefined) {
    problems.push(
      `${name}: cannot see invoke handlers (_invokeHandlers is gone; recheck for this Electron)`,
    );
  } else {
    const extra = [...handlers.keys()]
      .map(String)
      .filter((c) => !channels.invoke.includes(c) && !ELECTRON_INVOKE_CHANNELS.includes(c));
    if (extra.length > 0)
      problems.push(`${name}: invoke handlers outside the contract: ${extra.join(', ')}`);
    for (const c of channels.invoke) {
      const handler = handlers.get(c);
      if (handler === undefined) problems.push(`${name}: no handler for ${c}`);
      else if (handler !== want.invoke.get(c))
        problems.push(`${name}: ${c} is not registerIpc’s handler`);
    }
  }
  const events = registry
    .eventNames()
    .map(String)
    .filter((e) => !ELECTRON_EVENTS.includes(e) && !channels.sync.includes(e));
  if (events.length > 0) problems.push(`${name}: message listeners: ${events.join(', ')}`);
  for (const c of channels.sync) {
    const listeners = registry.listeners(c);
    if (listeners.length !== 1 || listeners[0] !== want.sync.get(c))
      problems.push(`${name}: ${c} is not registerIpc’s listener`);
  }
  return problems;
}

/**
 * Everything wrong with the IPC surface: ipcMain must hold exactly the contract's channels, each
 * with the function registerIpc registered and nothing more; each live webContents must have no
 * ipc-message listeners, and its ipc registry and every frame's must be empty.
 */
export function ipcSurfaceProblems(
  main: RegistryLike,
  registered: Registered,
  contents: readonly ContentsLike[],
): string[] {
  const problems: string[] = [];
  const same = (have: ReadonlyMap<string, unknown>, want: readonly string[]) =>
    have.size === want.length && want.every((c) => have.has(c));
  if (!same(registered.invoke, contract.invoke) || !same(registered.sync, contract.sync))
    problems.push('registerIpc registered a different set than the contract');
  problems.push(...registryProblems('ipcMain', main, contract, registered));
  const none = { invoke: [], sync: [] };
  for (const wc of contents) {
    if (wc.isDestroyed()) continue;
    for (const event of MESSAGE_EVENTS) {
      if (wc.listenerCount(event) > 0) problems.push(`webContents: ${event} listeners`);
    }
    problems.push(...registryProblems('webContents.ipc', ipcOf(wc), none, NOTHING));
    for (const frame of wc.mainFrame.framesInSubtree)
      problems.push(...registryProblems('frame.ipc', ipcOf(frame), none, NOTHING));
  }
  return [...new Set(problems)];
}

/**
 * An unexpected surface is logged (a fixed message, and the problems, which name only channels
 * and events) and the app quits, in every env: fail closed. It never throws, since it runs from
 * timers and event handlers, where a throw would leave the app running.
 */
export function enforceIpcSurface(
  problems: readonly string[],
  log: Pick<Logger, 'error'>,
  quit: (code: number) => void,
): void {
  if (problems.length === 0) return;
  log.error('ipc.surface_unexpected', { problems });
  quit(1);
}
