import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DRAFT_TRUNCATED,
  MAX_TURN_TEXT,
  SessionDraftResultSchema,
  fitDraft,
  lengthNote,
  type SessionView,
} from '../../src/shared/sessionIpc';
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
  return { schedule, flush };
}

function ReplyComposer({
  session,
  onOpenSettings,
}: {
  session: SessionView;
  onOpenSettings: () => void;
}) {
  const [text, setText] = useState(session.draft);
  const [failed, setFailed] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const onResult = useCallback((outcome: SaveOutcome) => {
    setFailed(outcome === 'failed');
  }, []);
  const { schedule, flush } = useDraftSaver(session.id, onResult);
  const note = lengthNote(text.length);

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
        onChange={(e) => {
          const fit = fitDraft(e.target.value);
          setText(fit.draft);
          setTruncated(fit.truncated);
          schedule(fit.draft);
        }}
        onBlur={flush}
      />
      <div className="composer-foot">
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

/** One session: its question pinned above the thread (sessions.origin_text), then the composer. */
export function SessionScreen({
  session,
  onBack,
  onOpenSettings,
}: {
  session: SessionView;
  onBack: () => void;
  onOpenSettings: () => void;
}) {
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
      <ReplyComposer key={session.id} session={session} onOpenSettings={onOpenSettings} />
    </>
  );
}
