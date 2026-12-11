import { z } from 'zod';
import { healthChannels } from '../../shared/healthIpc.js';
import { HealthReportSchema, NoPayloadSchema, type HealthReport } from '../../shared/ipc.js';
import { checkHealth } from '../health.js';
import { guarded, type IpcLike } from '../ipcGuard.js';
import type { IpcFeature } from '../ipcHandlers.js';

/** app:health, behind registerIpc's guard (src/main/ipcGuard.ts). It takes no payload. */
export function registerHealthIpc(ipc: IpcLike, health: () => Promise<HealthReport>): void {
  guarded(ipc, healthChannels.check, {
    // No arguments, or one undefined (what invoke(channel, undefined) sends).
    args: z.tuple([NoPayloadSchema.optional()]),
    result: HealthReportSchema,
    run: () => health(),
  });
}

declare module '../ipcHandlers.js' {
  interface IpcDeps {
    health(): Promise<HealthReport>;
  }
}

/** The health feature: the app's own health check, traced. Found by scripts/ipc-registry.mjs. */
export const ipcFeature: IpcFeature<'health'> = {
  open: (app) => ({
    deps: {
      health: () =>
        checkHealth(app.db, app.tracer, app.host.version, {
          'ipc.channel': healthChannels.check,
        }),
    },
  }),
  register: (ipc, deps) => {
    registerHealthIpc(ipc, () => deps.health());
  },
};
