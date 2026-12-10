import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { splitNote } from '../../src/main/notes/passageSplit.js';
import {
  ftsQuery,
  replaceSourcePassages,
  searchPassages,
} from '../../src/main/notes/passageStore.js';

const SHA = 'b'.repeat(64);
const T = 1_765_000_000_000;
const SOURCE = '01J000000000000000000SRC01';
const OTHER = '01J000000000000000000SRC02';
const RUN = '01J000000000000000000RUN01';
const CONCEPT = '01J000000000000000000CON01';
const CLAIM = '01J000000000000000000CLM01';

const NOTE = [
  '# 07 Caching',
  'Caches keep hot data close.',
  '## Eviction',
  'LRU evicts the least recently used entry when the cache is full.',
  '## Cache-aside',
  'On a miss the app reads the database, then fills the cache. Café owners love it.',
].join('\n');

function fresh(): Db {
  const db = openDb(':memory:');
  migrate(db);
  for (const id of [SOURCE, OTHER]) {
    db.prepare(
      `INSERT INTO sources (id, kind, title, path, sha256, status, added_at)
       VALUES (?, 'note', 't', ?, ?, 'approved', ?)`,
    ).run(id, `/notes/${id}.md`, SHA, T);
  }
  return db;
}

/** Ids handed out in order: P0001, P0002, … */
function ids(prefix = 'P'): () => string {
  let n = 0;
  return () => `01J0000000000000000${prefix}${String(++n).padStart(6, '0')}`;
}

const Row = z.object({
  id: z.string(),
  source_id: z.string(),
  heading: z.string(),
  ord: z.number(),
  start_offset: z.number(),
  end_offset: z.number(),
  text: z.string(),
  superseded_at: z.number().nullable(),
});

function rows(db: Db, sourceId = SOURCE) {
  return z
    .array(Row)
    .parse(
      db
        .prepare('SELECT * FROM passages WHERE source_id = ? ORDER BY superseded_at, ord')
        .all(sourceId),
    );
}

function ftsCount(db: Db): number {
  return z
    .object({ n: z.number() })
    .parse(db.prepare('SELECT count(*) AS n FROM passages_fts').get()).n;
}

const hitIds = (db: Db, q: string) => searchPassages(db, q).map((h) => h.passageId);

describe('replaceSourcePassages', () => {
  it('writes the split passages with their order, heading path and offsets', () => {
    const db = fresh();
    const split = splitNote(NOTE);
    const result = replaceSourcePassages(db, SOURCE, split, { newId: ids(), now: T });
    expect(result).toEqual({
      ids: [
        '01J0000000000000000P000001',
        '01J0000000000000000P000002',
        '01J0000000000000000P000003',
      ],
      deleted: 0,
      superseded: 0,
    });
    expect(rows(db)).toEqual(
      split.map((p, i) => ({
        id: result.ids.at(i),
        source_id: SOURCE,
        heading: p.heading,
        ord: p.ord,
        start_offset: p.start,
        end_offset: p.end,
        text: p.text,
        superseded_at: null,
      })),
    );
    expect(rows(db).map((r) => NOTE.slice(r.start_offset, r.end_offset))).toEqual(
      split.map((p) => p.text),
    );
  });

  it('replaces the source’s passages, and only that source’s, in the index too', () => {
    const db = fresh();
    replaceSourcePassages(db, SOURCE, splitNote(NOTE), { newId: ids('A'), now: T });
    replaceSourcePassages(db, OTHER, splitNote('# Sharding\nConsistent hashing spreads keys'), {
      newId: ids('B'),
      now: T,
    });
    const result = replaceSourcePassages(
      db,
      SOURCE,
      splitNote('# Queues\nBackpressure slows producers'),
      {
        newId: ids('C'),
        now: T,
      },
    );
    expect(result).toEqual({ ids: ['01J0000000000000000C000001'], deleted: 3, superseded: 0 });
    expect(rows(db).map((r) => [r.heading, r.text])).toEqual([
      ['Queues', 'Backpressure slows producers'],
    ]);
    expect(rows(db, OTHER)).toHaveLength(1);
    expect(hitIds(db, 'evicts')).toEqual([]);
    expect(hitIds(db, 'backpressure')).toEqual(['01J0000000000000000C000001']);
    expect(hitIds(db, 'consistent hashing')).toEqual(['01J0000000000000000B000001']);
    expect(ftsCount(db)).toBe(2);
  });

  it('keeps a passage a claim cites, marked superseded and out of search', () => {
    const db = fresh();
    const first = replaceSourcePassages(db, SOURCE, splitNote(NOTE), { newId: ids('A'), now: T });
    db.prepare(
      "INSERT INTO agent_runs VALUES (?, 'extractor', 'm', 'high', NULL, 1, 1, 1, 0, 0, 'end_turn', NULL, 1, 1)",
    ).run(RUN);
    db.prepare("INSERT INTO concepts VALUES (?, 'LRU', 's', 'unverified', 'notes')").run(CONCEPT);
    db.prepare("INSERT INTO claims VALUES (?, ?, 't', 'r', 'dismissed', ?)").run(
      CLAIM,
      CONCEPT,
      RUN,
    );
    const cited = first.ids[1];
    db.prepare('INSERT INTO claim_passages VALUES (?, ?)').run(CLAIM, cited);

    const second = replaceSourcePassages(db, SOURCE, splitNote(NOTE), {
      newId: ids('B'),
      now: T + 5,
    });
    expect([second.ids.length, second.deleted, second.superseded]).toEqual([3, 2, 1]);
    const all = rows(db);
    expect(all.filter((r) => r.superseded_at === null).map((r) => r.ord)).toEqual([0, 1, 2]);
    expect(all.filter((r) => r.superseded_at !== null)).toEqual([
      expect.objectContaining({ id: cited, ord: 1, superseded_at: T + 5 }),
    ]);
    expect(hitIds(db, 'evicts')).toEqual([second.ids[1]]);

    // Replaced again: the superseded passage stays as it was.
    replaceSourcePassages(db, SOURCE, [], { newId: ids('C'), now: T + 9 });
    expect(rows(db)).toEqual([expect.objectContaining({ id: cited, superseded_at: T + 5 })]);
  });

  it('keeps a passage a finding points at', () => {
    const db = fresh();
    const first = replaceSourcePassages(db, SOURCE, splitNote(NOTE), { newId: ids('A'), now: T });
    db.prepare(
      "INSERT INTO findings VALUES ('01J000000000000000000FND01', 'orphan', NULL, ?, 'd', 'open', NULL)",
    ).run(first.ids[0]);
    expect(replaceSourcePassages(db, SOURCE, [], { now: T })).toEqual({
      ids: [],
      deleted: 2,
      superseded: 1,
    });
  });

  it('changes nothing when a write fails part-way', () => {
    const db = fresh();
    replaceSourcePassages(db, SOURCE, splitNote(NOTE), { newId: ids('A'), now: T });
    const before = rows(db);
    // The second new passage gets the first one's id: its insert fails after others ran.
    const same = () => '01J0000000000000000D000001';
    expect(() =>
      replaceSourcePassages(db, SOURCE, splitNote(NOTE), { newId: same, now: T }),
    ).toThrow(/UNIQUE constraint failed/);
    expect(rows(db)).toEqual(before);
    expect(hitIds(db, 'evicts')).toEqual([before[1]?.id]);
    expect(ftsCount(db)).toBe(3);
  });

  it('refuses passages that are out of order or whose offsets do not fit their text', () => {
    const db = fresh();
    const good = { heading: 'h', ord: 0, start: 0, end: 4, text: 'text' };
    for (const bad of [
      [{ ...good, ord: 1 }],
      [good, good],
      [{ ...good, end: 5 }],
      [{ ...good, start: 4, end: 4, text: '' }],
      [{ ...good, start: -1, end: 3 }],
    ]) {
      expect(() => replaceSourcePassages(db, SOURCE, bad, { now: T })).toThrow(RangeError);
    }
    expect(rows(db)).toEqual([]);
  });
});

describe('searchPassages', () => {
  function seeded(): Db {
    const db = fresh();
    replaceSourcePassages(db, SOURCE, splitNote(NOTE), { newId: ids('A'), now: T });
    return db;
  }

  it('finds passages by text or heading, stemmed and without diacritics', () => {
    const db = seeded();
    const [hit] = searchPassages(db, 'evict');
    expect(hit).toEqual({
      passageId: '01J0000000000000000A000002',
      sourceId: SOURCE,
      heading: '07 Caching › Eviction',
      ord: 1,
      startOffset: NOTE.indexOf('LRU'),
      endOffset: NOTE.indexOf('full.') + 5,
      text: 'LRU evicts the least recently used entry when the cache is full.',
    });
    expect(hitIds(db, 'Eviction')).toEqual(['01J0000000000000000A000002']);
    expect(hitIds(db, 'cafe')).toEqual(['01J0000000000000000A000003']);
    expect(hitIds(db, 'cache-aside')).toEqual(['01J0000000000000000A000003']);
    expect(hitIds(db, 'database cache')).toEqual(['01J0000000000000000A000003']);
  });

  it('treats the query as plain words: FTS5 syntax is never interpreted', () => {
    const db = seeded();
    // Unsanitised, each of these is an FTS5 syntax error or a different query.
    for (const q of [
      '"',
      'evicts"',
      'AND',
      'NEAR(lru evicts)',
      'heading:eviction',
      '*',
      'lru OR',
      ')',
      '-lru',
      '^lru',
      "l'ru",
      '{heading}: x',
    ]) {
      expect(() => searchPassages(db, q), q).not.toThrow();
    }
    // OR is a word to match, not an operator: no passage has "or" in it.
    expect(hitIds(db, 'evicts OR database')).toEqual([]);
    // A column filter becomes a two-word phrase, which no passage holds.
    expect(hitIds(db, 'heading:eviction')).toEqual([]);
    expect(hitIds(db, 'NEAR(lru evicts)')).toEqual([]);
    expect(hitIds(db, 'lru*')).toEqual(['01J0000000000000000A000002']);
  });

  it('orders equal matches by source, then by place in the source', () => {
    const db = fresh();
    const same = '# Same\nIdentical words here\n# Same\nIdentical words here';
    // OTHER is written first, so index order alone would list it first.
    const other = replaceSourcePassages(db, OTHER, splitNote(same), { newId: ids('B'), now: T });
    const mine = replaceSourcePassages(db, SOURCE, splitNote(same), { newId: ids('A'), now: T });
    expect(hitIds(db, 'identical')).toEqual([...mine.ids, ...other.ids]);
  });

  it('gives nothing for a query with no words', () => {
    const db = seeded();
    expect(searchPassages(db, '')).toEqual([]);
    expect(searchPassages(db, '  *"()  ')).toEqual([]);
  });

  it('honours the limit, best match first, and refuses a silly one', () => {
    const db = seeded();
    expect(searchPassages(db, 'cache', 1)).toHaveLength(1);
    expect(searchPassages(db, 'cache').length).toBeGreaterThan(1);
    expect(() => searchPassages(db, 'cache', 0)).toThrow(RangeError);
    expect(() => searchPassages(db, 'cache', 10_000)).toThrow(RangeError);
  });
});

describe('ftsQuery', () => {
  it('quotes each word as a phrase, joining a word’s parts', () => {
    expect(ftsQuery('LRU evicts')).toBe('"LRU" "evicts"');
    expect(ftsQuery('cache-aside')).toBe('"cache aside"');
    expect(ftsQuery('heading:x "y" NEAR(z)')).toBe('"heading x" "y" "NEAR z"');
    expect(ftsQuery('naïve 東京')).toBe('"naïve" "東京"');
    expect(ftsQuery(' *() "" ')).toBeUndefined();
    expect(ftsQuery('a * -- b')).toBe('"a" "b"');
  });

  it('keeps at most 32 words', () => {
    const q = ftsQuery(Array.from({ length: 40 }, (_, i) => `w${String(i)}`).join(' '));
    expect(q?.split(' ')).toHaveLength(32);
  });
});
