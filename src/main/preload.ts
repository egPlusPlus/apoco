import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  ApocoBridge,
  HealthReport,
  KeyRemoveResult,
  KeySetResult,
  KeyStatus,
  VoicePickResult,
  VoiceStatus,
  KeyTestResult,
  channels,
  keyEvents,
} from '../shared/ipc.js';
import type {
  OpenQuestion,
  SessionBridge,
  SessionDraftResult,
  SessionRespondResult,
  SessionSendResult,
  SessionStopResult,
  SessionThread,
  SessionView,
  TurnBridge,
  TurnEventType,
  sessionChannels,
  turnChannels,
  turnEvents,
} from '../shared/sessionIpc.js';
import type { NotesBridge, NotesPickResult, NotesView, notesChannels } from '../shared/notesIpc.js';
import type { UsageMonth, usageChannels } from '../shared/usageIpc.js';
import type {
  AttachmentAddResult,
  AttachmentBridge,
  attachmentChannels,
} from '../shared/attachmentIpc.js';
import type {
  AgentsBridge,
  AgentView,
  BuilderMode,
  PromptSaveResult,
  agentsChannels,
} from '../shared/agentsIpc.js';
import type {
  ListenBridge,
  ListenResult,
  ListenStartResult,
  VoicePrefs,
  listenChannels,
  voicePrefsChannels,
} from '../shared/listenIpc.js';

// Sandboxed preloads can only require 'electron', so channel names are type-checked, not imported.
const HEALTH: (typeof channels)['health'] = 'app:health';
const KEY_STATUS: (typeof channels)['keyStatus'] = 'key:status';
const KEY_SET: (typeof channels)['keySet'] = 'key:set';
const VOICE_STATUS: (typeof channels)['voiceStatus'] = 'voice:status';
const VOICE_PICK: (typeof channels)['voicePick'] = 'voice:model:pick';
const KEY_TEST: (typeof channels)['keyTest'] = 'key:test';
const KEY_REMOVE: (typeof channels)['keyRemove'] = 'key:remove';
const KEY_CHANGED: (typeof keyEvents)['status'] = 'key:changed';

const SESSION_CREATE: (typeof sessionChannels)['create'] = 'session:create';
const SESSION_DRAFT: (typeof sessionChannels)['draft'] = 'session:draft';
const SESSION_DRAFT_NOW: (typeof sessionChannels)['draftNow'] = 'session:draft-now';
const QUERY_SESSION: (typeof sessionChannels)['get'] = 'query:session';
const QUERY_QUESTIONS: (typeof sessionChannels)['questions'] = 'query:questions';
const QUERY_USAGE: (typeof usageChannels)['month'] = 'query:usage';

const NOTES_PICK: (typeof notesChannels)['pick'] = 'notes:folder:pick';
const QUERY_NOTES: (typeof notesChannels)['get'] = 'query:notes';

// Nothing but the channel crosses: main opens the folder dialog and reads the folder itself.
const notes: NotesBridge = {
  notes: () => ipcRenderer.invoke(QUERY_NOTES) as Promise<NotesView>,
  pickNotesFolder: () => ipcRenderer.invoke(NOTES_PICK) as Promise<NotesPickResult>,
};

const sessions: SessionBridge = {
  createSession: (request) => ipcRenderer.invoke(SESSION_CREATE, request) as Promise<SessionView>,
  saveDraft: (request) => ipcRenderer.invoke(SESSION_DRAFT, request) as Promise<SessionDraftResult>,
  saveDraftNow: (request) => ipcRenderer.sendSync(SESSION_DRAFT_NOW, request) as SessionDraftResult,
  getSession: (id) => ipcRenderer.invoke(QUERY_SESSION, id) as Promise<SessionView | null>,
  openQuestions: () => ipcRenderer.invoke(QUERY_QUESTIONS) as Promise<OpenQuestion[]>,
};

const SESSION_SEND: (typeof turnChannels)['send'] = 'session:send';
const SESSION_RESPOND: (typeof turnChannels)['respond'] = 'session:respond';
const SESSION_STOP: (typeof turnChannels)['stop'] = 'session:stop';
const QUERY_THREAD: (typeof turnChannels)['thread'] = 'query:thread';
const TURN_EVENTS: readonly [TurnEventType, (typeof turnEvents)[TurnEventType]][] = [
  ['delta', 'turn:delta'],
  ['done', 'turn:done'],
  ['error', 'turn:error'],
];

const turns: TurnBridge = {
  sendMessage: (request) => ipcRenderer.invoke(SESSION_SEND, request) as Promise<SessionSendResult>,
  respond: (request) =>
    ipcRenderer.invoke(SESSION_RESPOND, request) as Promise<SessionRespondResult>,
  stopTurn: (request) => ipcRenderer.invoke(SESSION_STOP, request) as Promise<SessionStopResult>,
  getThread: (id) => ipcRenderer.invoke(QUERY_THREAD, id) as Promise<SessionThread | null>,
  // Only the payload is handed over, never the IpcRendererEvent; the window parses it.
  onTurnEvent: (listener) => {
    const subscriptions = TURN_EVENTS.map(([type, channel]) => {
      const handler = (_event: IpcRendererEvent, payload: unknown) => {
        listener({ type, payload });
      };
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    });
    return () => {
      for (const unsubscribe of subscriptions) unsubscribe();
    };
  },
};

const ATTACHMENT_ADD: (typeof attachmentChannels)['add'] = 'attachment:add';
const QUERY_ATTACHMENT: (typeof attachmentChannels)['get'] = 'query:attachment';

// Only the image's bytes cross; main checks, resizes and stores them.
const attachments: AttachmentBridge = {
  addAttachment: (bytes) =>
    ipcRenderer.invoke(ATTACHMENT_ADD, bytes) as Promise<AttachmentAddResult>,
  getAttachment: (id) => ipcRenderer.invoke(QUERY_ATTACHMENT, id) as Promise<string | null>,
};

const QUERY_AGENTS: (typeof agentsChannels)['list'] = 'query:agents';
const PROMPT_SAVE: (typeof agentsChannels)['save'] = 'agent:prompt:save';
const QUERY_BUILDER: (typeof agentsChannels)['builderMode'] = 'query:builder-mode';
const SET_BUILDER: (typeof agentsChannels)['setBuilderMode'] = 'settings:builder-mode';

const agents: AgentsBridge = {
  agents: () => ipcRenderer.invoke(QUERY_AGENTS) as Promise<AgentView[]>,
  savePrompt: (request) => ipcRenderer.invoke(PROMPT_SAVE, request) as Promise<PromptSaveResult>,
  builderMode: () => ipcRenderer.invoke(QUERY_BUILDER) as Promise<BuilderMode>,
  setBuilderMode: (mode) => ipcRenderer.invoke(SET_BUILDER, mode) as Promise<BuilderMode>,
};

const LISTEN_START: (typeof listenChannels)['start'] = 'voice:listen:start';
const LISTEN_PCM: (typeof listenChannels)['pcm'] = 'voice:pcm';
const LISTEN_STOP: (typeof listenChannels)['stop'] = 'voice:listen:stop';
const VOICE_PREFS: (typeof voicePrefsChannels)['get'] = 'voice:prefs';
const VOICE_PREFS_SET: (typeof voicePrefsChannels)['set'] = 'voice:prefs:set';

// Audio goes to main only while the mic is held; transcripts come back as the replies.
const listen: ListenBridge = {
  startListening: () => ipcRenderer.invoke(LISTEN_START) as Promise<ListenStartResult>,
  sendPcm: (chunk) => ipcRenderer.invoke(LISTEN_PCM, chunk) as Promise<ListenResult>,
  stopListening: (listenId) =>
    ipcRenderer.invoke(LISTEN_STOP, { listenId }) as Promise<ListenResult>,
  voicePrefs: () => ipcRenderer.invoke(VOICE_PREFS) as Promise<VoicePrefs>,
  setVoicePrefs: (prefs) => ipcRenderer.invoke(VOICE_PREFS_SET, prefs) as Promise<VoicePrefs>,
};

const bridge: ApocoBridge = {
  health: () => ipcRenderer.invoke(HEALTH) as Promise<HealthReport>,
  keyStatus: () => ipcRenderer.invoke(KEY_STATUS) as Promise<KeyStatus>,
  setKey: (key) => ipcRenderer.invoke(KEY_SET, key) as Promise<KeySetResult>,
  // Only a kind crosses: main opens the file dialog and reads the file itself.
  voiceStatus: () => ipcRenderer.invoke(VOICE_STATUS) as Promise<VoiceStatus>,
  pickVoiceModel: (kind) => ipcRenderer.invoke(VOICE_PICK, { kind }) as Promise<VoicePickResult>,
  testKey: () => ipcRenderer.invoke(KEY_TEST) as Promise<KeyTestResult>,
  removeKey: () => ipcRenderer.invoke(KEY_REMOVE) as Promise<KeyRemoveResult>,
  // Only the payload is handed over, never the IpcRendererEvent; the window parses it.
  onKeyStatus: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: unknown) => {
      listener(payload);
    };
    ipcRenderer.on(KEY_CHANGED, handler);
    return () => ipcRenderer.removeListener(KEY_CHANGED, handler);
  },
  usageThisMonth: () => ipcRenderer.invoke(QUERY_USAGE) as Promise<UsageMonth>,
  ...sessions,
  ...notes,
  ...turns,
  ...attachments,
  ...agents,
  ...listen,
};

contextBridge.exposeInMainWorld('apoco', bridge);
