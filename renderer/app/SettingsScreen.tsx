import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import {
  KeySetResultSchema,
  KeyStatusSchema,
  type KeySaveError,
  type KeyStatus,
} from '../../src/shared/ipc';
import { VoiceSection } from './VoiceSection';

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
const EMPTY = 'Paste your key first.';
const SAVED = 'Anthropic accepted the key. It’s saved, encrypted, on this Mac.';
const NO_BRIDGE = 'Open Apoco from the Mac app, not a browser.';
const BROKE = 'Something went wrong saving the key. Nothing was saved.';

class NoBridgeError extends Error {}

async function loadStatus(): Promise<KeyStatus> {
  const bridge = window.apoco;
  if (bridge === undefined) throw new NoBridgeError();
  return KeyStatusSchema.parse(await bridge.keyStatus());
}

type Message = { kind: 'error'; text: string } | { kind: 'saved' };

function savedText(status: KeyStatus): string | undefined {
  return status.state === 'ok' ? `Key saved · ending in ${status.last4}` : undefined;
}

function KeySection() {
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<KeyStatus | undefined>();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | undefined>();

  useEffect(() => {
    let live = true;
    loadStatus()
      .then((s) => {
        if (live) setStatus(s);
      })
      .catch((error: unknown) => {
        if (!live) return;
        if (error instanceof NoBridgeError) setMessage({ kind: 'error', text: NO_BRIDGE });
        else setStatus({ state: 'missing' });
      });
    return () => {
      live = false;
    };
  }, []);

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
    setSaving(true);
    setMessage(undefined);
    try {
      const result = KeySetResultSchema.parse(await bridge.setKey(text));
      if (result.ok) {
        setStatus(result.status);
        setMessage({ kind: 'saved' });
      } else {
        setMessage({ kind: 'error', text: SAVE_ERROR[result.error] });
      }
    } catch {
      setMessage({ kind: 'error', text: BROKE });
    } finally {
      setSaving(false);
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
        <p className="key-saved" data-testid="key-status">
          <span className="dot" aria-hidden="true" />
          {saved}
        </p>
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
            disabled={saving}
            onInput={() => {
              if (message?.kind === 'error') setMessage(undefined);
            }}
          />
          <button type="submit" className="primary" disabled={saving}>
            {saving ? 'Checking…' : 'Save key'}
          </button>
        </div>
        <p
          id="key-msg"
          className={message?.kind === 'error' ? 'key-msg error' : 'key-msg'}
          role={message?.kind === 'error' ? 'alert' : 'status'}
          data-testid="key-message"
        >
          {message === undefined ? '' : message.kind === 'error' ? message.text : SAVED}
        </p>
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

export function SettingsScreen() {
  return (
    <>
      <h1>Settings</h1>
      <KeySection />
      <VoiceSection />
    </>
  );
}
