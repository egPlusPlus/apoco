/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ClaudeClient } from '../../src/main/claude/claudeClient.js';
import { savePrompt, seedPrompts } from '../../src/main/claude/promptVersions.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import {
  ExtractionRunner,
  MAX_PAUSE_MS,
  MAX_RETRY_AFTER_MS,
  MAX_TRIES,
  PAUSE_MS,
  type ExtractionRunnerDeps,
} from '../../src/main/notes/extractionRunner.js';
import { extractorPrompt } from '../../src/main/notes/extractor.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import {
  apiError,
  fakeTransport,
  hanging,
  stopped,
  streamed,
  type Respond,
} from './helpers/fakeAnthropic.js';

// Written from the notes-02c entry: queued notes are extracted one at a time while a key
// exists, written in one transaction with the queue-row delete. A fake transport stands in for
// Anthropic and the key is fake (AGENTS.md): nothing here reaches the network or spends tokens.

const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';
/** Note text that must never reach a span, a log or agent_runs. */
const SECRET = 'NOTE-TEXT-never-in-telemetry';
const T0 = 1_765_000_000_000;
const RETRY_MS = 60_000;

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const id = (n: number) => `01J0000000000000000000${String(n).padStart(4, '0')}`;

let telemetry: Telemetry | undefined;
const cleanup: (() => void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) fn();
  await telemetry?.shutdown();
  telemetry = undefined;
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function setup(responses: Respond[], options: Partial<ExtractionRunnerDeps> = {}) {
  const folder = tempDir('apoco-extract-');
  const db: Db = openDb(':memory:');
  migrate(db);
  seedPrompts(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const transport = fakeTransport(responses);
  const key = ApiKey.parse(KEY);
  if (key === undefined) throw new Error('fixture key should parse');
  const tracer = telemetry.tracer;
  /** A client for this database reaching Anthropic through this fake fetch. */
  const makeClient = (fetch: typeof transport.fetch) =>
    new ClaudeClient(key, { db, tracer, fetch, maxRetries: 0 });
  const state: {
    now: number;
    hasKey: boolean;
    client: ClaudeClient;
    folder: string;
    /** When set, the id handed out this many calls from now throws instead. */
    failIdIn: number | undefined;
  } = {
    now: T0,
    hasKey: true,
    client: makeClient(transport.fetch),
    folder,
    failIdIn: undefined,
  };
  const warn = vi.fn();
  const runner = new ExtractionRunner({
    db,
    tracer: telemetry.tracer,
    log: { warn },
    client: () => Promise.resolve(state.hasKey ? state.client : undefined),
    folder: () => state.folder,
    newId: () => {
      if (state.failIdIn !== undefined && --state.failIdIn === 0) {
        state.failIdIn = undefined;
        throw new Error('id source failed');
      }
      return ulid();
    },
    now: () => state.now,
    retryMs: RETRY_MS,
    ...options,
  });
  cleanup.push(() => {
    runner.close();
  });
  let n = 0;
  /** A file in the folder, recorded as a source and queued as notes-01's scan would. */
  const add = (rel: string, text: string, kind: 'note' | 'pdf' = 'note', root = folder) => {
    const abs = join(root, rel);
    writeFileSync(abs, text);
    const sourceId = id(++n);
    db.prepare(
      `INSERT INTO sources (id, kind, title, path, url, sha256, status, added_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'approved', ?)`,
    ).run(sourceId, kind, rel, abs, sha(text), T0);
    db.prepare('INSERT INTO extraction_queue (source_id, sha256, queued_at) VALUES (?, ?, ?)').run(
      sourceId,
      sha(text),
      T0 + n,
    );
    return { sourceId, abs };
  };
  /** The file changed and applyScan re-queued its new hash. */
  const rewrite = (sourceId: string, abs: string, text: string) => {
    writeFileSync(abs, text);
    db.prepare('UPDATE sources SET sha256 = ? WHERE id = ?').run(sha(text), sourceId);
    db.prepare(
      `INSERT INTO extraction_queue (source_id, sha256, queued_at) VALUES (?, ?, ?)
       ON CONFLICT (source_id) DO UPDATE SET sha256 = excluded.sha256,
         queued_at = excluded.queued_at, tries = 0, retry_at = NULL`,
    ).run(sourceId, sha(text), state.now);
  };
  const pass = async () => {
    runner.kick();
    await runner.idle();
  };
  return {
    db,
    folder,
    seen: transport.seen,
    runner,
    state,
    warn,
    add,
    rewrite,
    pass,
    makeClient,
  };
}

/** A structured reply carrying this JSON, streamed in two pieces. */
function reply(value: unknown): Respond {
  const text = JSON.stringify(value);
  const half = Math.floor(text.length / 2);
  return streamed([text.slice(0, half), text.slice(half)]);
}
const claim = (text: string, passages: string[]) => ({
  text,
  rubric: `rubric for ${text}`,
  passages,
});
const concept = (name: string, claims: ReturnType<typeof claim>[]) => ({
  name,
  summary: `${name} summary`,
  claims,
});
const offline: Respond = () => {
  throw new TypeError('fetch failed (offline)');
};

const NOTE =
  '# Caching\n\nLRU evicts the oldest entry.\n\n## TTL\n\nEntries expire after a while.\n';

const QueueRow = z.object({
  source_id: z.string(),
  sha256: z.string(),
  tries: z.number(),
  retry_at: z.number().nullable(),
  failure: z.string().nullable(),
});
const queue = (db: Db) =>
  z
    .array(QueueRow)
    .parse(
      db
        .prepare(
          'SELECT source_id, sha256, tries, retry_at, failure FROM extraction_queue ORDER BY 1',
        )
        .all(),
    );
const count = (db: Db, table: string) =>
  z.object({ n: z.number() }).parse(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).n;
const Sent = z.object({
  messages: z.array(z.object({ content: z.string() })),
});
const sentTexts = (body: Record<string, unknown>) =>
  z
    .object({ passages: z.array(z.object({ ref: z.string(), text: z.string() })) })
    .parse(JSON.parse(Sent.parse(body).messages[0]?.content ?? ''))
    .passages.map((p) => p.text);

const ClaimRow = z.object({
  id: z.string(),
  concept: z.string(),
  text: z.string(),
  status: z.string(),
  agent_run_id: z.string(),
});
const claims = (db: Db) =>
  z.array(ClaimRow).parse(
    db
      .prepare(
        `SELECT c.id, k.name AS concept, c.text, c.status, c.agent_run_id
           FROM claims c JOIN concepts k ON k.id = c.concept_id ORDER BY c.text`,
      )
      .all(),
  );
/** Each claim's text with the ord and current-ness of every passage it cites. */
const citations = (db: Db) =>
  z
    .array(
      z.object({ text: z.string(), ord: z.number(), superseded: z.number(), status: z.string() }),
    )
    .parse(
      db
        .prepare(
          `SELECT c.text, p.ord, p.superseded_at IS NOT NULL AS superseded, c.status
           FROM claims c JOIN claim_passages cp ON cp.claim_id = c.id
           JOIN passages p ON p.id = cp.passage_id ORDER BY c.text, p.ord`,
        )
        .all(),
    );

describe('ExtractionRunner', () => {
  it('extracts a queued note and deletes its queue row with the same write', async () => {
    const f = setup([
      reply({
        concepts: [
          concept('LRU eviction', [claim('LRU drops the oldest entry', ['p1'])]),
          concept('TTL', [claim('Entries expire', ['p2', 'p1'])]),
        ],
      }),
    ]);
    const { sourceId } = f.add('07-caching.md', NOTE);
    await f.pass();

    expect(f.seen).toHaveLength(1);
    const body = f.seen[0]?.body ?? {};
    expect(JSON.stringify(body['system'])).toContain(
      JSON.stringify(extractorPrompt(f.db).text).slice(1, 40),
    );
    expect(sentTexts(body)).toEqual([
      'LRU evicts the oldest entry.',
      'Entries expire after a while.',
    ]);
    expect(queue(f.db)).toEqual([]);
    expect(
      f.db
        .prepare('SELECT source_id AS s, ord, superseded_at AS sup FROM passages ORDER BY ord')
        .all(),
    ).toEqual([
      { s: sourceId, ord: 0, sup: null },
      { s: sourceId, ord: 1, sup: null },
    ]);
    const run = z
      .object({ id: z.string() })
      .parse(db1(f.db, "SELECT id FROM agent_runs WHERE agent = 'extractor'"));
    expect(claims(f.db)).toEqual([
      {
        id: expect.any(String) as string,
        concept: 'TTL',
        text: 'Entries expire',
        status: 'active',
        agent_run_id: run.id,
      },
      {
        id: expect.any(String) as string,
        concept: 'LRU eviction',
        text: 'LRU drops the oldest entry',
        status: 'active',
        agent_run_id: run.id,
      },
    ]);
    expect(citations(f.db)).toEqual([
      { text: 'Entries expire', ord: 0, superseded: 0, status: 'active' },
      { text: 'Entries expire', ord: 1, superseded: 0, status: 'active' },
      { text: 'LRU drops the oldest entry', ord: 0, superseded: 0, status: 'active' },
    ]);
    expect(f.db.prepare('SELECT name, status, origin FROM concepts ORDER BY name').all()).toEqual([
      { name: 'LRU eviction', status: 'unverified', origin: 'notes' },
      { name: 'TTL', status: 'unverified', origin: 'notes' },
    ]);
  });

  it('extracts queued notes one at a time, oldest first', async () => {
    let inFlight = 0;
    let most = 0;
    const one: Respond = async (init) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return reply({ concepts: [concept('A', [claim('a', ['p1'])])] })(init);
    };
    const f = setup([one, one, one]);
    f.add('b.md', 'second note\n');
    f.add('a.md', 'first note?\n');
    f.add('c.md', 'third note\n');
    f.runner.kick();
    f.runner.kick();
    await f.runner.idle();
    expect(most).toBe(1);
    expect(f.seen.map((s) => sentTexts(s.body))).toEqual([
      ['second note'],
      ['first note?'],
      ['third note'],
    ]);
    expect(queue(f.db)).toEqual([]);
  });

  it('reads the extractor prompt on every run, so a Builder-mode edit applies to the next note', async () => {
    const ok = reply({ concepts: [concept('A', [claim('a', ['p1'])])] });
    const f = setup([ok, ok]);
    f.add('a.md', 'a note\n');
    await f.pass();
    expect(savePrompt(f.db, 'extractor', 'EDITED extractor prompt', 1)).toEqual({
      ok: true,
      version: 2,
    });
    f.add('b.md', 'b note\n');
    await f.pass();
    expect(JSON.stringify(f.seen[0]?.body['system'])).not.toContain('EDITED extractor prompt');
    expect(JSON.stringify(f.seen[1]?.body['system'])).toContain('EDITED extractor prompt');
    expect(
      f.db.prepare('SELECT prompt_version AS v FROM agent_runs ORDER BY created_at, rowid').all(),
    ).toEqual([{ v: 1 }, { v: 2 }]);
  });

  it('sends nothing while there is no key, and starts when one is saved', async () => {
    const f = setup([reply({ concepts: [concept('A', [claim('a', ['p1'])])] })]);
    f.state.hasKey = false;
    const { sourceId } = f.add('a.md', 'a note\n');
    await f.pass();
    expect(f.seen).toHaveLength(0);
    expect(queue(f.db)).toEqual([
      { source_id: sourceId, sha256: sha('a note\n'), tries: 0, retry_at: null, failure: null },
    ]);
    f.state.hasKey = true;
    await f.pass();
    expect(queue(f.db)).toEqual([]);
  });

  it('leaves PDFs queued and never sends them', async () => {
    const f = setup([]);
    const { sourceId } = f.add('paper.pdf', '%PDF-1.7 fake', 'pdf');
    await f.pass();
    expect(f.seen).toHaveLength(0);
    expect(queue(f.db)).toEqual([
      {
        source_id: sourceId,
        sha256: sha('%PDF-1.7 fake'),
        tries: 0,
        retry_at: null,
        failure: null,
      },
    ]);
  });

  it('writes an empty note with no call: no passages, and the queue row goes', async () => {
    const f = setup([]);
    f.add('empty.md', '');
    await f.pass();
    expect(f.seen).toHaveLength(0);
    expect(queue(f.db)).toEqual([]);
    expect(count(f.db, 'passages')).toBe(0);
  });

  it.each([
    ['a reply that is not JSON', streamed(['{"concepts": [']), 'parse', 'unusable-reply'],
    [
      'a reply cut off at max_tokens',
      stopped(['{"concepts": [{"na'], 'max_tokens'),
      'max_tokens',
      'cut-off',
    ],
    ['a refusal', stopped([''], 'refusal'), 'refusal', 'refused'],
  ])(
    'on %s keeps the queue row, writes nothing, and tries the hash at most twice with backoff',
    async (_name, respond, outcome, reason) => {
      const f = setup([respond, respond]);
      const { sourceId } = f.add('a.md', `a note ${SECRET}\n`);
      const hash = sha(`a note ${SECRET}\n`);
      await f.pass();
      expect(f.seen).toHaveLength(1);
      expect(queue(f.db)).toEqual([
        { source_id: sourceId, sha256: hash, tries: 1, retry_at: T0 + RETRY_MS, failure: null },
      ]);
      expect(count(f.db, 'passages') + count(f.db, 'claims') + count(f.db, 'concepts')).toBe(0);

      // Before the backoff is up: not tried.
      f.state.now = T0 + RETRY_MS - 1;
      await f.pass();
      expect(f.seen).toHaveLength(1);

      f.state.now = T0 + RETRY_MS;
      await f.pass();
      expect(f.seen).toHaveLength(2);
      expect(queue(f.db)).toEqual([
        { source_id: sourceId, sha256: hash, tries: MAX_TRIES, retry_at: null, failure: reason },
      ]);

      // Given up on for this hash: never sent again, however long it waits.
      f.state.now = T0 + 1_000 * RETRY_MS;
      await f.pass();
      expect(f.seen).toHaveLength(2);
      expect(queue(f.db)).toHaveLength(1);

      const spans = z
        .array(z.object({ attributes: z.string() }))
        .parse(
          f.db.prepare("SELECT attributes FROM spans WHERE name = 'notes.extract_note'").all(),
        );
      expect(
        spans.map((s) => z.record(z.string(), z.unknown()).parse(JSON.parse(s.attributes))),
      ).toEqual([
        expect.objectContaining({ 'note.outcome': outcome, 'note.try': 1 }),
        expect.objectContaining({ 'note.outcome': outcome, 'note.try': 2 }),
      ]);
      expect(JSON.stringify(f.db.prepare('SELECT * FROM spans').all())).not.toContain(SECRET);
      expect(JSON.stringify(f.warn.mock.calls)).not.toContain(SECRET);
    },
  );

  it('a new hash for a note that was given up on is tried again', async () => {
    const bad = streamed(['nope']);
    const f = setup([bad, bad, reply({ concepts: [concept('A', [claim('a', ['p1'])])] })]);
    const { sourceId, abs } = f.add('a.md', 'a note\n');
    await f.pass();
    f.state.now += RETRY_MS;
    await f.pass();
    expect(queue(f.db)[0]?.tries).toBe(MAX_TRIES);
    f.rewrite(sourceId, abs, 'a note, fixed\n');
    await f.pass();
    expect(f.seen).toHaveLength(3);
    expect(queue(f.db)).toEqual([]);
  });

  it('a note too big to extract is refused before any call and kept queued, never tried', async () => {
    const f = setup([], { budget: { batchChars: 60 } });
    const text = `# Big\n\n${'word '.repeat(40)}\n`;
    const { sourceId } = f.add('big.md', text);
    await f.pass();
    expect(f.seen).toHaveLength(0);
    expect(queue(f.db)).toEqual([
      {
        source_id: sourceId,
        sha256: sha(text),
        tries: MAX_TRIES,
        retry_at: null,
        failure: 'too-large',
      },
    ]);
    f.state.now += 1_000 * RETRY_MS;
    await f.pass();
    expect(f.seen).toHaveLength(0);
  });

  it('a note over the read limit is not read, and is kept queued, never tried', async () => {
    const f = setup([], { maxNoteBytes: 16 });
    const { sourceId } = f.add('big.md', 'more than sixteen bytes\n');
    await f.pass();
    expect(f.seen).toHaveLength(0);
    expect(queue(f.db)[0]).toMatchObject({
      source_id: sourceId,
      tries: MAX_TRIES,
      failure: 'too-large',
    });
  });

  it('a parse failure on one note moves on to the next', async () => {
    const f = setup([
      streamed(['not json']),
      reply({ concepts: [concept('B', [claim('b', ['p1'])])] }),
    ]);
    const a = f.add('a.md', 'a note\n');
    f.add('b.md', 'b note\n');
    await f.pass();
    expect(f.seen).toHaveLength(2);
    expect(queue(f.db)).toEqual([
      {
        source_id: a.sourceId,
        sha256: sha('a note\n'),
        tries: 1,
        retry_at: T0 + RETRY_MS,
        failure: null,
      },
    ]);
  });

  it.each([
    ['offline', offline, 'connection', undefined],
    ['overloaded (500)', apiError(500, 'api_error'), 'overloaded', undefined],
    ['overloaded (529)', apiError(529, 'overloaded_error'), 'overloaded', undefined],
    ['rate-limited', apiError(429, 'rate_limit_error'), 'rate_limit', undefined],
    [
      'rate-limited for 10 min',
      apiError(429, 'rate_limit_error', { 'retry-after': '600' }),
      'rate_limit',
      600_000,
    ],
    ['refused the key the model (403)', apiError(403, 'permission_error'), 'permission', undefined],
  ])(
    '%s: pauses the pass without using a try, then sends again after the pause',
    async (_name, respond, outcome, retryAfterMs) => {
      const pause = retryAfterMs ?? PAUSE_MS;
      const ok = reply({ concepts: [concept('A', [claim('a', ['p1'])])] });
      const f = setup([respond, ok, ok]);
      const a = f.add('a.md', 'a note\n');
      const b = f.add('b.md', 'b note\n');
      await f.pass();
      expect(f.seen).toHaveLength(1);
      expect(queue(f.db)).toEqual([
        { source_id: a.sourceId, sha256: sha('a note\n'), tries: 0, retry_at: null, failure: null },
        { source_id: b.sourceId, sha256: sha('b note\n'), tries: 0, retry_at: null, failure: null },
      ]);
      // Paused: a scan or a saved key doesn't send anything until the pause is up.
      f.state.now = T0 + pause - 1;
      await f.pass();
      expect(f.seen).toHaveLength(1);
      f.state.now = T0 + pause;
      await f.pass();
      expect(f.seen.map((x) => sentTexts(x.body))).toEqual([['a note'], ['a note'], ['b note']]);
      expect(queue(f.db)).toEqual([]);
      const span = z
        .object({ attributes: z.string() })
        .parse(db1(f.db, "SELECT attributes FROM spans WHERE name = 'notes.extraction_pass'"));
      expect(JSON.parse(span.attributes)).toMatchObject({ 'notes.outcome': 'paused' });
      expect(
        z
          .array(z.object({ attributes: z.string() }))
          .parse(
            f.db.prepare("SELECT attributes FROM spans WHERE name = 'notes.extract_note'").all(),
          )
          .map(
            (s) =>
              z.record(z.string(), z.unknown()).parse(JSON.parse(s.attributes))['note.outcome'],
          ),
      ).toEqual([outcome, 'ok', 'ok']);
    },
  );

  it('each pause in a row is twice the last, up to MAX_PAUSE_MS, and a reply resets it', async () => {
    const ok = reply({ concepts: [concept('A', [claim('a', ['p1'])])] });
    const f = setup([
      offline,
      offline,
      offline,
      offline,
      offline,
      offline,
      offline,
      ok,
      offline,
      ok,
    ]);
    f.add('a.md', 'a note\n');
    await f.pass();
    expect(f.seen).toHaveLength(1);
    for (const pause of [
      2 * PAUSE_MS,
      4 * PAUSE_MS,
      8 * PAUSE_MS,
      16 * PAUSE_MS,
      MAX_PAUSE_MS,
      MAX_PAUSE_MS,
    ]) {
      const sent = f.seen.length;
      // The pause set by the last failure is up: one more send, which fails again and pauses.
      f.state.now += sent === 1 ? PAUSE_MS : 0;
      await f.pass();
      expect(f.seen).toHaveLength(sent + 1);
      f.state.now += pause - 1;
      await f.pass();
      expect(f.seen).toHaveLength(sent + 1);
      f.state.now += 1;
    }
    // A reply (here a success) ends the run of failures: the next pause starts again small.
    await f.pass();
    expect(queue(f.db)).toEqual([]);
    f.add('b.md', 'b note\n');
    await f.pass();
    const sent = f.seen.length;
    f.state.now += PAUSE_MS - 1;
    await f.pass();
    expect(f.seen).toHaveLength(sent);
    f.state.now += 1;
    await f.pass();
    expect(f.seen).toHaveLength(sent + 1);
    expect(queue(f.db)).toEqual([]);
  });

  it.each([
    ['a 403', apiError(403, 'permission_error'), 'permission', 1],
    // A 400 is tried on the next note once, to tell the account from the note.
    ['a 400 (malformed request)', apiError(400, 'invalid_request_error'), 'invalid_request', 2],
    ['a 400 billing error', apiError(400, 'billing_error'), 'invalid_request', 2],
  ])(
    '%s is about the account, not the note: then nothing, and no note uses a try',
    async (_name, respond, outcome, requests) => {
      const f = setup([respond, respond]);
      for (let i = 1; i <= 5; i++) f.add(`n${String(i)}.md`, `note ${String(i)}\n`);
      await f.pass();
      await f.pass();
      f.state.now += 1_000;
      await f.pass();
      expect(f.seen).toHaveLength(requests);
      const rows = queue(f.db);
      expect(rows).toHaveLength(5);
      expect(rows.every((r) => r.tries === 0 && r.retry_at === null && r.failure === null)).toBe(
        true,
      );
      const span = z
        .object({ attributes: z.string() })
        .parse(db1(f.db, "SELECT attributes FROM spans WHERE name = 'notes.extract_note'"));
      expect(z.record(z.string(), z.unknown()).parse(JSON.parse(span.attributes))).toMatchObject({
        'note.outcome': outcome,
      });
    },
  );

  it('a 400 only one note gets: the notes behind it are extracted, and it is given up on', async () => {
    const bad = apiError(400, 'invalid_request_error');
    const ok = reply({ concepts: [concept('B', [claim('b', ['p1'])])] });
    const f = setup([bad, ok, bad]);
    const a = f.add('a.md', 'a note\n');
    f.add('b.md', 'b note\n');
    await f.pass();
    expect(f.seen.map((x) => sentTexts(x.body))).toEqual([['a note'], ['b note']]);
    expect(queue(f.db)).toEqual([
      {
        source_id: a.sourceId,
        sha256: sha('a note\n'),
        tries: 1,
        retry_at: T0 + RETRY_MS,
        failure: null,
      },
    ]);
    // Its second 400, with nothing else queued to compare: known to be the note's, so it counts.
    f.state.now += RETRY_MS;
    await f.pass();
    expect(f.seen).toHaveLength(3);
    expect(queue(f.db)).toEqual([
      {
        source_id: a.sourceId,
        sha256: sha('a note\n'),
        tries: MAX_TRIES,
        retry_at: null,
        failure: 'rejected',
      },
    ]);
  });

  it('a 400 with no other note to compare pauses, using no try', async () => {
    const f = setup([apiError(400, 'invalid_request_error')]);
    const a = f.add('a.md', 'a note\n');
    await f.pass();
    await f.pass();
    expect(f.seen).toHaveLength(1);
    expect(queue(f.db)).toEqual([
      { source_id: a.sourceId, sha256: sha('a note\n'), tries: 0, retry_at: null, failure: null },
    ]);
  });

  it('saving a key ends a pause the account caused (403, 400), so a fixed account resumes at once', async () => {
    const ok = reply({ concepts: [concept('A', [claim('a', ['p1'])])] });
    const f = setup([apiError(403, 'permission_error'), ok]);
    f.add('a.md', 'a note\n');
    await f.pass();
    await f.pass();
    expect(f.seen).toHaveLength(1);
    f.runner.keySaved();
    await f.runner.idle();
    expect(f.seen).toHaveLength(2);
    expect(queue(f.db)).toEqual([]);
  });

  it('saving a key doesn’t end a pause for being offline', async () => {
    const f = setup([offline]);
    f.add('a.md', 'a note\n');
    await f.pass();
    f.runner.keySaved();
    await f.runner.idle();
    expect(f.seen).toHaveLength(1);
  });

  it('caps a retry-after at MAX_RETRY_AFTER_MS', async () => {
    const ok = reply({ concepts: [concept('A', [claim('a', ['p1'])])] });
    const thirtyDays = String(30 * 24 * 3600);
    const f = setup([apiError(429, 'rate_limit_error', { 'retry-after': thirtyDays }), ok]);
    f.add('a.md', 'a note\n');
    await f.pass();
    f.state.now = T0 + MAX_RETRY_AFTER_MS - 1;
    await f.pass();
    expect(f.seen).toHaveLength(1);
    f.state.now = T0 + MAX_RETRY_AFTER_MS;
    await f.pass();
    expect(f.seen).toHaveLength(2);
    expect(MAX_RETRY_AFTER_MS).toBe(60 * 60_000);
  });

  it('a 429 holds every pass, not just its note: nothing goes out before retry-after', async () => {
    const f = setup([apiError(429, 'rate_limit_error', { 'retry-after': '600' })]);
    f.add('a.md', 'a note\n');
    f.add('b.md', 'b note\n');
    await f.pass();
    f.state.now += 1_000;
    await f.pass();
    expect(f.seen).toHaveLength(1);
  });

  it('a key replaced mid-pass: the next note goes out with the new key’s client', async () => {
    const ok = reply({ concepts: [concept('A', [claim('a', ['p1'])])] });
    const second = fakeTransport([ok]);
    let swap = () => undefined as unknown;
    const f = setup([
      (init) => {
        swap();
        return ok(init);
      },
    ]);
    swap = () => {
      f.state.client = f.makeClient(second.fetch);
    };
    f.add('a.md', 'a note\n');
    f.add('b.md', 'b note\n');
    await f.pass();
    expect(f.seen.map((x) => sentTexts(x.body))).toEqual([['a note']]);
    expect(second.seen.map((x) => sentTexts(x.body))).toEqual([['b note']]);
    expect(queue(f.db)).toEqual([]);
  });

  it('the key removed mid-pass: no later note is sent', async () => {
    const ok = reply({ concepts: [concept('A', [claim('a', ['p1'])])] });
    let remove = () => undefined as unknown;
    const f = setup([
      (init) => {
        remove();
        return ok(init);
      },
      ok,
    ]);
    remove = () => {
      f.state.hasKey = false;
    };
    f.add('a.md', 'a note\n');
    const b = f.add('b.md', 'b note\n');
    await f.pass();
    expect(f.seen).toHaveLength(1);
    expect(queue(f.db)).toEqual([
      { source_id: b.sourceId, sha256: sha('b note\n'), tries: 0, retry_at: null, failure: null },
    ]);
  });

  it('the notes folder changed mid-pass: the old folder’s other notes are not sent', async () => {
    const ok = reply({ concepts: [concept('A', [claim('a', ['p1'])])] });
    const other = tempDir('apoco-other-');
    let change = () => undefined as unknown;
    const f = setup([
      (init) => {
        change();
        return ok(init);
      },
      ok,
    ]);
    change = () => {
      f.state.folder = other;
    };
    f.add('a.md', 'a note\n');
    const b = f.add('b.md', 'b note\n');
    await f.pass();
    expect(f.seen).toHaveLength(1);
    expect(queue(f.db)).toEqual([
      { source_id: b.sourceId, sha256: sha('b note\n'), tries: 0, retry_at: null, failure: null },
    ]);
  });

  it('a 401 stops the pass and counts no try: the key is the problem, not the note', async () => {
    const f = setup([apiError(401, 'authentication_error')]);
    const a = f.add('a.md', 'a note\n');
    const b = f.add('b.md', 'b note\n');
    await f.pass();
    expect(f.seen).toHaveLength(1);
    expect(queue(f.db)).toEqual([
      { source_id: a.sourceId, sha256: sha('a note\n'), tries: 0, retry_at: null, failure: null },
      { source_id: b.sourceId, sha256: sha('b note\n'), tries: 0, retry_at: null, failure: null },
    ]);
  });

  it('stop() (quit, or the key removed) aborts the call in flight and keeps the row untried', async () => {
    const ref: { runner?: ExtractionRunner } = {};
    const f = setup([
      hanging(['{"conc'], () => {
        ref.runner?.stop();
      }),
      reply({ concepts: [concept('A', [claim('a', ['p1'])])] }),
      reply({ concepts: [concept('B', [claim('b', ['p1'])])] }),
    ]);
    ref.runner = f.runner;
    const a = f.add('a.md', 'a note\n');
    f.add('b.md', 'b note\n');
    await f.pass();
    expect(f.seen).toHaveLength(1);
    expect(queue(f.db).map((r) => [r.source_id, r.tries, r.retry_at])).toEqual([
      [a.sourceId, 0, null],
      [expect.any(String), 0, null],
    ]);
    expect(count(f.db, 'passages')).toBe(0);
    // Nothing is lost: the next pass (a key saved again) picks it up.
    await f.pass();
    expect(f.seen).toHaveLength(3);
    expect(sentTexts(f.seen[1]?.body ?? {})).toEqual(['a note']);
    expect(queue(f.db)).toEqual([]);
  });

  it('close() aborts the call in flight and no pass starts after it', async () => {
    const ref: { runner?: ExtractionRunner } = {};
    const f = setup([
      hanging(['{"conc'], () => {
        ref.runner?.close();
      }),
    ]);
    ref.runner = f.runner;
    f.add('a.md', 'a note\n');
    await f.pass();
    await f.pass();
    expect(f.seen).toHaveLength(1);
    expect(queue(f.db)[0]).toMatchObject({ tries: 0, retry_at: null });
  });

  it('does not send a note whose bytes changed since it was queued', async () => {
    const f = setup([]);
    const { sourceId, abs } = f.add('a.md', 'a note\n');
    writeFileSync(abs, 'a note, edited\n');
    await f.pass();
    expect(f.seen).toHaveLength(0);
    expect(queue(f.db)).toEqual([
      { source_id: sourceId, sha256: sha('a note\n'), tries: 0, retry_at: null, failure: null },
    ]);
  });

  it('drops a result whose note was re-queued with a new hash while it ran', async () => {
    let requeue = () => undefined as unknown;
    const f = setup([
      (init) => {
        requeue();
        return reply({ concepts: [concept('A', [claim('a', ['p1'])])] })(init);
      },
    ]);
    const { sourceId, abs } = f.add('a.md', 'a note\n');
    requeue = () => {
      f.rewrite(sourceId, abs, 'a note, edited\n');
    };
    await f.pass();
    expect(f.seen).toHaveLength(1);
    expect(queue(f.db)).toEqual([
      {
        source_id: sourceId,
        sha256: sha('a note, edited\n'),
        tries: 0,
        retry_at: null,
        failure: null,
      },
    ]);
    expect(count(f.db, 'passages') + count(f.db, 'claims')).toBe(0);
  });

  it('never reads a queued note outside the current notes folder', async () => {
    const f = setup([]);
    const elsewhere = tempDir('apoco-elsewhere-');
    f.add('a.md', 'a note\n', 'note', elsewhere);
    await f.pass();
    expect(f.seen).toHaveLength(0);
    expect(queue(f.db)).toHaveLength(1);
    // Not even opened: it is never one of the pass's notes.
    expect(count(f.db, "spans WHERE name = 'notes.extract_note'")).toBe(0);
  });

  it('re-extraction deletes claims without evidence, dismisses ones with it, and keeps what they cite', async () => {
    const f = setup([
      reply({
        concepts: [
          concept('LRU eviction', [claim('LRU drops the oldest entry', ['p1'])]),
          concept('TTL', [claim('Entries expire', ['p2'])]),
        ],
      }),
      reply({
        concepts: [concept('lru  EVICTION', [claim('LRU evicts least recently used', ['p1'])])],
      }),
    ]);
    const { sourceId, abs } = f.add('07-caching.md', NOTE);
    await f.pass();
    const first = claims(f.db);
    const lru = first.find((c) => c.concept === 'LRU eviction');
    if (lru === undefined) throw new Error('expected the LRU claim');
    addEvidence(f.db, lru.id, lru.agent_run_id);
    for (const c of first)
      f.db
        .prepare(
          "INSERT INTO review_queue (claim_id, due_at, interval_days, last_result) VALUES (?, ?, 1, 'solid')",
        )
        .run(c.id, T0);

    f.rewrite(sourceId, abs, '# Caching\n\nLRU evicts the least recently used entry.\n');
    await f.pass();

    expect(queue(f.db)).toEqual([]);
    expect(claims(f.db).map((c) => [c.concept, c.text, c.status])).toEqual([
      ['LRU eviction', 'LRU drops the oldest entry', 'dismissed'],
      ['LRU eviction', 'LRU evicts least recently used', 'active'],
    ]);
    // The dismissed claim still cites its passage, kept as superseded; the new one cites the new.
    expect(citations(f.db)).toEqual([
      { text: 'LRU drops the oldest entry', ord: 0, superseded: 1, status: 'dismissed' },
      { text: 'LRU evicts least recently used', ord: 0, superseded: 0, status: 'active' },
    ]);
    // The TTL passage nothing cites any more is gone, and so is the concept left without claims.
    expect(count(f.db, 'passages')).toBe(2);
    expect(f.db.prepare('SELECT name FROM concepts').all()).toEqual([{ name: 'LRU eviction' }]);
    expect(count(f.db, 'evidence')).toBe(1);
    // Neither the deleted claim nor the dismissed one is due for review any more.
    expect(count(f.db, 'review_queue')).toBe(0);
  });

  it('re-extraction dismisses, not deletes, a claim the verifier has a finding on', async () => {
    const f = setup([
      reply({ concepts: [concept('LRU', [claim('LRU drops the oldest entry', ['p1'])])] }),
      reply({ concepts: [concept('LRU', [claim('LRU evicts least recently used', ['p1'])])] }),
    ]);
    const { sourceId, abs } = f.add('a.md', 'LRU drops the oldest.\n');
    await f.pass();
    const [old] = claims(f.db);
    if (old === undefined) throw new Error('expected a claim');
    f.db
      .prepare(
        `INSERT INTO findings (id, kind, claim_id, passage_id, detail, status, resolved_at)
         VALUES (?, 'dispute', ?, NULL, 'contradicts the note', 'open', NULL)`,
      )
      .run(id(9100), old.id);
    f.rewrite(sourceId, abs, 'LRU evicts the least recently used.\n');
    await f.pass();
    expect(claims(f.db).map((c) => [c.text, c.status])).toEqual([
      ['LRU drops the oldest entry', 'dismissed'],
      ['LRU evicts least recently used', 'active'],
    ]);
    expect(citations(f.db)[0]).toMatchObject({ text: 'LRU drops the oldest entry', superseded: 1 });
  });

  it('writes a note all or nothing: a failure part-way leaves the earlier extraction as it was', async () => {
    const f = setup([
      reply({ concepts: [concept('LRU', [claim('LRU drops the oldest entry', ['p1'])])] }),
      reply({ concepts: [concept('New concept', [claim('a new claim', ['p1'])])] }),
    ]);
    const { sourceId, abs } = f.add('a.md', 'LRU drops the oldest.\n');
    await f.pass();
    const snapshot = () =>
      JSON.stringify(
        ['claims', 'claim_passages', 'passages', 'concepts'].map((t) =>
          f.db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all(),
        ),
      );
    const before = snapshot();
    f.rewrite(sourceId, abs, 'LRU evicts the least recently used.\n');
    // Ids: the passage's (before the call), the new concept's, then the claim's, which fails:
    // by then the old claim was deleted, the passages replaced and the concept inserted.
    f.state.failIdIn = 3;
    await f.pass();
    expect(f.seen).toHaveLength(2);
    expect(snapshot()).toBe(before);
    expect(queue(f.db)).toEqual([
      {
        source_id: sourceId,
        sha256: sha('LRU evicts the least recently used.\n'),
        tries: 1,
        retry_at: T0 + RETRY_MS,
        failure: null,
      },
    ]);
  });

  it('a concept another note also has keeps its claims from that note', async () => {
    const f = setup([
      reply({ concepts: [concept('Caching', [claim('from a', ['p1'])])] }),
      reply({ concepts: [concept('caching', [claim('from b', ['p1'])])] }),
      reply({ concepts: [concept('Other', [claim('a again', ['p1'])])] }),
    ]);
    const a = f.add('a.md', 'a note\n');
    f.add('b.md', 'b note\n');
    await f.pass();
    f.rewrite(a.sourceId, a.abs, 'a note, new\n');
    await f.pass();
    expect(claims(f.db).map((c) => [c.concept, c.text])).toEqual([
      ['Other', 'a again'],
      ['Caching', 'from b'],
    ]);
  });

  it('spans hold counts and ids, never note text', async () => {
    const f = setup([
      reply({
        concepts: [concept(`C-${SECRET}`, [claim(`claim ${SECRET}`, ['p1'])])],
      }),
    ]);
    const { sourceId } = f.add('secret.md', `# ${SECRET}\n\n${SECRET}\n`);
    await f.pass();
    await telemetry?.shutdown();
    telemetry = undefined;
    const span = z
      .object({ attributes: z.string(), status: z.string() })
      .parse(db1(f.db, "SELECT attributes, status FROM spans WHERE name = 'notes.extract_note'"));
    expect(span.status).toBe('ok');
    expect(JSON.parse(span.attributes)).toEqual({
      'source.id': sourceId,
      'note.try': 1,
      'note.passages': 1,
      'note.outcome': 'ok',
      'claims.added': 1,
      'claims.deleted': 0,
      'claims.dismissed': 0,
      'concepts.added': 1,
      'concepts.deleted': 0,
    });
    const pass = z
      .object({ attributes: z.string() })
      .parse(db1(f.db, "SELECT attributes FROM spans WHERE name = 'notes.extraction_pass'"));
    expect(JSON.parse(pass.attributes)).toEqual({
      'notes.due': 1,
      'notes.extracted': 1,
      'notes.failed': 0,
      'notes.skipped': 0,
      'notes.outcome': 'done',
    });
    expect(JSON.stringify(f.db.prepare('SELECT * FROM spans').all())).not.toContain(SECRET);
  });
});

function db1(db: Db, sql: string): unknown {
  return db.prepare(sql).get();
}

/** A graded turn about this claim: what makes it learning data that must not be lost. */
function addEvidence(db: Db, claimId: string, runId: string): void {
  db.prepare(
    `INSERT INTO sessions (id, kind, origin_text, status, updated_at)
     VALUES (?, 'ask', 'why?', 'open', ?)`,
  ).run(id(9001), T0);
  db.prepare(
    `INSERT INTO messages (id, session_id, role, text, via, created_at)
     VALUES (?, ?, 'user', 'because', 'typed', ?)`,
  ).run(id(9002), id(9001), T0);
  db.prepare(
    `INSERT INTO evidence (id, claim_id, session_id, message_id, kind, result, hinted, note,
       agent_run_id, created_at)
     VALUES (?, ?, ?, ?, 'explained', 'solid', 0, 'ok', ?, ?)`,
  ).run(id(9003), claimId, id(9001), id(9002), runId, T0);
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
