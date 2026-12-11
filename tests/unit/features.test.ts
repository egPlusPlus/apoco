/* eslint-disable security/detect-non-literal-fs-filename -- fresh mkdtemp folders made by these tests */
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { openIpcFeatures } from '../../src/generated/ipcFeatures.js';
import { ClientHolder } from '../../src/main/claude/clientHolder.js';
import { DEFAULT_PROMPTS } from '../../src/main/claude/promptVersions.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import { closeFeatures, perApp, type FeatureContext } from '../../src/main/features.js';
import type { IpcLike, IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { registerIpc } from '../../src/main/ipcHandlers.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import type { KeyGeneration } from '../../src/main/key/keyStore.js';
import { createAskSession } from '../../src/main/sessions/sessionStore.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { contract } from '../../src/shared/ipc.js';
import { QuestionTextSchema, sessionChannels } from '../../src/shared/sessionIpc.js';
import { apiError, fakeTransport, hanging, routed, type Respond } from './helpers/fakeAnthropic.js';

// Each feature module's factory builds its services from the app's context, and its close hook
// stops them on quit; main only runs the factories and, when quitting, closeFeatures. The key
// here is fake and the transport a fake Anthropic (AGENTS.md): nothing reaches the network.

const KEY = 'sk-ant-fake-0123456789-abcdefghij-WXYZ';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await telemetry?.shutdown();
  telemetry = undefined;
});

/** Resolves on the next macrotask, after every pending promise job. */
const tick = () => new Promise((r) => setTimeout(r, 0));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits (up to 2 s) for check to hold; throws if it never does. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error('timed out waiting');
}

describe('closeFeatures', () => {
  it('starts every close hook before waiting for any', () => {
    const stopped: string[] = [];
    void closeFeatures(
      [
        {
          close: async () => {
            stopped.push('a');
            await new Promise(() => undefined);
          },
        },
        {},
        {
          close: async () => {
            stopped.push('b');
            await new Promise(() => undefined);
          },
        },
      ],
      10,
    );
    // Synchronously: neither hook waited for the other to settle.
    expect(stopped).toEqual(['a', 'b']);
  });

  it('resolves only once every hook has settled', async () => {
    const stored: string[] = [];
    const later = (name: string, ms: number) => ({
      close: async () => {
        await new Promise((r) => setTimeout(r, ms));
        stored.push(name);
      },
    });
    await closeFeatures([later('turn', 30), later('extraction', 10)], 2_000);
    expect(stored.sort()).toEqual(['extraction', 'turn']);
  });

  it('stops waiting at settleMs for a hook that never settles', async () => {
    vi.useFakeTimers();
    let done = false;
    void closeFeatures([{ close: () => new Promise(() => undefined) }], 2_000).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it('never rejects, and a failing hook does not cut the others short', async () => {
    let stored = false;
    await expect(
      closeFeatures(
        [
          { close: () => Promise.reject(new Error('boom')) },
          {
            close: () => {
              throw new Error('sync boom');
            },
          },
          {
            close: async () => {
              await new Promise((r) => setTimeout(r, 20));
              stored = true;
            },
          },
        ],
        2_000,
      ),
    ).resolves.toBeUndefined();
    expect(stored).toBe(true);
  });
});

describe('closeFeatures waits for each feature in turn, as main always has', () => {
  /** A close hook that stores `name` `ms` after quitting starts. */
  const storing = (stored: string[], name: string, ms: number, closeOrder: number) => ({
    closeOrder,
    close: async () => {
      await new Promise((r) => setTimeout(r, ms));
      stored.push(name);
    },
  });

  it.each([
    { turn: 1_500, extraction: 2_500 },
    { turn: 2_500, extraction: 3_000 },
  ])(
    'a turn storing at $turn ms and an extraction at $extraction ms are both stored before it resolves',
    async ({ turn, extraction }) => {
      vi.useFakeTimers();
      const stored: string[] = [];
      let atResolve: string[] | undefined;
      // In the registry's order, notes before turns; turns still wait first (closeOrder).
      void closeFeatures(
        [storing(stored, 'extraction', extraction, 1), storing(stored, 'turn', turn, 0)],
        2_000,
      ).then(() => {
        atResolve = [...stored].sort();
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(atResolve).toEqual(['extraction', 'turn']);
    },
  );

  it('cuts each wait at settleMs from when that wait begins', async () => {
    vi.useFakeTimers();
    let resolvedAt: number | undefined;
    const start = Date.now();
    const never = (closeOrder: number) => ({
      closeOrder,
      close: () => new Promise<void>(() => undefined),
    });
    void closeFeatures([never(1), never(0)], 2_000).then(() => {
      resolvedAt = Date.now() - start;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(resolvedAt).toBe(4_000);
  });
});

describe('perApp', () => {
  it('makes one instance per app context, on first use', () => {
    let made = 0;
    const shared = perApp(() => ({ n: (made += 1) }));
    const one = context().context;
    const two = context().context;
    expect(made).toBe(0);
    expect(shared(one)).toBe(shared(one));
    expect(shared(two)).not.toBe(shared(one));
    expect(made).toBe(2);
  });
});

/**
 * An app context on a scratch database, with main's key hooks and a fake Anthropic. Tutor
 * requests take `responses`; structured ones (router, extractor) take `structured`. A 401 is
 * for the key saved now, as KeyStore answers for it.
 */
function context(responses: Respond[] = [], structured: Respond[] | Respond = routed('answer')) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'apoco-features-')), 'tutor.db'));
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const transport = fakeTransport(responses, { structured });
  const forgotten: (() => void)[] = [];
  const reset: (() => void)[] = [];
  const key = ApiKey.parse(KEY);
  if (key === undefined) throw new Error('fixture key should parse');
  const claude = new ClientHolder(
    { loadCurrent: () => Promise.resolve({ key, generation: 1 as KeyGeneration }) },
    { db, tracer: telemetry.tracer, fetch: transport.fetch, maxRetries: 0 },
    () => {
      for (const run of forgotten) run();
    },
    () => Promise.resolve(true),
  );
  const events: { channel: string; payload: unknown }[] = [];
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const app: FeatureContext = {
    db,
    tracer: telemetry.tracer,
    log,
    dataDir: mkdtempSync(join(tmpdir(), 'apoco-features-data-')),
    events: {
      send: (channel, payload) => {
        events.push({ channel, payload });
      },
    },
    claude,
    onKeyReset: (run) => {
      reset.push(run);
    },
    onKeyForgotten: (run) => {
      forgotten.push(run);
    },
  };
  /** What main's keyService does when a key is saved: drop the client, then the hooks. */
  const keySaved = () => {
    claude.reset();
    for (const run of reset) run();
  };
  return { context: app, db, claude, events, transport, keySaved };
}

const TutorRow = z.object({ text: z.string(), interrupted: z.number() });

/** Opens every feature, then has the tutor start answering a new question, mid-stream. */
async function streaming() {
  const app = context([hanging(['Half ', 'a thought'])]);
  const opened = openIpcFeatures(app.context);
  const session = createAskSession(
    app.db,
    QuestionTextSchema.parse('Why does the cache go stale?'),
  );
  expect(await opened.deps.turns.respond(session.id)).toMatchObject({ ok: true });
  for (let i = 0; i < 200 && app.events.filter((e) => e.channel === 'turn:delta').length < 2; i++)
    await new Promise((r) => setTimeout(r, 5));
  const tutor = () =>
    z
      .array(TutorRow)
      .parse(app.db.prepare(`SELECT text, interrupted FROM messages WHERE role = 'tutor'`).all());
  expect(tutor()).toEqual([]);
  return { ...app, opened, session, tutor };
}

/** Registers every channel with the opened features' deps; returns an invoke as the app window. */
function register(app: FeatureContext, opened: ReturnType<typeof openIpcFeatures>) {
  const handlers = new Map<string, (event: IpcSenderEvent, ...args: unknown[]) => unknown>();
  const sync: string[] = [];
  const ipc: IpcLike = {
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
    on: (channel) => {
      sync.push(channel);
    },
  };
  const unused = () => Promise.reject(new Error('not used'));
  registerIpc(ipc, {
    health: unused,
    keys: { status: unused, save: unused, test: unused, remove: unused },
    voice: {
      models: { status: () => ({ whisper: null, piper: null }), add: unused },
      pickFile: unused,
    },
    listen: {
      listener: { start: unused, push: unused, stop: unused },
      db: app.db,
      tracer: app.tracer,
    },
    ...opened.deps,
  });
  const call = async (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    if (handler === undefined) throw new Error(`no handler for ${channel}`);
    return await handler({ senderFrame: { url: 'app://apoco/' } }, ...args);
  };
  return { invoke: [...handlers.keys()], sync, call };
}

/** A notes folder holding one note, chosen through the notes feature. */
async function chooseNotes(opened: ReturnType<typeof openIpcFeatures>) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'apoco-features-notes-')));
  writeFileSync(join(folder, 'a.md'), 'a note\n');
  expect(await opened.deps.notes.store.choose(folder)).toMatchObject({ ok: true });
  return folder;
}

/** The extractor's agent_runs rows: whether each recorded an error. */
const extractorRuns = (app: ReturnType<typeof context>) =>
  z
    .array(z.object({ error: z.string().nullable() }))
    .parse(app.db.prepare(`SELECT error FROM agent_runs WHERE agent = 'extractor'`).all())
    .map((r) => ({ failed: r.error !== null }));
const sourceCount = (app: ReturnType<typeof context>) =>
  z.object({ n: z.number() }).parse(app.db.prepare('SELECT COUNT(*) AS n FROM sources').get());

describe('the feature factories', () => {
  it('build every feature module’s deps, which register the whole contract', () => {
    const { context: app } = context();
    const { invoke, sync } = register(app, openIpcFeatures(app));
    expect(invoke.sort()).toEqual([...contract.invoke].sort());
    expect(sync).toEqual([...contract.sync]);
  });

  it('seed the shipped prompts before anything can call Claude', () => {
    const { context: app, db } = context();
    const seeded = () =>
      db.prepare('SELECT DISTINCT agent FROM prompt_versions ORDER BY agent').pluck().all();
    expect(seeded()).toEqual([]);
    openIpcFeatures(app);
    expect(seeded()).toEqual(Object.keys(DEFAULT_PROMPTS).sort());
  });

  it('quitting stops a streaming turn and stores its partial reply before closeFeatures resolves', async () => {
    const s = await streaming();
    await closeFeatures(s.opened.opened, 2_000);
    expect(s.tutor()).toEqual([{ text: 'Half a thought', interrupted: 1 }]);
    expect(s.opened.deps.turns.active(s.session.id)).toBeNull();
  });

  it('removing the key aborts a streaming turn', async () => {
    const s = await streaming();
    s.claude.forget();
    await tick();
    for (let i = 0; i < 200 && s.tutor().length === 0; i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(s.tutor()).toEqual([{ text: 'Half a thought', interrupted: 1 }]);
  });

  it('sessions and turns share drafts: a 401 that puts the message back supersedes an older save', async () => {
    const app = context([apiError(401, 'authentication_error')]);
    const opened = openIpcFeatures(app.context);
    const { call } = register(app.context, opened);
    const session = createAskSession(app.db, QuestionTextSchema.parse('Why does it go stale?'));
    expect(
      await opened.deps.turns.send({ sessionId: session.id, text: 'my answer', via: 'typed' }),
    ).toMatchObject({ ok: true });
    await until(() => app.events.some((e) => e.channel === 'turn:error'));
    // Typed before the restore (revision 0): dropped, so it can't overwrite the restored draft.
    await expect(
      call(sessionChannels.draft, { sessionId: session.id, draft: 'typed before' }),
    ).resolves.toEqual({ saved: false, superseded: true });
    await expect(
      call(sessionChannels.draft, { sessionId: session.id, draft: 'merged', rev: 1 }),
    ).resolves.toEqual({ saved: true });
  });

  it('a saved key retries the notes the account paused', async () => {
    const app = context([], apiError(403, 'permission_error'));
    const opened = openIpcFeatures(app.context);
    await chooseNotes(opened);
    await until(() => app.transport.seenStructured.length === 1);
    await sleep(50);
    expect(app.transport.seenStructured).toHaveLength(1);
    app.keySaved();
    await until(() => app.transport.seenStructured.length === 2);
    await closeFeatures(opened.opened, 2_000);
  });

  it('quitting aborts an extraction in flight and waits for its agent_runs row', async () => {
    const app = context([], [hanging([])]);
    const opened = openIpcFeatures(app.context);
    await chooseNotes(opened);
    await until(() => app.transport.seenStructured.length === 1);
    expect(extractorRuns(app)).toEqual([]);
    await closeFeatures(opened.opened, 2_000);
    expect(extractorRuns(app)).toEqual([{ failed: true }]);
  });

  it('removing the key aborts an extraction in flight', async () => {
    const app = context([], [hanging([])]);
    const opened = openIpcFeatures(app.context);
    await chooseNotes(opened);
    await until(() => app.transport.seenStructured.length === 1);
    app.claude.forget();
    await until(() => extractorRuns(app).length === 1);
    await closeFeatures(opened.opened, 2_000);
  });

  it('quitting stops watching the notes folder', async () => {
    const app = context([], apiError(403, 'permission_error'));
    const opened = openIpcFeatures(app.context);
    const folder = await chooseNotes(opened);
    await until(() => sourceCount(app).n === 1);
    // Watching: a new note is recorded.
    writeFileSync(join(folder, 'b.md'), 'b note\n');
    await until(() => sourceCount(app).n === 2);
    await closeFeatures(opened.opened, 2_000);
    writeFileSync(join(folder, 'c.md'), 'c note\n');
    await sleep(1_000);
    expect(sourceCount(app)).toEqual({ n: 2 });
  });

  it('quitting waits for the turn, then the extraction, each in its own window', async () => {
    // Scaled from 2 s: the turn stores 0.75 windows in, the extraction 1.25 windows in. Waited in
    // that order, both land; waited the other way, the extraction's window ends first and its
    // row is not in when quitting finishes.
    const settleMs = 600;
    const app = context(
      [abortsAfter(hanging(['Half ', 'a thought']), 450)],
      [abortsAfter(hanging([]), 750), routed('answer')],
    );
    const opened = openIpcFeatures(app.context);
    await chooseNotes(opened);
    await until(() => app.transport.seenStructured.length === 1);
    const session = createAskSession(app.db, QuestionTextSchema.parse('Why does it go stale?'));
    expect(await opened.deps.turns.respond(session.id)).toMatchObject({ ok: true });
    await until(() => app.events.filter((e) => e.channel === 'turn:delta').length === 2);

    await closeFeatures(opened.opened, settleMs);
    expect(
      app.db.prepare(`SELECT text, interrupted FROM messages WHERE role = 'tutor'`).all(),
    ).toEqual([{ text: 'Half a thought', interrupted: 1 }]);
    expect(extractorRuns(app)).toEqual([{ failed: true }]);
  });
});

/** A response whose request, once aborted, takes `ms` more to fail (a slow stop). */
function abortsAfter(respond: Respond, ms: number): Respond {
  return (init) => {
    const slow = new AbortController();
    init?.signal?.addEventListener('abort', () => {
      setTimeout(() => {
        slow.abort();
      }, ms);
    });
    return respond({ ...init, signal: slow.signal });
  };
}

/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
