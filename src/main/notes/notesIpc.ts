import type { Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import {
  notesChannels,
  NotesPickResultSchema,
  NotesViewSchema,
  type NotesPickResult,
  type NotesView,
} from '../../shared/notesIpc.js';
import { guarded, type IpcLike } from '../ipcGuard.js';
import type { IpcFeature } from '../ipcHandlers.js';

export interface NotesStore {
  view(): NotesView;
  choose(path: string): Promise<NotesPickResult>;
}

export interface NotesIpcDeps {
  readonly store: NotesStore;
  /** Shows main's native folder dialog; undefined when it is closed without a choice. */
  readonly pickFolder: () => Promise<string | undefined>;
  /** For notes:folder:pick's span. Optional so channel tests can run without tracing. */
  readonly tracer?: Tracer;
}

/** No arguments, or one undefined (what invoke(channel) sends). */
const NO_ARGS = z.tuple([z.undefined().optional()]);

/**
 * notes:folder:pick and query:notes, each behind registerIpc's guard (src/main/ipcGuard.ts).
 * The window never names a folder; the path comes from main's own dialog, so the window can't
 * make main read an arbitrary folder. The pick's span holds its outcome, never a path.
 * registerIpc calls this, through ipcFeature; nothing else does.
 */
export function registerNotesIpc(ipc: IpcLike, deps: NotesIpcDeps): void {
  const trace = (span: string) =>
    deps.tracer === undefined ? {} : { trace: { tracer: deps.tracer, span } };

  guarded(ipc, notesChannels.pick, {
    args: NO_ARGS,
    result: NotesPickResultSchema,
    refused: { ok: false, error: 'malformed' },
    ...trace('notes.pick'),
    run: async (span) => {
      const path = await deps.pickFolder();
      const result: NotesPickResult =
        path === undefined ? { ok: false, error: 'canceled' } : await deps.store.choose(path);
      span?.setAttribute('notes.pick_result', result.ok ? 'ok' : result.error);
      return result;
    },
  });

  // No span: the Notes screen polls this every second while it is open, and a read of rows
  // already recorded is not an action. The passes that change them are spans (notes.sync).
  guarded(ipc, notesChannels.get, {
    args: NO_ARGS,
    result: NotesViewSchema,
    run: () => deps.store.view(),
  });
}

declare module '../ipcHandlers.js' {
  interface IpcDeps {
    readonly notes: NotesIpcDeps;
  }
}

/** The notes feature's handlers, found and registered by registerIpc. */
export const ipcFeature: IpcFeature = {
  register: (ipc, deps) => {
    registerNotesIpc(ipc, deps.notes);
  },
};
