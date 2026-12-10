import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { APP_ARGS_WITH_KEYRING, startWithFakeKey } from './fakeKey';

// Written from the agents-01 entry: turn on Builder mode in Settings, edit the tutor's prompt
// in Agents, then a message's agent_runs row records the new version. APOCO_TEST_CLAUDE=fake
// streams a scripted reply and the key is fake: nothing reaches the network.

const EDITED = 'EDITED-E2E tutor prompt: ask one question at a time, never give the answer.';

const opened: ElectronApplication[] = [];
test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

function tutorRuns(dataDir: string): { version: number; text: string }[] {
  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT r.prompt_version AS version, p.system_text AS text FROM agent_runs r
         JOIN prompt_versions p ON p.agent = r.agent AND p.version = r.prompt_version
         WHERE r.agent = 'tutor' ORDER BY r.created_at, r.rowid`,
      )
      .all() as { version: number; text: string }[];
  } finally {
    db.close();
  }
}

test('Builder mode edits the tutor prompt as a new version, and the next turn records it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-agents-e2e-'));
  const app = await electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
      APOCO_TEST_CLAUDE: 'fake',
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await startWithFakeKey(win);
  const sidebar = win.getByRole('navigation', { name: 'Sidebar' });

  // Agents shows only once Builder mode is on.
  await expect(sidebar.getByRole('button', { name: 'Agents' })).toHaveCount(0);
  await sidebar.getByRole('button', { name: 'Settings' }).click();
  const toggle = win.getByRole('switch', { name: 'Builder mode' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await sidebar.getByRole('button', { name: 'Agents' }).click();

  await expect(win.getByRole('heading', { name: 'Agents', level: 1 })).toBeVisible();
  await expect(win.getByRole('list', { name: 'Agents' }).getByRole('button')).toHaveCount(10);
  await expect(win.getByTestId('prompt-version')).toHaveText('Version 1 · default');
  const prompt = win.getByLabel('Tutor prompt');
  await expect(prompt).toHaveValue(/one question at a time/);
  await prompt.fill(EDITED);
  await win.getByRole('button', { name: 'Save' }).click();
  await expect(win.getByTestId('prompt-message')).toHaveText(
    'Saved as version 2. New calls use it.',
  );
  await expect(win.getByTestId('prompt-version')).toHaveText('Version 2 · edited');

  // Builder mode survives a reload (settings.builder_mode).
  await win.reload();
  await expect(sidebar.getByRole('button', { name: 'Agents' })).toBeVisible();

  await sidebar.getByRole('button', { name: 'Home' }).click();
  await win.getByLabel('What’s on your mind?').fill('Why does cache-aside go stale?');
  await win.getByLabel('What’s on your mind?').press('Enter');
  await expect(win.getByTestId('message-tutor')).toHaveCount(1, { timeout: 15_000 });

  await expect.poll(() => tutorRuns(dataDir)).toEqual([{ version: 2, text: EDITED }]);
});

test('a save that conflicts with another window keeps your text and saves on top', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-agents-e2e-'));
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
  await startWithFakeKey(win);
  const sidebar = win.getByRole('navigation', { name: 'Sidebar' });
  await sidebar.getByRole('button', { name: 'Settings' }).click();
  await win.getByRole('switch', { name: 'Builder mode' }).click();
  await sidebar.getByRole('button', { name: 'Agents' }).click();
  await expect(win.getByTestId('prompt-version')).toHaveText('Version 1 · default');

  // Another window saves version 2 while this one is still on version 1.
  const other = await win.evaluate(
    (text) =>
      (
        globalThis as unknown as {
          apoco: { savePrompt(r: unknown): Promise<unknown> };
        }
      ).apoco.savePrompt({ agent: 'tutor', text, baseVersion: 1 }),
    'OTHER-WINDOW prompt',
  );
  expect(other).toEqual({ ok: true, version: 2 });

  const MINE = 'MINE-E2E prompt typed in this window';
  const prompt = win.getByLabel('Tutor prompt');
  await prompt.fill(MINE);
  await win.getByRole('button', { name: 'Save' }).click();
  await expect(win.getByTestId('prompt-conflict')).toContainText('Version 2 was saved');
  await expect(prompt).toHaveValue(MINE);
  await expect(win.getByRole('button', { name: 'Load version 2' })).toBeVisible();

  await win.getByRole('button', { name: 'Save' }).click();
  await expect(win.getByTestId('prompt-message')).toHaveText(
    'Saved as version 3. New calls use it.',
  );
  await expect(win.getByTestId('prompt-conflict')).toHaveCount(0);
  await expect(prompt).toHaveValue(MINE);

  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  try {
    expect(
      db.prepare("SELECT version, system_text FROM prompt_versions WHERE agent = 'tutor'").all(),
    ).toEqual([
      { version: 1, system_text: expect.any(String) as unknown },
      { version: 2, system_text: 'OTHER-WINDOW prompt' },
      { version: 3, system_text: MINE },
    ]);
  } finally {
    db.close();
  }
});

test('main refuses prompt saves while Builder mode is off, and takes them once it is on', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-agents-e2e-'));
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
  await startWithFakeKey(win);
  const save = (text: string, baseVersion: number) =>
    win.evaluate(
      ([t, v]) =>
        (
          globalThis as unknown as {
            apoco: { savePrompt(r: unknown): Promise<unknown> };
          }
        ).apoco.savePrompt({ agent: 'tutor', text: t, baseVersion: v }),
      [text, baseVersion] as const,
    );

  // Off (the default): the window can still read prompts, but main refuses the save.
  await expect(save('OFF-E2E prompt', 1)).resolves.toEqual({
    ok: false,
    error: 'builder-mode-off',
  });
  const agents = await win.evaluate(() =>
    (globalThis as unknown as { apoco: { agents(): Promise<unknown> } }).apoco.agents(),
  );
  expect(agents).toContainEqual(
    expect.objectContaining({ agent: 'tutor', prompt: expect.objectContaining({ version: 1 }) }),
  );

  const sidebar = win.getByRole('navigation', { name: 'Sidebar' });
  await sidebar.getByRole('button', { name: 'Settings' }).click();
  const toggle = win.getByRole('switch', { name: 'Builder mode' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await sidebar.getByRole('button', { name: 'Agents' }).click();
  await win.getByLabel('Tutor prompt').fill('ON-E2E prompt');
  await win.getByRole('button', { name: 'Save' }).click();
  await expect(win.getByTestId('prompt-message')).toHaveText(
    'Saved as version 2. New calls use it.',
  );

  // Off again: refused again, and nothing more is stored.
  await sidebar.getByRole('button', { name: 'Settings' }).click();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(sidebar.getByRole('button', { name: 'Agents' })).toHaveCount(0);
  await expect(save('OFF-AGAIN prompt', 2)).resolves.toEqual({
    ok: false,
    error: 'builder-mode-off',
  });

  const db = new DatabaseSync(join(dataDir, 'tutor.db'), { readOnly: true });
  try {
    expect(
      db
        .prepare("SELECT version, system_text FROM prompt_versions WHERE agent = 'tutor'")
        .all()
        .map((r) => r['system_text']),
    ).toEqual([expect.any(String) as unknown, 'ON-E2E prompt']);
  } finally {
    db.close();
  }
});
