import { ExportResultCode, hrTimeToMilliseconds, type ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { SpanStatusCode, type AttributeValue } from '@opentelemetry/api';
import type { Db } from '../db/db.js';

/** Spans hold sizes, durations and ids, never content. Long strings are cut so prompts can't land here. */
export const MAX_ATTRIBUTE_STRING = 120;
const KEY_PATTERN = /sk-ant-[\w-]+/g;

export function sanitizeAttribute(value: AttributeValue | undefined): AttributeValue | null {
  if (value === undefined) return null;
  if (typeof value === 'string') {
    const redacted = value.replace(KEY_PATTERN, '[redacted]');
    return redacted.length > MAX_ATTRIBUTE_STRING
      ? `${redacted.slice(0, MAX_ATTRIBUTE_STRING)}…[truncated ${String(redacted.length)}]`
      : redacted;
  }
  if (Array.isArray(value)) return value.length > 50 ? `[array of ${String(value.length)}]` : value;
  return value;
}

function statusName(code: SpanStatusCode): 'unset' | 'ok' | 'error' {
  switch (code) {
    case SpanStatusCode.UNSET:
      return 'unset';
    case SpanStatusCode.OK:
      return 'ok';
    case SpanStatusCode.ERROR:
      return 'error';
  }
}

export class SqliteSpanExporter implements SpanExporter {
  private readonly insert;

  constructor(private readonly db: Db) {
    this.insert = db.prepare(
      `INSERT OR REPLACE INTO spans
         (span_id, trace_id, parent_span_id, name, service_name, start_ms, duration_ms, status, attributes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    try {
      const write = this.db.transaction((batch: ReadableSpan[]) => {
        for (const s of batch) {
          const ctx = s.spanContext();
          const attrs = Object.fromEntries(
            Object.entries(s.attributes).map(([k, v]) => [k, sanitizeAttribute(v)]),
          );
          const service = s.resource.attributes['service.name'];
          this.insert.run(
            ctx.spanId,
            ctx.traceId,
            s.parentSpanContext?.spanId ?? null,
            s.name,
            typeof service === 'string' ? service : 'unknown',
            hrTimeToMilliseconds(s.startTime),
            hrTimeToMilliseconds(s.duration),
            statusName(s.status.code),
            JSON.stringify(attrs),
          );
        }
      });
      write(spans);
      done({ code: ExportResultCode.SUCCESS });
    } catch (error: unknown) {
      done({
        code: ExportResultCode.FAILED,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** Keeps a rolling window of spans. Returns the number of rows removed. */
export function pruneSpans(db: Db, keepDays: number, nowMs: number = Date.now()): number {
  const cutoff = nowMs - keepDays * 24 * 60 * 60 * 1000;
  return db.prepare('DELETE FROM spans WHERE start_ms < ?').run(cutoff).changes;
}
