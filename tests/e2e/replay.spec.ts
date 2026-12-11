/* eslint-disable security/detect-non-literal-fs-filename -- the log is in the temp data dir this test made */
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_ARGS_WITH_KEYRING, startWithFakeKey } from './fakeKey';

// Written from the test-01 entry: with APOCO_TEST_REPLAY the app's Claude calls are served from a
// recording (here the hand-made tests/fixtures/recordings/ask-cache-aside), and a request that no
// longer matches it fails as "recording is stale". The key is fake; nothing reaches the network.
const RECORDING = join(__dirname, '..', 'fixtures', 'recordings', 'ask-cache-aside');

const opened: ElectronApplication[] = [];
test.afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

interface LogLine {
  readonly msg: string;
  readonly fields?: { readonly agent?: string; readonly remaining?: number };
}

function logLines(dataDir: string): LogLine[] {
  const log = join(dataDir, 'logs', 'main.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as LogLine);
}

/** main.log's lines saying the recording didn't match: these name the agent and the path. */
function staleLines(dataDir: string): string[] {
  return logLines(dataDir)
    .map((l) => l.msg)
    .filter(
      (msg) => msg.startsWith('recording is stale') || msg.startsWith('recording has no more'),
    );
}

/** Waits for check to pass; if the recording went stale, the failure is main.log's stale lines. */
async function untilReplayed(dataDir: string, check: () => Promise<void>): Promise<void> {
  await expect(async () => {
    expect(staleLines(dataDir), 'the recording no longer matches the app').toEqual([]);
    await check();
  }).toPass({ timeout: 15_000 });
}

test('a recorded session replays through the app: question, reply, follow-up, reply', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'apoco-e2e-'));
  const app = await electron.launch({
    chromiumSandbox: true,
    args: APP_ARGS_WITH_KEYRING,
    env: {
      ...process.env,
      APOCO_DATA_DIR: dataDir,
      APOCO_ENV: 'ci',
      APOCO_TEST_KEY_VERIFIER: 'accept',
      APOCO_TEST_REPLAY: RECORDING,
    },
  });
  opened.push(app);
  const win = await app.firstWindow();
  await expect(win.getByRole('heading', { level: 1 })).toBeVisible();
  await startWithFakeKey(win);
  await expect(win.getByRole('heading', { name: 'Apoco', level: 1 })).toBeVisible();

  const question = win.getByLabel('What’s on your mind?');
  await question.fill('Why does cache-aside go stale?');
  await question.press('Enter');
  const tutor = win.getByTestId('message-tutor');
  await untilReplayed(dataDir, () =>
    expect(tutor).toHaveText(
      'Before we go further: right after the database changes, what does a reader get from the cache?',
      { timeout: 500 },
    ),
  );

  const reply = win.getByLabel('Reply in your own words');
  await reply.fill('Because the cache still holds the old value after the write.');
  await reply.press('Enter');
  await untilReplayed(dataDir, () =>
    expect(tutor.nth(1)).toHaveText('Good. So what would make that old value go away, and when?', {
      timeout: 500,
    }),
  );
  expect(staleLines(dataDir)).toEqual([]);
  // Every recorded call was served: the last one left none.
  const served = logLines(dataDir).filter((l) => l.msg === 'claude.replay served');
  expect(served.map((l) => l.fields?.agent)).toEqual(['router', 'tutor', 'router', 'tutor']);
  expect(served.at(-1)?.fields?.remaining).toBe(0);
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
