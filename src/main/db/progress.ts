import { z } from 'zod';
import type { Db } from './db.js';

/**
 * Typed reads of the progress views (migration 3). Nothing stores progress: these are derived
 * from evidence on every read, so a dismissed claim or a grading fix shows up everywhere at once.
 */

export const PROBLEM_STATES = ['done', 'ready', 'locked', 'current'] as const;
export type ProblemState = (typeof PROBLEM_STATES)[number];

export interface ProblemStateRow {
  readonly problemId: string;
  readonly state: ProblemState;
}

const ProblemStateRows = z.array(
  z
    .object({ problem_id: z.string().length(26), state: z.enum(PROBLEM_STATES) })
    .transform((r): ProblemStateRow => ({ problemId: r.problem_id, state: r.state })),
);

const RingedRow = z.object({ ringed: z.union([z.literal(0), z.literal(1)]) });

/** Every problem of the course with its state, in the course's problem order (problems.n). */
export function problemStates(db: Db, courseId: string): ProblemStateRow[] {
  const rows: unknown = db
    .prepare(
      `SELECT s.problem_id, s.state
       FROM problem_state s JOIN problems p ON p.id = s.problem_id
       WHERE p.course_id = ?
       ORDER BY p.n`,
    )
    .all(courseId);
  return ProblemStateRows.parse(rows);
}

/** Whether the concept is ringed. Throws for an id that is not a concept. */
export function isConceptRinged(db: Db, conceptId: string): boolean {
  const row: unknown = db
    .prepare('SELECT ringed FROM concept_ringed WHERE concept_id = ?')
    .get(conceptId);
  if (row === undefined) throw new Error(`unknown concept: ${conceptId}`);
  return RingedRow.parse(row).ringed === 1;
}
