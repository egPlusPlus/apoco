import { describe, expect, it } from 'vitest';
import type { IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { registerKeyIpc, type KeyIpcDeps } from '../../src/main/key/keyIpc.js';
import type { KeyStatus } from '../../src/shared/ipc.js';
import { keyChannels } from '../../src/shared/keyIpc.js';

// Every key channel goes through one guard: only the app's own window may call, with exactly the
// payload the channel expects. Nothing behind the guard runs when it refuses. (Moved from
// ipcHandlers.test.ts when the key became a feature module.)

type Listener = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;

const APP = 'app://apoco/';
const OK: KeyStatus = { state: 'ok', last4: 'WXYZ' };

function setup(keys?: KeyIpcDeps) {
  const listeners = new Map<string, Listener>();
  const calls: string[] = [];
  registerKeyIpc(
    {
      handle: (channel, listener) => {
        listeners.set(channel, listener);
      },
      on: () => undefined,
    },
    keys ?? {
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
  );
  const invoke = async (channel: string, url: string | undefined, ...args: unknown[]) => {
    await Promise.resolve();
    const listener = listeners.get(channel);
    if (listener === undefined) throw new Error(`no handler for ${channel}`);
    return listener({ senderFrame: url === undefined ? null : { url } }, ...args);
  };
  return { listeners, calls, invoke };
}

const ALL = Object.values(keyChannels);
const NO_PAYLOAD = [keyChannels.status, keyChannels.test, keyChannels.remove];

describe('registerKeyIpc', () => {
  it('registers exactly the key channels', () => {
    expect([...setup().listeners.keys()].sort()).toEqual([...ALL].sort());
  });

  it.each(ALL)('%s refuses a foreign or missing sender and runs nothing', async (channel) => {
    const { calls, invoke } = setup();
    const payload = channel === keyChannels.set ? 'sk-ant-fake-x' : undefined;
    for (const url of ['https://evil.example/', 'app://apocox/', 'file:///x', undefined]) {
      await expect(invoke(channel, url, payload)).rejects.toThrow('unknown sender');
    }
    expect(calls).toEqual([]);
  });

  it.each(NO_PAYLOAD)('%s refuses any payload and runs nothing', async (channel) => {
    const { calls, invoke } = setup();
    for (const bad of ['x', null, {}, 0]) {
      await expect(invoke(channel, APP, bad)).rejects.toThrow('malformed payload');
    }
    await expect(invoke(channel, APP, undefined, 'extra')).rejects.toThrow('malformed payload');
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
      await expect(invoke(keyChannels.set, APP, ...args)).resolves.toEqual({
        ok: false,
        error: 'malformed',
      });
    }
    expect(calls).toEqual([]);
  });

  it('key:set passes the pasted text to the store', async () => {
    const { calls, invoke } = setup();
    await expect(invoke(keyChannels.set, APP, 'sk-ant-fake-x')).resolves.toEqual({
      ok: true,
      status: OK,
    });
    expect(calls).toEqual(['save:13']);
  });

  it('refuses a result that breaks the contract instead of sending it', async () => {
    const { invoke } = setup({
      // A stray field (the key, say) must not cross IPC.
      status: () => Promise.resolve({ ...OK, key: 'sk-ant-fake' } as KeyStatus),
      save: () => Promise.resolve({ ok: true, status: OK }),
      test: () => Promise.resolve({ ok: true, status: OK }),
      remove: () => Promise.resolve({ ok: true, status: { state: 'missing' } }),
    });
    await expect(invoke(keyChannels.status, APP)).rejects.toThrow();
  });
});
