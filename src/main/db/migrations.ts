/**
 * Numbered migrations, applied in order inside one transaction at launch.
 * Never edit a shipped migration; add a new one.
 */
export interface Migration {
  readonly id: number;
  readonly name: string;
  readonly sql: string;
}

export const migrations: readonly Migration[] = [
  {
    id: 1,
    name: 'spans',
    sql: `
      CREATE TABLE spans (
        span_id        TEXT PRIMARY KEY,
        trace_id       TEXT NOT NULL,
        parent_span_id TEXT,
        name           TEXT NOT NULL,
        service_name   TEXT NOT NULL,
        start_ms       REAL NOT NULL,
        duration_ms    REAL NOT NULL,
        status         TEXT NOT NULL CHECK (status IN ('unset', 'ok', 'error')),
        attributes     TEXT NOT NULL
      ) STRICT;
      CREATE INDEX spans_trace ON spans (trace_id);
      CREATE INDEX spans_name_start ON spans (name, start_ms);
    `,
  },
];
