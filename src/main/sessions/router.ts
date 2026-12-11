import { SpanStatusCode, type Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import type { ClaudeClient } from '../claude/claudeClient.js';
import type { ClaudeError } from '../claude/errors.js';
import { currentPrompt } from '../claude/promptVersions.js';
import { MAX_PROMPT_UTF16 } from '../../shared/agentsIpc.js';
import type { Db } from '../db/db.js';

/**
 * The router (architecture "Ten agents"; chat-03): before each tutor reply it classifies the
 * learner's latest message, and the tutor is told the route in a short note after that message.
 * What each route means is the owner's decision:
 * - answer: a direct factual or clarifying question gets a short direct answer, then a question;
 *   never the answer to what the learner is meant to work out.
 * - probe: open free-text questions find where the learner's understanding ends, before teaching.
 * - continue-case: the message follows on from the tutor's last question; carry on that line.
 *   A session's first message (no tutor text yet) can't take this route.
 */
export const ROUTES = ['answer', 'probe', 'continue-case'] as const;
export type Route = (typeof ROUTES)[number];

/** The reply's shape: all three routes once the tutor has spoken, else answer or probe. */
const LaterReply = z.object({ route: z.enum(ROUTES) });
const FirstReply = z.object({ route: z.enum(['answer', 'probe']) });

/*
 * What one routing call may cost. The router only needs the gist of the exchange: the end of
 * the tutor's last message (where its question is) and the end of what the learner sent. Worst
 * case, 6,000 characters of input: about 1,500 tokens of English, about 6,000 if every
 * character is its own token (CJK, emoji), plus a ~250-token prompt; and at most 1,024 output
 * tokens. A route is a few tokens, so 1,024 leaves room for low-effort thinking; a reply cut
 * off there falls back like any unusable reply.
 */
export const ROUTER_MAX_TOKENS = 1_024;
/** The most of the tutor's last message sent, in UTF-16 code units: its end. */
export const MAX_TUTOR_CHARS = 2_000;
/** The most of the learner's text sent, in UTF-16 code units: its end, the newest. */
export const MAX_MESSAGE_CHARS = 4_000;
/**
 * The input cap the client enforces (bug-022), as inputChars counts it: the longest prompt the
 * app saves, plus RouterInput as JSON with every character escaped at worst (6 units, \u0000),
 * plus room for its keys. Derived from the bounds above, so no input they let through is refused.
 */
export const ROUTER_MAX_INPUT_CHARS =
  MAX_PROMPT_UTF16 + 6 * (MAX_TUTOR_CHARS + MAX_MESSAGE_CHARS) + 100;

/**
 * The last `max` UTF-16 code units of text, never starting on the second half of a surrogate
 * pair (an emoji cut in two): such a cut drops that half, so the result is one unit shorter.
 */
export function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const first = cut.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? cut.slice(1) : cut;
}

const NOTE_PREFIX = '[From the app, not the learner]';

const NOTES = {
  answer:
    'Route: answer. The learner asked a direct factual or clarifying question. Answer it briefly and directly, then go back to asking a question. Never answer what they are meant to work out themselves.',
  probe:
    'Route: probe. Before teaching, ask one open question to find where the learner’s understanding of this idea ends. They answer in their own words, never multiple choice.',
  'continue-case':
    'Route: continue-case. The learner is answering or following on from your last question. Carry on that line of reasoning.',
} as const satisfies Record<Route, string>;

/** The note the tutor gets after the learner's message. Fixed text: never stored, never logged. */
export function routeNote(route: Route): string {
  // eslint-disable-next-line security/detect-object-injection -- route is a closed union
  return `${NOTE_PREFIX} ${NOTES[route]}`;
}

/** What the router is sent: text only, an image is just flagged. */
export interface RouterInput {
  readonly tutor_last: string | null;
  readonly message: string;
  readonly image: boolean;
}

const Row = z.object({
  role: z.enum(['user', 'tutor']),
  text: z.string(),
  attachment_id: z.string().nullable(),
});

/**
 * The tutor's last message that showed any text (an empty stopped reply doesn't count), and
 * everything the learner sent after it, joined.
 */
export function routerInput(db: Db, sessionId: string): RouterInput {
  const rows = z.array(Row).parse(
    db
      .prepare(
        `SELECT role, text, attachment_id FROM messages WHERE session_id = ?
             ORDER BY created_at, rowid`,
      )
      .all(sessionId),
  );
  const lastTutor = rows.findLastIndex((r) => r.role === 'tutor' && r.text.trim() !== '');
  const after = rows.slice(lastTutor + 1).filter((r) => r.role === 'user');
  const tutor = lastTutor === -1 ? null : (rows.at(lastTutor)?.text ?? null);
  return {
    tutor_last: tutor === null ? null : tail(tutor, MAX_TUTOR_CHARS),
    message: tail(after.map((r) => r.text).join('\n\n'), MAX_MESSAGE_CHARS),
    image: after.some((r) => r.attachment_id !== null),
  };
}

/** The failures that fail the turn as a tutor failure would; anything else falls back. */
type Failing = Extract<
  ClaudeError,
  { kind: 'auth' | 'permission' | 'rate_limit' | 'overloaded' | 'connection' }
>;

function failing(error: ClaudeError | { readonly kind: 'unrecorded' }): error is Failing {
  switch (error.kind) {
    case 'auth':
    case 'permission':
    case 'rate_limit':
    case 'overloaded':
    case 'connection':
      return true;
    default:
      return false;
  }
}

export type RouteDecision =
  | { readonly kind: 'routed'; readonly route: Route }
  /** The router's reply was unusable (parse, refusal, max_tokens…): a default route instead. */
  | { readonly kind: 'fallback'; readonly route: Route; readonly reason: string }
  | { readonly kind: 'failed'; readonly error: Failing }
  | { readonly kind: 'aborted' };

export interface RouterDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  readonly client: Pick<ClaudeClient, 'structured'>;
}

/**
 * Asks the router for the route of the session's latest message (one agent_runs row, with the
 * router prompt's version). auth, permission, 429, overload and offline fail the turn; Stop
 * aborts it; any other failure falls back to continue-case, or probe on a first message. The
 * turn.route span holds the route, outcome, sizes and version, never text.
 */
export function routeMessage(
  deps: RouterDeps,
  sessionId: string,
  signal: AbortSignal,
): Promise<RouteDecision> {
  return deps.tracer.startActiveSpan('turn.route', async (span) => {
    try {
      const prompt = currentPrompt(deps.db, 'router');
      const input = routerInput(deps.db, sessionId);
      const first = input.tutor_last === null;
      span.setAttributes({
        'session.id': sessionId,
        'route.first': first,
        'route.message_chars': input.message.length,
        'route.tutor_chars': input.tutor_last?.length ?? 0,
        'route.image': input.image,
        'prompt.version': prompt.version,
      });
      const result = await deps.client.structured(
        { agent: 'router', promptVersion: prompt.version, sessionId },
        {
          system: prompt.text,
          messages: [{ role: 'user', content: JSON.stringify(input) }],
          maxTokens: ROUTER_MAX_TOKENS,
          maxInputChars: ROUTER_MAX_INPUT_CHARS,
          signal,
        },
        first ? FirstReply : LaterReply,
      );
      const decision: RouteDecision = result.ok
        ? { kind: 'routed', route: result.value.route }
        : result.error.kind === 'aborted'
          ? { kind: 'aborted' }
          : failing(result.error)
            ? { kind: 'failed', error: result.error }
            : {
                kind: 'fallback',
                route: first ? 'probe' : 'continue-case',
                reason: result.error.kind,
              };
      span.setAttribute('route.outcome', decision.kind);
      if (decision.kind === 'routed' || decision.kind === 'fallback')
        span.setAttribute('route.route', decision.route);
      if (decision.kind === 'fallback') span.setAttribute('route.fallback_reason', decision.reason);
      if (decision.kind === 'failed') span.setAttribute('route.error_kind', decision.error.kind);
      span.setStatus(
        decision.kind === 'failed'
          ? { code: SpanStatusCode.ERROR, message: decision.error.kind }
          : { code: SpanStatusCode.OK },
      );
      return decision;
    } catch (error: unknown) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.constructor.name : 'UnknownError',
      });
      throw error;
    } finally {
      span.end();
    }
  });
}
