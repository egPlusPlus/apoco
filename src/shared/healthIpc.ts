import type { HealthReport, IpcContract } from './ipc.js';

/**
 * The app's health check (architecture "Observability": the one action every layer can run).
 * The health feature module: main's half is src/main/health/healthIpc.ts, the window's
 * src/main/health/healthPreload.ts.
 */
export const healthChannels = {
  check: 'app:health',
} as const;

/** The health feature's part of the IPC contract (src/shared/ipc.ts). */
export const ipcContract = {
  feature: 'health',
  invoke: [healthChannels.check],
  sync: [],
  events: [],
} as const satisfies IpcContract;

/** The health part of window.apoco (src/main/health/healthPreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    health(): Promise<HealthReport>;
  }
}
