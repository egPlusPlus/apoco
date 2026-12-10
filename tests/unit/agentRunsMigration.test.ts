import { describe, expect, it } from 'vitest';
import { STOP_REASONS } from '../../src/main/claude/agents.js';
import { migrate, openDb, schemaVersion, type Db } from '../../src/main/db/db.js';
import { migrations } from '../../src/main/db/migrations.js';

const RUN_ID = '01J0000000000000000000RUN1';
const SESSION_ID = '01J00000000000000000000SES';
const MESSAGE_ID = '01J00000000000000000000MSG';

function insertRun(db: Db, id: string, stopReason: string): void {
  db.prepare(
    `INSERT INTO agent_runs VALUES (?, 'tutor', 'claude-opus-5-5', 'medium', NULL, 0, 1, 2, 3, 4, ?, NULL, 5, 6)`,
  ).run(id, stopReason);
}

/** A database at schema 2 (db-01) with an agent run that a message points at. */
function atVersion2(): Db {
  const db = openDb(':memory:');
  migrate(
    db,
    migrations.filter((m) => m.id <= 2),
  );
  insertRun(db, RUN_ID, 'end_turn');
  db.prepare(
    `INSERT INTO sessions (id, kind, origin_text, status, updated_at) VALUES (?, 'ask', 'o', 'open', 1)`,
  ).run(SESSION_ID);
  db.prepare(
    `INSERT INTO messages (id, session_id, role, text, via, agent_run_id, created_at)
     VALUES (?, ?, 'tutor', 't', 'typed', ?, 1)`,
  ).run(MESSAGE_ID, SESSION_ID, RUN_ID);
  return db;
}

describe('agent_runs.stop_reason', () => {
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

  it('widening keeps existing runs, the rows that point at them, indexes and foreign keys', () => {
    const db = atVersion2();
    migrate(db);
    expect(schemaVersion(db)).toBe(migrations.at(-1)?.id);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.prepare('SELECT id, stop_reason, cache_write FROM agent_runs').all()).toEqual([
      { id: RUN_ID, stop_reason: 'end_turn', cache_write: 4 },
    ]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'agent_runs' AND sql IS NOT NULL ORDER BY name",
      )
      .all();
    expect(indexes).toEqual([{ name: 'agent_runs_created' }, { name: 'agent_runs_session' }]);
    // The message still points at the run through a live foreign key.
    expect(() => db.prepare('DELETE FROM agent_runs').run()).toThrow(
      /FOREIGN KEY constraint failed/,
    );
    insertRun(db, '01J0000000000000000000NEW1', 'model_context_window_exceeded');
  });

  it('migrate refuses to commit a batch that leaves a dangling foreign key', () => {
    const db = openDb(':memory:');
    const bad = [
      ...migrations.filter((m) => m.id <= 2),
      {
        id: 3,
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
