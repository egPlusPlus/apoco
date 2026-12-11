import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TUTOR_SYSTEM } from '../../src/main/claude/agents.js';
import { savePrompt } from '../../src/main/claude/promptVersions.js';
import { hanging, streamed } from './helpers/fakeAnthropic.js';
import {
  KEY,
  QUESTION,
  SENT,
  REPLY,
  NOTE,
  setup,
  until,
  send,
  stopTelemetry,
} from './helpers/turnSetup.js';

afterEach(stopTelemetry);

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
