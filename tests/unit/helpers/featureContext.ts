import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { ClientHolder } from '../../../src/main/claude/clientHolder.js';
import { migrate, openDb } from '../../../src/main/db/db.js';
import type { FeatureContext } from '../../../src/main/features.js';
import { startTelemetry, type Telemetry } from '../../../src/main/telemetry/tracing.js';
import type { KeyStatus } from '../../../src/shared/ipc.js';

export const KEY_OK: KeyStatus = { state: 'ok', last4: 'WXYZ' };

/**
 * An app context on a scratch database, as main builds one, for opening every feature module.
 * No key is ever loaded and no window gets an event; `keyCalls` records what reached the key
 * service. Shut `telemetry` down after the test.
 */
export function featureContext(): {
  app: FeatureContext;
  keyCalls: string[];
  telemetry: Telemetry;
} {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'apoco-feature-context-')), 'tutor.db'));
  migrate(db);
  const telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const keyCalls: string[] = [];
  const claude = new ClientHolder(
    { loadCurrent: () => Promise.reject(new Error('no key is loaded here')) },
    { db, tracer: telemetry.tracer, maxRetries: 0 },
    () => undefined,
    () => Promise.resolve(false),
  );
  const app: FeatureContext = {
    env: { APOCO_ENV: 'ci' },
    host: { version: '9.8.7', isPackaged: false, getAppPath: tmpdir, resourcesPath: tmpdir() },
    db,
    tracer: telemetry.tracer,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    dataDir: mkdtempSync(join(tmpdir(), 'apoco-feature-context-data-')),
    events: { send: () => undefined },
    claude,
    key: {
      status: () => {
        keyCalls.push('status');
        return Promise.resolve(KEY_OK);
      },
      save: (text) => {
        keyCalls.push(`save:${String(text.length)}`);
        return Promise.resolve({ ok: true, status: KEY_OK });
      },
      test: () => {
        keyCalls.push('test');
        return Promise.resolve({ ok: true, status: KEY_OK });
      },
      remove: () => {
        keyCalls.push('remove');
        return Promise.resolve({ ok: true, status: { state: 'missing' } });
      },
    },
    onKeyReset: () => undefined,
    onKeyForgotten: () => undefined,
  };
  return { app, keyCalls, telemetry };
}
