import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { AttachmentStore } from '../../../src/main/attachments/attachmentStore.js';
import type { ClaudeClientDeps } from '../../../src/main/claude/claudeClient.js';
import { ClientHolder } from '../../../src/main/claude/clientHolder.js';
import { migrate, openDb, type Db } from '../../../src/main/db/db.js';
import type { EventSink } from '../../../src/main/ipcEvents.js';
import { ApiKey } from '../../../src/main/key/apiKey.js';
import type { KeyGeneration } from '../../../src/main/key/keyStore.js';
import { createAskSession } from '../../../src/main/sessions/sessionStore.js';
import { DraftRevisions } from '../../../src/main/sessions/draftRevisions.js';
import { routeNote } from '../../../src/main/sessions/router.js';
import { TurnRunner } from '../../../src/main/sessions/turns.js';
import { startTelemetry, type Telemetry } from '../../../src/main/telemetry/tracing.js';
import { QuestionTextSchema } from '../../../src/shared/sessionIpc.js';
import { fakeTransport, routed, type Respond } from './fakeAnthropic.js';

// Shared setup for the turns tests (test-02 split turns.test.ts). Written from the chat-02 entry and architecture/index.html ("A text turn", "The composer",
// messages and agent_runs tables, IPC turn events). A fake transport stands in for Anthropic
// and the key is fake (AGENTS.md): nothing here reaches the network.

export const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';
export const QUESTION = 'QUESTION-why-does-cache-aside-go-stale';
export const SENT = 'SENT-readers-see-old-values';
export const REPLY = ['REPLY-what ', 'do you ', 'think?'];
/** What every tutor request ends with here: the router said answer (chat-03). */
export const NOTE = { type: 'text', text: routeNote('answer') };

let telemetry: Telemetry | undefined;
/** Each test file runs this after every test: it stops the telemetry setup() started. */
export async function stopTelemetry(): Promise<void> {
  await telemetry?.shutdown();
  telemetry = undefined;
}

export const MessageRow = z.object({
  id: z.string(),
  session_id: z.string(),
  role: z.enum(['user', 'tutor']),
  text: z.string(),
  content_json: z.string().nullable(),
  via: z.string(),
  interrupted: z.number(),
  agent_run_id: z.string().nullable(),
});
export const RunRow = z.object({
  id: z.string(),
  agent: z.string(),
  session_id: z.string().nullable(),
  prompt_version: z.number(),
  stop_reason: z.string().nullable(),
  error: z.string().nullable(),
});

export interface Event {
  readonly channel: string;
  readonly payload: Record<string, unknown>;
}

export function fakeKey(): ApiKey {
  const key = ApiKey.parse(KEY);
  if (key === undefined) throw new Error('fixture key should parse');
  return key;
}

export function setup(
  responses: Respond[],
  options: {
    key?: boolean;
    fetch?: ClaudeClientDeps['fetch'];
    /** Holds each key load until the test lets it finish. */
    gate?: Promise<void>;
    /** A 401 is for a key that has since been replaced. */
    staleKey?: boolean;
    /** Where image blocks come from, instead of the attachments folder. */
    imageBlock?: AttachmentStore['imageBlock'];
  } = {},
) {
  const db: Db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  // Every message is routed first (chat-03); here the router always says answer.
  const transport = fakeTransport(responses, { structured: routed('answer') });
  const deps: ClaudeClientDeps = {
    db,
    tracer: telemetry.tracer,
    fetch: options.fetch ?? transport.fetch,
    maxRetries: 0,
  };
  const logs: { msg: string; fields: unknown }[] = [];
  let loads = 0;
  const keys = {
    loadCurrent: async () => {
      loads += 1;
      await options.gate;
      return options.key === false ? undefined : { key: fakeKey(), generation: 1 as KeyGeneration };
    },
  };

  const events: Event[] = [];
  const sink: EventSink = {
    send(channel, payload) {
      events.push({ channel, payload: z.record(z.string(), z.unknown()).parse(payload) });
    },
  };
  const holder: ClientHolder = new ClientHolder(
    keys,
    deps,
    () => {
      turns.abortAll();
    },
    // As KeyStore answers: the 401 was for the saved key, unless the test says it is stale.
    () => Promise.resolve(options.staleKey !== true),
  );
  const drafts = new DraftRevisions();
  const attachments = new AttachmentStore(db, mkdtempSync(join(tmpdir(), 'apoco-turns-')));
  const turns: TurnRunner = new TurnRunner({
    db,
    tracer: telemetry.tracer,
    attachments:
      options.imageBlock === undefined ? attachments : { imageBlock: options.imageBlock },
    client: () => holder.get(),
    rejectedCurrentKey: (client) => holder.rejection(client),
    drafts,
    events: sink,
    log: {
      error: (msg, fields) => {
        logs.push({ msg: String(msg), fields });
      },
    },
  });
  const session = createAskSession(db, QuestionTextSchema.parse(QUESTION));
  const messages = () =>
    z
      .array(MessageRow)
      .parse(db.prepare('SELECT * FROM messages ORDER BY created_at, rowid').all());
  // The tutor's own rows. Each turn also records one router row (chat-03): tests/unit/router.test.ts.
  const runs = () =>
    z.array(RunRow).parse(db.prepare(`SELECT * FROM agent_runs WHERE agent = 'tutor'`).all());
  const routerRuns = () =>
    z.array(RunRow).parse(db.prepare(`SELECT * FROM agent_runs WHERE agent = 'router'`).all());
  const spans = () =>
    z
      .array(z.object({ name: z.string(), attributes: z.string(), status: z.string() }))
      .parse(db.prepare('SELECT name, attributes, status FROM spans').all());
  const of = (channel: string) => events.filter((e) => e.channel === channel);
  return {
    db,
    turns,
    attachments,
    holder,
    drafts,
    sink,
    events,
    of,
    session,
    seen: transport.seen,
    messages,
    runs,
    routerRuns,
    spans,
    logs,
    loads: () => loads,
  };
}

export async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timed out waiting');
}

export const send = (s: ReturnType<typeof setup>, text = SENT) =>
  s.turns.send({ sessionId: s.session.id, text, via: 'typed' });
