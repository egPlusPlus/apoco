import { basename } from 'node:path';
import { z } from 'zod';
import { NOTE_FAILURES, NOTE_KINDS, type NoteKind } from '../../shared/notesIpc.js';
import type { Db } from '../db/db.js';

/** A file of the notes folder that was hashed on this pass. */
export interface ScannedNote {
  readonly abs: string;
  readonly kind: NoteKind;
  readonly sha256: string;
}

export interface ApplyCounts {
  /** New files: a source each, queued. */
  added: number;
  /** Files whose bytes changed: same source, new hash, queued again. */
  changed: number;
  /** Files that moved (same bytes, new path): same source, not queued. */
  moved: number;
  queued: number;
}

const FileRow = z.object({
  id: z.string(),
  kind: z.enum(NOTE_KINDS),
  path: z.string(),
  sha256: z.string(),
});
type FileRow = z.infer<typeof FileRow>;

/**
 * Records one pass over the notes folder in sources and extraction_queue, in one transaction:
 * - a path seen before keeps its source; it is queued again only if its hash changed
 * - a new path takes over a source whose file has disappeared and had the same bytes (a rename
 *   or move), without queuing; otherwise it gets a new source, queued
 * - a source whose file is gone is kept (claims cite it), and so is its queue row
 *
 * `present` holds every path the walk saw in the folder, hashed or not, so a file that was
 * unreadable this time is neither replaced nor taken over.
 */
export function applyScan(
  db: Db,
  scanned: readonly ScannedNote[],
  present: ReadonlySet<string>,
  now: number,
  newId: () => string,
): ApplyCounts {
  const counts: ApplyCounts = { added: 0, changed: 0, moved: 0, queued: 0 };
  const rows = z
    .array(FileRow)
    .parse(
      db
        .prepare(
          "SELECT id, kind, path, sha256 FROM sources WHERE kind IN ('note', 'pdf') AND path IS NOT NULL",
        )
        .all(),
    );
  const byPath = new Map(rows.map((r) => [r.path, r]));
  /** Sources whose file is not in the folder now, by hash: what a moved file can take over. */
  const movable = new Map<string, FileRow[]>();
  for (const row of rows) {
    if (present.has(row.path)) continue;
    const list = movable.get(row.sha256) ?? [];
    list.push(row);
    movable.set(row.sha256, list);
  }

  const enqueue = db.prepare(
    `INSERT INTO extraction_queue (source_id, sha256, queued_at) VALUES (?, ?, ?)
     ON CONFLICT (source_id) DO UPDATE SET sha256 = excluded.sha256, queued_at = excluded.queued_at,
       tries = 0, retry_at = NULL, failure = NULL`,
  );
  const rehash = db.prepare('UPDATE sources SET sha256 = ?, kind = ? WHERE id = ?');
  const move = db.prepare('UPDATE sources SET path = ?, title = ?, kind = ? WHERE id = ?');
  const insert = db.prepare(
    `INSERT INTO sources (id, kind, title, path, url, sha256, status, added_at)
     VALUES (?, ?, ?, ?, NULL, ?, 'approved', ?)`,
  );
  const queue = (id: string, sha256: string) => {
    enqueue.run(id, sha256, now);
    counts.queued++;
  };

  db.transaction(() => {
    for (const note of scanned) {
      const row = byPath.get(note.abs);
      if (row !== undefined) {
        if (row.sha256 === note.sha256) continue;
        rehash.run(note.sha256, note.kind, row.id);
        queue(row.id, note.sha256);
        counts.changed++;
        continue;
      }
      const moved = movable.get(note.sha256)?.shift();
      if (moved !== undefined) {
        move.run(note.abs, basename(note.abs), note.kind, moved.id);
        counts.moved++;
        continue;
      }
      const id = newId();
      insert.run(id, note.kind, basename(note.abs), note.abs, note.sha256, now);
      queue(id, note.sha256);
      counts.added++;
    }
  })();
  return counts;
}

const ListedRow = z.object({
  id: z.string(),
  kind: z.enum(NOTE_KINDS),
  path: z.string(),
  queued: z.number(),
  /** Why the extractor gave up on its current bytes, if it did. */
  failure: z.enum(NOTE_FAILURES).nullable(),
});
export type ListedRow = z.infer<typeof ListedRow>;

/** Every file source, whether its current hash is queued, and why it was given up on if so. */
export function fileSources(db: Db): ListedRow[] {
  return z.array(ListedRow).parse(
    db
      .prepare(
        `SELECT s.id, s.kind, s.path,
           EXISTS (SELECT 1 FROM extraction_queue q WHERE q.source_id = s.id) AS queued,
           (SELECT q.failure FROM extraction_queue q WHERE q.source_id = s.id) AS failure
         FROM sources s WHERE s.kind IN ('note', 'pdf') AND s.path IS NOT NULL`,
      )
      .all(),
  );
}

export const NOTES_FOLDER_SETTING = 'notes_folder';

export function readFolderSetting(db: Db): string | undefined {
  const row = z
    .object({ value: z.string() })
    .optional()
    .parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(NOTES_FOLDER_SETTING));
  if (row === undefined) return undefined;
  const parsed = z.string().min(1).safeParse(JSON.parse(row.value));
  return parsed.success ? parsed.data : undefined;
}

export function saveFolderSetting(db: Db, folder: string): void {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(NOTES_FOLDER_SETTING, JSON.stringify(folder));
}
