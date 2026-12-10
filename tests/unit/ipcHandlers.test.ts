import { describe, expect, it } from 'vitest';
import { registerIpc, type InvokeEvent, type IpcLike } from '../../src/main/ipcHandlers.js';
import { channels, type KeyStatus } from '../../src/shared/ipc.js';

// Every channel goes through one guard: only the app's own window may call, with exactly the
// payload the channel expects. Nothing behind the guard runs when it refuses.

type Listener = (event: InvokeEvent, ...args: unknown[]) => unknown;

const OK: KeyStatus = { state: 'ok', last4: 'WXYZ' };

function setup() {
  const listeners = new Map<string, Listener>();
  const ipc: IpcLike = {
    handle(channel, listener) {
      listeners.set(channel, listener);
    },
  };
  const calls: string[] = [];
  const registered = registerIpc(ipc, {
    health: () => {
      calls.push('health');
      return Promise.resolve({ db: 'ok', schemaVersion: 2, version: '0.1.0' });
    },
    keys: {
      status: () => {
        calls.push('status');
        return Promise.resolve(OK);
      },
      save: (text) => {
        calls.push(`save:${String(text.length)}`);
        return Promise.resolve({ ok: true, status: OK });
      },
      test: () => {
        calls.push('test');
        return Promise.resolve({ ok: true, status: OK });
      },
      remove: () => {
        calls.push('remove');
        return Promise.resolve({ ok: true, status: { state: 'missing' } });
      },
    },
  });
  const invoke = async (channel: string, url: string | undefined, ...args: unknown[]) => {
    await Promise.resolve();
    const listener = listeners.get(channel);
    if (listener === undefined) throw new Error(`no handler for ${channel}`);
    const event: InvokeEvent = { senderFrame: url === undefined ? null : { url } };
    return listener(event, ...args);
  };
  return { listeners, calls, invoke, registered };
}

const APP = 'app://apoco/';
const ALL = Object.values(channels);
const NO_PAYLOAD = [channels.health, channels.keyStatus, channels.keyTest, channels.keyRemove];

describe('registerIpc', () => {
  it('registers exactly the channels in the contract, and says so', () => {
    const { listeners, registered } = setup();
    expect([...listeners.keys()].sort()).toEqual([...ALL].sort());
    expect([...registered].sort()).toEqual([...ALL].sort());
  });

  it.each(ALL)('%s refuses a foreign or missing sender and runs nothing', async (channel) => {
    const { calls, invoke } = setup();
    const payload = channel === channels.keySet ? 'sk-ant-fake-x' : undefined;
    for (const url of ['https://evil.example/', 'app://apocox/', 'file:///x', undefined]) {
      await expect(invoke(channel, url, payload)).rejects.toThrow('unknown sender');
    }
    expect(calls).toEqual([]);
  });

  it.each(NO_PAYLOAD)('%s refuses any payload and runs nothing', async (channel) => {
    const { calls, invoke } = setup();
    for (const bad of ['x', null, {}, 0]) {
      await expect(invoke(channel, APP, bad)).rejects.toThrow('unexpected payload');
    }
    await expect(invoke(channel, APP, undefined, 'extra')).rejects.toThrow('unexpected payload');
    expect(calls).toEqual([]);
  });

  it.each(NO_PAYLOAD)('%s answers the app window with no payload', async (channel) => {
    const { calls, invoke } = setup();
    await expect(invoke(channel, APP)).resolves.toBeDefined();
    expect(calls).toHaveLength(1);
  });

  it('key:set answers malformed, and saves nothing, for anything but one short string', async () => {
    const { calls, invoke } = setup();
    for (const args of [[42], [{ key: 'sk-ant-fake' }], [], ['a'.repeat(513)], ['a', 'b']]) {
      await expect(invoke(channels.keySet, APP, ...args)).resolves.toEqual({
        ok: false,
        error: 'malformed',
      });
    }
    expect(calls).toEqual([]);
  });

  it('key:set passes the pasted text to the store', async () => {
    const { calls, invoke } = setup();
    await expect(invoke(channels.keySet, APP, 'sk-ant-fake-x')).resolves.toEqual({
      ok: true,
      status: OK,
    });
    expect(calls).toEqual(['save:13']);
  });

  it('refuses a result that breaks the contract instead of sending it', async () => {
    const listeners = new Map<string, Listener>();
    registerIpc(
      { handle: (c, l) => listeners.set(c, l) },
      {
        health: () => Promise.resolve({ db: 'ok', schemaVersion: 2, version: '0.1.0' }),
        keys: {
          // A stray field (the key, say) must not cross IPC.
          status: () => Promise.resolve({ ...OK, key: 'sk-ant-fake' } as KeyStatus),
          save: () => Promise.resolve({ ok: true, status: OK }),
          test: () => Promise.resolve({ ok: true, status: OK }),
          remove: () => Promise.resolve({ ok: true, status: { state: 'missing' } }),
        },
      },
    );
    const status = listeners.get(channels.keyStatus);
    await expect(Promise.resolve(status?.({ senderFrame: { url: APP } }))).rejects.toThrow();
  });
});
