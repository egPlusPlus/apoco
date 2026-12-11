import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { discover, ROOT } from '../../scripts/ipc-registry.mjs';
import {
  loadPreload,
  pinnedChannels,
  pinnedNames,
  pinPreload,
  type LoadedPreload,
  type PreloadPin,
} from './helpers/preloadPin.js';

// What the window can reach through window.apoco is pinned feature by feature (ipc-05): each
// feature states its methods, channels, call kinds, arguments and events in its own
// tests/unit/<name>Preload.pin.ts. This file holds no feature's details: it finds every pin and
// every feature's ipcPreload module, runs every pin (tests/unit/helpers/preloadPin.ts), and checks
// that together they cover the preload exactly: each module, method and channel once.

// Hoisted above every import, so the preload and every feature module get the recording fake.
vi.mock('electron', async () => (await import('./helpers/preloadPin.js')).fakeElectron.electron);

const isList = (v: unknown): v is readonly unknown[] => Array.isArray(v);

/** The shape of a pin, checked field by field (the typecheck holds each pin file to the type). */
function isPin(value: unknown): value is PreloadPin {
  if (typeof value !== 'object' || value === null) return false;
  const v: Partial<Record<keyof PreloadPin, unknown>> = value;
  const channels = v.channels;
  return (
    typeof v.feature === 'string' &&
    typeof v.preload === 'function' &&
    isList(v.asks) &&
    isList(v.subscriptions) &&
    isList(v.counts) &&
    typeof channels === 'object' &&
    channels !== null &&
    'invoke' in channels &&
    isList(channels.invoke) &&
    'sendSync' in channels &&
    isList(channels.sendSync) &&
    'on' in channels &&
    isList(channels.on)
  );
}

/** Every pin module next to this file, by file name. */
async function findPins(): Promise<Map<string, PreloadPin>> {
  const pins = new Map<string, PreloadPin>();
  const files = readdirSync(__dirname)
    .filter((f) => f.endsWith('.pin.ts'))
    .sort();
  for (const file of files) {
    const module: unknown = await import(pathToFileURL(join(__dirname, file)).href);
    const pin = typeof module === 'object' && module !== null && 'pin' in module && module.pin;
    if (!isPin(pin)) throw new Error(`${file} exports no pin`);
    pins.set(file, pin);
  }
  return pins;
}

/** Every feature module's ipcPreload, by path, as scripts/ipc-registry.mjs finds them. */
async function findPreloads(): Promise<Map<string, unknown>> {
  const preloads = new Map<string, unknown>();
  for (const path of discover().preloads) {
    const module: unknown = await import(pathToFileURL(join(ROOT, path)).href);
    const exported = typeof module === 'object' && module !== null && 'ipcPreload' in module;
    preloads.set(path, exported ? module.ipcPreload : undefined);
  }
  return preloads;
}

/** How many times each value appears, for the ones that appear other than once. */
function notOnce<T>(values: readonly T[], expected: readonly T[]): Map<T, number> {
  const counts = new Map<T, number>(expected.map((v) => [v, 0]));
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return new Map([...counts].filter(([, n]) => n !== 1));
}

describe('preload', async () => {
  const pins = await findPins();
  const preloads = await findPreloads();
  let loaded: LoadedPreload;

  beforeAll(async () => {
    loaded = await loadPreload();
  });

  it('exposes one object, as window.apoco, and calls nothing on ipcRenderer while loading', () => {
    expect(loaded.exposed.map((e) => e.name)).toEqual(['apoco']);
    expect(loaded.callsAtLoad).toEqual([]);
  });

  it("has every feature module's ipcPreload pinned by exactly one pin, and nothing else", () => {
    expect(preloads.size).toBeGreaterThan(0);
    const pathOf = new Map([...preloads].map(([path, preload]) => [preload, path]));
    // A module no pin claims, or one claimed twice, shows up by its path with its count.
    const claims = notOnce(
      [...pins.values()].map((p) => p.preload),
      [...preloads.values()],
    );
    expect([...claims].map(([preload, n]) => [pathOf.get(preload) ?? 'not a module', n])).toEqual(
      [],
    );
    // A pin of anything but a feature module's ipcPreload shows up by its file.
    const strays = [...pins].filter(([, pin]) => !pathOf.has(pin.preload)).map(([file]) => file);
    expect(strays).toEqual([]);
  });

  it('has every method it exposes pinned by exactly one feature, and nothing else pinned', () => {
    const pinned = [...pins.values()].flatMap(pinnedNames);
    const exposed = [...loaded.apoco.keys()];
    // A method pinned twice, or exposed and pinned by none, shows up with its count.
    expect(notOnce(pinned, exposed)).toEqual(new Map());
    expect(pinned.sort()).toEqual(exposed.sort());
  });

  it('has every channel window.apoco uses pinned by exactly one feature', () => {
    expect(notOnce([...pins.values()].flatMap(pinnedChannels), [])).toEqual(new Map());
  });

  // Every pin's own tests run from here, so no feature's file can skip its pin or swap in another.
  for (const [file, pin] of pins) pinPreload(pin, file);
});
