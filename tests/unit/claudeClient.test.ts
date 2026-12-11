import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AGENT_NAMES, type AgentName } from '../../src/main/claude/agents.js';
import {
  ClaudeClient,
  inputChars,
  type CallMeta,
  type ClaudeClientDeps,
} from '../../src/main/claude/claudeClient.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';

// Fake values only: a fake transport stands in for Anthropic, and the key is not real (AGENTS.md).
const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';
const PROMPT = 'PROMPT-TEXT-that-must-never-be-stored';
const SYSTEM = 'SYSTEM-TEXT-that-must-never-be-stored';
const REPLY = 'REPLY-TEXT-that-must-never-be-stored';

/** The design's table, written out here so the test doesn't read the code's own copy. */
const EXPECTED_EFFORT: Record<AgentName, string> = {
  router: 'low',
  tutor: 'medium',
  grader: 'high',
  extractor: 'high',
  verifier: 'high',
  planner: 'high',
  case_writer: 'high',
  quiz_writer: 'medium',
  scout: 'medium',
  compactor: 'low',
};

function effortOf(agent: AgentName): string {
  return new Map(Object.entries(EXPECTED_EFFORT)).get(agent) ?? 'missing from EXPECTED_EFFORT';
}

interface Seen {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

type Respond = (init: RequestInit | undefined) => Response | Promise<Response>;

/** A fetch that serves the queued responses in order and records each request. */
function fakeTransport(responses: Respond[]) {
  const seen: Seen[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const text = await req.text();
    seen.push({
      url: req.url,
      headers: req.headers,
      body: z.record(z.string(), z.unknown()).parse(JSON.parse(text)),
    });
    const next = responses.shift();
    if (next === undefined) throw new Error('fake transport: no response queued');
    return next(init);
  };
  return { fetch, seen };
}

const usage = {
  input_tokens: 120,
  output_tokens: 45,
  cache_read_input_tokens: 900,
  cache_creation_input_tokens: 30,
};

function message(text: string, stopReason: string | null, extra: Record<string, unknown> = {}) {
  return {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text, citations: null }],
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details: null,
    usage,
    ...extra,
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Respond {
  return () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
}

function apiError(status: number, type: string, headers: Record<string, string> = {}): Respond {
  return json(status, { type: 'error', error: { type, message: `fake ${type}` } }, headers);
}

function sse(events: readonly (readonly [string, unknown])[]): string {
  return events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
}

/** Stream events for a text reply sent as the given deltas. */
function streamEvents(deltas: readonly string[], stopReason = 'end_turn') {
  return [
    [
      'message_start',
      {
        type: 'message_start',
        message: { ...message('', null), content: [], usage: { ...usage, output_tokens: 1 } },
      },
    ],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '', citations: null },
      },
    ],
    ...deltas.map(
      (text) =>
        [
          'content_block_delta',
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        ] as const,
    ),
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
          stop_details: null,
          container: null,
        },
        usage: { output_tokens: 45 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ] as const;
}

function streamed(deltas: readonly string[], stopReason = 'end_turn'): Respond {
  return () =>
    new Response(sse(streamEvents(deltas, stopReason)), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
}

/** Sends message_start and one delta, then an SSE `event: error` of the given type. */
function erroringStream(errorType: string): Respond {
  return () =>
    new Response(
      sse([
        ...streamEvents(['partial']).slice(0, 3),
        ['error', { type: 'error', error: { type: errorType, message: `fake ${errorType}` } }],
      ]),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
}

/** Sends message_start and the first delta, then holds the connection open until aborted. */
function hangingStream(): Respond {
  return (init) => {
    const events = streamEvents(['first']);
    const head = sse(events.slice(0, 3));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(head));
        init?.signal?.addEventListener('abort', () => {
          controller.error(new DOMException('aborted', 'AbortError'));
        });
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

const RunRow = z.object({
  id: z.string(),
  agent: z.string(),
  model: z.string(),
  effort: z.string(),
  session_id: z.string().nullable(),
  prompt_version: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read: z.number(),
  cache_write: z.number(),
  stop_reason: z.string().nullable(),
  error: z.string().nullable(),
  latency_ms: z.number(),
  created_at: z.number(),
});

const SpanRow = z.object({ name: z.string(), attributes: z.string(), status: z.string() });

let telemetry: Telemetry | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await telemetry?.shutdown();
  telemetry = undefined;
});

function fakeKey(): ApiKey {
  const key = ApiKey.parse(KEY);
  if (key === undefined) throw new Error('fixture key should parse');
  return key;
}

function setup(responses: Respond[], deps: Partial<ClaudeClientDeps> = {}) {
  const db: Db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const transport = fakeTransport(responses);
  const client = new ClaudeClient(fakeKey(), {
    db,
    tracer: telemetry.tracer,
    fetch: transport.fetch,
    maxRetries: 0,
    ...deps,
  });
  const runs = () => z.array(RunRow).parse(db.prepare('SELECT * FROM agent_runs').all());
  const spans = () =>
    z
      .array(SpanRow)
      .parse(
        db.prepare("SELECT name, attributes, status FROM spans WHERE name = 'claude.call'").all(),
      );
  return { db, client, seen: transport.seen, runs, spans };
}

const input = {
  system: SYSTEM,
  messages: [{ role: 'user' as const, content: PROMPT }],
  maxTokens: 1_024,
  maxInputChars: 100_000,
};
const meta = (agent: AgentName = 'grader'): CallMeta => ({ agent, promptVersion: 3 });
const Answer = z.object({ answer: z.number() });

describe('ClaudeClient request', () => {
  it('sends the fixed model, adaptive thinking, the agent effort, fallbacks and the key to api.anthropic.com', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://elsewhere.example');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-env-key-must-not-be-used');
    const { client, seen } = setup([json(200, message('{"answer":4}', 'end_turn'))]);
    await client.structured(meta('router'), input, Answer);

    expect(seen).toHaveLength(1);
    const [req] = seen;
    expect(req?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(req?.headers.get('x-api-key')).toBeNull();
    expect(req?.headers.get('anthropic-beta')).toBe('server-side-fallback-2026-07-01');
    expect(req?.body).toMatchObject({
      model: 'claude-opus-5-5',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low', format: { type: 'json_schema' } },
      fallbacks: 'default',
      system: SYSTEM,
      messages: [{ role: 'user', content: PROMPT }],
    });
    expect(req?.body).not.toHaveProperty('tool_choice');
    expect(req?.body).not.toHaveProperty('stream');
    expect(req?.body).not.toHaveProperty('betas');
  });

  it.each(AGENT_NAMES.map((agent) => [agent, effortOf(agent)] as const))(
    'sends and records the design effort for %s (%s)',
    async (agent, effort) => {
      const { client, seen, runs } = setup([json(200, message('{"answer":1}', 'end_turn'))]);
      await client.structured(meta(agent), input, Answer);
      expect(seen[0]?.body['output_config']).toMatchObject({ effort });
      expect(runs()[0]?.effort).toBe(effort);
    },
  );

  it('covers exactly the ten design agents', () => {
    expect([...AGENT_NAMES].sort()).toEqual(Object.keys(EXPECTED_EFFORT).sort());
  });

  it('sends the zod schema as a JSON schema', async () => {
    const { client, seen } = setup([json(200, message('{"answer":1}', 'end_turn'))]);
    await client.structured(meta(), input, Answer);
    expect(seen[0]?.body['output_config']).toMatchObject({
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { answer: { type: 'number' } },
          required: ['answer'],
        },
      },
    });
  });
});

describe('ClaudeClient structured calls', () => {
  it('returns the parsed reply and writes one agent_runs row with counts only', async () => {
    const { client, runs } = setup([json(200, message('{"answer":4}', 'end_turn'))]);
    const result = await client.structured({ ...meta('grader'), promptVersion: 7 }, input, Answer);

    expect(result).toMatchObject({ ok: true, value: { answer: 4 } });
    const rows = runs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agent: 'grader',
      model: 'claude-opus-5-5',
      effort: 'high',
      session_id: null,
      prompt_version: 7,
      input_tokens: 120,
      output_tokens: 45,
      cache_read: 900,
      cache_write: 30,
      stop_reason: 'end_turn',
      error: null,
    });
    expect(rows[0]?.latency_ms).toBeGreaterThanOrEqual(0);
    expect(result.runId).toBe(rows[0]?.id);
  });

  it.each([
    ['not JSON', 'the answer is four'],
    ['JSON of the wrong shape', '{"answer":"four"}'],
  ])(
    'a reply that is %s is a parse error, and its tokens are still recorded',
    async (_name, text) => {
      const { client, runs } = setup([json(200, message(text, 'end_turn'))]);
      const result = await client.structured(meta(), input, Answer);
      expect(result).toMatchObject({ ok: false, error: { kind: 'parse' } });
      expect(runs()).toEqual([
        expect.objectContaining({
          stop_reason: 'end_turn',
          error: 'StructuredOutputParseError',
          input_tokens: 120,
          output_tokens: 45,
        }),
      ]);
    },
  );

  it('streams long structured outputs and parses the final message', async () => {
    const { client, seen, runs } = setup([streamed(['{"ans', 'wer":9}'])]);
    const result = await client.structured(meta('extractor'), input, Answer, { stream: true });
    expect(result).toMatchObject({ ok: true, value: { answer: 9 } });
    expect(seen[0]?.body).toMatchObject({ stream: true, output_config: { effort: 'high' } });
    expect(runs()).toEqual([
      expect.objectContaining({ stop_reason: 'end_turn', output_tokens: 45 }),
    ]);
  });
});

describe('ClaudeClient failures', () => {
  it.each([
    [401, 'authentication_error', 'auth', 'AuthenticationError'],
    [403, 'permission_error', 'permission', 'PermissionDeniedError'],
    [429, 'rate_limit_error', 'rate_limit', 'RateLimitError'],
    [500, 'api_error', 'overloaded', 'InternalServerError'],
    [529, 'overloaded_error', 'overloaded', 'OverloadedError'],
    [400, 'invalid_request_error', 'invalid_request', 'BadRequestError'],
  ])('HTTP %i maps to %s and writes one row naming %s', async (status, type, kind, className) => {
    const onKeyRejected = vi.fn();
    const { client, runs } = setup([apiError(status, type)], { onKeyRejected });
    const result = await client.structured(meta(), input, Answer);
    expect(result).toMatchObject({ ok: false, error: { kind } });
    expect(runs()).toEqual([
      expect.objectContaining({
        stop_reason: null,
        error: className,
        input_tokens: 0,
        output_tokens: 0,
        cache_read: 0,
        cache_write: 0,
      }),
    ]);
    expect(onKeyRejected).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
  });

  it('no connection maps to connection and writes one row', async () => {
    const { client, runs } = setup([
      () => {
        throw new TypeError('fetch failed');
      },
    ]);
    const result = await client.structured(meta(), input, Answer);
    expect(result).toMatchObject({ ok: false, error: { kind: 'connection' } });
    expect(runs()).toEqual([
      expect.objectContaining({ stop_reason: null, error: 'APIConnectionError' }),
    ]);
  });

  it('surfaces retry-after on a 429', async () => {
    const { client } = setup([apiError(429, 'rate_limit_error', { 'retry-after': '7' })]);
    const result = await client.structured(meta(), input, Answer);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'rate_limit', retryAfterSeconds: 7 },
    });
  });

  it('lets the SDK retry a 429 twice, then writes one row for the whole call', async () => {
    const limited = apiError(429, 'rate_limit_error', { 'retry-after-ms': '1' });
    const { client, seen, runs } = setup([limited, limited, limited], { maxRetries: 2 });
    const result = await client.structured(meta(), input, Answer);
    expect(seen).toHaveLength(3);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'rate_limit', retryAfterSeconds: 1 },
    });
    expect(runs()).toHaveLength(1);
  });

  it('a refusal that no fallback rescued is a refusal error with its category', async () => {
    const refused = message('', 'refusal', {
      stop_details: { type: 'refusal', category: 'cyber', explanation: null },
    });
    const { client, runs } = setup([json(200, refused)]);
    const result = await client.structured(meta(), input, Answer);
    expect(result).toMatchObject({ ok: false, error: { kind: 'refusal', category: 'cyber' } });
    expect(runs()).toEqual([
      expect.objectContaining({ stop_reason: 'refusal', error: null, input_tokens: 120 }),
    ]);
  });

  it('a reply cut off at max_tokens returns what arrived', async () => {
    const { client, runs } = setup([streamed(['Half a ', 'reply'], 'max_tokens')]);
    const result = await client.streamText(meta('tutor'), input, () => undefined);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'max_tokens', partialText: 'Half a reply' },
    });
    expect(runs()).toEqual([expect.objectContaining({ stop_reason: 'max_tokens', error: null })]);
  });

  it('model_context_window_exceeded is recorded and maps to context_window', async () => {
    const { client, runs } = setup([json(200, message('', 'model_context_window_exceeded'))]);
    const result = await client.structured(meta(), input, Answer);
    expect(result).toMatchObject({ ok: false, error: { kind: 'context_window' } });
    expect(runs()).toEqual([
      expect.objectContaining({ stop_reason: 'model_context_window_exceeded', error: null }),
    ]);
  });
});

// bug-022: the caller's limits are what is sent and enforced; there is no default to fall back on.
describe('ClaudeClient limits', () => {
  it('sends the caller’s maxTokens as max_tokens, streamed or not', async () => {
    const { client, seen } = setup([
      json(200, message('{"answer":1}', 'end_turn')),
      streamed(['{"answer":1}']),
      streamed(['hi']),
    ]);
    await client.structured(meta(), { ...input, maxTokens: 777 }, Answer);
    await client.structured(meta(), { ...input, maxTokens: 778 }, Answer, { stream: true });
    await client.streamText(meta('tutor'), { ...input, maxTokens: 779 }, () => undefined);
    expect(seen.map((req) => req.body['max_tokens'])).toEqual([777, 778, 779]);
  });

  it('counts every string sent: system, text, image base64 and replayed thinking', () => {
    expect(
      inputChars({
        system: [{ type: 'text', text: 'abc' }],
        messages: [
          { role: 'user', content: 'de' },
          {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 'fgh', signature: 'ij' }],
          },
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'klmn' } },
            ],
          },
        ],
      }),
    ).toBe(
      // Every string value: 'text'+'abc', 'user'+'de', 'assistant'+'thinking'+'fgh'+'ij',
      // 'user'+'image'+'base64'+'image/png'+'klmn'.
      4 + 3 + (4 + 2) + (9 + 8 + 3 + 2) + (4 + 5 + 6 + 9 + 4),
    );
  });

  // Review of #46: a cap that compares false (NaN) or bounds nothing (Infinity, a value cast past
  // the type) must refuse the call, not let it through.
  it.each([
    ['maxInputChars', Number.NaN],
    ['maxInputChars', Number.POSITIVE_INFINITY],
    ['maxInputChars', 0],
    ['maxInputChars', 1.5],
    ['maxInputChars', -1],
    ['maxInputChars', undefined],
    ['maxTokens', Number.NaN],
    ['maxTokens', Number.POSITIVE_INFINITY],
    ['maxTokens', 0],
    ['maxTokens', 1.5],
    ['maxTokens', -1],
    ['maxTokens', undefined],
  ] as const)('refuses %s = %s without sending anything', async (field, value) => {
    const { client, seen, runs } = setup([json(200, message('{"answer":1}', 'end_turn'))]);
    // Built past the type on purpose: this is what a cast or bad arithmetic could hand over.
    const bad: unknown = { ...input, [field]: value };
    const result = await client.structured(meta(), bad as typeof input, Answer);
    const streamedText = await client.streamText(
      meta('tutor'),
      bad as typeof input,
      () => undefined,
    );
    expect(result).toMatchObject({ ok: false, error: { kind: 'invalid_limits' } });
    expect(streamedText).toMatchObject({ ok: false, error: { kind: 'invalid_limits' } });
    expect(seen).toEqual([]);
    expect(runs().map((r) => [r.error, r.input_tokens, r.output_tokens])).toEqual([
      ['InvalidCallLimits', 0, 0],
      ['InvalidCallLimits', 0, 0],
    ]);
  });

  it('sends an input exactly at its cap', async () => {
    const { client, seen } = setup([json(200, message('{"answer":1}', 'end_turn'))]);
    const result = await client.structured(
      meta(),
      { ...input, maxInputChars: inputChars(input) },
      Answer,
    );
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it('refuses an input one character over its cap: nothing sent, one row, no tokens', async () => {
    const { client, seen, runs, spans } = setup([]);
    const over = { ...input, maxInputChars: inputChars(input) - 1 };
    const structured = await client.structured(meta(), over, Answer);
    const streamedText = await client.streamText(meta('tutor'), over, () => undefined);
    expect(structured).toMatchObject({ ok: false, error: { kind: 'input_too_large' } });
    expect(streamedText).toMatchObject({ ok: false, error: { kind: 'input_too_large' } });
    expect(seen).toEqual([]);
    expect(runs()).toEqual([
      expect.objectContaining({ input_tokens: 0, output_tokens: 0, error: 'InputCapExceeded' }),
      expect.objectContaining({ input_tokens: 0, output_tokens: 0, error: 'InputCapExceeded' }),
    ]);
    expect(spans().map((s) => s.status)).toEqual(['error', 'error']);
  });
});

describe('ClaudeClient streaming text', () => {
  it('passes each delta to the caller in order and records the final message', async () => {
    const { client, seen, runs } = setup([streamed(['Hel', 'lo', ' there'])]);
    const deltas: string[] = [];
    const result = await client.streamText({ ...meta('tutor'), promptVersion: 1 }, input, (d) => {
      deltas.push(d);
    });
    expect(deltas).toEqual(['Hel', 'lo', ' there']);
    expect(result).toMatchObject({ ok: true, value: { text: 'Hello there' } });
    expect(seen[0]?.body).toMatchObject({
      stream: true,
      model: 'claude-opus-5-5',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      fallbacks: 'default',
    });
    expect(seen[0]?.body['output_config']).not.toHaveProperty('format');
    expect(runs()).toEqual([
      expect.objectContaining({
        agent: 'tutor',
        effort: 'medium',
        stop_reason: 'end_turn',
        input_tokens: 120,
        output_tokens: 45,
        cache_read: 900,
        cache_write: 30,
        error: null,
      }),
    ]);
  });

  it('stops when the caller aborts, and records the tokens spent so far', async () => {
    const { client, runs } = setup([hangingStream()]);
    const controller = new AbortController();
    const deltas: string[] = [];
    const result = await client.streamText(
      meta('tutor'),
      { ...input, signal: controller.signal },
      (d) => {
        deltas.push(d);
        controller.abort();
      },
    );
    expect(deltas).toEqual(['first']);
    expect(result).toMatchObject({ ok: false, error: { kind: 'aborted' } });
    expect(runs()).toEqual([
      expect.objectContaining({ stop_reason: null, error: 'APIUserAbortError', input_tokens: 120 }),
    ]);
  });
});

describe('ClaudeClient privacy', () => {
  it('keeps prompt, reply, headers and key out of agent_runs and the claude.call span', async () => {
    const { client, runs, spans } = setup([
      json(200, message(JSON.stringify({ answer: 1, echo: REPLY }), 'end_turn')),
      streamed([REPLY]),
      apiError(401, 'authentication_error'),
    ]);
    await client.structured(meta(), input, Answer);
    await client.streamText(meta('tutor'), input, () => undefined);
    await client.structured(meta(), input, Answer);

    const stored = JSON.stringify({ runs: runs(), spans: spans() });
    for (const secret of [
      PROMPT,
      SYSTEM,
      REPLY,
      KEY,
      'Bearer',
      'authorization',
      'fake-0123456789',
    ]) {
      expect(stored).not.toContain(secret);
    }
  });

  it('puts only agent, model, effort, token counts, stop_reason and the call’s sizes and limits on the span', async () => {
    const { client, spans } = setup([json(200, message('{"answer":4}', 'end_turn'))]);
    await client.structured(meta('planner'), input, Answer);
    const rows = spans();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('ok');
    expect(JSON.parse(rows[0]?.attributes ?? '{}')).toEqual({
      'claude.agent': 'planner',
      'claude.model': 'claude-opus-5-5',
      'claude.effort': 'high',
      'claude.input_tokens': 120,
      'claude.output_tokens': 45,
      'claude.cache_read': 900,
      'claude.cache_write': 30,
      'claude.stop_reason': 'end_turn',
      'claude.input_chars': inputChars(input),
      'claude.max_input_chars': 100_000,
      'claude.max_tokens': 1_024,
    });
  });

  it('marks the span as an error with only the error kind', async () => {
    const { client, spans } = setup([apiError(403, 'permission_error')]);
    await client.structured(meta(), input, Answer);
    expect(spans()).toEqual([expect.objectContaining({ status: 'error' })]);
  });
});

describe('ClaudeClient review findings', () => {
  it('records the session the call belongs to', async () => {
    const { db, client, runs } = setup([json(200, message('{"answer":1}', 'end_turn'))]);
    const session = '01J00000000000000000000SES';
    db.prepare(
      "INSERT INTO sessions (id, kind, origin_text, status, updated_at) VALUES (?, 'ask', 'o', 'open', 1)",
    ).run(session);
    await client.structured({ ...meta('tutor'), sessionId: session }, input, Answer);
    expect(runs()).toEqual([expect.objectContaining({ session_id: session })]);
  });

  it.each([
    ['a JSON', (reason: string) => json(200, message('{"answer":1}', reason))],
    ['a streamed', (reason: string) => streamed(['x'], reason)],
  ])(
    '%s reply with a stop_reason the SDK does not know is unexpected_stop, with one row',
    async (_name, reply) => {
      const { client, runs } = setup([reply('some_new_reason')]);
      const result = await client.structured(meta(), input, Answer, {
        stream: _name === 'a streamed',
      });
      expect(result).toMatchObject({
        ok: false,
        error: { kind: 'unexpected_stop', stopReason: 'some_new_reason' },
      });
      expect(runs()).toEqual([
        expect.objectContaining({
          stop_reason: null,
          error: 'UnknownStopReason',
          input_tokens: 120,
        }),
      ]);
    },
  );

  it.each([
    ['overloaded_error', 'overloaded'],
    ['api_error', 'overloaded'],
    ['timeout_error', 'overloaded'],
    ['rate_limit_error', 'rate_limit'],
    ['authentication_error', 'auth'],
    ['permission_error', 'permission'],
    ['invalid_request_error', 'invalid_request'],
  ])('a mid-stream %s event maps to %s and records the tokens so far', async (type, kind) => {
    const onKeyRejected = vi.fn();
    const { client, runs } = setup([erroringStream(type)], { onKeyRejected });
    const deltas: string[] = [];
    const result = await client.streamText(meta('tutor'), input, (d) => {
      deltas.push(d);
    });
    expect(deltas).toEqual(['partial']);
    expect(result).toMatchObject({ ok: false, error: { kind } });
    expect(runs()).toEqual([
      expect.objectContaining({ stop_reason: null, error: 'APIError', input_tokens: 120 }),
    ]);
    expect(onKeyRejected).toHaveBeenCalledTimes(kind === 'auth' ? 1 : 0);
  });

  it('a 401 still returns auth when the onKeyRejected hook throws', async () => {
    const { client, runs } = setup([apiError(401, 'authentication_error')], {
      onKeyRejected: () => {
        throw new Error('hook failed');
      },
    });
    const result = await client.structured(meta(), input, Answer);
    expect(result).toMatchObject({ ok: false, error: { kind: 'auth' } });
    expect(runs()).toHaveLength(1);
  });

  it('a row that fails its constraints is replaced by a minimal row, and the reply still returns', async () => {
    const { client, runs } = setup([json(200, message('{"answer":5}', 'end_turn'))]);
    const result = await client.structured(
      { agent: 'grader', promptVersion: 1, sessionId: '01J0000000000000000NOSUCH1' },
      input,
      Answer,
    );
    expect(result).toMatchObject({ ok: true, value: { answer: 5 } });
    expect(runs()).toEqual([
      expect.objectContaining({
        session_id: null,
        stop_reason: 'end_turn',
        error: 'AgentRunRecordError',
        input_tokens: 120,
      }),
    ]);
    expect(result.runId).toBe(runs()[0]?.id);
  });

  it('when no row can be written at all, the call returns a typed error instead of throwing', async () => {
    const { db, client } = setup([json(200, message('{"answer":5}', 'end_turn'))]);
    db.exec('DROP TABLE agent_runs');
    const result = await client.structured(meta(), input, Answer);
    expect(result).toEqual({ ok: false, error: { kind: 'unrecorded' }, runId: null });
  });
});

describe('ClaudeClient re-review findings', () => {
  it('a mid-stream error type the client has never seen is unknown, with one row', async () => {
    const { client, runs } = setup([erroringStream('brand_new_error')]);
    const result = await client.streamText(meta('tutor'), input, () => undefined);
    expect(result).toMatchObject({ ok: false, error: { kind: 'unknown' } });
    expect(runs()).toEqual([
      expect.objectContaining({ stop_reason: null, error: 'APIError', input_tokens: 120 }),
    ]);
  });

  it('bad model and usage values from the server are cleaned before the insert', async () => {
    const bad = message('{"answer":2}', 'end_turn', {
      model: '',
      usage: {
        input_tokens: 12.6,
        output_tokens: -1,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: 'lots',
      },
    });
    const { client, runs } = setup([json(200, bad)]);
    const result = await client.structured(meta(), input, Answer);
    expect(result).toMatchObject({ ok: true, value: { answer: 2 } });
    expect(runs()).toEqual([
      expect.objectContaining({
        model: 'claude-opus-5-5',
        input_tokens: 13,
        output_tokens: 0,
        cache_read: 0,
        cache_write: 0,
        stop_reason: 'end_turn',
        error: null,
      }),
    ]);
  });

  it('a reply with no stop_reason is unexpected_stop, recorded as MissingStopReason', async () => {
    const { client, runs } = setup([json(200, message('{"answer":1}', null))]);
    const result = await client.structured(meta(), input, Answer);
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'unexpected_stop', stopReason: null },
    });
    expect(runs()).toEqual([
      expect.objectContaining({ stop_reason: null, error: 'MissingStopReason' }),
    ]);
  });

  it('the fallback row keeps the SDK error class when the call failed', async () => {
    const { client, runs } = setup([apiError(429, 'rate_limit_error')]);
    const result = await client.structured(
      { agent: 'grader', promptVersion: 1, sessionId: '01J0000000000000000NOSUCH1' },
      input,
      Answer,
    );
    expect(result).toMatchObject({ ok: false, error: { kind: 'rate_limit' } });
    expect(runs()).toEqual([
      expect.objectContaining({ session_id: null, error: 'RateLimitError' }),
    ]);
  });
});

describe('ClaudeClient.fromKeyStore', () => {
  it('is undefined with no saved key, and a client with one', async () => {
    const db = openDb(':memory:');
    migrate(db);
    telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
    const deps = { db, tracer: telemetry.tracer };
    expect(
      await ClaudeClient.fromKeyStore({ load: () => Promise.resolve(undefined) }, deps),
    ).toBeUndefined();
    expect(
      await ClaudeClient.fromKeyStore({ load: () => Promise.resolve(fakeKey()) }, deps),
    ).toBeInstanceOf(ClaudeClient);
  });
});
