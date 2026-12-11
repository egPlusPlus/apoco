import { z } from 'zod';
import { invalidMessages } from '../../../src/main/claude/requestShape.js';

export { invalidMessages };

// A fake Anthropic for ClaudeClient's fetch: canned SSE streams and errors, never the network.

export interface Seen {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

export type Respond = (init: RequestInit | undefined) => Response | Promise<Response>;

/** True for a request that asks for a structured (JSON schema) reply, as the router does. */
export function isStructured(body: Record<string, unknown>): boolean {
  const config = body['output_config'];
  return typeof config === 'object' && config !== null && 'format' in config;
}

/**
 * A fetch that serves the queued responses in order and records each request body. A request
 * whose messages the real API would refuse gets its 400 instead, and uses up no response.
 *
 * With options.structured, requests for a structured reply (the router's) are served from it
 * instead (in order from a list, or every time from one Respond) and recorded in
 * seenStructured, so `responses` and `seen` stay the tutor's own.
 */
export function fakeTransport(
  responses: Respond[],
  options: { readonly structured?: Respond[] | Respond } = {},
) {
  const seen: Seen[] = [];
  const seenStructured: Seen[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const body = z.record(z.string(), z.unknown()).parse(JSON.parse(await req.text()));
    const { structured } = options;
    const apart = structured !== undefined && isStructured(body);
    (apart ? seenStructured : seen).push({ url: req.url, body });
    const invalid = invalidMessages(body);
    if (invalid !== undefined) return apiError(400, 'invalid_request_error')(init);
    const next = !apart
      ? responses.shift()
      : typeof structured === 'function'
        ? structured
        : structured.shift();
    if (next === undefined) throw new Error('fake transport: no response queued');
    return next(init);
  };
  return { fetch, seen, seenStructured };
}

export const USAGE = {
  input_tokens: 120,
  output_tokens: 45,
  cache_read_input_tokens: 900,
  cache_creation_input_tokens: 30,
};

function sse(events: readonly (readonly [string, unknown])[]): string {
  return events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
}

const start = [
  'message_start',
  {
    type: 'message_start',
    message: {
      id: 'msg_fake',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      stop_details: null,
      usage: { ...USAGE, output_tokens: 1 },
    },
  },
] as const;

/** A thinking block (index 0) with its signature, as adaptive thinking sends it. */
function thinkingEvents(thinking: string) {
  return [
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 'SIG-fake' },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ] as const;
}

function textEvents(index: number, deltas: readonly string[]) {
  return [
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '', citations: null },
      },
    ],
    ...deltas.map(
      (text) =>
        [
          'content_block_delta',
          { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
        ] as const,
    ),
  ] as const;
}

const end = (index: number, stopReason: string) =>
  [
    ['content_block_stop', { type: 'content_block_stop', index }],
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

const eventStream = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });

/** A complete text reply sent as these deltas, after a thinking block if `thinking` is given. */
export function streamed(deltas: readonly string[], options: { thinking?: string } = {}): Respond {
  const thinking = options.thinking === undefined ? [] : thinkingEvents(options.thinking);
  const index = thinking.length === 0 ? 0 : 1;
  return () =>
    eventStream(sse([start, ...thinking, ...textEvents(index, deltas), ...end(index, 'end_turn')]));
}

/** Sends these deltas, then holds the connection open until the request is aborted. */
export function hanging(deltas: readonly string[], onOpen?: () => void): Respond {
  return (init) => {
    const head = sse([start, ...textEvents(0, deltas)]);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(head));
        const signal = init?.signal;
        const abort = () => {
          controller.error(new DOMException('aborted', 'AbortError'));
        };
        if (signal?.aborted === true) abort();
        else signal?.addEventListener('abort', abort);
        onOpen?.();
      },
    });
    return eventStream(body);
  };
}

/** An HTTP error from the API. */
export function apiError(
  status: number,
  type: string,
  headers: Record<string, string> = {},
): Respond {
  return () =>
    new Response(JSON.stringify({ type: 'error', error: { type, message: `fake ${type}` } }), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
}

/** One delta, then an SSE `event: error` of this type. */
export function erroring(type: string, deltas: readonly string[] = ['partial']): Respond {
  return () =>
    eventStream(
      sse([
        start,
        ...textEvents(0, deltas),
        ['error', { type: 'error', error: { type, message: `fake ${type}` } }],
      ]),
    );
}

/** A reply sent as these deltas that ends with this stop_reason (max_tokens, refusal…). */
export function stopped(deltas: readonly string[], stopReason: string): Respond {
  return () => eventStream(sse([start, ...textEvents(0, deltas), ...end(0, stopReason)]));
}

/** A non-streamed reply whose text is this JSON (a structured output), with this stop_reason. */
export function jsonReply(value: unknown, stopReason = 'end_turn'): Respond {
  return () =>
    new Response(
      JSON.stringify({
        id: 'msg_fake_json',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [
          {
            type: 'text',
            text: typeof value === 'string' ? value : JSON.stringify(value),
            citations: null,
          },
        ],
        stop_reason: stopReason,
        stop_sequence: null,
        stop_details: null,
        usage: { ...USAGE, output_tokens: 8 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
}

/** The router's reply choosing this route. */
export const routed = (route: string): Respond => jsonReply({ route });
