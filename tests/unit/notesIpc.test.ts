import { describe, expect, it } from 'vitest';
import type { IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import {
  registerNotesIpc,
  type NotesIpcDeps,
  type NotesStore,
} from '../../src/main/notes/notesIpc.js';
import { startTelemetry } from '../../src/main/telemetry/tracing.js';
import { contract } from '../../src/shared/ipc.js';
import { notesChannels, type NotesPickResult, type NotesView } from '../../src/shared/notesIpc.js';

// The window only asks: main opens the folder dialog itself and the window never sends a path.

type Listener = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;

const VIEW: NotesView = {
  folder: { name: 'notes', state: 'watching' },
  files: [{ id: '01J0000000000000000000ABCD', path: 'a.md', kind: 'note', state: 'queued' }],
  total: 1,
  skipped: 0,
  extracted: 0,
  queued: 1,
  failed: 0,
};

function setup(
  opts: { picked?: string | undefined; view?: NotesView; tracer?: NotesIpcDeps['tracer'] } = {},
) {
  const handlers = new Map<string, Listener>();
  const dialogs: number[] = [];
  const chosen: string[] = [];
  const store: NotesStore = {
    view: () => opts.view ?? VIEW,
    choose: (path): Promise<NotesPickResult> => {
      chosen.push(path);
      return Promise.resolve({ ok: true, view: VIEW });
    },
  };
  registerNotesIpc(
    {
      handle: (channel, listener) => {
        expect(handlers.has(channel)).toBe(false);
        handlers.set(channel, listener);
      },
      on: () => {
        throw new Error('notes has no sync channels');
      },
    },
    {
      store,
      pickFolder: () => {
        dialogs.push(1);
        return Promise.resolve('picked' in opts ? opts.picked : '/Users/someone/notes');
      },
      ...(opts.tracer === undefined ? {} : { tracer: opts.tracer }),
    },
  );
  const call = (channel: string, url: string | undefined, ...args: unknown[]) => {
    const listener = handlers.get(channel);
    if (listener === undefined) throw new Error(`no handler for ${channel}`);
    const event: IpcSenderEvent = { senderFrame: url === undefined ? null : { url } };
    return Promise.resolve().then(() => listener(event, ...args));
  };
  return { handlers, dialogs, chosen, call };
}

const APP = 'app://apoco/';

describe('notes IPC', () => {
  it('registers exactly notes:folder:pick and query:notes, both in the contract', () => {
    const { handlers } = setup();
    expect([...handlers.keys()].sort()).toEqual(['notes:folder:pick', 'query:notes']);
    const invoke: readonly string[] = contract.invoke;
    expect(invoke).toContain(notesChannels.pick);
    expect(invoke).toContain(notesChannels.get);
  });

  it.each([
    ['another origin', 'https://evil.example/'],
    ['a lookalike host', 'app://apoco.evil/'],
    ['no frame', undefined],
  ])('refuses a sender from %s, before any dialog opens', async (_label, url) => {
    const { call, dialogs, chosen } = setup();
    await expect(call(notesChannels.pick, url)).rejects.toThrow('unknown sender');
    await expect(call(notesChannels.get, url)).rejects.toThrow('unknown sender');
    expect(dialogs).toEqual([]);
    expect(chosen).toEqual([]);
  });

  it.each([
    ['a path from the window', '/etc'],
    ['an object with a path', { path: '/etc' }],
    ['a second argument', undefined, '/etc'],
  ])('answers malformed to %s, without opening a dialog', async (_label, ...payload) => {
    const { call, dialogs, chosen } = setup();
    expect(await call(notesChannels.pick, APP, ...payload)).toEqual({
      ok: false,
      error: 'malformed',
    });
    expect(dialogs).toEqual([]);
    expect(chosen).toEqual([]);
  });

  it('refuses arguments to query:notes', async () => {
    const { call } = setup();
    await expect(call(notesChannels.get, APP, '/etc')).rejects.toThrow('malformed');
  });

  it('a closed dialog is canceled, and nothing is chosen', async () => {
    const { call, dialogs, chosen } = setup({ picked: undefined });
    expect(await call(notesChannels.pick, APP)).toEqual({ ok: false, error: 'canceled' });
    expect(dialogs).toEqual([1]);
    expect(chosen).toEqual([]);
  });

  it('chooses the folder main’s own dialog returned', async () => {
    const { call, chosen } = setup();
    expect(await call(notesChannels.pick, APP)).toEqual({ ok: true, view: VIEW });
    expect(chosen).toEqual(['/Users/someone/notes']);
  });

  it('query:notes answers the store’s view', async () => {
    const { call } = setup();
    expect(await call(notesChannels.get, APP)).toEqual(VIEW);
  });

  it('refuses a view that breaks the contract instead of sending it', async () => {
    const leaky = { ...VIEW, folder: { name: 'notes', state: 'watching', path: '/Users/x' } };
    const { call } = setup({ view: leaky as NotesView });
    await expect(call(notesChannels.get, APP)).rejects.toThrow();
  });

  it('the window’s polling of query:notes writes no spans; a pick writes one, with no path', async () => {
    const db = openDb(':memory:');
    migrate(db);
    const telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
    try {
      const { call } = setup({ tracer: telemetry.tracer });
      for (let i = 0; i < 20; i++) await call(notesChannels.get, APP);
      expect(db.prepare('SELECT COUNT(*) AS n FROM spans').get()).toEqual({ n: 0 });
      await call(notesChannels.pick, APP);
      expect(db.prepare('SELECT name, attributes FROM spans').all()).toEqual([
        {
          name: 'notes.pick',
          attributes: JSON.stringify({
            'ipc.channel': 'notes:folder:pick',
            'notes.pick_result': 'ok',
          }),
        },
      ]);
    } finally {
      await telemetry.shutdown();
      db.close();
    }
  });
});
