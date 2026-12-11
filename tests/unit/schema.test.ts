import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { boot, type Core } from '../../src/main/boot.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';

/** The 24 tables in architecture/gen.py SCHEMA, by group. */
const DESIGN_TABLES = [
  // Knowledge graph
  'sources',
  'extraction_queue',
  'passages',
  'concepts',
  'claims',
  'claim_passages',
  'concept_edges',
  'findings',
  'finding_messages',
  // Courses
  'courses',
  'course_sources',
  'problems',
  'problem_prereqs',
  'cases',
  'case_concepts',
  // Learning
  'sessions',
  'messages',
  'attachments',
  'evidence',
  'review_queue',
  // App
  'settings',
  'voice_models',
  'agent_runs',
  'prompt_versions',
] as const;

const Names = z.array(z.object({ name: z.string() }));
const Ids = z.array(z.object({ passage_id: z.string() }));

/** 26-character ULID-shaped ids: a fixed prefix and a counter. */
function id(n: number): string {
  return `01J0000000000000000000${String(n).padStart(4, '0')}`;
}
const SHA = 'a'.repeat(64);
const T = 1_765_000_000_000;

function fresh(): Db {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

function tables(db: Db, type: 'table' | 'virtual'): string[] {
  const rows = db
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all(type);
  return Names.parse(rows).map((r) => r.name);
}

/** One valid row in every table, so constraint tests change exactly one thing. */
function seed(db: Db): void {
  const run = (sql: string, ...params: unknown[]): void => {
    db.prepare(sql).run(...params);
  };
  run(
    "INSERT INTO sources VALUES (?, 'note', 'Caching', 'notes/07.md', NULL, ?, 'approved', ?)",
    id(1),
    SHA,
    T,
  );
  run(
    'INSERT INTO extraction_queue (source_id, sha256, queued_at) VALUES (?, ?, ?)',
    id(1),
    SHA,
    T,
  );
  run(
    "INSERT INTO passages (id, source_id, heading, ord, text, start_offset, end_offset) VALUES (?, ?, '07 Caching › Eviction', 0, 'LRU evicts', 0, 10)",
    id(2),
    id(1),
  );
  run("INSERT INTO concepts VALUES (?, 'cache-aside', 'read through', 'verified', 'notes')", id(3));
  run(
    "INSERT INTO agent_runs VALUES (?, 'extractor', 'claude-x', 'high', NULL, 1, 10, 5, 0, 0, 'end_turn', NULL, 120, ?)",
    id(4),
    T,
  );
  run(
    "INSERT INTO claims VALUES (?, ?, 'misses load from the db', 'mentions the miss path', 'active', ?)",
    id(5),
    id(3),
    id(4),
  );
  run('INSERT INTO claim_passages VALUES (?, ?)', id(5), id(2));
  run(
    "INSERT INTO concepts VALUES (?, 'write-through', 'write both', 'unverified', 'explore')",
    id(6),
  );
  run("INSERT INTO concept_edges VALUES (?, ?, 'prereq')", id(3), id(6));
  run(
    "INSERT INTO findings VALUES (?, 'dispute', ?, ?, 'contradicts p2', 'open', NULL)",
    id(7),
    id(5),
    id(2),
  );
  run("INSERT INTO finding_messages VALUES (?, ?, 'user', 'I disagree', ?)", id(8), id(7), T);
  run("INSERT INTO courses VALUES (?, 'Caching', 'sharp', 'notes', 0, ?, NULL)", id(9), T);
  run('INSERT INTO course_sources VALUES (?, ?)', id(9), id(1));
  run(
    "INSERT INTO problems VALUES (?, ?, 1, 'Reads are still too slow', 'problem', 0.5, 1.5)",
    id(10),
    id(9),
  );
  run("INSERT INTO problems VALUES (?, ?, 2, 'Stale reads', 'problem', 1.0, 2.0)", id(11), id(9));
  run('INSERT INTO problem_prereqs VALUES (?, ?)', id(11), id(10));
  run(
    "INSERT INTO cases VALUES (?, ?, 1, 'Slow feed', 'a feed app', 'p99 is 2 s', 'no cache', NULL, 'ready')",
    id(12),
    id(10),
  );
  run("INSERT INTO case_concepts VALUES (?, ?, 'target')", id(12), id(3));
  run("INSERT INTO attachments VALUES (?, ?, 'image/png', 'attachments/a.png', 1024)", id(13), SHA);
  run(
    "INSERT INTO sessions VALUES (?, 'case', ?, ?, 'why slow?', ?, 'open', NULL, NULL, '', ?)",
    id(14),
    id(9),
    id(12),
    id(13),
    T,
  );
  run(
    "INSERT INTO messages VALUES (?, ?, 'user', 'it misses', NULL, NULL, 'typed', 0, NULL, ?)",
    id(15),
    id(14),
    T,
  );
  run(
    "INSERT INTO evidence VALUES (?, ?, ?, ?, 'explained', 'solid', 0, 'named the miss path', ?, ?)",
    id(16),
    id(5),
    id(14),
    id(15),
    id(4),
    T,
  );
  run("INSERT INTO review_queue VALUES (?, ?, 1.0, 'solid')", id(5), T);
  run("INSERT INTO settings VALUES ('theme', '\"dark\"')");
  run(
    "INSERT INTO voice_models VALUES (?, 'piper', '/models/a.onnx', ?, 22050, ?)",
    id(17),
    SHA,
    T,
  );
  run("INSERT INTO prompt_versions VALUES ('tutor', 1, 'You are a tutor.', ?)", T);
}

let core: Core | undefined;
afterEach(async () => {
  await core?.close();
  core = undefined;
});

describe('schema on launch', () => {
  it('creates tutor.db with exactly the 24 design tables, passages_fts and spans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apoco-schema-'));
    core = await boot({ APOCO_DATA_DIR: dir, APOCO_ENV: 'ci' });
    expect(core.db.name).toBe(join(dir, 'tutor.db'));
    expect(tables(core.db, 'table')).toEqual([...DESIGN_TABLES, 'spans'].sort());
    expect(DESIGN_TABLES).toHaveLength(24);
    expect(tables(core.db, 'virtual')).toEqual(['passages_fts']);
  });

  it('records the schema version and migrations applied on the app.boot span', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apoco-schema-'));
    core = await boot({ APOCO_DATA_DIR: dir, APOCO_ENV: 'ci' });
    const row = z
      .object({ attributes: z.string() })
      .parse(core.db.prepare("SELECT attributes FROM spans WHERE name = 'app.boot'").get());
    expect(JSON.parse(row.attributes)).toMatchObject({
      'db.schema_version': 8,
      'db.migrations_applied': 8,
    });
  });

  it('has foreign keys on after openDb', () => {
    const db = fresh();
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('accepts one valid row in every table with no foreign key violations', () => {
    const db = fresh();
    seed(db);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    for (const t of DESIGN_TABLES) {
      const row = db.prepare(`SELECT count(*) AS n FROM ${t}`).get();
      expect(row, t).not.toEqual({ n: 0 });
    }
  });
});

describe('foreign keys', () => {
  it.each([
    [
      'passage with an unknown source',
      "INSERT INTO passages (id, source_id, heading, ord, text, start_offset, end_offset) VALUES (?, ?, 'h', 1, 't', 0, 1)",
    ],
    [
      'claim with an unknown concept',
      `INSERT INTO claims VALUES (?, ?, 't', 'r', 'active', '${id(4)}')`,
    ],
    [
      'message in an unknown session',
      "INSERT INTO messages VALUES (?, ?, 'user', 't', NULL, NULL, 'typed', 0, NULL, 1)",
    ],
  ])('rejects a %s', (_name, sql) => {
    const db = fresh();
    seed(db);
    expect(() => db.prepare(sql).run(id(100), id(999))).toThrow(/FOREIGN KEY constraint failed/);
  });

  it('rejects evidence whose message belongs to a different session', () => {
    const db = fresh();
    seed(db);
    db.prepare(
      "INSERT INTO sessions VALUES (?, 'ask', NULL, NULL, 'q', NULL, 'open', NULL, NULL, '', 1)",
    ).run(id(200));
    expect(() =>
      db
        .prepare("INSERT INTO evidence VALUES (?, ?, ?, ?, 'recalled', 'miss', 0, 'n', ?, 1)")
        .run(id(201), id(5), id(200), id(15), id(4)),
    ).toThrow(/FOREIGN KEY constraint failed/);
  });

  it('refuses to delete a claim that evidence points at', () => {
    const db = fresh();
    seed(db);
    expect(() => db.prepare('DELETE FROM claims WHERE id = ?').run(id(5))).toThrow(
      /FOREIGN KEY constraint failed/,
    );
  });
});

describe('CHECK constraints', () => {
  it.each([
    ['sources', 'kind'],
    ['sources', 'status'],
    ['concepts', 'status'],
    ['concepts', 'origin'],
    ['claims', 'status'],
    ['concept_edges', 'kind'],
    ['findings', 'kind'],
    ['findings', 'status'],
    ['finding_messages', 'role'],
    ['courses', 'intensity'],
    ['courses', 'source_mode'],
    ['problems', 'kind'],
    ['cases', 'status'],
    ['case_concepts', 'role'],
    ['sessions', 'kind'],
    ['sessions', 'status'],
    ['messages', 'role'],
    ['messages', 'via'],
    ['attachments', 'mime'],
    ['review_queue', 'last_result'],
    ['voice_models', 'kind'],
    ['agent_runs', 'effort'],
    ['agent_runs', 'stop_reason'],
  ])('rejects a value outside the enum for %s.%s', (table, column) => {
    const db = fresh();
    seed(db);
    const update = db.prepare(`UPDATE ${table} SET ${column} = 'bogus'`);
    expect(() => update.run()).toThrow(/CHECK constraint failed/);
  });

  it.each([
    ['courses', 'outline_locked'],
    ['messages', 'interrupted'],
  ])('rejects a flag other than 0 or 1 for %s.%s', (table, column) => {
    const db = fresh();
    seed(db);
    expect(() => db.prepare(`UPDATE ${table} SET ${column} = 2`).run()).toThrow(
      /CHECK constraint failed/,
    );
  });

  it.each([
    ['evidence.kind', "'guessed', 'solid', 0"],
    ['evidence.result', "'explained', 'great', 0"],
    ['evidence.hinted', "'explained', 'solid', 2"],
  ])('rejects a bad %s on insert', (_name, values) => {
    const db = fresh();
    seed(db);
    expect(() =>
      db
        .prepare(`INSERT INTO evidence VALUES (?, ?, ?, ?, ${values}, 'n', ?, 1)`)
        .run(id(300), id(5), id(14), id(15), id(4)),
    ).toThrow(/CHECK constraint failed/);
  });

  it.each([
    [
      'an id that is not ULID-length',
      "UPDATE concepts SET id = 'short' WHERE name = 'write-through'",
    ],
    ['a non-JSON setting', "UPDATE settings SET value = 'dark'"],
    ['an open finding with resolved_at', 'UPDATE findings SET resolved_at = 1'],
    ['a dismissed finding without resolved_at', "UPDATE findings SET status = 'dismissed'"],
    ['a self-edge between concepts', 'UPDATE concept_edges SET to_id = from_id'],
    ['a summary without summary_upto', "UPDATE sessions SET summary = 's'"],
    [
      'an explore course in sharp mode before its outline is locked',
      "UPDATE courses SET source_mode = 'explore'",
    ],
    ['a sha256 that is not 64 hex chars', "UPDATE attachments SET sha256 = 'abc'"],
    ['an agent run with neither stop_reason nor error', 'UPDATE agent_runs SET stop_reason = NULL'],
  ])('rejects %s', (_name, sql) => {
    const db = fresh();
    seed(db);
    expect(() => db.prepare(sql).run()).toThrow(/CHECK constraint failed/);
  });
});

describe('evidence is append-only', () => {
  const evidenceRow = (db: Db): unknown => db.prepare('SELECT * FROM evidence').all();

  it('rejects UPDATE', () => {
    const db = fresh();
    seed(db);
    const before = evidenceRow(db);
    expect(() => db.prepare("UPDATE evidence SET result = 'miss'").run()).toThrow(
      /evidence is append-only/,
    );
    expect(evidenceRow(db)).toEqual(before);
  });

  it('rejects DELETE', () => {
    const db = fresh();
    seed(db);
    expect(() => db.prepare('DELETE FROM evidence').run()).toThrow(/evidence is append-only/);
    expect(evidenceRow(db)).toHaveLength(1);
  });

  it('rejects INSERT OR REPLACE over an existing row', () => {
    const db = fresh();
    seed(db);
    const before = evidenceRow(db);
    expect(() =>
      db
        .prepare(
          "INSERT OR REPLACE INTO evidence VALUES (?, ?, ?, ?, 'quiz', 'miss', 1, 'x', ?, 2)",
        )
        .run(id(16), id(5), id(14), id(15), id(4)),
    ).toThrow(/evidence is append-only/);
    expect(evidenceRow(db)).toEqual(before);
  });

  it('still accepts new rows', () => {
    const db = fresh();
    seed(db);
    db.prepare("INSERT INTO evidence VALUES (?, ?, ?, ?, 'quiz', 'partial', 1, 'n', ?, 2)").run(
      id(17),
      id(5),
      id(14),
      id(15),
      id(4),
    );
    expect(evidenceRow(db)).toHaveLength(2);
  });
});

describe('passages_fts', () => {
  const search = (db: Db, q: string): string[] =>
    Ids.parse(
      db
        .prepare('SELECT passage_id FROM passages_fts WHERE passages_fts MATCH ? ORDER BY rank')
        .all(q),
    ).map((r) => r.passage_id);

  it('finds passages by heading or text and follows updates and deletes', () => {
    const db = fresh();
    seed(db);
    db.prepare(
      "INSERT INTO passages (id, source_id, heading, ord, text, start_offset, end_offset) VALUES (?, ?, '08 Sharding', 1, 'Consistent hashing spreads keys', 0, 31)",
    ).run(id(400), id(1));

    expect(search(db, 'evicts')).toEqual([id(2)]);
    expect(search(db, 'evict')).toEqual([id(2)]); // porter stemming
    expect(search(db, 'sharding')).toEqual([id(400)]);
    expect(search(db, 'hashing AND keys')).toEqual([id(400)]);

    db.prepare("UPDATE passages SET text = 'Rendezvous hashing' WHERE id = ?").run(id(400));
    expect(search(db, 'consistent')).toEqual([]);
    expect(search(db, 'rendezvous')).toEqual([id(400)]);

    db.prepare('DELETE FROM passages WHERE id = ?').run(id(400));
    expect(search(db, 'rendezvous')).toEqual([]);
    expect(search(db, 'evicts')).toEqual([id(2)]);
  });
});
