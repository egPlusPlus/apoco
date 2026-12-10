import { ulid } from 'ulid';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import type { NotePassage } from './passageSplit.js';

export interface ReplaceResult {
  /** The new passages' ids, in ord order. */
  readonly ids: readonly string[];
  /** Old passages nothing pointed at, deleted (and so dropped from passages_fts). */
  readonly deleted: number;
  /** Old passages a claim or finding points at, kept with superseded_at set. */
  readonly superseded: number;
}

/**
 * Makes `passages` the source's current passages, all or nothing. Each old current passage is
 * deleted, or, if a claim or finding cites it, kept and marked superseded so the citation still
 * says what it was. Runs inside the caller's transaction if there is one (better-sqlite3 nests
 * it as a savepoint), so the extractor can write passages and claims together.
 *
 * Throws RangeError for passages that aren't a split: ords other than 0…n-1, an empty span, or
 * a text whose length doesn't match its offsets.
 */
export function replaceSourcePassages(
  db: Db,
  sourceId: string,
  passages: readonly NotePassage[],
  options: { readonly now?: number; readonly newId?: () => string } = {},
): ReplaceResult {
  passages.forEach((p, i) => {
    if (p.ord !== i) throw new RangeError('passages must have ords 0…n-1, in order');
    if (!Number.isSafeInteger(p.start) || p.start < 0 || p.end <= p.start)
      throw new RangeError('a passage needs 0 ≤ start < end');
    if (p.text.length !== p.end - p.start)
      throw new RangeError('a passage’s text must span its offsets');
  });
  const now = options.now ?? Date.now();
  const newId = options.newId ?? (() => ulid(now));

  return db.transaction((): ReplaceResult => {
    const superseded = db
      .prepare(
        `UPDATE passages SET superseded_at = ?
         WHERE source_id = ? AND superseded_at IS NULL
           AND (EXISTS (SELECT 1 FROM claim_passages c WHERE c.passage_id = passages.id)
             OR EXISTS (SELECT 1 FROM findings f WHERE f.passage_id = passages.id))`,
      )
      .run(now, sourceId).changes;
    const deleted = db
      .prepare('DELETE FROM passages WHERE source_id = ? AND superseded_at IS NULL')
      .run(sourceId).changes;
    const insert = db.prepare(
      `INSERT INTO passages (id, source_id, heading, ord, text, start_offset, end_offset)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const ids = passages.map((p) => {
      const id = newId();
      insert.run(id, sourceId, p.heading, p.ord, p.text, p.start, p.end);
      return id;
    });
    return { ids, deleted, superseded };
  })();
}

export interface PassageHit {
  readonly passageId: string;
  readonly sourceId: string;
  readonly heading: string;
  readonly ord: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
}

const PassageHitSchema = z.object({
  passageId: z.string(),
  sourceId: z.string(),
  heading: z.string(),
  ord: z.number().int(),
  startOffset: z.number().int(),
  endOffset: z.number().int(),
  text: z.string(),
});

/** More words than a question needs; the rest are dropped so a pasted page can't bog FTS down. */
export const MAX_QUERY_WORDS = 32;
export const MAX_SEARCH_LIMIT = 100;

/** A run of letters, digits and combining marks: what unicode61 indexes. */
const WORD_PART = /[\p{L}\p{N}\p{M}]+/gu;

/**
 * The FTS5 query for plain words: each whitespace-separated word becomes one quoted phrase of
 * its letter-and-digit parts ("cache-aside" → "cache aside"), and the phrases are ANDed. Quotes
 * and every operator character are dropped, so nothing typed is read as FTS5 syntax: AND, OR,
 * NEAR and column names are just words. Undefined when there is no word to search for.
 */
export function ftsQuery(query: string): string | undefined {
  const phrases: string[] = [];
  for (const word of query.split(/\s+/)) {
    const parts = word.match(WORD_PART);
    if (parts !== null) phrases.push(`"${parts.join(' ')}"`);
    if (phrases.length === MAX_QUERY_WORDS) break;
  }
  return phrases.length === 0 ? undefined : phrases.join(' ');
}

/** Current passages matching every word of `query`, best match first. */
export function searchPassages(db: Db, query: string, limit = 20): PassageHit[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT)
    throw new RangeError(`limit must be 1…${String(MAX_SEARCH_LIMIT)}`);
  const match = ftsQuery(query);
  if (match === undefined) return [];
  return z.array(PassageHitSchema).parse(
    db
      .prepare(
        `SELECT p.id AS passageId, p.source_id AS sourceId, p.heading, p.ord,
           p.start_offset AS startOffset, p.end_offset AS endOffset, p.text
         FROM passages_fts JOIN passages p ON p.id = passages_fts.passage_id
         WHERE passages_fts MATCH ? AND p.superseded_at IS NULL
         ORDER BY passages_fts.rank, p.source_id, p.ord
         LIMIT ?`,
      )
      .all(match, limit),
  );
}
