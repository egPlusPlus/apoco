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
