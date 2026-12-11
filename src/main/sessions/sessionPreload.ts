import type { IpcRenderer } from 'electron';
import type { ApocoBridge } from '../../shared/ipc.js';
import type {
  OpenQuestion,
  SessionDraftResult,
  SessionView,
  sessionChannels,
} from '../../shared/sessionIpc.js';

// Bundled into the sandboxed preload, so it imports types only: channel names are type-checked.
const SESSION_CREATE: (typeof sessionChannels)['create'] = 'session:create';
const SESSION_DRAFT: (typeof sessionChannels)['draft'] = 'session:draft';
const SESSION_DRAFT_NOW: (typeof sessionChannels)['draftNow'] = 'session:draft-now';
const QUERY_SESSION: (typeof sessionChannels)['get'] = 'query:session';
const QUERY_QUESTIONS: (typeof sessionChannels)['questions'] = 'query:questions';

/** The session part of window.apoco. */
export const ipcPreload = (
  ipc: IpcRenderer,
): Pick<
  ApocoBridge,
  'createSession' | 'saveDraft' | 'saveDraftNow' | 'getSession' | 'openQuestions'
> => ({
  createSession: (request) => ipc.invoke(SESSION_CREATE, request) as Promise<SessionView>,
  saveDraft: (request) => ipc.invoke(SESSION_DRAFT, request) as Promise<SessionDraftResult>,
  saveDraftNow: (request) => ipc.sendSync(SESSION_DRAFT_NOW, request) as SessionDraftResult,
  getSession: (id) => ipc.invoke(QUERY_SESSION, id) as Promise<SessionView | null>,
  openQuestions: () => ipc.invoke(QUERY_QUESTIONS) as Promise<OpenQuestion[]>,
});
