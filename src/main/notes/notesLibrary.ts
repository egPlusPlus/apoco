import type { Tracer } from '@opentelemetry/api';
import { basename, sep } from 'node:path';
import { ulid } from 'ulid';
import {
  MAX_LISTED_NOTES,
  type NoteFile,
  type NotesFolderState,
  type NotesPickResult,
  type NotesView,
} from '../../shared/notesIpc.js';
import type { Db } from '../db/db.js';
import type { Logger } from '../log/logger.js';
import { inSpan } from '../telemetry/tracing.js';
import { hashNote, walkNotes, type Hashed, type NoteHasher, type NoteLimits } from './noteFiles.js';
import {
  applyScan,
  fileSources,
  readFolderSetting,
  saveFolderSetting,
  type ScannedNote,
} from './noteSources.js';
import type { NotesStore } from './notesIpc.js';
import { opendir, realpath, stat, watch as fsWatch } from './readOnlyFs.js';

/** Something watching a folder; close() stops it. */
export interface Watching {
  close(): void;
}

/**
 * Starts watching root and everything under it. onEvent gets the changed path relative to
 * root, or null when the platform didn't say which. May throw if watching can't start.
 */
export type WatchFn = (
  root: string,
  onEvent: (rel: string | null) => void,
  onError: (error: unknown) => void,
) => Watching;

/**
 * Node's own recursive fs.watch (FSEvents on macOS), so no watcher dependency. Events only say
 * that something under a path changed; the library rescans rather than trusting their kind.
 */
export const watchFolder: WatchFn = (root, onEvent, onError) => {
  const watcher = fsWatch(root, { recursive: true, persistent: false }, (_type, name) => {
    onEvent(typeof name === 'string' ? name : null);
  });
  watcher.on('error', onError);
  return watcher;
};

export interface NotesLibraryDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  readonly log: Pick<Logger, 'warn'>;
  /** Apoco's data folder: a notes folder may not hold it or sit inside it. */
  readonly appDataDir: string;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly watch?: WatchFn;
  /** Quiet time after the last change before the folder is passed over again. */
  readonly debounceMs?: number;
  /** Longest a pass waits while changes keep coming. */
  readonly maxWaitMs?: number;
  /** How long an unavailable folder waits before it is tried again. */
  readonly retryMs?: number;
  readonly limits?: Partial<NoteLimits>;
  /** Hashes an open note; injected in tests to hold a pass part-way. */
  readonly hash?: NoteHasher;
  /** Called after a pass recorded the folder: the extraction queue may have changed. */
  readonly recorded?: () => void;
}

const DEBOUNCE_MS = 300;
const MAX_WAIT_MS = 3_000;
const RETRY_MS = 15_000;

/** A change event for a hidden path (.git, .DS_Store, an editor's swap file) changes no note. */
function hiddenPath(rel: string): boolean {
  return rel.split(/[\\/]/).some((part) => part.startsWith('.'));
}

function codeOf(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'unknown';
}

/** Whether a and b are the same folder or one holds the other. Both are real paths. */
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

/**
 * The notes folder: main's dialog picks it, every note and PDF in it is a source with its
 * SHA-256, and it is watched so a file is queued for extraction again only when its hash
 * changes. Read-only: nothing in src/main/notes writes (see noteFiles.ts).
 *
 * Passes over the folder run one at a time; a change during a pass runs one more after it.
 */
export class NotesLibrary implements NotesStore {
  /** Called after every pass, for tests to count them. */
  onSynced: (() => void) | undefined;

  private folder: string | undefined;
  private state: NotesFolderState = 'scanning';
  private watching: Watching | undefined;
  /** abs path to its path inside the folder, for the files the last pass recorded. */
  private recorded = new Map<string, string>();
  private skipped = 0;
  /** This run's hashes by path, so an untouched file isn't read again. */
  private hashes = new Map<string, Hashed>();
  private running: Promise<void> | undefined;
  private again = false;
  private timer: NodeJS.Timeout | undefined;
  private retry: NodeJS.Timeout | undefined;
  private burstStart = 0;
  /** Bumped when the folder changes, so a pass for the old one doesn't land on the new one. */
  private generation = 0;

  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly watch: WatchFn;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly retryMs: number;

  constructor(private readonly deps: NotesLibraryDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => ulid());
    this.watch = deps.watch ?? watchFolder;
    this.debounceMs = deps.debounceMs ?? DEBOUNCE_MS;
    this.maxWaitMs = deps.maxWaitMs ?? MAX_WAIT_MS;
    this.retryMs = deps.retryMs ?? RETRY_MS;
  }

  /** Picks up the folder chosen on an earlier run, if any, and starts watching it. */
  async resume(): Promise<void> {
    const folder = readFolderSetting(this.deps.db);
    if (folder === undefined) return;
    this.attach(folder);
    await this.idle();
  }

  /**
   * Makes `path` the notes folder: it must be a readable folder that doesn't overlap the app's
   * data. Answers once the choice is saved and watching has started; the first pass carries on
   * in the background (view() says 'scanning' meanwhile). A refusal keeps the earlier folder.
   */
  async choose(path: string): Promise<NotesPickResult> {
    let folder: string;
    try {
      folder = await realpath(path);
      if (!(await stat(folder)).isDirectory()) return { ok: false, error: 'not-a-folder' };
    } catch (error: unknown) {
      const code = codeOf(error);
      return {
        ok: false,
        error: code === 'ENOENT' || code === 'ENOTDIR' ? 'not-a-folder' : 'unreadable',
      };
    }
    try {
      await (await opendir(folder)).close();
    } catch {
      return { ok: false, error: 'unreadable' };
    }
    let appData: string;
    try {
      appData = await realpath(this.deps.appDataDir);
    } catch {
      appData = this.deps.appDataDir;
    }
    if (overlaps(folder, appData)) return { ok: false, error: 'overlaps-app-data' };
    try {
      saveFolderSetting(this.deps.db, folder);
    } catch {
      return { ok: false, error: 'storage-failed' };
    }
    this.attach(folder);
    return { ok: true, view: this.view() };
  }

  view(): NotesView {
    if (this.folder === undefined)
      return {
        folder: null,
        files: [],
        total: 0,
        skipped: 0,
        extracted: 0,
        queued: 0,
        failed: 0,
      };
    const files: NoteFile[] = [];
    for (const row of fileSources(this.deps.db)) {
      const rel = this.recorded.get(row.path);
      if (rel === undefined) continue;
      files.push(
        row.failure !== null
          ? { id: row.id, path: rel, kind: row.kind, state: 'failed', reason: row.failure }
          : { id: row.id, path: rel, kind: row.kind, state: row.queued ? 'queued' : 'current' },
      );
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const queued = files.filter((f) => f.state === 'queued').length;
    const failed = files.filter((f) => f.state === 'failed').length;
    return {
      folder: { name: basename(this.folder), state: this.state },
      files: files.slice(0, MAX_LISTED_NOTES),
      total: files.length,
      skipped: this.skipped,
      extracted: files.length - queued - failed,
      queued,
      failed,
    };
  }

  /** Resolves once no pass is waiting or running. */
  async idle(): Promise<void> {
    for (;;) {
      if (this.timer !== undefined) {
        clearTimeout(this.timer);
        this.timer = undefined;
        void this.rescan();
      }
      if (this.running === undefined) return;
      await this.running;
    }
  }

  /** The notes folder's real path, once one is chosen. */
  folderPath(): string | undefined {
    return this.folder;
  }

  /** Stops watching. Recorded sources stay. */
  close(): void {
    this.generation++;
    this.watching?.close();
    this.watching = undefined;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.retry !== undefined) clearTimeout(this.retry);
    this.retry = undefined;
  }

  private attach(folder: string): void {
    this.close();
    this.folder = folder;
    this.state = 'scanning';
    this.recorded = new Map();
    this.hashes = new Map();
    this.skipped = 0;
    const generation = this.generation;
    try {
      this.watching = this.watch(
        folder,
        (rel) => {
          if (generation === this.generation) this.changed(rel);
        },
        (error) => {
          if (generation === this.generation) this.watchFailed(error);
        },
      );
    } catch (error: unknown) {
      this.watchFailed(error);
    }
    void this.rescan();
  }

  private watchFailed(error: unknown): void {
    this.deps.log.warn('notes.watch_failed', { code: codeOf(error) });
    this.watching?.close();
    this.watching = undefined;
    this.state = 'unavailable';
    this.retryLater();
  }

  /** An unavailable folder (unmounted, deleted, unwatchable) is tried again now and then. */
  private retryLater(): void {
    const folder = this.folder;
    if (folder === undefined || this.retry !== undefined) return;
    const generation = this.generation;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (generation === this.generation) this.attach(folder);
    }, this.retryMs);
    this.retry.unref();
  }

  /** A change somewhere under the folder: pass over it once things go quiet. */
  private changed(rel: string | null): void {
    if (rel !== null && hiddenPath(rel)) return;
    const now = Date.now();
    if (this.timer === undefined) this.burstStart = now;
    else clearTimeout(this.timer);
    const wait = Math.max(0, Math.min(this.debounceMs, this.burstStart + this.maxWaitMs - now));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.rescan();
    }, wait);
  }

  private rescan(): Promise<void> {
    if (this.running !== undefined) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do await this.syncOnce();
      while (this.takeAgain());
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Whether a change arrived during the pass that just ran; clears it. */
  private takeAgain(): boolean {
    const again = this.again;
    this.again = false;
    return again;
  }

  /** One pass: walk, hash what changed, record it. A span of counts; never a path. */
  private async syncOnce(): Promise<void> {
    const folder = this.folder;
    if (folder === undefined) return;
    const generation = this.generation;
    await inSpan(this.deps.tracer, 'notes.sync', async (span) => {
      const walk = await walkNotes(folder, this.deps.limits);
      if (generation !== this.generation) return;
      if (!walk.ok) {
        this.state = walk.reason;
        span.setAttribute('notes.outcome', walk.reason);
        if (walk.reason === 'unavailable') this.retryLater();
        return;
      }
      const scanned: ScannedNote[] = [];
      const recorded = new Map<string, string>();
      const hashes = new Map<string, Hashed>();
      let hashed = 0;
      let failed = 0;
      let unstable = false;
      for (const note of walk.notes) {
        const previous = this.hashes.get(note.abs);
        const result = await hashNote(folder, note.abs, {
          ...(previous === undefined ? {} : { previous }),
          ...(this.deps.limits?.maxBytes === undefined
            ? {}
            : { maxBytes: this.deps.limits.maxBytes }),
          ...(this.deps.hash === undefined ? {} : { hasher: this.deps.hash }),
        });
        if (!result.ok) {
          failed++;
          // Still being written: its next change event brings it back, but don't rely on one.
          if (result.reason === 'unstable') unstable = true;
          continue;
        }
        if (result.stamp !== previous?.stamp) hashed++;
        hashes.set(note.abs, { stamp: result.stamp, sha256: result.sha256 });
        scanned.push({ abs: note.abs, kind: note.kind, sha256: result.sha256 });
        recorded.set(note.abs, note.rel);
      }
      if (generation !== this.generation) return;
      const present = new Set(walk.notes.map((n) => n.abs));
      const counts = applyScan(this.deps.db, scanned, present, this.now(), this.newId);
      this.recorded = recorded;
      this.hashes = hashes;
      const s = walk.skipped;
      this.skipped =
        s.hidden + s.symlink + s.special + s.unsupported + s.unreadable + s.deep + failed;
      if (this.watching !== undefined) this.state = 'watching';
      else if (this.state === 'scanning') this.state = 'unavailable';
      span.setAttributes({
        'notes.outcome': 'ok',
        'notes.files': scanned.length,
        'notes.hashed': hashed,
        'notes.added': counts.added,
        'notes.changed': counts.changed,
        'notes.moved': counts.moved,
        'notes.queued': counts.queued,
        'notes.skipped': this.skipped,
        'notes.unhashed': failed,
      });
      if (unstable) this.changed(null);
      this.deps.recorded?.();
    });
    this.onSynced?.();
  }
}
