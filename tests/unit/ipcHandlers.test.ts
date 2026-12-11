import { afterEach, describe, expect, it } from 'vitest';
import { ipcContracts } from '../../src/generated/ipcContracts.js';
import { openIpcFeatures } from '../../src/generated/ipcFeatures.js';
import type { IpcLike, IpcSenderEvent, IpcSyncListener } from '../../src/main/ipcGuard.js';
import { registerIpc } from '../../src/main/ipcHandlers.js';
import type { Telemetry } from '../../src/main/telemetry/tracing.js';
import { contract } from '../../src/shared/ipc.js';
import { featureContext } from './helpers/featureContext.js';

// registerIpc registers every feature module's channels, and only those; what each channel's
// guard accepts and refuses is in that feature's own test (keyIpc.test.ts, voiceIpc.test.ts...).
// The deps come from the features' own factories, so this file lists no feature.

type Listener = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup() {
  const listeners = new Map<string, Listener>();
  const syncListeners = new Map<string, IpcSyncListener>();
  const ipc: IpcLike = {
    handle(channel, listener) {
      listeners.set(channel, listener);
    },
    on(channel, listener) {
      syncListeners.set(channel, listener);
    },
  };
  const made = featureContext();
  telemetry = made.telemetry;
  const registered = registerIpc(ipc, openIpcFeatures(made.app).deps);
  return { listeners, syncListeners, registered };
}

const INVOKE: readonly string[] = contract.invoke;
const SYNC: readonly string[] = contract.sync;

describe('registerIpc', () => {
  it('registers exactly the channels in the contract, and says so', () => {
    const { listeners, syncListeners, registered } = setup();
    expect([...listeners.keys()].sort()).toEqual([...INVOKE].sort());
    expect([...syncListeners.keys()]).toEqual([...SYNC]);
    // It reports the very functions it registered, so main can check nothing replaced them.
    expect(registered.invoke).toEqual(listeners);
    for (const [c, l] of listeners) expect(registered.invoke.get(c)).toBe(l);
    for (const [c, l] of syncListeners) expect(registered.sync.get(c)).toBe(l);
    expect(registered.sync.size).toBe(SYNC.length);
  });

  it('the contract is every feature module’s channels, and nothing else', () => {
    expect([...INVOKE, ...SYNC].sort()).toEqual(
      ipcContracts.flatMap((c) => [...c.invoke, ...c.sync]).sort(),
    );
    expect(contract.events).toEqual(ipcContracts.flatMap((c) => c.events));
    expect(SYNC).toEqual(ipcContracts.flatMap((c) => c.sync));
  });
});
