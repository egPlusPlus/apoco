/* eslint-disable security/detect-non-literal-fs-filename -- every path is a file directly in the one folder named by APOCO_RECORD or APOCO_TEST_REPLAY, with a name made here */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { SpanStatusCode, type Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import type { Fetch } from '../key/claudeSdk.js';
import type { Logger } from '../log/logger.js';
import { AGENT_EFFORT, type AgentName } from './agents.js';
import { callAgent } from './callAgent.js';

// test-01: record one real session (the owner only, with their own key; see docs/recording.md)
// and replay its replies in tests. Both are transports below the SDK, so everything above them,
// ClaudeClient included, runs as it does against Anthropic.

/**
 * One call as record mode saves it, one file per call. Request headers are never kept (they
 * carry the key); of the reply's headers only its content type is.
 */
export const RecordedCallSchema = z.strictObject({
  format: z.literal(1),
  agent: z.enum(Object.keys(AGENT_EFFORT) as [AgentName, ...AgentName[]]),
  /** The URL's path and query, e.g. /v1/messages. */
  path: z.string(),
  /** The request body as sent, parsed; null when there was none. */
  request: z.unknown(),
  status: z.number().int(),
  contentType: z.string(),
  /** False when the stream ended early (Stop was pressed): replay then holds it open. */
  complete: z.boolean(),
  /** The reply's body exactly as it arrived: SSE events for a stream, JSON otherwise. */
  reply: z.string(),
});
export type RecordedCall = z.infer<typeof RecordedCallSchema>;

/** Written instead of a call that held a key; it marks the whole recording as unusable. */
export const ABORTED_FILE = 'ABORTED.txt';

type Log = Pick<Logger, 'info' | 'error'>;

export interface RecorderDeps {
  /** APOCO_RECORD: absolute, and empty or missing. Nothing is written anywhere else. */
  readonly dir: string;
  /** Where requests really go: Anthropic in the app, a fake in tests. */
  readonly upstream: Fetch;
  readonly tracer: Tracer;
  readonly log: Log;
}

/**
 * A fetch that passes every request to upstream unchanged and, once each reply has ended, saves
 * the call as `<dir>/NNNN-<agent>.json` (numbered in the order replies began). Before writing,
 * it refuses any file containing `sk-ant-` or the key the request was sent with; it then writes
 * ABORTED.txt (no content from the call) and records nothing more, while the session goes on.
 */
export function recordingFetch(deps: RecorderDeps): Fetch {
  const { dir } = deps;
  if (!isAbsolute(dir)) throw new Error('APOCO_RECORD must be an absolute path');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (readdirSync(dir).length > 0) throw new Error('APOCO_RECORD: the folder must be empty');
  let next = 1;
  let stopped = false;

  const save = async (
    index: number,
    agent: AgentName | undefined,
    meta: { path: string; body: unknown; status: number; contentType: string; keys: string[] },
    reply: ReadableStream<Uint8Array>,
  ): Promise<void> => {
    const { text, complete } = await readAll(reply);
    const span = deps.tracer.startSpan('claude.record', {
      attributes: { 'record.index': index, 'claude.agent': agent ?? 'none' },
    });
    try {
      if (stopped) {
        outcome(span, 'stopped');
        return;
      }
      if (agent === undefined) {
        deps.log.error('claude.record refused', { index, reason: 'no_agent' });
        outcome(span, 'refused', SpanStatusCode.ERROR);
        return;
      }
      const call: RecordedCall = {
        format: 1,
        agent,
        path: meta.path,
        request: meta.body,
        status: meta.status,
        contentType: meta.contentType,
        complete,
        reply: text,
      };
      const content = `${JSON.stringify(call, null, 2)}\n`;
      span.setAttributes({
        'record.request_bytes': JSON.stringify(meta.body).length,
        'record.reply_bytes': text.length,
        'record.complete': complete,
      });
      if (holdsKey(content, call, meta.keys)) {
        stopped = true;
        writeFileSync(
          join(dir, ABORTED_FILE),
          `Recording stopped at call ${String(index)} (${agent}): it held an API key, so it was ` +
            'not written and nothing after it was recorded. Do not commit this folder; record again.\n',
          { flag: 'wx', mode: 0o600 },
        );
        deps.log.error('claude.record refused', { index, agent, reason: 'key' });
        outcome(span, 'refused', SpanStatusCode.ERROR);
        return;
      }
      writeFileSync(join(dir, `${String(index).padStart(4, '0')}-${agent}.json`), content, {
        flag: 'wx',
        mode: 0o600,
      });
      deps.log.info('claude.record saved', {
        index,
        agent,
        requestBytes: JSON.stringify(meta.body).length,
        replyBytes: text.length,
        complete,
      });
      outcome(span, 'saved');
    } catch (error: unknown) {
      stopped = true;
      const name = error instanceof Error ? error.name : 'UnknownError';
      deps.log.error('claude.record failed', { index, error: name });
      outcome(span, 'failed', SpanStatusCode.ERROR);
    } finally {
      span.end();
    }
  };

  return async (input, init) => {
    const agent = callAgent();
    const body = bodyOf(init);
    const response = await deps.upstream(input, init);
    if (stopped || response.body === null) return response;
    const index = next;
    next += 1;
    const [mine, theirs] = response.body.tee();
    void save(
      index,
      agent,
      {
        path: pathOf(input),
        body,
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
        keys: keysOf(input, init),
      },
      mine,
    );
    return new Response(theirs, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function outcome(
  span: ReturnType<Tracer['startSpan']>,
  name: 'saved' | 'refused' | 'stopped' | 'failed',
  code: SpanStatusCode = SpanStatusCode.OK,
): void {
  span.setAttribute('record.outcome', name);
  span.setStatus({ code });
}

/** All of a stream as text; complete is false if it errored (an aborted reply). */
async function readAll(
  stream: ReadableStream<Uint8Array>,
): Promise<{ text: string; complete: boolean }> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), complete: true };
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return { text: text + decoder.decode(), complete: false };
  }
}

function pathOf(input: string | URL | Request): string {
  const url = new URL(input instanceof Request ? input.url : input);
  return url.pathname + url.search;
}

/** The credentials the request was sent with, from its headers (which are never saved). */
function keysOf(input: string | URL | Request, init: RequestInit | undefined): string[] {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
  const bearer = headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  return [headers.get('x-api-key'), bearer].filter(
    (k): k is string => k !== undefined && k !== null && k.length >= 8,
  );
}

/** The request body as recorded: parsed JSON, the text itself if it isn't JSON, or null. */
function bodyOf(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== 'string') return null;
  try {
    return JSON.parse(init.body) as unknown;
  } catch {
    return init.body;
  }
}

/**
 * Whether the file, or anything it decodes to, holds `sk-ant-` or one of these keys. A key can
 * hide from the raw bytes: written with \u escapes (every JSON string is checked decoded), split
 * across streamed deltas (each block's deltas are joined, and all blocks together), or inside
 * base64, such as an image's data (every base64-looking string is checked decoded).
 */
function holdsKey(content: string, call: RecordedCall, keys: readonly string[]): boolean {
  const texts = [content, ...decodedTexts(call.request), ...replyTexts(call.reply)];
  const found = (text: string) =>
    text.includes('sk-ant-') || keys.some((key) => text.includes(key));
  return texts.some((text) => {
    const unescaped = unescapeU(text);
    return found(unescaped) || found(fromBase64(text)) || found(fromBase64(unescaped));
  });
}

/** Text with its literal \\uXXXX escapes decoded, as JSON or a JS string would read them. */
function unescapeU(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

/** Every string in a JSON value, decoded; a string that is itself JSON is walked too. */
function decodedTexts(value: unknown): string[] {
  if (typeof value === 'string') {
    try {
      const inner: unknown = JSON.parse(value);
      if (typeof inner === 'object' && inner !== null) return [value, ...decodedTexts(inner)];
    } catch {
      // Not JSON: the string alone.
    }
    return [value];
  }
  if (Array.isArray(value)) return value.flatMap(decodedTexts);
  if (typeof value === 'object' && value !== null)
    return Object.values(value).flatMap(decodedTexts);
  return [];
}

const DeltaEvent = z.object({
  index: z.number().optional(),
  delta: z.record(z.string(), z.unknown()),
});

/** The reply's strings decoded, plus each block's streamed deltas joined, and all of them joined. */
function replyTexts(reply: string): string[] {
  const events = reply
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim());
  if (events.length === 0) return decodedTexts(reply);
  const blocks = new Map<number, string>();
  const texts: string[] = [];
  for (const data of events) {
    texts.push(...decodedTexts(data));
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    const delta = DeltaEvent.safeParse(event);
    if (!delta.success) continue;
    const part = Object.entries(delta.data.delta)
      .filter(([k, v]) => k !== 'type' && typeof v === 'string')
      .map(([, v]) => String(v))
      .join('');
    const index = delta.data.index ?? -1;
    blocks.set(index, (blocks.get(index) ?? '') + part);
  }
  return [...texts, ...blocks.values(), [...blocks.values()].join('')];
}

/** The text a base64-looking string decodes to (bytes as latin1), or '' when it isn't base64. */
function fromBase64(text: string): string {
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 16 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) return '';
  return Buffer.from(compact, 'base64').toString('latin1');
}

/** A recording's calls in the order they were saved. Throws if it was aborted or is empty. */
export function loadRecording(dir: string): RecordedCall[] {
  const names = readdirSync(dir).sort();
  if (names.includes(ABORTED_FILE))
    throw new Error(`recording ${dir} was aborted: see ${ABORTED_FILE}`);
  const calls = names
    .filter((n) => /^\d{4}-[a-z_]+\.json$/.test(n))
    .map((n) => RecordedCallSchema.parse(JSON.parse(readFileSync(join(dir, n), 'utf8'))));
  if (calls.length === 0) throw new Error(`recording ${dir} has no calls`);
  return calls;
}

/**
 * Request fields replay doesn't compare, because they legitimately differ between the recorded
 * run and a replay. None do today: requests carry no ids or times (the extractor's passage refs
 * are p1…pn, the router sends texts only), and an assistant turn sent back is the replayed reply
 * itself. A field added here needs its reason.
 */
export const IGNORED_REQUEST_FIELDS: readonly string[] = [];

export interface Replay {
  readonly fetch: Fetch;
  /** Every stale or exhausted request so far, as the errors the fetch threw. */
  problems(): readonly string[];
  /** Recorded calls not yet served. */
  remaining(): number;
}

/**
 * A fetch that serves recorded replies: each request takes the next unserved call recorded for
 * its agent, and must match it (path and body, see IGNORED_REQUEST_FIELDS), else it fails with
 * "recording is stale: <agent> request differs at <path>". The SDK reports that as a connection
 * error, so onProblem (and problems()) is where the message is seen.
 */
export function replayTransport(
  calls: readonly RecordedCall[],
  options: {
    readonly onProblem?: (message: string, agent: AgentName | undefined) => void;
    /** Called as each recorded call is served, with how many are left in all. */
    readonly onServe?: (agent: AgentName, remaining: number) => void;
  } = {},
): Replay {
  const queues = new Map<AgentName, RecordedCall[]>();
  const held = new Map<AgentName, number>();
  for (const call of calls) {
    queues.set(call.agent, [...(queues.get(call.agent) ?? []), call]);
    held.set(call.agent, (held.get(call.agent) ?? 0) + 1);
  }
  const problems: string[] = [];
  const fail = (message: string, agent: AgentName | undefined): never => {
    problems.push(message);
    options.onProblem?.(message, agent);
    throw new Error(message);
  };

  const remaining = () => [...queues.values()].reduce((n, q) => n + q.length, 0);
  const fetch: Fetch = (input, init) => {
    try {
      const agent = callAgent();
      if (agent === undefined)
        return fail('recording replay: a request outside an agent call', agent);
      const call = queues.get(agent)?.shift();
      if (call === undefined)
        return fail(
          `recording has no more ${agent} calls (it held ${String(held.get(agent) ?? 0)})`,
          agent,
        );
      const body = bodyOf(init);
      const differs =
        pathOf(input) === call.path
          ? firstDifference(withoutIgnored(call.request), withoutIgnored(body))
          : 'url';
      if (differs !== undefined)
        return fail(`recording is stale: ${agent} request differs at ${differs}`, agent);
      options.onServe?.(agent, remaining());
      return Promise.resolve(replyOf(call, init?.signal ?? undefined));
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  return {
    fetch,
    problems: () => [...problems],
    remaining,
  };
}

function withoutIgnored(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  return Object.fromEntries(
    Object.entries(body).filter(([k]) => !IGNORED_REQUEST_FIELDS.includes(k)),
  );
}

/** The recorded reply, streamed an SSE event at a time; an incomplete one stays open until abort. */
function replyOf(call: RecordedCall, signal: AbortSignal | undefined): Response {
  const encoder = new TextEncoder();
  const chunks = call.reply.split(/(?<=\n\n)/).filter((c) => c !== '');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const abort = () => {
        controller.error(new DOMException('aborted', 'AbortError'));
      };
      if (signal?.aborted === true) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      const push = (i: number) => {
        if (signal?.aborted === true) return;
        const chunk = chunks.at(i);
        if (chunk !== undefined) {
          controller.enqueue(encoder.encode(chunk));
          setTimeout(() => {
            push(i + 1);
          }, 0);
          return;
        }
        if (!call.complete) return; // held open, as the recorded reply was, until abort
        signal?.removeEventListener('abort', abort);
        controller.close();
      };
      push(0);
    },
  });
  return new Response(body, {
    status: call.status,
    headers: { 'content-type': call.contentType },
  });
}

/**
 * The first path (e.g. `messages[1].content[0].text`) at which two JSON values differ, or
 * undefined when they are equal. `(root)` when the values themselves differ.
 */
export function firstDifference(a: unknown, b: unknown, path = ''): string | undefined {
  const here = path === '' ? '(root)' : path;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return here;
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      const at = `${path}[${String(i)}]`;
      if (i >= a.length || i >= b.length) return at;
      const d = firstDifference(a.at(i), b.at(i), at);
      if (d !== undefined) return d;
    }
    return undefined;
  }
  if (isRecord(a) || isRecord(b)) {
    if (!isRecord(a) || !isRecord(b)) return here;
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const key of keys) {
      const at = path === '' ? key : `${path}.${key}`;
      if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) return at;
      // eslint-disable-next-line security/detect-object-injection -- key is an own key of both, checked above
      const d = firstDifference(a[key], b[key], at);
      if (d !== undefined) return d;
    }
    return undefined;
  }
  return Object.is(a, b) ? undefined : here;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
