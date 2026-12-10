import { contextBridge, ipcRenderer } from 'electron';
import type {
  ApocoBridge,
  HealthReport,
  KeyRemoveResult,
  KeySetResult,
  KeyStatus,
  KeyTestResult,
  channels,
} from '../shared/ipc.js';
import type {
  OpenQuestion,
  SessionBridge,
  SessionDraftResult,
  SessionView,
  sessionChannels,
} from '../shared/sessionIpc.js';

// Sandboxed preloads can only require 'electron', so channel names are type-checked, not imported.
const HEALTH: (typeof channels)['health'] = 'app:health';
const KEY_STATUS: (typeof channels)['keyStatus'] = 'key:status';
const KEY_SET: (typeof channels)['keySet'] = 'key:set';
const KEY_TEST: (typeof channels)['keyTest'] = 'key:test';
const KEY_REMOVE: (typeof channels)['keyRemove'] = 'key:remove';

const SESSION_CREATE: (typeof sessionChannels)['create'] = 'session:create';
const SESSION_DRAFT: (typeof sessionChannels)['draft'] = 'session:draft';
const SESSION_DRAFT_NOW: (typeof sessionChannels)['draftNow'] = 'session:draft-now';
const QUERY_SESSION: (typeof sessionChannels)['get'] = 'query:session';
const QUERY_QUESTIONS: (typeof sessionChannels)['questions'] = 'query:questions';

const sessions: SessionBridge = {
  createSession: (request) => ipcRenderer.invoke(SESSION_CREATE, request) as Promise<SessionView>,
  saveDraft: (request) => ipcRenderer.invoke(SESSION_DRAFT, request) as Promise<SessionDraftResult>,
  saveDraftNow: (request) => ipcRenderer.sendSync(SESSION_DRAFT_NOW, request) as SessionDraftResult,
  getSession: (id) => ipcRenderer.invoke(QUERY_SESSION, id) as Promise<SessionView | null>,
  openQuestions: () => ipcRenderer.invoke(QUERY_QUESTIONS) as Promise<OpenQuestion[]>,
};

const bridge: ApocoBridge = {
  health: () => ipcRenderer.invoke(HEALTH) as Promise<HealthReport>,
  keyStatus: () => ipcRenderer.invoke(KEY_STATUS) as Promise<KeyStatus>,
  setKey: (key) => ipcRenderer.invoke(KEY_SET, key) as Promise<KeySetResult>,
  testKey: () => ipcRenderer.invoke(KEY_TEST) as Promise<KeyTestResult>,
  removeKey: () => ipcRenderer.invoke(KEY_REMOVE) as Promise<KeyRemoveResult>,
  ...sessions,
};

contextBridge.exposeInMainWorld('apoco', bridge);
