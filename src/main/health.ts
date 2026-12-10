import type { Tracer } from '@opentelemetry/api';
import type { HealthReport } from '../shared/ipc.js';
import { schemaVersion, type Db } from './db/db.js';
import { inSpan } from './telemetry/tracing.js';

/** The one action every layer can run: the app's own health check, traced end to end. */
export function checkHealth(
  db: Db,
  tracer: Tracer,
  version: string,
  attributes: Record<string, string> = {},
): Promise<HealthReport> {
  return inSpan(
    tracer,
    'app.health',
    async () => {
      const ok = await inSpan(tracer, 'db.query', () => {
        const row: unknown = db.prepare('SELECT 1 AS one').get();
        return typeof row === 'object' && row !== null && 'one' in row && row.one === 1;
      });
      return { db: ok ? 'ok' : 'error', schemaVersion: schemaVersion(db), version };
    },
    attributes,
  );
}
