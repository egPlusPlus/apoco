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
/** ipcMain satisfies this; tests pass a fake. */
export interface IpcRegistrar {
  handle(channel: string, listener: IpcListener): void;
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

  guarded(
    ipc,
    deps,
    sessionChannels.draft,
    'session.draft',
    z.tuple([SessionDraftRequestSchema]),
    SessionDraftResultSchema,
    (span, request) => {
      const saved = saveDraft(db, request.sessionId, request.draft);
      span.setAttributes({
        'session.id': request.sessionId,
        'session.draft_chars': request.draft.length,
        'session.draft_saved': saved,
      });
      return { saved };
    },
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
