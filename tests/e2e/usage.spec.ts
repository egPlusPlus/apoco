import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordAgentRun, type AgentRun } from '../../src/main/claude/agentRuns.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import { dbPath } from '../../src/main/paths.js';
import { monthBounds } from '../../src/main/usage/usageStore.js';
import { APP_ARGS_WITH_KEYRING, startWithFakeKey } from './fakeKey';

// Written from the settings-01 entry: Settings shows this month's input and output tokens from
// agent_runs. Rows are seeded straight into a fresh tutor.db before launch; no Claude call is
// made and the key is a fake one checked by the scripted verifier.

// The app and this test share one time zone, so both agree on where the month starts.
const TZ = 'America/Los_Angeles';

const opened: ElectronApplication[] = [];
test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

const RUN: AgentRun = {
  agent: 'tutor',
  model: 'claude-opus-5-5',
  effort: 'medium',
  sessionId: null,
  promptVersion: 1,
  inputTokens: 0,
  outputTokens: 0,
  cacheRead: 0,
  cacheWrite: 0,
  stopReason: 'end_turn',
  error: null,
  latencyMs: 10,
};

function seed(dir: string): void {
  const savedTz = process.env.TZ;
  process.env.TZ = TZ;
  const { from } = monthBounds(Date.now());
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;

  const db = openDb(dbPath(dir));
  migrate(db);
  // Last month, one millisecond before this one starts: not counted.
  recordAgentRun(
    db,
    { ...RUN, inputTokens: 900_000, outputTokens: 900_000, cacheRead: 9, cacheWrite: 9 },
    from - 1,
  );
  // The first instant of this month.
  recordAgentRun(
    db,
    { ...RUN, inputTokens: 1_234_567, outputTokens: 890, cacheRead: 40_000, cacheWrite: 1_500 },
    from,
  );
  // Past Number.MAX_SAFE_INTEGER (2^53 + 1), so a float anywhere on the way would show ...992.
  db.prepare(
    `INSERT INTO agent_runs VALUES ('01J0000000000000000000BIG1', 'grader', 'claude-opus-5-5',
       'high', NULL, 1, 0, ?, 0, 0, 'end_turn', NULL, 1, ?)`,
  ).run(9_007_199_254_740_993n, from + 1);
  db.close();
}

test("Settings shows this month's tokens from agent_runs, and not last month's", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-usage-e2e-'));
  seed(dir);
  const app = await electron.launch({
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
      TZ,
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await startWithFakeKey(win);
  await win
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('button', { name: 'Settings' })
    .click();

  const section = win.getByRole('region', { name: 'Usage this month' });
  await expect(section).toBeVisible();
  await expect(section.getByTestId('usage-inputTokens')).toHaveText('1,234,567');
  await expect(section.getByTestId('usage-outputTokens')).toHaveText('9,007,199,254,741,883');
  await expect(section.getByTestId('usage-cacheReadTokens')).toHaveText('40,000');
  await expect(section.getByTestId('usage-cacheWriteTokens')).toHaveText('1,500');
  const month = new Date().toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: TZ,
  });
  await expect(section.getByTestId('usage-month')).toContainText(month);
});
