/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { APP_ARGS_WITH_KEYRING, startWithFakeKey } from './fakeKey';

// Written from the notes-01 entry: choosing a notes folder records each file as a source with
// its SHA-256 and watches the folder read-only; a file is re-queued for extraction only when
// its hash changes. main's folder dialog is stubbed, so the window only ever sees what main's
// dialog returned. The notes screen sits behind the key gate, so a fake key is saved first.

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const opened: ElectronApplication[] = [];
const cleanup: string[] = [];

test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

async function launch(
  dataDir: string,
  env: Record<string, string> = {},
): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
      ...env,
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  const status = await win.evaluate(() =>
    (
      globalThis as unknown as { apoco: { keyStatus(): Promise<{ state: string }> } }
    ).apoco.keyStatus(),
  );
  if (status.state !== 'ok') await startWithFakeKey(win);
  await win
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('button', { name: 'Notes' })
    .click();
  await expect(win.getByRole('heading', { name: 'Notes folder' })).toBeVisible();
  return { app, win };
}

/** Makes main's next open dialog return this folder (or a cancel). */
async function nextPick(app: ElectronApplication, path: string | undefined): Promise<void> {
  await app.evaluate(({ dialog }, picked) => {
    const answer = () =>
      Promise.resolve(
        picked === undefined
          ? { canceled: true, filePaths: [] }
          : { canceled: false, filePaths: [picked] },
      );
    Object.assign(dialog, { showOpenDialog: answer });
  }, path);
}

function put(root: string, rel: string, content: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The file list as [path, state] pairs, in order. */
async function listed(win: Page): Promise<string[][]> {
  const items = win.getByTestId('note-file');
  const out: string[][] = [];
  for (const item of await items.all()) {
    out.push([
      (await item.locator('.mono').textContent()) ?? '',
      (await item.getAttribute('data-state')) ?? '',
    ]);
  }
  return out;
}

function db(dataDir: string) {
  return new Database(join(dataDir, 'tutor.db'), { fileMustExist: true });
}

test('a chosen folder’s notes are recorded by hash, watched, and re-queued only when their bytes change', async () => {
  // No scripted Claude here: the ci transport is offline, so a note with text stays queued
  // (notes-02c). A heading-only note has no passage to send and would be taken off at once.
  const dataDir = tempDir('apoco-e2e-');
  const notes = tempDir('apoco-e2e-notes-');
  put(notes, '01-caching.md', '# Caching\nLRU evicts the least recently used.\n');
  put(notes, 'ch2/02-sharding.markdown', '# Sharding\nSplit rows by key.\n');
  put(notes, 'papers/dynamo.pdf', '%PDF-1.4 fake');
  put(notes, 'diagram.png', 'not a note');
  put(notes, '.obsidian/workspace.md', 'hidden');

  const { app, win } = await launch(dataDir);
  await nextPick(app, undefined);
  await win.getByRole('button', { name: 'Choose notes folder…' }).click();
  await expect(win.getByTestId('notes-message')).toHaveText('');
  await expect(win.getByTestId('notes-folder')).toHaveCount(0);

  await nextPick(app, notes);
  await win.getByRole('button', { name: 'Choose notes folder…' }).click();
  await expect(win.getByTestId('notes-folder')).toHaveText(basename(notes));
  await expect(win.getByTestId('notes-folder-state')).toHaveText(/Watching for changes/);
  await expect
    .poll(() => listed(win))
    .toEqual([
      ['01-caching.md', 'queued'],
      ['ch2/02-sharding.markdown', 'queued'],
      ['papers/dynamo.pdf', 'queued'],
    ]);
  await expect(win.getByTestId('notes-count')).toHaveText(
    '3 notes · 2 other files or folders passed over',
  );
  await expect(win.getByRole('button', { name: 'Change folder…' })).toBeVisible();

  // Each file is a source with the SHA-256 of its bytes, and waits for extraction.
  const store = db(dataDir);
  try {
    const rows = store
      .prepare(
        "SELECT kind, title, path, sha256 FROM sources WHERE kind IN ('note','pdf') ORDER BY path",
      )
      .all();
    expect(rows).toEqual([
      {
        kind: 'note',
        title: '01-caching.md',
        path: join(notes, '01-caching.md'),
        sha256: sha('# Caching\nLRU evicts the least recently used.\n'),
      },
      {
        kind: 'note',
        title: '02-sharding.markdown',
        path: join(notes, 'ch2', '02-sharding.markdown'),
        sha256: sha('# Sharding\nSplit rows by key.\n'),
      },
      {
        kind: 'pdf',
        title: 'dynamo.pdf',
        path: join(notes, 'papers', 'dynamo.pdf'),
        sha256: sha('%PDF-1.4 fake'),
      },
    ]);
    expect(store.prepare('SELECT COUNT(*) AS n FROM extraction_queue').get()).toEqual({ n: 3 });

    // What the extractor will do once it has read them.
    store.prepare('DELETE FROM extraction_queue').run();
    await expect
      .poll(() => listed(win))
      .toEqual([
        ['01-caching.md', 'current'],
        ['ch2/02-sharding.markdown', 'current'],
        ['papers/dynamo.pdf', 'current'],
      ]);

    // Rewritten with the same bytes: not queued. Changed bytes, and a new file: queued.
    put(notes, 'ch2/02-sharding.markdown', '# Sharding\nSplit rows by key.\n');
    put(notes, '01-caching.md', '# Caching\nLRU evicts the least recently used entry.\n');
    put(notes, '03-queues.md', '# Queues\nFirst in, first out.\n');
    unlinkSync(join(notes, 'papers', 'dynamo.pdf'));
    await expect
      .poll(() => listed(win), { timeout: 15_000 })
      .toEqual([
        ['01-caching.md', 'queued'],
        ['03-queues.md', 'queued'],
        ['ch2/02-sharding.markdown', 'current'],
      ]);
    await expect(win.getByTestId('notes-count')).toHaveText(
      '3 notes · 2 other files or folders passed over',
    );
    expect(
      store.prepare('SELECT sha256 FROM sources WHERE path = ?').get(join(notes, '01-caching.md')),
    ).toEqual({ sha256: sha('# Caching\nLRU evicts the least recently used entry.\n') });
    expect(
      store
        .prepare(
          'SELECT q.sha256 FROM extraction_queue q JOIN sources s ON s.id = q.source_id ORDER BY s.path',
        )
        .all(),
    ).toEqual([
      { sha256: sha('# Caching\nLRU evicts the least recently used entry.\n') },
      { sha256: sha('# Queues\nFirst in, first out.\n') },
    ]);
  } finally {
    store.close();
  }

  // The window never learns where the folder is.
  const seen = await win.evaluate(() =>
    (globalThis as unknown as { apoco: { notes(): Promise<unknown> } }).apoco.notes(),
  );
  expect(JSON.stringify(seen)).not.toContain(dirname(notes));

  // The choice is kept: the next run watches the same folder, with the same queue.
  await app.close();
  opened.splice(0);
  const again = await launch(dataDir);
  await expect(again.win.getByTestId('notes-folder')).toHaveText(basename(notes));
  await expect
    .poll(() => listed(again.win))
    .toEqual([
      ['01-caching.md', 'queued'],
      ['03-queues.md', 'queued'],
      ['ch2/02-sharding.markdown', 'current'],
    ]);
  put(notes, 'ch2/02-sharding.markdown', '# Sharding\nSplit rows by key, revised.\n');
  await expect
    .poll(() => listed(again.win), { timeout: 15_000 })
    .toContainEqual(['ch2/02-sharding.markdown', 'queued']);
});

// notes-02c: with a key, queued notes are extracted one at a time (the scripted transport
// answers every extraction with one concept and one claim citing the first passage), written
// with their queue-row delete; PDFs stay queued; a note too big is given up on with its reason;
// the screen counts extracted, queued and couldn't-be-read.
test('queued notes are extracted while a key exists, and the screen counts extracted and queued', async () => {
  const dataDir = tempDir('apoco-e2e-data-');
  const notes = tempDir('apoco-e2e-notes-');
  put(notes, '01-caching.md', '# Caching\nLRU evicts the least recently used.\n');
  put(notes, '02-queues.md', '# Queues\nA queue decouples producers from consumers.\n');
  put(notes, 'papers/dynamo.pdf', '%PDF-1.4 fake');
  // More text than one note may send (16 requests of 48K characters): given up on, no call.
  put(notes, 'big.md', `# Big\n${'word '.repeat(240_000)}\n`);
  const { app, win } = await launch(dataDir, { APOCO_TEST_CLAUDE: 'fake' });
  await nextPick(app, notes);
  await win.getByRole('button', { name: 'Choose notes folder…' }).click();

  await expect
    .poll(() => listed(win), { timeout: 30_000 })
    .toEqual([
      ['01-caching.md', 'current'],
      ['02-queues.md', 'current'],
      ['big.md', 'failed'],
      ['papers/dynamo.pdf', 'queued'],
    ]);
  await expect(win.getByTestId('notes-extraction')).toHaveText(
    '2 extracted · 1 queued · 1 couldn’t be read',
  );
  await expect(win.locator('[data-testid="note-file"][data-state="failed"]')).toContainText(
    'Couldn’t be read: Too long to extract.',
  );

  const store = db(dataDir);
  try {
    expect(
      store
        .prepare(
          `SELECT s.title, k.name, c.status, p.ord
           FROM claims c JOIN concepts k ON k.id = c.concept_id
           JOIN claim_passages cp ON cp.claim_id = c.id JOIN passages p ON p.id = cp.passage_id
           JOIN sources s ON s.id = p.source_id ORDER BY s.title`,
        )
        .all(),
    ).toEqual([
      { title: '01-caching.md', name: 'Scripted concept', status: 'active', ord: 0 },
      { title: '02-queues.md', name: 'Scripted concept', status: 'active', ord: 0 },
    ]);
    expect(
      store
        .prepare(
          `SELECT s.title, q.tries, q.failure FROM extraction_queue q
           JOIN sources s ON s.id = q.source_id ORDER BY s.title`,
        )
        .all(),
    ).toEqual([
      { title: 'big.md', tries: 2, failure: 'too-large' },
      { title: 'dynamo.pdf', tries: 0, failure: null },
    ]);

    // Changed bytes: queued again, then extracted again; the old claim (no evidence) is gone.
    put(notes, '01-caching.md', '# Caching\nLRU evicts the least recently used entry.\n');
    await expect
      .poll(() => listed(win), { timeout: 30_000 })
      .toContainEqual(['01-caching.md', 'queued']);
    await expect
      .poll(() => listed(win), { timeout: 30_000 })
      .toContainEqual(['01-caching.md', 'current']);
    await expect(win.getByTestId('notes-extraction')).toHaveText(
      '2 extracted · 1 queued · 1 couldn’t be read',
    );
    expect(store.prepare('SELECT count(*) AS n FROM claims').get()).toEqual({ n: 2 });
    // The big note was never sent: only the two extractions and the re-extraction ran.
    expect(store.prepare('SELECT count(*) AS n FROM agent_runs').get()).toEqual({ n: 3 });
  } finally {
    store.close();
  }
});

test('without a key nothing is extracted: notes stay queued', async () => {
  const dataDir = tempDir('apoco-e2e-data-');
  const notes = tempDir('apoco-e2e-notes-');
  put(notes, '01-caching.md', '# Caching\n');
  const { app, win } = await launch(dataDir, { APOCO_TEST_CLAUDE: 'fake' });
  await win.evaluate(() =>
    (globalThis as unknown as { apoco: { removeKey(): Promise<unknown> } }).apoco.removeKey(),
  );
  // Notes sits behind the key gate, so the folder is chosen through the bridge itself.
  await nextPick(app, notes);
  const picked = await win.evaluate(() =>
    (
      globalThis as unknown as { apoco: { pickNotesFolder(): Promise<{ ok: boolean }> } }
    ).apoco.pickNotesFolder(),
  );
  expect(picked.ok).toBe(true);
  await expect
    .poll(
      async () =>
        await win.evaluate(() =>
          (
            globalThis as unknown as { apoco: { notes(): Promise<{ queued: number }> } }
          ).apoco.notes(),
        ),
      { timeout: 15_000 },
    )
    .toMatchObject({ total: 1, queued: 1, extracted: 0 });
  // Give a pass time to run, had it been going to.
  await win.waitForTimeout(1_500);
  const store = db(dataDir);
  try {
    expect(store.prepare('SELECT count(*) AS n FROM agent_runs').get()).toEqual({ n: 0 });
    expect(store.prepare('SELECT tries FROM extraction_queue').all()).toEqual([{ tries: 0 }]);
  } finally {
    store.close();
  }
});

test('refuses the app’s own data folder as a notes folder', async () => {
  const parent = tempDir('apoco-e2e-parent-');
  const dataDir = join(parent, 'data');
  mkdirSync(dataDir);
  const { app, win } = await launch(dataDir);
  await nextPick(app, parent);
  await win.getByRole('button', { name: 'Choose notes folder…' }).click();
  await expect(win.getByTestId('notes-message')).toHaveText(
    'That folder holds Apoco’s own data, or sits inside it. Choose the folder your notes are in.',
  );
  await expect(win.getByTestId('notes-folder')).toHaveCount(0);
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
