import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { isConceptRinged, problemStates, type ProblemState } from '../../src/main/db/progress.js';

const T = 1_765_000_000_000;

type Result = 'solid' | 'partial' | 'miss';

/** Builds valid rows (CHECKs and FKs respected) with fresh ULID-length ids. */
class Fixture {
  readonly db: Db;
  readonly course: string;
  private n = 0;
  private problemN = 0;
  private readonly agentRun: string;
  private gradingSession: { session: string; message: string } | undefined;

  constructor() {
    this.db = openDb(':memory:');
    migrate(this.db);
    this.agentRun = this.id();
    this.run(
      "INSERT INTO agent_runs VALUES (?, 'grader', 'claude-x', 'high', NULL, 1, 1, 1, 0, 0, 'end_turn', NULL, 1, ?)",
      this.agentRun,
      T,
    );
    this.course = this.id();
    this.run(
      "INSERT INTO courses VALUES (?, 'Caching', 'sharp', 'notes', 0, ?, NULL)",
      this.course,
      T,
    );
  }

  id(): string {
    this.n += 1;
    return `01J0000000000000000000${String(this.n).padStart(4, '0')}`;
  }

  run(sql: string, ...params: unknown[]): void {
    this.db.prepare(sql).run(...params);
  }

  concept(status: 'verified' | 'unverified' = 'verified'): string {
    const id = this.id();
    this.run("INSERT INTO concepts VALUES (?, ?, 's', ?, 'notes')", id, `concept-${id}`, status);
    return id;
  }

  claim(conceptId: string, status: 'active' | 'disputed' | 'dismissed' = 'active'): string {
    const id = this.id();
    this.run(
      "INSERT INTO claims VALUES (?, ?, 'text', 'rubric', ?, ?)",
      id,
      conceptId,
      status,
      this.agentRun,
    );
    return id;
  }

  problem(...requires: string[]): string {
    const id = this.id();
    this.problemN += 1;
    this.run(
      "INSERT INTO problems VALUES (?, ?, ?, 'title', 'problem', 0, 0)",
      id,
      this.course,
      this.problemN,
    );
    for (const r of requires) this.run('INSERT INTO problem_prereqs VALUES (?, ?)', id, r);
    return id;
  }

  /** A case on the problem with the given concepts as its targets. */
  case(problemId: string, ...targets: string[]): string {
    const id = this.id();
    const count = z
      .object({ n: z.number() })
      .parse(
        this.db.prepare('SELECT count(*) AS n FROM cases WHERE problem_id = ?').get(problemId),
      );
    this.run(
      "INSERT INTO cases VALUES (?, ?, ?, 'title', 'setup', 'symptom', 'cause', NULL, 'ready')",
      id,
      problemId,
      count.n + 1,
    );
    for (const t of targets) this.caseConcept(id, t, 'target');
    return id;
  }

  caseConcept(caseId: string, conceptId: string, role: 'target' | 'background' | 'culprit'): void {
    this.run('INSERT INTO case_concepts VALUES (?, ?, ?)', caseId, conceptId, role);
  }

  /** A session (with one user message) on the case, or an ask session with no case. */
  session(
    caseId: string | null,
    status: 'open' | 'done' | 'abandoned' = 'open',
  ): {
    session: string;
    message: string;
  } {
    const session = this.id();
    this.run(
      "INSERT INTO sessions VALUES (?, ?, ?, ?, 'q', NULL, ?, NULL, NULL, '', ?)",
      session,
      caseId === null ? 'ask' : 'case',
      caseId === null ? null : this.course,
      caseId,
      status,
      T,
    );
    const message = this.id();
    this.run(
      "INSERT INTO messages VALUES (?, ?, 'user', 'a', NULL, NULL, 'typed', 0, NULL, ?)",
      message,
      session,
      T,
    );
    return { session, message };
  }

  /** Evidence graded in a case-less session, so it never makes a problem current. */
  evidence(claimId: string, result: Result, hinted = false, at = T): string {
    this.gradingSession ??= this.session(null);
    const id = this.id();
    this.run(
      "INSERT INTO evidence VALUES (?, ?, ?, ?, 'explained', ?, ?, 'note', ?, ?)",
      id,
      claimId,
      this.gradingSession.session,
      this.gradingSession.message,
      result,
      hinted ? 1 : 0,
      this.agentRun,
      at,
    );
    return id;
  }

  /** A verified concept with one active claim that already has an unhinted solid. */
  ringedConcept(): string {
    const c = this.concept();
    this.evidence(this.claim(c), 'solid');
    return c;
  }

  /** A verified concept with one active claim and no evidence yet. */
  openConcept(): { concept: string; claim: string } {
    const concept = this.concept();
    return { concept, claim: this.claim(concept) };
  }
}

const ClaimStateRow = z.object({
  claim_id: z.string(),
  concept_id: z.string(),
  solid: z.union([z.literal(0), z.literal(1)]),
  last_result: z.enum(['solid', 'partial', 'miss']).nullable(),
  last_seen: z.number().nullable(),
});

function claimState(f: Fixture, claimId: string): z.infer<typeof ClaimStateRow> | undefined {
  const row: unknown = f.db.prepare('SELECT * FROM claim_state WHERE claim_id = ?').get(claimId);
  return row === undefined ? undefined : ClaimStateRow.parse(row);
}

function ringedRow(f: Fixture, conceptId: string): unknown {
  return f.db.prepare('SELECT ringed FROM concept_ringed WHERE concept_id = ?').get(conceptId);
}

function done(f: Fixture, problemId: string): unknown {
  return f.db.prepare('SELECT done FROM problem_done WHERE problem_id = ?').get(problemId);
}

function states(f: Fixture): Record<string, ProblemState> {
  return Object.fromEntries(problemStates(f.db, f.course).map((r) => [r.problemId, r.state]));
}

describe('migration 3 (progress views)', () => {
  it('creates exactly the four documented views', () => {
    const f = new Fixture();
    const views = z
      .array(z.object({ name: z.string() }))
      .parse(f.db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name").all())
      .map((r) => r.name);
    expect(views).toEqual(['claim_state', 'concept_ringed', 'problem_done', 'problem_state']);
  });
});

describe('claim_state', () => {
  it('is not solid with no evidence, and reports no last result', () => {
    const f = new Fixture();
    const { concept, claim } = f.openConcept();
    expect(claimState(f, claim)).toEqual({
      claim_id: claim,
      concept_id: concept,
      solid: 0,
      last_result: null,
      last_seen: null,
    });
  });

  it('is solid once there is one unhinted solid', () => {
    const f = new Fixture();
    const { claim } = f.openConcept();
    f.evidence(claim, 'solid', false, T + 5);
    expect(claimState(f, claim)).toMatchObject({
      solid: 1,
      last_result: 'solid',
      last_seen: T + 5,
    });
  });

  it('does not count a hinted solid', () => {
    const f = new Fixture();
    const { claim } = f.openConcept();
    f.evidence(claim, 'solid', true);
    expect(claimState(f, claim)?.solid).toBe(0);
  });

  it.each<Result>(['partial', 'miss'])('does not count an unhinted %s', (result) => {
    const f = new Fixture();
    const { claim } = f.openConcept();
    f.evidence(claim, result);
    expect(claimState(f, claim)?.solid).toBe(0);
  });

  it('stays solid after a later miss, and reports the latest result', () => {
    const f = new Fixture();
    const { claim } = f.openConcept();
    f.evidence(claim, 'solid', false, T + 1);
    f.evidence(claim, 'miss', false, T + 9);
    f.evidence(claim, 'partial', true, T + 3);
    expect(claimState(f, claim)).toMatchObject({ solid: 1, last_result: 'miss', last_seen: T + 9 });
  });

  it.each(['disputed', 'dismissed'] as const)('has no row for a %s claim', (status) => {
    const f = new Fixture();
    const claim = f.claim(f.concept(), status);
    f.evidence(claim, 'solid');
    expect(claimState(f, claim)).toBeUndefined();
  });
});

describe('concept_ringed', () => {
  it('rings a verified concept once each active claim is solid', () => {
    const f = new Fixture();
    const c = f.concept();
    const a = f.claim(c);
    const b = f.claim(c);
    f.evidence(a, 'solid');
    expect(ringedRow(f, c)).toEqual({ ringed: 0 });
    expect(isConceptRinged(f.db, c)).toBe(false);
    f.evidence(b, 'solid');
    expect(ringedRow(f, c)).toEqual({ ringed: 1 });
    expect(isConceptRinged(f.db, c)).toBe(true);
  });

  it('is not ringed when an active claim only has hinted solids, partials and misses', () => {
    const f = new Fixture();
    const c = f.concept();
    const a = f.claim(c);
    f.evidence(f.claim(c), 'solid');
    f.evidence(a, 'solid', true);
    f.evidence(a, 'partial');
    f.evidence(a, 'miss');
    expect(isConceptRinged(f.db, c)).toBe(false);
  });

  it.each(['disputed', 'dismissed'] as const)('ignores a %s claim', (status) => {
    const f = new Fixture();
    const c = f.concept();
    f.evidence(f.claim(c), 'solid');
    f.claim(c, status); // never solid, but not active
    expect(isConceptRinged(f.db, c)).toBe(true);
  });

  it('does not ring a verified concept with no active claims', () => {
    const f = new Fixture();
    const none = f.concept();
    const onlyDismissed = f.concept();
    f.evidence(f.claim(onlyDismissed, 'dismissed'), 'solid');
    expect(ringedRow(f, none)).toEqual({ ringed: 0 });
    expect(isConceptRinged(f.db, none)).toBe(false);
    expect(isConceptRinged(f.db, onlyDismissed)).toBe(false);
  });

  it('never rings an unverified concept, even with every claim solid', () => {
    const f = new Fixture();
    const c = f.concept('unverified');
    f.evidence(f.claim(c), 'solid');
    expect(isConceptRinged(f.db, c)).toBe(false);
  });

  it('rejects an unknown concept id', () => {
    const f = new Fixture();
    expect(() => isConceptRinged(f.db, f.id())).toThrow(/unknown concept/);
  });
});

describe('problem_done', () => {
  it('is done when every target concept of every case is ringed', () => {
    const f = new Fixture();
    const p = f.problem();
    const open = f.openConcept();
    f.case(p, f.ringedConcept());
    f.case(p, f.ringedConcept(), open.concept);
    expect(done(f, p)).toEqual({ done: 0 });
    f.evidence(open.claim, 'solid');
    expect(done(f, p)).toEqual({ done: 1 });
  });

  it('ignores background and culprit concepts', () => {
    const f = new Fixture();
    const p = f.problem();
    const x = f.case(p, f.ringedConcept());
    f.caseConcept(x, f.openConcept().concept, 'background');
    f.caseConcept(x, f.openConcept().concept, 'culprit');
    expect(done(f, p)).toEqual({ done: 1 });
  });

  it('is not done while a target concept is unverified', () => {
    const f = new Fixture();
    const p = f.problem();
    const c = f.concept('unverified');
    f.evidence(f.claim(c), 'solid');
    f.case(p, f.ringedConcept(), c);
    expect(done(f, p)).toEqual({ done: 0 });
  });

  it('is not done while a target concept has no active claims', () => {
    const f = new Fixture();
    const p = f.problem();
    f.case(p, f.concept());
    expect(done(f, p)).toEqual({ done: 0 });
  });

  it('is not done for a problem with no cases yet', () => {
    const f = new Fixture();
    const p = f.problem();
    expect(done(f, p)).toEqual({ done: 0 });
  });

  it('is not done for a problem whose cases have no target concepts', () => {
    const f = new Fixture();
    const p = f.problem();
    const x = f.case(p);
    f.caseConcept(x, f.ringedConcept(), 'background');
    expect(done(f, p)).toEqual({ done: 0 });
  });
});

describe('problem_state', () => {
  it('is ready for a problem with no cases and no prerequisites', () => {
    const f = new Fixture();
    const p = f.problem();
    expect(states(f)).toEqual({ [p]: 'ready' });
  });

  it('moves ready -> current -> done as a session starts and the targets ring', () => {
    const f = new Fixture();
    const p = f.problem();
    const open = f.openConcept();
    const x = f.case(p, open.concept);
    expect(states(f)).toEqual({ [p]: 'ready' });
    f.session(x);
    expect(states(f)).toEqual({ [p]: 'current' });
    f.evidence(open.claim, 'solid');
    expect(states(f)).toEqual({ [p]: 'done' });
  });

  it('is current whatever the session status', () => {
    const f = new Fixture();
    const p = f.problem();
    f.session(f.case(p, f.openConcept().concept), 'abandoned');
    expect(states(f)).toEqual({ [p]: 'current' });
  });

  it('is not current from a session on another problem', () => {
    const f = new Fixture();
    const p = f.problem();
    const q = f.problem();
    f.case(p, f.openConcept().concept);
    f.session(f.case(q, f.openConcept().concept));
    expect(states(f)).toEqual({ [p]: 'ready', [q]: 'current' });
  });

  it('unlocks a chain p1 -> p2 -> p3 one problem at a time', () => {
    const f = new Fixture();
    const a = f.openConcept();
    const b = f.openConcept();
    const c = f.openConcept();
    const p1 = f.problem();
    const p2 = f.problem(p1);
    const p3 = f.problem(p2);
    f.case(p1, a.concept);
    f.case(p2, b.concept);
    f.case(p3, c.concept);

    expect(states(f)).toEqual({ [p1]: 'ready', [p2]: 'locked', [p3]: 'locked' });
    f.evidence(a.claim, 'solid');
    expect(states(f)).toEqual({ [p1]: 'done', [p2]: 'ready', [p3]: 'locked' });
    f.evidence(b.claim, 'solid');
    expect(states(f)).toEqual({ [p1]: 'done', [p2]: 'done', [p3]: 'ready' });
  });

  it('keeps a problem locked until every prerequisite is done', () => {
    const f = new Fixture();
    const a = f.openConcept();
    const p1 = f.problem();
    const p2 = f.problem();
    const p3 = f.problem(p1, p2);
    f.case(p1, f.ringedConcept());
    f.case(p2, a.concept);
    expect(states(f)).toEqual({ [p1]: 'done', [p2]: 'ready', [p3]: 'locked' });
    f.evidence(a.claim, 'solid');
    expect(states(f)).toEqual({ [p1]: 'done', [p2]: 'done', [p3]: 'ready' });
  });

  it('locks a problem whose prerequisite has no cases yet', () => {
    const f = new Fixture();
    const p1 = f.problem();
    const p2 = f.problem(p1);
    expect(states(f)).toEqual({ [p1]: 'ready', [p2]: 'locked' });
  });

  it('prefers locked over current, and done over locked', () => {
    const f = new Fixture();
    const p1 = f.problem();
    f.case(p1, f.openConcept().concept);
    const p2 = f.problem(p1);
    f.session(f.case(p2, f.openConcept().concept));
    const p3 = f.problem(p1);
    f.case(p3, f.ringedConcept());
    expect(states(f)).toEqual({ [p1]: 'ready', [p2]: 'locked', [p3]: 'done' });
  });

  it('lists only the given course, in problem order', () => {
    const f = new Fixture();
    const p1 = f.problem();
    const p2 = f.problem();
    const other = f.id();
    f.run("INSERT INTO courses VALUES (?, 'Other', 'sharp', 'notes', 0, ?, NULL)", other, T);
    f.run("INSERT INTO problems VALUES (?, ?, 1, 't', 'problem', 0, 0)", f.id(), other);
    expect(problemStates(f.db, f.course).map((r) => r.problemId)).toEqual([p1, p2]);
  });
});
