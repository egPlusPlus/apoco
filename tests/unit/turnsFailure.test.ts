import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { offlineFetch } from '../../src/main/claude/selectTransport.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { createAskSession } from '../../src/main/sessions/sessionStore.js';
import {
  addTutorMessage,
  addUserMessage,
  returnToDraft,
} from '../../src/main/sessions/messageStore.js';
import { MAX_TURN_TEXT, QuestionTextSchema } from '../../src/shared/sessionIpc.js';
import { apiError, erroring, fakeTransport, routed, streamed } from './helpers/fakeAnthropic.js';
import { QUESTION, SENT, REPLY, NOTE, setup, send, stopTelemetry } from './helpers/turnSetup.js';

afterEach(stopTelemetry);

describe('a turn that fails', () => {
  it.each([
    ['403', apiError(403, 'permission_error'), { kind: 'permission' }],
    ['529', apiError(529, 'overloaded_error'), { kind: 'overloaded' }],
    [
      '429',
      apiError(429, 'rate_limit_error', { 'retry-after': '7' }),
      { kind: 'rate_limit', retryAfter: 7 },
    ],
    ['mid-stream overload', erroring('overloaded_error'), { kind: 'overloaded' }],
  ])(
    '%s: keeps your message, stores no reply, one agent_runs row, says why',
    async (_name, respond, error) => {
      const s = setup([respond]);
      const started = await send(s);
      await s.turns.settled();
      expect(s.messages().map((m) => [m.role, m.text])).toEqual([
        ['user', QUESTION],
        ['user', SENT],
      ]);
      expect(s.runs()).toHaveLength(1);
      expect(s.of('turn:error').map((e) => e.payload)).toEqual([
        { sessionId: s.session.id, turnId: started.ok ? started.turnId : '', ...error },
      ]);
      expect(s.of('turn:done')).toEqual([]);
    },
  );

  it('offline is a connection error; a retry answers the same thread without a new message', async () => {
    const replies = [streamed(REPLY)];
    const transport = fakeTransport(replies, { structured: routed('answer') });
    let offline = true;
    const s = setup([], {
      fetch: (input, init) => (offline ? offlineFetch(input, init) : transport.fetch(input, init)),
    });
    await send(s);
    await s.turns.settled();
    expect(s.of('turn:error').map((e) => e.payload['kind'])).toEqual(['connection']);

    offline = false;
    expect(await s.turns.respond(s.session.id)).toMatchObject({ ok: true });
    await s.turns.settled();
    expect(s.messages().map((m) => m.role)).toEqual(['user', 'user', 'tutor']);
    expect(transport.seen[0]?.body['messages']).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: QUESTION }, { type: 'text', text: SENT }, NOTE],
      },
    ]);
  });

  it('a reply that cannot be stored is reported as failed and logged by name only', async () => {
    const s = setup([streamed(REPLY)]);
    s.db.exec(`CREATE TRIGGER no_tutor BEFORE INSERT ON messages WHEN NEW.role = 'tutor'
               BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    await send(s);
    await s.turns.settled();
    expect(s.of('turn:error').map((e) => e.payload['kind'])).toEqual(['failed']);
    expect(s.logs.map((l) => l.msg)).toEqual(['turn.failed']);
    expect(s.turns.active(s.session.id)).toBeNull();
  });
});

// key-04: "A 401 mid-session flips the state to invalid: the turn you were sending stays as a
// draft" (architecture "The Claude API key"). The 401 itself still costs one agent_runs row.

describe('a 401 on a message you sent', () => {
  const draftOf = (s: ReturnType<typeof setup>) =>
    z
      .object({ draft: z.string() })
      .parse(s.db.prepare('SELECT draft FROM sessions WHERE id = ?').get(s.session.id)).draft;

  it('takes the message out of the thread and puts it back as the session draft', async () => {
    const s = setup([apiError(401, 'authentication_error'), streamed(REPLY)]);
    const started = await send(s);
    await s.turns.settled();
    if (!started.ok) throw new Error('expected the send to start');

    expect(s.messages().map((m) => [m.role, m.text])).toEqual([['user', QUESTION]]);
    expect(draftOf(s)).toBe(SENT);
    expect(s.runs()).toEqual([
      expect.objectContaining({
        agent: 'tutor',
        session_id: s.session.id,
        error: 'AuthenticationError',
      }),
    ]);
    expect(s.of('turn:error').map((e) => e.payload)).toEqual([
      {
        sessionId: s.session.id,
        turnId: started.turnId,
        kind: 'auth',
        unsent: { messageId: started.message.id, text: SENT, draft: SENT, rev: 1 },
      },
    ]);
    expect(s.of('turn:done')).toEqual([]);
    const turn = s.spans().find((sp) => sp.name === 'tutor.turn');
    expect(JSON.parse(turn?.attributes ?? '{}')).toMatchObject({
      'turn.outcome': 'auth',
      'turn.unsent_restored': true,
    });

    // Sent again once a key works, it is in the thread once and the tutor sees it once.
    const again = await send(s);
    await s.turns.settled();
    expect(again).toMatchObject({ ok: true });
    expect(s.messages().map((m) => [m.role, m.text])).toEqual([
      ['user', QUESTION],
      ['user', SENT],
      ['tutor', REPLY.join('')],
    ]);
    expect(draftOf(s)).toBe('');
    expect(s.seen.at(-1)?.body['messages']).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: QUESTION }, { type: 'text', text: SENT }, NOTE],
      },
    ]);
    expect(s.runs()).toHaveLength(2);
  });

  it('keeps text typed while it was sending, after the returned message', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const s = setup([
      async (init) => {
        await held;
        return apiError(401, 'authentication_error')(init);
      },
    ]);
    await send(s);
    s.db.prepare('UPDATE sessions SET draft = ? WHERE id = ?').run('TYPED-later', s.session.id);
    release();
    await s.turns.settled();
    expect(draftOf(s)).toBe(`${SENT}\n\nTYPED-later`);
    expect(s.of('turn:error').map((e) => e.payload['unsent'])).toEqual([
      expect.objectContaining({ draft: `${SENT}\n\nTYPED-later` }),
    ]);
  });

  it('on the first reply to a question keeps the question: it is the session itself', async () => {
    const s = setup([apiError(401, 'authentication_error')]);
    const started = await s.turns.respond(s.session.id);
    await s.turns.settled();
    expect(s.messages().map((m) => [m.role, m.text])).toEqual([['user', QUESTION]]);
    expect(draftOf(s)).toBe('');
    expect(s.of('turn:error').map((e) => e.payload)).toEqual([
      { sessionId: s.session.id, turnId: started.ok ? started.turnId : '', kind: 'auth' },
    ]);
    expect(s.runs()).toHaveLength(1);
  });

  it('other failures still keep your message in the thread', async () => {
    const s = setup([apiError(403, 'permission_error')]);
    await send(s);
    await s.turns.settled();
    expect(s.messages().map((m) => m.text)).toEqual([QUESTION, SENT]);
    expect(draftOf(s)).toBe('');
  });

  it('bumps the draft revision, so a save typed before the restore is superseded', async () => {
    const s = setup([apiError(401, 'authentication_error')]);
    expect(s.drafts.current(s.session.id)).toBe(0);
    await send(s);
    await s.turns.settled();
    expect(s.drafts.current(s.session.id)).toBe(1);
    expect(s.drafts.superseded(s.session.id, 0)).toBe(true);
    expect(s.drafts.superseded(s.session.id, undefined)).toBe(true);
    expect(s.drafts.superseded(s.session.id, 1)).toBe(false);
  });

  it('a 401 in a session closed while it was sending keeps the message there', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const s = setup([
      async (init) => {
        await held;
        return apiError(401, 'authentication_error')(init);
      },
    ]);
    const started = await send(s);
    s.db.prepare(`UPDATE sessions SET status = 'done' WHERE id = ?`).run(s.session.id);
    release();
    await s.turns.settled();
    expect(s.messages().map((m) => m.text)).toEqual([QUESTION, SENT]);
    expect(draftOf(s)).toBe('');
    expect(s.drafts.current(s.session.id)).toBe(0);
    expect(s.of('turn:error').map((e) => e.payload)).toEqual([
      { sessionId: s.session.id, turnId: started.ok ? started.turnId : '', kind: 'auth' },
    ]);
  });

  it('a 401 for a key since replaced keeps the message, like any other failure', async () => {
    const s = setup([apiError(401, 'authentication_error')], { staleKey: true });
    const started = await send(s);
    await s.turns.settled();
    expect(s.messages().map((m) => m.text)).toEqual([QUESTION, SENT]);
    expect(draftOf(s)).toBe('');
    expect(s.drafts.current(s.session.id)).toBe(0);
    expect(s.of('turn:error').map((e) => e.payload)).toEqual([
      { sessionId: s.session.id, turnId: started.ok ? started.turnId : '', kind: 'auth' },
    ]);
  });

  it('if returning the message fails, it stays in the thread and the turn still says auth', async () => {
    const s = setup([apiError(401, 'authentication_error')]);
    s.db.exec(`CREATE TRIGGER no_delete BEFORE DELETE ON messages BEGIN
                 SELECT RAISE(ABORT, 'forced'); END`);
    await send(s);
    await s.turns.settled();
    expect(s.messages().map((m) => m.text)).toEqual([QUESTION, SENT]);
    expect(draftOf(s)).toBe('');
    expect(s.of('turn:error').map((e) => [e.payload['kind'], e.payload['unsent']])).toEqual([
      ['auth', undefined],
    ]);
    expect(s.logs).toEqual([
      expect.objectContaining({
        msg: 'turn.unsend_failed',
        fields: expect.objectContaining({ error: 'SqliteError' }) as unknown,
      }),
    ]);
    expect(JSON.stringify(s.logs)).not.toContain(SENT);
  });

  it('a full-length message with text typed after it is cut to the limit, still as auth', async () => {
    const long = 'L'.repeat(MAX_TURN_TEXT);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const s = setup([
      async (init) => {
        await held;
        return apiError(401, 'authentication_error')(init);
      },
    ]);
    await send(s, long);
    s.db.prepare('UPDATE sessions SET draft = ? WHERE id = ?').run('TYPED', s.session.id);
    release();
    await s.turns.settled();
    expect(draftOf(s)).toBe(long);
    const [error] = s.of('turn:error').map((e) => e.payload);
    expect(error?.['kind']).toBe('auth');
    expect(z.object({ draft: z.string() }).parse(error?.['unsent']).draft).toHaveLength(
      MAX_TURN_TEXT,
    );
  });
});

// The guards inside returnToDraft, each of which keeps the message where it is.

describe('returnToDraft', () => {
  function stored() {
    const db: Db = openDb(':memory:');
    migrate(db);
    const session = createAskSession(db, QuestionTextSchema.parse(QUESTION));
    const sent = addUserMessage(db, session.id, SENT, 'typed');
    if (sent === null) throw new Error('expected the message to store');
    const texts = () =>
      z
        .array(z.object({ text: z.string() }))
        .parse(db.prepare('SELECT text FROM messages ORDER BY created_at, rowid').all())
        .map((r) => r.text);
    const draft = () =>
      z
        .object({ draft: z.string() })
        .parse(db.prepare('SELECT draft FROM sessions WHERE id = ?').get(session.id)).draft;
    return { db, session, sent, texts, draft };
  }

  it('returns the message when it is still the last one in an open session', () => {
    const r = stored();
    expect(returnToDraft(r.db, r.session.id, r.sent.id)).toBe(SENT);
    expect(r.texts()).toEqual([QUESTION]);
    expect(r.draft()).toBe(SENT);
  });

  it('leaves it when something came after it', () => {
    const r = stored();
    addTutorMessage(r.db, {
      sessionId: r.session.id,
      text: 'later',
      content: null,
      interrupted: false,
      agentRunId: null,
    });
    expect(returnToDraft(r.db, r.session.id, r.sent.id)).toBeNull();
    expect(r.texts()).toEqual([QUESTION, SENT, 'later']);
    expect(r.draft()).toBe('');
  });

  it('leaves it when another message of yours came after it', () => {
    const r = stored();
    addUserMessage(r.db, r.session.id, 'NEXT', 'typed', Date.now() + 1);
    expect(returnToDraft(r.db, r.session.id, r.sent.id)).toBeNull();
    expect(r.texts()).toEqual([QUESTION, SENT, 'NEXT']);
    expect(r.draft()).toBe('');
  });

  it('leaves it when the session is no longer open', () => {
    const r = stored();
    r.db.prepare(`UPDATE sessions SET status = 'done' WHERE id = ?`).run(r.session.id);
    expect(returnToDraft(r.db, r.session.id, r.sent.id)).toBeNull();
    expect(r.texts()).toEqual([QUESTION, SENT]);
    expect(r.draft()).toBe('');
  });
});
