import { ClaudeClient, type ClaudeClientDeps, type KeySource } from './claudeClient.js';

/**
 * main's one ClaudeClient, made from the saved key on first use. forget() (the key was removed)
 * drops it, so the decrypted key leaves memory, and aborts what is in flight; reset() (a new
 * key was saved) only drops it, so the next call uses the new key.
 */
export class ClientHolder {
  private current: Promise<ClaudeClient | undefined> | undefined;
  /** Bumped on forget/reset, so a load that started before can't hand out the old key. */
  private generation = 0;

  constructor(
    private readonly keys: KeySource,
    private readonly deps: ClaudeClientDeps,
    private readonly abortInFlight: () => void,
  ) {}

  async get(): Promise<ClaudeClient | undefined> {
    const generation = this.generation;
    const pending = (this.current ??= ClaudeClient.fromKeyStore(this.keys, this.deps).catch(
      () => undefined,
    ));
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
}
