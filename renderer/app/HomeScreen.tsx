import { useEffect, useRef, useState } from 'react';
import { composerKeyAction } from '../../src/shared/composer';
import { HealthReportSchema, type ApocoBridge, type HealthReport } from '../../src/shared/ipc';
import {
  MAX_TURN_TEXT,
  OpenQuestionsResultSchema,
  TOO_LONG_TO_ASK,
  lengthNote,
  questionTooLong,
  SessionGetResultSchema,
  SessionViewSchema,
  type OpenQuestion,
  type SessionView,
} from '../../src/shared/sessionIpc';
import { askTranscript } from '../../src/shared/voiceMic';
import { MicButton } from './MicButton';
import { SessionScreen } from './SessionScreen';
import './HomeScreen.css';

declare global {
  interface Window {
    apoco?: ApocoBridge;
  }
}

const NO_BRIDGE = 'Open Apoco from the Mac app, not a browser.';
const NO_DB = 'The app could not reach its database.';
const NOT_STARTED = 'Couldn’t start that question. It’s still here; press Enter to try again.';
const NOT_OPENED = 'Couldn’t open that question. Try again.';

class NoBridgeError extends Error {}

function bridge(): ApocoBridge {
  const b = window.apoco;
  if (b === undefined) throw new NoBridgeError();
  return b;
}

async function loadHealth(): Promise<HealthReport> {
  return HealthReportSchema.parse(await bridge().health());
}

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; report: HealthReport }
  | { kind: 'error'; message: string };

function Health() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let live = true;
    loadHealth()
      .then((report) => {
        if (live) setState({ kind: 'ready', report });
      })
      .catch((error: unknown) => {
        if (live)
          setState({ kind: 'error', message: error instanceof NoBridgeError ? NO_BRIDGE : NO_DB });
      });
    return () => {
      live = false;
    };
  }, []);

  return (
    <>
      {state.kind === 'loading' && <p className="muted">Checking…</p>}
      {state.kind === 'ready' && (
        <p className="status" data-testid="health">
          Database {state.report.db} · schema v{state.report.schemaVersion}
        </p>
      )}
      {state.kind === 'error' && <p role="alert">{state.message}</p>}
    </>
  );
}

/** Enter asks (opens an ask session), Shift+Enter adds a line, blank input does nothing. */
function AskComposer({
  onOpen,
  onOpenSettings,
}: {
  onOpen: (session: SessionView) => void;
  onOpenSettings: () => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  // Set the moment a question starts going out, before the re-render: transcripts read it.
  const asking = useRef(false);
  const [error, setError] = useState<string | undefined>();
  const note = lengthNote(text.length);

  async function ask(question: string) {
    if (questionTooLong(question)) {
      setError(TOO_LONG_TO_ASK);
      return;
    }
    asking.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const session = SessionViewSchema.parse(
        await bridge().createSession({ kind: 'ask', originText: question }),
      );
      onOpen(session);
    } catch (e: unknown) {
      setError(e instanceof NoBridgeError ? NO_BRIDGE : NOT_STARTED);
      asking.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="composer">
      <label htmlFor="ask" className="visually-hidden">
        What’s on your mind?
      </label>
      <textarea
        id="ask"
        rows={2}
        placeholder="What’s on your mind?"
        maxLength={MAX_TURN_TEXT}
        value={text}
        readOnly={busy}
        aria-describedby="ask-hint"
        onChange={(e) => {
          setText(e.target.value);
          if (error === TOO_LONG_TO_ASK && !questionTooLong(e.target.value)) setError(undefined);
        }}
        onKeyDown={(e) => {
          const action = composerKeyAction(
            { key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing },
            e.currentTarget.value,
          );
          if (action === 'type') return;
          e.preventDefault();
          if (action === 'send' && !busy) void ask(e.currentTarget.value);
        }}
      />
      <div className="composer-foot">
        <p id="ask-hint" className="muted small">
          Enter to ask · Shift+Enter for a new line
        </p>
        <MicButton
          onOpenSettings={onOpenSettings}
          // While a question goes out the mic is off: a transcript then would be lost.
          listening={!busy}
          onTranscript={(said, sendNow) => {
            // A spoken question is asked after the pause, unless review-first is on.
            const next = askTranscript({ text, asking: asking.current }, said, sendNow);
            setText(next.text);
            if (next.ask !== null) void ask(next.ask);
          }}
        />
      </div>
      {note !== undefined && (
        <p className="muted small count" data-testid="ask-count">
          {note}
        </p>
      )}
      {error !== undefined && <p role="alert">{error}</p>}
    </div>
  );
}

/** Open ask sessions to come back to, with whatever was left unsent in them. */
function OpenQuestions({ onOpen }: { onOpen: (session: SessionView) => void }) {
  const [rows, setRows] = useState<OpenQuestion[]>([]);
  const [error, setError] = useState(false);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(async () => OpenQuestionsResultSchema.parse(await bridge().openQuestions()))
      .then((r) => {
        if (live) setRows(r);
      })
      .catch(() => {
        // Health already says when the bridge or database is missing.
      });
    return () => {
      live = false;
    };
  }, []);

  async function open(id: string) {
    setError(false);
    try {
      const session = SessionGetResultSchema.parse(await bridge().getSession(id));
      if (session === null) setError(true);
      else onOpen(session);
    } catch {
      setError(true);
    }
  }

  if (rows.length === 0) return null;
  return (
    <section className="questions" aria-labelledby="questions-h">
      <h2 id="questions-h">Your questions</h2>
      <ul>
        {rows.map((row) => (
          <li key={row.id}>
            <button type="button" onClick={() => void open(row.id)}>
              {row.originText}
            </button>
          </li>
        ))}
      </ul>
      {error && <p role="alert">{NOT_OPENED}</p>}
    </section>
  );
}

export function HomeScreen({ onOpenSettings }: { onOpenSettings: () => void }) {
  // asked: opened by asking just now, so the tutor's first reply starts on open.
  const [open, setOpen] = useState<{ session: SessionView; asked: boolean } | undefined>();

  if (open !== undefined)
    return (
      <SessionScreen
        session={open.session}
        startTurn={open.asked}
        onOpenSettings={onOpenSettings}
        onBack={() => {
          setOpen(undefined);
        }}
      />
    );

  return (
    <>
      <h1>Apoco</h1>
      <p className="muted">A tutor that asks until you work it out.</p>
      <Health />
      <AskComposer
        onOpen={(session) => {
          setOpen({ session, asked: true });
        }}
        onOpenSettings={onOpenSettings}
      />
      <OpenQuestions
        onOpen={(session) => {
          setOpen({ session, asked: false });
        }}
      />
    </>
  );
}
