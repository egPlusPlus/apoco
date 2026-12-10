import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TUTOR_SYSTEM } from '../../src/main/claude/agents.js';
import { registerAgentsIpc } from '../../src/main/claude/agentsIpc.js';
import { seedPrompts } from '../../src/main/claude/promptVersions.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import type { IpcLike, IpcListener, IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { agentsChannels, MAX_PROMPT_UTF16 } from '../../src/shared/agentsIpc.js';

// Written from the agents-01 entry: Builder mode's channels sit behind registerIpc's guard,
// validate every payload, and their spans hold ids and sizes, never prompt text.

const APP: IpcSenderEvent = { senderFrame: { url: 'app://apoco/' } };
const EDIT = 'EDITED-PROMPT-TEXT never give the answer';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup() {
  const db: Db = openDb(':memory:');
  migrate(db);
  seedPrompts(db); // main does this at startup
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const handlers = new Map<string, IpcListener>();
  const ipc: IpcLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    on() {
      throw new Error('agents has no sync channels');
    },
  };
  registerAgentsIpc(ipc, { db, tracer: telemetry.tracer });
  const invoke = async (channel: string, event: IpcSenderEvent, ...args: unknown[]) => {
    const h = handlers.get(channel);
    if (h === undefined) throw new Error(`no handler for ${channel}`);
    return await h(event, ...args);
  };
  const versions = () =>
    z
      .array(z.object({ version: z.number() }))
      .parse(db.prepare("SELECT version FROM prompt_versions WHERE agent = 'tutor'").all())
      .map((r) => r.version);
  const spans = () =>
    z
      .array(z.object({ name: z.string(), attributes: z.string() }))
      .parse(db.prepare('SELECT name, attributes FROM spans').all());
  return { db, handlers, invoke, versions, spans };
}

describe('registerAgentsIpc', () => {
  it('registers exactly the Builder mode channels', () => {
    const { handlers } = setup();
    expect([...handlers.keys()].sort()).toEqual(Object.values(agentsChannels).sort());
  });

  it.each(Object.values(agentsChannels))('%s refuses a foreign sender', async (channel) => {
    const { invoke, versions } = setup();
    await expect(
      invoke(channel, { senderFrame: { url: 'https://evil.example/' } }, {}),
    ).rejects.toThrow('unknown sender');
    expect(versions()).toEqual([1]); // the seeded default only: nothing saved
  });

  it('query:agents lists the tutor’s current prompt', async () => {
    const { invoke } = setup();
    const agents = z
      .array(z.object({ agent: z.string(), prompt: z.unknown() }))
      .parse(await invoke(agentsChannels.list, APP));
    expect(agents.find((a) => a.agent === 'tutor')?.prompt).toEqual({
      version: 1,
      text: TUTOR_SYSTEM,
      edited: false,
      defaultText: TUTOR_SYSTEM,
    });
    await expect(invoke(agentsChannels.list, APP, 'extra')).rejects.toThrow('malformed payload');
  });

  it('agent:prompt:save saves a new version, and refuses bad payloads as malformed', async () => {
    const { invoke, versions, spans } = setup();
    await invoke(agentsChannels.setBuilderMode, APP, { on: true });
    for (const bad of [
      undefined,
      'text',
      { agent: 'tutor', text: EDIT },
      { agent: 'nobody', text: EDIT, baseVersion: 1 },
      { agent: 'tutor', text: ' ', baseVersion: 1 },
      { agent: 'tutor', text: 'x'.repeat(MAX_PROMPT_UTF16 + 1), baseVersion: 1 },
      { agent: 'tutor', text: EDIT, baseVersion: 0 },
      { agent: 'tutor', text: EDIT, baseVersion: 1, extra: true },
    ]) {
      await expect(invoke(agentsChannels.save, APP, bad)).resolves.toEqual({
        ok: false,
        error: 'malformed',
      });
    }
    expect(versions()).toEqual([1]);

    const request = { agent: 'tutor', text: EDIT, baseVersion: 1 };
    await expect(invoke(agentsChannels.save, APP, request)).resolves.toEqual({
      ok: true,
      version: 2,
    });
    await expect(invoke(agentsChannels.save, APP, request)).resolves.toEqual({
      ok: false,
      error: 'conflict',
    });
    expect(versions()).toEqual([1, 2]);

    const saved = spans().filter((s) => s.name === 'agent.prompt.save');
    expect(saved.length).toBeGreaterThan(0);
    const attributes = saved.map((s) => s.attributes).join('\n');
    expect(attributes).toContain('"prompt.length_utf16":40');
    expect(attributes).toContain('"prompt.version":2');
    expect(attributes).not.toContain('EDITED-PROMPT-TEXT');
  });

  it('builder mode is off by default and can be turned on', async () => {
    const { invoke } = setup();
    await expect(invoke(agentsChannels.builderMode, APP)).resolves.toEqual({ on: false });
    await expect(invoke(agentsChannels.setBuilderMode, APP, { on: true })).resolves.toEqual({
      on: true,
    });
    await expect(invoke(agentsChannels.builderMode, APP)).resolves.toEqual({ on: true });
    await expect(invoke(agentsChannels.setBuilderMode, APP, { on: 'yes' })).rejects.toThrow(
      'malformed payload',
    );
  });

  it('agent:prompt:save is refused while Builder mode is off; reading still works', async () => {
    const { invoke, versions, spans } = setup();
    const request = { agent: 'tutor', text: EDIT, baseVersion: 1 };
    await expect(invoke(agentsChannels.save, APP, request)).resolves.toEqual({
      ok: false,
      error: 'builder-mode-off',
    });
    await invoke(agentsChannels.setBuilderMode, APP, { on: true });
    await invoke(agentsChannels.setBuilderMode, APP, { on: false });
    await expect(invoke(agentsChannels.save, APP, request)).resolves.toEqual({
      ok: false,
      error: 'builder-mode-off',
    });
    expect(versions()).toEqual([1]);
    const agents = z
      .array(z.object({ agent: z.string(), prompt: z.unknown() }))
      .parse(await invoke(agentsChannels.list, APP));
    expect(agents.find((a) => a.agent === 'tutor')?.prompt).toMatchObject({ version: 1 });
    expect(
      spans()
        .map((s) => s.attributes)
        .join('\n'),
    ).toContain('"prompt.error":"builder-mode-off"');

    await invoke(agentsChannels.setBuilderMode, APP, { on: true });
    await expect(invoke(agentsChannels.save, APP, request)).resolves.toEqual({
      ok: true,
      version: 2,
    });
    expect(versions()).toEqual([1, 2]);
  });
});
