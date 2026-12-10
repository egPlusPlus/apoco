import { z } from 'zod';
import { TokenCountSchema, type UsageMonth } from '../../shared/usageIpc.js';
import type { Db } from '../db/db.js';

/** A calendar month as a half-open range of unix ms: [from, to). */
export interface MonthRange {
  readonly from: number;
  readonly to: number;
}

/**
 * The calendar month around `now` in the process's local time zone (the Mac's): local midnight
 * on the 1st of this month, up to local midnight on the 1st of the next. Date's local-time
 * constructor handles daylight-saving changes and offsets that aren't whole hours.
 */
export function monthBounds(now: number): MonthRange {
  const d = new Date(now);
  return {
    from: new Date(d.getFullYear(), d.getMonth(), 1).getTime(),
    to: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime(),
  };
}

export type TokenSums = Omit<UsageMonth, 'from' | 'to'>;

// SQLite's SUM is exact over 64-bit integers and raises "integer overflow" rather than round.
// Read as BigInt so the totals stay exact past Number.MAX_SAFE_INTEGER.
const SumsRow = z.strictObject({
  runs: z.bigint().nonnegative(),
  input: z.bigint().nonnegative(),
  output: z.bigint().nonnegative(),
  cacheRead: z.bigint().nonnegative(),
  cacheWrite: z.bigint().nonnegative(),
});

/**
 * The range predicate is the agent_runs_created index's (migration 1), so this reads only the
 * month's rows: a range scan, not a table scan (tests/unit/usage.test.ts checks the plan).
 */
export const SUMS_SQL = `
  SELECT COUNT(*)                        AS runs,
         COALESCE(SUM(input_tokens), 0)  AS input,
         COALESCE(SUM(output_tokens), 0) AS output,
         COALESCE(SUM(cache_read), 0)    AS cacheRead,
         COALESCE(SUM(cache_write), 0)   AS cacheWrite
    FROM agent_runs
   WHERE created_at >= ? AND created_at < ?`;

/** Token sums over every agent run created in [from, to), and how many runs that was. */
export function usageBetween(db: Db, from: number, to: number): { runs: number; sums: TokenSums } {
  const row = SumsRow.parse(db.prepare(SUMS_SQL).safeIntegers(true).get(from, to));
  const count = (n: bigint) => TokenCountSchema.parse(n.toString());
  return {
    runs: Number(row.runs),
    sums: {
      inputTokens: count(row.input),
      outputTokens: count(row.output),
      cacheReadTokens: count(row.cacheRead),
      cacheWriteTokens: count(row.cacheWrite),
    },
  };
}

/** This month's usage, as query:usage answers it, and how many runs it covers. */
export function usageThisMonth(db: Db, now: number): { runs: number; usage: UsageMonth } {
  const { from, to } = monthBounds(now);
  const { runs, sums } = usageBetween(db, from, to);
  return { runs, usage: { from, to, ...sums } };
}
