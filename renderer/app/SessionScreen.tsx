import { useCallback, useEffect, useReducer, useRef, useState, type RefObject } from 'react';
import { composerKeyAction } from '../../src/shared/composer';
import {
  DRAFT_TRUNCATED,
  MAX_TURN_TEXT,
  SessionDraftResultSchema,
  SessionRespondResultSchema,
  SessionSendResultSchema,
  SessionThreadResultSchema,
  TurnEventSchema,
  fitDraft,
  lengthNote,
  type SessionView,
} from '../../src/shared/sessionIpc';
import {
  EMPTY_THREAD,
  awaitingReply,
  threadReducer,
  visibleMessages,
  type ThreadAction,
} from '../../src/shared/thread';
import { MicButton } from './MicButton';

/** How long typing must pause before the draft is written to sessions.draft. */
const DRAFT_SAVE_MS = 300;
const DRAFT_NOT_SAVED = 'Couldn’t save your unsent text. It’s still here; keep it open.';

type SaveOutcome = 'saved' | 'failed';

/**
 * Saves the composer's text to sessions.draft once typing pauses, on blur and on unmount
 * (async, in order, so the last one wins), and while the window unloads (sync, so it lands
 * before the app quits).
 */
function useDraftSaver(sessionId: string, onResult: (outcome: SaveOutcome) => void) {
  const pending = useRef<{ timer: number; draft: string } | undefined>(undefined);

  const take = useCallback((): string | undefined => {
    const p = pending.current;
    if (p === undefined) return undefined;
    window.clearTimeout(p.timer);
    pending.current = undefined;
    return p.draft;
  }, []);

  const flush = useCallback(() => {
    const draft = take();
    if (draft === undefined) return;
    const bridge = window.apoco;
    if (bridge === undefined) {
      onResult('failed');
      return;
    }
    bridge
      .saveDraft({ sessionId, draft })
      .then((r) => {
        onResult(SessionDraftResultSchema.parse(r).saved ? 'saved' : 'failed');
      })
      .catch(() => {
        onResult('failed');
      });
  }, [sessionId, onResult, take]);

  const schedule = useCallback(
    (draft: string) => {
      if (pending.current !== undefined) window.clearTimeout(pending.current.timer);
      pending.current = { draft, timer: window.setTimeout(flush, DRAFT_SAVE_MS) };
    },
    [flush],
  );

  useEffect(() => {
    const flushNow = () => {
      const draft = take();
      if (draft !== undefined) window.apoco?.saveDraftNow({ sessionId, draft });
    };
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', flushNow);
    return () => {
      window.removeEventListener('pagehide', flushNow);
      window.removeEventListener('beforeunload', flushNow);
    };
  }, [sessionId, take]);

  useEffect(() => flush, [flush]);
  return { schedule, flush, take };
}

interface ComposerProps {
  session: SessionView;
  onOpenSettings: () => void;
  /** A reply is streaming: Enter keeps the text and sends nothing (one turn at a time). */
  busy: boolean;
  /** Sends the text; true when it was stored, so the composer can clear. */
  onSend: (text: string) => Promise<boolean>;
  onStop: (() => void) | undefined;
  /**
   * The composer hands over how to put a message a 401 took back into the box. Called straight from the
   * turn event, so a pending save is dropped before the gate can unmount the composer and
   * flush it over the restored draft.
   */
  onRestorer: (restore: ((draft: string) => void) | undefined) => void;
}

/** Enter sends, Shift+Enter adds a line (architecture "The composer"); Stop while it streams. */
function ReplyComposer({
  session,
  onOpenSettings,
  busy,
  onSend,
  onStop,
  onRestorer,
}: ComposerProps) {
  const [text, setText] = useState(session.draft);
  const [failed, setFailed] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [sending, setSending] = useState(false);
  const onResult = useCallback((outcome: SaveOutcome) => {
    setFailed(outcome === 'failed');
  }, []);
  const { schedule, flush, take } = useDraftSaver(session.id, onResult);
  const note = lengthNote(text.length);

  /** Counts restores, so a send that answers after one doesn't clear the restored text. */
  const restores = useRef(0);

  // main already stored this draft (text typed meanwhile included), so nothing is saved here.
  useEffect(() => {
    onRestorer((draft) => {
      restores.current += 1;
      take();
      setText(draft);
      setTruncated(false);
    });
    return () => {
      onRestorer(undefined);
    };
  }, [onRestorer, take]);

  async function send(value: string) {
    // main clears the stored draft with the send; a pending save must not write it back.
    take();
    setSending(true);
    const before = restores.current;
    const sent = await onSend(value);
    setSending(false);
    // A 401 can put the message back before the send itself answers: keep what it restored.
    if (sent && restores.current !== before) return;
    if (sent) {
      setText('');
      setTruncated(false);
    } else {
      schedule(value);
    }
  }

  return (
    <div className="composer">
      <label htmlFor="reply" className="visually-hidden">
        Reply in your own words
      </label>
      <textarea
        id="reply"
        rows={3}
        placeholder="Reply in your own words"
        maxLength={MAX_TURN_TEXT}
        value={text}
        aria-describedby="reply-hint"
        onChange={(e) => {
          const fit = fitDraft(e.target.value);
          setText(fit.draft);
          setTruncated(fit.truncated);
          schedule(fit.draft);
        }}
        onKeyDown={(e) => {
          const action = composerKeyAction(
            { key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing },
            e.currentTarget.value,
          );
          if (action === 'type') return;
          e.preventDefault();
          if (action === 'send' && !busy && !sending) void send(e.currentTarget.value);
        }}
        onBlur={flush}
      />
      <div className="composer-foot">
        <p id="reply-hint" className="muted small hint">
          Enter to send · Shift+Enter for a new line
        </p>
        {onStop !== undefined && (
          <button type="button" className="stop" onClick={onStop}>
            Stop
          </button>
        )}
        <MicButton onOpenSettings={onOpenSettings} />
      </div>
      {note !== undefined && (
        <p className="muted small count" data-testid="reply-count">
          {note}
        </p>
      )}
      {failed && <p role="alert">{DRAFT_NOT_SAVED}</p>}
      {!failed && truncated && <p role="alert">{DRAFT_TRUNCATED}</p>}
    </div>
  );
}

const NOT_SENT = 'Couldn’t send that. It’s still here; press Enter to try again.';
const NOT_LOADED = 'Couldn’t load this conversation.';

/**
 * The thread and its turns: loads the stored messages, follows this session's turn events
 * (parsed, since they cross IPC), and starts, sends and stops turns.
 */
function useThread(
  sessionId: string,
  startTurn: boolean,
  restore: RefObject<((draft: string) => void) | undefined>,
) {
  const [state, dispatch] = useReducer(threadReducer, EMPTY_THREAD);
  const started = useRef(false);

  const respond = useCallback(async () => {
    const bridge = window.apoco;
    if (bridge === undefined) return;
    try {
      const r = SessionRespondResultSchema.parse(await bridge.respond({ sessionId }));
      dispatch(r.ok ? { type: 'started', turnId: r.turnId } : { type: 'refused', error: r.error });
    } catch {
      dispatch({ type: 'problem', text: NOT_SENT });
    }
  }, [sessionId]);

  useEffect(() => {
    const bridge = window.apoco;
    if (bridge === undefined) return;
    let live = true;
    const unsubscribe = bridge.onTurnEvent((raw) => {
      const parsed = TurnEventSchema.safeParse(raw);
      if (!live || !parsed.success || parsed.data.payload.sessionId !== sessionId) return;
      const { data } = parsed;
      if (data.type === 'error' && data.payload.unsent !== undefined)
        restore.current?.(data.payload.unsent.draft);
      const action: ThreadAction =
        data.type === 'delta'
          ? { type: 'delta', event: data.payload }
          : data.type === 'done'
            ? { type: 'done', event: data.payload }
            : { type: 'error', event: data.payload };
      dispatch(action);
    });
    bridge
      .getThread(sessionId)
      .then((t) => {
        const thread = SessionThreadResultSchema.parse(t);
        if (live && thread !== null) dispatch({ type: 'loaded', thread });
      })
      .catch(() => {
        if (live) dispatch({ type: 'problem', text: NOT_LOADED });
      });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [sessionId, restore]);

  // A question just asked on Home gets its first reply at once; reopened ones don't spend.
  useEffect(() => {
    if (!startTurn || started.current) return;
    started.current = true;
    void respond();
  }, [startTurn, respond]);

  const send = useCallback(
    async (text: string): Promise<boolean> => {
      const bridge = window.apoco;
      if (bridge === undefined) return false;
      try {
        const r = SessionSendResultSchema.parse(
          await bridge.sendMessage({ sessionId, text, via: 'typed' }),
        );
        if (!r.ok) {
          dispatch({ type: 'refused', error: r.error });
          return false;
        }
        dispatch({ type: 'sent', message: r.message, turnId: r.turnId });
        return true;
      } catch {
        dispatch({ type: 'problem', text: NOT_SENT });
        return false;
      }
    },
    [sessionId],
  );

  const turnId = state.streaming?.turnId;
  const stop = useCallback(() => {
    if (turnId !== undefined)
      void window.apoco?.stopTurn({ sessionId, turnId }).catch(() => undefined);
  }, [sessionId, turnId]);

  return { state, send, stop, respond };
}

/** One session: its question pinned above the thread (sessions.origin_text), then the composer. */
export function SessionScreen({
  session,
  onBack,
  onOpenSettings,
  startTurn = false,
}: {
  session: SessionView;
  onBack: () => void;
  onOpenSettings: () => void;
  /** Start the tutor's first reply on open: a question just asked on Home. */
  startTurn?: boolean;
}) {
  const restore = useRef<((draft: string) => void) | undefined>(undefined);
  const onRestorer = useCallback((fn: ((draft: string) => void) | undefined) => {
    restore.current = fn;
  }, []);
  const { state, send, stop, respond } = useThread(session.id, startTurn, restore);
  const messages = visibleMessages(state.messages, session.originText);

  return (
    <>
      <button type="button" className="back" onClick={onBack}>
        ← Home
      </button>
      <header className="pinned">
        <p className="muted small">Your question</p>
        <h1 className="pinned-question" data-testid="pinned-question">
          {session.originText}
        </h1>
      </header>
      <ol className="thread" aria-label="Conversation">
        {messages.map((m) => (
          <li key={m.id} className={`message ${m.role}`} data-testid={`message-${m.role}`}>
            <p className="message-text">{m.text}</p>
            {m.interrupted && (
              <p className="muted small" data-testid="interrupted">
                Stopped before the tutor finished.
              </p>
            )}
          </li>
        ))}
        {state.streaming !== null && (
          <li className="message tutor" data-testid="streaming" aria-live="polite">
            <p className="message-text">{state.streaming.text}</p>
          </li>
        )}
      </ol>
      {state.problem !== null && (
        <p role="alert" data-testid="turn-problem">
          {state.problem}
        </p>
      )}
      {awaitingReply(state) && (
        <button type="button" className="retry" onClick={() => void respond()}>
          Get the tutor’s reply
        </button>
      )}
      <ReplyComposer
        key={session.id}
        session={session}
        onOpenSettings={onOpenSettings}
        busy={state.streaming !== null}
        onSend={send}
        onStop={state.streaming === null ? undefined : stop}
        onRestorer={onRestorer}
      />
    </>
  );
}
