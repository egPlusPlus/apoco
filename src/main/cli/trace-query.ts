import { z } from 'zod';
import { parseEnv } from '../../shared/env.js';
import { openDb } from '../db/db.js';
import { dataDir, dbPath } from '../paths.js';

const SpanRow = z.object({
  span_id: z.string(),
  trace_id: z.string(),
  parent_span_id: z.string().nullable(),
  name: z.string(),
  service_name: z.string(),
  duration_ms: z.number(),
  status: z.string(),
});

/** Prints, as JSON, every span in the trace whose root carries smoke.run_id = argv[2]. */
function main(): void {
  const runId = process.argv[2];
  if (runId === undefined) throw new Error('usage: trace-query <run-id>');
  const db = openDb(dbPath(dataDir(parseEnv(process.env))));
  try {
    const root: unknown = db
      .prepare(
        `SELECT trace_id FROM spans
         WHERE json_extract(attributes, '$."smoke.run_id"') = ? LIMIT 1`,
      )
      .get(runId);
    const traceId = z.object({ trace_id: z.string() }).safeParse(root);
    const spans = traceId.success
      ? z
          .array(SpanRow)
          .parse(
            db
              .prepare('SELECT * FROM spans WHERE trace_id = ? ORDER BY start_ms')
              .all(traceId.data.trace_id),
          )
      : [];
    process.stdout.write(`${JSON.stringify(spans)}\n`);
  } finally {
    db.close();
  }
}

main();
