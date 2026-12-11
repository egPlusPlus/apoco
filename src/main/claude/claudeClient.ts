import type Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type {
  BetaContentBlock,
  BetaMessage,
  BetaMessageParam,
  BetaTextBlockParam,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { SpanStatusCode, type Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import type { ApiKey } from '../key/apiKey.js';
import { createClaudeSdk, type Fetch } from '../key/claudeSdk.js';
import { withCallAgent } from './callAgent.js';
import { recordAgentRun, type AgentRun, type StopReason } from './agentRuns.js';
import { CLAUDE_MODEL, effortFor, STOP_REASONS, type AgentName } from './agents.js';
import { classifyThrown, errorClassName, PARSE_ERROR_NAME, type ClaudeError } from './errors.js';

/** A safety refusal reroutes to the server's default fallback instead of failing the turn. */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** agent_runs.error for a call refused before sending because its input was over its cap. */
export const INPUT_CAP_ERROR_NAME = 'InputCapExceeded';
/** agent_runs.error for a call refused before sending because a limit wasn't a positive integer. */
export const INVALID_LIMITS_ERROR_NAME = 'InvalidCallLimits';

/** Who is calling, for the agent_runs row. Effort follows from the agent. */
export interface CallMeta {
  readonly agent: AgentName;
  /** prompt_versions.version of the system prompt the caller sent; 0 before versioning. */
  readonly promptVersion: number;
  readonly sessionId?: string | null;
}

/**
 * One call's request. Both limits are required, so a call that doesn't bound its reply and its
 * input doesn't compile (bug-022; tests/types/callLimits.ts holds that). Each caller keeps its
 * values as named constants beside the code that bounds the input, with a test pinning them.
 */
export interface CallInput {
  readonly system: string | readonly BetaTextBlockParam[];
  readonly messages: readonly BetaMessageParam[];
  /** max_tokens: the reply's cap, thinking included. */
  readonly maxTokens: number;
  /**
   * The most input this call may send, counted as inputChars counts it. Over it, nothing is
   * sent: the call fails as input_too_large, with its agent_runs row and no tokens spent.
   */
  readonly maxInputChars: number;
  readonly signal?: AbortSignal;
}

/**
 * A request's input size: the UTF-16 length of every string in system and messages (text,
 * image base64, replayed thinking and signatures, block type names), before JSON encoding.
 * Each such unit is at least one byte of the request body, so the count never exceeds it.
 */
export function inputChars(input: Pick<CallInput, 'system' | 'messages'>): number {
  return stringLength(input.system) + stringLength(input.messages);
}

/**
 * A limit the client will send or enforce: a positive safe integer. The type says number, but
 * NaN, Infinity, 0 or a value cast past the type would make a cap that bounds nothing, so the
 * client refuses the call instead (fails closed).
 */
function isLimit(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function stringLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((sum: number, v) => sum + stringLength(v), 0);
  if (typeof value === 'object' && value !== null)
    return Object.values(value).reduce((sum: number, v) => sum + stringLength(v), 0);
  return 0;
}

/**
 * runId is the agent_runs row for this call. It is null only with error kind 'unrecorded':
 * every call yields exactly one row or that typed error, never a throw.
 */
export type ClaudeResult<T> =
  | { readonly ok: true; readonly value: T; readonly runId: string }
  | { readonly ok: false; readonly error: ClaudeError; readonly runId: string }
  | { readonly ok: false; readonly error: { readonly kind: 'unrecorded' }; readonly runId: null };

export interface ClaudeClientDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  /** Called on a 401, so the key state can become invalid and the gate can show (key-04). */
  readonly onKeyRejected?: () => void;
  /** Tests inject a fake transport; the app uses the real one. */
  readonly fetch?: Fetch;
  readonly maxRetries?: number;
}

export interface StreamedText {
  readonly text: string;
  readonly content: readonly BetaContentBlock[];
}

/** Where the decrypted key comes from: KeyStore in the app. */
export interface KeySource {
  load(): Promise<ApiKey | undefined>;
}

type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ClaudeError; readonly errorName: string | null };

interface Attempt {
  readonly message: Promise<BetaMessage>;
  /** What had arrived when a stream failed, so the tokens it spent still get recorded. */
  readonly partial?: () => BetaMessage | undefined;
}

/**
 * Main's only way to call Claude. Each call: claude-opus-5-5, adaptive thinking, the agent's
 * effort, server-side fallbacks; then exactly one agent_runs row and one claude.call span,
 * success or failure, holding counts and names only.
 */
export class ClaudeClient {
  private readonly sdk: Anthropic;

  constructor(
    key: ApiKey,
    private readonly deps: ClaudeClientDeps,
  ) {
    this.sdk = createClaudeSdk(key, {
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(deps.maxRetries === undefined ? {} : { maxRetries: deps.maxRetries }),
    });
  }

  /** A client for the saved key, or undefined when there is none. */
  static async fromKeyStore(
    keys: KeySource,
    deps: ClaudeClientDeps,
  ): Promise<ClaudeClient | undefined> {
    const key = await keys.load();
    return key === undefined ? undefined : new ClaudeClient(key, deps);
  }

  /**
   * A JSON reply in the shape of schema (structured outputs via output_config.format).
   * stream: true for long outputs (extraction, planning), so they don't hit HTTP timeouts.
   */
  structured<S extends z.ZodType>(
    meta: CallMeta,
    input: CallInput,
    schema: S,
    options: { readonly stream?: boolean } = {},
  ): Promise<ClaudeResult<z.infer<S>>> {
    const { type, schema: jsonSchema } = betaZodOutputFormat(schema);
    const body = this.body(meta.agent, input, {
      type,
      schema: jsonSchema,
    });
    return this.run(
      meta,
      input,
      () => {
        if (options.stream !== true)
          return { message: this.sdk.beta.messages.create(body, requestOptions(input)) };
        const stream = this.sdk.beta.messages.stream(body, requestOptions(input));
        return { message: stream.finalMessage(), partial: () => stream.currentMessage };
      },
      (message) => parseStructured(message, schema),
    );
  }

  /**
   * A streamed text reply: onText gets each delta as it arrives. content is the reply's raw
   * blocks (thinking included), for messages.content_json to replay unchanged.
   */
  streamText(
    meta: CallMeta,
    input: CallInput,
    onText: (delta: string) => void,
  ): Promise<ClaudeResult<StreamedText>> {
    const body = this.body(meta.agent, input, undefined);
    return this.run(
      meta,
      input,
      () => {
        const stream = this.sdk.beta.messages.stream(body, requestOptions(input));
        stream.on('text', (delta) => {
          onText(delta);
        });
        return { message: stream.finalMessage(), partial: () => stream.currentMessage };
      },
      (message) => ({ ok: true, value: { text: textOf(message), content: message.content } }),
    );
  }

  private body(
    agent: AgentName,
    input: CallInput,
    format: { type: 'json_schema'; schema: Record<string, unknown> } | undefined,
  ): MessageCreateParamsNonStreaming {
    return {
      model: CLAUDE_MODEL,
      max_tokens: input.maxTokens,
      system: typeof input.system === 'string' ? input.system : [...input.system],
      messages: [...input.messages],
      thinking: { type: 'adaptive' },
      output_config: {
        effort: effortFor(agent),
        ...(format === undefined ? {} : { format }),
      },
      betas: [FALLBACK_BETA],
      fallbacks: 'default',
    };
  }

  private run<T>(
    meta: CallMeta,
    input: CallInput,
    start: () => Attempt,
    interpret: (message: BetaMessage) => Outcome<T>,
  ): Promise<ClaudeResult<T>> {
    const effort = effortFor(meta.agent);
    return this.deps.tracer.startActiveSpan(
      'claude.call',
      {
        attributes: {
          'claude.agent': meta.agent,
          'claude.model': CLAUDE_MODEL,
          'claude.effort': effort,
        },
      },
      async (span): Promise<ClaudeResult<T>> => {
        try {
          const started = performance.now();
          let message: BetaMessage | undefined;
          let outcome: Outcome<T>;
          let attempt: Attempt | undefined;
          const chars = inputChars(input);
          span.setAttributes({
            'claude.input_chars': chars,
            ...(isLimit(input.maxInputChars)
              ? { 'claude.max_input_chars': input.maxInputChars }
              : {}),
            ...(isLimit(input.maxTokens) ? { 'claude.max_tokens': input.maxTokens } : {}),
          });
          if (!isLimit(input.maxTokens) || !isLimit(input.maxInputChars)) {
            outcome = {
              ok: false,
              error: { kind: 'invalid_limits' },
              errorName: INVALID_LIMITS_ERROR_NAME,
            };
          } else if (chars > input.maxInputChars) {
            outcome = {
              ok: false,
              error: { kind: 'input_too_large' },
              errorName: INPUT_CAP_ERROR_NAME,
            };
          } else {
            try {
              attempt = withCallAgent(meta.agent, start);
              message = await attempt.message;
              outcome = interpretStop(message) ?? interpret(message);
            } catch (error: unknown) {
              message = attempt?.partial?.();
              outcome = {
                ok: false,
                error: classifyThrown(error),
                errorName: errorClassName(error),
              };
            }
          }
          const latencyMs = Math.max(0, Math.round(performance.now() - started));

          const stopReason = knownStopReason(message?.stop_reason);
          const { model, ...tokens } = RecordedFields.parse(message ?? {});
          const run: AgentRun = {
            agent: meta.agent,
            model,
            effort,
            sessionId: meta.sessionId ?? null,
            promptVersion: meta.promptVersion,
            ...tokens,
            stopReason,
            error: outcome.ok ? null : outcome.errorName,
            latencyMs,
          };
          const runId = this.record(run);

          span.setAttributes({
            'claude.input_tokens': tokens.inputTokens,
            'claude.output_tokens': tokens.outputTokens,
            'claude.cache_read': tokens.cacheRead,
            'claude.cache_write': tokens.cacheWrite,
          });
          if (stopReason !== null) span.setAttribute('claude.stop_reason', stopReason);

          if (!outcome.ok && outcome.error.kind === 'auth') this.notifyKeyRejected();
          if (runId === null) {
            span.setStatus({ code: SpanStatusCode.ERROR, message: 'unrecorded' });
            return { ok: false, error: { kind: 'unrecorded' }, runId: null };
          }
          if (outcome.ok) {
            span.setStatus({ code: SpanStatusCode.OK });
            return { ok: true, value: outcome.value, runId };
          }
          span.setStatus({ code: SpanStatusCode.ERROR, message: outcome.error.kind });
          return { ok: false, error: outcome.error, runId };
        } catch (error: unknown) {
          span.setStatus({ code: SpanStatusCode.ERROR, message: errorClassName(error) });
          throw error;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * Writes the call's row. If it breaks a constraint (say a session id that doesn't exist),
   * a minimal row still records the spend and is marked AgentRunRecordError. If even that
   * can't be written, null: the caller gets the typed 'unrecorded' error, never a throw.
   */
  private record(run: AgentRun): string | null {
    try {
      return recordAgentRun(this.deps.db, run);
    } catch {
      try {
        return recordAgentRun(this.deps.db, {
          ...run,
          sessionId: null,
          promptVersion:
            Number.isSafeInteger(run.promptVersion) && run.promptVersion >= 0
              ? run.promptVersion
              : 0,
          // The call's own error says more than the recording problem does.
          error: run.error ?? RECORD_ERROR_NAME,
        });
      } catch {
        return null;
      }
    }
  }

  /** The 401 hook must not turn an auth result into a throw, so its failures are dropped. */
  private notifyKeyRejected(): void {
    try {
      this.deps.onKeyRejected?.();
    } catch {
      // Deliberately ignored: nothing about the key or the error is logged.
    }
  }
}

/** A token count from the server as agent_runs accepts it: a non-negative integer, else 0. */
const Count = z
  .unknown()
  .transform((v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0));

/**
 * The reply fields that reach agent_runs, validated at the boundary so a bad server value
 * (empty model, negative or missing counts) can't make the insert fail.
 */
const RecordedFields = z
  .object({
    model: z.string().min(1).catch(CLAUDE_MODEL),
    usage: z
      .object({
        input_tokens: Count,
        output_tokens: Count,
        cache_read_input_tokens: Count,
        cache_creation_input_tokens: Count,
      })
      .catch({
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      }),
  })
  .catch({
    model: CLAUDE_MODEL,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  })
  .transform(({ model, usage }) => ({
    model,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
  }));

/** agent_runs.error for a row whose full form broke a constraint and was written minimal. */
const RECORD_ERROR_NAME = 'AgentRunRecordError';

function requestOptions(input: CallInput): { signal?: AbortSignal } {
  return input.signal === undefined ? {} : { signal: input.signal };
}

function knownStopReason(value: string | null | undefined): StopReason | null {
  return STOP_REASONS.find((reason) => reason === value) ?? null;
}

function textOf(message: BetaMessage): string {
  return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
}

/**
 * Turns a stop_reason other than end_turn / stop_sequence into its ClaudeError. The API can
 * send a value newer than the SDK's types; it is unexpected_stop, and the row records it as
 * error UnknownStopReason (its stop_reason column stays null, which the CHECK allows).
 */
function interpretStop(message: BetaMessage): Outcome<never> | undefined {
  const reason: string | null = message.stop_reason;
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return undefined;
    case 'refusal':
      return {
        ok: false,
        error: { kind: 'refusal', category: message.stop_details?.category ?? null },
        errorName: null,
      };
    case 'max_tokens':
      return {
        ok: false,
        error: { kind: 'max_tokens', partialText: textOf(message) },
        errorName: null,
      };
    case 'model_context_window_exceeded':
      return { ok: false, error: { kind: 'context_window' }, errorName: null };
    case 'tool_use':
    case 'pause_turn':
    case 'compaction':
      return { ok: false, error: { kind: 'unexpected_stop', stopReason: reason }, errorName: null };
    case null:
      return {
        ok: false,
        error: { kind: 'unexpected_stop', stopReason: null },
        errorName: 'MissingStopReason',
      };
    default:
      return {
        ok: false,
        error: { kind: 'unexpected_stop', stopReason: reason },
        errorName: 'UnknownStopReason',
      };
  }
}

function parseStructured<S extends z.ZodType>(
  message: BetaMessage,
  schema: S,
): Outcome<z.infer<S>> {
  const failed: Outcome<never> = {
    ok: false,
    error: { kind: 'parse' },
    errorName: PARSE_ERROR_NAME,
  };
  let json: unknown;
  try {
    json = JSON.parse(textOf(message));
  } catch {
    return failed;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? { ok: true, value: parsed.data } : failed;
}
