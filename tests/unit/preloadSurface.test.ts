/* eslint-disable security/detect-non-literal-fs-filename -- fixed paths inside this repository */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  loadPreload,
  pinnedChannels,
  pinnedNames,
  type LoadedPreload,
  type PreloadPin,
} from './helpers/preloadPin.js';

// What the window can reach through window.apoco is pinned feature by feature (ipc-05): each
// feature states its methods, channels, call kinds, arguments and events in its own
// tests/unit/<name>Preload.pin.ts and pins them from its own <name>Preload.test.ts, through
// tests/unit/helpers/preloadPin.ts. This file holds no feature's details: it finds the pins and
// checks that together they cover everything the preload exposes, each method exactly once.

const HERE = __dirname;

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
  for (const file of readdirSync(HERE)
    .filter((f) => f.endsWith('.pin.ts'))
    .sort()) {
    const module: unknown = await import(pathToFileURL(join(HERE, file)).href);
    const pin = typeof module === 'object' && module !== null && 'pin' in module && module.pin;
    if (!isPin(pin)) throw new Error(`${file} exports no pin`);
    pins.set(file, pin);
  }
  return pins;
}

/** How many times each value appears, for the ones that appear other than once. */
function notOnce(values: readonly string[], expected: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>(expected.map((v) => [v, 0]));
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return new Map([...counts].filter(([, n]) => n !== 1));
}

let loaded: LoadedPreload;
let pins: Map<string, PreloadPin>;

beforeAll(async () => {
  loaded = await loadPreload();
  pins = await findPins();
});

describe('preload', () => {
  it('exposes one object, as window.apoco, and calls nothing on ipcRenderer while loading', () => {
    expect(loaded.exposed.map((e) => e.name)).toEqual(['apoco']);
    expect(loaded.callsAtLoad).toEqual([]);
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

  it("runs every feature's pin from that feature's own test", () => {
    expect(pins.size).toBeGreaterThan(0);
    for (const file of pins.keys()) {
      const test = file.replace(/\.pin\.ts$/, '.test.ts');
      const source = readFileSync(join(HERE, test), 'utf8');
      expect(source, test).toContain(`from './${file.replace(/\.ts$/, '.js')}'`);
      expect(source, test).toMatch(/^pinPreload\(pin\);$/m);
    }
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
