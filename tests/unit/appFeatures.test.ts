import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipcFeatures, openIpcFeatures } from '../../src/generated/ipcFeatures.js';
import { ClientHolder } from '../../src/main/claude/clientHolder.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import { closeFeatures, type FeatureContext } from '../../src/main/features.js';
import { ipcFeature as health } from '../../src/main/health/healthIpc.js';
import { ipcFeature as key } from '../../src/main/key/keyIpc.js';
import { ipcFeature as turns } from '../../src/main/sessions/turnIpc.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { ipcFeature as listen } from '../../src/main/voice/listenIpc.js';
import { Listener } from '../../src/main/voice/listener.js';
import type { KeyStatus } from '../../src/shared/ipc.js';

// The health, key, voice and listen features' factories, which main used to build itself: health
// reports the app's version, the key channels call main's keyService, and quitting closes the
// held mic's listener, after the turns' hook has stopped them. No key is ever loaded here.

let telemetry: Telemetry | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await telemetry?.shutdown();
  telemetry = undefined;
});

const OK: KeyStatus = { state: 'ok', last4: 'WXYZ' };

function context(): { app: FeatureContext; keyCalls: string[] } {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'apoco-app-features-')), 'tutor.db'));
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const keyCalls: string[] = [];
  const claude = new ClientHolder(
    { loadCurrent: () => Promise.reject(new Error('no key is loaded here')) },
    { db, tracer: telemetry.tracer, maxRetries: 0 },
    () => undefined,
    () => Promise.resolve(false),
  );
  const app: FeatureContext = {
    env: { APOCO_ENV: 'ci' },
    host: {
      version: '9.8.7',
      isPackaged: false,
      getAppPath: () => tmpdir(),
      resourcesPath: tmpdir(),
    },
    db,
    tracer: telemetry.tracer,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    dataDir: mkdtempSync(join(tmpdir(), 'apoco-app-features-data-')),
    events: { send: () => undefined },
    claude,
    key: {
      status: () => {
        keyCalls.push('status');
        return Promise.resolve(OK);
      },
      save: (text) => {
        keyCalls.push(`save:${String(text.length)}`);
        return Promise.resolve({ ok: true, status: OK });
      },
      test: () => {
        keyCalls.push('test');
        return Promise.resolve({ ok: true, status: OK });
      },
      remove: () => {
        keyCalls.push('remove');
        return Promise.resolve({ ok: true, status: { state: 'missing' } });
      },
    },
    onKeyReset: () => undefined,
    onKeyForgotten: () => undefined,
  };
  return { app, keyCalls };
}

describe('the health, key, voice and listen factories', () => {
  it('health reports the app’s version and its database', async () => {
    const { app } = context();
    const { deps } = health.open(app);
    await expect(deps.health()).resolves.toMatchObject({ db: 'ok', version: '9.8.7' });
  });

  it('the key channels call main’s key service, and only it', async () => {
    const { app, keyCalls } = context();
    const { keys } = key.open(app).deps;
    await expect(keys.status()).resolves.toEqual(OK);
    await keys.save('sk-ant-fake-x');
    await keys.test();
    await keys.remove();
    expect(keyCalls).toEqual(['status', 'save:13', 'test', 'remove']);
  });

  it('quitting closes the listener once', async () => {
    const close = vi.spyOn(Listener.prototype, 'close');
    const { app } = context();
    const opened = openIpcFeatures(app);
    expect(close).not.toHaveBeenCalled();
    await closeFeatures(opened.opened, 2_000);
    expect(close).toHaveBeenCalledTimes(1);
    // A closed listener starts nothing.
    await expect(opened.deps.listen.listener.start(1)).resolves.toEqual({
      ok: false,
      error: 'unavailable',
    });
  });

  it('the listener’s close hook starts after the turns’ (close hooks start in registry order)', () => {
    const order = ipcFeatures.map((f): unknown => f);
    expect(order.indexOf(turns)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(listen)).toBeGreaterThan(order.indexOf(turns));
  });
});
