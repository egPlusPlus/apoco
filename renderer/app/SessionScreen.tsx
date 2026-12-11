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
  composerReducer,
  composerStart,
  lengthNote,
  type ComposerAction,
  type ComposerState,
  type SessionView,
  type Unsent,
  type Via,
} from '../../src/shared/sessionIpc';
import {
  EMPTY_THREAD,
  awaitingReply,
  threadReducer,
  visibleMessages,
  type ThreadAction,
} from '../../src/shared/thread';
import { withTranscript } from '../../src/shared/voiceMic';
import { AttachmentImage, PendingAttachment, useAttachment } from './Attachments';
import { MicButton } from './MicButton';
import { TutorMarkdown } from './tutorMarkdown';
import { useComposerStaysPut } from './useComposerStaysPut';

/** How long typing must pause before the draft is written to sessions.draft. */
const DRAFT_SAVE_MS = 300;
const DRAFT_NOT_SAVED = 'Couldn’t save your unsent text. It’s still here; keep it open.';

type SaveOutcome = 'saved' | 'failed';

/**
 * Saves the composer's text to sessions.draft once typing pauses, on blur and on unmount
 * (async, in order, so the last one wins), and while the window unloads (sync, so it lands
 * before the app quits). Each save names the draft revision it was typed against (rev()), so
 * main can drop one that a 401's restore has overtaken.
 */
function useDraftSaver(
  sessionId: string,
  rev: () => number,
  onResult: (outcome: SaveOutcome) => void,
) {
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
      .saveDraft({ sessionId, draft, rev: rev() })
      .then((r) => {
        const result = SessionDraftResultSchema.parse(r);
        // Superseded: a restore rewrote the draft, and this box saves its merged text next.
        onResult(result.saved || result.superseded === true ? 'saved' : 'failed');
      })
      .catch(() => {
        onResult('failed');
      });
  }, [sessionId, rev, onResult, take]);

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
      if (draft !== undefined) window.apoco?.saveDraftNow({ sessionId, draft, rev: rev() });
    };
    window.addEventListener('pagehide', flushNow);
    window.addEventListener('beforeunload', flushNow);
    return () => {
      window.removeEventListener('pagehide', flushNow);
      window.removeEventListener('beforeunload', flushNow);
    };
  }, [sessionId, rev, take]);

  useEffect(() => flush, [flush]);
  return { schedule, flush, take };
}

type Restorer = (unsent: Unsent) => void;

interface ComposerProps {
  session: SessionView;
  onOpenSettings: () => void;
  /** A reply is streaming: Enter keeps the text and sends nothing (one turn at a time). */
  busy: boolean;
  /** Sends the text, typed or spoken, and its image; true when it was stored, so the composer can clear. */
  onSend: (text: string, attachmentId: string | null, via: Via) => Promise<boolean>;
  onStop: (() => void) | undefined;
  /**
   * The composer hands over how to put a message a 401 took back into the box. It is called
   * straight from the turn event, so the merged text is in place (and saved against the new
   * revision) before the gate can unmount the composer.
   */
  onRestorer: (restore: Restorer | undefined) => void;
  /** The composer's box, for keeping it still while the thread grows (bug-027). */
  boxRef: RefObject<HTMLDivElement | null>;
}

/** Enter sends, Shift+Enter adds a line (architecture "The composer"); Stop while it streams. */
function ReplyComposer({
  session,
  onOpenSettings,
  busy,
  onSend,
  onStop,
  onRestorer,
  boxRef,
}: ComposerProps) {
  const [state, setState] = useState(() => composerStart(session.draft, session.draftRev));
  // The same state, readable at once from event handlers (render reads `state`).
  const current = useRef(state);
  const dispatch = useCallback((action: ComposerAction): ComposerState => {
    const next = composerReducer(current.current, action);
    current.current = next;
    setState(next);
    return next;
  }, []);
  const rev = useCallback(() => current.current.rev, []);
  // The box now shows this version: a key can only be typed against it or a later one, so the
  // changes it shows needn't be kept for replay.
  useEffect(() => {
    dispatch({ type: 'seen', version: state.version });
  }, [dispatch, state.version]);
  const [failed, setFailed] = useState(false);
  const onResult = useCallback((outcome: SaveOutcome) => {
    setFailed(outcome === 'failed');
  }, []);
  const { schedule, flush, take } = useDraftSaver(session.id, rev, onResult);
  const note = lengthNote(state.text.length);
  const image = useAttachment(session.id);
  const restoreImage = image.restore;

  useEffect(() => {
    onRestorer((unsent) => {
      // Whatever was waiting to be saved is in the merged text, saved against the new revision.
      take();
      schedule(dispatch({ type: 'restored', unsent }).text);
      if (unsent.attachmentId !== undefined) restoreImage(unsent.attachmentId);
    });
    return () => {
      onRestorer(undefined);
    };
  }, [onRestorer, take, schedule, dispatch, restoreImage]);

  async function send(value: string, via: Via = 'typed') {
    // main clears the stored draft with the send; a pending save must not write it back.
    take();
    dispatch({ type: 'sending', value });
    // Spoken replies are text-only (bug-018): a pending image waits for the next typed send.
    // A typed one takes an image pasted just before Enter, even one still being added.
    const attachmentId = via === 'voice' ? null : await image.settled();
    const sent = await onSend(value, attachmentId, via);
    if (sent) image.clearIf(attachmentId);
    const next = dispatch({ type: 'sendDone', sent });
    if (!sent) schedule(next.text);
  }

  return (
    <div
      ref={boxRef}
      className="composer"
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        image.attach(e.dataTransfer.files);
      }}
    >
      {image.attachmentId !== null && (
        <PendingAttachment id={image.attachmentId} onRemove={image.clear} />
      )}
      {image.adding && (
        <p className="muted small" data-testid="attachment-adding">
          Adding image…
        </p>
      )}
      <label htmlFor="reply" className="visually-hidden">
        Reply in your own words
      </label>
      <textarea
        id="reply"
        rows={3}
        placeholder="Reply in your own words"
        maxLength={MAX_TURN_TEXT}
        value={state.text}
        aria-describedby="reply-hint"
        onChange={(e) => {
          // state is what the box was rendered from: the version its text belongs to.
          schedule(dispatch({ type: 'typed', text: e.target.value, version: state.version }).text);
        }}
        onKeyDown={(e) => {
          const action = composerKeyAction(
            { key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing },
            e.currentTarget.value,
          );
          if (action === 'type') return;
          e.preventDefault();
          if (action === 'send' && !busy && state.sending === null)
            void send(e.currentTarget.value);
        }}
        onBlur={flush}
        onPaste={(e) => {
          if (e.clipboardData.files.length === 0) return;
          e.preventDefault();
          image.attach(e.clipboardData.files);
        }}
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
        <MicButton
          onOpenSettings={onOpenSettings}
          onTranscript={(said, sendNow) => {
            // A spoken reply sends after the pause, unless review-first is on or one can't go now.
            const next = dispatch({ type: 'added', add: (text) => withTranscript(text, said) });
            if (sendNow && !busy && next.sending === null) void send(next.text, 'voice');
            else schedule(next.text);
          }}
        />
      </div>
      {note !== undefined && (
        <p className="muted small count" data-testid="reply-count">
          {note}
        </p>
      )}
      {image.problem !== null && (
        <p role="alert" data-testid="attachment-problem">
          {image.problem}
        </p>
      )}
      {failed && <p role="alert">{DRAFT_NOT_SAVED}</p>}
      {!failed && state.truncated && <p role="alert">{DRAFT_TRUNCATED}</p>}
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
  restore: RefObject<Restorer | undefined>,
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
        restore.current?.(data.payload.unsent);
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
    async (text: string, attachmentId: string | null, via: Via): Promise<boolean> => {
      const bridge = window.apoco;
      if (bridge === undefined) return false;
      const image = attachmentId === null ? {} : { attachmentId };
      try {
        const r = SessionSendResultSchema.parse(
          await bridge.sendMessage({ sessionId, text, via, ...image }),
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
  const restore = useRef<Restorer | undefined>(undefined);
  const onRestorer = useCallback((fn: Restorer | undefined) => {
    restore.current = fn;
  }, []);
  const { state, send, stop, respond } = useThread(session.id, startTurn, restore);
  const messages = visibleMessages(state.messages, session.originText);
  const threadRef = useRef<HTMLOListElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  useComposerStaysPut(threadRef, composerRef);

  return (
    <div className="session">
      <button type="button" className="back" onClick={onBack}>
        ← Home
      </button>
      <header className="pinned">
        <p className="muted small">Your question</p>
        <h1 className="pinned-question" data-testid="pinned-question">
          {session.originText}
        </h1>
      </header>
      <ol ref={threadRef} className="thread" aria-label="Conversation">
        {messages.map((m) => (
          <li key={m.id} className={`message ${m.role}`} data-testid={`message-${m.role}`}>
            {m.role === 'tutor' ? (
              <div className="message-text markdown">
                <TutorMarkdown text={m.text} id={m.id} />
              </div>
            ) : (
              <>
                {m.attachmentId !== undefined && <AttachmentImage id={m.attachmentId} />}
                <p className="message-text">{m.text}</p>
              </>
            )}
            {m.interrupted && (
              <p className="muted small" data-testid="interrupted">
                Stopped before the tutor finished.
              </p>
            )}
          </li>
        ))}
        {state.streaming !== null && (
          <li className="message tutor" data-testid="streaming" aria-live="polite">
            <div className="message-text markdown">
              <TutorMarkdown text={state.streaming.text} id={state.streaming.turnId} />
            </div>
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
        boxRef={composerRef}
      />
    </div>
  );
}
