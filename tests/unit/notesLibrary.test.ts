/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import type { Logger } from '../../src/main/log/logger.js';
import { sha256OfNote, type NoteHasher, type NoteLimits } from '../../src/main/notes/noteFiles.js';
import { NotesLibrary, type WatchFn } from '../../src/main/notes/notesLibrary.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { NotesViewSchema } from '../../src/shared/notesIpc.js';

// Written from the notes-01 entry: choosing a notes folder records each file as a source with
// its SHA-256 and watches the folder read-only; a file is re-queued for extraction only when
// its hash changes.

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const HAS_MKFIFO = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'apoco-fifo-probe-'));
  try {
    execFileSync('mkfifo', [join(probe, 'p')]);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

const SourceRow = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  path: z.string(),
  sha256: z.string(),
  status: z.string(),
  added_at: z.number(),
});
const QueueRow = z.object({ source_id: z.string(), sha256: z.string(), queued_at: z.number() });

interface Fixture {
  db: Db;
  telemetry: Telemetry;
  dataDir: string;
  root: string;
  logged: { level: string; msg: string; fields: unknown }[];
  libs: NotesLibrary[];
}

let f: Fixture;
let clock = 1_765_000_000_000;

beforeEach(() => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'apoco-data-')));
  const db = openDb(join(dataDir, 'tutor.db'));
  migrate(db);
  f = {
    db,
    telemetry: startTelemetry(db, { APOCO_ENV: 'ci' }),
    dataDir,
    root: realpathSync(mkdtempSync(join(tmpdir(), 'apoco-notes-'))),
    logged: [],
    libs: [],
  };
});

afterEach(async () => {
  for (const lib of f.libs) lib.close();
  await f.telemetry.shutdown();
  f.db.close();
  for (const dir of [f.root, f.dataDir]) {
    execFileSync('chmod', ['-R', 'u+rwx', dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

function logger(): Logger {
  const at =
    (level: string) =>
    (msg: string | Error, fields?: unknown): void => {
      f.logged.push({ level, msg: String(msg), fields });
    };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

/** A watcher that only fires when the test says so, so syncs happen exactly when asked. */
function manualWatch() {
  const fire: ((rel: string | null) => void)[] = [];
  const fail: ((error: unknown) => void)[] = [];
  const watch: WatchFn = (_root, onEvent, onError) => {
    fire.push(onEvent);
    fail.push(onError);
    return { close: () => undefined };
  };
  return {
    watch,
    event: (rel: string | null) => {
      for (const on of fire) on(rel);
    },
    error: (e: unknown) => {
      for (const on of fail) on(e);
    },
  };
}

function library(
  opts: {
    watch?: WatchFn;
    debounceMs?: number;
    maxWaitMs?: number;
    hash?: NoteHasher;
    limits?: Partial<NoteLimits>;
    recorded?: () => void;
  } = {},
) {
  let n = 0;
  const lib = new NotesLibrary({
    db: f.db,
    tracer: f.telemetry.tracer,
    log: logger(),
    appDataDir: f.dataDir,
    now: () => clock,
    newId: () => `01J00000000000000000${String(++n).padStart(6, '0')}`,
    watch: opts.watch ?? manualWatch().watch,
    debounceMs: opts.debounceMs ?? 20,
    maxWaitMs: opts.maxWaitMs ?? 200,
    ...(opts.hash === undefined ? {} : { hash: opts.hash }),
    ...(opts.limits === undefined ? {} : { limits: opts.limits }),
    ...(opts.recorded === undefined ? {} : { recorded: opts.recorded }),
  });
  f.libs.push(lib);
  return lib;
}

function put(rel: string, content = `# ${rel}\n`): string {
  const path = join(f.root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function sources(): z.infer<typeof SourceRow>[] {
  return z
    .array(SourceRow)
    .parse(
      f.db
        .prepare(
          'SELECT id, kind, title, path, sha256, status, added_at FROM sources ORDER BY path',
        )
        .all(),
    );
}
function queue(): z.infer<typeof QueueRow>[] {
  return z
    .array(QueueRow)
    .parse(f.db.prepare('SELECT * FROM extraction_queue ORDER BY source_id').all());
}
/** What the extractor will do when it finishes a file: take it off the queue. */
function extractAll(): void {
  f.db.prepare('DELETE FROM extraction_queue').run();
}
function sourceAt(rel: string) {
  return sources().find((s) => s.path === join(f.root, rel));
}

async function chosen(lib = library()) {
  const result = await lib.choose(f.root);
  expect(result.ok).toBe(true);
  await lib.idle();
  return lib;
}

describe('choosing a notes folder', () => {
  it('records each note and PDF as an approved source with the SHA-256 of its bytes', async () => {
    put('07-caching.md', 'LRU evicts the least recently used');
    put('ch2/notes.txt', 'plain');
    put('papers/dynamo.pdf', '%PDF-1.4 fake');
    put('photo.png', 'not a note');
    await chosen();

    expect(sources()).toEqual([
      {
        id: expect.any(String) as string,
        kind: 'note',
        title: '07-caching.md',
        path: join(f.root, '07-caching.md'),
        sha256: sha('LRU evicts the least recently used'),
        status: 'approved',
        added_at: clock,
      },
      {
        id: expect.any(String) as string,
        kind: 'note',
        title: 'notes.txt',
        path: join(f.root, 'ch2', 'notes.txt'),
        sha256: sha('plain'),
        status: 'approved',
        added_at: clock,
      },
      {
        id: expect.any(String) as string,
        kind: 'pdf',
        title: 'dynamo.pdf',
        path: join(f.root, 'papers', 'dynamo.pdf'),
        sha256: sha('%PDF-1.4 fake'),
        status: 'approved',
        added_at: clock,
      },
    ]);
    // Every new file waits for extraction, at the hash it was recorded with.
    expect(
      queue()
        .map((q) => [q.source_id, q.sha256])
        .sort(),
    ).toEqual(
      sources()
        .map((s) => [s.id, s.sha256])
        .sort(),
    );
  });

  it('shows the window the folder’s name and each file’s path inside it, never where it is', async () => {
    put('b.md');
    put('a/c.md');
    put('photo.png');
    const lib = await chosen();
    const view = NotesViewSchema.parse(lib.view());
    expect(view.folder).toEqual({ name: basename(f.root), state: 'watching' });
    expect(view.files.map((x) => [x.path, x.kind, x.state])).toEqual([
      ['a/c.md', 'note', 'queued'],
      ['b.md', 'note', 'queued'],
    ]);
    expect(view.total).toBe(2);
    expect(view.skipped).toBe(1);
    expect(JSON.stringify(view)).not.toContain(dirname(f.root));
  });

  it('remembers the folder, and picks up where it left off on the next run', async () => {
    put('a.md', 'one');
    await chosen();
    extractAll();
    const before = sources();
    expect(f.db.prepare("SELECT value FROM settings WHERE key = 'notes_folder'").get()).toEqual({
      value: JSON.stringify(f.root),
    });

    const next = library();
    await next.resume();
    await next.idle();
    expect(next.view().files.map((x) => [x.path, x.state])).toEqual([['a.md', 'current']]);
    expect(sources()).toEqual(before);
    expect(queue()).toEqual([]);
  });

  it('a run that starts with no folder chosen has nothing to show', async () => {
    const lib = library();
    await lib.resume();
    expect(lib.view()).toEqual({
      folder: null,
      files: [],
      total: 0,
      skipped: 0,
      extracted: 0,
      queued: 0,
      failed: 0,
    });
  });

  it.each([
    ['a file', () => put('a.md')],
    ['a missing path', () => join(f.root, 'nope')],
  ])('refuses %s as not-a-folder, keeping the earlier folder', async (_label, path) => {
    put('kept.md');
    const lib = await chosen();
    expect(await lib.choose(path())).toEqual({ ok: false, error: 'not-a-folder' });
    expect(lib.view().folder?.name).toBe(basename(f.root));
  });

  it.each([
    ['the app’s data folder itself', () => f.dataDir],
    ['a folder holding it', () => dirname(f.dataDir)],
    ['a folder inside it', () => join(f.dataDir, 'logs')],
  ])('refuses %s, where the app writes', async (_label, path) => {
    mkdirSync(join(f.dataDir, 'logs'), { recursive: true });
    const lib = library();
    expect(await lib.choose(path())).toEqual({ ok: false, error: 'overlaps-app-data' });
    expect(lib.view().folder).toBeNull();
    expect(sources()).toEqual([]);
  });

  it('shows only the new folder’s files after switching, and keeps the old sources', async () => {
    put('old.md');
    const lib = await chosen();
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'apoco-notes-other-')));
    try {
      writeFileSync(join(other, 'new.md'), 'new');
      expect((await lib.choose(other)).ok).toBe(true);
      await lib.idle();
      expect(lib.view().files.map((x) => x.path)).toEqual(['new.md']);
      expect(
        sources()
          .map((s) => s.title)
          .sort(),
      ).toEqual(['new.md', 'old.md']);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

/** A hasher that holds every read until released, so a test can act mid-pass. */
function gate() {
  let release: () => void = () => undefined;
  const released = new Promise<void>((r) => {
    release = r;
  });
  let reached: () => void = () => undefined;
  const hit = new Promise<void>((r) => {
    reached = r;
  });
  const hash: NoteHasher = async (h) => {
    reached();
    await released;
    return sha256OfNote(h);
  };
  return { hash, hit, release };
}

describe('a pass for a folder that is no longer the one', () => {
  it('switching folders mid-pass records only the new folder', async () => {
    // The gate holds the first folder's pass on its first read, so the switch lands mid-pass with
    // any count; a few notes leave reads to finish after the switch. Thousands only added real
    // disk time and timed out under load (bug-011).
    for (const name of ['a.md', 'b.md', 'c.md']) put(name, `old ${name}`);
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'apoco-notes-b-')));
    try {
      writeFileSync(join(other, 'b.md'), 'the new folder');
      const g = gate();
      const lib = library({ hash: g.hash });
      expect((await lib.choose(f.root)).ok).toBe(true);
      await g.hit; // the pass over the first folder is hashing
      expect((await lib.choose(other)).ok).toBe(true);
      g.release();
      await lib.idle();
      expect(sources().map((s) => s.path)).toEqual([join(other, 'b.md')]);
      expect(queue()).toHaveLength(1);
      expect(lib.view().files.map((x) => x.path)).toEqual(['b.md']);
      expect(lib.view().folder?.name).toBe(basename(other));
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('a pass running when the library closes writes nothing afterwards', async () => {
    put('a.md');
    put('b.md');
    const g = gate();
    const lib = library({ hash: g.hash });
    expect((await lib.choose(f.root)).ok).toBe(true);
    await g.hit;
    lib.close();
    g.release();
    await lib.idle();
    expect(sources()).toEqual([]);
    expect(queue()).toEqual([]);
  });
});

describe('changes while watching', () => {
  it('re-queues a file when its bytes change, and only then', async () => {
    put('a.md', 'v1');
    put('b.md', 'untouched');
    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch }));
    const id = sourceAt('a.md')?.id;
    extractAll();

    // Touched, rewritten with the same bytes: the hash is the same, so nothing is queued.
    utimesSync(join(f.root, 'a.md'), new Date(), new Date(Date.now() + 5_000));
    put('a.md', 'v1');
    w.event('a.md');
    await lib.idle();
    expect(queue()).toEqual([]);
    expect(sourceAt('a.md')?.sha256).toBe(sha('v1'));

    clock += 1_000;
    put('a.md', 'v2');
    w.event('a.md');
    await lib.idle();
    expect(sourceAt('a.md')).toMatchObject({ id, sha256: sha('v2') });
    expect(queue()).toEqual([{ source_id: id, sha256: sha('v2'), queued_at: clock }]);
    expect(lib.view().files.map((x) => [x.path, x.state])).toEqual([
      ['a.md', 'queued'],
      ['b.md', 'current'],
    ]);
  });

  it('records a new file and queues it', async () => {
    put('a.md');
    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch }));
    extractAll();
    put('sub/new.md', 'fresh');
    w.event('sub/new.md');
    await lib.idle();
    expect(sourceAt('sub/new.md')?.sha256).toBe(sha('fresh'));
    expect(queue().map((q) => q.source_id)).toEqual([sourceAt('sub/new.md')?.id]);
  });

  it('drops a deleted file from the list but keeps its source; the same bytes back are not re-queued', async () => {
    put('a.md', 'keep me');
    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch }));
    const before = sourceAt('a.md');
    extractAll();

    unlinkSync(join(f.root, 'a.md'));
    w.event('a.md');
    await lib.idle();
    expect(lib.view().files).toEqual([]);
    expect(lib.view().total).toBe(0);
    expect(sources()).toEqual([before]);

    put('a.md', 'keep me');
    w.event('a.md');
    await lib.idle();
    expect(lib.view().files.map((x) => [x.id, x.state])).toEqual([[before?.id, 'current']]);
    expect(queue()).toEqual([]);
  });

  it('follows a rename to the same source without re-queuing it', async () => {
    put('draft.md', 'the same words');
    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch }));
    const id = sourceAt('draft.md')?.id;
    extractAll();

    mkdirSync(join(f.root, 'done'));
    renameSync(join(f.root, 'draft.md'), join(f.root, 'done', 'final.md'));
    w.event('draft.md');
    w.event('done/final.md');
    await lib.idle();
    expect(sources()).toMatchObject([
      { id, title: 'final.md', path: join(f.root, 'done', 'final.md') },
    ]);
    expect(queue()).toEqual([]);
    expect(lib.view().files.map((x) => [x.path, x.state])).toEqual([['done/final.md', 'current']]);
  });

  it('a file deleted before it was extracted is still waiting when it comes back', async () => {
    put('a.md', 'never extracted');
    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch }));
    unlinkSync(join(f.root, 'a.md'));
    w.event('a.md');
    await lib.idle();
    put('a.md', 'never extracted');
    w.event('a.md');
    await lib.idle();
    expect(lib.view().files.map((x) => x.state)).toEqual(['queued']);
  });

  it('ignores changes inside hidden folders', async () => {
    put('a.md');
    const w = manualWatch();
    let syncs = 0;
    const lib = await chosen(library({ watch: w.watch }));
    lib.onSynced = () => syncs++;
    put('.git/objects/x.md');
    w.event('.git/objects/x.md');
    w.event('.DS_Store');
    await lib.idle();
    expect(syncs).toBe(0);
    w.event('a.md');
    await lib.idle();
    expect(syncs).toBe(1);
  });

  it('turns a burst of changes into one pass over the folder', async () => {
    put('a.md');
    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch, debounceMs: 30, maxWaitMs: 10_000 }));
    let syncs = 0;
    lib.onSynced = () => syncs++;
    for (let i = 0; i < 40; i++) {
      put(`burst/${String(i)}.md`, `n${String(i)}`);
      w.event(`burst/${String(i)}.md`);
    }
    await lib.idle();
    expect(syncs).toBe(1);
    expect(lib.view().total).toBe(41);
  });

  it('still passes over the folder during changes that never stop, at the longest wait', async () => {
    put('a.md');
    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch, debounceMs: 50, maxWaitMs: 120 }));
    let syncs = 0;
    lib.onSynced = () => syncs++;
    const started = Date.now();
    while (Date.now() - started < 400) {
      w.event('a.md');
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(syncs).toBeGreaterThanOrEqual(2);
    await lib.idle();
  });

  it('keeps the recorded files and says unavailable when the folder goes away', async () => {
    put('a.md');
    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch }));
    const before = sources();
    rmSync(f.root, { recursive: true, force: true });
    w.event(null);
    await lib.idle();
    expect(lib.view().folder?.state).toBe('unavailable');
    expect(sources()).toEqual(before);
    mkdirSync(f.root);
  });

  it('says unavailable when watching fails, and logs only the error code', async () => {
    put('a.md');
    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch }));
    w.error(Object.assign(new Error(`EMFILE: watch ${f.root}`), { code: 'EMFILE' }));
    expect(lib.view().folder?.state).toBe('unavailable');
    expect(f.logged).toEqual([
      { level: 'warn', msg: 'notes.watch_failed', fields: { code: 'EMFILE' } },
    ]);
  });

  it('notices real changes through the file system watcher', async () => {
    put('a.md', 'v1');
    // The real fs.watch: the default when no watch is injected.
    const real = new NotesLibrary({
      db: f.db,
      tracer: f.telemetry.tracer,
      log: logger(),
      appDataDir: f.dataDir,
      debounceMs: 50,
    });
    f.libs.push(real);
    expect((await real.choose(f.root)).ok).toBe(true);
    await real.idle();
    extractAll();
    put('a.md', 'v2');
    put('b.md', 'new');
    await vi.waitFor(
      () => {
        expect(real.view().files.map((x) => [x.path, x.state])).toEqual([
          ['a.md', 'queued'],
          ['b.md', 'queued'],
        ]);
      },
      { timeout: 5_000, interval: 50 },
    );
    unlinkSync(join(f.root, 'b.md'));
    await vi.waitFor(
      () => {
        expect(real.view().files.map((x) => x.path)).toEqual(['a.md']);
      },
      { timeout: 5_000, interval: 50 },
    );
  });
});

describe('the notes folder is read-only to the app', () => {
  /** Everything about the folder that a write, create, rename, delete or chmod would change. */
  function snapshot(dir: string): unknown[] {
    const out: unknown[] = [];
    const walk = (rel: string) => {
      const abs = join(dir, rel);
      const st = lstatSync(abs, { bigint: true });
      const entry = {
        rel,
        mode: st.mode,
        ino: st.ino,
        size: st.size,
        mtime: st.mtimeNs,
        ctime: st.ctimeNs,
        birth: st.birthtimeNs,
        nlink: st.nlink,
      };
      if (st.isSymbolicLink()) out.push({ ...entry, link: readlinkSync(abs) });
      else if (st.isDirectory()) {
        if (st.mode & 0o400n) {
          out.push({ ...entry, entries: readdirSync(abs).sort() });
          for (const name of readdirSync(abs).sort()) walk(join(rel, name));
        } else out.push(entry);
      } else if (st.isFile() && st.mode & 0o400n) {
        out.push({ ...entry, sha: sha(readFileSync(abs, 'latin1')) });
      } else out.push(entry);
    };
    walk('.');
    return out;
  }

  it('creates, writes, renames, deletes and chmods nothing in it, across a scan, changes and a rescan', async () => {
    put('a.md', 'one');
    put('ch/b.markdown', 'two');
    put('ch/deep/c.txt', 'three');
    put('paper.pdf', '%PDF');
    put('.hidden/x.md', 'hidden');
    put('image.png', 'png');
    put('locked.md', 'locked');
    chmodSync(join(f.root, 'locked.md'), 0o000);
    symlinkSync(join(f.root, 'a.md'), join(f.root, 'link.md'));
    if (HAS_MKFIFO) execFileSync('mkfifo', [join(f.root, 'pipe.md')]);
    const before = snapshot(f.root);

    const w = manualWatch();
    const lib = await chosen(library({ watch: w.watch }));
    for (const rel of ['a.md', 'ch/b.markdown', null, 'pipe.md', 'link.md']) w.event(rel);
    await lib.idle();
    lib.view();
    lib.close();
    const next = library();
    await next.resume();
    await next.idle();
    next.close();

    expect(snapshot(f.root)).toEqual(before);
  });
});

describe('what is passed over', () => {
  it('counts folders past the depth limit among the skipped', async () => {
    put('a.md');
    put('one/two/three/deep.md');
    const lib = await chosen(library({ limits: { maxDepth: 1 } }));
    expect(lib.view().files.map((x) => x.path)).toEqual(['a.md']);
    expect(lib.view().skipped).toBe(1);
  });
});

describe('the rows themselves', () => {
  const ID = '01J0000000000000000000AAAA';
  const insertSource = (id: string, path: string) =>
    f.db
      .prepare(
        "INSERT INTO sources (id, kind, title, path, url, sha256, status, added_at) VALUES (?, 'note', 't', ?, NULL, ?, 'approved', 1)",
      )
      .run(id, path, sha('x'));

  it('one file source per path', () => {
    insertSource(ID, '/n/a.md');
    expect(() => insertSource('01J0000000000000000000BBBB', '/n/a.md')).toThrow(/UNIQUE/);
  });

  it('a queue row needs a real source and a SHA-256', () => {
    const enqueue = (id: string, hash: string) =>
      f.db
        .prepare('INSERT INTO extraction_queue (source_id, sha256, queued_at) VALUES (?, ?, 1)')
        .run(id, hash);
    expect(() => enqueue(ID, sha('x'))).toThrow(/FOREIGN KEY/);
    insertSource(ID, '/n/a.md');
    expect(() => enqueue(ID, 'not-a-hash')).toThrow(/CHECK/);
    expect(() => enqueue(ID, sha('x').toUpperCase())).toThrow(/CHECK/);
    enqueue(ID, sha('x'));
    expect(() => enqueue(ID, sha('y'))).toThrow(/UNIQUE|PRIMARY/);
  });
});

describe('spans and logs', () => {
  it('a pass over the folder is a span of counts, with no path or file name in it', async () => {
    put('secret-diary.md', 'private words');
    put('skip.png');
    await chosen();
    const rows = z
      .array(z.object({ name: z.string(), attributes: z.string() }))
      .parse(f.db.prepare("SELECT name, attributes FROM spans WHERE name LIKE 'notes.%'").all());
    const sync = rows.find((r) => r.name === 'notes.sync');
    expect(sync).toBeDefined();
    const attrs = JSON.parse(sync?.attributes ?? '{}') as Record<string, unknown>;
    expect(attrs).toMatchObject({
      'notes.files': 1,
      'notes.added': 1,
      'notes.changed': 0,
      'notes.queued': 1,
      'notes.skipped': 1,
    });
    // Counts, and one fixed word for how the pass went.
    for (const [name, value] of Object.entries(attrs)) {
      if (name === 'notes.outcome') expect(value).toBe('ok');
      else expect(typeof value, name).toBe('number');
    }
    const all = JSON.stringify(rows) + JSON.stringify(f.logged);
    expect(all).not.toContain('secret-diary');
    expect(all).not.toContain(f.root);
    expect(all).not.toContain('private words');
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */

describe('extraction counts (notes-02c)', () => {
  it('counts the folder’s files as extracted or queued, and says when the queue may have changed', async () => {
    put('a.md', 'a');
    put('b.md', 'b');
    put('paper.pdf', '%PDF-1.4 fake');
    const recorded = vi.fn();
    const watcher = manualWatch();
    const lib = await chosen(library({ watch: watcher.watch, recorded }));
    expect(recorded).toHaveBeenCalledTimes(1);
    expect(lib.view()).toMatchObject({ total: 3, extracted: 0, queued: 3, failed: 0 });

    const a = sourceAt('a.md');
    if (a === undefined) throw new Error('expected a.md recorded');
    f.db.prepare('DELETE FROM extraction_queue WHERE source_id = ?').run(a.id);
    expect(lib.view()).toMatchObject({ total: 3, extracted: 1, queued: 2 });

    put('a.md', 'a, changed');
    watcher.event('a.md');
    await lib.idle();
    expect(recorded).toHaveBeenCalledTimes(2);
    expect(lib.view()).toMatchObject({ total: 3, extracted: 0, queued: 3 });
  });

  it('a note given up on is counted apart, with its reason and no note text', async () => {
    put('a.md', 'a');
    put('b.md', 'b');
    put('c.md', 'c');
    const lib = await chosen();
    const b = sourceAt('b.md');
    const c = sourceAt('c.md');
    if (b === undefined || c === undefined) throw new Error('expected b.md and c.md recorded');
    f.db
      .prepare("UPDATE extraction_queue SET tries = 2, failure = 'too-large' WHERE source_id = ?")
      .run(b.id);
    f.db.prepare('DELETE FROM extraction_queue WHERE source_id = ?').run(c.id);
    const view = lib.view();
    expect(NotesViewSchema.parse(view)).toEqual(view);
    expect(view).toMatchObject({ total: 3, extracted: 1, queued: 1, failed: 1 });
    expect(view.files).toEqual([
      { id: expect.any(String) as string, path: 'a.md', kind: 'note', state: 'queued' },
      {
        id: b.id,
        path: 'b.md',
        kind: 'note',
        state: 'failed',
        reason: 'too-large',
      },
      { id: c.id, path: 'c.md', kind: 'note', state: 'current' },
    ]);
  });

  it('a new hash starts its tries again', async () => {
    put('a.md', 'a');
    const watcher = manualWatch();
    const lib = await chosen(library({ watch: watcher.watch }));
    f.db.prepare("UPDATE extraction_queue SET tries = 2, retry_at = 5, failure = 'cut-off'").run();
    put('a.md', 'a, changed');
    watcher.event('a.md');
    await lib.idle();
    expect(
      f.db.prepare('SELECT sha256, tries, retry_at, failure FROM extraction_queue').all(),
    ).toEqual([{ sha256: sha('a, changed'), tries: 0, retry_at: null, failure: null }]);
    expect(lib.view()).toMatchObject({ extracted: 0, queued: 1, failed: 0 });
  });
});
