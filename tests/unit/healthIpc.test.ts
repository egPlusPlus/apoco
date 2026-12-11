import { describe, expect, it } from 'vitest';
import { registerHealthIpc } from '../../src/main/health/healthIpc.js';
import type { IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { healthChannels } from '../../src/shared/healthIpc.js';
import type { HealthReport } from '../../src/shared/ipc.js';

// app:health goes through the guard: only the app's own window may call it, with no payload.
// Nothing behind the guard runs when it refuses. (Moved from ipcHandlers.test.ts when health
// became a feature module.)

type Listener = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;

const APP = 'app://apoco/';

function setup(report: HealthReport = { db: 'ok', schemaVersion: 2, version: '0.1.0' }) {
  const listeners = new Map<string, Listener>();
  const calls: string[] = [];
  registerHealthIpc(
    {
      handle: (channel, listener) => {
        listeners.set(channel, listener);
      },
      on: () => undefined,
    },
    () => {
      calls.push('health');
      return Promise.resolve(report);
    },
  );
  const invoke = async (url: string | undefined, ...args: unknown[]) => {
    await Promise.resolve();
    const listener = listeners.get(healthChannels.check);
    if (listener === undefined) throw new Error('no health handler');
    return listener({ senderFrame: url === undefined ? null : { url } }, ...args);
  };
  return { listeners, calls, invoke };
}

describe('registerHealthIpc', () => {
  it('registers only the health channel', () => {
    expect([...setup().listeners.keys()]).toEqual([healthChannels.check]);
  });

  it('refuses a foreign or missing sender and runs nothing', async () => {
    const { calls, invoke } = setup();
    for (const url of ['https://evil.example/', 'app://apocox/', 'file:///x', undefined]) {
      await expect(invoke(url)).rejects.toThrow('unknown sender');
    }
    expect(calls).toEqual([]);
  });

  it('refuses any payload and runs nothing', async () => {
    const { calls, invoke } = setup();
    for (const bad of ['x', null, {}, 0]) {
      await expect(invoke(APP, bad)).rejects.toThrow('malformed payload');
    }
    await expect(invoke(APP, undefined, 'extra')).rejects.toThrow('malformed payload');
    expect(calls).toEqual([]);
  });

  it('answers the app window with the report', async () => {
    const { calls, invoke } = setup();
    await expect(invoke(APP)).resolves.toEqual({ db: 'ok', schemaVersion: 2, version: '0.1.0' });
    expect(calls).toEqual(['health']);
  });

  it('refuses a report that breaks the contract instead of sending it', async () => {
    const { invoke } = setup({ db: 'ok', schemaVersion: -1, version: '0.1.0' });
    await expect(invoke(APP)).rejects.toThrow();
  });
});
