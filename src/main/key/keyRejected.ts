import { KeyStatusSchema, keyEvents } from '../../shared/ipc.js';
import type { EventSink } from '../ipcEvents.js';
import type { Logger } from '../log/logger.js';
import type { KeyGeneration, KeyStore } from './keyStore.js';

export interface KeyRejectedDeps {
  readonly keys: Pick<KeyStore, 'markRejected'>;
  /** Every app window (ipcEvents.ts): each shows the gate as soon as the status arrives. */
  readonly events: EventSink;
  readonly log: Pick<Logger, 'error'>;
  /**
   * Runs the push later. In the app, setImmediate: the failed turn sends its own turn:error
   * (with the message it put back as a draft) in the promise jobs that follow the 401, so it
   * reaches the window first, and the window restores the composer before the gate replaces
   * the screen.
   */
  readonly defer?: (push: () => void) => void;
}

/**
 * What main does with ClientHolder's onKeyRejected (key-04): KeyStore marks that generation's
 * key invalid, and if that changed the status, every app window is told, so the gate shows
 * without a reload. Never throws and never rejects: a 401 must stay a typed auth result.
 * Logs hold only an error's class name.
 */
export function keyRejectedHandler(deps: KeyRejectedDeps): (generation: KeyGeneration) => void {
  const defer =
    deps.defer ??
    ((push: () => void) => {
      setImmediate(push);
    });
  const failed = (error: unknown) => {
    deps.log.error('key.rejected_failed', {
      error: error instanceof Error ? error.constructor.name : 'UnknownError',
    });
  };
  return (generation) => {
    try {
      deps.keys
        .markRejected(generation)
        .then((status) => {
          if (status === undefined) return;
          const payload = KeyStatusSchema.parse(status);
          defer(() => {
            try {
              deps.events.send(keyEvents.status, payload);
            } catch (error: unknown) {
              failed(error);
            }
          });
        })
        .catch(failed);
    } catch (error: unknown) {
      failed(error);
    }
  };
}
