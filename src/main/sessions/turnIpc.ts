import type { Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import {
  SessionRespondRequestSchema,
  SessionRespondResultSchema,
  SessionSendRequestSchema,
  SessionSendResultSchema,
  SessionStopRequestSchema,
  SessionStopResultSchema,
  SessionThreadResultSchema,
  UlidSchema,
  turnChannels,
} from '../../shared/sessionIpc.js';
import type { Db } from '../db/db.js';
import { appAttachments } from '../attachments/attachmentStore.js';
import { guarded, type IpcLike } from '../ipcGuard.js';
import type { IpcFeature } from '../ipcHandlers.js';
import { appDrafts } from './draftRevisions.js';
import { listMessages, sessionExists } from './messageStore.js';
import { TurnRunner } from './turns.js';

export interface TurnIpcDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  readonly turns: Pick<TurnRunner, 'send' | 'respond' | 'stop' | 'active'>;
}

/**
 * The turn channels, each behind registerIpc's guard and in a span holding ids and sizes,
 * never text. A turn's events go out through TurnRunner's sink (every app window).
 */
export function registerTurnIpc(ipc: IpcLike, deps: TurnIpcDeps): void {
  const { db, tracer, turns } = deps;
  const trace = (span: string) => ({ tracer, span });

  guarded(ipc, turnChannels.send, {
    args: z.tuple([SessionSendRequestSchema]),
    result: SessionSendResultSchema,
    trace: trace('session.send'),
    run: async (span, request) => {
      span?.setAttributes({
        'session.id': request.sessionId,
        'message.chars': request.text.length,
        'message.via': request.via,
        ...(request.attachmentId && { 'message.attachment_id': request.attachmentId }),
      });
      return turns.send(request, span);
    },
  });

  guarded(ipc, turnChannels.respond, {
    args: z.tuple([SessionRespondRequestSchema]),
    result: SessionRespondResultSchema,
    trace: trace('session.respond'),
    run: async (span, request) => {
      span?.setAttribute('session.id', request.sessionId);
      return turns.respond(request.sessionId, span);
    },
  });

  guarded(ipc, turnChannels.stop, {
    args: z.tuple([SessionStopRequestSchema]),
    result: SessionStopResultSchema,
    trace: trace('session.stop'),
    run: (span, request) => {
      const stopped = turns.stop(request.sessionId, request.turnId);
      span?.setAttributes({
        'session.id': request.sessionId,
        'turn.id': request.turnId,
        'turn.stopped': stopped,
      });
      return { stopped };
    },
  });

  guarded(ipc, turnChannels.thread, {
    args: z.tuple([UlidSchema]),
    result: SessionThreadResultSchema,
    trace: trace('query.thread'),
    run: (span, sessionId) => {
      const exists = sessionExists(db, sessionId);
      span?.setAttributes({ 'session.id': sessionId, 'session.found': exists });
      if (!exists) return null;
      const messages = listMessages(db, sessionId);
      span?.setAttribute('session.messages', messages.length);
      return { messages, turn: turns.active(sessionId) };
    },
  });
}

declare module '../ipcHandlers.js' {
  interface IpcDeps {
    readonly turns: TurnIpcDeps['turns'];
  }
}

/**
 * The turns feature: its TurnRunner, and its handlers (which read sessions' db and tracer).
 * Removing the key aborts every turn in flight; quitting aborts them too, then waits for each to
 * store its partial reply, agent_runs row and span before the database closes.
 */
export const ipcFeature: IpcFeature<'turns'> = {
  open: (app) => {
    const turns = new TurnRunner({
      db: app.db,
      attachments: appAttachments(app),
      tracer: app.tracer,
      client: () => app.claude.get(),
      rejectedCurrentKey: (client) => app.claude.rejection(client),
      drafts: appDrafts(app),
      events: app.events,
      log: app.log,
    });
    app.onKeyForgotten(() => {
      turns.abortAll();
    });
    return {
      deps: { turns },
      // Waits first when quitting: a reply the learner is watching is stored before notes'.
      closeOrder: 0,
      close: async () => {
        turns.abortAll();
        await turns.settled();
      },
    };
  },
  register: (ipc, deps) => {
    registerTurnIpc(ipc, { ...deps.sessions, turns: deps.turns });
  },
};
