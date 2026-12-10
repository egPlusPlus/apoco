import type { KeyGeneration, LoadedKey } from '../key/keyStore.js';
import { ClaudeClient, type ClaudeClientDeps } from './claudeClient.js';

/** Where the holder gets the key: KeyStore in the app. Undefined while there is no usable key. */
export interface CurrentKeySource {
  loadCurrent(): Promise<LoadedKey | undefined>;
}

/**
 * main's one ClaudeClient, made from the saved key on first use. forget() (the key was removed)
 * drops it, so the decrypted key leaves memory, and aborts what is in flight; reset() (a new
 * key was saved) only drops it, so the next call uses the new key. A 401 drops the client that
 * got it and reports the generation of its key to onKeyRejected (key-04), which decides whether
 * that is still the saved key.
 */
export class ClientHolder {
  private current: Promise<ClaudeClient | undefined> | undefined;
  /** Bumped on forget/reset, so a load that started before can't hand out the old key. */
  private generation = 0;

  constructor(
    private readonly keys: CurrentKeySource,
    private readonly deps: Omit<ClaudeClientDeps, 'onKeyRejected'>,
    private readonly abortInFlight: () => void,
    private readonly onKeyRejected: (generation: KeyGeneration) => void = () => undefined,
  ) {}

  async get(): Promise<ClaudeClient | undefined> {
    const generation = this.generation;
    const pending = (this.current ??= this.load());
    const client = await pending;
    if (generation !== this.generation) return undefined;
    // No key (or an unreadable one) isn't kept: the next call reads again.
    if (client === undefined && this.current === pending) this.current = undefined;
    return client;
  }

  forget(): void {
    this.reset();
    this.abortInFlight();
  }

  reset(): void {
    this.generation += 1;
    this.current = undefined;
  }

  private load(): Promise<ClaudeClient | undefined> {
    const pending: Promise<ClaudeClient | undefined> = this.keys
      .loadCurrent()
      .then((loaded) =>
        loaded === undefined
          ? undefined
          : new ClaudeClient(loaded.key, {
              ...this.deps,
              onKeyRejected: () => {
                this.rejected(pending, loaded.generation);
              },
            }),
      )
      .catch(() => undefined);
    return pending;
  }

  /**
   * The client from `pending` got a 401. It is dropped only if it is still the current one: a
   * client for a newer key stays. ClaudeClient contains anything thrown from here.
   */
  private rejected(pending: Promise<ClaudeClient | undefined>, generation: KeyGeneration): void {
    if (this.current === pending) this.current = undefined;
    this.onKeyRejected(generation);
  }
}
