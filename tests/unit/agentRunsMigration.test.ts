import { describe, expect, it } from 'vitest';
import { STOP_REASONS } from '../../src/main/claude/agents.js';
import { migrate, openDb, schemaVersion, type Db } from '../../src/main/db/db.js';
import { migrations } from '../../src/main/db/migrations.js';

const RUN_ID = '01J0000000000000000000RUN1';
const SESSION_ID = '01J00000000000000000000SES';
const MESSAGE_ID = '01J00000000000000000000MSG';
const CONCEPT_ID = '01J00000000000000000000CON';
const CLAIM_ID = '01J00000000000000000000CLM';
const EVIDENCE_ID = '01J00000000000000000000EVI';

/** The migration that rebuilds agent_runs. */
const WIDEN_ID = 4;

function insertRun(db: Db, id: string, stopReason: string): void {
  db.prepare(
    `INSERT INTO agent_runs VALUES (?, 'tutor', 'claude-opus-5-5', 'medium', NULL, 0, 1, 2, 3, 4, ?, NULL, 5, 6)`,
  ).run(id, stopReason);
}

/** A database at schema `version` with an agent run that a claim, a message and evidence point at. */
function seededAt(version: number): Db {
  const db = openDb(':memory:');
  migrate(
    db,
    migrations.filter((m) => m.id <= version),
  );
  expect(schemaVersion(db)).toBe(version);
  insertRun(db, RUN_ID, 'end_turn');
  db.prepare("INSERT INTO concepts VALUES (?, 'Caching', 's', 'verified', 'notes')").run(
    CONCEPT_ID,
  );
  db.prepare("INSERT INTO claims VALUES (?, ?, 'text', 'rubric', 'active', ?)").run(
    CLAIM_ID,
    CONCEPT_ID,
    RUN_ID,
  );
  db.prepare(
    `INSERT INTO sessions (id, kind, origin_text, status, updated_at) VALUES (?, 'ask', 'o', 'open', 1)`,
  ).run(SESSION_ID);
  db.prepare(
    `INSERT INTO messages (id, session_id, role, text, via, agent_run_id, created_at)
     VALUES (?, ?, 'tutor', 't', 'typed', ?, 1)`,
  ).run(MESSAGE_ID, SESSION_ID, RUN_ID);
  db.prepare(`INSERT INTO evidence VALUES (?, ?, ?, ?, 'explained', 'solid', 0, 'n', ?, 2)`).run(
    EVIDENCE_ID,
    CLAIM_ID,
    SESSION_ID,
    MESSAGE_ID,
    RUN_ID,
  );
  return db;
}

/** After the rebuild: rows, indexes, live foreign keys and migration 3's views all intact. */
function expectIntactAfterWiden(db: Db): void {
  expect(schemaVersion(db)).toBe(migrations.at(-1)?.id);
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  expect(db.pragma('foreign_key_check')).toEqual([]);
  expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('SELECT id, stop_reason, cache_write FROM agent_runs').all()).toEqual([
    { id: RUN_ID, stop_reason: 'end_turn', cache_write: 4 },
  ]);
  const indexes = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'agent_runs' AND sql IS NOT NULL ORDER BY name",
    )
    .all();
  expect(indexes).toEqual([{ name: 'agent_runs_created' }, { name: 'agent_runs_session' }]);

  // Claims, messages and evidence still point at the run through live foreign keys.
  expect(() => db.prepare('DELETE FROM agent_runs').run()).toThrow(/FOREIGN KEY constraint failed/);
  expect(() => {
    db.prepare(
      "INSERT INTO claims VALUES ('01J00000000000000000000CL2', ?, 't', 'r', 'active', '01J0000000000000000000NOPE')",
    ).run(CONCEPT_ID);
  }).toThrow(/FOREIGN KEY constraint failed/);

  // Migration 3's views still query, and over the evidence that points at the rebuilt table.
  expect(db.prepare('SELECT claim_id, solid FROM claim_state').all()).toEqual([
    { claim_id: CLAIM_ID, solid: 1 },
  ]);
  expect(db.prepare('SELECT concept_id, ringed FROM concept_ringed').all()).toEqual([
    { concept_id: CONCEPT_ID, ringed: 1 },
  ]);
  expect(db.prepare('SELECT * FROM problem_done').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM problem_state').all()).toEqual([]);

  insertRun(db, '01J0000000000000000000NEW1', 'model_context_window_exceeded');
}

describe('agent_runs.stop_reason', () => {
  it('is rebuilt by migration 4, after the progress views', () => {
    expect(migrations.map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(migrations.find((m) => m.id === WIDEN_ID)?.sql).toContain('agent_runs_new');
  });

  it.each(STOP_REASONS)('accepts %s, a stop_reason the installed SDK can return', (reason) => {
    const db = openDb(':memory:');
    migrate(db);
    expect(() => {
      insertRun(db, '01J0000000000000000000NEW1', reason);
    }).not.toThrow();
  });

  it('still rejects a value the SDK never returns', () => {
    const db = openDb(':memory:');
    migrate(db);
    expect(() => {
      insertRun(db, '01J0000000000000000000NEW1', 'bogus');
    }).toThrow(/CHECK constraint failed/);
  });

  it.each([2, 3])(
    'widening from schema %i keeps runs, the rows that point at them, indexes, FKs and views',
    (from) => {
      const db = seededAt(from);
      expect(migrate(db)).toBe((migrations.at(-1)?.id ?? 0) - from);
      expectIntactAfterWiden(db);
    },
  );

  it('migrating an empty database from 0 leaves clean foreign keys and queryable views', () => {
    const db = openDb(':memory:');
    expect(migrate(db)).toBe(migrations.length);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    for (const view of ['claim_state', 'concept_ringed', 'problem_done', 'problem_state']) {
      expect(db.prepare(`SELECT * FROM ${view}`).all(), view).toEqual([]);
    }
  });

  it('migrate refuses to commit a batch that leaves a dangling foreign key', () => {
    const db = openDb(':memory:');
    const bad = [
      ...migrations.filter((m) => m.id <= 3),
      {
        id: 4,
        name: 'orphans a message',
        sql: `INSERT INTO sessions (id, kind, origin_text, status, updated_at) VALUES ('${SESSION_ID}', 'ask', 'o', 'open', 1);
              INSERT INTO messages (id, session_id, role, text, via, agent_run_id, created_at)
              VALUES ('${MESSAGE_ID}', '${SESSION_ID}', 'tutor', 't', 'typed', '${RUN_ID}', 1);`,
      },
    ];
    expect(() => migrate(db, bad)).toThrow(/foreign key/i);
    expect(schemaVersion(db)).toBe(0);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });
});
