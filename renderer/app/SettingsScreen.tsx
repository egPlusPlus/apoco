import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import {
  KeyRemoveResultSchema,
  KeySetResultSchema,
  KeyTestResultSchema,
  type KeySaveError,
  type KeyStatus,
  type KeyTestError,
} from '../../src/shared/ipc';
import type { KeyView } from '../../src/shared/keyGate';
import { BuilderSection } from './AgentsScreen';
import { UsageSection } from './UsageSection';
import { VoiceSection } from './VoiceSection';
import './SettingsScreen.css';

const SAVE_ERROR: Record<KeySaveError, string> = {
  malformed: 'That doesn’t look like a Claude API key. Keys start with sk-ant-.',
  rejected: 'Anthropic rejected that key. Nothing was saved.',
  unreachable:
    'Couldn’t reach Anthropic, so nothing was saved. Check your connection and try again.',
  failed: 'Anthropic couldn’t check that key right now. Nothing was saved; try again.',
  'storage-failed':
    'Couldn’t write the key on this Mac. Nothing was saved; any earlier key is kept.',
  'encryption-unavailable':
    'This Mac can’t encrypt the key right now, so it wasn’t saved. Apoco never stores it unencrypted.',
};
const TEST_ERROR: Record<KeyTestError, string> = {
  missing: 'No key is saved.',
  unreadable: 'This Mac couldn’t decrypt the saved key. Paste it again to keep going.',
  'encryption-unavailable':
    'This Mac can’t unlock the saved key right now. Check the Keychain, then try again.',
  rejected: 'Anthropic rejected the saved key. Paste a working one to keep going.',
  unreachable: 'Couldn’t reach Anthropic. Check your connection and try again.',
  failed: 'Anthropic couldn’t check the key right now. Try again.',
};
const EMPTY = 'Paste your key first.';
const SAVED = 'Anthropic accepted the key. It’s saved, encrypted, on this Mac.';
const CONNECTED = 'Connected. Anthropic accepted the saved key.';
const REMOVED = 'Key removed from this Mac.';
const REMOVE_FAILED = 'Couldn’t remove the key from this Mac. It’s still saved; try again.';
const REMOVE_PARTIAL =
  'The key is gone, but Apoco couldn’t finish tidying up. Save a key to go on.';
const NO_BRIDGE = 'Open Apoco from the Mac app, not a browser.';
const BROKE = 'Something went wrong saving the key. Nothing was saved.';
const TEST_BROKE = 'Something went wrong testing the key. Try again.';
const REMOVE_BROKE = 'Something went wrong removing the key. Try again.';

interface Message {
  kind: 'error' | 'info';
  text: string;
}

type Busy = 'save' | 'test' | 'remove' | undefined;

function savedText(status: KeyStatus): string | undefined {
  switch (status.state) {
    case 'ok':
      return `Key saved · ending in ${status.last4}`;
    case 'invalid':
      return `The saved key isn’t working · ending in ${status.last4}`;
    case 'missing':
      return undefined;
  }
}

/** A status line: an alert when it's an error, a polite status otherwise. */
function Line({
  id,
  testId,
  message,
}: {
  id?: string;
  testId: string;
  message: Message | undefined;
}) {
  return (
    <p
      id={id}
      className={message?.kind === 'error' ? 'key-msg error' : 'key-msg'}
      role={message?.kind === 'error' ? 'alert' : 'status'}
      data-testid={testId}
    >
      {message?.text ?? ''}
    </p>
  );
}

/** The in-app confirmation for Remove. Opens with Cancel focused; Escape cancels. */
function ConfirmRemove({ onCancel, onRemove }: { onCancel: () => void; onRemove: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancel.current?.focus();
  }, []);
  return (
    <div
      className="key-confirm"
      role="alertdialog"
      aria-label="Remove API key"
      aria-describedby="key-confirm-text"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <p id="key-confirm-text">
        Remove the key from this Mac? Apoco stops working until you add one again. Your courses,
        notes and progress are kept.
      </p>
      <div className="key-confirm-actions">
        <button ref={cancel} type="button" className="quiet" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="primary danger" onClick={onRemove}>
          Remove key
        </button>
      </div>
    </div>
  );
}

interface KeySectionProps {
  keyView: KeyView;
  onKeyStatus: (status: KeyStatus) => void;
}

function KeySection({ keyView, onKeyStatus }: KeySectionProps) {
  const input = useRef<HTMLInputElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState<Busy>();
  const [message, setMessage] = useState<Message | undefined>();
  const [testMessage, setTestMessage] = useState<Message | undefined>();
  const [confirming, setConfirming] = useState(false);

  const status = keyView.kind === 'known' ? keyView.status : undefined;
  const shown =
    message ?? (keyView.kind === 'no-bridge' ? { kind: 'error', text: NO_BRIDGE } : undefined);

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = input.current;
    const bridge = window.apoco;
    if (field === null) return;
    // Read once, then clear: the key leaves the window over IPC and is not kept here.
    const text = field.value;
    field.value = '';
    if (bridge === undefined) {
      setMessage({ kind: 'error', text: NO_BRIDGE });
      return;
    }
    if (text.trim() === '') {
      setMessage({ kind: 'error', text: EMPTY });
      return;
    }
    setBusy('save');
    setMessage(undefined);
    setTestMessage(undefined);
    try {
      const result = KeySetResultSchema.parse(await bridge.setKey(text));
      if (result.ok) {
        onKeyStatus(result.status);
        setMessage({ kind: 'info', text: SAVED });
      } else {
        setMessage({ kind: 'error', text: SAVE_ERROR[result.error] });
      }
    } catch {
      setMessage({ kind: 'error', text: BROKE });
    } finally {
      setBusy(undefined);
    }
  }

  async function test() {
    const bridge = window.apoco;
    if (bridge === undefined) return;
    setBusy('test');
    setTestMessage(undefined);
    try {
      const result = KeyTestResultSchema.parse(await bridge.testKey());
      onKeyStatus(result.status);
      setTestMessage(
        result.ok
          ? { kind: 'info', text: CONNECTED }
          : { kind: 'error', text: TEST_ERROR[result.error] },
      );
    } catch {
      setTestMessage({ kind: 'error', text: TEST_BROKE });
    } finally {
      setBusy(undefined);
    }
  }

  async function remove() {
    const bridge = window.apoco;
    setConfirming(false);
    if (bridge === undefined) return;
    setBusy('remove');
    setMessage(undefined);
    setTestMessage(undefined);
    try {
      const result = KeyRemoveResultSchema.parse(await bridge.removeKey());
      onKeyStatus(result.status);
      if (result.ok) setMessage({ kind: 'info', text: REMOVED });
      else
        setMessage({
          kind: 'error',
          text: result.status.state === 'missing' ? REMOVE_PARTIAL : REMOVE_FAILED,
        });
    } catch {
      setMessage({ kind: 'error', text: REMOVE_BROKE });
    } finally {
      setBusy(undefined);
    }
  }

  const saved = status === undefined ? undefined : savedText(status);

  return (
    <section className="card" aria-labelledby="key-h">
      <div>
        <h2 id="key-h">Claude API key</h2>
        <p className="muted small">
          Required. The tutor, grader and verifier all run on Claude, so nothing works without it.
        </p>
      </div>
      {saved !== undefined && (
        <div className="key-held">
          <p className="key-saved" data-testid="key-status">
            <span className={status?.state === 'invalid' ? 'dot bad' : 'dot'} aria-hidden="true" />
            {saved}
          </p>
          <div className="key-actions">
            <button
              type="button"
              className="secondary"
              disabled={busy !== undefined}
              onClick={() => void test()}
            >
              {busy === 'test' ? 'Testing…' : 'Test connection'}
            </button>
            <button
              ref={removeButton}
              type="button"
              className="quiet danger-text"
              disabled={busy !== undefined || confirming}
              onClick={() => {
                setConfirming(true);
              }}
            >
              Remove
            </button>
          </div>
          <Line testId="key-test-message" message={testMessage} />
          {confirming && (
            <ConfirmRemove
              onCancel={() => {
                setConfirming(false);
                // The Remove button re-enables on this render; focus it on the next frame.
                requestAnimationFrame(() => removeButton.current?.focus());
              }}
              onRemove={() => void remove()}
            />
          )}
        </div>
      )}
      <form className="key-form" onSubmit={(e) => void save(e)}>
        <label htmlFor="api-key">API key</label>
        <div className="key-row">
          <input
            ref={input}
            id="api-key"
            name="api-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="sk-ant-…"
            aria-describedby="key-msg"
            disabled={busy !== undefined}
            onInput={() => {
              if (message?.kind === 'error') setMessage(undefined);
            }}
          />
          <button type="submit" className="primary" disabled={busy !== undefined}>
            {busy === 'save' ? 'Checking…' : 'Save key'}
          </button>
        </div>
        <Line id="key-msg" testId="key-message" message={shown} />
        <p className="muted small">Create one in the Claude Console under API keys.</p>
      </form>
      <ul className="key-facts">
        <li>
          Encrypted with your Mac’s Keychain, never kept in tutor.db, backups, exports or logs.
        </li>
        <li>Sent only to api.anthropic.com, over HTTPS.</li>
        <li>Never shown again in full. You’ll only see its last 4 characters.</li>
      </ul>
    </section>
  );
}

interface SettingsProps extends KeySectionProps {
  builder: boolean;
  onBuilder: (on: boolean) => void;
}

export function SettingsScreen({ builder, onBuilder, ...props }: SettingsProps) {
  return (
    <>
      <h1>Settings</h1>
      <KeySection {...props} />
      <VoiceSection />
      <UsageSection />
      <BuilderSection on={builder} onChange={onBuilder} />
    </>
  );
}
