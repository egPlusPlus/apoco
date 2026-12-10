import { KeyStatusSchema } from '../../src/shared/ipc';
import type { KeyView } from '../../src/shared/keyGate';

/** Asks main for the key's status. A broken answer counts as no key: the gate is the safe side. */
export async function loadKeyView(): Promise<KeyView> {
  const bridge = window.apoco;
  if (bridge === undefined) return { kind: 'no-bridge' };
  try {
    return { kind: 'known', status: KeyStatusSchema.parse(await bridge.keyStatus()) };
  } catch {
    return { kind: 'known', status: { state: 'missing' } };
  }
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
