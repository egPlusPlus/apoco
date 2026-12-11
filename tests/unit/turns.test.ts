import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AttachmentStore } from '../../src/main/attachments/attachmentStore.js';
import type {
  ClaudeClientDeps,
  ClaudeResult,
  StreamedText,
} from '../../src/main/claude/claudeClient.js';
import { TUTOR_SYSTEM } from '../../src/main/claude/agents.js';
import { ClientHolder } from '../../src/main/claude/clientHolder.js';
import { savePrompt } from '../../src/main/claude/promptVersions.js';
import { offlineFetch } from '../../src/main/claude/selectTransport.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import type { EventSink } from '../../src/main/ipcEvents.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import type { KeyGeneration } from '../../src/main/key/keyStore.js';
import { createAskSession } from '../../src/main/sessions/sessionStore.js';
import { DraftRevisions } from '../../src/main/sessions/draftRevisions.js';
import {
  addTutorMessage,
  addUserMessage,
  returnToDraft,
} from '../../src/main/sessions/messageStore.js';
import { routeNote } from '../../src/main/sessions/router.js';
import {
  TUTOR_MAX_INPUT_CHARS,
  TurnRunner,
  type TutorClient,
} from '../../src/main/sessions/turns.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { MAX_TURN_TEXT, QuestionTextSchema } from '../../src/shared/sessionIpc.js';
import {
  apiError,
  erroring,
  fakeTransport,
  invalidMessages,
  hanging,
  routed,
  streamed,
  type Respond,
} from './helpers/fakeAnthropic.js';

// Written from the chat-02 entry and architecture/index.html ("A text turn", "The composer",
// messages and agent_runs tables, IPC turn events). A fake transport stands in for Anthropic
// and the key is fake (AGENTS.md): nothing here reaches the network.

const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';
const QUESTION = 'QUESTION-why-does-cache-aside-go-stale';
const SENT = 'SENT-readers-see-old-values';
const REPLY = ['REPLY-what ', 'do you ', 'think?'];
/** What every tutor request ends with here: the router said answer (chat-03). */
const NOTE = { type: 'text', text: routeNote('answer') };

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

const MessageRow = z.object({
  id: z.string(),
  session_id: z.string(),
  role: z.enum(['user', 'tutor']),
  text: z.string(),
  content_json: z.string().nullable(),
  via: z.string(),
  interrupted: z.number(),
  agent_run_id: z.string().nullable(),
});
const RunRow = z.object({
  id: z.string(),
  agent: z.string(),
  session_id: z.string().nullable(),
  prompt_version: z.number(),
  stop_reason: z.string().nullable(),
  error: z.string().nullable(),
});

interface Event {
  readonly channel: string;
  readonly payload: Record<string, unknown>;
}

function fakeKey(): ApiKey {
  const key = ApiKey.parse(KEY);
  if (key === undefined) throw new Error('fixture key should parse');
  return key;
}

function setup(
  responses: Respond[],
  options: {
    key?: boolean;
    fetch?: ClaudeClientDeps['fetch'];
    /** Holds each key load until the test lets it finish. */
    gate?: Promise<void>;
    /** A 401 is for a key that has since been replaced. */
    staleKey?: boolean;
    /** Where image blocks come from, instead of the attachments folder. */
    imageBlock?: AttachmentStore['imageBlock'];
  } = {},
) {
  const db: Db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  // Every message is routed first (chat-03); here the router always says answer.
  const transport = fakeTransport(responses, { structured: routed('answer') });
  const deps: ClaudeClientDeps = {
    db,
    tracer: telemetry.tracer,
    fetch: options.fetch ?? transport.fetch,
    maxRetries: 0,
  };
  const logs: { msg: string; fields: unknown }[] = [];
  let loads = 0;
  const keys = {
    loadCurrent: async () => {
      loads += 1;
      await options.gate;
      return options.key === false ? undefined : { key: fakeKey(), generation: 1 as KeyGeneration };
    },
  };

  const events: Event[] = [];
  const sink: EventSink = {
    send(channel, payload) {
      events.push({ channel, payload: z.record(z.string(), z.unknown()).parse(payload) });
    },
  };
  const holder: ClientHolder = new ClientHolder(
    keys,
    deps,
    () => {
      turns.abortAll();
    },
    // As KeyStore answers: the 401 was for the saved key, unless the test says it is stale.
    () => Promise.resolve(options.staleKey !== true),
  );
  const drafts = new DraftRevisions();
  const attachments = new AttachmentStore(db, mkdtempSync(join(tmpdir(), 'apoco-turns-')));
  const turns: TurnRunner = new TurnRunner({
    db,
    tracer: telemetry.tracer,
    attachments:
      options.imageBlock === undefined ? attachments : { imageBlock: options.imageBlock },
    client: () => holder.get(),
    rejectedCurrentKey: (client) => holder.rejection(client),
    drafts,
    events: sink,
    log: {
      error: (msg, fields) => {
        logs.push({ msg: String(msg), fields });
      },
    },
  });
  const session = createAskSession(db, QuestionTextSchema.parse(QUESTION));
  const messages = () =>
    z
      .array(MessageRow)
      .parse(db.prepare('SELECT * FROM messages ORDER BY created_at, rowid').all());
  // The tutor's own rows. Each turn also records one router row (chat-03): tests/unit/router.test.ts.
  const runs = () =>
    z.array(RunRow).parse(db.prepare(`SELECT * FROM agent_runs WHERE agent = 'tutor'`).all());
  const routerRuns = () =>
    z.array(RunRow).parse(db.prepare(`SELECT * FROM agent_runs WHERE agent = 'router'`).all());
  const spans = () =>
    z
      .array(z.object({ name: z.string(), attributes: z.string(), status: z.string() }))
      .parse(db.prepare('SELECT name, attributes, status FROM spans').all());
  const of = (channel: string) => events.filter((e) => e.channel === channel);
  return {
    db,
    turns,
    attachments,
    holder,
    drafts,
    sink,
    events,
    of,
    session,
    seen: transport.seen,
    messages,
    runs,
    routerRuns,
    spans,
    logs,
    loads: () => loads,
  };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timed out waiting');
}

const send = (s: ReturnType<typeof setup>, text = SENT) =>
  s.turns.send({ sessionId: s.session.id, text, via: 'typed' });

describe('a turn that completes', () => {
  it('stores your message, streams the reply in order, stores it with content_json and one agent_runs row', async () => {
    const s = setup([streamed(['first'], { thinking: 'THINK-1' }), streamed(REPLY)]);
    // The first turn answers the question (chat-01 stored it; it is not stored again).
    expect(await s.turns.respond(s.session.id)).toMatchObject({ ok: true });
    await s.turns.settled();
    s.db.prepare('UPDATE sessions SET draft = ? WHERE id = ?').run('unsent', s.session.id);

    const started = await send(s);
    expect(started).toMatchObject({
      ok: true,
      message: { role: 'user', text: SENT, interrupted: false },
    });
    await s.turns.settled();

    const turnId = started.ok ? started.turnId : '';
    expect(s.of('turn:delta').filter((e) => e.payload['turnId'] === turnId)).toEqual(
      REPLY.map((text, seq) => ({
        channel: 'turn:delta',
        payload: { sessionId: s.session.id, turnId, seq, text },
      })),
    );
    const rows = s.messages();
    expect(rows.map((m) => [m.role, m.text, m.interrupted])).toEqual([
      ['user', QUESTION, 0],
      ['tutor', 'first', 0],
      ['user', SENT, 0],
      ['tutor', REPLY.join(''), 0],
    ]);
    const [, first, mine, reply] = rows;
    expect(JSON.parse(mine?.content_json ?? 'null')).toEqual([{ type: 'text', text: SENT }]);
    expect(mine?.via).toBe('typed');
    expect(JSON.parse(first?.content_json ?? 'null')).toEqual([
      { type: 'thinking', thinking: 'THINK-1', signature: 'SIG-fake' },
      { type: 'text', text: 'first', citations: null },
    ]);
    expect(JSON.parse(reply?.content_json ?? 'null')).toEqual([
      { type: 'text', text: REPLY.join(''), citations: null },
    ]);

    // Exactly one agent_runs row per turn, and each reply points at its own.
    const runs = s.runs();
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.agent === 'tutor' && r.session_id === s.session.id)).toBe(true);
    expect([first?.agent_run_id, reply?.agent_run_id].sort()).toEqual(runs.map((r) => r.id).sort());

    expect(s.of('turn:done').at(-1)?.payload).toEqual({
      sessionId: s.session.id,
      turnId,
      message: { id: reply?.id, role: 'tutor', text: REPLY.join(''), interrupted: false },
    });
    expect(s.of('turn:error')).toEqual([]);
    expect(s.db.prepare('SELECT draft FROM sessions WHERE id = ?').get(s.session.id)).toEqual({
      draft: '',
    });
  });

  it('sends the tutor rules and the whole thread, earlier replies replayed unchanged', async () => {
    const s = setup([streamed(['first'], { thinking: 'THINK-1' }), streamed(REPLY)]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    await send(s);
    await s.turns.settled();

    const [firstReq, secondReq] = s.seen;
    expect(firstReq?.body['messages']).toEqual([
      { role: 'user', content: [{ type: 'text', text: QUESTION }, NOTE] },
    ]);
    expect(secondReq?.body).toMatchObject({
      stream: true,
      output_config: { effort: 'medium' },
      messages: [
        { role: 'user', content: [{ type: 'text', text: QUESTION }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'THINK-1', signature: 'SIG-fake' },
            { type: 'text', text: 'first', citations: null },
          ],
        },
        // The note goes after your message and is not replayed: the earlier one is stored text.
        { role: 'user', content: [{ type: 'text', text: SENT }, NOTE] },
      ],
    });
    const system = String(secondReq?.body['system']);
    expect(system).toContain('one question at a time');
    expect(system.toLowerCase()).toContain('never give the answer');
    expect(system.toLowerCase()).toContain('multiple-choice');

    // agent_runs.prompt_version names the prompt_versions row holding exactly what was sent.
    const versions = z
      .array(z.object({ agent: z.string(), version: z.number(), system_text: z.string() }))
      .parse(
        s.db
          .prepare(`SELECT agent, version, system_text FROM prompt_versions WHERE agent = 'tutor'`)
          .all(),
      );
    expect(versions).toEqual([{ agent: 'tutor', version: 1, system_text: system }]);
    expect(s.runs().map((r) => r.prompt_version)).toEqual([1, 1]);
  });
});

/** The limits each claude.call span recorded, as the call handed them to the client. */
function callLimits(db: Db): { agent: unknown; maxTokens: unknown; maxInputChars: unknown }[] {
  return z
    .array(z.object({ attributes: z.string() }))
    .parse(db.prepare("SELECT attributes FROM spans WHERE name = 'claude.call'").all())
    .map((row) => z.record(z.string(), z.unknown()).parse(JSON.parse(row.attributes)))
    .map((a) => ({
      agent: a['claude.agent'],
      maxTokens: a['claude.max_tokens'],
      maxInputChars: a['claude.max_input_chars'],
    }));
}

// bug-022: pinned as literals, so a change to what one tutor call may cost is deliberate.
describe('what one tutor call may cost', () => {
  it('asks for at most 64,000 output tokens', async () => {
    const s = setup([streamed(['first'])]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    expect(s.seen[0]?.body['max_tokens']).toBe(64_000);
    expect(callLimits(s.db).filter((c) => c.agent === 'tutor')).toEqual([
      { agent: 'tutor', maxTokens: 64_000, maxInputChars: 33_554_432 },
    ]);
  });

  it('caps its input at the API’s 32 MiB request limit, so it refuses nothing the API takes', () => {
    expect(TUTOR_MAX_INPUT_CHARS).toBe(33_554_432);
  });
});

describe('an edited tutor prompt (agents-01)', () => {
  it('is what the next turn sends, and its agent_runs row records the new version', async () => {
    const s = setup([streamed(['first']), streamed(REPLY)]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const EDITED = 'EDITED-TUTOR-PROMPT ask one question at a time';
    expect(savePrompt(s.db, 'tutor', EDITED, 1)).toEqual({ ok: true, version: 2 });
    await send(s);
    await s.turns.settled();

    expect(s.seen.map((req) => req.body['system'])).toEqual([TUTOR_SYSTEM, EDITED]);
    expect(s.runs().map((r) => r.prompt_version)).toEqual([1, 2]);
  });
});

describe('Stop', () => {
  it('aborts mid-stream and keeps the partial reply marked interrupted', async () => {
    const s = setup([hanging(['Half ', 'a thought'])]);
    const started = await s.turns.respond(s.session.id);
    const turnId = started.ok ? started.turnId : '';
    await until(() => s.of('turn:delta').length === 2);
    expect(s.turns.active(s.session.id)).toEqual({ turnId, text: 'Half a thought', deltas: 2 });

    expect(s.turns.stop(s.session.id, turnId)).toBe(true);
    await s.turns.settled();

    const tutor = s.messages().filter((m) => m.role === 'tutor');
    expect(tutor).toHaveLength(1);
    expect(tutor[0]).toMatchObject({ text: 'Half a thought', interrupted: 1 });
    expect(JSON.parse(tutor[0]?.content_json ?? 'null')).toEqual([
      { type: 'text', text: 'Half a thought' },
    ]);
    const runs = s.runs();
    expect(runs).toEqual([
      expect.objectContaining({ error: 'APIUserAbortError', session_id: s.session.id }),
    ]);
    expect(tutor[0]?.agent_run_id).toBe(runs[0]?.id);
    expect(s.of('turn:done').map((e) => e.payload['message'])).toEqual([
      { id: tutor[0]?.id, role: 'tutor', text: 'Half a thought', interrupted: true },
    ]);
    expect(s.of('turn:error')).toEqual([]);
    expect(s.turns.active(s.session.id)).toBeNull();
    expect(s.turns.stop(s.session.id, turnId)).toBe(false);
  });

  it('before any text, stores an empty interrupted reply that the next request leaves out', async () => {
    let opened = false;
    const s = setup([
      hanging([], () => {
        opened = true;
      }),
      streamed(REPLY),
    ]);
    const started = await s.turns.respond(s.session.id);
    await until(() => opened);
    s.turns.stop(s.session.id, started.ok ? started.turnId : '');
    await s.turns.settled();
    expect(s.messages().at(-1)).toMatchObject({
      role: 'tutor',
      text: '',
      content_json: null,
      interrupted: 1,
    });

    await send(s);
    await s.turns.settled();
    expect(s.seen[1]?.body['messages']).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: QUESTION }, { type: 'text', text: SENT }, NOTE],
      },
    ]);
  });

  it('removing the key aborts the streaming turn, keeps its partial, and the next call reloads the key', async () => {
    const s = setup([hanging(['partial ']), streamed(REPLY)]);
    await s.turns.respond(s.session.id);
    await until(() => s.of('turn:delta').length === 1);
    expect(s.loads()).toBe(1);

    s.holder.forget();
    await s.turns.settled();
    expect(s.messages().at(-1)).toMatchObject({ text: 'partial ', interrupted: 1 });

    await send(s);
    await s.turns.settled();
    expect(s.loads()).toBe(2);
  });
});

describe('one turn at a time', () => {
  it('refuses a second message while a reply streams, and stores nothing for it', async () => {
    const s = setup([hanging(['…'])]);
    const first = await s.turns.respond(s.session.id);
    expect(await send(s)).toEqual({ ok: false, error: 'busy' });
    expect(await s.turns.respond(s.session.id)).toEqual({ ok: false, error: 'busy' });
    expect(s.messages().filter((m) => m.text === SENT)).toEqual([]);
    await until(() => s.of('turn:delta').length === 1);
    s.turns.stop(s.session.id, first.ok ? first.turnId : '');
    await s.turns.settled();
    expect(s.seen).toHaveLength(1);
  });

  it('refuses respond when the thread already ends with the tutor', async () => {
    const s = setup([streamed(REPLY)]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    expect(await s.turns.respond(s.session.id)).toEqual({ ok: false, error: 'answered' });
    expect(s.seen).toHaveLength(1);
  });

  it('refuses an unknown or closed session, and without a key, storing nothing', async () => {
    const s = setup([]);
    expect(
      await s.turns.send({ sessionId: '01J00000000000000000000000', text: 'x', via: 'typed' }),
    ).toEqual({ ok: false, error: 'closed' });
    s.db.prepare(`UPDATE sessions SET status = 'done'`).run();
    expect(await send(s)).toEqual({ ok: false, error: 'closed' });
    expect(s.messages()).toHaveLength(1);

    const n = setup([], { key: false });
    expect(await send(n)).toEqual({ ok: false, error: 'no-key' });
    expect(await n.turns.respond(n.session.id)).toEqual({ ok: false, error: 'no-key' });
    expect(n.messages()).toHaveLength(1);
    expect(n.runs()).toEqual([]);
  });
});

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

describe('privacy', () => {
  it('spans and logs hold ids and sizes, never the question, your message or the reply', async () => {
    const s = setup([streamed(REPLY), hanging(['REPLY-partial']), streamed(REPLY)]);
    await send(s);
    await s.turns.settled();
    const second = await send(s, `${SENT}-2`);
    await until(() => s.of('turn:delta').length === REPLY.length + 1);
    s.turns.stop(s.session.id, second.ok ? second.turnId : '');
    await s.turns.settled();
    s.db.exec(`CREATE TRIGGER no_tutor BEFORE INSERT ON messages WHEN NEW.role = 'tutor'
               BEGIN SELECT RAISE(ABORT, 'REPLY-in-error'); END;`);
    await send(s, `${SENT}-3`);
    await s.turns.settled();

    const turnSpans = s.spans().filter((x) => x.name === 'tutor.turn');
    expect(turnSpans).toHaveLength(3);
    expect(turnSpans.map((x) => JSON.parse(x.attributes) as Record<string, unknown>)).toEqual([
      expect.objectContaining({
        'turn.outcome': 'done',
        'turn.reply_chars': REPLY.join('').length,
      }),
      expect.objectContaining({ 'turn.outcome': 'interrupted' }),
      expect.anything(),
    ]);
    const stored = JSON.stringify({ spans: s.spans(), logs: s.logs, runs: s.runs() });
    for (const secret of ['QUESTION-', 'SENT-', 'REPLY-', 'THINK-', KEY]) {
      expect(stored).not.toContain(secret);
    }
  });
});

describe('review findings', () => {
  it('a whitespace-only partial is kept interrupted but never sent back as a text block', async () => {
    const s = setup([hanging([' ', '\n']), streamed(REPLY)]);
    const started = await s.turns.respond(s.session.id);
    await until(() => s.of('turn:delta').length === 2);
    s.turns.stop(s.session.id, started.ok ? started.turnId : '');
    await s.turns.settled();
    expect(s.messages().at(-1)).toMatchObject({
      role: 'tutor',
      text: ' \n',
      content_json: null,
      interrupted: 1,
    });

    // The fake transport refuses whitespace-only text blocks as the API does.
    await send(s);
    await s.turns.settled();
    expect(s.of('turn:error')).toEqual([]);
    expect(s.messages().at(-1)).toMatchObject({ role: 'tutor', text: REPLY.join('') });
  });

  it('a stop for another session, or an unknown turn, is refused and the reply goes on', async () => {
    const s = setup([hanging(['…'])]);
    const other = createAskSession(s.db, QuestionTextSchema.parse('other'));
    const started = await s.turns.respond(s.session.id);
    const turnId = started.ok ? started.turnId : '';
    await until(() => s.of('turn:delta').length === 1);
    expect(s.turns.stop(other.id, turnId)).toBe(false);
    expect(s.turns.stop(s.session.id, '01J00000000000000000000000')).toBe(false);
    expect(s.turns.active(s.session.id)?.turnId).toBe(turnId);
    expect(s.turns.stop(s.session.id, turnId)).toBe(true);
    await s.turns.settled();
  });

  it('removing the key while it loads: the send gets no-key and nothing is stored or sent', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const s = setup([streamed(REPLY)], { gate });
    const pending = send(s);
    s.holder.forget();
    open();
    expect(await pending).toEqual({ ok: false, error: 'no-key' });
    expect(s.messages()).toHaveLength(1);
    expect(s.seen).toEqual([]);
  });
});

describe('Stop racing the end of the reply', () => {
  function deferredClient() {
    let finish: (result: ClaudeResult<StreamedText>) => void = () => undefined;
    let deltas: ((text: string) => void) | undefined;
    const client: TutorClient = {
      // The router answers at once (chat-03); the tutor's stream is what these tests hold.
      structured: <S extends z.ZodType>(_meta: unknown, _input: unknown, schema: S) =>
        Promise.resolve({
          ok: true as const,
          value: schema.parse({ route: 'answer' }),
          runId: 'router-run',
        }),
      streamText: (_meta, _input, onText) => {
        deltas = onText;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    };
    return {
      client,
      /** The tutor's stream has started: the router ran first. */
      streaming: () => deltas !== undefined,
      delta: (text: string) => deltas?.(text),
      finish: (result: ClaudeResult<StreamedText>) => {
        finish(result);
      },
    };
  }

  function runner(client: TutorClient) {
    const db: Db = openDb(':memory:');
    migrate(db);
    telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
    const events: Event[] = [];
    const turns = new TurnRunner({
      db,
      tracer: telemetry.tracer,
      client: () => Promise.resolve(client),
      attachments: { imageBlock: () => null },
      rejectedCurrentKey: () => Promise.resolve(true),
      drafts: new DraftRevisions(),
      events: {
        send: (channel, payload) => {
          events.push({ channel, payload: z.record(z.string(), z.unknown()).parse(payload) });
        },
      },
      log: { error: () => undefined },
    });
    const session = createAskSession(db, QuestionTextSchema.parse(QUESTION));
    const runId = (): string => {
      db.prepare(
        `INSERT INTO agent_runs (id, agent, model, effort, session_id, prompt_version,
           input_tokens, output_tokens, cache_read, cache_write, stop_reason, error, latency_ms,
           created_at)
         VALUES ('01J000000000000000000000RN', 'tutor', 'claude-opus-5-5', 'medium', NULL, 1,
           0, 0, 0, 0, 'end_turn', NULL, 0, 0)`,
      ).run();
      return '01J000000000000000000000RN';
    };
    const last = () =>
      MessageRow.pick({ text: true, interrupted: true }).parse(
        db.prepare(`SELECT text, interrupted FROM messages ORDER BY rowid DESC LIMIT 1`).get(),
      );
    return { turns, session, events, runId, last };
  }

  const complete = (runId: string): ClaudeResult<StreamedText> => ({
    ok: true,
    runId,
    value: { text: 'all of it', content: [{ type: 'text', text: 'all of it', citations: null }] },
  });

  it('a stop accepted after the last delta marks the full reply interrupted', async () => {
    const fake = deferredClient();
    const r = runner(fake.client);
    const started = await r.turns.respond(r.session.id);
    const turnId = started.ok ? started.turnId : '';
    await until(fake.streaming);
    fake.delta('all of it');
    fake.finish(complete(r.runId()));
    // The call has returned but its continuation hasn't run: the stop is still accepted.
    expect(r.turns.stop(r.session.id, turnId)).toBe(true);
    await r.turns.settled();
    expect(r.last()).toEqual({ text: 'all of it', interrupted: 1 });
    expect(r.events.at(-1)?.payload['message']).toMatchObject({ interrupted: true });
  });

  it('once the reply is stored, stop answers false and the reply is complete', async () => {
    const fake = deferredClient();
    const r = runner(fake.client);
    const started = await r.turns.respond(r.session.id);
    const turnId = started.ok ? started.turnId : '';
    await until(fake.streaming);
    fake.finish(complete(r.runId()));
    await r.turns.settled();
    expect(r.turns.stop(r.session.id, turnId)).toBe(false);
    expect(r.last()).toEqual({ text: 'all of it', interrupted: 0 });
  });
});

describe('Stop between routing and the tutor (chat-03 review)', () => {
  it('a stop that lands after the router replies ends the turn without asking the tutor', async () => {
    let tutorCalls = 0;
    let stopAll: () => void = () => undefined;
    const client: TutorClient = {
      // The router answers, and Stop is pressed before its reply is acted on.
      structured: <S extends z.ZodType>(_meta: unknown, _input: unknown, schema: S) => {
        stopAll();
        return Promise.resolve({
          ok: true as const,
          value: schema.parse({ route: 'answer' }),
          runId: 'router-run',
        });
      },
      streamText: () => {
        tutorCalls += 1;
        return Promise.resolve({ ok: false, error: { kind: 'aborted' }, runId: 'tutor-run' });
      },
    };
    const db: Db = openDb(':memory:');
    migrate(db);
    telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
    const events: Event[] = [];
    const turns = new TurnRunner({
      db,
      tracer: telemetry.tracer,
      client: () => Promise.resolve(client),
      attachments: { imageBlock: () => null },
      rejectedCurrentKey: () => Promise.resolve(true),
      drafts: new DraftRevisions(),
      events: {
        send: (channel, payload) => {
          events.push({ channel, payload: z.record(z.string(), z.unknown()).parse(payload) });
        },
      },
      log: { error: () => undefined },
    });
    stopAll = () => {
      turns.abortAll();
    };
    const session = createAskSession(db, QuestionTextSchema.parse(QUESTION));
    expect(await turns.respond(session.id)).toMatchObject({ ok: true });
    await turns.settled();

    expect(tutorCalls).toBe(0);
    expect(
      db
        .prepare(
          `SELECT role, text, content_json, interrupted, agent_run_id FROM messages
                  ORDER BY rowid`,
        )
        .all(),
    ).toEqual([
      {
        role: 'user',
        text: QUESTION,
        content_json: JSON.stringify([{ type: 'text', text: QUESTION }]),
        interrupted: 0,
        agent_run_id: null,
      },
      { role: 'tutor', text: '', content_json: null, interrupted: 1, agent_run_id: null },
    ]);
    expect(events.map((e) => e.channel)).toEqual(['turn:done']);
    expect(events[0]?.payload['message']).toMatchObject({
      role: 'tutor',
      text: '',
      interrupted: true,
    });
  });
});

describe('images (chat-05)', () => {
  const Image = z.object({
    type: z.literal('image'),
    source: z.object({ type: z.literal('base64'), media_type: z.string(), data: z.string() }),
  });
  const UserTurn = z.object({
    role: z.literal('user'),
    content: z.array(z.looseObject({ type: z.string() })),
  });

  async function attach(s: ReturnType<typeof setup>, width = 3200, height = 1600) {
    const png = await sharp({ create: { width, height, channels: 3, background: 'teal' } })
      .png()
      .toBuffer();
    const r = await s.attachments.add(png);
    if (!r.ok) throw new Error(r.error);
    return r.image.id;
  }

  it('sends the image block before the text, resized, and replays it on later turns', async () => {
    const s = setup([streamed(['first']), streamed(['second']), streamed(['third'])]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const attachmentId = await attach(s);
    const started = await s.turns.send({
      sessionId: s.session.id,
      text: SENT,
      via: 'typed',
      attachmentId,
    });
    expect(started).toMatchObject({ ok: true, message: { text: SENT, attachmentId } });
    await s.turns.settled();
    await send(s, 'SENT-2');
    await s.turns.settled();

    for (const [i, request] of s.seen.slice(1).entries()) {
      const messages = z.array(z.unknown()).parse(request.body['messages']);
      const withImage = UserTurn.parse(messages[2]);
      // When it is the newest message, the route note follows it; replayed later, it doesn't.
      expect(withImage.content.map((b) => b.type)).toEqual(
        i === 0 ? ['image', 'text', 'text'] : ['image', 'text'],
      );
      if (i === 0) expect(withImage.content.at(-1)).toEqual(NOTE);
      const image = Image.parse(withImage.content[0]);
      expect(image.source.media_type).toBe('image/png');
      const meta = await sharp(Buffer.from(image.source.data, 'base64')).metadata();
      expect([meta.width, meta.height]).toEqual([1568, 784]);
    }
    expect(s.messages().map((m) => m.text)).toEqual([
      QUESTION,
      'first',
      SENT,
      'second',
      'SENT-2',
      'third',
    ]);
    const row = s.db
      .prepare('SELECT attachment_id, content_json FROM messages WHERE text = ?')
      .get(SENT);
    // content_json keeps the text only; the image is read from its file on each turn.
    expect(row).toEqual({
      attachment_id: attachmentId,
      content_json: JSON.stringify([{ type: 'text', text: SENT }]),
    });
  });

  it('refuses an attachment id that isn’t stored: nothing is stored or sent', async () => {
    const s = setup([streamed(['unused'])]);
    await expect(
      s.turns.send({
        sessionId: s.session.id,
        text: SENT,
        via: 'typed',
        attachmentId: '01J00000000000000000000000',
      }),
    ).rejects.toThrow();
    expect(s.messages().map((m) => m.text)).toEqual([QUESTION]);
    expect(s.seen).toEqual([]);
  });

  it('an image whose file is gone is left out; the text still goes', async () => {
    const s = setup([streamed(['first'])]);
    const attachmentId = await attach(s, 20, 20);
    s.db.prepare(`UPDATE messages SET attachment_id = ? WHERE role = 'user'`).run(attachmentId);
    const row = z
      .object({ path: z.string() })
      .parse(s.db.prepare('SELECT path FROM attachments').get());
    const dir = z.string().parse(Reflect.get(s.attachments, 'folder'));
    rmSync(join(dir, '..', row.path));
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const first = UserTurn.parse(z.array(z.unknown()).parse(s.seen[0]?.body['messages'])[0]);
    expect(first.content).toEqual([{ type: 'text', text: QUESTION }, NOTE]);
  });

  it('spans hold the attachment id, never its bytes', async () => {
    const s = setup([streamed(['first'])]);
    const attachmentId = await attach(s, 30, 30);
    await s.turns.send({ sessionId: s.session.id, text: SENT, via: 'typed', attachmentId });
    await s.turns.settled();
    const turn = s.spans().find((sp) => sp.name === 'tutor.turn');
    expect(JSON.parse(turn?.attributes ?? '{}')).toMatchObject({ 'turn.history_images': 1 });
    for (const sp of s.spans()) expect(sp.attributes).not.toMatch(/iVBORw0KGgo|base64/);
  });
});

describe('the fake API’s image rules', () => {
  const user = (content: unknown[]) => ({ messages: [{ role: 'user', content }] });
  const ok = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
  };
  it('accepts a base64 image of a supported type in a user turn, and nothing else', () => {
    expect(invalidMessages(user([ok, { type: 'text', text: 'hi' }]))).toBeUndefined();
    for (const bad of [
      { ...ok, source: { ...ok.source, media_type: 'image/svg+xml' } },
      { ...ok, source: { type: 'url', url: 'https://example.com/a.png' } },
      { ...ok, source: { ...ok.source, data: 'not base64!' } },
      { ...ok, extra: 1 },
    ])
      expect(invalidMessages(user([bad]))).toBe('messages: invalid image block');
    expect(
      invalidMessages({
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: [ok] },
        ],
      }),
    ).toBe('messages: invalid image block');
  });
});

describe('image replay limits (chat-05 review)', () => {
  const MB = 1024 * 1024;
  const Turn = z.object({
    role: z.string(),
    content: z.array(z.looseObject({ type: z.string(), text: z.unknown().optional() })),
  });

  /** n user messages, each with its own stored attachment row, answered by the tutor. */
  function thread(s: ReturnType<typeof setup>, n: number): string[] {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const id = `01J0000000000000000000000${'ABCDEFGHJK'.charAt(i)}`;
      s.db
        .prepare('INSERT INTO attachments (id, sha256, mime, path, bytes) VALUES (?, ?, ?, ?, ?)')
        .run(id, String(i).padStart(64, 'a'), 'image/png', `attachments/${String(i)}.png`, 1);
      const at = Date.now() + 10 + i * 2;
      s.db
        .prepare(
          `INSERT INTO messages (id, session_id, role, text, content_json, attachment_id, via, created_at)
           VALUES (?, ?, 'user', ?, ?, ?, 'typed', ?)`,
        )
        .run(
          `01J1000000000000000000000${'ABCDEFGHJK'.charAt(i)}`,
          s.session.id,
          `IMG-${String(i)}`,
          JSON.stringify([{ type: 'text', text: `IMG-${String(i)}` }]),
          id,
          at,
        );
      // The tutor's reply before each of yours, so turns alternate.
      s.db
        .prepare(
          `INSERT INTO messages (id, session_id, role, text, via, created_at)
           VALUES (?, ?, 'tutor', ?, 'typed', ?)`,
        )
        .run(`01J2000000000000000000000${'ABCDEFGHJK'.charAt(i)}`, s.session.id, 'ok', at - 1);
      ids.push(id);
    }
    return ids;
  }

  /** A block of `size` bytes of base64, as a 3.7 MB image would be. */
  const block = (size: number) => ({
    type: 'image' as const,
    source: {
      type: 'base64' as const,
      media_type: 'image/png' as const,
      data: 'A'.repeat(Math.floor(size / 4) * 4),
    },
  });

  it('sends only the last 3 images; earlier ones keep their text and a placeholder', async () => {
    const s = setup([streamed(['seen'])], { imageBlock: () => block(4.9 * MB) });
    thread(s, 7);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    expect(s.seen).toHaveLength(1);
    expect(s.of('turn:error').map((e) => e.payload['kind'])).toEqual([]);
    expect(s.messages().at(-1)?.text).toBe('seen');
    const body = s.seen[0]?.body ?? {};
    expect(JSON.stringify(body).length).toBeLessThan(32 * MB);
    const users = z
      .array(Turn)
      .parse(body['messages'])
      .filter((m) => m.role === 'user');
    const shapes = users.map((m) => m.content.map((b) => (b.type === 'text' ? b.text : b.type)));
    expect(shapes.slice(1)).toEqual([
      ['[image shared earlier]', 'IMG-0'],
      ['[image shared earlier]', 'IMG-1'],
      ['[image shared earlier]', 'IMG-2'],
      ['[image shared earlier]', 'IMG-3'],
      ['image', 'IMG-4'],
      ['image', 'IMG-5'],
      ['image', 'IMG-6', NOTE.text],
    ]);
    const turn = s.spans().find((sp) => sp.name === 'tutor.turn');
    expect(JSON.parse(turn?.attributes ?? '{}')).toMatchObject({
      'turn.history_images': 3,
      'turn.history_images_omitted': 4,
    });
  });

  it('keeps the images sent under 15 MB of base64, dropping the oldest first', async () => {
    const s = setup([streamed(['seen'])], { imageBlock: () => block(6 * MB) });
    thread(s, 3);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const users = z
      .array(Turn)
      .parse(s.seen[0]?.body['messages'])
      .filter((m) => m.role === 'user');
    expect(users.slice(1).map((m) => m.content[0]?.type === 'image')).toEqual([false, true, true]);
    const turn = s.spans().find((sp) => sp.name === 'tutor.turn');
    expect(JSON.parse(turn?.attributes ?? '{}')).toMatchObject({
      'turn.history_images': 2,
      'turn.history_images_omitted': 1,
    });
  });

  it('a 401 gives the message back with its image', async () => {
    const s = setup([apiError(401, 'authentication_error')]);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
      .png()
      .toBuffer();
    const added = await s.attachments.add(png);
    if (!added.ok) throw new Error(added.error);
    const attachmentId = added.image.id;
    await s.turns.send({ sessionId: s.session.id, text: SENT, via: 'typed', attachmentId });
    await s.turns.settled();
    expect(s.of('turn:error').map((e) => e.payload['unsent'])).toEqual([
      expect.objectContaining({ text: SENT, attachmentId }),
    ]);
  });
});

describe('the fake API’s size limits (chat-05 review)', () => {
  const image = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
  };
  it('refuses more than 100 images, or a body over 32 MB', () => {
    const user = (content: unknown[]) => ({ messages: [{ role: 'user', content }] });
    expect(
      invalidMessages(user([...Array<unknown>(100).fill(image), { type: 'text', text: 'q' }])),
    ).toBeUndefined();
    expect(invalidMessages(user(Array<unknown>(101).fill(image)))).toBe(
      'messages: too many images',
    );
    const big = { ...image, source: { ...image.source, data: 'A'.repeat(32 * 1024 * 1024) } };
    expect(invalidMessages(user([big]))).toBe('request: too large');
  });
});
