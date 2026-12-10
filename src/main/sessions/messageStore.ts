import type {
  BetaContentBlockParam,
  BetaImageBlockParam,
  BetaMessageParam,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { ulid } from 'ulid';
import { z } from 'zod';
import {
  MAX_TURN_TEXT,
  MESSAGE_ROLES,
  MessageViewSchema,
  type MessageView,
  type VIA,
} from '../../shared/sessionIpc.js';
import type { Db } from '../db/db.js';

/** messages rows (architecture "Learning"): what the thread shows and what the tutor is sent. */

const MessageRow = z.object({
  id: z.string(),
  role: z.enum(MESSAGE_ROLES),
  text: z.string(),
  content_json: z.string().nullable(),
  attachment_id: z.string().nullable(),
  interrupted: z.union([z.literal(0), z.literal(1)]),
});
type MessageRow = z.infer<typeof MessageRow>;

const toView = (r: MessageRow): MessageView =>
  MessageViewSchema.parse({
    id: r.id,
    role: r.role,
    text: r.text,
    interrupted: r.interrupted === 1,
    ...(r.attachment_id === null ? {} : { attachmentId: r.attachment_id }),
  });

/** Claude content blocks as stored: an array of objects that each name their type. */
const StoredContent = z.array(z.looseObject({ type: z.string().min(1) })).min(1);

function rows(db: Db, sessionId: string): MessageRow[] {
  return z.array(MessageRow).parse(
    db
      .prepare(
        `SELECT id, role, text, content_json, attachment_id, interrupted FROM messages
           WHERE session_id = ? ORDER BY created_at, rowid`,
      )
      .all(sessionId),
  );
}

export function sessionExists(db: Db, sessionId: string): boolean {
  return db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId) !== undefined;
}

export function isOpen(db: Db, sessionId: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM sessions WHERE id = ? AND status = 'open'`).get(sessionId) !==
    undefined
  );
}

/**
 * Stores a message you sent as text with content_json [{type:'text'}] (as chat-01 stores the
 * question), and its image's attachment id, and clears the session's draft, in one
 * transaction. Null when the session is unknown or not open; then nothing is written. Throws,
 * writing nothing, for an attachment id that isn't stored (the foreign key).
 */
export function addUserMessage(
  db: Db,
  sessionId: string,
  text: string,
  via: (typeof VIA)[number],
  now = Date.now(),
  attachmentId?: string,
): MessageView | null {
  const id = ulid(now);
  const content = JSON.stringify([{ type: 'text', text }]);
  const stored = db.transaction(() => {
    const { changes } = db
      .prepare(`UPDATE sessions SET draft = '', updated_at = ? WHERE id = ? AND status = 'open'`)
      .run(now, sessionId);
    if (changes !== 1) return false;
    db.prepare(
      `INSERT INTO messages (id, session_id, role, text, content_json, attachment_id, via,
         created_at)
       VALUES (?, ?, 'user', ?, ?, ?, ?, ?)`,
    ).run(id, sessionId, text, content, attachmentId ?? null, via, now);
    return true;
  })();
  if (!stored) return null;
  return { id, role: 'user', text, interrupted: false, ...(attachmentId && { attachmentId }) };
}

/**
 * Takes a message you sent back out of the thread and makes it the session's draft (key-04: a
 * 401 keeps the unsent turn as a draft). Text typed into the composer since stays, after it,
 * cut to what the composer accepts. All or nothing, and only while the message is still the
 * session's last and the session is open; returns the draft, or null when nothing changed.
 * The call's agent_runs row is not touched: the 401 is still recorded against the session.
 */
export function returnToDraft(
  db: Db,
  sessionId: string,
  messageId: string,
  now = Date.now(),
): string | null {
  return db.transaction((): string | null => {
    const last = z
      .object({ id: z.string(), role: z.enum(MESSAGE_ROLES), text: z.string() })
      .optional()
      .parse(
        db
          .prepare(
            `SELECT id, role, text FROM messages WHERE session_id = ?
               ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(sessionId),
      );
    const session = z
      .object({ draft: z.string() })
      .optional()
      .parse(
        db.prepare(`SELECT draft FROM sessions WHERE id = ? AND status = 'open'`).get(sessionId),
      );
    if (last?.id !== messageId || last.role !== 'user' || session === undefined) return null;
    const draft = (
      session.draft.trim() === '' ? last.text : `${last.text}\n\n${session.draft}`
    ).slice(0, MAX_TURN_TEXT);
    db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
    db.prepare('UPDATE sessions SET draft = ?, updated_at = ? WHERE id = ?').run(
      draft,
      now,
      sessionId,
    );
    return draft;
  })();
}

export interface TutorReply {
  readonly sessionId: string;
  /** What the thread shows. */
  readonly text: string;
  /** Claude's raw content blocks, replayed unchanged; null when nothing arrived. */
  readonly content: readonly unknown[] | null;
  /** True when Stop cut the reply short. */
  readonly interrupted: boolean;
  /** The agent_runs row of the call that produced it, when one could be written. */
  readonly agentRunId: string | null;
}

/** Stores the tutor's reply (complete, or the partial kept when Stop was pressed). */
export function addTutorMessage(db: Db, reply: TutorReply, now = Date.now()): MessageView {
  const id = ulid(now);
  const content =
    reply.content === null || reply.content.length === 0 ? null : JSON.stringify(reply.content);
  db.transaction(() => {
    db.prepare(
      `INSERT INTO messages (id, session_id, role, text, content_json, via, interrupted,
         agent_run_id, created_at)
       VALUES (?, ?, 'tutor', ?, ?, 'typed', ?, ?, ?)`,
    ).run(
      id,
      reply.sessionId,
      reply.text,
      content,
      reply.interrupted ? 1 : 0,
      reply.agentRunId,
      now,
    );
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, reply.sessionId);
  })();
  return { id, role: 'tutor', text: reply.text, interrupted: reply.interrupted };
}

/** The thread, oldest first. */
export function listMessages(db: Db, sessionId: string): MessageView[] {
  return rows(db, sessionId).map(toView);
}

/** Who spoke last in the session, or null for an empty thread. */
export function lastRole(db: Db, sessionId: string): (typeof MESSAGE_ROLES)[number] | null {
  return rows(db, sessionId).at(-1)?.role ?? null;
}

/** How many images one request replays: the most recent ones, within a base64 budget. */
export const MAX_REPLAYED_IMAGES = 3;
/** The API refuses a request over 32 MB; images past this much base64 are left out, oldest first. */
export const MAX_REPLAYED_IMAGE_BASE64 = 15 * 1024 * 1024;
/** What a message whose image is no longer sent carries in its place. */
export const IMAGE_PLACEHOLDER = '[image shared earlier]';

export interface TutorHistory {
  readonly messages: BetaMessageParam[];
  /** Image blocks sent, and images left out (over the limits, or their file is gone). */
  readonly imagesSent: number;
  readonly imagesOmitted: number;
}

/**
 * The thread as the tutor is sent it: each message's content_json unchanged (thinking blocks
 * included), or its text when content_json is missing. The most recent MAX_REPLAYED_IMAGES
 * images that fit in MAX_REPLAYED_IMAGE_BASE64 go before their message's text; older ones are
 * replaced by IMAGE_PLACEHOLDER, so a long thread never grows past the API's request limit. An
 * image whose file is gone is left out. A message with no content (a reply stopped before any
 * text) is left out, and neighbours from the same role are joined, since the API takes
 * alternating turns.
 */
export function tutorHistory(
  db: Db,
  sessionId: string,
  image: (attachmentId: string) => BetaImageBlockParam | null,
): TutorHistory {
  const all = rows(db, sessionId);
  const sent = new Map<string, BetaImageBlockParam>();
  const placeholders = new Set<string>();
  let budget = MAX_REPLAYED_IMAGE_BASE64;
  let full = false;
  let omitted = 0;
  // Newest first: once one doesn't fit, every older image is left out too.
  for (const row of all.toReversed()) {
    if (row.attachment_id === null) continue;
    if (sent.size >= MAX_REPLAYED_IMAGES) full = true;
    const block = full ? null : image(row.attachment_id);
    const size = block?.source.type === 'base64' ? block.source.data.length : 0;
    if (block !== null && size <= budget) {
      sent.set(row.id, block);
      budget -= size;
      continue;
    }
    omitted += 1;
    // A file that is gone is just left out; an image over the limits leaves a placeholder.
    if (block !== null) full = true;
    if (full) placeholders.add(row.id);
  }
  const messages: BetaMessageParam[] = [];
  for (const row of all) {
    const block = sent.get(row.id);
    const before: BetaContentBlockParam[] =
      block !== undefined
        ? [block]
        : placeholders.has(row.id)
          ? [{ type: 'text', text: IMAGE_PLACEHOLDER }]
          : [];
    const content = [...before, ...contentOf(row)];
    if (content.length === 0) continue;
    const role = row.role === 'user' ? 'user' : 'assistant';
    const last = messages.at(-1);
    if (last?.role === role && Array.isArray(last.content)) last.content.push(...content);
    else messages.push({ role, content });
  }
  return { messages, imagesSent: sent.size, imagesOmitted: omitted };
}

function contentOf(row: MessageRow): BetaContentBlockParam[] {
  if (row.content_json !== null) {
    const parsed = StoredContent.safeParse(safeJson(row.content_json));
    // The stored blocks are Claude's own, replayed as they came.
    if (parsed.success) return parsed.data as unknown as BetaContentBlockParam[];
  }
  // The API refuses an empty or whitespace-only text block.
  return row.text.trim() === '' ? [] : [{ type: 'text', text: row.text }];
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
