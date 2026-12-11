import { useEffect, useState } from 'react';
import {
  NotesPickResultSchema,
  NotesViewSchema,
  type NoteFailure,
  type NoteFile,
  type NotesFolderState,
  type NotesPickError,
  type NotesView,
} from '../../src/shared/notesIpc';
import './NotesScreen.css';

/** How often the screen asks main for the folder's files while it is open. */
const POLL_MS = 1_000;

const NO_BRIDGE = 'Open Apoco from the Mac app, not a browser.';
const BROKE = 'Something went wrong. Your notes folder wasn’t changed.';
const LOAD_FAILED = 'Couldn’t load your notes. Apoco will keep trying.';

/** What a refusal says. 'canceled' says nothing: closing the dialog is not an error. */
const PICK_ERROR: Record<Exclude<NotesPickError, 'canceled'>, string> = {
  'not-a-folder': 'That isn’t a folder anymore. Choose another one.',
  unreadable: 'Apoco can’t read that folder. Check its permissions and try again.',
  'overlaps-app-data':
    'That folder holds Apoco’s own data, or sits inside it. Choose the folder your notes are in.',
  'storage-failed': 'Couldn’t save your choice. Your notes folder wasn’t changed.',
  malformed: BROKE,
};

const STATE_TEXT: Record<NotesFolderState, string> = {
  scanning: 'Reading the folder…',
  watching: 'Watching for changes. Apoco never changes your files.',
  unavailable:
    'Can’t reach this folder right now. Your recorded notes are kept; Apoco will try again.',
  'too-many-files': 'This folder holds too many files to watch. Choose a smaller one.',
};

const FILE_STATE: Record<NoteFile['state'], string> = {
  queued: 'Queued for extraction',
  current: 'Up to date',
  failed: 'Couldn’t be read',
};

/** Why a note couldn't be read; each waits for the file to change before it is tried again. */
const FAILURE_TEXT: Record<NoteFailure, string> = {
  'too-large': 'Too long to extract. Split it into smaller notes.',
  'cut-off': 'The extraction was cut off twice. Shorter notes extract more reliably.',
  refused: 'Claude declined to extract it, twice.',
  'unusable-reply': 'The extraction came back unusable, twice.',
  rejected: 'The request for this note was refused, twice.',
  'not-saved': 'The extraction couldn’t be saved, twice.',
};

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export function NotesScreen() {
  const [view, setView] = useState<NotesView | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const bridge = window.apoco;
    // Without the bridge, Choose says so; there is nothing to load.
    if (bridge === undefined) return;
    let live = true;
    const load = async () => {
      try {
        const next = NotesViewSchema.parse(await bridge.notes());
        if (live) setView(next);
      } catch {
        if (live) setError(LOAD_FAILED);
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  async function choose() {
    const bridge = window.apoco;
    if (bridge === undefined) {
      setError(NO_BRIDGE);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = NotesPickResultSchema.parse(await bridge.pickNotesFolder());
      if (result.ok) setView(result.view);
      else if (result.error !== 'canceled') setError(PICK_ERROR[result.error]);
    } catch {
      setError(BROKE);
    } finally {
      setBusy(false);
    }
  }

  const folder = view?.folder ?? null;

  return (
    <>
      <h1>Notes</h1>
      <section className="card" aria-labelledby="notes-folder-h">
        <div>
          <h2 id="notes-folder-h">Notes folder</h2>
          <p className="muted small">
            Apoco reads the Markdown, text and PDF files in this folder and the folders inside it,
            and notices when they change. It never writes, moves or deletes anything there.
          </p>
        </div>
        {folder !== null && (
          <div>
            <p className="key-saved" data-testid="notes-folder">
              <span
                className={folder.state === 'watching' ? 'dot' : 'dot off'}
                aria-hidden="true"
              />
              <span className="mono">{folder.name}</span>
            </p>
            <p className="muted small" data-testid="notes-folder-state">
              {STATE_TEXT[folder.state]}
            </p>
          </div>
        )}
        <div>
          <button type="button" className="secondary" disabled={busy} onClick={() => void choose()}>
            {busy ? 'Choosing…' : folder === null ? 'Choose notes folder…' : 'Change folder…'}
          </button>
        </div>
        <p
          className={error === undefined ? 'key-msg' : 'key-msg error'}
          role={error === undefined ? 'status' : 'alert'}
          data-testid="notes-message"
        >
          {error ?? ''}
        </p>
      </section>
      {view !== undefined && folder !== null && (
        <section className="card" aria-labelledby="notes-files-h">
          <div>
            <h2 id="notes-files-h">Files</h2>
            <p className="muted small" data-testid="notes-count">
              {plural(view.total, 'note', 'notes')}
              {view.skipped > 0 &&
                ` · ${plural(view.skipped, 'other file or folder', 'other files or folders')} passed over`}
            </p>
            <p className="muted small" data-testid="notes-extraction">
              {view.extracted.toLocaleString('en-US')} extracted ·{' '}
              {view.queued.toLocaleString('en-US')} queued
              {view.failed > 0 && ` · ${view.failed.toLocaleString('en-US')} couldn’t be read`}
            </p>
          </div>
          {view.files.length > 0 && (
            <ul className="notes-list" aria-label="Notes">
              {view.files.map((file) => (
                <li key={file.id} data-testid="note-file" data-state={file.state}>
                  <span className="mono">{file.path}</span>
                  <span className="muted small">
                    {file.reason === undefined
                      ? FILE_STATE[file.state]
                      : `${FILE_STATE[file.state]}: ${FAILURE_TEXT[file.reason]}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {view.files.length < view.total && (
            <p className="muted small">
              Showing the first {view.files.length.toLocaleString('en-US')}.
            </p>
          )}
        </section>
      )}
    </>
  );
}
