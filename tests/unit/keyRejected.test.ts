import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ClientHolder } from '../../src/main/claude/clientHolder.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import type { EventSink } from '../../src/main/ipcEvents.js';
import { keyRejectedHandler } from '../../src/main/key/keyRejected.js';
import {
  KeyStore,
  type Encryptor,
  type KeyGeneration,
  type KeyVerifier,
  type VerifyOutcome,
} from '../../src/main/key/keyStore.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { keyEvents } from '../../src/shared/ipc.js';
import { apiError, fakeTransport, streamed, type Respond } from './helpers/fakeAnthropic.js';

// Written from the key-04 entry and architecture/index.html ("Fail: a 401 mid-session flips the
// state to invalid ... every screen except Settings shows the gate until you save a working
// key"). Fake keys and a fake transport only (AGENTS.md): nothing here reaches the network.

const FIRST = 'sk-ant-fake-first-0123456789-abcdefghij-AAAA';
const SECOND = 'sk-ant-fake-second-0123456789-abcdefghij-BBBB';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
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
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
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

    expect(await store.markRejected(generation)).toEqual({ state: 'invalid', last4: 'AAAA' });
    expect(await store.status()).toEqual({ state: 'invalid', last4: 'AAAA' });
    expect(await store.loadCurrent()).toBeUndefined();
    expect(spans()).toEqual([expect.objectContaining({ 'key.rejected.outcome': 'invalidated' })]);
  });

  it('a 401 for an older key does not invalidate a key saved since', async () => {
    const { store, spans } = setup();
    await store.save(FIRST);
    const old = await generationOf(store);
    await store.save(SECOND);

    expect(await store.markRejected(old)).toBeUndefined();
    expect(await store.status()).toEqual({ state: 'ok', last4: 'BBBB' });
    const current = await store.loadCurrent();
    expect(current?.key.last4).toBe('BBBB');
    expect(current?.generation).not.toBe(old);
    expect(spans()).toEqual([expect.objectContaining({ 'key.rejected.outcome': 'stale' })]);
  });

  it('a 401 for a removed key changes nothing', async () => {
    const { store } = setup();
    await store.save(FIRST);
    const old = await generationOf(store);
    await store.remove();
    expect(await store.markRejected(old)).toBeUndefined();
    expect(await store.status()).toEqual({ state: 'missing' });
  });

  it('a second 401 for the same key reports no change', async () => {
    const { store, spans } = setup();
    await store.save(FIRST);
    const generation = await generationOf(store);
    const [first, second] = await Promise.all([
      store.markRejected(generation),
      store.markRejected(generation),
    ]);
    expect(first).toEqual({ state: 'invalid', last4: 'AAAA' });
    expect(second).toBeUndefined();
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

const input = { system: 'S', messages: [{ role: 'user' as const, content: 'Q' }] };
const meta = { agent: 'tutor' as const, promptVersion: 1 };

describe('ClientHolder on a 401', () => {
  function holderSetup(responses: Respond[]) {
    const s = setup();
    const transport = fakeTransport(responses);
    const rejected: KeyGeneration[] = [];
    const holder = new ClientHolder(
      s.store,
      { db: s.db, tracer: s.tracer, fetch: transport.fetch, maxRetries: 0 },
      () => undefined,
      (generation) => {
        rejected.push(generation);
        void s.store.markRejected(generation);
      },
    );
    return { ...s, holder, rejected, transport };
  }

  it('reports the generation of the key that was rejected and drops that client', async () => {
    const s = holderSetup([apiError(401, 'authentication_error')]);
    await s.store.save(FIRST);
    const generation = await generationOf(s.store);
    const client = await s.holder.get();
    expect(await client?.streamText(meta, input, () => undefined)).toMatchObject({
      ok: false,
      error: { kind: 'auth' },
    });
    expect(s.rejected).toEqual([generation]);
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
    expect(newClient).toBeDefined();
    expect(newClient).not.toBe(oldClient);

    await oldClient?.streamText(meta, input, () => undefined);
    await s.store.status();
    expect(await s.store.status()).toEqual({ state: 'ok', last4: 'BBBB' });
    expect(await s.holder.get()).toBe(newClient);
    expect(await newClient?.streamText(meta, input, () => undefined)).toMatchObject({ ok: true });
  });
});

describe('keyRejectedHandler', () => {
  interface Sent {
    channel: string;
    payload: unknown;
  }
  function handlerSetup(
    keys: { markRejected(g: KeyGeneration): Promise<unknown> },
    sinkThrows = false,
  ) {
    const sent: Sent[] = [];
    const logs: { msg: string; fields: unknown }[] = [];
    const deferred: (() => void)[] = [];
    const events: EventSink = {
      send(channel, payload) {
        if (sinkThrows) throw new Error('window gone');
        sent.push({ channel, payload });
      },
    };
    const handle = keyRejectedHandler({
      keys: keys as never,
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
    const flush = async () => {
      await new Promise((r) => setTimeout(r, 0));
      for (const fn of deferred.splice(0)) fn();
    };
    return { handle, sent, logs, flush, deferred };
  }

  it('pushes the new status to the app windows once, after the turn has said why it failed', async () => {
    const { store } = setup();
    await store.save(FIRST);
    const generation = await generationOf(store);
    const h = handlerSetup(store);
    h.handle(generation);
    h.handle(generation);
    await new Promise((r) => setTimeout(r, 0));
    // Deferred, so the failed turn's own event reaches the window before the gate does.
    expect(h.sent).toEqual([]);
    await h.flush();
    expect(h.sent).toEqual([
      { channel: keyEvents.status, payload: { state: 'invalid', last4: 'AAAA' } },
    ]);
  });

  it('pushes nothing for a stale 401', async () => {
    const { store } = setup();
    await store.save(FIRST);
    const old = await generationOf(store);
    await store.save(SECOND);
    const h = handlerSetup(store);
    h.handle(old);
    await h.flush();
    expect(h.sent).toEqual([]);
  });

  it('contains a store that throws or rejects, and a sink that throws, logging only a name', async () => {
    const throwing = handlerSetup({
      markRejected: () => {
        throw new TypeError('boom sk-ant-secret');
      },
    });
    expect(() => {
      throwing.handle(1 as KeyGeneration);
    }).not.toThrow();

    const rejecting = handlerSetup({
      markRejected: () => Promise.reject(new RangeError('boom sk-ant-secret')),
    });
    rejecting.handle(1 as KeyGeneration);
    await rejecting.flush();

    const { store } = setup();
    await store.save(FIRST);
    const broken = handlerSetup(store, true);
    broken.handle(await generationOf(store));
    await new Promise((r) => setTimeout(r, 0));
    expect(() => {
      for (const fn of broken.deferred.splice(0)) fn();
    }).not.toThrow();

    expect(throwing.logs).toEqual([{ msg: 'key.rejected_failed', fields: { error: 'TypeError' } }]);
    expect(rejecting.logs).toEqual([
      { msg: 'key.rejected_failed', fields: { error: 'RangeError' } },
    ]);
    expect(JSON.stringify([throwing.logs, rejecting.logs, broken.logs])).not.toContain('sk-ant');
  });
});
