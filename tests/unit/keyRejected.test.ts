import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ClientHolder } from '../../src/main/claude/clientHolder.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { appWindowsSink, type EventSink, type EventTarget } from '../../src/main/ipcEvents.js';
import { keyService, type KeyServiceDeps } from '../../src/main/key/keyService.js';
import {
  KeyStore,
  type Encryptor,
  type KeyGeneration,
  type KeyVerifier,
  type VerifyOutcome,
} from '../../src/main/key/keyStore.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { keyEvents } from '../../src/shared/keyIpc.js';
import { apiError, fakeTransport, streamed, type Respond } from './helpers/fakeAnthropic.js';

// Written from the key-04 entry and architecture/index.html ("Fail: a 401 mid-session flips the
// state to invalid ... every screen except Settings shows the gate until you save a working
// key"). Fake keys and a fake transport only (AGENTS.md): nothing here reaches the network.

const FIRST = 'sk-ant-fake-first-0123456789-abcdefghij-AAAA';
const SECOND = 'sk-ant-fake-second-0123456789-abcdefghij-BBBB';

const telemetries: Telemetry[] = [];
afterEach(async () => {
  for (const t of telemetries.splice(0)) await t.shutdown();
});

const encode = (plain: string) => Buffer.from(`enc:${Buffer.from(plain).toString('base64')}`);
const decode = (cipher: Buffer) => Buffer.from(cipher.toString().slice(4), 'base64').toString();

const encryptor: Encryptor = {
  isAvailable: () => Promise.resolve(true),
  encrypt: (plain) => Promise.resolve(encode(plain)),
  decrypt: (cipher) => Promise.resolve(decode(cipher)),
};

/** Accepts every key, like the scripted verifier, unless told otherwise. */
class FakeVerifier implements KeyVerifier {
  outcome: VerifyOutcome = 'ok';
  verify(): Promise<VerifyOutcome> {
    return Promise.resolve(this.outcome);
  }
}

const SpanRow = z.object({ name: z.string(), attributes: z.string() });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-key04-'));
  const db: Db = openDb(':memory:');
  migrate(db);
  const telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  telemetries.push(telemetry);
  const verifier = new FakeVerifier();
  const store = new KeyStore({
    dir,
    db,
    encryptor,
    verifier,
    tracer: telemetry.tracer,
    forgetKey: () => undefined,
  });
  const spans = () =>
    z
      .array(SpanRow)
      .parse(db.prepare('SELECT name, attributes FROM spans ORDER BY start_ms').all())
      .filter((s) => s.name === 'key.rejected')
      .map((s) => z.record(z.string(), z.unknown()).parse(JSON.parse(s.attributes)));
  return { db, store, verifier, spans, tracer: telemetry.tracer };
}

async function generationOf(store: KeyStore): Promise<KeyGeneration> {
  const loaded = await store.loadCurrent();
  if (loaded === undefined) throw new Error('expected a usable key');
  return loaded.generation;
}

describe('KeyStore.markRejected', () => {
  it('marks the key it was given invalid, and the client can no longer load it', async () => {
    const { store, spans } = setup();
    await store.save(FIRST);
    const generation = await generationOf(store);

    expect(await store.markRejected(generation)).toBe('invalidated');
    expect(await store.status()).toEqual({ state: 'invalid', last4: 'AAAA' });
    expect(await store.loadCurrent()).toBeUndefined();
    expect(spans()).toEqual([expect.objectContaining({ 'key.rejected.outcome': 'invalidated' })]);
  });

  it('a 401 for an older key does not invalidate a key saved since', async () => {
    const { store, spans } = setup();
    await store.save(FIRST);
    const old = await generationOf(store);
    await store.save(SECOND);

    expect(await store.markRejected(old)).toBe('stale');
    expect(await store.status()).toEqual({ state: 'ok', last4: 'BBBB' });
    const current = await store.loadCurrent();
    expect(current?.key.last4).toBe('BBBB');
    expect(current?.generation).not.toBe(old);
    expect(spans()).toEqual([expect.objectContaining({ 'key.rejected.outcome': 'stale' })]);
  });

  it('a 401 for a removed key changes nothing, nor for the key saved after it', async () => {
    const { store } = setup();
    await store.save(FIRST);
    const old = await generationOf(store);
    await store.remove();
    expect(await store.markRejected(old)).toBe('missing');
    expect(await store.status()).toEqual({ state: 'missing' });
    await store.save(SECOND);
    expect(await store.markRejected(old)).toBe('stale');
    expect(await store.status()).toEqual({ state: 'ok', last4: 'BBBB' });
  });

  it('a second 401 for the same key finds it already invalid', async () => {
    const { store, spans } = setup();
    await store.save(FIRST);
    const generation = await generationOf(store);
    expect(
      await Promise.all([store.markRejected(generation), store.markRejected(generation)]),
    ).toEqual(['invalidated', 'already-invalid']);
    expect(spans().map((s) => s['key.rejected.outcome'])).toEqual([
      'invalidated',
      'already-invalid',
    ]);
  });

  it('a new saved key lifts the invalid state, and a passing test does too', async () => {
    const { store } = setup();
    await store.save(FIRST);
    await store.markRejected(await generationOf(store));
    expect(await store.test()).toMatchObject({ ok: true, status: { state: 'ok' } });
    expect(await store.loadCurrent()).toBeDefined();

    await store.markRejected(await generationOf(store));
    await store.save(SECOND);
    expect(await store.status()).toEqual({ state: 'ok', last4: 'BBBB' });
    expect((await store.loadCurrent())?.key.last4).toBe('BBBB');
  });
});

const input = {
  system: 'S',
  messages: [{ role: 'user' as const, content: 'Q' }],
  maxTokens: 1_024,
  maxInputChars: 100_000,
};
const meta = { agent: 'tutor' as const, promptVersion: 1 };

describe('ClientHolder on a 401', () => {
  function holderSetup(
    responses: Respond[],
    onRejected?: (generation: KeyGeneration) => Promise<boolean>,
  ) {
    const s = setup();
    const transport = fakeTransport(responses);
    const rejected: KeyGeneration[] = [];
    const holder = new ClientHolder(
      s.store,
      { db: s.db, tracer: s.tracer, fetch: transport.fetch, maxRetries: 0 },
      () => undefined,
      onRejected ??
        (async (generation) => {
          rejected.push(generation);
          const outcome = await s.store.markRejected(generation);
          return outcome === 'invalidated' || outcome === 'already-invalid';
        }),
    );
    return { ...s, holder, rejected, transport };
  }

  it('reports the rejected key’s generation, drops that client, and says it was the saved key', async () => {
    const s = holderSetup([apiError(401, 'authentication_error')]);
    await s.store.save(FIRST);
    const generation = await generationOf(s.store);
    const client = await s.holder.get();
    if (client === undefined) throw new Error('expected a client');
    expect(await s.holder.rejection(client)).toBe(false);
    expect(await client.streamText(meta, input, () => undefined)).toMatchObject({
      ok: false,
      error: { kind: 'auth' },
    });
    expect(s.rejected).toEqual([generation]);
    expect(await s.holder.rejection(client)).toBe(true);
    // The rejected key isn't handed out again: no client until a working key is saved.
    expect(await s.holder.get()).toBeUndefined();
    expect(await s.store.status()).toEqual({ state: 'invalid', last4: 'AAAA' });
  });

  it('a 401 that lands after a new key was saved leaves the new key and its client alone', async () => {
    const s = holderSetup([apiError(401, 'authentication_error'), streamed(['hi'])]);
    await s.store.save(FIRST);
    const oldClient = await s.holder.get();
    await s.store.save(SECOND);
    s.holder.reset();
    const newClient = await s.holder.get();
    if (oldClient === undefined || newClient === undefined) throw new Error('expected clients');
    expect(newClient).not.toBe(oldClient);

    await oldClient.streamText(meta, input, () => undefined);
    expect(await s.holder.rejection(oldClient)).toBe(false);
    expect(await s.store.status()).toEqual({ state: 'ok', last4: 'BBBB' });
    expect(await s.holder.get()).toBe(newClient);
    expect(await newClient.streamText(meta, input, () => undefined)).toMatchObject({ ok: true });
  });

  it('a hook that throws or rejects counts as not the saved key, and the call is still auth', async () => {
    const hooks: ((g: KeyGeneration) => Promise<boolean>)[] = [
      () => {
        throw new Error('boom');
      },
      () => Promise.reject(new Error('boom')),
    ];
    for (const hook of hooks) {
      const s = holderSetup([apiError(401, 'authentication_error')], hook);
      await s.store.save(FIRST);
      const client = await s.holder.get();
      if (client === undefined) throw new Error('expected a client');
      expect(await client.streamText(meta, input, () => undefined)).toMatchObject({
        error: { kind: 'auth' },
      });
      expect(await s.holder.rejection(client)).toBe(false);
    }
  });
});

describe('keyService', () => {
  function appWindow() {
    const sent: { channel: string; payload: unknown }[] = [];
    const t: EventTarget = {
      isDestroyed: () => false,
      getURL: () => 'app://apoco/',
      send: (channel, payload) => {
        sent.push({ channel, payload });
      },
    };
    return { t, sent };
  }

  function serviceSetup(keys?: KeyServiceDeps['keys'], sinkThrows = false) {
    const s = setup();
    const first = appWindow();
    const second = appWindow();
    const windows = appWindowsSink(() => [first.t, second.t]);
    const events: EventSink = {
      send(channel, payload) {
        if (sinkThrows) throw new TypeError('window gone');
        windows.send(channel, payload);
      },
    };
    const logs: { msg: string; fields: unknown }[] = [];
    const deferred: (() => void)[] = [];
    let resets = 0;
    const service = keyService({
      keys: keys ?? s.store,
      resetClient: () => {
        resets += 1;
      },
      events,
      log: {
        error: (msg, fields) => {
          logs.push({ msg: String(msg), fields });
        },
      },
      defer: (fn) => {
        deferred.push(fn);
      },
    });
    /** Lets queued key work finish, runs what was deferred, and lets its pushes land. */
    const settle = async () => {
      await s.store.status();
      for (const fn of deferred.splice(0)) fn();
      await s.store.status();
      await new Promise((r) => setTimeout(r, 0));
    };
    const pushes = (w = first) =>
      w.sent.filter((e) => e.channel === keyEvents.status).map((e) => e.payload);
    return {
      ...s,
      service,
      first,
      second,
      logs,
      deferred,
      settle,
      pushes,
      resets: () => resets,
    };
  }

  it('a 401 for the saved key pushes invalid to every window once, after the turn has said why', async () => {
    const k = serviceSetup();
    await k.service.save(FIRST);
    await k.settle();
    const generation = await generationOf(k.store);
    const before = k.pushes().length;

    expect(
      await Promise.all([k.service.rejected(generation), k.service.rejected(generation)]),
    ).toEqual([true, true]);
    // Deferred, so the failed turn's own event reaches the window before the gate does.
    expect(k.pushes()).toHaveLength(before);
    await k.settle();
    for (const w of [k.first, k.second])
      expect(k.pushes(w).slice(before)).toEqual([{ state: 'invalid', last4: 'AAAA' }]);
  });

  it('a stale 401 answers false and pushes nothing', async () => {
    const k = serviceSetup();
    await k.service.save(FIRST);
    const old = await generationOf(k.store);
    await k.service.save(SECOND);
    await k.settle();
    const before = k.pushes().length;
    expect(await k.service.rejected(old)).toBe(false);
    expect(k.deferred).toEqual([]);
    await k.settle();
    expect(k.pushes()).toHaveLength(before);
  });

  it('a removal right after a 401 never leaves an invalid push behind', async () => {
    const k = serviceSetup();
    await k.service.save(FIRST);
    await k.settle();
    const generation = await generationOf(k.store);
    const before = k.pushes().length;
    // The 401 is handled, then the key is removed before the deferred push goes out.
    expect(await k.service.rejected(generation)).toBe(true);
    await k.service.remove();
    await k.settle();
    const after = k.pushes().slice(before);
    expect(after).not.toContainEqual({ state: 'invalid', last4: 'AAAA' });
    expect(after.at(-1)).toEqual({ state: 'missing' });
  });

  it('every change from a save, test or removal is pushed to every app window', async () => {
    const k = serviceSetup();
    await k.service.save(FIRST);
    await k.settle();
    k.verifier.outcome = 'rejected';
    await k.service.test();
    await k.settle();
    // Anthropic rejects this one: nothing was saved, so nothing is pushed.
    await k.service.save(SECOND);
    await k.settle();
    k.verifier.outcome = 'ok';
    await k.service.save(SECOND);
    await k.settle();
    await k.service.remove();
    await k.settle();
    const expected = [
      { state: 'ok', last4: 'AAAA' },
      { state: 'invalid', last4: 'AAAA' },
      { state: 'ok', last4: 'BBBB' },
      { state: 'missing' },
    ];
    expect(k.pushes(k.first)).toEqual(expected);
    expect(k.pushes(k.second)).toEqual(expected);
  });

  it('resets the Claude client after a save, and after a test finds the key invalid', async () => {
    const k = serviceSetup();
    await k.service.save(FIRST);
    expect(k.resets()).toBe(1);
    await k.service.test();
    expect(k.resets()).toBe(1);
    k.verifier.outcome = 'rejected';
    await k.service.test();
    expect(k.resets()).toBe(2);
  });

  it('contains a store that throws or rejects, and a sink that throws, logging only a name', async () => {
    const throwing = serviceSetup({
      markRejected: () => {
        throw new TypeError('boom sk-ant-secret');
      },
    } as unknown as KeyServiceDeps['keys']);
    expect(await throwing.service.rejected(1 as KeyGeneration)).toBe(false);

    const rejecting = serviceSetup({
      markRejected: () => Promise.reject(new RangeError('boom sk-ant-secret')),
    } as unknown as KeyServiceDeps['keys']);
    expect(await rejecting.service.rejected(1 as KeyGeneration)).toBe(false);

    const broken = serviceSetup(undefined, true);
    await expect(broken.service.save(FIRST)).resolves.toMatchObject({ ok: true });
    await broken.settle();

    expect(throwing.logs).toEqual([{ msg: 'key.publish_failed', fields: { error: 'TypeError' } }]);
    expect(rejecting.logs).toEqual([
      { msg: 'key.publish_failed', fields: { error: 'RangeError' } },
    ]);
    expect(broken.logs).toEqual([{ msg: 'key.publish_failed', fields: { error: 'TypeError' } }]);
    expect(JSON.stringify([throwing.logs, rejecting.logs, broken.logs])).not.toContain('sk-ant');
  });
});
