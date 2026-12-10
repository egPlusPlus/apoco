import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { DraftRevisions } from '../../src/main/sessions/draftRevisions.js';
import {
  registerSessionIpc,
  type IpcRegistrar,
  type IpcListener,
  type IpcSyncEvent,
  type IpcSyncListener,
} from '../../src/main/sessions/sessionIpc.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { sessionChannels } from '../../src/shared/sessionIpc.js';

// Written from the chat-01 entry and architecture/index.html's IPC table.
const APP = { senderFrame: { url: 'app://apoco/' } };
const QUESTION = 'Why does cache-aside go stale?';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup() {
  const db: Db = openDb(join(mkdtempSync(join(tmpdir(), 'apoco-ipc-')), 'tutor.db'));
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const handlers = new Map<string, IpcListener>();
  const syncHandlers = new Map<string, IpcSyncListener>();
  const ipc: IpcRegistrar = {
    handle(channel, listener) {
      expect(handlers.has(channel)).toBe(false);
      handlers.set(channel, listener);
    },
    on(channel, listener) {
      expect(syncHandlers.has(channel)).toBe(false);
      syncHandlers.set(channel, listener);
    },
  };
  const drafts = new DraftRevisions();
  registerSessionIpc(ipc, { db, tracer: telemetry.tracer, drafts });
  const invoke = async (channel: string, event: unknown, ...args: unknown[]) => {
    const h = handlers.get(channel);
    if (h === undefined) throw new Error(`no handler for ${channel}`);
    return await h(event as Parameters<IpcListener>[0], ...args);
  };
  /**
   * Like Electron's sendSync: the first assignment to returnValue is the reply, sent at once,
   * so a second assignment would never reach the window. The fake throws on it instead.
   */
  const sendSync = (channel: string, frame: unknown, ...args: unknown[]) => {
    const h = syncHandlers.get(channel);
    if (h === undefined) throw new Error(`no sync handler for ${channel}`);
    let reply: { value: unknown } | undefined;
    const event = Object.defineProperty({ ...(frame as object) }, 'returnValue', {
      get: () => reply?.value,
      set: (value: unknown) => {
        if (reply !== undefined) throw new Error('returnValue assigned twice');
        reply = { value };
      },
    }) as IpcSyncEvent;
    h(event, ...args);
    if (reply === undefined) throw new Error('no reply');
    return reply.value;
  };
  const count = (table: 'sessions' | 'messages') =>
    z.object({ n: z.number() }).parse(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).n;
  const spans = () =>
    z
      .array(z.object({ name: z.string(), attributes: z.string(), status: z.string() }))
      .parse(db.prepare('SELECT name, attributes, status FROM spans ORDER BY start_ms').all());
  return { db, drafts, handlers, syncHandlers, invoke, sendSync, count, spans };
}

const View = z.strictObject({
  id: z.string().length(26),
  kind: z.literal('ask'),
  originText: z.string(),
  draft: z.string(),
  status: z.literal('open'),
});

describe('session IPC', () => {
  it('registers exactly the session channels', () => {
    const { handlers, syncHandlers } = setup();
    expect([...handlers.keys()].sort()).toEqual(
      ['query:questions', 'query:session', 'session:create', 'session:draft'].sort(),
    );
    expect([...syncHandlers.keys()]).toEqual(['session:draft-now']);
    expect(Object.values(sessionChannels).sort()).toEqual(
      [...handlers.keys(), ...syncHandlers.keys()].sort(),
    );
  });

  it('session:draft-now saves synchronously, for a window that is closing', async () => {
    const { invoke, sendSync, spans } = setup();
    const view = View.parse(await invoke('session:create', APP, { kind: 'ask', originText: 'q' }));
    expect(sendSync('session:draft-now', APP, { sessionId: view.id, draft: 'last words' })).toEqual(
      { saved: true },
    );
    expect(View.parse(await invoke('query:session', APP, view.id)).draft).toBe('last words');
    const row = spans().find((s) => s.name === 'session.draft_now');
    expect(row?.status).toBe('ok');
    expect(row?.attributes).not.toContain('last words');
  });

  it('session:draft-now refuses a sender that is not the app window', async () => {
    const { invoke, sendSync } = setup();
    const view = View.parse(await invoke('session:create', APP, { kind: 'ask', originText: 'q' }));
    const foreign = { senderFrame: { url: 'app://apocox/' } };
    expect(sendSync('session:draft-now', foreign, { sessionId: view.id, draft: 'x' })).toEqual({
      saved: false,
    });
    expect(View.parse(await invoke('query:session', APP, view.id)).draft).toBe('');
  });

  it.each([
    ['a bad id', APP, [{ sessionId: 'not-a-ulid', draft: 'x' }]],
    ['a huge draft', APP, [{ sessionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', draft: 'x'.repeat(20_001) }]],
    ['two payloads', APP, [{ sessionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', draft: 'x' }, {}]],
  ])('session:draft-now refuses %s and still answers', async (_name, frame, args) => {
    const { invoke, sendSync } = setup();
    const view = View.parse(await invoke('session:create', APP, { kind: 'ask', originText: 'q' }));
    expect(sendSync('session:draft-now', frame, ...args)).toEqual({ saved: false });
    expect(View.parse(await invoke('query:session', APP, view.id)).draft).toBe('');
  });

  it.each([
    { senderFrame: { url: 'app://apocox/' } },
    { senderFrame: { url: 'https://example.com/' } },
    { senderFrame: null },
    {},
  ])('refuses every channel from a sender that is not the app window: %j', async (event) => {
    const { invoke, count } = setup();
    await expect(
      invoke('session:create', event, { kind: 'ask', originText: QUESTION }),
    ).rejects.toThrow('unknown sender');
    await expect(
      invoke('session:draft', event, { sessionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', draft: 'x' }),
    ).rejects.toThrow('unknown sender');
    await expect(invoke('query:session', event, '01ARZ3NDEKTSV4RRFFQ69G5FAV')).rejects.toThrow(
      'unknown sender',
    );
    await expect(invoke('query:questions', event)).rejects.toThrow('unknown sender');
    expect(count('sessions')).toBe(0);
  });

  it('session:create opens an ask session with the trimmed question and returns its view', async () => {
    const { invoke, count } = setup();
    const view = View.parse(
      await invoke('session:create', APP, { kind: 'ask', originText: `  ${QUESTION}\n` }),
    );
    expect(view.originText).toBe(QUESTION);
    expect(view.draft).toBe('');
    expect(count('sessions')).toBe(1);
    expect(count('messages')).toBe(1);
    expect(await invoke('query:session', APP, view.id)).toEqual(view);
    expect(await invoke('query:questions', APP)).toEqual([
      { id: view.id, originText: QUESTION, updatedAt: expect.any(Number) as number },
    ]);
  });

  it.each([
    ['blank text', [{ kind: 'ask', originText: '' }]],
    ['whitespace only', [{ kind: 'ask', originText: ' \n\t ' }]],
    ['too long', [{ kind: 'ask', originText: 'x'.repeat(20_001) }]],
    ['not a string', [{ kind: 'ask', originText: 42 }]],
    ['no kind', [{ originText: QUESTION }]],
    ['another kind', [{ kind: 'case', originText: QUESTION }]],
    ['a stray field', [{ kind: 'ask', originText: QUESTION, courseId: 'x' }]],
    ['a bare string', [QUESTION]],
    ['no payload', []],
    ['two payloads', [{ kind: 'ask', originText: QUESTION }, {}]],
  ])('session:create refuses %s and writes nothing', async (_name, args) => {
    const { invoke, count } = setup();
    await expect(invoke('session:create', APP, ...args)).rejects.toThrow('malformed payload');
    expect(count('sessions')).toBe(0);
    expect(count('messages')).toBe(0);
  });

  // key-04: a 401 restored the draft (revision 1); a save typed before it must not undo that.
  it('a draft save typed against an older revision is superseded, sync or not', async () => {
    const { invoke, sendSync, drafts, db } = setup();
    const view = View.parse(await invoke('session:create', APP, { kind: 'ask', originText: 'q' }));
    db.prepare('UPDATE sessions SET draft = ? WHERE id = ?').run('RESTORED', view.id);
    drafts.bump(view.id);

    expect(await invoke('session:draft', APP, { sessionId: view.id, draft: 'late' })).toEqual({
      saved: false,
      superseded: true,
    });
    expect(
      sendSync('session:draft-now', APP, { sessionId: view.id, draft: 'late', rev: 0 }),
    ).toEqual({ saved: false, superseded: true });
    const after = z
      .object({ draft: z.string(), draftRev: z.number() })
      .parse(await invoke('query:session', APP, view.id));
    expect(after).toEqual({ ...after, draft: 'RESTORED', draftRev: 1 });

    expect(
      await invoke('session:draft', APP, { sessionId: view.id, draft: 'RESTORED\n\nmore', rev: 1 }),
    ).toEqual({ saved: true });
    expect(
      z.object({ draft: z.string() }).parse(await invoke('query:session', APP, view.id)).draft,
    ).toBe('RESTORED\n\nmore');
  });

  it('session:draft saves unsent text and reports unknown sessions', async () => {
    const { invoke } = setup();
    const view = View.parse(await invoke('session:create', APP, { kind: 'ask', originText: 'q' }));
    expect(await invoke('session:draft', APP, { sessionId: view.id, draft: ' half \n' })).toEqual({
      saved: true,
    });
    expect(View.parse(await invoke('query:session', APP, view.id)).draft).toBe(' half \n');
    expect(
      await invoke('session:draft', APP, { sessionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', draft: 'x' }),
    ).toEqual({ saved: false });
  });

  it.each([
    ['a bad id', [{ sessionId: 'not-a-ulid', draft: 'x' }]],
    ['a lower-case id', [{ sessionId: '01arz3ndektsv4rrffq69g5fav', draft: 'x' }]],
    ['a missing draft', [{ sessionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }]],
    ['a huge draft', [{ sessionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', draft: 'x'.repeat(20_001) }]],
    ['a stray field', [{ sessionId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', draft: 'x', via: 'typed' }]],
  ])('session:draft refuses %s', async (_name, args) => {
    const { invoke } = setup();
    await expect(invoke('session:draft', APP, ...args)).rejects.toThrow('malformed payload');
  });

  it('query:session returns null for an unknown id and refuses a malformed one', async () => {
    const { invoke } = setup();
    expect(await invoke('query:session', APP, '01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBeNull();
    await expect(invoke('query:session', APP, 'nope')).rejects.toThrow('malformed payload');
    await expect(invoke('query:session', APP)).rejects.toThrow('malformed payload');
    await expect(invoke('query:questions', APP, 'extra')).rejects.toThrow('malformed payload');
  });

  it('traces each call with ids and sizes, never the text', async () => {
    const { invoke, spans } = setup();
    const view = View.parse(
      await invoke('session:create', APP, { kind: 'ask', originText: QUESTION }),
    );
    await invoke('session:draft', APP, { sessionId: view.id, draft: 'secret draft words' });
    await invoke('query:session', APP, view.id);
    await invoke('query:questions', APP);

    const rows = spans().filter((s) => s.name !== 'app.boot');
    expect(rows.map((s) => s.name)).toEqual([
      'session.create',
      'session.draft',
      'query.session',
      'query.questions',
    ]);
    const attrs = rows.map((s) =>
      z.record(z.string(), z.unknown()).parse(JSON.parse(s.attributes)),
    );
    expect(attrs[0]).toMatchObject({
      'ipc.channel': 'session:create',
      'session.kind': 'ask',
      'session.id': view.id,
      'session.origin_chars': QUESTION.length,
    });
    expect(attrs[1]).toMatchObject({
      'ipc.channel': 'session:draft',
      'session.id': view.id,
      'session.draft_chars': 'secret draft words'.length,
      'session.draft_saved': true,
    });
    expect(attrs[2]).toMatchObject({ 'session.id': view.id, 'session.found': true });
    expect(attrs[3]).toMatchObject({ 'session.count': 1 });
    for (const s of rows) {
      expect(s.status).toBe('ok');
      expect(s.attributes).not.toContain('cache-aside');
      expect(s.attributes).not.toContain('secret draft');
    }
  });

  it('marks the span as an error when a payload is refused, without its text', async () => {
    const { invoke, spans } = setup();
    await expect(
      invoke('session:create', APP, { kind: 'ask', originText: ' ', extra: QUESTION }),
    ).rejects.toThrow('malformed payload');
    const [row] = spans().filter((s) => s.name === 'session.create');
    expect(row?.status).toBe('error');
    expect(row?.attributes).not.toContain('cache-aside');
  });
});
