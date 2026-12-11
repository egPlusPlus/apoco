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
import { guarded, guardedSync, type IpcLike } from '../ipcGuard.js';
import type { IpcFeature } from '../ipcHandlers.js';
import { appDrafts, type DraftRevisions } from './draftRevisions.js';
import { createAskSession, getSession, listOpenQuestions, saveDraft } from './sessionStore.js';

export type {
  IpcLike as IpcRegistrar,
  IpcListener,
  IpcSyncEvent,
  IpcSyncListener,
} from '../ipcGuard.js';

export interface SessionIpcDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  /** Shared with TurnRunner, which bumps a session's revision when a 401 restores its draft. */
  readonly drafts: DraftRevisions;
}

/**
 * The session channels, each behind registerIpc's guard (src/main/ipcGuard.ts) and in a span
 * that holds ids and sizes, never text. registerIpc calls this, through ipcFeature; nothing else
 * does.
 */
export function registerSessionIpc(ipc: IpcLike, deps: SessionIpcDeps): void {
  const { db, tracer } = deps;
  const { drafts } = deps;
  const trace = (span: string) => ({ tracer, span });

  guarded(ipc, sessionChannels.create, {
    args: z.tuple([SessionCreateRequestSchema]),
    result: SessionViewSchema,
    trace: trace('session.create'),
    run: (span, request) => {
      const view = createAskSession(db, request.originText);
      span?.setAttributes({
        'session.kind': view.kind,
        'session.id': view.id,
        'session.origin_chars': view.originText.length,
      });
      return view;
    },
  });

  const draft = (span: Span | undefined, request: SessionDraftRequest): SessionDraftResult => {
    if (drafts.superseded(request.sessionId, request.rev)) {
      span?.setAttributes({
        'session.id': request.sessionId,
        'session.draft_chars': request.draft.length,
        'session.draft_saved': false,
        'session.draft_superseded': true,
      });
      return { saved: false, superseded: true };
    }
    const saved = saveDraft(db, request.sessionId, request.draft);
    span?.setAttributes({
      'session.id': request.sessionId,
      'session.draft_chars': request.draft.length,
      'session.draft_saved': saved,
    });
    return { saved };
  };
  const draftArgs = z.tuple([SessionDraftRequestSchema]);
  guarded(ipc, sessionChannels.draft, {
    args: draftArgs,
    result: SessionDraftResultSchema,
    trace: trace('session.draft'),
    run: draft,
  });
  guardedSync(ipc, sessionChannels.draftNow, {
    args: draftArgs,
    result: SessionDraftResultSchema,
    refused: { saved: false },
    trace: trace('session.draft_now'),
    run: draft,
  });

  guarded(ipc, sessionChannels.get, {
    args: z.tuple([UlidSchema]),
    result: SessionGetResultSchema,
    trace: trace('query.session'),
    run: (span, sessionId) => {
      const view = getSession(db, sessionId);
      span?.setAttributes({ 'session.id': sessionId, 'session.found': view !== null });
      const rev = drafts.current(sessionId);
      return view === null || rev === 0 ? view : { ...view, draftRev: rev };
    },
  });

  guarded(ipc, sessionChannels.questions, {
    args: z.tuple([]),
    result: OpenQuestionsResultSchema,
    trace: trace('query.questions'),
    run: (span) => {
      const rows = listOpenQuestions(db);
      span?.setAttribute('session.count', rows.length);
      return rows;
    },
  });
}

declare module '../ipcHandlers.js' {
  interface IpcDeps {
    readonly sessions: SessionIpcDeps;
  }
}

/** The sessions feature: its drafts' revisions (shared with turns) and its handlers. */
export const ipcFeature: IpcFeature<'sessions'> = {
  open: (app) => ({
    deps: { sessions: { db: app.db, tracer: app.tracer, drafts: appDrafts(app) } },
  }),
  register: (ipc, deps) => {
    registerSessionIpc(ipc, deps.sessions);
  },
};
