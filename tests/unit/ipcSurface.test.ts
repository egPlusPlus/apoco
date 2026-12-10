import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  ELECTRON_INVOKE_CHANNELS,
  enforceIpcSurface,
  ipcSurfaceProblems,
  type ContentsLike,
  type RegistryLike,
} from '../../src/main/ipcSurface.js';
import { channels } from '../../src/shared/ipc.js';

// Lint can be talked around; this runtime check can't. After wiring, main compares what is
// actually registered with the contract, and refuses to run with anything extra.

const CONTRACT = Object.values(channels);

/** A stand-in for ipcMain / webContents.ipc: an EventEmitter with Electron's handler map. */
function registry(invoke: readonly string[]): EventEmitter & RegistryLike {
  const r = Object.assign(new EventEmitter(), {
    _invokeHandlers: new Map(invoke.map((c) => [c, () => undefined])),
  });
  r.on('error', () => undefined); // Electron adds this one itself
  return r;
}

function contents(opts: { invoke?: string[]; messages?: string[] } = {}): ContentsLike {
  const wc = Object.assign(new EventEmitter(), { ipc: registry(opts.invoke ?? []) });
  for (const event of opts.messages ?? []) wc.on(event, () => undefined);
  return wc;
}

const clean = () => ({
  main: registry([...ELECTRON_INVOKE_CHANNELS, ...CONTRACT]),
  registered: [...CONTRACT],
  all: [contents()],
});

describe('ipcSurfaceProblems', () => {
  it('finds nothing when exactly the contract is registered, plus Electron’s own', () => {
    const { main, registered, all } = clean();
    expect(ipcSurfaceProblems(main, registered, all)).toEqual([]);
  });

  it('reports an invoke handler registered outside registerIpc', () => {
    const { registered, all } = clean();
    const main = registry([...ELECTRON_INVOKE_CHANNELS, ...CONTRACT, 'sneaky:read']);
    expect(ipcSurfaceProblems(main, registered, all)).toEqual([
      'ipcMain: invoke handlers outside the contract: sneaky:read',
    ]);
  });

  it('reports a contract channel with no handler, and registerIpc disagreeing with the contract', () => {
    const { all } = clean();
    const main = registry([...ELECTRON_INVOKE_CHANNELS, ...CONTRACT.slice(1)]);
    const problems = ipcSurfaceProblems(main, CONTRACT.slice(1), all);
    expect(problems).toContain(`ipcMain: no handler for ${CONTRACT[0] ?? ''}`);
    expect(problems).toContain(`registerIpc registered a different set than the contract`);
  });

  it.each(['ipc:on', 'ipc:once'])('reports an on/once message listener (%s)', (event) => {
    const { registered, all } = clean();
    const main = registry([...ELECTRON_INVOKE_CHANNELS, ...CONTRACT]);
    main.on(event, () => undefined);
    expect(ipcSurfaceProblems(main, registered, all)).toEqual([
      `ipcMain: message listeners: ${event}`,
    ]);
  });

  it.each(['ipc-message', 'ipc-message-sync'])('reports a webContents %s listener', (event) => {
    const { main, registered } = clean();
    expect(ipcSurfaceProblems(main, registered, [contents({ messages: [event] })])).toEqual([
      `webContents: ${event} listeners`,
    ]);
  });

  it('reports handlers or listeners on webContents.ipc', () => {
    const { main, registered } = clean();
    expect(ipcSurfaceProblems(main, registered, [contents({ invoke: ['x'] })])).toEqual([
      'webContents.ipc: invoke handlers outside the contract: x',
    ]);
  });

  it('fails loudly if Electron stops exposing its handler map', () => {
    const { registered, all } = clean();
    const main = new EventEmitter() as RegistryLike;
    expect(ipcSurfaceProblems(main, registered, all)).toEqual([
      'ipcMain: cannot see invoke handlers (_invokeHandlers is gone; recheck for this Electron)',
    ]);
  });
});

describe('enforceIpcSurface', () => {
  it('does nothing when there are no problems', () => {
    const quit: number[] = [];
    enforceIpcSurface([], 'dev', (code) => quit.push(code));
    enforceIpcSurface([], 'prod', (code) => quit.push(code));
    expect(quit).toEqual([]);
  });

  it.each(['dev', 'ci'] as const)('throws in %s', (env) => {
    expect(() => {
      enforceIpcSurface(['x'], env, () => undefined);
    }).toThrow('unexpected IPC surface: x');
  });

  it('quits in prod rather than run with an unexpected surface', () => {
    const quit: number[] = [];
    enforceIpcSurface(['x'], 'prod', (code) => quit.push(code));
    expect(quit).toEqual([1]);
  });
});
