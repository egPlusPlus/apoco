// Type-only: the renderer's bundler can't resolve './ipc.js' to ipc.ts, so values are passed in.
import type { KeyStatus } from './ipc.js';

/**
 * What the window knows about the key: still asking main, main's answer, main slow to answer
 * (still listening), or no bridge at all.
 */
export type KeyView =
  | { kind: 'loading' }
  | { kind: 'known'; status: KeyStatus }
  | { kind: 'timed-out' }
  | { kind: 'no-bridge' };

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
 * Asks main for the key's status once and reports what the window should show, through
 * onView. An answer parse throws on, or an error, counts as no key (the gate is the safe
 * side). With no answer within KEY_STATUS_TIMEOUT_MS it reports timed-out, so the window shows
 * the gate rather than nothing, and keeps listening: a late answer is still reported. Returns
 * a function that stops all reporting.
 */
export function watchKeyStatus(
  ask: () => Promise<unknown>,
  parse: (raw: unknown) => KeyStatus,
  onView: (view: KeyView) => void,
): () => void {
  let live = true;
  const timer = setTimeout(() => {
    if (live) onView({ kind: 'timed-out' });
  }, KEY_STATUS_TIMEOUT_MS);
  void ask()
    .then((raw): KeyView => ({ kind: 'known', status: parse(raw) }))
    .catch(() => NO_KEY)
    .then((view) => {
      clearTimeout(timer);
      if (live) onView(view);
    });
  return () => {
    live = false;
    clearTimeout(timer);
  };
}

/**
 * The view after watchKeyStatus reports next. It only replaces loading or timed-out: once
 * Settings has reported a status (a save, test or remove), a late answer from launch is stale.
 */
export function takeStatusAnswer(prev: KeyView, next: KeyView): KeyView {
  return prev.kind === 'loading' || prev.kind === 'timed-out' ? next : prev;
}

/**
 * Reports each key status main pushes without being asked (a 401 mid-session made the key
 * invalid: key-04), so the gate shows without a reload. A push that doesn't parse is dropped:
 * the window keeps what it had. Returns a function that stops reporting.
 */
export function watchKeyPushes(
  subscribe: (listener: (raw: unknown) => void) => () => void,
  parse: (raw: unknown) => KeyStatus,
  onView: (view: KeyView) => void,
): () => void {
  let live = true;
  const unsubscribe = subscribe((raw) => {
    let status: KeyStatus;
    try {
      status = parse(raw);
    } catch {
      return;
    }
    if (live) onView({ kind: 'known', status });
  });
  return () => {
    live = false;
    unsubscribe();
  };
}

/**
 * The view after main pushes a status. Unlike a launch answer (takeStatusAnswer), a push always
 * wins: main sends it when the status changes, so it is newer than anything the window holds.
 */
export function takePushedStatus(_prev: KeyView, pushed: KeyView): KeyView {
  return pushed;
}
