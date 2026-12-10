import type {
  MessageView,
  SessionThread,
  TurnDelta,
  TurnDone,
  TurnError,
  TurnErrorKind,
  TurnStartError,
} from './sessionIpc.js';

/**
 * The session screen's thread: stored messages, the reply streaming in, and why the last turn
 * failed. Events can arrive before the call that started their turn answers, and the stored
 * thread can arrive after events, so every step is idempotent and order-tolerant.
 */
export interface ThreadState {
  readonly messages: readonly MessageView[];
  readonly streaming: { readonly turnId: string; readonly text: string } | null;
  readonly problem: string | null;
  /** Turns that have ended, so a late "started" can't bring one back. */
  readonly ended: readonly string[];
}

export const EMPTY_THREAD: ThreadState = {
  messages: [],
  streaming: null,
  problem: null,
  ended: [],
};

export type ThreadAction =
  | { readonly type: 'loaded'; readonly thread: SessionThread }
  | { readonly type: 'sent'; readonly message: MessageView; readonly turnId: string }
  | { readonly type: 'started'; readonly turnId: string }
  | { readonly type: 'refused'; readonly error: TurnStartError }
  | { readonly type: 'delta'; readonly event: TurnDelta }
  | { readonly type: 'done'; readonly event: TurnDone }
  | { readonly type: 'error'; readonly event: TurnError }
  | { readonly type: 'problem'; readonly text: string | null };

function withMessage(messages: readonly MessageView[], message: MessageView): MessageView[] {
  return messages.some((m) => m.id === message.id) ? [...messages] : [...messages, message];
}

function start(state: ThreadState, turnId: string): ThreadState {
  if (state.ended.includes(turnId) || state.streaming?.turnId === turnId) return state;
  return { ...state, streaming: { turnId, text: '' }, problem: null };
}

function end(state: ThreadState, turnId: string): Pick<ThreadState, 'streaming' | 'ended'> {
  return {
    streaming: state.streaming?.turnId === turnId ? null : state.streaming,
    ended: state.ended.includes(turnId) ? state.ended : [...state.ended, turnId],
  };
}

export function threadReducer(state: ThreadState, action: ThreadAction): ThreadState {
  switch (action.type) {
    case 'loaded': {
      const stored = action.thread.messages;
      const later = state.messages.filter((m) => !stored.some((s) => s.id === m.id));
      const turn = action.thread.turn;
      const streaming =
        state.streaming ?? (turn === null || state.ended.includes(turn.turnId) ? null : turn);
      return { ...state, messages: [...stored, ...later], streaming };
    }
    case 'sent':
      return start(
        { ...state, messages: withMessage(state.messages, action.message) },
        action.turnId,
      );
    case 'started':
      return start(state, action.turnId);
    case 'refused':
      return action.error === 'answered'
        ? state
        : { ...state, problem: startErrorText(action.error) };
    case 'delta': {
      const { turnId, text } = action.event;
      if (state.ended.includes(turnId)) return state;
      const so = state.streaming?.turnId === turnId ? state.streaming.text : '';
      return { ...state, streaming: { turnId, text: so + text }, problem: null };
    }
    case 'done':
      return {
        ...state,
        ...end(state, action.event.turnId),
        messages: withMessage(state.messages, action.event.message),
      };
    case 'error':
      return {
        ...state,
        ...end(state, action.event.turnId),
        problem: turnErrorText(action.event.kind, action.event.retryAfter),
      };
    case 'problem':
      return { ...state, problem: action.text };
  }
}

/** The thread to draw: an ask session's first message is its question, already pinned above. */
export function visibleMessages(
  messages: readonly MessageView[],
  originText: string,
): readonly MessageView[] {
  const [first, ...rest] = messages;
  return first?.role === 'user' && first.text === originText ? rest : messages;
}

/** True when the thread ends with your message and nothing is answering it. */
export function awaitingReply(state: ThreadState): boolean {
  return state.streaming === null && state.messages.at(-1)?.role === 'user';
}

export function startErrorText(error: Exclude<TurnStartError, 'answered'>): string {
  switch (error) {
    case 'no-key':
      return 'Add your Claude API key in Settings to get replies. Your message is still here.';
    case 'busy':
      return 'The tutor is still replying. Wait for it, or press Stop.';
    case 'closed':
      return 'This session is closed, so it can’t take new messages.';
  }
}

/** What the screen says when a turn ends without a reply. Your message stays in the thread. */
export function turnErrorText(kind: TurnErrorKind, retryAfter?: number): string {
  switch (kind) {
    case 'auth':
      return 'Anthropic didn’t accept your API key. Check it in Settings, then try again.';
    case 'permission':
      return 'Your API key can’t use this model. Check it in Settings.';
    case 'rate_limit':
      return retryAfter === undefined
        ? 'Too many requests right now. Try again in a moment.'
        : `Busy, try again in ${String(retryAfter)} s.`;
    case 'overloaded':
      return 'Anthropic is overloaded or down. Try again in a moment.';
    case 'connection':
      return 'Couldn’t reach Anthropic. Check your connection and try again.';
    case 'refusal':
      return 'The tutor couldn’t answer that. Try putting it another way.';
    case 'too_long':
      return 'This conversation is too long for the tutor to continue.';
    case 'failed':
      return 'Something went wrong getting a reply. Try again.';
  }
}
