// Type-only: the renderer's bundler can't resolve './ipc.js' to ipc.ts, so values are passed in.
import type { KeyStatus } from './ipc.js';

/** What the window knows about the key: still asking main, main's answer, or no bridge at all. */
export type KeyView =
  { kind: 'loading' } | { kind: 'known'; status: KeyStatus } | { kind: 'no-bridge' };

/** What the main area shows: the screen itself, the key gate, or nothing while main answers. */
export type MainArea = 'screen' | 'gate' | 'wait';

/**
 * Every screen but Settings shows the key gate unless main says the key is ok. Until main has
 * answered, other screens wait, so neither their content nor the gate flashes on launch.
 */
export function mainArea(view: KeyView, onSettings: boolean): MainArea {
  if (onSettings) return 'screen';
  if (view.kind === 'loading') return 'wait';
  return view.kind === 'known' && view.status.state === 'ok' ? 'screen' : 'gate';
}

/** How long the window waits for key:status before showing the gate anyway. */
export const KEY_STATUS_TIMEOUT_MS = 5000;

const NO_KEY: KeyView = { kind: 'known', status: { state: 'missing' } };

/**
 * Asks main for the key's status and checks it with parse (KeyStatusSchema.parse). An answer
 * parse throws on, an error, or no answer within KEY_STATUS_TIMEOUT_MS counts as no key: the
 * gate is the safe side, and never a blank window.
 */
export async function askKeyStatus(
  ask: () => Promise<unknown>,
  parse: (raw: unknown) => KeyStatus,
): Promise<KeyView> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<KeyView>((resolve) => {
    timer = setTimeout(() => {
      resolve(NO_KEY);
    }, KEY_STATUS_TIMEOUT_MS);
  });
  const answer = ask()
    .then((raw): KeyView => ({ kind: 'known', status: parse(raw) }))
    .catch(() => NO_KEY);
  try {
    return await Promise.race([answer, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
