import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { Span, Tracer } from '@opentelemetry/api';
import { ulid } from 'ulid';
import {
  TurnDeltaSchema,
  TurnDoneSchema,
  TurnErrorSchema,
  turnEvents,
  type ActiveTurn,
  type MessageView,
  type SessionRespondResult,
  type SessionSendRequest,
  type SessionSendResult,
  type TurnErrorKind,
  type Unsent,
} from '../../shared/sessionIpc.js';
import type { ClaudeClient } from '../claude/claudeClient.js';
import type { ClaudeError } from '../claude/errors.js';
import type { AttachmentStore } from '../attachments/attachmentStore.js';
import { currentPrompt } from '../claude/promptVersions.js';
import type { Db } from '../db/db.js';
import type { EventSink } from '../ipcEvents.js';
import type { Logger } from '../log/logger.js';
import { inSpan } from '../telemetry/tracing.js';
import type { DraftRevisions } from './draftRevisions.js';
import {
  addTutorMessage,
  addUserMessage,
  isOpen,
  lastRole,
  returnToDraft,
  tutorHistory,
} from './messageStore.js';
import { routeMessage, routeNote, type Route } from './router.js';

/** The tutor reply's cap, thinking included: the 64,000 a streamed call has always had. */
export const TUTOR_MAX_TOKENS = 64_000;
/**
 * The tutor's input cap (bug-022), as inputChars counts it. Text history isn't trimmed: this is
 * the API's 32 MB request limit (taken as 32 MiB, the larger reading), and inputChars never
 * exceeds the body's bytes, so it refuses only requests the API would refuse anyway.
 */
export const TUTOR_MAX_INPUT_CHARS = 32 * 1024 * 1024;

/**
 * The part of ClaudeClient a turn uses: the router's structured call, then the tutor's stream.
 * Tests pass a ClaudeClient on a fake transport.
 */
export type TutorClient = Pick<ClaudeClient, 'streamText' | 'structured'>;

export interface TurnDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  /** The client for the saved key, or undefined when there is no usable key. */
  client(): Promise<TutorClient | undefined>;
  /**
   * After a 401: whether it was for the key saved now (ClientHolder.rejection). Only then does
   * the message go back to the draft; a 401 for a key since replaced keeps it, like any error.
   */
  rejectedCurrentKey(client: TutorClient): Promise<boolean>;
  /** Draft revisions, shared with the session:draft handler (draftRevisions.ts). */
  readonly drafts: DraftRevisions;
  /** Where turn events go: every app window, each keeping its own session's (ipcEvents.ts). */
  readonly events: EventSink;
  readonly log: Pick<Logger, 'error'>;
  /** Where the images sent with messages are read from, each turn. */
  readonly attachments: Pick<AttachmentStore, 'imageBlock'>;
}

interface Turn {
  readonly turnId: string;
  readonly sessionId: string;
  readonly controller: AbortController;
  /** The reply so far, for a screen that reopens mid-stream. Never logged. */
  text: string;
  /** Deltas so far; the next one sent has this seq. */
  deltas: number;
  /** Stop was accepted: the stored reply is marked interrupted, whatever the call returned. */
  stopped: boolean;
  /** The call has returned and its reply is being stored: too late to stop. */
  settling: boolean;
  /** The message this turn answers, when the turn came from send(): a 401 returns it to the draft. */
  readonly sent:
    { readonly id: string; readonly text: string; readonly attachmentId?: string } | undefined;
}

/**
 * Runs tutor turns (architecture "A text turn"): store your message, stream the tutor's reply
 * as it arrives, store the reply with its content_json. One turn at a time per session. Stop
 * aborts the stream and keeps the partial reply, marked interrupted. Spans and logs hold ids,
 * counts and durations, never message text.
 */
export class TurnRunner {
  private readonly bySession = new Map<string, Turn>();
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: TurnDeps) {}

  /** Stores your message and starts the tutor's reply. Refuses, storing nothing, if it can't. */
  async send(
    request: Readonly<Omit<SessionSendRequest, 'text'>> & { readonly text: string },
    span?: Span,
  ): Promise<SessionSendResult> {
    const client = await this.deps.client();
    // Checked after the await and before the insert, with nothing in between, so two sends
    // can't both pass.
    const refused = this.refusal(request.sessionId, client);
    if (refused !== undefined || client === undefined) {
      span?.setAttribute('turn.refused', refused ?? 'no-key');
      return { ok: false, error: refused ?? 'no-key' };
    }
    const { db } = this.deps;
    const message = addUserMessage(
      db,
      request.sessionId,
      request.text,
      request.via,
      Date.now(),
      request.attachmentId,
    );
    if (message === null) return { ok: false, error: 'closed' };
    const turnId = this.start(request.sessionId, client, {
      id: message.id,
      text: message.text,
      ...(message.attachmentId !== undefined && { attachmentId: message.attachmentId }),
    });
    span?.setAttributes({ 'turn.id': turnId, 'message.id': message.id });
    return { ok: true, turnId, message };
  }

  /** The tutor answers the thread as it stands: the first turn of a session, or a retry. */
  async respond(sessionId: string, span?: Span): Promise<SessionRespondResult> {
    const client = await this.deps.client();
    const refused =
      this.refusal(sessionId, client) ??
      (lastRole(this.deps.db, sessionId) === 'user' ? undefined : 'answered');
    if (refused !== undefined || client === undefined) {
      span?.setAttribute('turn.refused', refused ?? 'no-key');
      return { ok: false, error: refused ?? 'no-key' };
    }
    const turnId = this.start(sessionId, client);
    span?.setAttribute('turn.id', turnId);
    return { ok: true, turnId };
  }

  /**
   * Aborts this session's streaming turn. True means its reply will be stored interrupted;
   * false when the turn isn't this session's current one or its reply is already being stored.
   */
  stop(sessionId: string, turnId: string): boolean {
    const turn = this.bySession.get(sessionId);
    if (turn?.turnId !== turnId || turn.settling) return false;
    turn.stopped = true;
    turn.controller.abort();
    return true;
  }

  /** Aborts every streaming turn (the key was removed, or the app quits). Partials are kept. */
  abortAll(): void {
    for (const turn of this.bySession.values()) this.stop(turn.sessionId, turn.turnId);
  }

  /** The turn streaming in this session, with its text so far. */
  active(sessionId: string): ActiveTurn | null {
    const turn = this.bySession.get(sessionId);
    return turn === undefined
      ? null
      : { turnId: turn.turnId, text: turn.text, deltas: turn.deltas };
  }

  /** Resolves once every turn started so far has stored its outcome (tests, quitting). */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
  }

  /**
   * After a 401 for the key saved now, the message this turn sent goes back to the session's
   * draft (key-04): the gate is about to cover the session, and the message was never answered.
   * Undefined, keeping the message like any failed turn, when the turn didn't send one (a first
   * reply: its message is the session's question), the 401 was for a key since replaced, or
   * the message can't be returned (no longer last, session closed, or the write failed).
   */
  private async unsend(turn: Turn, client: TutorClient): Promise<Unsent | undefined> {
    const { sent } = turn;
    if (sent === undefined) return undefined;
    let current: boolean;
    try {
      current = await this.deps.rejectedCurrentKey(client);
    } catch {
      current = false;
    }
    if (!current) return undefined;
    try {
      const draft = returnToDraft(this.deps.db, turn.sessionId, sent.id);
      if (draft === null) return undefined;
      const rev = this.deps.drafts.bump(turn.sessionId);
      const image = sent.attachmentId === undefined ? {} : { attachmentId: sent.attachmentId };
      return { messageId: sent.id, text: sent.text, draft, rev, ...image };
    } catch (error: unknown) {
      this.deps.log.error('turn.unsend_failed', {
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        error: error instanceof Error ? error.constructor.name : 'UnknownError',
      });
      return undefined;
    }
  }

  private refusal(
    sessionId: string,
    client: TutorClient | undefined,
  ): 'no-key' | 'busy' | 'closed' | undefined {
    if (!isOpen(this.deps.db, sessionId)) return 'closed';
    if (this.bySession.has(sessionId)) return 'busy';
    if (client === undefined) return 'no-key';
    return undefined;
  }

  private start(sessionId: string, client: TutorClient, sent?: Turn['sent']): string {
    const turn: Turn = {
      turnId: ulid(),
      sessionId,
      controller: new AbortController(),
      text: '',
      deltas: 0,
      stopped: false,
      settling: false,
      sent,
    };
    this.bySession.set(sessionId, turn);
    const done = this.run(turn, client).finally(() => {
      this.bySession.delete(sessionId);
      this.running.delete(done);
    });
    this.running.add(done);
    return turn.turnId;
  }

  /** Never rejects: a failure is logged by name and reported to the window as 'failed'. */
  private async run(turn: Turn, client: TutorClient): Promise<void> {
    const ids = { sessionId: turn.sessionId, turnId: turn.turnId };
    const started = performance.now();
    try {
      await inSpan(
        this.deps.tracer,
        'tutor.turn',
        async (span) => {
          const outcome = await this.stream(turn, client, span);
          span.setAttributes({
            'turn.outcome': outcome,
            'turn.reply_chars': turn.text.length,
            'turn.duration_ms': Math.round(performance.now() - started),
          });
        },
        { 'session.id': turn.sessionId, 'turn.id': turn.turnId },
      );
    } catch (error: unknown) {
      this.deps.log.error('turn.failed', {
        ...ids,
        error: error instanceof Error ? error.constructor.name : 'UnknownError',
      });
      this.deps.events.send(turnEvents.error, TurnErrorSchema.parse({ ...ids, kind: 'failed' }));
    }
  }

  private async stream(
    turn: Turn,
    client: TutorClient,
    span: Span,
  ): Promise<'done' | 'interrupted' | TurnErrorKind> {
    const { db, events } = this.deps;
    const ids = { sessionId: turn.sessionId, turnId: turn.turnId };

    // chat-03: the router picks how the tutor replies to the latest message.
    const decision = await routeMessage(
      { db, tracer: this.deps.tracer, client },
      turn.sessionId,
      turn.controller.signal,
    );
    if (decision.kind === 'failed') return this.fail(turn, client, span, decision.error);
    if (decision.kind === 'aborted' || turn.controller.signal.aborted) {
      // Stopped before the tutor was asked: an empty interrupted reply, like a Stop before any
      // text, so the thread shows the turn ended. No tutor call ran, so no run to point at.
      turn.settling = true;
      const message = addTutorMessage(db, {
        sessionId: turn.sessionId,
        text: '',
        content: null,
        interrupted: true,
        agentRunId: null,
      });
      events.send(turnEvents.done, TurnDoneSchema.parse({ ...ids, message }));
      return 'interrupted';
    }
    span.setAttribute('turn.route', decision.route);
    if (decision.kind === 'fallback') span.setAttribute('turn.route_fallback', decision.reason);

    const prompt = currentPrompt(db, 'tutor');
    const history = tutorHistory(db, turn.sessionId, (id) => this.deps.attachments.imageBlock(id));
    const messages = withRouteNote(history.messages, decision.route);
    span.setAttributes({
      'turn.history_messages': messages.length,
      'turn.history_images': history.imagesSent,
      'turn.history_images_omitted': history.imagesOmitted,
      'prompt.version': prompt.version,
    });

    const result = await client.streamText(
      { agent: 'tutor', promptVersion: prompt.version, sessionId: turn.sessionId },
      {
        system: prompt.text,
        messages,
        maxTokens: TUTOR_MAX_TOKENS,
        maxInputChars: TUTOR_MAX_INPUT_CHARS,
        signal: turn.controller.signal,
      },
      (text) => {
        const seq = turn.deltas;
        turn.text += text;
        turn.deltas += 1;
        events.send(turnEvents.delta, TurnDeltaSchema.parse({ ...ids, seq, text }));
      },
    );
    turn.settling = true;
    span.setAttribute('turn.deltas', turn.deltas);

    let message: MessageView;
    if (result.ok) {
      // A stop that landed after the last delta but before the call returned still counts:
      // the window was told stopped: true, so the reply is marked interrupted.
      turn.text = result.value.text;
      message = addTutorMessage(db, {
        sessionId: turn.sessionId,
        text: result.value.text,
        content: result.value.content,
        interrupted: turn.stopped,
        agentRunId: result.runId,
      });
    } else if (result.error.kind === 'aborted') {
      // Keep what arrived. Its thinking (if any) has no signature yet and can't be replayed,
      // so the partial is stored as the text it showed, and not at all when that text is blank:
      // the API refuses a whitespace-only text block.
      message = addTutorMessage(db, {
        sessionId: turn.sessionId,
        text: turn.text,
        content: turn.text.trim() === '' ? null : [{ type: 'text', text: turn.text }],
        interrupted: true,
        agentRunId: result.runId,
      });
    } else {
      return this.fail(turn, client, span, result.error);
    }
    events.send(turnEvents.done, TurnDoneSchema.parse({ ...ids, message }));
    return message.interrupted ? 'interrupted' : 'done';
  }

  /**
   * A router or tutor call failed: the window is told why, and after a 401 for the saved key
   * the message goes back to the draft. Your message stays otherwise; no reply is stored.
   */
  private async fail(
    turn: Turn,
    client: TutorClient,
    span: Span,
    error: ClaudeError | { readonly kind: 'unrecorded' },
  ): Promise<TurnErrorKind> {
    const ids = { sessionId: turn.sessionId, turnId: turn.turnId };
    const failure = turnError(error);
    span.setAttribute('turn.error_kind', failure.kind);
    const unsent = error.kind === 'auth' ? await this.unsend(turn, client) : undefined;
    if (failure.kind === 'auth') span.setAttribute('turn.unsent_restored', unsent !== undefined);
    this.deps.events.send(
      turnEvents.error,
      TurnErrorSchema.parse({ ...ids, ...failure, ...(unsent === undefined ? {} : { unsent }) }),
    );
    return failure.kind;
  }
}

/**
 * The thread with the route's note as a last text block of the learner's newest message, after
 * what they sent (architecture: per-turn context goes after your message, so the cached prefix
 * holds). Only this request carries it: it is never stored, so later turns don't replay it.
 */
function withRouteNote(messages: BetaMessageParam[], route: Route): BetaMessageParam[] {
  const last = messages.at(-1);
  const note = { type: 'text' as const, text: routeNote(route) };
  if (last?.role !== 'user') return [...messages, { role: 'user', content: [note] }];
  const content =
    typeof last.content === 'string'
      ? [{ type: 'text' as const, text: last.content }]
      : last.content;
  return [...messages.slice(0, -1), { role: 'user', content: [...content, note] }];
}

/** What the window is told about a failed call: a kind it can word, and when to retry. */
export function turnError(error: ClaudeError | { readonly kind: 'unrecorded' }): {
  kind: TurnErrorKind;
  retryAfter?: number;
} {
  switch (error.kind) {
    case 'auth':
    case 'permission':
    case 'overloaded':
    case 'connection':
    case 'refusal':
      return { kind: error.kind };
    case 'rate_limit':
      return error.retryAfterSeconds === undefined
        ? { kind: 'rate_limit' }
        : { kind: 'rate_limit', retryAfter: error.retryAfterSeconds };
    case 'context_window':
      return { kind: 'too_long' };
    // input_too_large: today's 413 for a request over the API's limit was invalid_request, and
    // it keeps the same message.
    case 'max_tokens':
    case 'unexpected_stop':
    case 'parse':
    case 'aborted':
    case 'invalid_request':
    case 'input_too_large':
    case 'invalid_limits':
    case 'unknown':
    case 'unrecorded':
      return { kind: 'failed' };
  }
}
