import { useSyncExternalStore } from 'react';
import { VoiceStatusSchema, type VoiceStatus } from '../../src/shared/ipc';

/** How often to ask again while main is still checking a stored model. */
const CHECKING_POLL_MS = 500;
const EMPTY: VoiceStatus = { whisper: null, piper: null };

/*
 * The window's one copy of voice:status, shared by Settings and every composer's mic. Loaded
 * whenever a component starts watching it, re-asked while a model is 'checking', and replaced
 * at once when Settings adds a model.
 */
let current: VoiceStatus | undefined;
const listeners = new Set<() => void>();
let timer: number | undefined;

function isChecking(s: VoiceStatus): boolean {
  return s.whisper?.state === 'checking' || s.piper?.state === 'checking';
}

function schedule(): void {
  window.clearTimeout(timer);
  timer = undefined;
  if (listeners.size > 0 && current !== undefined && isChecking(current))
    timer = window.setTimeout(load, CHECKING_POLL_MS);
}

/** Replaces the status everyone sees, e.g. with the one a successful add returned. */
export function publishVoiceStatus(status: VoiceStatus): void {
  current = status;
  for (const l of listeners) l();
  schedule();
}

function load(): void {
  const bridge = window.apoco;
  if (bridge === undefined) {
    publishVoiceStatus(EMPTY);
    return;
  }
  bridge
    .voiceStatus()
    .then((s) => {
      publishVoiceStatus(VoiceStatusSchema.parse(s));
    })
    .catch(() => {
      // Keep what we had; with nothing yet, voice reads as not set up.
      publishVoiceStatus(current ?? EMPTY);
    });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  load();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  };
}

/** undefined until the first answer from main. */
export function useVoiceStatus(): VoiceStatus | undefined {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => undefined,
  );
}
