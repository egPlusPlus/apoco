import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  ELECTRON_INVOKE_CHANNELS,
  enforceIpcSurface,
  ipcSurfaceProblems,
  type ContentsLike,
  type Registered,
  type RegistryLike,
} from '../../src/main/ipcSurface.js';
import { contract } from '../../src/shared/ipc.js';

// Lint can be talked around; this runtime check can't. After wiring, main compares what is
// actually registered with what registerIpc registered and the contract, and refuses to run
// with anything else.

const INVOKE: readonly string[] = contract.invoke;
const SYNC: readonly string[] = contract.sync;

/** registerIpc's report: the exact functions it registered. */
function registered(): Registered {
  return {
    invoke: new Map(INVOKE.map((c) => [c, () => Promise.resolve(c)])),
    sync: new Map(SYNC.map((c) => [c, () => undefined])),
  };
}

type FakeRegistry = EventEmitter & RegistryLike & { _invokeHandlers: Map<string, unknown> };

/** A stand-in for ipcMain or an ipc registry: an EventEmitter with Electron's handler map. */
function registry(
  invoke: ReadonlyMap<string, unknown> = new Map(),
  sync: ReadonlyMap<string, () => void> = new Map(),
): FakeRegistry {
  const r = Object.assign(new EventEmitter(), { _invokeHandlers: new Map(invoke) });
  r.on('error', () => undefined); // Electron adds this one itself
  for (const [c, l] of sync) r.on(c, l);
  return r;
}

/** ipcMain as registerIpc leaves it: Electron's own channel plus exactly what it registered. */
function mainFor(reg: Registered): FakeRegistry {
  const invoke = new Map<string, unknown>(ELECTRON_INVOKE_CHANNELS.map((c) => [c, () => 0]));
  for (const [c, l] of reg.invoke) invoke.set(c, l);
  return registry(invoke, reg.sync as ReadonlyMap<string, () => void>);
}

function contents(
  opts: { invoke?: string[]; messages?: string[]; frames?: FakeRegistry[] } = {},
): ContentsLike {
  const wc = Object.assign(new EventEmitter(), {
    ipc: registry(new Map((opts.invoke ?? []).map((c) => [c, () => 0]))),
    isDestroyed: () => false,
    // framesInSubtree includes the main frame itself, as in Electron.
    mainFrame: {
      framesInSubtree: [registry(), ...(opts.frames ?? [])].map((ipc) => ({ ipc })),
    },
  });
  for (const event of opts.messages ?? []) wc.on(event, () => undefined);
  return wc;
}

const clean = () => {
  const reg = registered();
  return { main: mainFor(reg), reg, all: [contents()] };
};

describe('ipcSurfaceProblems', () => {
  it('finds nothing when exactly registerIpc’s functions are registered, plus Electron’s own', () => {
    const { main, reg, all } = clean();
    expect(ipcSurfaceProblems(main, reg, all)).toEqual([]);
  });

  it('reports an invoke handler registered outside registerIpc', () => {
    const { main, reg, all } = clean();
    main._invokeHandlers.set('sneaky:read', () => 0);
    expect(ipcSurfaceProblems(main, reg, all)).toEqual([
      'ipcMain: invoke handlers outside the contract: sneaky:read',
    ]);
  });

  it('reports a contract channel whose handler was swapped for another function', () => {
    const { main, reg, all } = clean();
    // removeHandler, then handle with a different function: same names, different code.
    main._invokeHandlers.set('key:status', () => Promise.resolve({ state: 'missing' }));
    expect(ipcSurfaceProblems(main, reg, all)).toEqual([
      'ipcMain: key:status is not registerIpc’s handler',
    ]);
  });

  it('reports a sync channel whose listener was swapped, or joined by another', () => {
    const { reg, all } = clean();
    const swapped = mainFor(reg);
    swapped.removeAllListeners('session:draft-now');
    swapped.on('session:draft-now', () => undefined);
    expect(ipcSurfaceProblems(swapped, reg, all)).toEqual([
      'ipcMain: session:draft-now is not registerIpc’s listener',
    ]);
    const joined = mainFor(reg);
    joined.prependListener('session:draft-now', () => undefined);
    expect(ipcSurfaceProblems(joined, reg, all)).toEqual([
      'ipcMain: session:draft-now is not registerIpc’s listener',
    ]);
    const gone = mainFor(reg);
    gone.removeAllListeners('session:draft-now');
    expect(ipcSurfaceProblems(gone, reg, all)).toEqual([
      'ipcMain: session:draft-now is not registerIpc’s listener',
    ]);
  });

  it('reports a contract channel with no handler, and registerIpc disagreeing with the contract', () => {
    const { all } = clean();
    const reg = registered();
    const first = INVOKE[0] ?? '';
    (reg.invoke as Map<string, unknown>).delete(first);
    const problems = ipcSurfaceProblems(mainFor(reg), reg, all);
    expect(problems).toContain(`ipcMain: no handler for ${first}`);
    expect(problems).toContain('registerIpc registered a different set than the contract');
  });

  it.each(['ipc:on', 'ipc:once'])('reports an on/once message listener (%s)', (event) => {
    const { main, reg, all } = clean();
    main.on(event, () => undefined);
    expect(ipcSurfaceProblems(main, reg, all)).toEqual([`ipcMain: message listeners: ${event}`]);
  });

  it.each(['ipc-message', 'ipc-message-sync'])('reports a webContents %s listener', (event) => {
    const { main, reg } = clean();
    expect(ipcSurfaceProblems(main, reg, [contents({ messages: [event] })])).toEqual([
      `webContents: ${event} listeners`,
    ]);
  });

  it('reports handlers or listeners on webContents.ipc', () => {
    const { main, reg } = clean();
    expect(ipcSurfaceProblems(main, reg, [contents({ invoke: ['x'] })])).toEqual([
      'webContents.ipc: invoke handlers outside the contract: x',
    ]);
  });

  it('reports handlers or listeners on any frame’s ipc', () => {
    const { main, reg } = clean();
    const handler = registry(new Map([['x', () => 0]]));
    const listener = registry();
    listener.on('y', () => undefined);
    expect(ipcSurfaceProblems(main, reg, [contents({ frames: [handler, listener] })])).toEqual([
      'frame.ipc: invoke handlers outside the contract: x',
      'frame.ipc: message listeners: y',
    ]);
  });

  it('skips destroyed webContents', () => {
    const { main, reg } = clean();
    const gone: ContentsLike = {
      listenerCount: () => 0,
      isDestroyed: () => true,
      get ipc(): never {
        throw new Error('destroyed');
      },
      get mainFrame(): never {
        throw new Error('destroyed');
      },
    };
    expect(ipcSurfaceProblems(main, reg, [gone])).toEqual([]);
  });

  it('fails loudly if Electron stops exposing its handler map', () => {
    const { reg, all } = clean();
    const main = mainFor(reg);
    Reflect.deleteProperty(main, '_invokeHandlers');
    expect(ipcSurfaceProblems(main, reg, all)).toEqual([
      'ipcMain: cannot see invoke handlers (_invokeHandlers is gone; recheck for this Electron)',
    ]);
  });
});

/** Records what enforceIpcSurface logs and whether it quits. */
function sink() {
  const logged: { msg: string; fields: unknown }[] = [];
  const quit: number[] = [];
  const log = {
    error: (msg: string | Error, fields?: Readonly<Record<string, unknown>>) => {
      logged.push({ msg: String(msg), fields });
    },
  };
  return { logged, quit, log, exit: (code: number) => quit.push(code) };
}

describe('enforceIpcSurface', () => {
  it('does nothing when there are no problems', () => {
    const s = sink();
    enforceIpcSurface([], s.log, s.exit);
    expect(s.quit).toEqual([]);
    expect(s.logged).toEqual([]);
  });

  // Fail closed in every env: a throw from a timer would leave the app running.
  it('logs a fixed message with the problems and quits, without throwing', () => {
    const s = sink();
    expect(() => {
      enforceIpcSurface(['ipcMain: invoke handlers outside the contract: x'], s.log, s.exit);
    }).not.toThrow();
    expect(s.logged).toEqual([
      {
        msg: 'ipc.surface_unexpected',
        fields: { problems: ['ipcMain: invoke handlers outside the contract: x'] },
      },
    ]);
    expect(s.quit).toEqual([1]);
  });
});
