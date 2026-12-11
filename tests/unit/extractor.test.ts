import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EXTRACTOR_SYSTEM } from '../../src/main/claude/agents.js';
import { ClaudeClient } from '../../src/main/claude/claudeClient.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import { savePrompt } from '../../src/main/claude/promptVersions.js';
import { MAX_PROMPT_UTF16 } from '../../src/shared/agentsIpc.js';
import {
  EXTRACTOR_MAX_TOKENS,
  extractConcepts,
  extractorMaxInputChars,
  extractorPrompt,
  normaliseConceptName,
  type ExtractionBudget,
  type PassageForExtraction,
} from '../../src/main/notes/extractor.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import {
  apiError,
  fakeTransport,
  hanging,
  streamed,
  type Respond,
} from './helpers/fakeAnthropic.js';

// A fake transport stands in for Anthropic and the key is fake (AGENTS.md): nothing here
// reaches the network or spends tokens.
const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';

/** Note text that must never reach a span, a log or agent_runs. */
const SECRET = 'NOTE-TEXT-never-in-telemetry';

const P = (n: number) => `01J00000000000000000PAS${String(n).padStart(3, '0')}`;

const PASSAGES: PassageForExtraction[] = [
  { id: P(1), heading: '07 Caching › Eviction', text: `LRU evicts the oldest entry. ${SECRET}` },
  { id: P(2), heading: '07 Caching › Cache-aside', text: 'On a miss, read the db and fill.' },
  { id: P(3), heading: '07 Caching › TTL', text: 'Entries expire after their TTL.' },
];

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup(responses: Respond[]) {
  const db: Db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const transport = fakeTransport(responses);
  const key = ApiKey.parse(KEY);
  if (key === undefined) throw new Error('fixture key should parse');
  const client = new ClaudeClient(key, {
    db,
    tracer: telemetry.tracer,
    fetch: transport.fetch,
    maxRetries: 0,
  });
  const tracer = telemetry.tracer;
  const run = (
    passages: readonly PassageForExtraction[],
    budget?: Partial<ExtractionBudget>,
    signal?: AbortSignal,
  ) =>
    extractConcepts({ client, tracer, prompt: extractorPrompt(db) }, passages, {
      ...(budget === undefined ? {} : { budget }),
      ...(signal === undefined ? {} : { signal }),
    });
  return { db, seen: transport.seen, run };
}

/** A structured reply carrying this JSON, streamed in two pieces. */
function reply(value: unknown): Respond {
  const text = JSON.stringify(value);
  const half = Math.floor(text.length / 2);
  return streamed([text.slice(0, half), text.slice(half)]);
}

const claim = (text: string, passages: string[], rubric = `rubric for ${text}`) => ({
  text,
  rubric,
  passages,
});

/** The JSON passages each request sent, as the model saw them. */
const Sent = z.object({
  passages: z.array(z.object({ ref: z.string(), heading: z.string(), text: z.string() })),
});
const SeenBody = z.object({
  system: z.unknown(),
  messages: z.array(z.object({ role: z.literal('user'), content: z.string() })).length(1),
});
function sentPassages(body: Record<string, unknown>) {
  const { messages } = SeenBody.parse(body);
  return Sent.parse(JSON.parse(messages[0]?.content ?? '')).passages;
}

/** What a batch of these passages costs against batchChars: the JSON array the model sees. */
const arrayChars = (list: readonly PassageForExtraction[]) =>
  JSON.stringify(
    list.map((p, i) => ({ ref: `p${String(i + 1)}`, heading: p.heading, text: p.text })),
  ).length;
/** A budget each passage fits alone, but no two together. */
const onePerBatch = (list: readonly PassageForExtraction[]) =>
  Math.max(...list.map((p) => arrayChars([p])));

const count = (db: Db, table: string) =>
  z.object({ n: z.number() }).parse(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).n;

/** The limits each claude.call span recorded, as the call handed them to the client. */
function callLimits(db: Db): { agent: unknown; maxTokens: unknown; maxInputChars: unknown }[] {
  return z
    .array(z.object({ attributes: z.string() }))
    .parse(db.prepare("SELECT attributes FROM spans WHERE name = 'claude.call'").all())
    .map((row) => z.record(z.string(), z.unknown()).parse(JSON.parse(row.attributes)))
    .map((a) => ({
      agent: a['claude.agent'],
      maxTokens: a['claude.max_tokens'],
      maxInputChars: a['claude.max_input_chars'],
    }));
}

describe('extractConcepts', () => {
  it('turns passages into concepts and claims citing the real passage ids', async () => {
    const { db, seen, run } = setup([
      reply({
        concepts: [
          {
            name: 'LRU eviction',
            summary: 'Evict the least recently used entry.',
            claims: [claim('LRU drops the oldest entry when full', ['p1'])],
          },
          {
            name: 'cache-aside',
            summary: 'The app fills the cache on a miss.',
            claims: [
              claim('A miss reads the database and then fills the cache', ['p2', 'p3']),
              claim('Entries expire', ['p3'], 'mentions the TTL'),
            ],
          },
        ],
      }),
    ]);
    const result = await run(PASSAGES);
    if (!result.ok) throw new Error(`expected ok, got ${result.failure.kind}`);
    const runId = result.runIds[0];
    expect(result.runIds).toHaveLength(1);
    expect(result.concepts).toEqual([
      {
        key: 'lru eviction',
        name: 'LRU eviction',
        summary: 'Evict the least recently used entry.',
        claims: [
          {
            text: 'LRU drops the oldest entry when full',
            rubric: 'rubric for LRU drops the oldest entry when full',
            passageIds: [P(1)],
            runId,
          },
        ],
      },
      {
        key: 'cache aside',
        name: 'cache-aside',
        summary: 'The app fills the cache on a miss.',
        claims: [
          {
            text: 'A miss reads the database and then fills the cache',
            rubric: 'rubric for A miss reads the database and then fills the cache',
            passageIds: [P(2), P(3)],
            runId,
          },
          { text: 'Entries expire', rubric: 'mentions the TTL', passageIds: [P(3)], runId },
        ],
      },
    ]);
    expect(result.counts).toEqual({
      passages: 3,
      batches: 1,
      concepts: 2,
      claims: 3,
      droppedConcepts: 0,
      droppedClaims: 0,
      droppedRefs: 0,
    });

    // One extractor request: the versioned system prompt, structured output, streamed, and
    // the passages under local refs only, never their ids.
    expect(seen).toHaveLength(1);
    const body = seen[0]?.body ?? {};
    expect(body).toMatchObject({
      system: EXTRACTOR_SYSTEM,
      stream: true,
      max_tokens: EXTRACTOR_MAX_TOKENS,
      output_config: { effort: 'high', format: { type: 'json_schema' } },
    });
    expect(sentPassages(body)).toEqual(
      PASSAGES.map((p, i) => ({ ref: `p${String(i + 1)}`, heading: p.heading, text: p.text })),
    );
    expect(JSON.stringify(body)).not.toContain(P(1));
    expect(db.prepare('SELECT agent, prompt_version FROM agent_runs').all()).toEqual([
      { agent: 'extractor', prompt_version: extractorPrompt(db).version },
    ]);
    expect(
      db.prepare("SELECT system_text FROM prompt_versions WHERE agent = 'extractor'").all(),
    ).toEqual([{ system_text: EXTRACTOR_SYSTEM }]);
  });

  it('never trusts a ref it did not hand out: unknown, real-id and duplicate refs are dropped', async () => {
    const { run } = setup([
      reply({
        concepts: [
          {
            name: 'Eviction',
            summary: 's',
            claims: [
              claim('kept, with its good refs once each', [
                'p1',
                ' p2 ',
                'p1',
                'p9',
                'P2',
                P(3),
                '',
              ]),
              claim('only hallucinated refs', ['p4', 'p0', P(1)]),
              claim('no refs', []),
            ],
          },
          { name: 'Ghost', summary: 's', claims: [claim('cites nothing real', ['p7'])] },
        ],
      }),
    ]);
    const result = await run(PASSAGES);
    if (!result.ok) throw new Error('expected ok');
    expect(
      result.concepts.map((c) => [c.name, c.claims.map((k) => [k.text, k.passageIds])]),
    ).toEqual([['Eviction', [['kept, with its good refs once each', [P(1), P(2)]]]]]);
    expect(result.counts).toMatchObject({
      concepts: 1,
      claims: 1,
      droppedConcepts: 1,
      droppedClaims: 3,
      // p1 again, p9, P2, a real id, '', then p4, p0, a real id, then p7.
      droppedRefs: 9,
    });
  });

  it('drops claims without text or rubric, and concepts without a name or any claim', async () => {
    const { run } = setup([
      reply({
        concepts: [
          {
            name: '  Keep  ',
            summary: ' trimmed ',
            claims: [
              claim('  real claim  ', ['p1'], '  real rubric  '),
              claim('   ', ['p1']),
              claim('no rubric', ['p1'], ' \n '),
              claim('x'.repeat(1_001), ['p1']),
              claim('\u200B\u200D \uFEFF', ['p1']),
              claim('invisible rubric', ['p1'], '\u2060 \u200B'),
            ],
          },
          { name: '  ', summary: 's', claims: [claim('nameless', ['p1'])] },
          { name: 'Empty', summary: 's', claims: [] },
          { name: 'Wordy', summary: 's'.repeat(2_001), claims: [claim('wordy', ['p1'])] },
          { name: 'Unsummed', summary: ' \n ', claims: [claim('no summary', ['p1'])] },
          { name: 'Invisible', summary: '\u200B\u2060', claims: [claim('unseen summary', ['p1'])] },
          { name: 'n'.repeat(201), summary: 's', claims: [claim('long name', ['p1'])] },
        ],
      }),
    ]);
    const result = await run(PASSAGES);
    if (!result.ok) throw new Error('expected ok');
    expect(result.concepts).toEqual([
      {
        key: 'keep',
        name: 'Keep',
        summary: 'trimmed',
        claims: [
          {
            text: 'real claim',
            rubric: 'real rubric',
            passageIds: [P(1)],
            runId: result.runIds[0],
          },
        ],
      },
    ]);
    expect(result.counts).toMatchObject({ claims: 1, droppedClaims: 10, droppedConcepts: 6 });
  });

  it.each([
    ['not JSON', streamed(['{"concepts": [']), 'parse'],
    [
      'a claim without its rubric field',
      reply({ concepts: [{ name: 'n', summary: 's', claims: [{ text: 't', passages: ['p1'] }] }] }),
      'parse',
    ],
    ['the wrong shape', reply({ concepts: 'none' }), 'parse'],
    ['a 500', apiError(500, 'api_error'), 'overloaded'],
    ['a 401', apiError(401, 'authentication_error'), 'auth'],
  ])('fails typed, with nothing extracted, on %s', async (_name, respond, kind) => {
    const { db, run } = setup([respond]);
    const result = await run(PASSAGES);
    if (result.ok || result.failure.kind !== 'claude') throw new Error('expected a claude failure');
    expect(result.failure.error.kind).toBe(kind);
    expect(Object.keys(result).sort()).toEqual(['failure', 'ok', 'runIds']);
    expect(result.runIds).toEqual(
      z
        .array(z.object({ id: z.string() }))
        .parse(db.prepare('SELECT id FROM agent_runs').all())
        .map((r) => r.id),
    );
    expect(count(db, 'agent_runs')).toBe(1);
  });

  it('batches passages under the budget, each with its own refs, and merges concepts by name', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      id: P(i + 1),
      heading: `H${String(i + 1)}`,
      text: `passage ${String(i + 1)} ${'w '.repeat(40)}`,
    }));
    const { seen, run } = setup([
      reply({
        concepts: [
          {
            name: 'Cache-aside',
            summary: 'first summary',
            claims: [claim('Claim A', ['p1', 'p2'])],
          },
        ],
      }),
      reply({
        concepts: [
          {
            name: 'cache  ASIDE',
            summary: 'second summary',
            claims: [claim('claim a', ['p1']), claim('Claim B', ['p2'])],
          },
        ],
      }),
      reply({ concepts: [{ name: 'TTL', summary: 's', claims: [claim('Claim C', ['p1'])] }] }),
    ]);
    const result = await run(many, { batchChars: 300 });
    if (!result.ok) throw new Error('expected ok');
    expect(seen).toHaveLength(3);
    const batches = seen.map((s) => sentPassages(s.body));
    expect(batches.map((b) => b.map((p) => [p.ref, p.heading]))).toEqual([
      [
        ['p1', 'H1'],
        ['p2', 'H2'],
      ],
      [
        ['p1', 'H3'],
        ['p2', 'H4'],
      ],
      [['p1', 'H5']],
    ]);
    for (const s of seen)
      expect(JSON.stringify(sentPassages(s.body)).length).toBeLessThanOrEqual(300);
    const [first, second, third] = result.runIds;
    expect(result.concepts).toEqual([
      {
        key: 'cache aside',
        name: 'Cache-aside',
        summary: 'first summary',
        claims: [
          // The same claim from two batches is one claim citing both batches' passages.
          {
            text: 'Claim A',
            rubric: 'rubric for Claim A',
            passageIds: [P(1), P(2), P(3)],
            runId: first,
          },
          { text: 'Claim B', rubric: 'rubric for Claim B', passageIds: [P(4)], runId: second },
        ],
      },
      {
        key: 'ttl',
        name: 'TTL',
        summary: 's',
        claims: [
          { text: 'Claim C', rubric: 'rubric for Claim C', passageIds: [P(5)], runId: third },
        ],
      },
    ]);
    expect(result.counts).toMatchObject({ batches: 3, concepts: 2, claims: 3 });
  });

  it('stops at the first failed batch and returns nothing from the ones before', async () => {
    const many = PASSAGES.map((p) => ({ ...p, text: `${p.text} ${'w '.repeat(60)}` }));
    const { seen, run } = setup([
      reply({ concepts: [{ name: 'A', summary: 's', claims: [claim('a', ['p1'])] }] }),
      streamed(['not json']),
      reply({ concepts: [] }),
    ]);
    const result = await run(many, { batchChars: onePerBatch(many) });
    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'claude', error: { kind: 'parse' } },
    });
    expect(result.runIds).toHaveLength(2);
    expect(seen).toHaveLength(2);
  });

  it('refuses a note that would need more calls than the budget allows, before any call', async () => {
    const { db, seen, run } = setup([]);
    const result = await run(PASSAGES, { batchChars: onePerBatch(PASSAGES), maxBatches: 2 });
    expect(result).toEqual({
      ok: false,
      failure: { kind: 'too_large', reason: 'batches', batches: 3 },
      runIds: [],
    });
    expect(seen).toHaveLength(0);
    expect(count(db, 'agent_runs')).toBe(0);
  });

  it('refuses a passage bigger than one batch, before any call', async () => {
    const { db, seen, run } = setup([]);
    const result = await run(PASSAGES, { batchChars: onePerBatch(PASSAGES) - 1 });
    expect(result).toEqual({
      ok: false,
      failure: { kind: 'too_large', reason: 'passage', batches: 0 },
      runIds: [],
    });
    expect(seen).toHaveLength(0);
    expect(count(db, 'agent_runs')).toBe(0);
  });

  it('fills a batch exactly up to the budget, and not one character past it', async () => {
    const empty = () => reply({ concepts: [] });
    const exact = setup([empty(), empty()]);
    await exact.run(PASSAGES, { batchChars: arrayChars(PASSAGES) });
    expect(exact.seen).toHaveLength(1);
    const over = setup([empty(), empty()]);
    await over.run(PASSAGES, { batchChars: arrayChars(PASSAGES) - 1 });
    expect(over.seen.map((x) => sentPassages(x.body).length)).toEqual([2, 1]);
  });

  // bug-022: pinned as literals, so a change to what one extraction call may cost is deliberate.
  it('asks for at most 16,000 output tokens and caps a default batch’s input at 80,064', () => {
    expect(EXTRACTOR_MAX_TOKENS).toBe(16_000);
    expect(extractorMaxInputChars(48_000)).toBe(80_064);
  });

  it('a batch filled to the budget, under the longest prompt the app saves, is still sent', async () => {
    const empty = () => reply({ concepts: [] });
    const s = setup([empty()]);
    expect(savePrompt(s.db, 'extractor', 'x'.repeat(MAX_PROMPT_UTF16), 1)).toMatchObject({
      ok: true,
    });
    const result = await s.run(PASSAGES, { batchChars: arrayChars(PASSAGES) });
    expect(result.ok).toBe(true);
    expect(s.seen).toHaveLength(1);
  });

  it('hands the client exactly these limits on a default-budget call', async () => {
    const s = setup([reply({ concepts: [] })]);
    await s.run(PASSAGES);
    expect(callLimits(s.db)).toEqual([
      { agent: 'extractor', maxTokens: 16_000, maxInputChars: 80_064 },
    ]);
  });

  it('treats claims that differ only by invisible characters as one claim', async () => {
    const { run } = setup([
      reply({
        concepts: [
          {
            name: 'A',
            summary: 's',
            claims: [
              claim('Misses fill the cache', ['p1']),
              claim('Misses\u200B fill the\u00AD cache', ['p2']),
            ],
          },
        ],
      }),
    ]);
    const result = await run(PASSAGES);
    if (!result.ok) throw new Error('expected ok');
    expect(result.concepts[0]?.claims.map((k) => [k.text, k.passageIds])).toEqual([
      ['Misses fill the cache', [P(1), P(2)]],
    ]);
  });

  it('counts a concept as dropped only if no batch gave it a claim', async () => {
    const { run } = setup([
      reply({ concepts: [{ name: 'Kept', summary: 's', claims: [claim('k', ['p1'])] }] }),
      reply({
        concepts: [
          { name: 'kept', summary: 's', claims: [claim('bad ref', ['p5'])] },
          { name: 'Lost', summary: 's', claims: [claim('bad ref too', ['p5'])] },
        ],
      }),
      reply({ concepts: [] }),
    ]);
    const result = await run(PASSAGES, { batchChars: onePerBatch(PASSAGES) });
    if (!result.ok) throw new Error('expected ok');
    expect(result.concepts.map((c) => c.name)).toEqual(['Kept']);
    expect(result.counts).toMatchObject({
      batches: 3,
      concepts: 1,
      droppedConcepts: 1,
      droppedClaims: 2,
      droppedRefs: 2,
    });
  });

  it('aborts mid-batch: the stream stops, no further call, a typed aborted failure', async () => {
    const controller = new AbortController();
    const { db, seen, run } = setup([
      hanging(['{"conc'], () => {
        controller.abort();
      }),
      reply({ concepts: [] }),
    ]);
    const result = await run(PASSAGES, { batchChars: onePerBatch(PASSAGES) }, controller.signal);
    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'claude', error: { kind: 'aborted' } },
    });
    expect(seen).toHaveLength(1);
    expect(count(db, 'agent_runs')).toBe(1);
    expect(result.runIds).toHaveLength(1);
  });

  it('makes no call, and writes no run, once the signal has fired between batches', async () => {
    const controller = new AbortController();
    const first = reply({ concepts: [{ name: 'A', summary: 's', claims: [claim('a', ['p1'])] }] });
    const { db, seen, run } = setup([
      (init) => {
        controller.abort();
        return first(init);
      },
      reply({ concepts: [] }),
    ]);
    const result = await run(PASSAGES, { batchChars: onePerBatch(PASSAGES) }, controller.signal);
    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'claude', error: { kind: 'aborted' } },
    });
    expect(seen).toHaveLength(1);
    expect(count(db, 'agent_runs')).toBe(1);

    const already = setup([]);
    expect(await already.run(PASSAGES, undefined, AbortSignal.abort())).toEqual({
      ok: false,
      failure: { kind: 'claude', error: { kind: 'aborted' } },
      runIds: [],
    });
    expect(count(already.db, 'agent_runs')).toBe(0);
  });

  it('makes no call for a note with no passages', async () => {
    const { seen, run } = setup([]);
    expect(await run([])).toEqual({
      ok: true,
      concepts: [],
      runIds: [],
      counts: {
        passages: 0,
        batches: 0,
        concepts: 0,
        claims: 0,
        droppedConcepts: 0,
        droppedClaims: 0,
        droppedRefs: 0,
      },
    });
    expect(seen).toHaveLength(0);
  });

  it('writes no learning data: the result stays in memory', async () => {
    const { db, run } = setup([
      reply({ concepts: [{ name: 'A', summary: 's', claims: [claim('a', ['p1'])] }] }),
    ]);
    expect((await run(PASSAGES)).ok).toBe(true);
    for (const table of ['concepts', 'claims', 'claim_passages', 'passages', 'extraction_queue'])
      expect(count(db, table), table).toBe(0);
  });

  it('records a notes.extract span of counts, with no note or claim text anywhere', async () => {
    const { db, run } = setup([
      reply({
        concepts: [
          {
            name: `CONCEPT-${SECRET}`,
            summary: SECRET,
            claims: [claim(`CLAIM-${SECRET}`, ['p1'], SECRET)],
          },
        ],
      }),
      apiError(500, 'api_error'),
    ]);
    await run(PASSAGES);
    await run(PASSAGES);
    await telemetry?.shutdown();
    telemetry = undefined;
    const spans = z
      .array(z.object({ name: z.string(), status: z.string(), attributes: z.string() }))
      .parse(
        db
          .prepare(
            "SELECT name, status, attributes FROM spans WHERE name = 'notes.extract' ORDER BY start_ms",
          )
          .all(),
      );
    expect(spans.map((s) => s.status)).toEqual(['ok', 'error']);
    expect(JSON.parse(spans[0]?.attributes ?? '{}')).toEqual({
      'extract.passages': 3,
      'extract.batches': 1,
      'extract.concepts': 1,
      'extract.claims': 1,
      'extract.dropped_concepts': 0,
      'extract.dropped_claims': 0,
      'extract.dropped_refs': 0,
      'extract.outcome': 'ok',
      'prompt.version': 1,
    });
    expect(JSON.parse(spans[1]?.attributes ?? '{}')).toMatchObject({
      'extract.outcome': 'overloaded',
    });
    const everything = JSON.stringify([
      db.prepare('SELECT * FROM spans').all(),
      db.prepare('SELECT * FROM agent_runs').all(),
    ]);
    expect(everything).not.toContain(SECRET);
  });
});

describe('normaliseConceptName', () => {
  it.each([
    ['Cache-aside', 'cache aside'],
    ['  cache_ASIDE  ', 'cache aside'],
    ['cache \t\n aside', 'cache aside'],
    ['ＬＲＵ', 'lru'],
    ['Café', 'café'],
    ['---', ''],
    ['cache\u200Baside', 'cacheaside'],
    ['cache\u200B-\u200Daside', 'cache aside'],
    ['\uFEFFcache\u00ADaside\u2060', 'cacheaside'],
    ['ca\u034Fche', 'cache'],
  ])('%j → %j', (name, key) => {
    expect(normaliseConceptName(name)).toBe(key);
  });
});
