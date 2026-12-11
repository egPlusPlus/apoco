import type { Tracer } from '@opentelemetry/api';
import type { ClientHolder } from './claude/clientHolder.js';
import type { Db } from './db/db.js';
import type { EventSink } from './ipcEvents.js';
import type { Logger } from './log/logger.js';

/**
 * What main hands every feature module's factory (ipcFeature.open): the app's shared pieces.
 * A feature builds its own services from these; main builds none of them.
 */
export interface FeatureContext {
  readonly db: Db;
  readonly tracer: Tracer;
  readonly log: Logger;
  /** The app's data folder. */
  readonly dataDir: string;
  /** Every app window (ipcEvents.ts): a turn outlives the window that started it. */
  readonly events: EventSink;
  /** main's one Claude client, made from the saved key; undefined while there is none. */
  readonly claude: Pick<ClientHolder, 'get' | 'rejection'>;
  /** Calls `run` each time a key is saved or found invalid, after the old client is dropped. */
  onKeyReset(run: () => void): void;
  /** Calls `run` when the key is removed: whatever is calling Claude must stop. */
  onKeyForgotten(run: () => void): void;
}

/**
 * A service two features share (sessions' and turns' DraftRevisions, say), made on first use and
 * once per app: each feature's factory calls the returned function with its context and gets the
 * same instance.
 */
export function perApp<T>(make: (app: FeatureContext) => T): (app: FeatureContext) => T {
  const made = new WeakMap<FeatureContext, { readonly value: T }>();
  return (app) => {
    const existing = made.get(app);
    if (existing !== undefined) return existing.value;
    const value = make(app);
    made.set(app, { value });
    return value;
  };
}

/** A feature as quitting sees it: what its factory returned. */
export interface Closable {
  /**
   * Stops the feature's work at once (before its first await), then resolves once what was
   * stopped has stored what it must (a streaming turn its partial reply, say).
   */
  close?(): Promise<void>;
}

/**
 * Quitting: starts every feature's close hook, so each stops its work before any waits, then
 * waits for all of them together for at most `settleMs`. The database closes after this, so
 * each hook's last writes land first. Never rejects: a hook that fails stops being waited for,
 * and one that hangs is cut off at `settleMs` with the rest.
 */
export async function closeFeatures(
  features: readonly Closable[],
  settleMs: number,
): Promise<void> {
  const closing = features.map(async (feature) => {
    try {
      await feature.close?.();
    } catch {
      // A hook that fails has nothing more to wait for; the others still get their time.
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, settleMs);
  });
  await Promise.race([Promise.all(closing), timeout]);
  clearTimeout(timer);
}
