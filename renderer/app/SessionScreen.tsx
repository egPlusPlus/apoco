import { useCallback, useEffect, useRef, useState } from 'react';
import { SessionDraftResultSchema, type SessionView } from '../../src/shared/sessionIpc';

/** How long typing must pause before the draft is written to sessions.draft. */
const DRAFT_SAVE_MS = 300;
const DRAFT_NOT_SAVED = 'Couldn’t save your unsent text. It’s still here; keep it open.';

/**
 * Saves the composer's text to sessions.draft once typing pauses, and on blur or unmount,
 * so it survives quitting. Saves go out in order, so the last one wins.
 */
function useDraftSaver(sessionId: string, onResult: (saved: boolean) => void) {
  const pending = useRef<{ timer: number; draft: string } | undefined>(undefined);

  const flush = useCallback(() => {
    const p = pending.current;
    if (p === undefined) return;
    window.clearTimeout(p.timer);
    pending.current = undefined;
    const bridge = window.apoco;
    if (bridge === undefined) {
      onResult(false);
      return;
    }
    bridge
      .saveDraft({ sessionId, draft: p.draft })
      .then((r) => {
        onResult(SessionDraftResultSchema.parse(r).saved);
      })
      .catch(() => {
        onResult(false);
      });
  }, [sessionId, onResult]);

  const schedule = useCallback(
    (draft: string) => {
      if (pending.current !== undefined) window.clearTimeout(pending.current.timer);
      pending.current = { draft, timer: window.setTimeout(flush, DRAFT_SAVE_MS) };
    },
    [flush],
  );

  useEffect(() => flush, [flush]);
  return { schedule, flush };
}

function ReplyComposer({ session }: { session: SessionView }) {
  const [text, setText] = useState(session.draft);
  const [failed, setFailed] = useState(false);
  const onResult = useCallback((saved: boolean) => {
    setFailed(!saved);
  }, []);
  const { schedule, flush } = useDraftSaver(session.id, onResult);

  return (
    <div className="composer">
      <label htmlFor="reply" className="visually-hidden">
        Reply in your own words
      </label>
      <textarea
        id="reply"
        rows={3}
        placeholder="Reply in your own words"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          schedule(e.target.value);
        }}
        onBlur={flush}
      />
      {failed && <p role="alert">{DRAFT_NOT_SAVED}</p>}
    </div>
  );
}

/** One session: its question pinned above the thread (sessions.origin_text), then the composer. */
export function SessionScreen({ session, onBack }: { session: SessionView; onBack: () => void }) {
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
      <ReplyComposer key={session.id} session={session} />
    </>
  );
}
