import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { savePrompt, seedPrompts } from '../../src/main/claude/promptVersions.js';
import { migrate, openDb, schemaVersion, type Db } from '../../src/main/db/db.js';
import { migrations } from '../../src/main/db/migrations.js';

// Written from agents-01 (owner-approved): prompt_versions is append-only in the database, as
// evidence is, so no statement can change or remove the text an agent_runs row says ran.

const LOCK_ID = 7;
const V1 = 'DEFAULT-ONE ask one question at a time';
const LOCKED = /prompt_versions is append-only/;

function at(version: number): Db {
  const db = openDb(':memory:');
  migrate(
    db,
    migrations.filter((m) => m.id <= version),
  );
  expect(schemaVersion(db)).toBe(version);
  return db;
}

const rows = (db: Db) =>
  z
    .array(z.object({ agent: z.string(), version: z.number(), system_text: z.string() }))
    .parse(db.prepare('SELECT agent, version, system_text FROM prompt_versions').all());

function seeded(): Db {
  const db = at(LOCK_ID);
  seedPrompts(db, { tutor: V1 });
  return db;
}

describe('migration 7: prompt_versions is append-only', () => {
  it('comes after migration 6', () => {
    expect(migrations.map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(migrations.find((m) => m.id === LOCK_ID)?.sql).toContain('prompt_versions_no_update');
  });

  it.each([
    ['UPDATE', "UPDATE prompt_versions SET system_text = 'changed'"],
    ['UPDATE of the key', 'UPDATE prompt_versions SET version = 9'],
    ['UPDATE by a quoted name', `UPDATE "prompt_versions" SET system_text = 'changed'`],
    ['DELETE', 'DELETE FROM prompt_versions'],
    ['DELETE by a quoted name', 'DELETE FROM [prompt_versions] WHERE version = 1'],
    [
      'an upsert with DO UPDATE',
      `INSERT INTO prompt_versions VALUES ('tutor', 1, 'changed', 2)
       ON CONFLICT (agent, version) DO UPDATE SET system_text = excluded.system_text`,
    ],
    [
      'INSERT OR REPLACE',
      "INSERT OR REPLACE INTO prompt_versions VALUES ('tutor', 1, 'changed', 2)",
    ],
    ['REPLACE INTO', "REPLACE INTO prompt_versions VALUES ('tutor', 1, 'changed', 2)"],
  ])('refuses %s and leaves the row as it was', (_what, sql) => {
    const db = seeded();
    const before = rows(db);
    expect(() => db.prepare(sql).run()).toThrow(LOCKED);
    expect(rows(db)).toEqual(before);
  });

  it('still takes new versions', () => {
    const db = seeded();
    expect(savePrompt(db, 'tutor', 'EDITED', 1, { tutor: V1 })).toEqual({ ok: true, version: 2 });
    expect(rows(db).map((r) => r.version)).toEqual([1, 2]);
  });

  it('keeps the prompts a schema-6 database already had', () => {
    const db = at(6);
    db.prepare("INSERT INTO prompt_versions VALUES ('tutor', 1, ?, 1)").run(V1);
    migrate(
      db,
      migrations.filter((m) => m.id <= LOCK_ID),
    );
    expect(schemaVersion(db)).toBe(LOCK_ID);
    expect(rows(db)).toEqual([{ agent: 'tutor', version: 1, system_text: V1 }]);
    expect(() => db.prepare('DELETE FROM prompt_versions').run()).toThrow(LOCKED);
  });
});
