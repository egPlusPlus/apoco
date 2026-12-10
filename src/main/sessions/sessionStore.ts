import { ulid } from 'ulid';
import { z } from 'zod';
import {
  MAX_OPEN_QUESTIONS,
  OpenQuestionSchema,
  SESSION_KINDS,
  SESSION_STATUSES,
  SessionViewSchema,
  type OpenQuestion,
  type QuestionText,
  type SessionView,
} from '../../shared/sessionIpc.js';
import type { Db } from '../db/db.js';

/** sessions and messages (architecture "Learning"). No Claude call happens here. */

const SessionRow = z
  .object({
    id: z.string(),
    kind: z.enum(SESSION_KINDS),
    origin_text: z.string(),
    draft: z.string(),
    status: z.enum(SESSION_STATUSES),
  })
  .transform((r): SessionView =>
    SessionViewSchema.parse({
      id: r.id,
      kind: r.kind,
      originText: r.origin_text,
      draft: r.draft,
      status: r.status,
    }),
  );

const OpenQuestionRows = z.array(
  z
    .object({ id: z.string(), origin_text: z.string(), updated_at: z.number() })
    .transform((r): OpenQuestion =>
      OpenQuestionSchema.parse({ id: r.id, originText: r.origin_text, updatedAt: r.updated_at }),
    ),
);

/**
 * Opens an ask session for a question typed on Home. The question is the session's
 * origin_text (pinned above the thread) and its first user message, whose content_json is
 * the Claude content blocks the tutor will be sent. Both rows or neither.
 */
export function createAskSession(db: Db, question: QuestionText, now = Date.now()): SessionView {
  const sessionId = ulid(now);
  const messageId = ulid(now);
  const content = JSON.stringify([{ type: 'text', text: question }]);
  db.transaction(() => {
    db.prepare(
      `INSERT INTO sessions (id, kind, origin_text, status, draft, updated_at)
       VALUES (?, 'ask', ?, 'open', '', ?)`,
    ).run(sessionId, question, now);
    db.prepare(
      `INSERT INTO messages (id, session_id, role, text, content_json, via, created_at)
       VALUES (?, ?, 'user', ?, ?, 'typed', ?)`,
    ).run(messageId, sessionId, question, content, now);
  })();
  return { id: sessionId, kind: 'ask', originText: question, draft: '', status: 'open' };
}

export function getSession(db: Db, sessionId: string): SessionView | null {
  const row: unknown = db
    .prepare('SELECT id, kind, origin_text, draft, status FROM sessions WHERE id = ?')
    .get(sessionId);
  return row === undefined ? null : SessionRow.parse(row);
}

/** Stores the composer's unsent text. False when the session is unknown or not open. */
export function saveDraft(db: Db, sessionId: string, draft: string, now = Date.now()): boolean {
  const { changes } = db
    .prepare(`UPDATE sessions SET draft = ?, updated_at = ? WHERE id = ? AND status = 'open'`)
    .run(draft, now, sessionId);
  return changes === 1;
}

/** Open ask sessions, most recently touched first. */
export function listOpenQuestions(db: Db, limit = MAX_OPEN_QUESTIONS): OpenQuestion[] {
  const rows: unknown = db
    .prepare(
      `SELECT id, origin_text, updated_at FROM sessions
       WHERE kind = 'ask' AND status = 'open'
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`,
    )
    .all(Math.min(limit, MAX_OPEN_QUESTIONS));
  return OpenQuestionRows.parse(rows);
}
