import type { Span, Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import {
  OpenQuestionsResultSchema,
  SessionCreateRequestSchema,
  SessionDraftRequestSchema,
  SessionDraftResultSchema,
  SessionGetResultSchema,
  SessionViewSchema,
  UlidSchema,
  sessionChannels,
  type SessionDraftRequest,
  type SessionDraftResult,
} from '../../shared/sessionIpc.js';
import type { Db } from '../db/db.js';
import { isAppSender } from '../ipcSender.js';
import { inSpan } from '../telemetry/tracing.js';
import { createAskSession, getSession, listOpenQuestions, saveDraft } from './sessionStore.js';

/** The slice of an IpcMainInvokeEvent the guard reads. */
export interface IpcSenderEvent {
  readonly senderFrame?: { readonly url: string } | null;
}
export type IpcListener = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;
/** An IpcMainEvent from sendSync: the reply is whatever returnValue holds when it returns. */
export interface IpcSyncEvent extends IpcSenderEvent {
  returnValue: unknown;
}
export type IpcSyncListener = (event: IpcSyncEvent, ...args: unknown[]) => void;
/** ipcMain satisfies this; tests pass a fake. */
export interface IpcRegistrar {
  handle(channel: string, listener: IpcListener): void;
  on(channel: string, listener: IpcSyncListener): unknown;
}

export interface SessionIpcDeps {
  readonly db: Db;
  readonly tracer: Tracer;
}

/**
 * Registers one invoke channel: the sender must be the app window, the arguments must be
 * exactly the schema's tuple, and the result is parsed before it crosses IPC. Each call is a
 * span; errors carry fixed messages, never payload text.
 */
function guarded<A extends unknown[], R>(
  ipc: IpcRegistrar,
  deps: SessionIpcDeps,
  channel: string,
  spanName: string,
  args: z.ZodType<A>,
  result: z.ZodType<R>,
  fn: (span: Span, ...parsed: A) => R,
): void {
  ipc.handle(channel, (event, ...raw) =>
    inSpan(
      deps.tracer,
      spanName,
      (span) => {
        if (!isAppSender(event.senderFrame?.url)) throw new Error('unknown sender');
        const parsed = args.safeParse(raw);
        if (!parsed.success) throw new Error('malformed payload');
        return result.parse(fn(span, ...parsed.data));
      },
      { 'ipc.channel': channel },
    ),
  );
}

/**
 * The sendSync form of guarded(). The renderer is blocked until it returns, so it always
 * answers: `refused` unless the sender, the arguments and the work all check out. fn runs
 * synchronously inside the span, before the listener returns.
 *
 * Electron sends the reply on the first assignment to returnValue, so it is assigned once,
 * after the work, never as an early default.
 */
function guardedSync<A extends unknown[], R>(
  ipc: IpcRegistrar,
  deps: SessionIpcDeps,
  channel: string,
  spanName: string,
  args: z.ZodType<A>,
  result: z.ZodType<R>,
  refused: R,
  fn: (span: Span, ...parsed: A) => R,
): void {
  ipc.on(channel, (event, ...raw) => {
    let reply = refused;
    inSpan(
      deps.tracer,
      spanName,
      (span) => {
        if (!isAppSender(event.senderFrame?.url)) throw new Error('unknown sender');
        const parsed = args.safeParse(raw);
        if (!parsed.success) throw new Error('malformed payload');
        reply = result.parse(fn(span, ...parsed.data));
      },
      { 'ipc.channel': channel },
    ).catch(() => undefined);
    event.returnValue = reply;
  });
}

export function registerSessionIpc(ipc: IpcRegistrar, deps: SessionIpcDeps): void {
  const { db } = deps;

  guarded(
    ipc,
    deps,
    sessionChannels.create,
    'session.create',
    z.tuple([SessionCreateRequestSchema]),
    SessionViewSchema,
    (span, request) => {
      const view = createAskSession(db, request.originText);
      span.setAttributes({
        'session.kind': view.kind,
        'session.id': view.id,
        'session.origin_chars': view.originText.length,
      });
      return view;
    },
  );

  const draft = (span: Span, request: SessionDraftRequest): SessionDraftResult => {
    const saved = saveDraft(db, request.sessionId, request.draft);
    span.setAttributes({
      'session.id': request.sessionId,
      'session.draft_chars': request.draft.length,
      'session.draft_saved': saved,
    });
    return { saved };
  };
  const draftArgs = z.tuple([SessionDraftRequestSchema]);
  guarded(
    ipc,
    deps,
    sessionChannels.draft,
    'session.draft',
    draftArgs,
    SessionDraftResultSchema,
    draft,
  );
  guardedSync(
    ipc,
    deps,
    sessionChannels.draftNow,
    'session.draft_now',
    draftArgs,
    SessionDraftResultSchema,
    { saved: false },
    draft,
  );

  guarded(
    ipc,
    deps,
    sessionChannels.get,
    'query.session',
    z.tuple([UlidSchema]),
    SessionGetResultSchema,
    (span, sessionId) => {
      const view = getSession(db, sessionId);
      span.setAttributes({ 'session.id': sessionId, 'session.found': view !== null });
      return view;
    },
  );

  guarded(
    ipc,
    deps,
    sessionChannels.questions,
    'query.questions',
    z.tuple([]),
    OpenQuestionsResultSchema,
    (span) => {
      const rows = listOpenQuestions(db);
      span.setAttribute('session.count', rows.length);
      return rows;
    },
  );
}
