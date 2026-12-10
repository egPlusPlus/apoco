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
export interface Streaming {
  readonly turnId: string;
  /** Deltas 0 … deltas-1, joined: what the screen shows. */
  readonly text: string;
  readonly deltas: number;
  /** Deltas that arrived ahead of a gap (before the stored thread caught this window up). */
  readonly pending: readonly { readonly seq: number; readonly text: string }[];
}

export interface ThreadState {
  readonly messages: readonly MessageView[];
  readonly streaming: Streaming | null;
  readonly problem: string | null;
  /** Turns that have ended, so a late "started" can't bring one back. */
  readonly ended: readonly string[];
  /** Messages a 401 returned to the draft, so a stored thread read earlier can't bring one back. */
  readonly withdrawn: readonly string[];
}

export const EMPTY_THREAD: ThreadState = {
  messages: [],
  streaming: null,
  problem: null,
  ended: [],
  withdrawn: [],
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
  return { ...state, streaming: fresh(turnId), problem: null };
}

function fresh(turnId: string): Streaming {
  return { turnId, text: '', deltas: 0, pending: [] };
}

/** Applies every pending delta that now follows on, in order; drops ones already applied. */
function drain(s: Streaming): Streaming {
  let { text, deltas } = s;
  let pending = s.pending.filter((p) => p.seq >= deltas);
  for (;;) {
    const next = pending.find((p) => p.seq === deltas);
    if (next === undefined) break;
    text += next.text;
    deltas += 1;
    pending = pending.filter((p) => p.seq >= deltas);
  }
  return { ...s, text, deltas, pending };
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
      const stored = action.thread.messages.filter((m) => !state.withdrawn.includes(m.id));
      const later = state.messages.filter((m) => !stored.some((s) => s.id === m.id));
      const turn = action.thread.turn;
      let streaming = state.streaming;
      if (turn !== null && !state.ended.includes(turn.turnId)) {
        const current = streaming?.turnId === turn.turnId ? streaming : null;
        if (current === null && streaming === null)
          streaming = drain({ ...fresh(turn.turnId), text: turn.text, deltas: turn.deltas });
        else if (current !== null && turn.deltas > current.deltas)
          // The stored turn is further along: take its text, then whatever came after it.
          streaming = drain({ ...current, text: turn.text, deltas: turn.deltas });
      }
      return { ...state, messages: [...stored, ...later], streaming };
    }
    case 'sent':
      // A 401 can withdraw the message before the send itself answers.
      if (state.withdrawn.includes(action.message.id)) return state;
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
      const { turnId, seq, text } = action.event;
      if (state.ended.includes(turnId)) return state;
      const current = state.streaming?.turnId === turnId ? state.streaming : fresh(turnId);
      if (seq < current.deltas) return state;
      const streaming = drain({ ...current, pending: [...current.pending, { seq, text }] });
      return { ...state, streaming, problem: null };
    }
    case 'done':
      return {
        ...state,
        ...end(state, action.event.turnId),
        messages: withMessage(state.messages, action.event.message),
      };
    case 'error': {
      const { unsent } = action.event;
      const ended = { ...state, ...end(state, action.event.turnId) };
      if (unsent === undefined)
        return { ...ended, problem: turnErrorText(action.event.kind, action.event.retryAfter) };
      return {
        ...ended,
        messages: state.messages.filter((m) => m.id !== unsent.messageId),
        withdrawn: [...state.withdrawn, unsent.messageId],
        problem: UNSENT_TEXT,
      };
    }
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

/** After a 401 took your message back out of the thread (key-04). */
export const UNSENT_TEXT =
  'Anthropic didn’t accept your API key, so your message wasn’t sent. It’s back in the reply box: save a working key in Settings, then send it again.';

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
