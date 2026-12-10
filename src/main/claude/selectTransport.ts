import type { AppEnv } from '../../shared/env.js';
import type { Fetch } from '../key/claudeSdk.js';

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

/** Time between the scripted reply's chunks: slow enough for an e2e test to press Stop. */
export const SCRIPTED_CHUNK_MS = 120;

/**
 * Real Anthropic, except with APOCO_ENV=ci, where nothing is ever sent: a scripted reply when
 * APOCO_TEST_CLAUDE=fake (or fake-markdown) and the app is unpackaged, otherwise a transport
 * that is always offline. So CI and e2e runs can't spend tokens or send a test key anywhere.
 */
export function selectClaudeTransport(
  env: AppEnv,
  app: { readonly isPackaged: boolean },
): ClaudeTransport {
  if (env.APOCO_ENV !== 'ci') return {};
  if (env.APOCO_TEST_CLAUDE !== undefined && !app.isPackaged) {
    const reply =
      env.APOCO_TEST_CLAUDE === 'fake-markdown' ? SCRIPTED_MARKDOWN_REPLY : SCRIPTED_TUTOR_REPLY;
    return { fetch: scriptedTutorFetch(reply), maxRetries: 0 };
  }
  return { fetch: offlineFetch, maxRetries: 0 };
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
 * A fetch that answers every request with SCRIPTED_TUTOR_REPLY as a stream, one word each
 * SCRIPTED_CHUNK_MS, and stops when the request is aborted. It never touches the network.
 */
export function scriptedTutorFetch(
  reply = SCRIPTED_TUTOR_REPLY,
  chunkMs = SCRIPTED_CHUNK_MS,
): Fetch {
  return (_input, init) => {
    const words = reply.split(/(?<= )/);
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
    return Promise.resolve(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
  };
}
