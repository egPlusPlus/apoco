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
 * got it and reports the generation of its key to onKeyRejected (key-04), which says whether
 * that is still the saved key; rejection(client) hands that answer to the turn that got the 401.
 */
export class ClientHolder {
  private current: Promise<ClaudeClient | undefined> | undefined;
  /** Bumped on forget/reset, so a load that started before can't hand out the old key. */
  private generation = 0;
  /** Each client's latest 401: whether it was for the key saved now. */
  private readonly rejections = new WeakMap<object, Promise<boolean>>();

  constructor(
    private readonly keys: CurrentKeySource,
    private readonly deps: Omit<ClaudeClientDeps, 'onKeyRejected'>,
    private readonly abortInFlight: () => void,
    private readonly onKeyRejected: (generation: KeyGeneration) => Promise<boolean> = () =>
      Promise.resolve(false),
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

  /**
   * Whether this client's last 401 was for the key saved now: false for a key since replaced
   * or removed, or a client that never got one. Never rejects.
   */
  rejection(client: object): Promise<boolean> {
    return this.rejections.get(client) ?? Promise.resolve(false);
  }

  private load(): Promise<ClaudeClient | undefined> {
    const pending: Promise<ClaudeClient | undefined> = this.keys
      .loadCurrent()
      .then((loaded) => {
        if (loaded === undefined) return undefined;
        const client: ClaudeClient = new ClaudeClient(loaded.key, {
          ...this.deps,
          onKeyRejected: () => {
            this.rejected(pending, client, loaded.generation);
          },
        });
        return client;
      })
      .catch(() => undefined);
    return pending;
  }

  /**
   * `client` got a 401. It is dropped only if it is still the current one: a client for a newer
   * key stays. Runs inside ClaudeClient's call, before the call returns its auth result, so
   * rejection(client) is set by the time the caller asks.
   */
  private rejected(
    pending: Promise<ClaudeClient | undefined>,
    client: ClaudeClient,
    generation: KeyGeneration,
  ): void {
    if (this.current === pending) this.current = undefined;
    let decided: Promise<boolean>;
    try {
      decided = this.onKeyRejected(generation).catch(() => false);
    } catch {
      decided = Promise.resolve(false);
    }
    this.rejections.set(client, decided);
  }
}
