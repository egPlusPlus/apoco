import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { recordAgentRun } from '../../src/main/claude/agentRuns.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import type { IpcLike, IpcListener, IpcSenderEvent } from '../../src/main/ipcGuard.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { registerUsageIpc } from '../../src/main/usage/usageIpc.js';
import { usageChannels } from '../../src/shared/usageIpc.js';

// Written from the settings-01 entry: query:usage is a read-only screen query behind the guard.

const APP: IpcSenderEvent = { senderFrame: { url: 'app://apoco/' } };
const NOW = Date.parse('2026-12-10T20:00:00Z'); // 10 Dec 2026, noon in Los Angeles
const FROM = Date.parse('2026-12-01T08:00:00Z');
const TO = Date.parse('2027-01-01T08:00:00Z');

const savedTz = process.env.TZ;
let telemetry: Telemetry | undefined;
beforeEach(() => {
  process.env.TZ = 'America/Los_Angeles';
});
afterEach(async () => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup() {
  const db: Db = openDb(join(mkdtempSync(join(tmpdir(), 'apoco-usage-')), 'tutor.db'));
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const handlers = new Map<string, IpcListener>();
  const ipc: IpcLike = {
    handle(channel, listener) {
      expect(handlers.has(channel)).toBe(false);
      handlers.set(channel, listener);
    },
    on() {
      throw new Error('usage has no sync channels');
    },
  };
  registerUsageIpc(ipc, { db, tracer: telemetry.tracer, now: () => NOW });
  const invoke = async (channel: string, event: IpcSenderEvent, ...args: unknown[]) => {
    const h = handlers.get(channel);
    if (h === undefined) throw new Error(`no handler for ${channel}`);
    return await h(event, ...args);
  };
  const spans = () =>
    z
      .array(z.object({ name: z.string(), attributes: z.string(), status: z.string() }))
      .parse(db.prepare('SELECT name, attributes, status FROM spans ORDER BY start_ms').all());
  return { db, handlers, invoke, spans };
}

function seed(db: Db): void {
  const base = {
    agent: 'tutor',
    model: 'claude-opus-5-5',
    effort: 'medium',
    sessionId: null,
    promptVersion: 1,
    stopReason: 'end_turn',
    error: null,
    latencyMs: 10,
  } as const;
  recordAgentRun(
    db,
    { ...base, inputTokens: 1_200, outputTokens: 340, cacheRead: 5_000, cacheWrite: 60 },
    FROM,
  );
  recordAgentRun(
    db,
    { ...base, inputTokens: 999, outputTokens: 999, cacheRead: 999, cacheWrite: 999 },
    FROM - 1,
  );
}

describe('registerUsageIpc', () => {
  it('registers exactly query:usage', () => {
    const { handlers } = setup();
    expect([...handlers.keys()]).toEqual([usageChannels.month]);
    expect(usageChannels.month).toBe('query:usage');
  });

  it("answers this month's sums from agent_runs", async () => {
    const { db, invoke } = setup();
    seed(db);
    expect(await invoke('query:usage', APP)).toEqual({
      from: FROM,
      to: TO,
      inputTokens: '1200',
      outputTokens: '340',
      cacheReadTokens: '5000',
      cacheWriteTokens: '60',
    });
    // invoke(channel, undefined) is the same call.
    expect(await invoke('query:usage', APP, undefined)).toMatchObject({ inputTokens: '1200' });
  });

  it.each([
    ['another site', { senderFrame: { url: 'https://evil.example/' } }],
    ['a look-alike scheme', { senderFrame: { url: 'app://apocox/' } }],
    ['a file page', { senderFrame: { url: 'file:///x' } }],
    ['no frame', { senderFrame: null }],
  ])('refuses %s', async (_name, event: IpcSenderEvent) => {
    const { invoke } = setup();
    await expect(invoke('query:usage', event)).rejects.toThrow('unknown sender');
  });

  it.each([
    ['a payload', ['2026-12']],
    ['an object', [{ month: 12 }]],
    ['two payloads', [undefined, undefined]],
  ])('refuses %s', async (_name, args) => {
    const { invoke } = setup();
    await expect(invoke('query:usage', APP, ...args)).rejects.toThrow('malformed payload');
  });

  it('traces each call with the month and sizes, never text', async () => {
    const { db, invoke, spans } = setup();
    seed(db);
    await invoke('query:usage', APP);
    const rows = spans().filter((s) => s.name === 'query.usage');
    expect(rows).toHaveLength(1);
    const attrs = z.record(z.string(), z.unknown()).parse(JSON.parse(rows[0]?.attributes ?? ''));
    expect(attrs).toEqual({
      'ipc.channel': 'query:usage',
      'usage.from': FROM,
      'usage.to': TO,
      'usage.runs': 1,
    });
  });

  it('a failed read is an error on the span, and nothing crosses IPC', async () => {
    const { db, invoke, spans } = setup();
    db.exec('DROP TABLE agent_runs');
    await expect(invoke('query:usage', APP)).rejects.toThrow();
    expect(spans().find((s) => s.name === 'query.usage')?.status).toBe('error');
  });
});
