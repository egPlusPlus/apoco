import { describe, expect, it } from 'vitest';
import { migrate, openDb, schemaVersion } from '../../src/main/db/db.js';
import { migrations } from '../../src/main/db/migrations.js';

describe('migrate', () => {
  it('applies every migration once and records the version', () => {
    const db = openDb(':memory:');
    expect(migrate(db)).toBe(migrations.length);
    expect(schemaVersion(db)).toBe(migrations.at(-1)?.id);
    expect(migrate(db)).toBe(0);
  });

  it('rolls back every migration in the batch when one fails', () => {
    const db = openDb(':memory:');
    const broken = [
      { id: 1, name: 'ok', sql: 'CREATE TABLE a (x INTEGER) STRICT;' },
      { id: 2, name: 'bad', sql: 'CREATE TABLE nope (' },
    ];
    expect(() => migrate(db, broken)).toThrow();
    expect(schemaVersion(db)).toBe(0);
    const tables: unknown = db.prepare("SELECT name FROM sqlite_master WHERE name = 'a'").all();
    expect(tables).toEqual([]);
  });
});
