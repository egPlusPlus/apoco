import type { Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import { UsageMonthSchema, usageChannels } from '../../shared/usageIpc.js';
import type { Db } from '../db/db.js';
import { guarded, type IpcLike } from '../ipcGuard.js';
import type { IpcFeature } from '../ipcHandlers.js';
import { usageThisMonth } from './usageStore.js';

export interface UsageIpcDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  /** The clock that decides which month is "this month". Date.now unless a test fixes it. */
  readonly now?: () => number;
}

/**
 * query:usage, behind registerIpc's guard (src/main/ipcGuard.ts). Read-only: it sums
 * agent_runs and never calls Claude. Its span holds the month's bounds and the run count only.
 */
export function registerUsageIpc(ipc: IpcLike, deps: UsageIpcDeps): void {
  const { db, tracer, now = Date.now } = deps;
  guarded(ipc, usageChannels.month, {
    // No arguments, or one undefined (what invoke(channel, undefined) sends).
    args: z.tuple([z.undefined().optional()]),
    result: UsageMonthSchema,
    trace: { tracer, span: 'query.usage' },
    run: (span) => {
      const { runs, usage } = usageThisMonth(db, now());
      span?.setAttributes({ 'usage.from': usage.from, 'usage.to': usage.to, 'usage.runs': runs });
      return usage;
    },
  });
}

declare module '../ipcHandlers.js' {
  interface IpcDeps {
    readonly usage: UsageIpcDeps;
  }
}

/** The usage feature: it reads agent_runs, so it builds nothing. Found by scripts/ipc-registry.mjs. */
export const ipcFeature: IpcFeature<'usage'> = {
  open: (app) => ({ deps: { usage: { db: app.db, tracer: app.tracer } } }),
  register: (ipc, deps) => {
    registerUsageIpc(ipc, deps.usage);
  },
};
