import { describe, expect, it } from 'vitest';
import { migrate, openDb, schemaVersion, type Db } from '../../src/main/db/db.js';
import { migrations } from '../../src/main/db/migrations.js';
import { NOTE_FAILURES } from '../../src/shared/notesIpc.js';

// Written from notes-02c: extraction spends tokens, so each queued hash records its tries
// (at most 2) and when the next may start, in the database so a relaunch doesn't reset them.

const TRIES_ID = 8;
const SOURCE = '01J0000000000000000000SRC1';
const SHA = 'b'.repeat(64);

function at(version: number): Db {
  const db = openDb(':memory:');
  migrate(
    db,
    migrations.filter((m) => m.id <= version),
  );
  expect(schemaVersion(db)).toBe(version);
  return db;
}

function queued(db: Db): void {
  db.prepare(
    `INSERT INTO sources (id, kind, title, path, url, sha256, status, added_at)
     VALUES (?, 'note', 'a.md', '/notes/a.md', NULL, ?, 'approved', 1)`,
  ).run(SOURCE, SHA);
  db.prepare('INSERT INTO extraction_queue (source_id, sha256, queued_at) VALUES (?, ?, 2)').run(
    SOURCE,
    SHA,
  );
}

describe('migration 8: extraction_queue tries', () => {
  it('is the last migration', () => {
    expect(migrations.map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('gives a row queued before it no tries and no retry time', () => {
    const db = at(TRIES_ID - 1);
    queued(db);
    migrate(db);
    expect(schemaVersion(db)).toBe(TRIES_ID);
    expect(db.prepare('SELECT * FROM extraction_queue').all()).toEqual([
      { source_id: SOURCE, sha256: SHA, queued_at: 2, tries: 0, retry_at: null, failure: null },
    ]);
  });

  it('refuses negative tries', () => {
    const db = at(TRIES_ID);
    queued(db);
    expect(() => db.prepare('UPDATE extraction_queue SET tries = -1').run()).toThrow(/CHECK/);
  });

  it('takes only a known reason for giving up', () => {
    const db = at(TRIES_ID);
    queued(db);
    for (const reason of NOTE_FAILURES)
      db.prepare('UPDATE extraction_queue SET failure = ?').run(reason);
    expect(() =>
      db.prepare("UPDATE extraction_queue SET failure = 'some note text'").run(),
    ).toThrow(/CHECK/);
  });
});
