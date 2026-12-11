import type { Tracer } from '@opentelemetry/api';
import sharp from 'sharp';
import { z } from 'zod';
import type { AppEnv } from '../../shared/env.js';
import type { Fetch } from '../key/claudeSdk.js';
import type { Logger } from '../log/logger.js';
import { loadRecording, recordingFetch, replayTransport } from './recording.js';
import { invalidMessages, lastImages } from './requestShape.js';

/** How ClaudeClient reaches Anthropic: the SDK's own fetch unless set. */
export interface ClaudeTransport {
  readonly fetch?: Fetch;
  readonly maxRetries?: number;
}

/** The reply the scripted transport streams, a word at a time. */
export const SCRIPTED_TUTOR_REPLY =
  'Before we go further, what do you think happens first when a reader asks for that data? ' +
  'Walk me through it one step at a time, in your own words, and tell me where you are unsure.';

/**
 * The reply APOCO_TEST_CLAUDE=fake-markdown streams: Markdown with raw HTML and links in it, so
 * an e2e run can check what renders, what is dropped, and where links go (chat-06).
 */
export const SCRIPTED_MARKDOWN_REPLY = [
  '## Cache-aside',
  '',
  'Reads go to the **cache** first, then the *database*. Read [the wiki](https://en.wikipedia.org/wiki/Cache) or [this](javascript:window.__apocoInjected=3).',
  '',
  '- a miss',
  '- a fill',
  '',
  '`get(key)` <script>window.__apocoInjected=1</script><img src="x" onerror="window.__apocoInjected=2"> <iframe src="https://example.com/"></iframe>',
  '',
  'What happens on a write?',
].join('\n');

/**
 * The reply APOCO_TEST_CLAUDE=fake-markdown-all streams: SCRIPTED_MARKDOWN_REPLY plus every other
 * block a tutor reply can render (each heading level the stylesheet styles, an ordered list, a
 * fenced code block and a GFM table), so scripts/check-no-visual-change sees every Markdown rule
 * applied (css-01).
 */
export const SCRIPTED_MARKDOWN_ALL_REPLY = [
  '# Caching',
  '',
  '### Reads',
  '',
  '#### Writes',
  '',
  '1. write the database',
  '2. drop the cache entry',
  '',
  '```',
  'cache.delete(key)',
  '```',
  '',
  '| step | where |',
  '| ---- | ----- |',
  '| read | cache |',
  '| fill | database |',
  '',
  SCRIPTED_MARKDOWN_REPLY,
].join('\n');

/**
 * How long APOCO_TEST_CLAUDE=fake-stall waits before a reply's first word: longer than any run,
 * so the app stays mid-stream (its Stop button showing) until it is stopped (css-01).
 */
export const SCRIPTED_STALL_MS = 60 * 60 * 1000;

/**
 * What the scripted transport answers the extractor's structured request (its schema asks for
 * concepts): one concept with one claim citing the first passage, so an e2e run can watch a note
 * get extracted (notes-02c) without any network.
 */
export const SCRIPTED_EXTRACTION = {
  concepts: [
    {
      name: 'Scripted concept',
      summary: 'The one concept the scripted transport finds in any note.',
      claims: [
        {
          text: 'The scripted claim cites the first passage.',
          rubric: 'Says that the scripted claim cites the first passage.',
          passages: ['p1'],
        },
      ],
    },
  ],
};

/**
 * The route the scripted transport gives every other structured (router) request. "answer" is allowed
 * on a session's first message and later ones, so every e2e turn routes cleanly (chat-03).
 */
export const SCRIPTED_ROUTE = 'answer';

/** Time between the scripted reply's chunks: slow enough for an e2e test to press Stop. */
export const SCRIPTED_CHUNK_MS = 120;

/** What record and replay report through: sizes, ids and agent names only. */
export interface TransportDeps {
  readonly tracer: Tracer;
  readonly log: Pick<Logger, 'info' | 'error'>;
}

/**
 * Real Anthropic, except with APOCO_ENV=ci, where nothing is ever sent: in an unpackaged app a
 * recording's replies when APOCO_TEST_REPLAY is set, a scripted reply when APOCO_TEST_CLAUDE=fake
 * (or fake-markdown), otherwise a transport that is always offline. So CI and e2e runs can't
 * spend tokens or send a test key anywhere. With APOCO_ENV=dev in an unpackaged app and an
 * explicit APOCO_RECORD, real Anthropic with every call saved there (test-01; owner only), and
 * no retries, so each call in the recording is one the app made.
 */
export function selectClaudeTransport(
  env: AppEnv,
  app: { readonly isPackaged: boolean },
  deps: TransportDeps,
): ClaudeTransport {
  if (env.APOCO_ENV !== 'ci') {
    if (env.APOCO_RECORD === undefined || env.APOCO_ENV !== 'dev' || app.isPackaged) return {};
    const upstream: Fetch = (input, init) => fetch(input, init);
    return {
      fetch: recordingFetch({ dir: env.APOCO_RECORD, upstream, ...deps }),
      maxRetries: 0,
    };
  }
  if (app.isPackaged) return { fetch: offlineFetch, maxRetries: 0 };
  if (env.APOCO_TEST_REPLAY !== undefined) {
    const replay = replayTransport(loadRecording(env.APOCO_TEST_REPLAY), {
      onProblem: (message, agent) => {
        deps.log.error(message, agent === undefined ? {} : { agent });
      },
      // So an e2e run can tell every recorded call was used.
      onServe: (agent, remaining) => {
        deps.log.info('claude.replay served', { agent, remaining });
      },
    });
    return { fetch: replay.fetch, maxRetries: 0 };
  }
  switch (env.APOCO_TEST_CLAUDE) {
    case undefined:
      return { fetch: offlineFetch, maxRetries: 0 };
    case 'fake':
      return { fetch: scriptedTutorFetch(SCRIPTED_TUTOR_REPLY), maxRetries: 0 };
    case 'fake-markdown':
      return { fetch: scriptedTutorFetch(SCRIPTED_MARKDOWN_REPLY), maxRetries: 0 };
    case 'fake-markdown-all':
      return { fetch: scriptedTutorFetch(SCRIPTED_MARKDOWN_ALL_REPLY), maxRetries: 0 };
    case 'fake-stall':
      return { fetch: scriptedTutorFetch(SCRIPTED_TUTOR_REPLY, SCRIPTED_STALL_MS), maxRetries: 0 };
    default: {
      const unhandled: never = env.APOCO_TEST_CLAUDE;
      return unhandled;
    }
  }
}

/** Fails every request as a network error would (the SDK reports APIConnectionError). */
export const offlineFetch: Fetch = () => Promise.reject(new TypeError('fetch failed (offline)'));

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const USAGE = {
  input_tokens: 10,
  output_tokens: 1,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

/** The SSE events of a streamed text reply sent as these chunks. */
export function replyEvents(chunks: readonly string[]): string[] {
  return [
    sse('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_scripted',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        stop_details: null,
        usage: USAGE,
      },
    }),
    sse('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '', citations: null },
    }),
    ...chunks.map((text) =>
      sse('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
      }),
    ),
    sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null, stop_details: null, container: null },
      usage: { output_tokens: chunks.length },
    }),
    sse('message_stop', { type: 'message_stop' }),
  ];
}

/**
 * What the scripted transport answers: a 400 for messages the real API would refuse,
 * SCRIPTED_EXTRACTION for the extractor's structured request, a line naming the type and size of the images
 * in the last message (so e2e can see what was sent), or `reply`.
 */
async function scriptedAnswer(body: unknown, reply: string): Promise<string | Response> {
  const parsed = z
    .record(z.string(), z.unknown())
    .safeParse(typeof body === 'string' ? JSON.parse(body) : undefined);
  if (!parsed.success || invalidMessages(parsed.data) !== undefined) {
    const error = { type: 'error', error: { type: 'invalid_request_error', message: 'scripted' } };
    return new Response(JSON.stringify(error), { status: 400 });
  }
  if (structuredKind(parsed.data) === 'extraction') return JSON.stringify(SCRIPTED_EXTRACTION);
  const images = await Promise.all(
    lastImages(parsed.data).map(async ({ mime, bytes }) => {
      const meta = await sharp(bytes).metadata();
      return `I see your ${mime} image, ${String(meta.width)}×${String(meta.height)} px.`;
    }),
  );
  return images.length === 0 ? reply : images.join(' ');
}

const StructuredBody = z.object({
  output_config: z.object({
    format: z
      .object({
        schema: z
          .object({ properties: z.record(z.string(), z.unknown()) })
          .loose()
          .optional(),
      })
      .loose(),
  }),
});

/**
 * Which structured request (output_config.format) this is, by the schema it asks for: the
 * extractor's has concepts; any other is the router's. Undefined for a plain request.
 */
function structuredKind(body: unknown): 'extraction' | 'route' | undefined {
  const parsed = StructuredBody.safeParse(typeof body === 'string' ? JSON.parse(body) : body);
  if (!parsed.success) return undefined;
  return parsed.data.output_config.format.schema?.properties['concepts'] === undefined
    ? 'route'
    : 'extraction';
}

/** A complete, non-streamed reply naming SCRIPTED_ROUTE. */
function routeReply(): Response {
  const message = {
    id: 'msg_scripted_route',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text: JSON.stringify({ route: SCRIPTED_ROUTE }), citations: null }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    stop_details: null,
    usage: USAGE,
  };
  return new Response(JSON.stringify(message), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * A key holding this is one the scripted transport answers 401: a key Anthropic accepted when it
 * was saved and has since revoked, for key-04's e2e test. Only fake keys are ever used there.
 */
export const SCRIPTED_REVOKED_MARKER = '-revoked-';

function revoked(input: string | URL | Request, init: RequestInit | undefined): boolean {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
  return (headers.get('authorization') ?? '').includes(SCRIPTED_REVOKED_MARKER);
}

const REVOKED_BODY = JSON.stringify({
  type: 'error',
  error: { type: 'authentication_error', message: 'invalid x-api-key' },
});

/** How long the scripted 401 takes: long enough for an e2e test to type while it is pending. */
export const SCRIPTED_REVOKED_MS = 1_500;

/** A 401 after `ms`, or an AbortError if the request is aborted first. */
function revokedAfter(ms: number, signal: AbortSignal | undefined): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve(
        new Response(REVOKED_BODY, {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }, ms);
    if (signal?.aborted === true) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

/**
 * A fetch that answers the router's structured request with SCRIPTED_ROUTE, and every other
 * request with SCRIPTED_TUTOR_REPLY (or see scriptedAnswer) as a stream, one word each SCRIPTED_CHUNK_MS, and stops when the request is aborted; or, when the key holds
 * SCRIPTED_REVOKED_MARKER, with a 401 after revokedMs. It never touches the network.
 */
export function scriptedTutorFetch(
  reply = SCRIPTED_TUTOR_REPLY,
  chunkMs = SCRIPTED_CHUNK_MS,
  revokedMs = SCRIPTED_REVOKED_MS,
): Fetch {
  return async (input, init) => {
    if (revoked(input, init)) return revokedAfter(revokedMs, init?.signal ?? undefined);
    if (structuredKind(init?.body) === 'route') return routeReply();
    const answer = await scriptedAnswer(init?.body, reply);
    if (answer instanceof Response) return answer;
    const words = answer.split(/(?<= )/);
    const events = replyEvents(words);
    const encoder = new TextEncoder();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let next = 0;
        const abort = () => {
          if (timer !== undefined) clearTimeout(timer);
          controller.error(new DOMException('aborted', 'AbortError'));
        };
        if (signal?.aborted === true) {
          abort();
          return;
        }
        signal?.addEventListener('abort', abort, { once: true });
        const push = () => {
          const event = events.at(next);
          if (event === undefined) {
            signal?.removeEventListener('abort', abort);
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(event));
          next += 1;
          // The headers, the block start and each word are paced; the closing events are not.
          timer = setTimeout(push, next >= 2 && next < events.length - 3 ? chunkMs : 0);
        };
        push();
      },
      cancel() {
        if (timer !== undefined) clearTimeout(timer);
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}
