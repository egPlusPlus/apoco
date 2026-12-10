import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import type { IpcLike, IpcListener, IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { createAskSession } from '../../src/main/sessions/sessionStore.js';
import { registerTurnIpc, type TurnIpcDeps } from '../../src/main/sessions/turnIpc.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { QuestionTextSchema, turnChannels } from '../../src/shared/sessionIpc.js';

// The turn channels behind the guard (architecture "IPC": session:send, session:stop,
// turn:delta/done/error), plus session:respond and query:thread. Only the app's window may
// call, with exactly the payload; events go back to the calling window and nowhere else.

const APP_URL = 'app://apoco/';
const ULID = '01J00000000000000000000000';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

interface Sent {
  readonly channel: string;
  readonly payload: unknown;
}

function window(destroyed = false) {
  const sent: Sent[] = [];
  return {
    sent,
    sender: {
      send: (channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      },
      isDestroyed: () => destroyed,
    },
  };
}

function setup() {
  const db: Db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const calls: string[] = [];
  const turns: TurnIpcDeps['turns'] = {
    send: (request, sink) => {
      calls.push(`send:${request.text}`);
      sink.send('turn:delta', { probe: 1 });
      return Promise.resolve({
        ok: true,
        turnId: ULID,
        message: { id: ULID, role: 'user', text: request.text, interrupted: false },
      });
    },
    respond: (sessionId, sink) => {
      calls.push(`respond:${sessionId}`);
      sink.send('turn:done', { probe: 2 });
      return Promise.resolve({ ok: true, turnId: ULID });
    },
    stop: (turnId) => {
      calls.push(`stop:${turnId}`);
      return true;
    },
    active: () => ({ turnId: ULID, text: 'so far' }),
  };
  const handlers = new Map<string, IpcListener>();
  const ipc: IpcLike = {
    handle: (channel, listener) => handlers.set(channel, listener),
    on: () => undefined,
  };
  registerTurnIpc(ipc, { db, tracer: telemetry.tracer, turns });
  const invoke = (channel: string, event: IpcSenderEvent, ...args: unknown[]) => {
    const h = handlers.get(channel);
    if (h === undefined) throw new Error(`no handler for ${channel}`);
    return h(event, ...args);
  };
  return { db, calls, handlers, invoke };
}

const GOOD = new Map<string, unknown[]>(
  Object.entries({
    [turnChannels.send]: [{ sessionId: ULID, text: 'hi', via: 'typed' }],
    [turnChannels.respond]: [{ sessionId: ULID }],
    [turnChannels.stop]: [{ turnId: ULID }],
    [turnChannels.thread]: [ULID],
  }),
);

const BAD = new Map<string, unknown[][]>(
  Object.entries({
    [turnChannels.send]: [
      [],
      [{ sessionId: ULID, text: '   ', via: 'typed' }],
      [{ sessionId: ULID, text: 'x'.repeat(20_001), via: 'typed' }],
      [{ sessionId: 'nope', text: 'hi', via: 'typed' }],
      [{ sessionId: ULID, text: 'hi', via: 'telepathy' }],
      [{ sessionId: ULID, text: 'hi', via: 'typed', extra: 1 }],
      [{ sessionId: ULID, text: 'hi', via: 'typed' }, 'more'],
    ],
    [turnChannels.respond]: [[], [{}], [{ sessionId: ULID, text: 'x' }]],
    [turnChannels.stop]: [[], [{ turnId: 'x' }], ['01J00000000000000000000000']],
    [turnChannels.thread]: [[], ['x'], [{ sessionId: ULID }]],
  }),
);

describe('turn IPC', () => {
  it('registers exactly the turn channels', () => {
    expect([...setup().handlers.keys()].sort()).toEqual(Object.values(turnChannels).sort());
  });

  it.each(Object.values(turnChannels))(
    '%s refuses a foreign or missing sender and runs nothing',
    async (channel) => {
      const { calls, invoke } = setup();
      const w = window();
      for (const url of ['https://evil.example/', 'app://apocox/', undefined]) {
        await expect(
          invoke(
            channel,
            { senderFrame: url === undefined ? null : { url }, sender: w.sender },
            ...(GOOD.get(channel) ?? []),
          ),
        ).rejects.toThrow('unknown sender');
      }
      expect(calls).toEqual([]);
      expect(w.sent).toEqual([]);
    },
  );

  it.each(Object.values(turnChannels))(
    '%s refuses a malformed payload and runs nothing',
    async (channel) => {
      const { calls, invoke } = setup();
      for (const args of BAD.get(channel) ?? []) {
        await expect(invoke(channel, { senderFrame: { url: APP_URL } }, ...args)).rejects.toThrow(
          'malformed payload',
        );
      }
      expect(calls).toEqual([]);
    },
  );

  it('session:send passes the trimmed text and sends events to the calling window only', async () => {
    const { calls, invoke } = setup();
    const caller = window();
    const other = window();
    const result = await invoke(
      turnChannels.send,
      { senderFrame: { url: APP_URL }, sender: caller.sender },
      { sessionId: ULID, text: '  hi there \n', via: 'typed' },
    );
    expect(result).toMatchObject({ ok: true, turnId: ULID });
    expect(calls).toEqual(['send:hi there']);
    expect(caller.sent).toEqual([{ channel: 'turn:delta', payload: { probe: 1 } }]);
    expect(other.sent).toEqual([]);
  });

  it('a closed window gets no events, and its call still answers', async () => {
    const { invoke } = setup();
    const gone = window(true);
    await expect(
      invoke(
        turnChannels.respond,
        { senderFrame: { url: APP_URL }, sender: gone.sender },
        {
          sessionId: ULID,
        },
      ),
    ).resolves.toEqual({ ok: true, turnId: ULID });
    expect(gone.sent).toEqual([]);
  });

  it('session:stop and query:thread answer within the contract', async () => {
    const { db, invoke } = setup();
    const app = { senderFrame: { url: APP_URL } };
    await expect(invoke(turnChannels.stop, app, { turnId: ULID })).resolves.toEqual({
      stopped: true,
    });
    await expect(invoke(turnChannels.thread, app, ULID)).resolves.toBeNull();
    const session = createAskSession(db, QuestionTextSchema.parse('why?'));
    const { id } = z
      .object({ id: z.string() })
      .parse(db.prepare('SELECT id FROM messages WHERE session_id = ?').get(session.id));
    await expect(invoke(turnChannels.thread, app, session.id)).resolves.toEqual({
      messages: [{ id, role: 'user', text: 'why?', interrupted: false }],
      turn: { turnId: ULID, text: 'so far' },
    });
  });
});
