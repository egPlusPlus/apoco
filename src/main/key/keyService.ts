import {
  KeyStatusSchema,
  type KeyRemoveResult,
  type KeySetResult,
  type KeyStatus,
  type KeyTestResult,
} from '../../shared/ipc.js';
import { keyEvents } from '../../shared/keyIpc.js';
import type { EventSink } from '../ipcEvents.js';
import type { Logger } from '../log/logger.js';
import { rejectedCurrentKey, type KeyGeneration, type KeyStore } from './keyStore.js';

export interface KeyServiceDeps {
  readonly keys: Pick<KeyStore, 'status' | 'save' | 'test' | 'remove' | 'markRejected'>;
  /** Drops main's Claude client, so the next call reloads the key (ClientHolder.reset). */
  readonly resetClient: () => void;
  /** Every app window (ipcEvents.ts). */
  readonly events: EventSink;
  readonly log: Pick<Logger, 'error'>;
  /**
   * Runs the push after a 401 later. In the app, setImmediate: the failed turn sends its own
   * turn:error (with the message it put back as a draft) in the promise jobs that follow, so it
   * reaches the window before the gate replaces the screen.
   */
  readonly defer?: (push: () => void) => void;
}

export interface KeyService {
  status(): Promise<KeyStatus>;
  save(text: string): Promise<KeySetResult>;
  test(): Promise<KeyTestResult>;
  remove(): Promise<KeyRemoveResult>;
  /**
   * ClientHolder's onKeyRejected (key-04): true when the 401 was for the key saved now (it is
   * invalid, and the gate shows in every window), false for a key since replaced or removed.
   * Never rejects: a 401 must stay a typed auth result.
   */
  rejected(generation: KeyGeneration): Promise<boolean>;
}

/**
 * The key as main's IPC and Claude client use it. Every change of the key's status (a save, a
 * test, a removal, a 401) is pushed on key:changed to every app window, so each one shows or
 * drops the gate without asking. A push carries the status read when it is sent, never an
 * earlier one, so it can't undo a later change. Logs hold only an error's class name.
 */
export function keyService(deps: KeyServiceDeps): KeyService {
  const { keys } = deps;
  const defer =
    deps.defer ??
    ((push: () => void) => {
      setImmediate(push);
    });
  const failed = (error: unknown) => {
    deps.log.error('key.publish_failed', {
      error: error instanceof Error ? error.constructor.name : 'UnknownError',
    });
  };
  const publish = () => {
    keys
      .status()
      .then((status) => {
        deps.events.send(keyEvents.status, KeyStatusSchema.parse(status));
      })
      .catch(failed);
  };

  return {
    status: () => keys.status(),
    async save(text) {
      const result = await keys.save(text);
      // A new key: the next Claude call makes a client with it.
      if (result.ok) {
        deps.resetClient();
        publish();
      }
      return result;
    },
    async test() {
      const result = await keys.test();
      // A key the test found invalid isn't used again: the next call reloads, and finds none.
      if (result.status.state === 'invalid') deps.resetClient();
      publish();
      return result;
    },
    async remove() {
      const result = await keys.remove();
      publish();
      return result;
    },
    async rejected(generation) {
      try {
        const outcome = await keys.markRejected(generation);
        if (outcome === 'invalidated') defer(publish);
        return rejectedCurrentKey(outcome);
      } catch (error: unknown) {
        failed(error);
        return false;
      }
    },
  };
}
