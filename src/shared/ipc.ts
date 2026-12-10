import { z } from 'zod';

/** Every channel the window may use. main validates each payload with these schemas. */
export const HealthReportSchema = z.object({
  db: z.enum(['ok', 'error']),
  schemaVersion: z.number().int().nonnegative(),
  version: z.string(),
});
export type HealthReport = z.infer<typeof HealthReportSchema>;

export const channels = {
  health: 'app:health',
} as const;

/** The API the preload script exposes as window.apoco. */
export interface ApocoBridge {
  health(): Promise<HealthReport>;
}
