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
} from '../../shared/sessionIpc.js';
import type { CallInput, CallMeta, ClaudeResult, StreamedText } from '../claude/claudeClient.js';
import { TUTOR_SYSTEM } from '../claude/agents.js';
import type { ClaudeError } from '../claude/errors.js';
import { promptVersion } from '../claude/promptVersions.js';
import type { Db } from '../db/db.js';
import type { EventSink } from '../ipcGuard.js';
import type { Logger } from '../log/logger.js';
import { inSpan } from '../telemetry/tracing.js';
import { addTutorMessage, addUserMessage, isOpen, lastRole, tutorHistory } from './messageStore.js';

/** The part of ClaudeClient a turn uses. Tests pass a ClaudeClient on a fake transport. */
export interface TutorClient {
  streamText(
    meta: CallMeta,
    input: CallInput,
    onText: (delta: string) => void,
  ): Promise<ClaudeResult<StreamedText>>;
}

export interface TurnDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  /** The client for the saved key, or undefined when there is no usable key. */
  client(): Promise<TutorClient | undefined>;
  readonly log: Pick<Logger, 'error'>;
}

interface Turn {
  readonly turnId: string;
  readonly sessionId: string;
  readonly controller: AbortController;
  /** The reply so far, for a screen that reopens mid-stream. Never logged. */
  text: string;
}

/**
 * Runs tutor turns (architecture "A text turn"): store your message, stream the tutor's reply
 * to the asking window as it arrives, store the reply with its content_json. One turn at a
 * time per session. Stop aborts the stream and keeps the partial reply, marked interrupted.
 * Spans and logs hold ids, counts and durations, never message text.
 */
export class TurnRunner {
  private readonly bySession = new Map<string, Turn>();
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: TurnDeps) {}

  /** Stores your message and starts the tutor's reply. Refuses, storing nothing, if it can't. */
  async send(
    request: Readonly<Omit<SessionSendRequest, 'text'>> & { readonly text: string },
    sink: EventSink,
    span?: Span,
  ): Promise<SessionSendResult> {
    const client = await this.deps.client();
    // Checked after the await and before the insert, with nothing in between, so two sends
    // can't both pass.
    const refused = this.refusal(request.sessionId, client);
    if (refused !== undefined) {
      span?.setAttribute('turn.refused', refused);
      return { ok: false, error: refused };
    }
    const message = addUserMessage(this.deps.db, request.sessionId, request.text, request.via);
    if (message === null || client === undefined) return { ok: false, error: 'closed' };
    const turnId = this.start(request.sessionId, client, sink);
    span?.setAttributes({ 'turn.id': turnId, 'message.id': message.id });
    return { ok: true, turnId, message };
  }

  /** The tutor answers the thread as it stands: the first turn of a session, or a retry. */
  async respond(sessionId: string, sink: EventSink, span?: Span): Promise<SessionRespondResult> {
    const client = await this.deps.client();
    const refused =
      this.refusal(sessionId, client) ??
      (lastRole(this.deps.db, sessionId) === 'user' ? undefined : 'answered');
    if (refused !== undefined || client === undefined) {
      span?.setAttribute('turn.refused', refused ?? 'no-key');
      return { ok: false, error: refused ?? 'no-key' };
    }
    const turnId = this.start(sessionId, client, sink);
    span?.setAttribute('turn.id', turnId);
    return { ok: true, turnId };
  }

  /** Aborts a streaming turn. Its partial reply is stored, marked interrupted. */
  stop(turnId: string): boolean {
    for (const turn of this.bySession.values()) {
      if (turn.turnId === turnId) {
        turn.controller.abort();
        return true;
      }
    }
    return false;
  }

  /** Aborts every streaming turn, as when the key is removed. Partials are kept as on Stop. */
  abortAll(): void {
    for (const turn of this.bySession.values()) turn.controller.abort();
  }

  /** The turn streaming in this session, with its text so far. */
  active(sessionId: string): ActiveTurn | null {
    const turn = this.bySession.get(sessionId);
    return turn === undefined ? null : { turnId: turn.turnId, text: turn.text };
  }

  /** Resolves once every turn started so far has stored its outcome (tests, quitting). */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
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

  private start(sessionId: string, client: TutorClient, sink: EventSink): string {
    const turn: Turn = { turnId: ulid(), sessionId, controller: new AbortController(), text: '' };
    this.bySession.set(sessionId, turn);
    const done = this.run(turn, client, sink).finally(() => {
      this.bySession.delete(sessionId);
      this.running.delete(done);
    });
    this.running.add(done);
    return turn.turnId;
  }

  /** Never rejects: a failure is logged by name and reported to the window as 'failed'. */
  private async run(turn: Turn, client: TutorClient, sink: EventSink): Promise<void> {
    const ids = { sessionId: turn.sessionId, turnId: turn.turnId };
    const started = performance.now();
    try {
      await inSpan(
        this.deps.tracer,
        'tutor.turn',
        async (span) => {
          const outcome = await this.stream(turn, client, sink, span);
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
      sink.send(turnEvents.error, TurnErrorSchema.parse({ ...ids, kind: 'failed' }));
    }
  }

  private async stream(
    turn: Turn,
    client: TutorClient,
    sink: EventSink,
    span: Span,
  ): Promise<'done' | 'interrupted' | TurnErrorKind> {
    const { db } = this.deps;
    const ids = { sessionId: turn.sessionId, turnId: turn.turnId };
    const version = promptVersion(db, 'tutor', TUTOR_SYSTEM);
    const messages = tutorHistory(db, turn.sessionId);
    span.setAttributes({ 'turn.history_messages': messages.length, 'prompt.version': version });

    let deltas = 0;
    const result = await client.streamText(
      { agent: 'tutor', promptVersion: version, sessionId: turn.sessionId },
      { system: TUTOR_SYSTEM, messages, signal: turn.controller.signal },
      (text) => {
        turn.text += text;
        deltas += 1;
        sink.send(turnEvents.delta, TurnDeltaSchema.parse({ ...ids, text }));
      },
    );
    span.setAttribute('turn.deltas', deltas);

    let message: MessageView;
    if (result.ok) {
      turn.text = result.value.text;
      message = addTutorMessage(db, {
        sessionId: turn.sessionId,
        text: result.value.text,
        content: result.value.content,
        interrupted: false,
        agentRunId: result.runId,
      });
    } else if (result.error.kind === 'aborted') {
      // Stop: keep what arrived. Its thinking (if any) has no signature yet and can't be
      // replayed, so the partial is stored as the text it showed.
      message = addTutorMessage(db, {
        sessionId: turn.sessionId,
        text: turn.text,
        content: turn.text === '' ? null : [{ type: 'text', text: turn.text }],
        interrupted: true,
        agentRunId: result.runId,
      });
    } else {
      const failure = turnError(result.error);
      span.setAttribute('turn.error_kind', failure.kind);
      sink.send(turnEvents.error, TurnErrorSchema.parse({ ...ids, ...failure }));
      return failure.kind;
    }
    sink.send(turnEvents.done, TurnDoneSchema.parse({ ...ids, message }));
    return message.interrupted ? 'interrupted' : 'done';
  }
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
    case 'max_tokens':
    case 'unexpected_stop':
    case 'parse':
    case 'aborted':
    case 'invalid_request':
    case 'unknown':
    case 'unrecorded':
      return { kind: 'failed' };
  }
}
