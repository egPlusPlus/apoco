import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipcFeatures, openIpcFeatures } from '../../src/generated/ipcFeatures.js';
import { closeFeatures } from '../../src/main/features.js';
import { ipcFeature as health } from '../../src/main/health/healthIpc.js';
import { ipcFeature as key } from '../../src/main/key/keyIpc.js';
import { ipcFeature as turns } from '../../src/main/sessions/turnIpc.js';
import type { Telemetry } from '../../src/main/telemetry/tracing.js';
import { ipcFeature as listen } from '../../src/main/voice/listenIpc.js';
import { Listener } from '../../src/main/voice/listener.js';
import { featureContext, KEY_OK } from './helpers/featureContext.js';

// The health, key, voice and listen features' factories, which main used to build itself: health
// reports the app's version, the key channels call main's keyService, and quitting closes the
// held mic's listener, after the turns' hook has stopped them. No key is ever loaded here.

let telemetry: Telemetry | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await telemetry?.shutdown();
  telemetry = undefined;
});

function context() {
  const made = featureContext();
  telemetry = made.telemetry;
  return made;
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
    await expect(keys.status()).resolves.toEqual(KEY_OK);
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
