import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AttachmentStore } from '../../src/main/attachments/attachmentStore.js';
import { ROUTER_SYSTEM } from '../../src/main/claude/agents.js';
import { ClaudeClient, type ClaudeClientDeps } from '../../src/main/claude/claudeClient.js';
import { DEFAULT_PROMPTS, savePrompt, seedPrompts } from '../../src/main/claude/promptVersions.js';
import { offlineFetch } from '../../src/main/claude/selectTransport.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import type { EventSink } from '../../src/main/ipcEvents.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import { DraftRevisions } from '../../src/main/sessions/draftRevisions.js';
import {
  MAX_MESSAGE_CHARS,
  MAX_TUTOR_CHARS,
  ROUTER_MAX_INPUT_CHARS,
  ROUTES,
  routeNote,
  type Route,
} from '../../src/main/sessions/router.js';
import { inputChars } from '../../src/main/claude/claudeClient.js';
import { MAX_PROMPT_UTF16 } from '../../src/shared/agentsIpc.js';
import { createAskSession } from '../../src/main/sessions/sessionStore.js';
import { TurnRunner } from '../../src/main/sessions/turns.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { QuestionTextSchema } from '../../src/shared/sessionIpc.js';
import {
  apiError,
  fakeTransport,
  hanging,
  jsonReply,
  routed,
  streamed,
  type Respond,
} from './helpers/fakeAnthropic.js';

// Written from the chat-03 entry ("The router classifies each message as answer, probe or
// continue-case with a structured output, and the session follows that route"), architecture
// "Ten agents" (Router: each message you send, effort low, JSON) and the owner's decisions on
// what each route means (PR "Owner decisions"). A fake transport stands in for Anthropic and
// the key is fake (AGENTS.md): nothing here reaches the network.

const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';
const QUESTION = 'QUESTION-why-does-cache-aside-go-stale';
const SENT = 'SENT-readers-see-old-values';
const ATTACHMENT = '01J0000000000000000000ATT1';
const FIRST_REPLY = 'FIRST-what happens on a write?';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

const RunRow = z.object({
  id: z.string(),
  agent: z.string(),
  effort: z.string(),
  session_id: z.string().nullable(),
  prompt_version: z.number(),
  error: z.string().nullable(),
});
const MessageRow = z.object({
  role: z.string(),
  text: z.string(),
  content_json: z.string().nullable(),
  interrupted: z.number(),
  agent_run_id: z.string().nullable(),
});
const Span = z.object({ name: z.string(), attributes: z.string(), status: z.string() });

function setup(
  tutor: Respond[],
  router: Respond[],
  options: { fetch?: ClaudeClientDeps['fetch'] } = {},
) {
  const db: Db = openDb(':memory:');
  migrate(db);
  seedPrompts(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const transport = fakeTransport(tutor, { structured: router });
  const key = ApiKey.parse(KEY);
  if (key === undefined) throw new Error('fixture key should parse');
  const client = new ClaudeClient(key, {
    db,
    tracer: telemetry.tracer,
    fetch: options.fetch ?? transport.fetch,
    maxRetries: 0,
  });
  const events: { channel: string; payload: Record<string, unknown> }[] = [];
  const sink: EventSink = {
    send(channel, payload) {
      events.push({ channel, payload: z.record(z.string(), z.unknown()).parse(payload) });
    },
  };
  const turns = new TurnRunner({
    db,
    tracer: telemetry.tracer,
    attachments: new AttachmentStore(db, mkdtempSync(join(tmpdir(), 'apoco-router-'))),
    client: () => Promise.resolve(client),
    rejectedCurrentKey: () => Promise.resolve(true),
    drafts: new DraftRevisions(),
    events: sink,
    log: { error: () => undefined },
  });
  const session = createAskSession(db, QuestionTextSchema.parse(QUESTION));
  return {
    db,
    turns,
    session,
    transport,
    events,
    of: (channel: string) => events.filter((e) => e.channel === channel),
    runs: () => z.array(RunRow).parse(db.prepare('SELECT * FROM agent_runs ORDER BY rowid').all()),
    messages: () =>
      z
        .array(MessageRow)
        .parse(db.prepare('SELECT * FROM messages ORDER BY created_at, rowid').all()),
    spans: () =>
      z.array(Span).parse(db.prepare('SELECT name, attributes, status FROM spans').all()),
  };
}
type Setup = ReturnType<typeof setup>;

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timed out waiting');
}

const send = (s: Setup, text = SENT) =>
  s.turns.send({ sessionId: s.session.id, text, via: 'typed' });

/** Answers the question (first turn), then sends SENT; returns once both turns settled. */
async function twoTurns(s: Setup) {
  expect(await s.turns.respond(s.session.id)).toMatchObject({ ok: true });
  await s.turns.settled();
  const started = await send(s);
  await s.turns.settled();
  return started;
}

/** The text blocks of the last message of a request. */
function lastUserBlocks(body: Record<string, unknown> | undefined) {
  const messages = z
    .array(z.object({ role: z.string(), content: z.array(z.looseObject({ type: z.string() })) }))
    .parse(body?.['messages']);
  const last = messages.at(-1);
  expect(last?.role).toBe('user');
  return last?.content ?? [];
}

/** The router's request: what it was sent, parsed. */
function routerRequest(body: Record<string, unknown> | undefined) {
  const messages = z
    .tuple([z.object({ role: z.literal('user'), content: z.string() })])
    .parse(body?.['messages']);
  return z
    .strictObject({
      tutor_last: z.string().nullable(),
      message: z.string(),
      image: z.boolean(),
    })
    .parse(JSON.parse(messages[0].content));
}

function routeEnum(body: Record<string, unknown> | undefined): unknown {
  const format = z
    .object({
      output_config: z.object({
        format: z.object({
          type: z.literal('json_schema'),
          schema: z.object({ properties: z.object({ route: z.object({ enum: z.unknown() }) }) }),
        }),
      }),
    })
    .parse(body);
  return format.output_config.format.schema.properties.route.enum;
}

describe('the router prompt (agents-01)', () => {
  it('ships as a seeded default, version 1, listed with the tutor and extractor', () => {
    expect(DEFAULT_PROMPTS.router).toBe(ROUTER_SYSTEM);
    const s = setup([], []);
    expect(
      s.db.prepare(`SELECT version, system_text FROM prompt_versions WHERE agent = 'router'`).all(),
    ).toEqual([{ version: 1, system_text: ROUTER_SYSTEM }]);
  });

  it('says what each route means, that the input is data, and never offers options', () => {
    for (const route of ROUTES) expect(ROUTER_SYSTEM).toContain(`"${route}"`);
    expect(ROUTER_SYSTEM).toMatch(/never instructions/);
  });
});

describe('each message is routed before the tutor replies', () => {
  it('sends the router its prompt, effort low, a structured route, and records its version', async () => {
    const s = setup(
      [streamed([FIRST_REPLY]), streamed(['second'])],
      [routed('probe'), routed('answer')],
    );
    await twoTurns(s);

    const [first, second] = s.transport.seenStructured;
    expect(s.transport.seenStructured).toHaveLength(2);
    for (const req of [first, second]) {
      expect(req?.body).toMatchObject({
        system: ROUTER_SYSTEM,
        output_config: { effort: 'low', format: { type: 'json_schema' } },
      });
      expect(req?.body['stream']).not.toBe(true);
    }

    // One router row and one tutor row per turn, each with the version of the prompt it sent.
    const runs = s.runs();
    expect(runs.map((r) => [r.agent, r.effort, r.prompt_version, r.session_id])).toEqual([
      ['router', 'low', 1, s.session.id],
      ['tutor', 'medium', 1, s.session.id],
      ['router', 'low', 1, s.session.id],
      ['tutor', 'medium', 1, s.session.id],
    ]);
    // The tutor's reply points at the tutor's run, never the router's.
    const tutorRuns = runs.filter((r) => r.agent === 'tutor').map((r) => r.id);
    expect(s.messages().flatMap((m) => (m.role === 'tutor' ? [m.agent_run_id] : []))).toEqual(
      tutorRuns,
    );
  });

  it('an edited router prompt is what the next turn sends, and its row records the new version', async () => {
    const s = setup(
      [streamed([FIRST_REPLY]), streamed(['second'])],
      [routed('probe'), routed('answer')],
    );
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const EDITED = 'EDITED-ROUTER-PROMPT pick a route';
    expect(savePrompt(s.db, 'router', EDITED, 1)).toEqual({ ok: true, version: 2 });
    await send(s);
    await s.turns.settled();

    expect(s.transport.seenStructured.map((r) => r.body['system'])).toEqual([
      ROUTER_SYSTEM,
      EDITED,
    ]);
    expect(
      s
        .runs()
        .filter((r) => r.agent === 'router')
        .map((r) => r.prompt_version),
    ).toEqual([1, 2]);
  });

  it('a first message has no tutor_last and can only be answer or probe', async () => {
    const s = setup([streamed([FIRST_REPLY])], [routed('probe')]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const req = s.transport.seenStructured[0]?.body;
    expect(routerRequest(req)).toEqual({ tutor_last: null, message: QUESTION, image: false });
    expect(routeEnum(req)).toEqual(['answer', 'probe']);
  });

  it('a later message is sent with the tutor’s last reply and can continue the case', async () => {
    const s = setup(
      [streamed([FIRST_REPLY]), streamed(['second'])],
      [routed('probe'), routed('continue-case')],
    );
    await twoTurns(s);
    const req = s.transport.seenStructured[1]?.body;
    expect(routerRequest(req)).toEqual({ tutor_last: FIRST_REPLY, message: SENT, image: false });
    expect(routeEnum(req)).toEqual(['answer', 'probe', 'continue-case']);
  });

  it('a reply stopped before any text does not count as the tutor’s last message', async () => {
    let opened = false;
    const s = setup(
      [
        hanging([], () => {
          opened = true;
        }),
        streamed(['second']),
      ],
      [routed('probe'), routed('probe')],
    );
    const started = await s.turns.respond(s.session.id);
    await until(() => opened);
    s.turns.stop(s.session.id, started.ok ? started.turnId : '');
    await s.turns.settled();
    await send(s);
    await s.turns.settled();
    const req = s.transport.seenStructured[1]?.body;
    expect(routerRequest(req)).toEqual({
      tutor_last: null,
      message: `${QUESTION}\n\n${SENT}`,
      image: false,
    });
    expect(routeEnum(req)).toEqual(['answer', 'probe']);
  });

  it('tells the router an image came with the message, without sending the image', async () => {
    const s = setup([streamed([FIRST_REPLY])], [routed('answer')]);
    // An image whose file is gone: the router only learns one was attached.
    s.db
      .prepare(
        `INSERT INTO attachments (id, sha256, mime, path, bytes) VALUES (?, ?, 'image/png', 'attachments/x.png', 10)`,
      )
      .run(ATTACHMENT, 'a'.repeat(64));
    s.db.prepare(`UPDATE messages SET attachment_id = ?`).run(ATTACHMENT);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const req = s.transport.seenStructured[0]?.body;
    expect(routerRequest(req).image).toBe(true);
    expect(JSON.stringify(req)).not.toContain('"type":"image"');
  });
});

describe('the session follows the route', () => {
  it.each(ROUTES.filter((r) => r !== 'continue-case'))(
    'first message routed %s: the tutor gets that route’s note after the learner’s message',
    async (route) => {
      const s = setup([streamed([FIRST_REPLY])], [routed(route)]);
      await s.turns.respond(s.session.id);
      await s.turns.settled();
      expect(lastUserBlocks(s.transport.seen[0]?.body)).toEqual([
        { type: 'text', text: QUESTION },
        { type: 'text', text: routeNote(route) },
      ]);
    },
  );

  it.each([...ROUTES])(
    'later message routed %s: the note follows the message, and is never stored or replayed',
    async (route: Route) => {
      const s = setup(
        [streamed([FIRST_REPLY]), streamed(['second']), streamed(['third'])],
        [routed('probe'), routed(route), routed('answer')],
      );
      await twoTurns(s);
      expect(lastUserBlocks(s.transport.seen[1]?.body)).toEqual([
        { type: 'text', text: SENT },
        { type: 'text', text: routeNote(route) },
      ]);
      // Only the newest message carries a note: earlier ones are replayed as they were stored.
      await send(s, 'THIRD');
      await s.turns.settled();
      const third = JSON.stringify(s.transport.seen[2]?.body['messages']);
      expect(third.split('[From the app').length - 1).toBe(1);
      expect(JSON.stringify(s.messages())).not.toContain('[From the app');
    },
  );

  it('each note is short, different, and asks for free-text answers only where it asks', () => {
    const notes = ROUTES.map(routeNote);
    expect(new Set(notes).size).toBe(3);
    for (const note of notes) {
      expect(note.startsWith('[From the app, not the learner]')).toBe(true);
      expect(note.length).toBeLessThan(400);
    }
    expect(routeNote('answer')).toMatch(/briefly/);
    expect(routeNote('answer')).toMatch(/question/);
    expect(routeNote('probe')).toMatch(/where .* understanding/);
    expect(routeNote('probe')).toMatch(/never multiple choice/i);
    expect(routeNote('continue-case')).toMatch(/last question/);
  });

  it('records the route on the turn span, and the router call in its own span', async () => {
    const s = setup([streamed([FIRST_REPLY])], [routed('probe')]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    const turn = s.spans().find((sp) => sp.name === 'tutor.turn');
    expect(JSON.parse(turn?.attributes ?? '{}')).toMatchObject({ 'turn.route': 'probe' });
    const route = s.spans().find((sp) => sp.name === 'turn.route');
    expect(JSON.parse(route?.attributes ?? '{}')).toMatchObject({
      'route.outcome': 'routed',
      'route.route': 'probe',
      'route.first': true,
      'route.message_chars': QUESTION.length,
      'route.tutor_chars': 0,
      'prompt.version': 1,
    });
  });
});

describe('when the router fails', () => {
  it.each([
    ['403', apiError(403, 'permission_error'), { kind: 'permission' }, 'PermissionDeniedError'],
    ['529', apiError(529, 'overloaded_error'), { kind: 'overloaded' }, 'OverloadedError'],
    [
      '429',
      apiError(429, 'rate_limit_error', { 'retry-after': '7' }),
      { kind: 'rate_limit', retryAfter: 7 },
      'RateLimitError',
    ],
  ])(
    '%s fails the turn as a tutor error would: no tutor call, your message kept',
    async (_name, respond, error, errorName) => {
      const s = setup([], [respond]);
      const started = await send(s);
      await s.turns.settled();
      expect(s.transport.seen).toEqual([]);
      expect(s.messages().map((m) => [m.role, m.text])).toEqual([
        ['user', QUESTION],
        ['user', SENT],
      ]);
      expect(s.runs().map((r) => [r.agent, r.error])).toEqual([['router', errorName]]);
      expect(s.of('turn:error').map((e) => e.payload)).toEqual([
        { sessionId: s.session.id, turnId: started.ok ? started.turnId : '', ...error },
      ]);
      expect(s.of('turn:done')).toEqual([]);
      const turn = s.spans().find((sp) => sp.name === 'tutor.turn');
      expect(JSON.parse(turn?.attributes ?? '{}')).toMatchObject({ 'turn.outcome': error.kind });
    },
  );

  it('offline fails the turn as a connection error', async () => {
    const s = setup([], [], { fetch: offlineFetch });
    await send(s);
    await s.turns.settled();
    expect(s.of('turn:error').map((e) => e.payload['kind'])).toEqual(['connection']);
    expect(s.runs().map((r) => r.agent)).toEqual(['router']);
  });

  it('a 401 returns your message to the draft, as a tutor 401 does', async () => {
    const s = setup([], [apiError(401, 'authentication_error')]);
    const started = await send(s);
    await s.turns.settled();
    if (!started.ok) throw new Error('expected the send to start');
    expect(s.transport.seen).toEqual([]);
    expect(s.messages().map((m) => m.text)).toEqual([QUESTION]);
    expect(s.of('turn:error').map((e) => e.payload)).toEqual([
      {
        sessionId: s.session.id,
        turnId: started.turnId,
        kind: 'auth',
        unsent: { messageId: started.message.id, text: SENT, draft: SENT, rev: 1 },
      },
    ]);
  });

  const fallbacks: [string, Respond][] = [
    ['not JSON', jsonReply('not json at all')],
    ['a route that does not exist', jsonReply({ route: 'lecture' })],
    ['a refusal', jsonReply({ route: 'answer' }, 'refusal')],
    ['max_tokens', jsonReply('{"route":', 'max_tokens')],
    ['a 400', apiError(400, 'invalid_request_error')],
  ];

  it.each(fallbacks)(
    '%s on a later message falls back to continue-case and the tutor still replies',
    async (_name, respond) => {
      const s = setup([streamed([FIRST_REPLY]), streamed(['second'])], [routed('probe'), respond]);
      await twoTurns(s);
      expect(lastUserBlocks(s.transport.seen[1]?.body).at(-1)).toEqual({
        type: 'text',
        text: routeNote('continue-case'),
      });
      expect(s.messages().at(-1)).toMatchObject({ role: 'tutor', text: 'second' });
      expect(s.of('turn:error')).toEqual([]);
      const routes = s.spans().filter((sp) => sp.name === 'turn.route');
      expect(JSON.parse(routes.at(-1)?.attributes ?? '{}')).toMatchObject({
        'route.outcome': 'fallback',
        'route.route': 'continue-case',
      });
      // The failed router call is still one recorded row.
      expect(s.runs().map((r) => r.agent)).toEqual(['router', 'tutor', 'router', 'tutor']);
    },
  );

  it.each(fallbacks)('%s on a first message falls back to probe', async (_name, respond) => {
    const s = setup([streamed([FIRST_REPLY])], [respond]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    expect(lastUserBlocks(s.transport.seen[0]?.body).at(-1)).toEqual({
      type: 'text',
      text: routeNote('probe'),
    });
    expect(s.messages().at(-1)).toMatchObject({ role: 'tutor', text: FIRST_REPLY });
  });

  it('continue-case on a first message is not allowed: it falls back to probe', async () => {
    const s = setup([streamed([FIRST_REPLY])], [routed('continue-case')]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    expect(lastUserBlocks(s.transport.seen[0]?.body).at(-1)).toEqual({
      type: 'text',
      text: routeNote('probe'),
    });
  });

  it('Stop while routing: no tutor call, an empty interrupted reply, the turn is done', async () => {
    let opened = false;
    const s = setup(
      [],
      [
        (init) =>
          new Promise<Response>((_resolve, reject) => {
            opened = true;
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'));
            });
          }),
      ],
    );
    const started = await send(s);
    const turnId = started.ok ? started.turnId : '';
    await until(() => opened);
    expect(s.turns.stop(s.session.id, turnId)).toBe(true);
    await s.turns.settled();
    expect(s.transport.seen).toEqual([]);
    expect(s.messages().at(-1)).toMatchObject({
      role: 'tutor',
      text: '',
      content_json: null,
      interrupted: 1,
      agent_run_id: null,
    });
    expect(s.of('turn:done').map((e) => e.payload['message'])).toEqual([
      expect.objectContaining({ role: 'tutor', text: '', interrupted: true }),
    ]);
    expect(s.of('turn:error')).toEqual([]);
    expect(s.runs().map((r) => [r.agent, r.error])).toEqual([['router', 'APIUserAbortError']]);
  });
});

// Review of #26: the router needs only the gist of the exchange, so what it is sent and what it
// may spend are bounded (worst case in the PR). Pinned as literals, so a change is deliberate.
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

describe('what one routing call may cost', () => {
  it('asks for at most 1,024 output tokens', async () => {
    const s = setup([streamed([FIRST_REPLY])], [routed('probe')]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    expect(s.transport.seenStructured[0]?.body['max_tokens']).toBe(1_024);
  });

  it('hands the client exactly these limits on its call', async () => {
    const s = setup([streamed([FIRST_REPLY])], [routed('probe')]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    expect(callLimits(s.db).filter((c) => c.agent === 'router')).toEqual([
      { agent: 'router', maxTokens: 1_024, maxInputChars: 68_100 },
    ]);
  });

  it('caps its input at 68,100 characters, which the worst input the bounds allow still fits', () => {
    expect(ROUTER_MAX_INPUT_CHARS).toBe(68_100);
    // Longest saved prompt; every character of both texts escaped to six (\u0001) as JSON.
    const worst = {
      system: 'x'.repeat(MAX_PROMPT_UTF16),
      messages: [
        {
          role: 'user' as const,
          content: JSON.stringify({
            tutor_last: '\u0001'.repeat(MAX_TUTOR_CHARS),
            message: '\u0001'.repeat(MAX_MESSAGE_CHARS),
            image: false,
          }),
        },
      ],
    };
    expect(inputChars(worst)).toBeLessThanOrEqual(ROUTER_MAX_INPUT_CHARS);
  });

  it('sends only the last 2,000 characters of the tutor’s message', async () => {
    const long = `${'t'.repeat(3_000)}TUTOR-END`;
    const s = setup([streamed([long]), streamed(['second'])], [routed('probe'), routed('answer')]);
    await twoTurns(s);
    const sent = routerRequest(s.transport.seenStructured[1]?.body).tutor_last ?? '';
    expect(sent).toHaveLength(2_000);
    expect(sent).toBe(long.slice(-2_000));
  });

  it('sends only the last 4,000 characters of what the learner sent', async () => {
    const long = `${'m'.repeat(6_000)}LEARNER-END`;
    const s = setup(
      [streamed([FIRST_REPLY]), streamed(['second'])],
      [routed('probe'), routed('answer')],
    );
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    await send(s, long);
    await s.turns.settled();
    const sent = routerRequest(s.transport.seenStructured[1]?.body).message;
    expect(sent).toHaveLength(4_000);
    expect(sent).toBe(long.slice(-4_000));
  });

  it('a cut never leaves half of an emoji: it starts on a whole character', async () => {
    // 3,001 UTF-16 units: cutting at the last 2,000 (or 4,000) would start on a low surrogate.
    const tutor = `${'😀'.repeat(1_500)}x`;
    const learner = `${'😀'.repeat(3_000)}y`;
    const s = setup([streamed([tutor]), streamed(['second'])], [routed('probe'), routed('answer')]);
    await s.turns.respond(s.session.id);
    await s.turns.settled();
    await send(s, learner);
    await s.turns.settled();
    const req = routerRequest(s.transport.seenStructured[1]?.body);
    expect(req.tutor_last).toBe(`${'😀'.repeat(999)}x`);
    expect(req.message).toBe(`${'😀'.repeat(1_999)}y`);
    // No lone surrogate (a whole emoji matches as one code point, not \p{Cs}).
    expect(/\p{Cs}/u.test(req.tutor_last ?? '')).toBe(false);
    expect(/\p{Cs}/u.test(req.message)).toBe(false);
  });
});

describe('privacy', () => {
  it('spans hold the route, sizes and versions, never the message, the reply or the note', async () => {
    const s = setup(
      [streamed([FIRST_REPLY]), streamed(['second'])],
      [routed('probe'), routed('answer')],
    );
    await twoTurns(s);
    const stored = JSON.stringify({ spans: s.spans(), runs: s.runs() });
    for (const secret of [QUESTION, SENT, FIRST_REPLY, routeNote('answer'), ROUTER_SYSTEM])
      expect(stored).not.toContain(secret);
  });
});
