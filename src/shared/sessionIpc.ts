import { z } from 'zod';
import type { IpcContract } from './ipc.js';

/**
 * Session channels (architecture "IPC"). main parses every payload and result with these. The
 * sessions feature module: main's half is src/main/sessions/sessionIpc.ts, the window's
 * src/main/sessions/sessionPreload.ts. The turns feature's contract is src/shared/turnIpc.ts.
 */
export const sessionChannels = {
  create: 'session:create',
  draft: 'session:draft',
  /** sendSync: the same save, made while the window unloads, so it lands before quitting. */
  draftNow: 'session:draft-now',
  get: 'query:session',
  questions: 'query:questions',
} as const;

/** The sessions feature's part of the IPC contract (src/shared/ipc.ts). */
export const ipcContract = {
  feature: 'sessions',
  invoke: [
    sessionChannels.create,
    sessionChannels.draft,
    sessionChannels.get,
    sessionChannels.questions,
  ],
  sync: [sessionChannels.draftNow],
  events: [],
} as const satisfies IpcContract;

/** Session and message ids: ULIDs, upper-case Crockford base32. */
export const UlidSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);

/** The longest question or draft main accepts, in UTF-16 units. */
export const MAX_TURN_TEXT = 20_000;

// The window's side of the limit. These live here rather than in composer.ts because
// Turbopack can't resolve a './x.js' value import between shared files.

/** The count shows from this many characters on, so it stays out of the way until it matters. */
export const COUNT_FROM = MAX_TURN_TEXT - 1_000;

const fmt = (n: number) => n.toLocaleString('en-US');

/** "19,500 / 20,000" near the limit, otherwise nothing. */
export function lengthNote(length: number): string | undefined {
  return length < COUNT_FROM ? undefined : `${fmt(length)} / ${fmt(MAX_TURN_TEXT)}`;
}

/** Whether main would refuse this question as too long (it trims first, as here). */
export function questionTooLong(text: string): boolean {
  return text.trim().length > MAX_TURN_TEXT;
}

/** The draft main will accept: the text as typed, or its first MAX_TURN_TEXT characters. */
export function fitDraft(text: string): { draft: string; truncated: boolean } {
  return text.length <= MAX_TURN_TEXT
    ? { draft: text, truncated: false }
    : { draft: text.slice(0, MAX_TURN_TEXT), truncated: true };
}

export const TOO_LONG_TO_ASK = `That’s over ${fmt(MAX_TURN_TEXT)} characters. Shorten it to ask.`;
export const DRAFT_TRUNCATED = `Only the first ${fmt(MAX_TURN_TEXT)} characters are kept.`;

/**
 * The reply composer's text. rev is the draft revision its saves are typed against (main bumps
 * it when a 401 restores the draft: key-04). sending holds the text being sent and how many
 * restores had happened when it went, so a send that answers after a restore keeps it.
 *
 * version counts the changes made to the text by anything but the box itself (a send's answer,
 * a restore, a transcript). Until the box re-renders it still shows the text from before them,
 * and a key typed then reports that old text (bug-013). unseen holds those changes, so they are
 * replayed onto what the key reported instead of being lost, until the box renders them (seen).
 */
export interface ComposerState {
  readonly text: string;
  readonly truncated: boolean;
  readonly rev: number;
  readonly restores: number;
  readonly sending: { readonly value: string; readonly restores: number } | null;
  readonly version: number;
  readonly unseen: readonly ComposerEdit[];
}

/** A change to the text from outside the box, at the version it made. */
interface ComposerEdit {
  readonly version: number;
  readonly apply: (text: string) => string;
}

export type ComposerAction =
  /** The box's whole text, typed against the version it was showing (state.version at render). */
  | { readonly type: 'typed'; readonly text: string; readonly version: number }
  /** The box has rendered this version: changes up to it can't be typed against any more. */
  | { readonly type: 'seen'; readonly version: number }
  /** Text added from outside the box (a transcript), as a change to whatever the box holds. */
  | { readonly type: 'added'; readonly add: (text: string) => string }
  | { readonly type: 'sending'; readonly value: string }
  /** sent: main stored the message. */
  | { readonly type: 'sendDone'; readonly sent: boolean }
  /** A 401 took the message back out of the thread (TurnError.unsent). */
  | {
      readonly type: 'restored';
      readonly unsent: { readonly text: string; readonly draft: string; readonly rev: number };
    };

export function composerStart(draft: string, rev = 0): ComposerState {
  return { text: draft, truncated: false, rev, restores: 0, sending: null, version: 0, unseen: [] };
}

/** What follows `sent` in text (all of it when nothing is being sent, or it was edited away). */
function beyond(text: string, sent: string | undefined): string {
  if (sent === undefined) return text;
  return text.startsWith(sent) ? text.slice(sent.length) : text;
}

/** The text after a change from outside the box, kept for replay onto a key typed before it. */
function edited(state: ComposerState, apply: (text: string) => string): ComposerState {
  const fit = fitDraft(apply(state.text));
  const version = state.version + 1;
  return {
    ...state,
    text: fit.draft,
    truncated: fit.truncated,
    version,
    unseen: [...state.unseen, { version, apply }],
  };
}

export function composerReducer(state: ComposerState, action: ComposerAction): ComposerState {
  switch (action.type) {
    case 'typed': {
      // Typed against the latest text: the box shows every change, so none need replaying.
      if (action.version >= state.version) {
        const fit = fitDraft(action.text);
        return { ...state, text: fit.draft, truncated: fit.truncated, unseen: [] };
      }
      const text = state.unseen
        .filter((edit) => edit.version > action.version)
        .reduce((t, edit) => edit.apply(t), action.text);
      const fit = fitDraft(text);
      return { ...state, text: fit.draft, truncated: fit.truncated };
    }
    case 'seen': {
      const unseen = state.unseen.filter((edit) => edit.version > action.version);
      return unseen.length === state.unseen.length ? state : { ...state, unseen };
    }
    case 'added':
      return edited(state, action.add);
    case 'sending':
      return { ...state, sending: { value: action.value, restores: state.restores } };
    case 'sendDone': {
      const sending = state.sending;
      const restoredSince = sending !== null && sending.restores !== state.restores;
      // A 401 put the message back before the send answered: the box holds it, keep it.
      if (!action.sent || restoredSince || sending === null) return { ...state, sending: null };
      // Only what was sent leaves the box: text added while it was sending (a second spoken
      // utterance, more typing) stays.
      return {
        ...edited(state, (t) => beyond(t, sending.value).trimStart()),
        sending: null,
      };
    }
    case 'restored': {
      // The message first, then whatever this box holds that main may not have saved yet.
      // When the box holds nothing new, main's draft is the whole story. The text being sent
      // then is not repeated: it is the message.
      const { unsent } = action;
      const sent = state.sending?.value;
      return {
        ...edited(state, (t) => {
          const typed = beyond(t, sent).trim();
          return typed === '' ? unsent.draft : `${unsent.text}\n\n${typed}`;
        }),
        rev: unsent.rev,
        restores: state.restores + 1,
      };
    }
  }
}

/** A question as stored in sessions.origin_text: trimmed, never blank. */
export const QuestionTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_TURN_TEXT)
  .brand<'QuestionText'>();
export type QuestionText = z.infer<typeof QuestionTextSchema>;

/** session:create's payload. Only ask sessions start from Home; other kinds come later. */
export const SessionCreateRequestSchema = z.strictObject({
  kind: z.literal('ask'),
  originText: QuestionTextSchema,
});
export type SessionCreateRequest = z.input<typeof SessionCreateRequestSchema>;

export const SESSION_KINDS = ['ask', 'case', 'review', 'quiz', 'mock', 'dispute'] as const;
export const SESSION_STATUSES = ['open', 'done', 'abandoned'] as const;

/** What the window gets to draw a session. */
export const SessionViewSchema = z.strictObject({
  id: UlidSchema,
  kind: z.enum(SESSION_KINDS),
  originText: z.string(),
  draft: z.string(),
  status: z.enum(SESSION_STATUSES),
  /** The draft's revision when main has rewritten it since launch (key-04); absent means 0. */
  draftRev: z.number().int().positive().optional(),
});
export type SessionView = z.infer<typeof SessionViewSchema>;

/** session:draft's payload: the composer's unsent text, kept as typed (not trimmed). */
export const SessionDraftRequestSchema = z.strictObject({
  sessionId: UlidSchema,
  draft: z.string().max(MAX_TURN_TEXT),
  /** The draft revision this text was typed against (SessionView.draftRev); absent means 0. */
  rev: z.number().int().nonnegative().optional(),
});
export type SessionDraftRequest = z.infer<typeof SessionDraftRequestSchema>;

/**
 * saved is false when the session is unknown or no longer open, or when superseded: the text
 * was typed against an older revision (main has rewritten the draft since), so it was dropped.
 */
export const SessionDraftResultSchema = z.strictObject({
  saved: z.boolean(),
  superseded: z.literal(true).optional(),
});
export type SessionDraftResult = z.infer<typeof SessionDraftResultSchema>;

export const SessionGetResultSchema = SessionViewSchema.nullable();

/** An open ask session, for Home's list of questions to come back to. */
export const OpenQuestionSchema = z.strictObject({
  id: UlidSchema,
  originText: z.string(),
  updatedAt: z.number().int().nonnegative(),
});
export type OpenQuestion = z.infer<typeof OpenQuestionSchema>;

export const MAX_OPEN_QUESTIONS = 20;
export const OpenQuestionsResultSchema = z.array(OpenQuestionSchema).max(MAX_OPEN_QUESTIONS);

/** The session part of window.apoco (src/main/sessions/sessionPreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    createSession(request: SessionCreateRequest): Promise<SessionView>;
    saveDraft(request: SessionDraftRequest): Promise<SessionDraftResult>;
    /** Blocks until main has written the draft. Only for pagehide/beforeunload. */
    saveDraftNow(request: SessionDraftRequest): SessionDraftResult;
    getSession(sessionId: string): Promise<SessionView | null>;
    openQuestions(): Promise<OpenQuestion[]>;
  }
}

// ---- Turns (chat-02): sending a message and streaming the tutor's reply ----

/**
 * Turn channels (architecture "IPC"). The window asks with these; main answers each turn with
 * turnEvents sent to the asking window only. Apart from sessionChannels so chat-01's stay as
 * they are. The turns feature module's contract and part of window.apoco are in
 * src/shared/turnIpc.ts.
 */
export const turnChannels = {
  send: 'session:send',
  /** The tutor answers the thread as it stands: a session's first turn, or a retry. */
  respond: 'session:respond',
  stop: 'session:stop',
  thread: 'query:thread',
} as const;

/** main → window events for a turn. Payloads are parsed before sending and on arrival. */
export const turnEvents = {
  delta: 'turn:delta',
  done: 'turn:done',
  error: 'turn:error',
} as const;

export const MESSAGE_ROLES = ['user', 'tutor'] as const;
export const VIA = ['typed', 'voice'] as const;
export type Via = (typeof VIA)[number];

/** A message you send: trimmed, never blank, at most MAX_TURN_TEXT characters. */
export const TurnTextSchema = z.string().trim().min(1).max(MAX_TURN_TEXT);

export const SessionSendRequestSchema = z.strictObject({
  sessionId: UlidSchema,
  text: TurnTextSchema,
  via: z.enum(VIA),
  /** An image from attachment:add, sent before the text (chat-05). */
  attachmentId: UlidSchema.optional(),
});
export type SessionSendRequest = z.input<typeof SessionSendRequestSchema>;

export const SessionRespondRequestSchema = z.strictObject({ sessionId: UlidSchema });
export type SessionRespondRequest = z.infer<typeof SessionRespondRequestSchema>;

/** Both ids: a stop for a turn that isn't this session's is refused. */
export const SessionStopRequestSchema = z.strictObject({
  sessionId: UlidSchema,
  turnId: UlidSchema,
});
export type SessionStopRequest = z.infer<typeof SessionStopRequestSchema>;

/**
 * stopped is false when the turn had already finished (its reply is being stored), never
 * existed, or isn't this session's. When true, the stored reply is marked interrupted.
 */
export const SessionStopResultSchema = z.strictObject({ stopped: z.boolean() });
export type SessionStopResult = z.infer<typeof SessionStopResultSchema>;

/** One message as the thread shows it. interrupted: Stop was pressed while it streamed. */
export const MessageViewSchema = z.strictObject({
  id: UlidSchema,
  role: z.enum(MESSAGE_ROLES),
  text: z.string(),
  interrupted: z.boolean(),
  /** The image sent with it, shown through query:attachment. */
  attachmentId: UlidSchema.optional(),
});
export type MessageView = z.infer<typeof MessageViewSchema>;

/**
 * Why a turn did not start. In every case nothing was stored and no request was made.
 * - no-key: there is no usable API key.
 * - busy: a turn is already streaming in this session; one at a time.
 * - closed: the session is unknown or no longer open.
 * - answered: (respond only) the thread already ends with the tutor's reply.
 */
export const TurnStartErrorSchema = z.enum(['no-key', 'busy', 'closed', 'answered']);
export type TurnStartError = z.infer<typeof TurnStartErrorSchema>;

export const SessionSendResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), turnId: UlidSchema, message: MessageViewSchema }),
  z.strictObject({ ok: z.literal(false), error: TurnStartErrorSchema }),
]);
export type SessionSendResult = z.infer<typeof SessionSendResultSchema>;

export const SessionRespondResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), turnId: UlidSchema }),
  z.strictObject({ ok: z.literal(false), error: TurnStartErrorSchema }),
]);
export type SessionRespondResult = z.infer<typeof SessionRespondResultSchema>;

/** The turn streaming in a session now, with its text so far, so a reopened screen catches up. */
export const ActiveTurnSchema = z.strictObject({
  turnId: UlidSchema,
  text: z.string(),
  /** How many deltas text holds: the next delta to apply has seq = deltas. */
  deltas: z.number().int().nonnegative(),
});
export type ActiveTurn = z.infer<typeof ActiveTurnSchema>;

/** query:thread's answer: the session's messages, oldest first, and its streaming turn. */
export const SessionThreadSchema = z.strictObject({
  messages: z.array(MessageViewSchema),
  turn: ActiveTurnSchema.nullable(),
});
export type SessionThread = z.infer<typeof SessionThreadSchema>;
export const SessionThreadResultSchema = SessionThreadSchema.nullable();

/**
 * Why a turn ended without a reply (architecture "When a call fails"). The message you sent
 * stays in the thread, except after a 401, when it goes back to the draft (TurnError.unsent).
 * retryAfter (seconds) comes with rate_limit when Anthropic gave one.
 */
export const TURN_ERROR_KINDS = [
  'auth',
  'permission',
  'rate_limit',
  'overloaded',
  'connection',
  'refusal',
  'too_long',
  'failed',
] as const;
export type TurnErrorKind = (typeof TURN_ERROR_KINDS)[number];

export const TurnDeltaSchema = z.strictObject({
  sessionId: UlidSchema,
  turnId: UlidSchema,
  /** 0 for the turn's first delta, then 1, 2, …: a window that caught up skips what it has. */
  seq: z.number().int().nonnegative(),
  text: z.string(),
});
export const TurnDoneSchema = z.strictObject({
  sessionId: UlidSchema,
  turnId: UlidSchema,
  message: MessageViewSchema,
});
/**
 * A message you sent that a 401 took back out of the thread (key-04): it is the session's draft
 * now, the text below, so the composer can show it to send again once a working key is saved.
 */
export const UnsentSchema = z.strictObject({
  messageId: UlidSchema,
  /** The message as it was sent. */
  text: z.string(),
  /** The session's draft now: text, then anything main had saved as typed since. */
  draft: z.string().max(MAX_TURN_TEXT),
  /** The draft's new revision: later saves name it (SessionDraftRequest.rev). */
  rev: z.number().int().positive(),
  /** The image sent with it (chat-05), back in the composer with the text. */
  attachmentId: UlidSchema.optional(),
});
export type Unsent = z.infer<typeof UnsentSchema>;

export const TurnErrorSchema = z.strictObject({
  sessionId: UlidSchema,
  turnId: UlidSchema,
  kind: z.enum(TURN_ERROR_KINDS),
  retryAfter: z.number().int().nonnegative().optional(),
  /** Only with kind auth, on a turn that sent a message. */
  unsent: UnsentSchema.optional(),
});
export type TurnDelta = z.infer<typeof TurnDeltaSchema>;
export type TurnDone = z.infer<typeof TurnDoneSchema>;
export type TurnError = z.infer<typeof TurnErrorSchema>;

/** A turn event as the preload hands it over; the window parses it with this. */
export const TurnEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('delta'), payload: TurnDeltaSchema }),
  z.strictObject({ type: z.literal('done'), payload: TurnDoneSchema }),
  z.strictObject({ type: z.literal('error'), payload: TurnErrorSchema }),
]);
export type TurnEvent = z.infer<typeof TurnEventSchema>;
export type TurnEventType = TurnEvent['type'];
