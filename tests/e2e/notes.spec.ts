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

async function launch(dataDir: string): Promise<{ app: ElectronApplication; win: Page }> {
  const app = await electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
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
  const dataDir = tempDir('apoco-e2e-');
  const notes = tempDir('apoco-e2e-notes-');
  put(notes, '01-caching.md', '# Caching\nLRU evicts the least recently used.\n');
  put(notes, 'ch2/02-sharding.markdown', '# Sharding\n');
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
        sha256: sha('# Sharding\n'),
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
    put(notes, 'ch2/02-sharding.markdown', '# Sharding\n');
    put(notes, '01-caching.md', '# Caching\nLRU evicts the least recently used entry.\n');
    put(notes, '03-queues.md', '# Queues\n');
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
      { sha256: sha('# Queues\n') },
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
  put(notes, 'ch2/02-sharding.markdown', '# Sharding, revised\n');
  await expect
    .poll(() => listed(again.win), { timeout: 15_000 })
    .toContainEqual(['ch2/02-sharding.markdown', 'queued']);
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
