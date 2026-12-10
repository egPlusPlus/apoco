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

export interface NotesStore {
  view(): NotesView;
  choose(path: string): Promise<NotesPickResult>;
}

export interface NotesIpcDeps {
  readonly store: NotesStore;
  /** Shows main's native folder dialog; undefined when it is closed without a choice. */
  readonly pickFolder: () => Promise<string | undefined>;
  /** Spans for the two channels. Optional so channel tests can run without tracing. */
  readonly tracer?: Tracer;
}

/** No arguments, or one undefined (what invoke(channel) sends). */
const NO_ARGS = z.tuple([z.undefined().optional()]);

/**
 * notes:folder:pick and query:notes, each behind registerIpc's guard (src/main/ipcGuard.ts).
 * The window never names a folder; the path comes from main's own dialog, so the window can't
 * make main read an arbitrary folder. Spans hold counts and the outcome, never a path.
 * registerIpc calls this; nothing else does.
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

  guarded(ipc, notesChannels.get, {
    args: NO_ARGS,
    result: NotesViewSchema,
    ...trace('query.notes'),
    run: (span) => {
      const view = deps.store.view();
      span?.setAttributes({ 'notes.files': view.total, 'notes.listed': view.files.length });
      return view;
    },
  });
}
