import { describe, expect, it } from 'vitest';
import { migrate, openDb, schemaVersion, type Db } from '../../src/main/db/db.js';
import { migrations } from '../../src/main/db/migrations.js';

const SHA = 'c'.repeat(64);
const SOURCE = '01J000000000000000000SRC01';
const PASSAGE = '01J000000000000000000PAS01';
const RUN = '01J000000000000000000RUN01';
const CONCEPT = '01J000000000000000000CON01';
const CLAIM = '01J000000000000000000CLM01';
const FINDING = '01J000000000000000000FND01';

/** The migration that rebuilds passages with offsets. */
const OFFSETS_ID = 6;

function at(version: number): Db {
  const db = openDb(':memory:');
  migrate(
    db,
    migrations.filter((m) => m.id <= version),
  );
  expect(schemaVersion(db)).toBe(version);
  return db;
}

const insertPassage = (db: Db, id: string, ord: number, supersededAt: number | null = null) =>
  db
    .prepare(
      `INSERT INTO passages (id, source_id, heading, ord, text, start_offset, end_offset, superseded_at)
       VALUES (?, ?, 'h', ?, 'some text', 0, 9, ?)`,
    )
    .run(id, SOURCE, ord, supersededAt);

describe('migration 6: passage offsets', () => {
  it('comes after migration 5', () => {
    expect(migrations.map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(migrations.find((m) => m.id === OFFSETS_ID)?.sql).toContain('passages_new');
  });

  it('keeps passages from schema 5 with their citations, findings and search', () => {
    const db = at(5);
    db.prepare(
      `INSERT INTO sources (id, kind, title, path, sha256, status, added_at)
       VALUES (?, 'note', 't', '/n.md', ?, 'approved', 1)`,
    ).run(SOURCE, SHA);
    db.prepare("INSERT INTO passages VALUES (?, ?, 'Caching › Eviction', 0, 'LRU evicts')").run(
      PASSAGE,
      SOURCE,
    );
    db.prepare(
      "INSERT INTO agent_runs VALUES (?, 'extractor', 'm', 'high', NULL, 1, 1, 1, 0, 0, 'end_turn', NULL, 1, 1)",
    ).run(RUN);
    db.prepare("INSERT INTO concepts VALUES (?, 'LRU', 's', 'verified', 'notes')").run(CONCEPT);
    db.prepare("INSERT INTO claims VALUES (?, ?, 't', 'r', 'active', ?)").run(CLAIM, CONCEPT, RUN);
    db.prepare('INSERT INTO claim_passages VALUES (?, ?)').run(CLAIM, PASSAGE);
    db.prepare("INSERT INTO findings VALUES (?, 'orphan', NULL, ?, 'd', 'open', NULL)").run(
      FINDING,
      PASSAGE,
    );

    expect(migrate(db)).toBe(migrations.length - 5);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    // A row written before offsets existed spans its own text.
    expect(db.prepare('SELECT * FROM passages').all()).toEqual([
      {
        id: PASSAGE,
        source_id: SOURCE,
        heading: 'Caching › Eviction',
        ord: 0,
        text: 'LRU evicts',
        start_offset: 0,
        end_offset: 10,
        superseded_at: null,
      },
    ]);
    // Citations and findings still point at it through live foreign keys.
    expect(() => db.prepare('DELETE FROM passages').run()).toThrow(/FOREIGN KEY constraint failed/);
    expect(() =>
      db
        .prepare('INSERT INTO claim_passages VALUES (?, ?)')
        .run(CLAIM, '01J0000000000000000000NOPE'),
    ).toThrow(/FOREIGN KEY constraint failed/);
    // The index triggers are back on the new table.
    const search = (q: string) =>
      db.prepare('SELECT passage_id FROM passages_fts WHERE passages_fts MATCH ?').all(q);
    expect(search('lru')).toEqual([{ passage_id: PASSAGE }]);
    db.prepare("UPDATE passages SET text = 'FIFO drops' WHERE id = ?").run(PASSAGE);
    expect(search('lru')).toEqual([]);
    expect(search('fifo')).toEqual([{ passage_id: PASSAGE }]);
  });

  it('lets one current passage hold each place in a source, beside superseded ones', () => {
    const db = at(OFFSETS_ID);
    db.prepare(
      `INSERT INTO sources (id, kind, title, path, sha256, status, added_at)
       VALUES (?, 'note', 't', '/n.md', ?, 'approved', 1)`,
    ).run(SOURCE, SHA);
    insertPassage(db, '01J000000000000000000PAS01', 0);
    insertPassage(db, '01J000000000000000000PAS02', 0, 5);
    insertPassage(db, '01J000000000000000000PAS03', 0, 6);
    expect(() => insertPassage(db, '01J000000000000000000PAS04', 0)).toThrow(
      /UNIQUE constraint failed/,
    );
  });

  it.each([
    ['a negative start', 'start_offset', -1],
    ['an end before the start', 'start_offset', 10],
  ])('rejects %s', (_name, column, value) => {
    const db = at(OFFSETS_ID);
    db.prepare(
      `INSERT INTO sources (id, kind, title, path, sha256, status, added_at)
       VALUES (?, 'note', 't', '/n.md', ?, 'approved', 1)`,
    ).run(SOURCE, SHA);
    insertPassage(db, PASSAGE, 0);
    expect(() =>
      db.prepare(`UPDATE passages SET ${column} = ? WHERE id = ?`).run(value, PASSAGE),
    ).toThrow(/CHECK constraint failed/);
  });

  it.each([
    ['an empty span over text', 'some text', 4, 4],
    ['empty text away from the start', '', 3, 3],
    ['empty text with a non-empty span', '', 0, 2],
  ])('refuses a new passage with %s', (_name, text, start, end) => {
    const db = at(OFFSETS_ID);
    db.prepare(
      `INSERT INTO sources (id, kind, title, path, sha256, status, added_at)
       VALUES (?, 'note', 't', '/n.md', ?, 'approved', 1)`,
    ).run(SOURCE, SHA);
    expect(() =>
      db
        .prepare(
          `INSERT INTO passages (id, source_id, heading, ord, text, start_offset, end_offset)
           VALUES (?, ?, 'h', 0, ?, ?, ?)`,
        )
        .run(PASSAGE, SOURCE, text, start, end),
    ).toThrow(/CHECK constraint failed/);
  });

  it('measures rows from schema 5 in UTF-16 code units, empty text included', () => {
    const db = at(5);
    db.prepare(
      `INSERT INTO sources (id, kind, title, path, sha256, status, added_at)
       VALUES (?, 'note', 't', '/n.md', ?, 'approved', 1)`,
    ).run(SOURCE, SHA);
    const legacy = [
      ['01J000000000000000000PAS01', '😀 naïve 東京'],
      ['01J000000000000000000PAS02', ''],
    ] as const;
    legacy.forEach(([id, text], ord) => {
      db.prepare("INSERT INTO passages VALUES (?, ?, 'h', ?, ?)").run(id, SOURCE, ord, text);
    });
    migrate(db);
    expect(
      db.prepare('SELECT id, text, start_offset, end_offset FROM passages ORDER BY ord').all(),
    ).toEqual(legacy.map(([id, text]) => ({ id, text, start_offset: 0, end_offset: text.length })));
    expect(legacy[0][1].length).toBe(11);
  });

  it('rolls back whole when a later step of the batch fails', () => {
    const db = at(5);
    db.prepare(
      `INSERT INTO sources (id, kind, title, path, sha256, status, added_at)
       VALUES (?, 'note', 't', '/n.md', ?, 'approved', 1)`,
    ).run(SOURCE, SHA);
    db.prepare("INSERT INTO passages VALUES (?, ?, 'h', 0, 'LRU evicts')").run(PASSAGE, SOURCE);
    const broken = [...migrations, { id: 99, name: 'broken', sql: 'THIS IS NOT SQL;' }];
    expect(() => migrate(db, broken)).toThrow(/syntax error/);

    expect(schemaVersion(db)).toBe(5);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    const columns = db.prepare("SELECT name FROM pragma_table_info('passages')").all();
    expect(columns).toEqual(
      ['id', 'source_id', 'heading', 'ord', 'text'].map((name) => ({ name })),
    );
    expect(
      db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'passages%' ORDER BY name").all(),
    ).toEqual(
      [
        'passages',
        'passages_fts',
        'passages_fts_config',
        'passages_fts_content',
        'passages_fts_data',
        'passages_fts_delete',
        'passages_fts_docsize',
        'passages_fts_idx',
        'passages_fts_insert',
        'passages_fts_update',
      ].map((name) => ({ name })),
    );
    // The old triggers still index the old table.
    db.prepare("UPDATE passages SET text = 'FIFO drops' WHERE id = ?").run(PASSAGE);
    expect(
      db.prepare("SELECT passage_id FROM passages_fts WHERE passages_fts MATCH 'fifo'").all(),
    ).toEqual([{ passage_id: PASSAGE }]);
    // And the real batch still applies afterwards.
    expect(migrate(db)).toBe(migrations.length - 5);
  });
});
