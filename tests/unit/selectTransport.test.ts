import { trace } from '@opentelemetry/api';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ClaudeClient } from '../../src/main/claude/claudeClient.js';
import {
  SCRIPTED_MARKDOWN_ALL_REPLY,
  SCRIPTED_MARKDOWN_REPLY,
  offlineFetch,
  SCRIPTED_REVOKED_MARKER,
  SCRIPTED_ROUTE,
  scriptedTutorFetch,
  SCRIPTED_EXTRACTION,
  selectClaudeTransport,
} from '../../src/main/claude/selectTransport.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import { ExtractionReply } from '../../src/main/notes/extractor.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';

// The e2e switch APOCO_TEST_CLAUDE=fake mirrors APOCO_TEST_KEY_VERIFIER: honoured only with
// APOCO_ENV=ci in an unpackaged app. With APOCO_ENV=ci nothing ever reaches Anthropic.

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

const unpackaged = { isPackaged: false };
const packaged = { isPackaged: true };
/** Record and replay report through these; neither is selected in these tests. */
const deps = {
  tracer: trace.getTracer('select-transport-test'),
  log: { info: () => undefined, error: () => undefined },
};

describe('selectClaudeTransport', () => {
  it('uses the real transport outside ci, even when asked for the fake', () => {
    for (const APOCO_ENV of ['dev', 'prod'] as const) {
      expect(
        selectClaudeTransport({ APOCO_ENV, APOCO_TEST_CLAUDE: 'fake' }, unpackaged, deps),
      ).toEqual({});
    }
  });

  it('in ci is offline unless the fake is asked for in an unpackaged app', () => {
    expect(selectClaudeTransport({ APOCO_ENV: 'ci' }, unpackaged, deps)).toEqual({
      fetch: offlineFetch,
      maxRetries: 0,
    });
    expect(
      selectClaudeTransport({ APOCO_ENV: 'ci', APOCO_TEST_CLAUDE: 'fake' }, packaged, deps),
    ).toEqual({ fetch: offlineFetch, maxRetries: 0 });
    const fake = selectClaudeTransport(
      { APOCO_ENV: 'ci', APOCO_TEST_CLAUDE: 'fake' },
      unpackaged,
      deps,
    );
    expect(fake.fetch).toBeDefined();
    expect(fake.fetch).not.toBe(offlineFetch);
    expect(fake.maxRetries).toBe(0);
  });

  // chat-06: an e2e run can ask for a reply written in Markdown, with HTML and links in it.
  it('streams the Markdown reply for fake-markdown, under the same rules', async () => {
    const env = { APOCO_ENV: 'ci', APOCO_TEST_CLAUDE: 'fake-markdown' } as const;
    expect(selectClaudeTransport({ ...env, APOCO_ENV: 'dev' }, unpackaged, deps)).toEqual({});
    expect(selectClaudeTransport(env, packaged, deps)).toEqual({
      fetch: offlineFetch,
      maxRetries: 0,
    });
    const fake = selectClaudeTransport(env, unpackaged, deps);
    if (fake.fetch === undefined) throw new Error('expected the scripted transport');
    const result = await client(fake.fetch).streamText(meta, input, () => undefined);
    expect(result).toMatchObject({ ok: true, value: { text: SCRIPTED_MARKDOWN_REPLY } });
    expect(SCRIPTED_MARKDOWN_REPLY).toContain('<script>');
    expect(SCRIPTED_MARKDOWN_REPLY).toContain('](https://');
  });

  // css-01: the no-visual-change check needs every Markdown block the stylesheet styles.
  it('streams the every-block Markdown reply for fake-markdown-all, under the same rules', async () => {
    const env = { APOCO_ENV: 'ci', APOCO_TEST_CLAUDE: 'fake-markdown-all' } as const;
    expect(selectClaudeTransport({ ...env, APOCO_ENV: 'dev' }, unpackaged, deps)).toEqual({});
    expect(selectClaudeTransport(env, packaged, deps)).toEqual({
      fetch: offlineFetch,
      maxRetries: 0,
    });
    const fake = selectClaudeTransport(env, unpackaged, deps);
    if (fake.fetch === undefined) throw new Error('expected the scripted transport');
    const result = await client(fake.fetch).streamText(meta, input, () => undefined);
    expect(result).toMatchObject({ ok: true, value: { text: SCRIPTED_MARKDOWN_ALL_REPLY } });
    for (const block of ['\n# ', '\n### ', '\n#### ', '\n1. ', '\n```\n', '\n| ---- |']) {
      expect(`\n${SCRIPTED_MARKDOWN_ALL_REPLY}`).toContain(block);
    }
    expect(SCRIPTED_MARKDOWN_ALL_REPLY).toContain(SCRIPTED_MARKDOWN_REPLY);
    // About 60 words at the real pace, one every SCRIPTED_CHUNK_MS.
  }, 20_000);

  // css-01: the check captures the app mid-stream, Stop button showing.
  it('starts a reply and sends no words for fake-stall, until it is stopped', async () => {
    const env = { APOCO_ENV: 'ci', APOCO_TEST_CLAUDE: 'fake-stall' } as const;
    expect(selectClaudeTransport({ ...env, APOCO_ENV: 'dev' }, unpackaged, deps)).toEqual({});
    expect(selectClaudeTransport(env, packaged, deps)).toEqual({
      fetch: offlineFetch,
      maxRetries: 0,
    });
    const fake = selectClaudeTransport(env, unpackaged, deps);
    if (fake.fetch === undefined) throw new Error('expected the scripted transport');
    const controller = new AbortController();
    const deltas: string[] = [];
    // The ordinary fake sends a word every 120 ms, so 500 ms of silence tells the two apart.
    setTimeout(() => {
      controller.abort();
    }, 500);
    const result = await client(fake.fetch).streamText(
      meta,
      { ...input, signal: controller.signal },
      (d) => deltas.push(d),
    );
    expect(deltas).toEqual([]);
    expect(result).toMatchObject({ ok: false, error: { kind: 'aborted' } });
  });
});

function client(fetch: typeof offlineFetch) {
  const db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const key = ApiKey.parse('sk-ant-fake-0123456789-abcdefghij-WXYZ');
  if (key === undefined) throw new Error('fixture key should parse');
  return new ClaudeClient(key, { db, tracer: telemetry.tracer, fetch, maxRetries: 0 });
}

const input = { system: 'S', messages: [{ role: 'user' as const, content: 'Q' }] };
const meta = { agent: 'tutor' as const, promptVersion: 1 };

describe('the scripted transport', () => {
  it('answers a structured request with the scripted extraction, parsed by the real client', async () => {
    const result = await client(scriptedTutorFetch('unused', 1)).structured(
      { agent: 'extractor', promptVersion: 1 },
      input,
      ExtractionReply,
      { stream: true },
    );
    expect(result).toMatchObject({ ok: true, value: SCRIPTED_EXTRACTION });
  });

  it('streams its reply a word at a time through the real client', async () => {
    const deltas: string[] = [];
    const result = await client(scriptedTutorFetch('one two three', 1)).streamText(
      meta,
      input,
      (d) => deltas.push(d),
    );
    expect(deltas).toEqual(['one ', 'two ', 'three']);
    expect(result).toMatchObject({ ok: true, value: { text: 'one two three' } });
  });

  it('answers a structured request (the router’s) with JSON, not a stream (chat-03)', async () => {
    const Route = z.object({ route: z.enum(['answer', 'probe']) });
    const result = await client(scriptedTutorFetch('never streamed', 1)).structured(
      { agent: 'router', promptVersion: 1 },
      input,
      Route,
    );
    expect(result).toMatchObject({ ok: true, value: { route: SCRIPTED_ROUTE } });
  });

  it('stops when the request is aborted', async () => {
    const controller = new AbortController();
    const deltas: string[] = [];
    const result = await client(scriptedTutorFetch('a b c d e f', 20)).streamText(
      meta,
      { ...input, signal: controller.signal },
      (d) => {
        deltas.push(d);
        if (deltas.length === 2) controller.abort();
      },
    );
    expect(result).toMatchObject({ ok: false, error: { kind: 'aborted' } });
    expect(deltas).toEqual(['a ', 'b ']);
  });

  it('refuses what the real API refuses, as a 400 (chat-05)', async () => {
    const bad = { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } };
    const result = await client(scriptedTutorFetch('never', 1)).streamText(
      meta,
      {
        ...input,
        messages: [{ role: 'user', content: [bad as never, { type: 'text', text: 'Q' }] }],
      },
      () => undefined,
    );
    expect(result).toMatchObject({ ok: false, error: { kind: 'invalid_request' } });
  });

  it('answers a message with an image by naming its type and size (chat-05)', async () => {
    const png = await sharp({
      create: { width: 1568, height: 523, channels: 3, background: 'red' },
    })
      .png()
      .toBuffer();
    const image = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/png' as const,
        data: png.toString('base64'),
      },
    };
    const result = await client(scriptedTutorFetch('unused', 1)).streamText(
      meta,
      { ...input, messages: [{ role: 'user', content: [image, { type: 'text', text: 'Q' }] }] },
      () => undefined,
    );
    expect(result).toMatchObject({
      ok: true,
      value: { text: 'I see your image/png image, 1568×523 px.' },
    });
  });

  it('answers 401 to a key marked revoked, so e2e can exercise key-04 without a real key', async () => {
    const revoked = ApiKey.parse(`sk-ant-fake${SCRIPTED_REVOKED_MARKER}0123456789-WXYZ`);
    if (revoked === undefined) throw new Error('fixture key should parse');
    const db = openDb(':memory:');
    migrate(db);
    telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
    let rejected = 0;
    const c = new ClaudeClient(revoked, {
      db,
      tracer: telemetry.tracer,
      fetch: scriptedTutorFetch('one two', 1, 5),
      maxRetries: 0,
      onKeyRejected: () => {
        rejected += 1;
      },
    });
    const deltas: string[] = [];
    const result = await c.streamText(meta, input, (d) => deltas.push(d));
    expect(result).toMatchObject({ ok: false, error: { kind: 'auth' } });
    expect(deltas).toEqual([]);
    expect(rejected).toBe(1);
    // Any other key still gets the scripted reply.
    expect(
      await client(scriptedTutorFetch('one two', 1)).streamText(meta, input, () => undefined),
    ).toMatchObject({ ok: true });
  });

  it('offline fails as a connection error', async () => {
    const result = await client(offlineFetch).streamText(meta, input, () => undefined);
    expect(result).toMatchObject({ ok: false, error: { kind: 'connection' } });
  });
});
