import { attachmentChannels } from '../../src/shared/attachmentIpc.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDb } from '../../src/main/db/db.js';
import { DraftRevisions } from '../../src/main/sessions/draftRevisions.js';
import type { IpcLike, IpcSenderEvent, IpcSyncListener } from '../../src/main/ipcGuard.js';
import { registerIpc, type IpcDeps } from '../../src/main/ipcHandlers.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { ipcContracts } from '../../src/generated/ipcContracts.js';
import { channels, contract, keyEvents, type KeyStatus } from '../../src/shared/ipc.js';
import { sessionChannels, turnChannels, turnEvents } from '../../src/shared/sessionIpc.js';
import { agentsChannels } from '../../src/shared/agentsIpc.js';
import { listenChannels, voicePrefsChannels } from '../../src/shared/listenIpc.js';

// Every channel goes through one guard: only the app's own window may call, with exactly the
// payload the channel expects. Nothing behind the guard runs when it refuses.

type Listener = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;
type InvokeEvent = IpcSenderEvent;

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

/** Session deps on a scratch database; the session channels' behavior is sessionIpc.test.ts's. */
function sessions(): IpcDeps['sessions'] {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'apoco-ipch-')), 'tutor.db'));
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  return { db, tracer: telemetry.tracer, drafts: new DraftRevisions() };
}

/** Voice deps that never touch a file; the voice channels' behavior is voiceIpc.test.ts's. */
function voice(): IpcDeps['voice'] {
  return {
    models: {
      status: () => ({ whisper: null, piper: null }),
      add: () => Promise.resolve({ ok: false, error: 'missing' }),
    },
    pickFile: () => Promise.resolve(undefined),
  };
}

/**
 * Listen deps that never hear anything, with voice prefs on the scratch database; their
 * behavior is listenIpc.test.ts's and voicePrefs.test.ts's.
 */
function listen(scratch: {
  db: IpcDeps['listen']['db'];
  tracer: IpcDeps['listen']['tracer'];
}): IpcDeps['listen'] {
  const never = () => {
    throw new Error('no listen should start here');
  };
  return { listener: { start: never, push: never, stop: never }, ...scratch };
}

/** Notes deps that never open a dialog; the notes channels' behavior is notesIpc.test.ts's. */
function notes(): IpcDeps['notes'] {
  return {
    store: {
      view: () => ({
        folder: null,
        files: [],
        total: 0,
        skipped: 0,
        extracted: 0,
        queued: 0,
        failed: 0,
      }),
      choose: () => Promise.resolve({ ok: false, error: 'not-a-folder' }),
    },
    pickFolder: () => Promise.resolve(undefined),
  };
}

/** Turn deps that start nothing; the turn channels' behavior is turnIpc.test.ts's. */
function turns(): IpcDeps['turns'] {
  const never = () => {
    throw new Error('no turn should start here');
  };
  return { send: never, respond: never, stop: never, active: () => null };
}

const noAttachments = {
  add: () => Promise.reject(new Error('not used')),
  dataUrl: () => Promise.resolve(null),
};

const OK: KeyStatus = { state: 'ok', last4: 'WXYZ' };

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
  const calls: string[] = [];
  const scratch = sessions();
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
    // The usage feature reads the same scratch database; its behavior is usageIpc.test.ts's.
    sessions: scratch,
    voice: voice(),
    listen: listen(scratch),
    notes: notes(),
    turns: turns(),
    usage: scratch,
    attachments: { store: noAttachments, tracer: scratch.tracer },
    agents: scratch,
  });
  const invoke = async (channel: string, url: string | undefined, ...args: unknown[]) => {
    await Promise.resolve();
    const listener = listeners.get(channel);
    if (listener === undefined) throw new Error(`no handler for ${channel}`);
    const event: InvokeEvent = { senderFrame: url === undefined ? null : { url } };
    return listener(event, ...args);
  };
  return { listeners, syncListeners, calls, invoke, registered };
}

const APP = 'app://apoco/';
const ALL = Object.values(channels);
const INVOKE: readonly string[] = contract.invoke;
const SYNC: readonly string[] = contract.sync;
const NO_PAYLOAD = [channels.health, channels.keyStatus, channels.keyTest, channels.keyRemove];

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

  it('the contract is every key, session, turn, agents, listen and attachment channel, and every feature module’s', () => {
    expect([...INVOKE, ...SYNC].sort()).toEqual(
      [
        ...ALL,
        ...Object.values(sessionChannels),
        ...Object.values(turnChannels),
        ...Object.values(attachmentChannels),
        ...Object.values(agentsChannels),
        ...Object.values(listenChannels),
        ...Object.values(voicePrefsChannels),
        ...ipcContracts.flatMap((c) => [...c.invoke, ...c.sync]),
      ].sort(),
    );
    expect(contract.events).toEqual([
      ...Object.values(keyEvents),
      ...Object.values(turnEvents),
      ...ipcContracts.flatMap((c) => c.events),
    ]);
    expect(SYNC).toEqual([sessionChannels.draftNow, ...ipcContracts.flatMap((c) => c.sync)]);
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
    const scratch = sessions();
    registerIpc(
      {
        handle: (c, l) => listeners.set(c, l),
        on: () => undefined,
      },
      {
        health: () => Promise.resolve({ db: 'ok', schemaVersion: 2, version: '0.1.0' }),
        keys: {
          // A stray field (the key, say) must not cross IPC.
          status: () => Promise.resolve({ ...OK, key: 'sk-ant-fake' } as KeyStatus),
          save: () => Promise.resolve({ ok: true, status: OK }),
          test: () => Promise.resolve({ ok: true, status: OK }),
          remove: () => Promise.resolve({ ok: true, status: { state: 'missing' } }),
        },
        sessions: scratch,
        voice: voice(),
        listen: listen(scratch),
        notes: notes(),
        turns: turns(),
        usage: scratch,
        attachments: { store: noAttachments, tracer: scratch.tracer },
        agents: scratch,
      },
    );
    const status = listeners.get(channels.keyStatus);
    await expect(Promise.resolve(status?.({ senderFrame: { url: APP } }))).rejects.toThrow();
  });
});
