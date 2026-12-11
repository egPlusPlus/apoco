import type { IpcRenderer } from 'electron';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// How a feature pins its part of window.apoco (ipc-05). Each feature states its methods in its own
// tests/unit/<name>Preload.pin.ts; tests/unit/preloadSurface.test.ts finds every pin, runs
// pinPreload on each, and checks that the pins cover the preload exactly. Nothing here lists a
// feature, so adding a method edits no shared file.
//
// The real preload (src/main/preload.ts) is loaded against a fake electron that records every
// ipcRenderer call (the test file mocks 'electron' with `fakeElectron.electron`, hoisted, so every
// module sees it), and each method is called through the window.apoco it exposes: what is pinned
// is what crosses IPC, whichever files define it and however they reach ipcRenderer.

/** One ipcRenderer call, as the fake electron recorded it. */
export interface Recorded {
  readonly method: string;
  readonly args: readonly unknown[];
  readonly reply: object;
}

/** A window.apoco method that asks main: how it asks, on which channel, and exactly what it sends. */
export interface Ask {
  readonly name: string;
  readonly args: readonly unknown[];
  readonly via: 'invoke' | 'sendSync';
  readonly channel: string;
  readonly sends: readonly unknown[];
}

/** A window.apoco method that subscribes to main's events. */
export interface Subscription {
  readonly name: string;
  /** Every channel it listens on, sorted: the order it registers them in is not visible. */
  readonly channels: readonly string[];
  /** What the window's listener is called with when main sends `payload` on `channel`. */
  readonly delivers: (channel: string, payload: unknown) => readonly unknown[];
}

/** One feature's part of window.apoco, stated in full. */
export interface PreloadPin {
  readonly feature: string;
  /** The feature's ipcPreload: the methods it contributes must be exactly the pinned ones. */
  readonly preload: (ipc: IpcRenderer) => object;
  readonly asks: readonly Ask[];
  readonly subscriptions: readonly Subscription[];
  /** Every channel the feature uses, by kind, sorted, stated on its own so they read at a glance. */
  readonly channels: {
    readonly invoke: readonly string[];
    readonly sendSync: readonly string[];
    readonly on: readonly string[];
  };
  /** How many channels of each kind: [invoke, sendSync, on]. */
  readonly counts: readonly [number, number, number];
}

/** Every method name a pin declares. */
export function pinnedNames(pin: PreloadPin): string[] {
  return [...pin.asks.map((a) => a.name), ...pin.subscriptions.map((s) => s.name)];
}

/** Every channel a pin declares, of every kind. */
export function pinnedChannels(pin: PreloadPin): string[] {
  return [...pin.channels.invoke, ...pin.channels.sendSync, ...pin.channels.on];
}

/** A request the preload passes through untouched; main parses it. */
export const request = (of: string) => ({ request: of, nested: { n: 1 } });

type Method = (...args: unknown[]) => unknown;

function isMethod(value: unknown): value is Method {
  return typeof value === 'function';
}

/** A fake electron: any ipcRenderer method is recorded, so a send, once or postMessage shows up as itself. */
function makeFakeElectron() {
  const calls: Recorded[] = [];
  const exposed: { name: string; api: unknown }[] = [];
  let replies = 0;
  const ipcRenderer = new Proxy(
    {},
    {
      get: (_target, method) =>
        typeof method === 'string'
          ? (...args: unknown[]) => {
              replies += 1;
              const reply = { reply: replies };
              calls.push({ method, args, reply });
              // invoke answers with a promise, as Electron's does; everything else answers at once.
              return method === 'invoke' ? Promise.resolve(reply) : reply;
            }
          : undefined,
    },
  );
  const contextBridge = {
    exposeInMainWorld: (name: string, api: unknown) => {
      exposed.push({ name, api });
    },
  };
  return { calls, exposed, ipcRenderer, electron: { ipcRenderer, contextBridge } };
}

/** The one fake electron of a test file; mock 'electron' with its `electron`, hoisted. */
export const fakeElectron = makeFakeElectron();

/** The preload, loaded against a fake electron: what it exposed and what it called while loading. */
export interface LoadedPreload {
  readonly calls: Recorded[];
  readonly exposed: readonly { name: string; api: unknown }[];
  readonly callsAtLoad: readonly Recorded[];
  readonly apoco: ReadonlyMap<string, Method>;
  /** The fake ipcRenderer, for calling a feature's ipcPreload directly. */
  readonly ipcRenderer: IpcRenderer;
}

let loading: Promise<LoadedPreload> | undefined;

/** Loads src/main/preload.ts against `fakeElectron`, once per test file; 'electron' must be mocked. */
export function loadPreload(): Promise<LoadedPreload> {
  loading ??= load();
  return loading;
}

async function load(): Promise<LoadedPreload> {
  const fake = fakeElectron;
  await import('../../../src/main/preload.js');
  const callsAtLoad = fake.calls.splice(0);
  const api: unknown = fake.exposed[0]?.api;
  if (typeof api !== 'object' || api === null) throw new Error('preload exposed no object');
  const apoco = new Map<string, Method>();
  for (const [name, value] of Object.entries(api)) {
    if (!isMethod(value)) throw new Error(`window.apoco.${name} is not a function`);
    apoco.set(name, value);
  }
  return {
    calls: fake.calls,
    exposed: fake.exposed,
    callsAtLoad,
    apoco,
    // The proxy answers every method IpcRenderer has; it is only ever called, never inspected.
    ipcRenderer: fake.ipcRenderer as IpcRenderer,
  };
}

/** Unsubscribing: removeListener and its alias off do the same, so either is accepted. */
function removals(calls: readonly Recorded[]): { m: string; args: readonly unknown[] }[] {
  return calls
    .map(({ method: m, args }) => ({ m: m === 'off' ? 'removeListener' : m, args }))
    .sort((a, b) => String(a.args[0]).localeCompare(String(b.args[0])));
}

/** The `on` registrations a subscribe call made: channel and the handler it registered. */
function registrations(calls: readonly Recorded[]): { channel: unknown; handler: Method }[] {
  return calls.map(({ method: m, args }) => {
    const [channel, handler] = args;
    if (m !== 'on' || !isMethod(handler)) throw new Error(`expected ipcRenderer.on, got ${m}`);
    return { channel, handler };
  });
}

/** Pins one feature's part of window.apoco (`file` is its pin's file, for the test names). */
export function pinPreload(pin: PreloadPin, file: string): void {
  describe(`${file}: the ${pin.feature} feature's part of window.apoco`, () => {
    let loaded: LoadedPreload;

    beforeAll(async () => {
      loaded = await loadPreload();
    });

    beforeEach(() => {
      loaded.calls.splice(0);
    });

    function method(name: string): Method {
      const m = loaded.apoco.get(name);
      if (m === undefined) throw new Error(`window.apoco has no ${name}`);
      return m;
    }

    it('contributes exactly the methods pinned here, calling nothing while it builds them', () => {
      const part = pin.preload(loaded.ipcRenderer);
      expect(loaded.calls).toEqual([]);
      const pinned = pinnedNames(pin).sort();
      expect(Object.keys(part).sort()).toEqual(pinned);
      for (const name of pinned) expect(loaded.apoco.has(name), name).toBe(true);
    });

    it.each(pin.asks)(
      '$name uses $via on $channel with exactly what it is given to send',
      async (c) => {
        const result = method(c.name)(...c.args);
        expect(loaded.calls.map(({ method: m, args }) => ({ m, args }))).toStrictEqual([
          { m: c.via, args: [c.channel, ...c.sends] },
        ]);
        // main's reply comes back as it is: resolved for invoke, returned for sendSync.
        const reply = loaded.calls[0]?.reply;
        if (c.via === 'invoke') await expect(result).resolves.toBe(reply);
        else expect(result).toBe(reply);
      },
    );

    it.each(pin.asks)('$name forwards nothing beyond the arguments it declares', (c) => {
      method(c.name)(...c.args, 'smuggled', { extra: true });
      expect(loaded.calls.map(({ args }) => args)).toStrictEqual([[c.channel, ...c.sends]]);
    });

    it.each(pin.subscriptions)(
      '$name listens on each of its channels, hands over only what it pins, and unsubscribes all',
      (s) => {
        const listener = vi.fn();
        const unsubscribe = method(s.name)(listener);
        const registered = registrations(loaded.calls.splice(0));
        // The order they are registered in is not visible to the window, so it is not pinned.
        expect(registered.map((r) => r.channel).sort()).toEqual(s.channels);

        for (const channel of s.channels) {
          listener.mockClear();
          const payload = { on: channel };
          registered.find((r) => r.channel === channel)?.handler({ sender: 'event' }, payload);
          expect(listener.mock.calls).toStrictEqual([s.delivers(channel, payload)]);
        }

        if (!isMethod(unsubscribe)) throw new Error(`${s.name} returned no unsubscribe`);
        unsubscribe();
        expect(removals(loaded.calls)).toStrictEqual(
          registered
            .map(({ channel, handler }) => ({ m: 'removeListener', args: [channel, handler] }))
            .sort((a, b) => String(a.args[0]).localeCompare(String(b.args[0]))),
        );
      },
    );

    it('uses exactly the channels pinned here, of each kind, and nothing else', () => {
      for (const c of pin.asks) method(c.name)(...c.args);
      for (const s of pin.subscriptions) method(s.name)(vi.fn());
      const used = (m: string) =>
        [...new Set(loaded.calls.filter((c) => c.method === m).map((c) => c.args[0]))].sort();
      expect(used('invoke')).toEqual(pin.channels.invoke);
      expect(used('sendSync')).toEqual(pin.channels.sendSync);
      expect(used('on')).toEqual(pin.channels.on);
      const { invoke, sendSync, on } = pin.channels;
      const kinds = Object.entries({ invoke, on, sendSync })
        .filter(([, list]) => list.length > 0)
        .map(([kind]) => kind);
      expect([...new Set(loaded.calls.map((c) => c.method))].sort()).toEqual(kinds);
      expect([
        pin.channels.invoke.length,
        pin.channels.sendSync.length,
        pin.channels.on.length,
      ]).toEqual(pin.counts);
      expect(pin.subscriptions.flatMap((s) => s.channels).sort()).toEqual(pin.channels.on);
    });
  });
}
