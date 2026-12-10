// Type-only: the renderer's bundler can't resolve .js value imports between shared files.
import type { VoiceStatus } from './ipc.js';
import type { ListenResult } from './listenIpc.js';

/**
 * What the composer's mic can do right now:
 * - ready: both models are added and passed this run's check
 * - checking: none failed, but the launch check (or the first status load) isn't done
 * - not-set-up: a model is not added, missing or changed
 */
export type MicAvailability = 'ready' | 'checking' | 'not-set-up';

export function micAvailability(status: VoiceStatus | undefined): MicAvailability {
  if (status === undefined) return 'checking';
  const models = [status.whisper, status.piper];
  if (models.every((m) => m?.state === 'ok')) return 'ready';
  const pending = models.every((m) => m?.state === 'ok' || m?.state === 'checking');
  return pending ? 'checking' : 'not-set-up';
}

/**
 * The mic's own state. Voice mode can be on only while ready, and a notice shows only while
 * it isn't. While it is on, a Hold to talk control records.
 */
export type MicState =
  | { readonly on: boolean; readonly notice: null }
  | { readonly on: false; readonly notice: Exclude<MicAvailability, 'ready'> };

export const MIC_OFF: MicState = { on: false, notice: null };

/** A tap: toggles voice mode when ready, otherwise says why it can't turn on. */
export function tapMic(state: MicState, availability: MicAvailability): MicState {
  if (availability === 'ready') return { on: !state.on, notice: null };
  return { on: false, notice: availability };
}

/** Keeps the mic honest when the status changes under it (a check finishes, a model is added). */
export function settleMic(state: MicState, availability: MicAvailability): MicState {
  if (availability === 'ready') return state.notice === null ? state : MIC_OFF;
  if (state.notice === null) return MIC_OFF;
  if (state.notice === 'checking' && availability === 'not-set-up')
    return { on: false, notice: 'not-set-up' };
  return state;
}

/** The composer's limit (sessionIpc MAX_TURN_TEXT; a type-only import can't carry a value). */
const COMPOSER_MAX = 20_000;

/** What the window does with main's answer to a chunk or a release. */
export type HeardAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'text'; readonly text: string; readonly send: boolean }
  | { readonly kind: 'problem' }
  | { readonly kind: 'stop' };

/**
 * A transcript goes to the composer and is sent at once unless review-first is on; a failed
 * or refused transcription says it couldn't hear that; a listen that is over (released,
 * replaced, idle, too long) stops the capture.
 */
export function heardAction(result: ListenResult, reviewFirst: boolean): HeardAction {
  if (!result.ok) return { kind: 'stop' };
  if (result.transcript === null) return { kind: 'none' };
  if (!result.transcript.ok) return { kind: 'problem' };
  return { kind: 'text', text: result.transcript.text, send: !reviewFirst };
}

/** The composer's text with a transcript added: after a space, or alone if it was blank. */
export function withTranscript(current: string, text: string): string {
  const typed = current.trimEnd();
  return (typed.trim() === '' ? text : `${typed} ${text}`).slice(0, COMPOSER_MAX);
}

/**
 * Home's ask box with a transcript: added to the box and asked unless review-first is on.
 * Once a question is being asked the screen is about to close, so a transcript is not taken
 * (and Home stops the mic then): it can't silently vanish with the box.
 */
export function askTranscript(
  box: { readonly text: string; readonly asking: boolean },
  said: string,
  send: boolean,
): { readonly text: string; readonly ask: string | null } {
  if (box.asking) return { text: box.text, ask: null };
  const text = withTranscript(box.text, said);
  return { text, ask: send ? text : null };
}
