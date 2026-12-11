import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AttachmentStore } from '../../src/main/attachments/attachmentStore.js';
import { ClaudeClient } from '../../src/main/claude/claudeClient.js';
import { seedPrompts } from '../../src/main/claude/promptVersions.js';
import { loadRecording, replayTransport } from '../../src/main/claude/recording.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import type { Fetch } from '../../src/main/key/claudeSdk.js';
import { DraftRevisions } from '../../src/main/sessions/draftRevisions.js';
import { createAskSession } from '../../src/main/sessions/sessionStore.js';
import { TurnRunner } from '../../src/main/sessions/turns.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { QuestionTextSchema } from '../../src/shared/sessionIpc.js';

// test-01: the hand-made recording tests/e2e/replay.spec.ts replays through the app, replayed
// here through the same TurnRunner, router and ClaudeClient the app uses. If a prompt or request
// shape changes, this fails first and names where ("recording is stale: ..."); remake the
// recording then (docs/recording.md). The key is fake and nothing reaches the network.

const FIXTURE = join(__dirname, '..', 'fixtures', 'recordings', 'ask-cache-aside');
const QUESTION = 'Why does cache-aside go stale?';
const FOLLOW_UP = 'Because the cache still holds the old value after the write.';
const FIRST_REPLY =
  'Before we go further: right after the database changes, what does a reader get from the cache?';
const SECOND_REPLY = 'Good. So what would make that old value go away, and when?';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

/** The app's ask flow: create the session, respond to its question, then send a follow-up. */
async function askFlow(fetch: Fetch) {
  const db = openDb(':memory:');
  migrate(db);
  seedPrompts(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const key = ApiKey.parse('sk-ant-fake-replay-0123456789-abcdefghij-WXYZ');
  if (key === undefined) throw new Error('fixture key should parse');
  const client = new ClaudeClient(key, { db, tracer: telemetry.tracer, fetch, maxRetries: 0 });
  const turns = new TurnRunner({
    db,
    tracer: telemetry.tracer,
    attachments: new AttachmentStore(db, mkdtempSync(join(tmpdir(), 'apoco-replay-'))),
    client: () => Promise.resolve(client),
    rejectedCurrentKey: () => Promise.resolve(false),
    drafts: new DraftRevisions(),
    events: { send: () => undefined },
    log: { error: () => undefined },
  });
  const session = createAskSession(db, QuestionTextSchema.parse(QUESTION));
  expect(await turns.respond(session.id)).toMatchObject({ ok: true });
  await turns.settled();
  expect(await turns.send({ sessionId: session.id, text: FOLLOW_UP, via: 'typed' })).toMatchObject({
    ok: true,
  });
  await turns.settled();
  return z
    .array(z.object({ role: z.string(), text: z.string() }))
    .parse(db.prepare('SELECT role, text FROM messages ORDER BY created_at, rowid').all());
}

describe('the ask-cache-aside recording', () => {
  it('replays through the app’s turn runner with nothing stale or left over', async () => {
    const replay = replayTransport(loadRecording(FIXTURE));
    const messages = await askFlow(replay.fetch);
    expect(replay.problems()).toEqual([]);
    expect(replay.remaining()).toBe(0);
    expect(messages).toEqual([
      { role: 'user', text: QUESTION },
      { role: 'tutor', text: FIRST_REPLY },
      { role: 'user', text: FOLLOW_UP },
      { role: 'tutor', text: SECOND_REPLY },
    ]);
  });
});
