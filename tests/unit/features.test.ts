import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { openIpcFeatures } from '../../src/generated/ipcFeatures.js';
import { ClientHolder } from '../../src/main/claude/clientHolder.js';
import { DEFAULT_PROMPTS } from '../../src/main/claude/promptVersions.js';
import { migrate, openDb } from '../../src/main/db/db.js';
import { closeFeatures, perApp, type FeatureContext } from '../../src/main/features.js';
import type { IpcLike } from '../../src/main/ipcGuard.js';
import { registerIpc } from '../../src/main/ipcHandlers.js';
import { ApiKey } from '../../src/main/key/apiKey.js';
import type { KeyGeneration } from '../../src/main/key/keyStore.js';
import { createAskSession } from '../../src/main/sessions/sessionStore.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { contract } from '../../src/shared/ipc.js';
import { QuestionTextSchema } from '../../src/shared/sessionIpc.js';
import { fakeTransport, hanging, routed, type Respond } from './helpers/fakeAnthropic.js';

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

/** An app context on a scratch database, with main's key hooks and a fake Anthropic. */
function context(responses: Respond[] = []) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'apoco-features-')), 'tutor.db'));
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const transport = fakeTransport(responses, { structured: routed('answer') });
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
  return { context: app, db, claude, events };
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

describe('the feature factories', () => {
  it('build every feature module’s deps, which register the whole contract', () => {
    const { context: app } = context();
    const opened = openIpcFeatures(app);
    const invoke: string[] = [];
    const sync: string[] = [];
    const ipc: IpcLike = {
      handle: (channel) => {
        invoke.push(channel);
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
});
