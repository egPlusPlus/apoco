// Type-only: the renderer's bundler can't resolve .js value imports between shared files.
import type { VoiceStatus } from './ipc.js';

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
 * it isn't. No recording happens yet (voice-02).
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
