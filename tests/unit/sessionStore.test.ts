import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import {
  createAskSession,
  getSession,
  listOpenQuestions,
  saveDraft,
} from '../../src/main/sessions/sessionStore.js';
import { QuestionTextSchema } from '../../src/shared/sessionIpc.js';

// Written from the chat-01 entry and architecture/index.html (sessions, messages).
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const T0 = 1_760_000_000_000;

const open: Db[] = [];
afterEach(() => {
  for (const db of open.splice(0)) if (db.open) db.close();
});

function fresh(): { db: Db; file: string } {
  const file = join(mkdtempSync(join(tmpdir(), 'apoco-sessions-')), 'tutor.db');
  const db = openDb(file);
  migrate(db);
  open.push(db);
  return { db, file };
}

function reopen(file: string): Db {
  const db = openDb(file);
  migrate(db);
  open.push(db);
  return db;
}

const q = (text: string) => QuestionTextSchema.parse(text);

const SessionRow = z.strictObject({
  id: z.string(),
  kind: z.string(),
  course_id: z.null(),
  case_id: z.null(),
  origin_text: z.string(),
  origin_attachment_id: z.null(),
  status: z.string(),
  summary: z.null(),
  summary_upto: z.null(),
  draft: z.string(),
  updated_at: z.number(),
});

const MessageRow = z.strictObject({
  id: z.string(),
  session_id: z.string(),
  role: z.string(),
  text: z.string(),
  content_json: z.string(),
  attachment_id: z.null(),
  via: z.string(),
  interrupted: z.number(),
  agent_run_id: z.null(),
  created_at: z.number(),
});

describe('createAskSession', () => {
  it('writes one open ask session and the question as its first user message', () => {
    const { db } = fresh();
    const question = 'What is cache-aside?\nAnd when does it go stale?';

    const view = createAskSession(db, q(question), T0);

    expect(view).toEqual({
      id: view.id,
      kind: 'ask',
      originText: question,
      draft: '',
      status: 'open',
    });
    expect(view.id).toMatch(ULID);

    const sessions = z.array(SessionRow).parse(db.prepare('SELECT * FROM sessions').all());
    expect(sessions).toEqual([
      {
        id: view.id,
        kind: 'ask',
        course_id: null,
        case_id: null,
        origin_text: question,
        origin_attachment_id: null,
        status: 'open',
        summary: null,
        summary_upto: null,
        draft: '',
        updated_at: T0,
      },
    ]);

    const messages = z.array(MessageRow).parse(db.prepare('SELECT * FROM messages').all());
    expect(messages).toHaveLength(1);
    const [m] = messages;
    expect(m).toEqual({
      id: m?.id,
      session_id: view.id,
      role: 'user',
      text: question,
      content_json: m?.content_json,
      attachment_id: null,
      via: 'typed',
      interrupted: 0,
      agent_run_id: null,
      created_at: T0,
    });
    expect(m?.id).toMatch(ULID);
    expect(m?.id).not.toBe(view.id);
    expect(JSON.parse(m?.content_json ?? 'null')).toEqual([{ type: 'text', text: question }]);
  });

  it('gives every session its own id', () => {
    const { db } = fresh();
    const a = createAskSession(db, q('one'), T0);
    const b = createAskSession(db, q('one'), T0);
    expect(a.id).not.toBe(b.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 2 });
  });

  it('writes neither row when the message insert fails', () => {
    const { db } = fresh();
    db.exec(`CREATE TRIGGER fail_messages BEFORE INSERT ON messages BEGIN
               SELECT RAISE(ABORT, 'boom'); END;`);
    expect(() => createAskSession(db, q('lost?'), T0)).toThrow('boom');
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
  });
});

describe('the question text', () => {
  it('is trimmed, and refused when blank or too long', () => {
    expect(QuestionTextSchema.parse('  hi\nthere \n')).toBe('hi\nthere');
    for (const blank of ['', ' ', '\n\t ', ' '])
      expect(QuestionTextSchema.safeParse(blank).success).toBe(false);
    expect(QuestionTextSchema.safeParse('x'.repeat(20_001)).success).toBe(false);
    expect(QuestionTextSchema.safeParse('x'.repeat(20_000)).success).toBe(true);
  });
});

describe('getSession', () => {
  it('reads a session back and returns null for an unknown id', () => {
    const { db } = fresh();
    const view = createAskSession(db, q('Why WAL?'), T0);
    expect(getSession(db, view.id)).toEqual(view);
    expect(getSession(db, '01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBeNull();
  });
});

describe('saveDraft', () => {
  it('keeps unsent text across closing and reopening the database', () => {
    const { db, file } = fresh();
    const view = createAskSession(db, q('Why WAL?'), T0);

    expect(saveDraft(db, view.id, 'Because readers  \nnever block', T0 + 5)).toBe(true);
    db.close();

    const again = reopen(file);
    expect(getSession(again, view.id)?.draft).toBe('Because readers  \nnever block');
    expect(again.prepare('SELECT updated_at FROM sessions').get()).toEqual({ updated_at: T0 + 5 });
  });

  it('can clear the draft', () => {
    const { db } = fresh();
    const view = createAskSession(db, q('Why WAL?'), T0);
    saveDraft(db, view.id, 'half a thought', T0 + 1);
    expect(saveDraft(db, view.id, '', T0 + 2)).toBe(true);
    expect(getSession(db, view.id)?.draft).toBe('');
  });

  it('saves nothing for an unknown or closed session', () => {
    const { db } = fresh();
    const view = createAskSession(db, q('Why WAL?'), T0);
    expect(saveDraft(db, '01ARZ3NDEKTSV4RRFFQ69G5FAV', 'x', T0 + 1)).toBe(false);
    db.prepare("UPDATE sessions SET status = 'done'").run();
    expect(saveDraft(db, view.id, 'x', T0 + 1)).toBe(false);
    expect(getSession(db, view.id)?.draft).toBe('');
  });
});

describe('listOpenQuestions', () => {
  it('lists open ask sessions, most recently touched first', () => {
    const { db } = fresh();
    const a = createAskSession(db, q('first'), T0);
    const b = createAskSession(db, q('second'), T0 + 1);
    const c = createAskSession(db, q('third'), T0 + 2);
    saveDraft(db, a.id, 'still thinking', T0 + 3);
    db.prepare("UPDATE sessions SET status = 'done' WHERE id = ?").run(c.id);
    db.prepare(
      `INSERT INTO sessions (id, kind, origin_text, status, updated_at)
       VALUES ('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'review', 'not an ask', 'open', ?)`,
    ).run(T0 + 9);

    expect(listOpenQuestions(db)).toEqual([
      { id: a.id, originText: 'first', updatedAt: T0 + 3 },
      { id: b.id, originText: 'second', updatedAt: T0 + 1 },
    ]);
  });

  it('returns at most the limit', () => {
    const { db } = fresh();
    for (let i = 0; i < 5; i += 1) createAskSession(db, q(`q${String(i)}`), T0 + i);
    expect(listOpenQuestions(db, 3).map((s) => s.originText)).toEqual(['q4', 'q3', 'q2']);
  });
});
