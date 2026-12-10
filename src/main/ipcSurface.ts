import type { AppEnv } from '../shared/env.js';
import { channels } from '../shared/ipc.js';
import type { Logger } from './log/logger.js';

/**
 * The runtime half of "every handler goes through registerIpc": lint catches the plain ways
 * around it, and this catches the rest by looking at what is actually registered.
 */

/** Invoke channels Electron registers itself (seen in Electron 45). Recheck on upgrade. */
export const ELECTRON_INVOKE_CHANNELS: readonly string[] = [
  'IMPORT_SHARED_TEXTURE_RELEASE_RENDERER_TO_MAIN',
];
/** EventEmitter events Electron listens for on its IPC registries itself. */
const ELECTRON_EVENTS: readonly string[] = ['error'];
/** webContents events that deliver ipcRenderer.send messages; app code must not listen. */
const MESSAGE_EVENTS = ['ipc-message', 'ipc-message-sync'] as const;

/** ipcMain or webContents.ipc: an EventEmitter that also keeps its invoke handlers. */
export interface RegistryLike {
  eventNames(): (string | symbol)[];
}

export interface ContentsLike {
  listenerCount(event: string): number;
  readonly ipc: RegistryLike;
}

/**
 * Electron's handler map is private (_invokeHandlers); there is no public list. If it ever
 * disappears the check reports that, so an upgrade can't silently turn it off.
 */
function invokeChannels(registry: RegistryLike): string[] | undefined {
  const handlers: unknown = Reflect.get(registry, '_invokeHandlers');
  if (!(handlers instanceof Map)) return undefined;
  return [...handlers.keys()].map(String);
}

function registryProblems(
  name: string,
  registry: RegistryLike,
  expected: readonly string[],
): string[] {
  const problems: string[] = [];
  const invoke = invokeChannels(registry);
  if (invoke === undefined) {
    problems.push(
      `${name}: cannot see invoke handlers (_invokeHandlers is gone; recheck for this Electron)`,
    );
  } else {
    const extra = invoke.filter(
      (c) => !expected.includes(c) && !ELECTRON_INVOKE_CHANNELS.includes(c),
    );
    if (extra.length > 0)
      problems.push(`${name}: invoke handlers outside the contract: ${extra.join(', ')}`);
    for (const c of expected)
      if (!invoke.includes(c)) problems.push(`${name}: no handler for ${c}`);
  }
  const events = registry
    .eventNames()
    .map(String)
    .filter((e) => !ELECTRON_EVENTS.includes(e));
  if (events.length > 0) problems.push(`${name}: message listeners: ${events.join(', ')}`);
  return problems;
}

/**
 * Everything wrong with the IPC surface: ipcMain must hold exactly the contract's invoke
 * channels (what registerIpc reported registering) and no on/once listeners; each webContents
 * must have no ipc-message listeners and nothing on its own ipc registry.
 */
export function ipcSurfaceProblems(
  main: RegistryLike,
  registered: readonly string[],
  contents: readonly ContentsLike[],
): string[] {
  const contract: readonly string[] = Object.values(channels);
  const problems: string[] = [];
  const same =
    registered.length === contract.length && contract.every((c) => registered.includes(c));
  if (!same) problems.push('registerIpc registered a different set than the contract');
  problems.push(...registryProblems('ipcMain', main, contract));
  for (const wc of contents) {
    for (const event of MESSAGE_EVENTS) {
      if (wc.listenerCount(event) > 0) problems.push(`webContents: ${event} listeners`);
    }
    // eslint-disable-next-line no-restricted-syntax -- reads webContents.ipc only to check it is empty
    problems.push(...registryProblems('webContents.ipc', wc.ipc, []));
  }
  return [...new Set(problems)];
}

/**
 * In dev and ci an unexpected surface throws. In prod it is logged (a fixed message, and the
 * problems, which name only channels and events) and the app quits rather than run with it.
 */
export function enforceIpcSurface(
  problems: readonly string[],
  env: AppEnv['APOCO_ENV'],
  log: Pick<Logger, 'error'>,
  quit: (code: number) => void,
): void {
  if (problems.length === 0) return;
  if (env !== 'prod') throw new Error(`unexpected IPC surface: ${problems.join('; ')}`);
  log.error('ipc.surface_unexpected', { problems });
  quit(1);
}
