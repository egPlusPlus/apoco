import type { Tracer } from '@opentelemetry/api';
import type { AppEnv } from '../shared/env.js';
import type { ClientHolder } from './claude/clientHolder.js';
import type { Db } from './db/db.js';
import type { EventSink } from './ipcEvents.js';
import type { KeyService } from './key/keyService.js';
import type { Logger } from './log/logger.js';

/** The Electron app as a feature sees it: its version, and where its own files are. */
export interface AppHost {
  readonly version: string;
  readonly isPackaged: boolean;
  getAppPath(): string;
  /** Where a packaged app's extra resources are (process.resourcesPath). */
  readonly resourcesPath: string;
}

/**
 * What main hands every feature module's factory (ipcFeature.open): the app's shared pieces.
 * A feature builds its own services from these; main builds none of them.
 */
export interface FeatureContext {
  readonly env: AppEnv;
  readonly host: AppHost;
  readonly db: Db;
  readonly tracer: Tracer;
  readonly log: Logger;
  /** The app's data folder. */
  readonly dataDir: string;
  /** Every app window (ipcEvents.ts): a turn outlives the window that started it. */
  readonly events: EventSink;
  /** main's one Claude client, made from the saved key; undefined while there is none. */
  readonly claude: Pick<ClientHolder, 'get' | 'rejection'>;
  /**
   * The saved Claude API key (main's keyService, which the Claude client also reports 401s to).
   * Each status change is pushed to every app window.
   */
  readonly key: Pick<KeyService, 'status' | 'save' | 'test' | 'remove'>;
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
  /**
   * Where this feature's wait comes when quitting, lowest first (default 0); features with the
   * same order keep the registry's order. Turns wait first, then notes' extraction.
   */
  readonly closeOrder?: number;
}

/**
 * Quitting: starts every feature's close hook, so each stops its work before any waits, then
 * waits for each in closeOrder, one after another, each for at most `settleMs` from when its
 * own wait begins (the later ones keep running meanwhile). The database closes after this, so
 * each hook's last writes land first. Never rejects: a hook that fails stops being waited for,
 * and one that hangs is cut off at its `settleMs`.
 */
export async function closeFeatures(
  features: readonly Closable[],
  settleMs: number,
): Promise<void> {
  const started = features.map((feature) => ({
    order: feature.closeOrder ?? 0,
    done: stop(feature),
  }));
  const byOrder = [...started].sort((a, b) => a.order - b.order);
  for (const { done } of byOrder) {
    if (done === undefined) continue;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, settleMs);
    });
    await Promise.race([done, timeout]);
    clearTimeout(timer);
  }
}

/** Runs a feature's close hook; its promise never rejects. Undefined if it has none. */
function stop(feature: Closable): Promise<void> | undefined {
  if (feature.close === undefined) return undefined;
  try {
    return feature.close().catch(() => undefined);
  } catch {
    // A hook that fails has nothing more to wait for; the others still get their time.
    return undefined;
  }
}
