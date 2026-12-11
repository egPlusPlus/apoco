/* eslint-disable security/detect-non-literal-fs-filename -- every path is in a temp dir this test made */
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { withCallAgent } from '../../src/main/claude/callAgent.js';
import { ClaudeClient } from '../../src/main/claude/claudeClient.js';
import {
  ABORTED_FILE,
  firstDifference,
  loadRecording,
  recordingFetch,
  replayTransport,
} from '../../src/main/claude/recording.js';
import { offlineFetch, selectClaudeTransport } from '../../src/main/claude/selectTransport.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import type { Fetch } from '../../src/main/key/claudeSdk.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { parseEnv } from '../../src/shared/env.js';
import { hanging, jsonReply, streamed, type Respond } from './helpers/fakeAnthropic.js';

// Written from the test-01 entry. Record mode is tested only against a fake upstream (a local
// fake fetch) with fake keys: nothing here reaches the network or uses a real key (AGENTS.md).

const KEY = 'sk-ant-fake-record-0123456789-abcdefghij-WXYZ';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

const tempDir = (name: string) => mkdtempSync(join(tmpdir(), `apoco-${name}-`));

function setup() {
  const db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const logs: { level: string; msg: string; fields: unknown }[] = [];
  const log = {
    info: (msg: string | Error, fields?: unknown) =>
      logs.push({ level: 'info', msg: String(msg), fields }),
    warn: (msg: string | Error, fields?: unknown) =>
      logs.push({ level: 'warn', msg: String(msg), fields }),
    error: (msg: string | Error, fields?: unknown) =>
      logs.push({ level: 'error', msg: String(msg), fields }),
  };
  const key = ApiKey.parse(KEY);
  if (key === undefined) throw new Error('fixture key should parse');
  const tracer = telemetry.tracer;
  const client = (fetch: Fetch) => new ClaudeClient(key, { db, tracer, fetch, maxRetries: 0 });
  const spans = () =>
    z
      .array(z.object({ name: z.string(), attributes: z.string(), status: z.string() }))
      .parse(db.prepare('SELECT name, attributes, status FROM spans').all());
  return { db, tracer, log, logs, client, spans };
}

/** A fake Anthropic: answers each request with the next Respond, and keeps what it was sent. */
function upstream(responses: Respond[]) {
  const sent: { headers: Headers; body: string }[] = [];
  const fetch: Fetch = (_input, init) => {
    sent.push({
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    const next = responses.shift();
    if (next === undefined) throw new Error('fake upstream: no more responses');
    return Promise.resolve(next(init));
  };
  return { fetch, sent };
}

const Route = z.object({ route: z.enum(['answer', 'probe']) });
const user = (content: string) => ({
  system: 'SYSTEM',
  messages: [{ role: 'user' as const, content }],
  maxTokens: 1_024,
  maxInputChars: 100_000,
});
const tutor = { agent: 'tutor' as const, promptVersion: 1 };
const router = { agent: 'router' as const, promptVersion: 1 };

async function flush(): Promise<void> {
  // The recorder saves after the reply's stream ends, off the caller's path.
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 5));
}

const files = (dir: string) => readdirSync(dir).sort();
const read = (dir: string, name: string) => readFileSync(join(dir, name), 'utf8');

describe('record mode', () => {
  it('saves each call in order: agent, request body and raw streamed reply, never headers', async () => {
    const s = setup();
    const dir = join(tempDir('record'), 'session');
    const up = upstream([jsonReply({ route: 'answer' }), streamed(['Wh', 'at do ', 'you think?'])]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });

    const routed = await s.client(fetch).structured(router, user('ROUTE-ME'), Route);
    expect(routed).toMatchObject({ ok: true, value: { route: 'answer' } });
    const deltas: string[] = [];
    const replied = await s
      .client(fetch)
      .streamText(tutor, user('TEACH-ME'), (d) => deltas.push(d));
    // The app gets the reply exactly as the upstream streamed it.
    expect(deltas).toEqual(['Wh', 'at do ', 'you think?']);
    expect(replied).toMatchObject({ ok: true, value: { text: 'What do you think?' } });
    await flush();

    expect(files(dir)).toEqual(['0001-router.json', '0002-tutor.json']);
    const calls = loadRecording(dir);
    expect(calls.map((c) => c.agent)).toEqual(['router', 'tutor']);
    expect(calls[0]?.request).toEqual(JSON.parse(up.sent[0]?.body ?? ''));
    expect(calls[1]?.request).toEqual(JSON.parse(up.sent[1]?.body ?? ''));
    expect(calls[1]).toMatchObject({
      path: '/v1/messages',
      status: 200,
      contentType: 'text/event-stream',
      complete: true,
    });
    expect(calls[1]?.reply).toContain('"text":"at do "');
    expect(calls[1]?.reply).toContain('event: message_stop');
    // The upstream got the key in a header; no file holds it, or any header.
    expect(up.sent[1]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    for (const name of files(dir)) {
      const text = read(dir, name);
      expect(text).not.toContain('sk-ant-');
      expect(text).not.toContain('Bearer');
      expect(text).not.toContain('authorization');
      expect(text).not.toContain('anthropic-version');
    }
  });

  it('records a reply cut short by Stop as incomplete', async () => {
    const s = setup();
    const dir = tempDir('record');
    const up = upstream([hanging(['one ', 'two '])]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    const controller = new AbortController();
    const result = await s
      .client(fetch)
      .streamText(tutor, { ...user('Q'), signal: controller.signal }, (d) => {
        if (d === 'two ') controller.abort();
      });
    expect(result).toMatchObject({ ok: false, error: { kind: 'aborted' } });
    await flush();
    const [call] = loadRecording(dir);
    expect(call).toMatchObject({ agent: 'tutor', complete: false });
    expect(call?.reply).toContain('"text":"two "');
  });

  it('refuses to write a reply holding sk-ant-, and stops recording', async () => {
    const s = setup();
    const dir = tempDir('record');
    const up = upstream([
      streamed(['fine']),
      streamed(['your key is sk-ant-fake-leak']),
      streamed(['also fine']),
    ]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    for (const text of ['A', 'B', 'C']) {
      const result = await s.client(fetch).streamText(tutor, user(text), () => undefined);
      // The session itself goes on: only the recording stops.
      expect(result.ok).toBe(true);
      await flush();
    }
    expect(files(dir)).toEqual(['0001-tutor.json', ABORTED_FILE]);
    const aborted = read(dir, ABORTED_FILE);
    expect(aborted).toContain('call 2');
    expect(aborted).not.toContain('sk-ant-');
    expect(s.logs).toContainEqual({
      level: 'error',
      msg: 'claude.record refused',
      fields: { index: 2, agent: 'tutor', reason: 'key' },
    });
  });

  it('refuses a request holding the current key even without the sk-ant- prefix', async () => {
    const s = setup();
    const dir = tempDir('record');
    const key = 'fake-unprefixed-key-0123456789';
    const up = upstream([streamed(['ok'])]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    // As ClaudeClient makes it: inside a tutor call, the key in a header.
    const response = await withCallAgent('tutor', () =>
      fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ messages: [{ role: 'user', content: `my key: ${key}` }] }),
      }),
    );
    await response.text();
    await flush();
    expect(files(dir)).toEqual([ABORTED_FILE]);
    expect(read(dir, ABORTED_FILE)).not.toContain(key);
  });

  // Review of PR #28: a key can hide from a check of the raw file bytes.
  it('refuses an sk-ant- key split across streamed deltas', async () => {
    const s = setup();
    const dir = tempDir('record');
    const up = upstream([
      streamed(['Your key reads sk', '-ant', '-other-key-ZZZZ', '-9999-abcdefgh']),
    ]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    const result = await s.client(fetch).streamText(tutor, user('Q'), () => undefined);
    expect(result.ok).toBe(true);
    await flush();
    expect(files(dir)).toEqual([ABORTED_FILE]);
  });

  it('refuses the request’s own key split across streamed deltas', async () => {
    const s = setup();
    const dir = tempDir('record');
    // Unprefixed, so only the check for the key the request carried can catch it.
    const key = 'fake-unprefixed-key-0123456789-abcdef';
    const up = upstream([streamed([key.slice(0, 10), key.slice(10, 22), key.slice(22)])]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    const response = await withCallAgent('tutor', () =>
      fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: '{}',
      }),
    );
    await response.text();
    await flush();
    expect(files(dir)).toEqual([ABORTED_FILE]);
  });

  it('refuses a key written with \\u escapes in the JSON', async () => {
    const s = setup();
    const dir = tempDir('record');
    const escaped = KEY.replace(/-/g, '\\u002d');
    const up = upstream([
      () =>
        new Response(
          `{"type":"message","content":[{"type":"text","text":"${escaped}"}],"stop_reason":"end_turn","usage":{}}`,
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    const response = await withCallAgent('router', () =>
      fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}' }),
    );
    await response.text();
    await flush();
    expect(files(dir)).toEqual([ABORTED_FILE]);
  });

  it('refuses a request whose base64 image data decodes to a key', async () => {
    const s = setup();
    const dir = tempDir('record');
    const up = upstream([streamed(['fine'])]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    const data = Buffer.from(`a picture of my key ${KEY} on a note`).toString('base64');
    const response = await withCallAgent('tutor', () =>
      fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
              ],
            },
          ],
        }),
      }),
    );
    await response.text();
    await flush();
    expect(files(dir)).toEqual([ABORTED_FILE]);
  });

  // Re-review of PR #28: more places a key can hide from the raw bytes.
  describe('a key hidden in', () => {
    const event = (data: unknown) => `event: x\ndata: ${JSON.stringify(data)}\n\n`;
    const delta = (index: number, type: string, field: string, text: string) =>
      event({ type: 'content_block_delta', index, delta: { type, [field]: text } });
    const textDelta = (index: number, text: string) => delta(index, 'text_delta', 'text', text);

    /** Records one call with this request body and raw SSE reply; returns the folder's files. */
    async function recordRaw(body: unknown, reply: string): Promise<string[]> {
      const s = setup();
      const dir = tempDir('record');
      const up = upstream([
        () =>
          new Response(reply, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      ]);
      const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
      const response = await withCallAgent('tutor', () =>
        fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { authorization: `Bearer ${KEY}` },
          body: JSON.stringify(body),
        }),
      );
      await response.text();
      // The save runs after the reply ends; a big request takes a moment to check.
      for (let i = 0; i < 500 && files(dir).length === 0; i += 1)
        await new Promise((r) => setTimeout(r, 10));
      return files(dir);
    }

    const said = (...texts: string[]) => ({
      messages: [{ role: 'user', content: texts.map((text) => ({ type: 'text', text })) }],
    });
    const b64 = (text: string) => Buffer.from(text).toString('base64');

    it('base64 inside a longer reply string', async () => {
      expect(await recordRaw(said('Q'), textDelta(0, `my key b64 is ${b64(KEY)} ok`))).toEqual([
        ABORTED_FILE,
      ]);
    });

    it('a data: URL in a request text', async () => {
      const url = `see data:text/plain;base64,${b64(`note ${KEY}`)} there`;
      expect(await recordRaw(said(url), textDelta(0, 'fine'))).toEqual([ABORTED_FILE]);
    });

    it('reply text blocks with a thinking block between them', async () => {
      const reply =
        textDelta(0, 'Your key: sk-an') +
        delta(1, 'thinking_delta', 'thinking', 'hmm') +
        textDelta(2, `t-${KEY.slice('sk-ant-'.length)}`);
      expect(await recordRaw(said('Q'), reply)).toEqual([ABORTED_FILE]);
    });

    it('two request text blocks', async () => {
      expect(await recordRaw(said('my key is sk-an', 't-fake-x'), textDelta(0, 'fine'))).toEqual([
        ABORTED_FILE,
      ]);
    });

    it('the request’s last text and the reply', async () => {
      const half = 5; // "sk-an" | "t-…"
      expect(
        await recordRaw(
          said(`the key starts ${KEY.slice(0, half)}`),
          textDelta(0, KEY.slice(half)),
        ),
      ).toEqual([ABORTED_FILE]);
    });

    it('percent-encoding', async () => {
      expect(
        await recordRaw(
          said('Q'),
          textDelta(0, `key=${encodeURIComponent(KEY).replace(/-/g, '%2D')}`),
        ),
      ).toEqual([ABORTED_FILE]);
    });

    it('nowhere: a 5 MB noise image records quickly, with no false positive', async () => {
      const noise = Buffer.alloc(5 * 1024 * 1024);
      for (let i = 0; i < noise.length; i += 1) noise.writeUInt8((i * 2654435761) >>> 24, i);
      const image = {
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: noise.toString('base64') },
              },
              { type: 'text', text: 'what is this?' },
            ],
          },
        ],
      };
      const started = performance.now();
      expect(await recordRaw(image, textDelta(0, 'noise'))).toEqual(['0001-tutor.json']);
      expect(performance.now() - started).toBeLessThan(3_000);
    });
  });

  it('records a body that is not JSON as text, without breaking the request', async () => {
    const s = setup();
    const dir = tempDir('record');
    const up = upstream([streamed(['fine'])]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    const response = await withCallAgent('tutor', () =>
      fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: 'not json {' }),
    );
    expect(response.status).toBe(200);
    await response.text();
    await flush();
    expect(loadRecording(dir)[0]?.request).toBe('not json {');
  });

  it('refuses a key in a body that is not JSON', async () => {
    const s = setup();
    const dir = tempDir('record');
    const up = upstream([streamed(['fine'])]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    const response = await withCallAgent('tutor', () =>
      fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: `raw ${KEY.replace('sk-ant-', 'sk\\u002dant-')} {`,
        headers: { authorization: `Bearer ${KEY}` },
      }),
    );
    await response.text();
    await flush();
    expect(files(dir)).toEqual([ABORTED_FILE]);
  });

  it('refuses to start in a folder that already holds files', () => {
    const s = setup();
    const dir = tempDir('record');
    writeFileSync(join(dir, 'old.json'), '{}');
    expect(() =>
      recordingFetch({ dir, upstream: offlineFetch, tracer: s.tracer, log: s.log }),
    ).toThrow(/must be empty/);
  });

  it('logs and spans sizes and ids only, never the request or reply', async () => {
    const s = setup();
    const dir = tempDir('record');
    const up = upstream([streamed(['SECRET-REPLY-TEXT'])]);
    const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
    await s.client(fetch).streamText(tutor, user('SECRET-NOTE-TEXT'), () => undefined);
    await flush();
    const span = s.spans().find((x) => x.name === 'claude.record');
    expect(span).toBeDefined();
    const attributes: unknown = JSON.parse(span?.attributes ?? '{}');
    expect(attributes).toMatchObject({
      'record.index': 1,
      'claude.agent': 'tutor',
      'record.outcome': 'saved',
      'record.complete': true,
    });
    expect(attributes).toHaveProperty('record.request_bytes', expect.any(Number) as number);
    expect(attributes).toHaveProperty('record.reply_bytes', expect.any(Number) as number);
    const everything = JSON.stringify(s.logs) + JSON.stringify(s.spans());
    expect(everything).not.toContain('SECRET-');
    expect(everything).not.toContain('SYSTEM');
  });
});

/**
 * A hand-made recording, built through record mode itself against a fake upstream serving
 * hand-written replies, so its requests are exactly the client's.
 */
async function recordFake(
  dir: string,
  script: (client: ClaudeClient) => Promise<void>,
  responses: Respond[],
) {
  const s = setup();
  const up = upstream(responses);
  const fetch = recordingFetch({ dir, upstream: up.fetch, tracer: s.tracer, log: s.log });
  await script(s.client(fetch));
  await flush();
}

describe('replay', () => {
  async function recorded(): Promise<string> {
    const dir = join(tempDir('replay'), 'rec');
    await recordFake(
      dir,
      async (c) => {
        await c.streamText(tutor, user('FIRST'), () => undefined);
        await c.structured(router, user('ROUTE'), Route);
        await c.streamText(tutor, user('SECOND'), () => undefined);
      },
      [streamed(['one ', 'reply']), jsonReply({ route: 'probe' }), streamed(['two ', 'reply'])],
    );
    return dir;
  }

  it('serves the recorded replies in order, matched by agent', async () => {
    const dir = await recorded();
    const s = setup();
    const replay = replayTransport(loadRecording(dir));
    const c = s.client(replay.fetch);
    // The router call comes first here: each agent keeps its own order.
    expect(await c.structured(router, user('ROUTE'), Route)).toMatchObject({
      ok: true,
      value: { route: 'probe' },
    });
    const deltas: string[] = [];
    expect(await c.streamText(tutor, user('FIRST'), (d) => deltas.push(d))).toMatchObject({
      ok: true,
      value: { text: 'one reply' },
    });
    expect(deltas).toEqual(['one ', 'reply']);
    expect(await c.streamText(tutor, user('SECOND'), () => undefined)).toMatchObject({
      ok: true,
      value: { text: 'two reply' },
    });
    expect(replay.remaining()).toBe(0);
    expect(replay.problems()).toEqual([]);
  });

  it('fails with "recording is stale" naming the agent and where the request differs', async () => {
    const dir = await recorded();
    const s = setup();
    const replay = replayTransport(loadRecording(dir));
    const result = await s.client(replay.fetch).streamText(tutor, user('CHANGED'), () => undefined);
    expect(result.ok).toBe(false);
    expect(replay.problems()).toEqual([
      'recording is stale: tutor request differs at messages[0].content',
    ]);
  });

  it('fails as stale when the request path differs', async () => {
    const dir = await recorded();
    const replay = replayTransport(loadRecording(dir));
    const call = loadRecording(dir)[0];
    await expect(
      withCallAgent('tutor', () =>
        replay.fetch('https://api.anthropic.com/v1/other', {
          method: 'POST',
          body: JSON.stringify(call?.request),
        }),
      ),
    ).rejects.toThrow('recording is stale: tutor request differs at url');
  });

  it('reports each served call with the calls left', async () => {
    const dir = await recorded();
    const s = setup();
    const served: [string, number][] = [];
    const replay = replayTransport(loadRecording(dir), {
      onServe: (agent, remaining) => served.push([agent, remaining]),
    });
    await s.client(replay.fetch).structured(router, user('ROUTE'), Route);
    expect(served).toEqual([['router', 2]]);
  });

  it('fails when an agent asks for more calls than were recorded', async () => {
    const dir = await recorded();
    const s = setup();
    const replay = replayTransport(loadRecording(dir));
    const c = s.client(replay.fetch);
    await c.structured(router, user('ROUTE'), Route);
    expect((await c.structured(router, user('ROUTE'), Route)).ok).toBe(false);
    expect(replay.problems()).toEqual(['recording has no more router calls (it held 1)']);
  });

  it('holds an incomplete reply open until the request is aborted, as it was recorded', async () => {
    const dir = tempDir('replay');
    const controller = new AbortController();
    await recordFake(
      dir,
      async (c) => {
        await c.streamText(tutor, { ...user('Q'), signal: controller.signal }, (d) => {
          if (d === 'two ') controller.abort();
        });
      },
      [hanging(['one ', 'two '])],
    );
    const s = setup();
    const replay = replayTransport(loadRecording(dir));
    const again = new AbortController();
    const deltas: string[] = [];
    const result = await s
      .client(replay.fetch)
      .streamText(tutor, { ...user('Q'), signal: again.signal }, (d) => {
        deltas.push(d);
        if (d === 'two ')
          setTimeout(() => {
            again.abort();
          }, 20);
      });
    expect(deltas).toEqual(['one ', 'two ']);
    expect(result).toMatchObject({ ok: false, error: { kind: 'aborted' } });
  });

  it('refuses a recording that was aborted, or holds no calls', () => {
    const dir = tempDir('replay');
    expect(() => loadRecording(dir)).toThrow(/no calls/);
    writeFileSync(join(dir, ABORTED_FILE), 'stopped at call 2');
    expect(() => loadRecording(dir)).toThrow(/aborted/);
    expect(existsSync(join(dir, ABORTED_FILE))).toBe(true);
  });
});

describe('firstDifference', () => {
  it('names the first path where two JSON values differ, or undefined', () => {
    expect(firstDifference({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] })).toBeUndefined();
    expect(firstDifference({ a: [1, { b: 'x' }] }, { a: [1, { b: 'y' }] })).toBe('a[1].b');
    expect(firstDifference({ a: [1] }, { a: [1, 2] })).toBe('a[1]');
    expect(firstDifference({ a: 1 }, { a: 1, b: 2 })).toBe('b');
    expect(firstDifference({ a: 1, b: 2 }, { a: 1 })).toBe('b');
    expect(firstDifference({ a: { b: 1 } }, { a: [1] })).toBe('a');
    expect(firstDifference(1, 2)).toBe('(root)');
  });
});

describe('selecting record and replay', () => {
  const app = { isPackaged: false };
  const packaged = { isPackaged: true };
  const deps = () => {
    const s = setup();
    return { tracer: s.tracer, log: s.log };
  };

  it('records only with an explicit APOCO_RECORD, in dev, in an unpackaged app, without retries', () => {
    const dir = tempDir('select');
    const recording = selectClaudeTransport(
      parseEnv({ APOCO_ENV: 'dev', APOCO_RECORD: dir }),
      app,
      deps(),
    );
    expect(recording.fetch).toBeDefined();
    expect(recording.maxRetries).toBe(0);
    expect(selectClaudeTransport(parseEnv({ APOCO_ENV: 'dev' }), app, deps())).toEqual({});
    expect(
      selectClaudeTransport(parseEnv({ APOCO_ENV: 'dev', APOCO_RECORD: dir }), packaged, deps()),
    ).toEqual({});
    expect(
      selectClaudeTransport(parseEnv({ APOCO_ENV: 'prod', APOCO_RECORD: dir }), app, deps()),
    ).toEqual({});
    // CI never records, and never reaches Anthropic.
    expect(
      selectClaudeTransport(parseEnv({ APOCO_ENV: 'ci', APOCO_RECORD: dir }), app, deps()),
    ).toEqual({ fetch: offlineFetch, maxRetries: 0 });
  });

  // Review of PR #28: APOCO_ENV defaults to dev, so an unset one must not turn recording on.
  it('records only when APOCO_ENV is set to exactly dev, never by its default', () => {
    const dir = tempDir('select');
    const env = parseEnv({ APOCO_RECORD: dir });
    expect(env.APOCO_ENV).toBe('dev');
    expect(env.APOCO_RECORD).toBeUndefined();
    expect(selectClaudeTransport(env, app, deps())).toEqual({});
    expect(parseEnv({ APOCO_ENV: '', APOCO_RECORD: dir }).APOCO_RECORD).toBeUndefined();
    expect(parseEnv({ APOCO_ENV: 'dev', APOCO_RECORD: dir }).APOCO_RECORD).toBe(dir);
  });

  it('needs APOCO_RECORD to be an absolute path', () => {
    expect(() => parseEnv({ APOCO_ENV: 'dev', APOCO_RECORD: 'relative/dir' })).toThrow(/absolute/);
  });

  it('replays APOCO_TEST_REPLAY only in ci, in an unpackaged app', async () => {
    const dir = await (async () => {
      const d = tempDir('select');
      await recordFake(
        d,
        async (c) => {
          await c.streamText(tutor, user('Q'), () => undefined);
        },
        [streamed(['replayed'])],
      );
      return d;
    })();
    const env = parseEnv({ APOCO_ENV: 'ci', APOCO_TEST_REPLAY: dir, APOCO_TEST_CLAUDE: 'fake' });
    const replay = selectClaudeTransport(env, app, deps());
    if (replay.fetch === undefined) throw new Error('expected the replay transport');
    expect(replay.maxRetries).toBe(0);
    const s = setup();
    expect(
      await s.client(replay.fetch).streamText(tutor, user('Q'), () => undefined),
    ).toMatchObject({ ok: true, value: { text: 'replayed' } });
    expect(selectClaudeTransport(env, packaged, deps())).toEqual({
      fetch: offlineFetch,
      maxRetries: 0,
    });
    expect(selectClaudeTransport({ ...env, APOCO_ENV: 'dev' }, app, deps())).toEqual({});
  });

  it('logs a stale replay so an e2e run can say why it failed', async () => {
    const d = tempDir('select');
    await recordFake(
      d,
      async (c) => {
        await c.streamText(tutor, user('Q'), () => undefined);
      },
      [streamed(['replayed'])],
    );
    const s = setup();
    const replay = selectClaudeTransport(parseEnv({ APOCO_ENV: 'ci', APOCO_TEST_REPLAY: d }), app, {
      tracer: s.tracer,
      log: s.log,
    });
    if (replay.fetch === undefined) throw new Error('expected the replay transport');
    await s.client(replay.fetch).streamText(tutor, user('OTHER'), () => undefined);
    expect(s.logs).toContainEqual({
      level: 'error',
      msg: 'recording is stale: tutor request differs at messages[0].content',
      fields: { agent: 'tutor' },
    });
    expect(s.logs.filter((l) => l.msg === 'claude.replay served')).toEqual([]);
  });

  it('logs each served call with the calls left, so an e2e run can see none went unused', async () => {
    const d = tempDir('select');
    await recordFake(
      d,
      async (c) => {
        await c.streamText(tutor, user('Q'), () => undefined);
      },
      [streamed(['replayed'])],
    );
    const s = setup();
    const replay = selectClaudeTransport(parseEnv({ APOCO_ENV: 'ci', APOCO_TEST_REPLAY: d }), app, {
      tracer: s.tracer,
      log: s.log,
    });
    if (replay.fetch === undefined) throw new Error('expected the replay transport');
    await s.client(replay.fetch).streamText(tutor, user('Q'), () => undefined);
    expect(s.logs).toContainEqual({
      level: 'info',
      msg: 'claude.replay served',
      fields: { agent: 'tutor', remaining: 0 },
    });
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
