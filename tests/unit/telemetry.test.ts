import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { migrations } from '../../src/main/db/migrations.js';
import { checkHealth } from '../../src/main/health.js';
import {
  MAX_ATTRIBUTE_STRING,
  pruneSpans,
  sanitizeAttribute,
} from '../../src/main/telemetry/sqliteSpanExporter.js';
import { inSpan, startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';

const Row = z.object({
  name: z.string(),
  parent_span_id: z.string().nullable(),
  trace_id: z.string(),
  service_name: z.string(),
  status: z.string(),
  attributes: z.string(),
});

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup(): { db: Db; t: Telemetry } {
  const db = openDb(':memory:');
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  return { db, t: telemetry };
}

describe('local span store', () => {
  it('records the health action as a root span with a child db span in one trace', async () => {
    const { db, t } = setup();
    const report = await checkHealth(db, t.tracer, 'test', { 'smoke.run_id': 'run-1' });
    expect(report).toEqual({ db: 'ok', schemaVersion: migrations.at(-1)?.id, version: 'test' });

    const rows = z.array(Row).parse(db.prepare('SELECT * FROM spans ORDER BY start_ms').all());
    const root = rows.find((r) => r.name === 'app.health');
    const child = rows.find((r) => r.name === 'db.query');
    expect(root?.parent_span_id).toBeNull();
    expect(root?.service_name).toBe('apoco-main');
    expect(root?.status).toBe('ok');
    expect(JSON.parse(root?.attributes ?? '{}')).toEqual({ 'smoke.run_id': 'run-1' });
    expect(child?.trace_id).toBe(root?.trace_id);
    expect(child?.parent_span_id).not.toBeNull();
  });

  it('records a thrown error as an error span and rethrows', async () => {
    const { db, t } = setup();
    await expect(
      inSpan(t.tracer, 'boom', () => {
        throw new TypeError('nope');
      }),
    ).rejects.toThrow('nope');
    const row = Row.parse(db.prepare("SELECT * FROM spans WHERE name = 'boom'").get());
    expect(row.status).toBe('error');
  });

  it('prunes spans older than the retention window', () => {
    const db = openDb(':memory:');
    migrate(db);
    const day = 24 * 60 * 60 * 1000;
    const now = 100 * day;
    const insert = db.prepare(
      `INSERT INTO spans VALUES (?, 't', NULL, 'n', 's', ?, 1, 'ok', '{}')`,
    );
    insert.run('old', now - 8 * day);
    insert.run('new', now - 1 * day);
    expect(pruneSpans(db, 7, now)).toBe(1);
    expect(db.prepare('SELECT span_id FROM spans').all()).toEqual([{ span_id: 'new' }]);
  });
});

describe('sanitizeAttribute', () => {
  it('redacts API keys', () => {
    expect(sanitizeAttribute('key sk-ant-api03-abcDEF_123 here')).toBe('key [redacted] here');
  });

  it('redacts Bearer tokens and x-api-key values with the shared redactor', () => {
    expect(sanitizeAttribute('Authorization: Bearer opaque.token-1')).toBe(
      'Authorization: Bearer [redacted]',
    );
    expect(sanitizeAttribute('x-api-key: opaque-token-2')).toBe('x-api-key: [redacted]');
  });

  it('cuts long strings so content cannot be stored', () => {
    const out = sanitizeAttribute('x'.repeat(5000));
    expect(typeof out === 'string' && out.length).toBeLessThan(MAX_ATTRIBUTE_STRING + 30);
  });

  it('keeps numbers and booleans', () => {
    expect(sanitizeAttribute(42)).toBe(42);
    expect(sanitizeAttribute(true)).toBe(true);
  });
});
