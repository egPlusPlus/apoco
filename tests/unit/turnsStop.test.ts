import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ClaudeResult, StreamedText } from '../../src/main/claude/claudeClient.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { createAskSession } from '../../src/main/sessions/sessionStore.js';
import { DraftRevisions } from '../../src/main/sessions/draftRevisions.js';
import { TurnRunner, type TutorClient } from '../../src/main/sessions/turns.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { QuestionTextSchema } from '../../src/shared/sessionIpc.js';
import { hanging, streamed } from './helpers/fakeAnthropic.js';
import {
  QUESTION,
  SENT,
  REPLY,
  NOTE,
  MessageRow,
  type Event,
  setup,
  until,
  send,
  stopTelemetry,
} from './helpers/turnSetup.js';

afterEach(stopTelemetry);

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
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
