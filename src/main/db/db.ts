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

/**
 * Applies every migration newer than the database's user_version, all-or-nothing.
 *
 * Foreign keys are off while the batch runs, so a migration can rebuild a table that other
 * tables point at (SQLite's 12-step ALTER; the pragma can't change inside a transaction).
 * Before committing, foreign_key_check must come back empty or the whole batch rolls back.
 */
export function migrate(db: Db, migrations: readonly Migration[] = allMigrations): number {
  const current = db.pragma('user_version', { simple: true });
  if (typeof current !== 'number') throw new Error('user_version is not a number');
  const pending = migrations.filter((m) => m.id > current).sort((a, b) => a.id - b.id);
  if (pending.length === 0) return 0;
  const apply = db.transaction(() => {
    for (const m of pending) {
      db.exec(m.sql);
      m.after?.(db);
      db.pragma(`user_version = ${String(m.id)}`);
    }
    const dangling = db.pragma('foreign_key_check');
    if (Array.isArray(dangling) && dangling.length > 0)
      throw new Error(`migration left ${String(dangling.length)} foreign key violation(s)`);
  });
  const foreignKeys = db.pragma('foreign_keys', { simple: true });
  db.pragma('foreign_keys = OFF');
  try {
    apply();
  } finally {
    db.pragma(`foreign_keys = ${foreignKeys === 1 ? 'ON' : 'OFF'}`);
  }
  return pending.length;
}

export function schemaVersion(db: Db): number {
  const v = db.pragma('user_version', { simple: true });
  if (typeof v !== 'number') throw new Error('user_version is not a number');
  return v;
}
