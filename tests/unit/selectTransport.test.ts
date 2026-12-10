import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeClient } from '../../src/main/claude/claudeClient.js';
import {
  SCRIPTED_MARKDOWN_REPLY,
  offlineFetch,
  SCRIPTED_REVOKED_MARKER,
  scriptedTutorFetch,
  selectClaudeTransport,
} from '../../src/main/claude/selectTransport.js';
import { migrate, openDb } from '../../src/main/db/db.js';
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

describe('selectClaudeTransport', () => {
  it('uses the real transport outside ci, even when asked for the fake', () => {
    for (const APOCO_ENV of ['dev', 'prod'] as const) {
      expect(selectClaudeTransport({ APOCO_ENV, APOCO_TEST_CLAUDE: 'fake' }, unpackaged)).toEqual(
        {},
      );
    }
  });

  it('in ci is offline unless the fake is asked for in an unpackaged app', () => {
    expect(selectClaudeTransport({ APOCO_ENV: 'ci' }, unpackaged)).toEqual({
      fetch: offlineFetch,
      maxRetries: 0,
    });
    expect(selectClaudeTransport({ APOCO_ENV: 'ci', APOCO_TEST_CLAUDE: 'fake' }, packaged)).toEqual(
      { fetch: offlineFetch, maxRetries: 0 },
    );
    const fake = selectClaudeTransport({ APOCO_ENV: 'ci', APOCO_TEST_CLAUDE: 'fake' }, unpackaged);
    expect(fake.fetch).toBeDefined();
    expect(fake.fetch).not.toBe(offlineFetch);
    expect(fake.maxRetries).toBe(0);
  });

  // chat-06: an e2e run can ask for a reply written in Markdown, with HTML and links in it.
  it('streams the Markdown reply for fake-markdown, under the same rules', async () => {
    const env = { APOCO_ENV: 'ci', APOCO_TEST_CLAUDE: 'fake-markdown' } as const;
    expect(selectClaudeTransport({ ...env, APOCO_ENV: 'dev' }, unpackaged)).toEqual({});
    expect(selectClaudeTransport(env, packaged)).toEqual({ fetch: offlineFetch, maxRetries: 0 });
    const fake = selectClaudeTransport(env, unpackaged);
    if (fake.fetch === undefined) throw new Error('expected the scripted transport');
    const result = await client(fake.fetch).streamText(meta, input, () => undefined);
    expect(result).toMatchObject({ ok: true, value: { text: SCRIPTED_MARKDOWN_REPLY } });
    expect(SCRIPTED_MARKDOWN_REPLY).toContain('<script>');
    expect(SCRIPTED_MARKDOWN_REPLY).toContain('](https://');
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
