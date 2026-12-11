import { KeyStatusSchema } from '../../src/shared/ipc';
import { watchKeyPushes, watchKeyStatus, type KeyView } from '../../src/shared/keyGate';
import './KeyGate.css';

/**
 * Reports the key's status from main through onView (see watchKeyStatus), or no-bridge outside
 * the Mac app. Returns a function that stops reporting.
 */
export function watchKeyView(onView: (view: KeyView) => void): () => void {
  const bridge = window.apoco;
  if (bridge === undefined) {
    onView({ kind: 'no-bridge' });
    return () => undefined;
  }
  return watchKeyStatus(
    () => bridge.keyStatus(),
    (raw) => KeyStatusSchema.parse(raw),
    onView,
  );
}

/** Reports each key status main pushes (see watchKeyPushes). Returns a function that stops. */
export function watchKeyChanges(onView: (view: KeyView) => void): () => void {
  const bridge = window.apoco;
  if (bridge === undefined) return () => undefined;
  return watchKeyPushes(
    (listener) => bridge.onKeyStatus(listener),
    (raw) => KeyStatusSchema.parse(raw),
    onView,
  );
}

/** Shown instead of every screen but Settings while there is no working key. */
export function KeyGate({ onOpenSettings }: { onOpenSettings: () => void }) {
  return (
    <div className="key-gate" data-testid="key-gate">
      <div className="key-gate-icon" aria-hidden="true">
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="8" cy="15" r="4" />
          <path d="M10.8 12.2L20 3M16 7l3 3M14 9l2 2" />
        </svg>
      </div>
      <h1>Add your Claude API key to start</h1>
      <p className="muted">
        The tutor, grader and verifier all run on Claude. Your key is encrypted with your Mac’s
        Keychain and only sent to Anthropic.
      </p>
      <button type="button" className="primary" onClick={onOpenSettings}>
        Open settings
      </button>
    </div>
  );
}
