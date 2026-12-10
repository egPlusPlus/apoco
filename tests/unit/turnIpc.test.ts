import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import type { IpcLike, IpcListener, IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { createAskSession } from '../../src/main/sessions/sessionStore.js';
import { registerTurnIpc, type TurnIpcDeps } from '../../src/main/sessions/turnIpc.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { QuestionTextSchema, turnChannels } from '../../src/shared/sessionIpc.js';

// The turn channels behind the guard (architecture "IPC": session:send, session:stop), plus
// session:respond and query:thread. Only the app's window may call, with exactly the payload.
// Where turn events go is ipcEvents.test.ts's.

const APP_URL = 'app://apoco/';
const ULID = '01J00000000000000000000000';
const OTHER = '01J0000000000000000000000Z';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup() {
  const db: Db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const calls: string[] = [];
  const turns: TurnIpcDeps['turns'] = {
    send: (request) => {
      calls.push(`send:${request.text}`);
      return Promise.resolve({
        ok: true,
        turnId: ULID,
        message: { id: ULID, role: 'user', text: request.text, interrupted: false },
      });
    },
    respond: (sessionId) => {
      calls.push(`respond:${sessionId}`);
      return Promise.resolve({ ok: true, turnId: ULID });
    },
    stop: (sessionId, turnId) => {
      calls.push(`stop:${sessionId}:${turnId}`);
      return sessionId === ULID;
    },
    active: () => ({ turnId: ULID, text: 'so far', deltas: 2 }),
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
    [turnChannels.stop]: [{ sessionId: ULID, turnId: ULID }],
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
    [turnChannels.stop]: [
      [],
      [{ turnId: ULID }],
      [{ sessionId: ULID, turnId: 'x' }],
      [{ sessionId: ULID, turnId: ULID, extra: 1 }],
      [ULID],
    ],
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
      for (const url of ['https://evil.example/', 'app://apocox/', undefined]) {
        await expect(
          invoke(
            channel,
            { senderFrame: url === undefined ? null : { url } },
            ...(GOOD.get(channel) ?? []),
          ),
        ).rejects.toThrow('unknown sender');
      }
      expect(calls).toEqual([]);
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

  it('session:send passes the trimmed text', async () => {
    const { calls, invoke } = setup();
    const result = await invoke(
      turnChannels.send,
      { senderFrame: { url: APP_URL } },
      { sessionId: ULID, text: '  hi there \n', via: 'typed' },
    );
    expect(result).toMatchObject({ ok: true, turnId: ULID });
    expect(calls).toEqual(['send:hi there']);
  });

  it('session:stop passes both ids, and query:thread answers within the contract', async () => {
    const { db, calls, invoke } = setup();
    const app = { senderFrame: { url: APP_URL } };
    await expect(
      invoke(turnChannels.stop, app, { sessionId: ULID, turnId: ULID }),
    ).resolves.toEqual({ stopped: true });
    await expect(
      invoke(turnChannels.stop, app, { sessionId: OTHER, turnId: ULID }),
    ).resolves.toEqual({ stopped: false });
    expect(calls).toEqual([`stop:${ULID}:${ULID}`, `stop:${OTHER}:${ULID}`]);

    await expect(invoke(turnChannels.thread, app, ULID)).resolves.toBeNull();
    const session = createAskSession(db, QuestionTextSchema.parse('why?'));
    const { id } = z
      .object({ id: z.string() })
      .parse(db.prepare('SELECT id FROM messages WHERE session_id = ?').get(session.id));
    await expect(invoke(turnChannels.thread, app, session.id)).resolves.toEqual({
      messages: [{ id, role: 'user', text: 'why?', interrupted: false }],
      turn: { turnId: ULID, text: 'so far', deltas: 2 },
    });
  });
});
