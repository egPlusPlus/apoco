import { ulid } from 'ulid';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import { normaliseConceptName, type ExtractedConcept } from './extractor.js';
import type { NotePassage } from './passageSplit.js';
import { replaceSourcePassages } from './passageStore.js';

export interface StoreInput {
  readonly sourceId: string;
  /** The hash that was read and extracted: written only if it is still the one queued. */
  readonly sha256: string;
  readonly passages: readonly NotePassage[];
  /** The id each passage was sent under, in ord order: the ids the claims cite. */
  readonly passageIds: readonly string[];
  readonly concepts: readonly ExtractedConcept[];
}

export interface StoreCounts {
  readonly claimsAdded: number;
  /** The note's earlier claims with no evidence or finding: deleted. */
  readonly claimsDeleted: number;
  /** The note's earlier claims with evidence or a finding: kept, dismissed. */
  readonly claimsDismissed: number;
  readonly conceptsAdded: number;
  /** Concepts from notes left with no claim at all, and nothing else pointing at them. */
  readonly conceptsDeleted: number;
}

/**
 * Writes one note's extraction in one transaction with the delete of its queue row, or nothing
 * ('stale') if the queue row no longer holds the hash that was extracted (the file changed
 * while the extractor ran; its new hash waits). Re-extraction: the note's earlier claims are
 * deleted, except those with evidence or a finding, which are dismissed and keep the passages
 * they cite (replaceSourcePassages keeps those, superseded). Concepts are matched by
 * normaliseConceptName, across every note.
 */
export function storeExtraction(
  db: Db,
  input: StoreInput,
  options: { readonly now?: number; readonly newId?: () => string } = {},
): StoreCounts | 'stale' {
  if (input.passageIds.length !== input.passages.length) throw new RangeError('one id per passage');
  const now = options.now ?? Date.now();
  const newId = options.newId ?? (() => ulid(now));

  return db.transaction((): StoreCounts | 'stale' => {
    const queued = z
      .object({ sha256: z.string() })
      .optional()
      .parse(
        db.prepare('SELECT sha256 FROM extraction_queue WHERE source_id = ?').get(input.sourceId),
      );
    if (queued?.sha256 !== input.sha256) return 'stale';

    const retired = retireClaims(db, input.sourceId);
    let i = 0;
    replaceSourcePassages(db, input.sourceId, input.passages, {
      now,
      newId: () => {
        const id = input.passageIds[i++];
        if (id === undefined) throw new RangeError('one id per passage');
        return id;
      },
    });

    const byKey = new Map<string, string>();
    for (const row of z
      .array(z.object({ id: z.string(), name: z.string() }))
      .parse(db.prepare('SELECT id, name FROM concepts').all()))
      byKey.set(normaliseConceptName(row.name), row.id);

    const insertConcept = db.prepare(
      "INSERT INTO concepts (id, name, summary, status, origin) VALUES (?, ?, ?, 'unverified', 'notes')",
    );
    const insertClaim = db.prepare(
      "INSERT INTO claims (id, concept_id, text, rubric, status, agent_run_id) VALUES (?, ?, ?, ?, 'active', ?)",
    );
    const cite = db.prepare('INSERT INTO claim_passages (claim_id, passage_id) VALUES (?, ?)');
    let conceptsAdded = 0;
    let claimsAdded = 0;
    for (const concept of input.concepts) {
      let conceptId = byKey.get(concept.key);
      if (conceptId === undefined) {
        conceptId = newId();
        insertConcept.run(conceptId, concept.name, concept.summary);
        byKey.set(concept.key, conceptId);
        conceptsAdded++;
      }
      for (const claim of concept.claims) {
        const claimId = newId();
        insertClaim.run(claimId, conceptId, claim.text, claim.rubric, claim.runId);
        for (const passageId of claim.passageIds) cite.run(claimId, passageId);
        claimsAdded++;
      }
    }
    const conceptsDeleted = deleteEmptyConcepts(db, retired.concepts);
    db.prepare('DELETE FROM extraction_queue WHERE source_id = ?').run(input.sourceId);
    return {
      claimsAdded,
      claimsDeleted: retired.deleted,
      claimsDismissed: retired.dismissed,
      conceptsAdded,
      conceptsDeleted,
    };
  })();
}

/**
 * The source's claims that aren't dismissed yet: deleted if nothing learned or found cites
 * them, otherwise dismissed. Returns the concepts they belonged to.
 */
function retireClaims(
  db: Db,
  sourceId: string,
): { deleted: number; dismissed: number; concepts: Set<string> } {
  const rows = z
    .array(z.object({ id: z.string(), concept_id: z.string(), kept: z.number() }))
    .parse(
      db
        .prepare(
          `SELECT c.id, c.concept_id,
             EXISTS (SELECT 1 FROM evidence e WHERE e.claim_id = c.id)
               OR EXISTS (SELECT 1 FROM findings f WHERE f.claim_id = c.id) AS kept
           FROM claims c
           WHERE c.status <> 'dismissed' AND EXISTS (
             SELECT 1 FROM claim_passages cp JOIN passages p ON p.id = cp.passage_id
             WHERE cp.claim_id = c.id AND p.source_id = ?)`,
        )
        .all(sourceId),
    );
  const dismiss = db.prepare("UPDATE claims SET status = 'dismissed' WHERE id = ?");
  const uncite = db.prepare('DELETE FROM claim_passages WHERE claim_id = ?');
  const unreview = db.prepare('DELETE FROM review_queue WHERE claim_id = ?');
  const remove = db.prepare('DELETE FROM claims WHERE id = ?');
  let deleted = 0;
  let dismissed = 0;
  const concepts = new Set<string>();
  for (const row of rows) {
    concepts.add(row.concept_id);
    // Neither kind is reviewed any more; a dismissed claim keeps its evidence and citations.
    unreview.run(row.id);
    if (row.kept === 1) {
      dismiss.run(row.id);
      dismissed++;
    } else {
      uncite.run(row.id);
      remove.run(row.id);
      deleted++;
    }
  }
  return { deleted, dismissed, concepts };
}

/** Of these concepts, deletes those from notes left with no claim and nothing pointing at them. */
function deleteEmptyConcepts(db: Db, ids: ReadonlySet<string>): number {
  const remove = db.prepare(
    `DELETE FROM concepts WHERE id = ? AND origin = 'notes'
       AND NOT EXISTS (SELECT 1 FROM claims WHERE concept_id = concepts.id)
       AND NOT EXISTS (SELECT 1 FROM concept_edges WHERE from_id = concepts.id OR to_id = concepts.id)
       AND NOT EXISTS (SELECT 1 FROM case_concepts WHERE concept_id = concepts.id)`,
  );
  let deleted = 0;
  for (const id of ids) deleted += remove.run(id).changes;
  return deleted;
}
