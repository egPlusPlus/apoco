import { parseEnv, type AppEnv } from '../shared/env.js';
import { migrate, openDb, schemaVersion, type Db } from './db/db.js';
import { createLogger, type Logger } from './log/logger.js';
import { dataDir, dbPath, logsDir } from './paths.js';
import { pruneSpans } from './telemetry/sqliteSpanExporter.js';
import { inSpan, startTelemetry, type Telemetry } from './telemetry/tracing.js';

export interface Core {
  readonly env: AppEnv;
  readonly db: Db;
  readonly telemetry: Telemetry;
  close(): Promise<void>;
}

export const SPAN_RETENTION_DAYS = 7;

/**
 * The main-process log at <dataDir>/logs/main.log. Opened before anything else can fail, so a bad
 * environment still gets logged (to the default data dir).
 */
export function openLog(rawEnv: NodeJS.ProcessEnv = process.env): Logger {
  let env: AppEnv;
  try {
    env = parseEnv(rawEnv);
  } catch {
    env = parseEnv({});
  }
  return createLogger({
    dir: logsDir(dataDir(env)),
    level: env.APOCO_ENV === 'prod' ? 'info' : 'debug',
    stderr: env.APOCO_ENV !== 'prod',
  });
}

/** Opens the database, migrates it and starts tracing. Shared by the app and the CLI tools. */
export async function boot(rawEnv: NodeJS.ProcessEnv = process.env): Promise<Core> {
  const env = parseEnv(rawEnv);
  const db = openDb(dbPath(dataDir(env)));
  const applied = migrate(db);
  pruneSpans(db, SPAN_RETENTION_DAYS);
  const telemetry = startTelemetry(db, env);
  await inSpan(telemetry.tracer, 'app.boot', () => undefined, {
    'db.schema_version': schemaVersion(db),
    'db.migrations_applied': applied,
  });
  return {
    env,
    db,
    telemetry,
    async close() {
      await telemetry.shutdown();
      db.close();
    },
  };
}
