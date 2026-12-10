import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrations as allMigrations, type Migration } from './migrations.js';

export type Db = Database.Database;

export function openDb(file: string): Db {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path comes from parseEnv/dataDir, not user input
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

/** Applies every migration newer than the database's user_version, all-or-nothing. */
export function migrate(db: Db, migrations: readonly Migration[] = allMigrations): number {
  const current = db.pragma('user_version', { simple: true });
  if (typeof current !== 'number') throw new Error('user_version is not a number');
  const pending = migrations.filter((m) => m.id > current).sort((a, b) => a.id - b.id);
  const apply = db.transaction(() => {
    for (const m of pending) {
      db.exec(m.sql);
      db.pragma(`user_version = ${String(m.id)}`);
    }
  });
  apply();
  return pending.length;
}

export function schemaVersion(db: Db): number {
  const v = db.pragma('user_version', { simple: true });
  if (typeof v !== 'number') throw new Error('user_version is not a number');
  return v;
}
