import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordAgentRun, type AgentRun } from '../../src/main/claude/agentRuns.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { monthBounds, usageBetween, usageThisMonth } from '../../src/main/usage/usageStore.js';
import { formatTokens, UsageMonthSchema } from '../../src/shared/usageIpc.js';

// Written from the settings-01 entry and architecture/index.html ("Billing: Settings shows this
// month's tokens from agent_runs"; agent_runs keeps cache_read and cache_write apart).
// "This month" is the calendar month in the Mac's local time zone.

const savedTz = process.env.TZ;
beforeEach(() => {
  process.env.TZ = 'America/Los_Angeles';
});
afterEach(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

function db(): Db {
  const d = openDb(':memory:');
  migrate(d);
  return d;
}

function run(tokens: Partial<AgentRun> = {}): AgentRun {
  return {
    agent: 'tutor',
    model: 'claude-opus-5-5',
    effort: 'medium',
    sessionId: null,
    promptVersion: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    stopReason: 'end_turn',
    error: null,
    latencyMs: 10,
    ...tokens,
  };
}

const at = (iso: string) => Date.parse(iso);

describe('monthBounds', () => {
  it('is local midnight on the 1st of this month and of the next', () => {
    // 10 Dec 2026, noon in Los Angeles (UTC-8).
    expect(monthBounds(at('2026-12-10T20:00:00Z'))).toEqual({
      from: at('2026-12-01T08:00:00Z'),
      to: at('2027-01-01T08:00:00Z'),
    });
  });

  it('uses the local date, not the UTC one, near midnight on the last day', () => {
    // 31 Dec 2026 23:30 in Los Angeles is already 1 Jan in UTC: still December here.
    expect(monthBounds(at('2027-01-01T07:30:00Z'))).toEqual({
      from: at('2026-12-01T08:00:00Z'),
      to: at('2027-01-01T08:00:00Z'),
    });
    // Half an hour later it is January.
    expect(monthBounds(at('2027-01-01T08:00:00Z')).from).toBe(at('2027-01-01T08:00:00Z'));
  });

  it('follows a daylight-saving change inside the month', () => {
    process.env.TZ = 'America/New_York';
    // March 2026 starts in EST (UTC-5) and ends in EDT (UTC-4): an hour short of 31 days.
    const { from, to } = monthBounds(at('2026-03-15T12:00:00Z'));
    expect(from).toBe(at('2026-03-01T05:00:00Z'));
    expect(to).toBe(at('2026-04-01T04:00:00Z'));
    expect(to - from).toBe(31 * 24 * 3_600_000 - 3_600_000);
  });

  it('handles a half-hour offset ahead of UTC', () => {
    process.env.TZ = 'Asia/Kolkata';
    // 30 Nov 20:00 UTC is 1 Dec 01:30 in India (UTC+5:30).
    expect(monthBounds(at('2026-11-30T20:00:00Z'))).toEqual({
      from: at('2026-11-30T18:30:00Z'),
      to: at('2026-12-31T18:30:00Z'),
    });
  });
});

describe('usageBetween', () => {
  const from = at('2026-12-01T08:00:00Z');
  const to = at('2027-01-01T08:00:00Z');

  it('is all zeros for a month with no runs', () => {
    const d = db();
    recordAgentRun(d, run({ inputTokens: 5 }), from - 1);
    expect(usageBetween(d, from, to).sums).toEqual({
      inputTokens: '0',
      outputTokens: '0',
      cacheReadTokens: '0',
      cacheWriteTokens: '0',
    });
  });

  it('sums every run from the first instant of the month up to, not including, the next', () => {
    const d = db();
    recordAgentRun(d, run({ inputTokens: 1_000, outputTokens: 1 }), from - 1); // November
    recordAgentRun(d, run({ inputTokens: 1, outputTokens: 2, cacheRead: 3, cacheWrite: 4 }), from);
    recordAgentRun(
      d,
      run({ inputTokens: 10, outputTokens: 20, cacheRead: 30, cacheWrite: 40 }),
      to - 1,
    );
    // A failed call still counts what it used.
    recordAgentRun(
      d,
      run({ inputTokens: 100, stopReason: null, error: 'APIConnectionError' }),
      at('2026-12-15T00:00:00Z'),
    );
    recordAgentRun(d, run({ inputTokens: 2_000, outputTokens: 2 }), to); // January
    expect(usageBetween(d, from, to).sums).toEqual({
      inputTokens: '111',
      outputTokens: '22',
      cacheReadTokens: '33',
      cacheWriteTokens: '44',
    });
  });

  it('keeps sums past Number.MAX_SAFE_INTEGER exact', () => {
    const d = db();
    const big = 2 ** 52;
    for (let i = 0; i < 3; i++) recordAgentRun(d, run({ outputTokens: big }), from + i);
    // 3 * 2^52 = 13510798882111488, above 2^53; as a float it would still be exact, so add 1.
    recordAgentRun(d, run({ outputTokens: 1 }), from + 3);
    expect(usageBetween(d, from, to).sums.outputTokens).toBe('13510798882111489');
  });

  it('carries the largest SQLite integer exactly', () => {
    const d = db();
    d.prepare(
      `INSERT INTO agent_runs VALUES ('01J0000000000000000000RUN1', 'tutor', 'm', 'low', NULL, 0,
         9223372036854775807, 0, 0, 0, 'end_turn', NULL, 1, ?)`,
    ).run(from);
    const usage = usageBetween(d, from, to).sums;
    expect(usage.inputTokens).toBe('9223372036854775807');
    expect(formatTokens(usage.inputTokens)).toBe('9,223,372,036,854,775,807');
  });

  it('fails rather than report a wrong total when a sum overflows', () => {
    const d = db();
    const insert = d.prepare(
      `INSERT INTO agent_runs VALUES (?, 'tutor', 'm', 'low', NULL, 0,
         9223372036854775807, 0, 0, 0, 'end_turn', NULL, 1, ?)`,
    );
    insert.run('01J0000000000000000000RUN1', from);
    insert.run('01J0000000000000000000RUN2', from + 1);
    expect(() => usageBetween(d, from, to)).toThrow(/overflow/);
  });

  it('reads the month through the created_at index, not a full scan', () => {
    const d = db();
    const plan = d
      .prepare(
        `EXPLAIN QUERY PLAN SELECT SUM(input_tokens) FROM agent_runs
           WHERE created_at >= ? AND created_at < ?`,
      )
      .all(from, to);
    expect(JSON.stringify(plan)).toContain(
      'USING INDEX agent_runs_created (created_at>? AND created_at<?)',
    );
  });
});

describe('usageThisMonth', () => {
  it('returns the local month around now and its sums, valid for the window', () => {
    const d = db();
    const now = at('2027-01-01T07:30:00Z'); // 31 Dec 23:30 in Los Angeles
    recordAgentRun(d, run({ inputTokens: 7, outputTokens: 8, cacheRead: 9, cacheWrite: 1 }), now);
    recordAgentRun(d, run({ inputTokens: 50 }), at('2027-01-01T08:00:00Z')); // January, local
    const { runs, usage } = usageThisMonth(d, now);
    expect(runs).toBe(1);
    expect(usage).toEqual({
      from: at('2026-12-01T08:00:00Z'),
      to: at('2027-01-01T08:00:00Z'),
      inputTokens: '7',
      outputTokens: '8',
      cacheReadTokens: '9',
      cacheWriteTokens: '1',
    });
    expect(UsageMonthSchema.parse(usage)).toEqual(usage);
  });
});

describe('formatTokens', () => {
  it.each([
    ['0', '0'],
    ['999', '999'],
    ['1000', '1,000'],
    ['13510798882111489', '13,510,798,882,111,489'],
  ])('%s reads %s', (count, shown) => {
    expect(formatTokens(count)).toBe(shown);
  });
});
