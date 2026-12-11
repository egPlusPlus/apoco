import { z } from 'zod';
import type { IpcContract } from './ipc.js';

/**
 * Token usage channels (architecture "Billing": Settings shows this month's tokens from
 * agent_runs). The usage feature module: main's half is src/main/usage/usageIpc.ts, the
 * window's src/main/usage/usagePreload.ts.
 */
export const usageChannels = {
  month: 'query:usage',
} as const;

/** The usage feature's part of the IPC contract (src/shared/ipc.ts). */
export const ipcContract = {
  feature: 'usage',
  invoke: [usageChannels.month],
  sync: [],
  events: [],
} as const satisfies IpcContract;

/**
 * A token total as a decimal string. A month's sum can pass Number.MAX_SAFE_INTEGER only in
 * theory, but a string carries any SQLite integer exactly, so the window never shows a rounded
 * count.
 */
export const TokenCountSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);
export type TokenCount = z.infer<typeof TokenCountSchema>;

/**
 * This month's usage: the sums over every agent_runs row created in [from, to), where from and
 * to are local midnight on the 1st of this month and of the next (unix ms, the Mac's time zone).
 * Cache reads and writes are kept apart from input: the API counts them separately, and they
 * are how you check caching works.
 */
export const UsageMonthSchema = z
  .strictObject({
    from: z.number().int().nonnegative(),
    to: z.number().int().nonnegative(),
    inputTokens: TokenCountSchema,
    outputTokens: TokenCountSchema,
    cacheReadTokens: TokenCountSchema,
    cacheWriteTokens: TokenCountSchema,
  })
  .refine((u) => u.from < u.to, { error: 'from must be before to' });
export type UsageMonth = z.infer<typeof UsageMonthSchema>;

/** "1,234,567": grouped, exact for any TokenCount. */
export function formatTokens(count: TokenCount): string {
  return BigInt(count).toLocaleString('en-US');
}

/** The usage part of window.apoco (src/main/usage/usagePreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    /** This month's token sums from agent_runs. Read-only; costs nothing. */
    usageThisMonth(): Promise<UsageMonth>;
  }
}
