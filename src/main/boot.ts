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
 * environment still gets logged: if the whole environment doesn't parse, it keeps what does
 * (APOCO_DATA_DIR, then APOCO_ENV), so a test's data dir is never swapped for the real one.
 */
export function openLog(rawEnv: NodeJS.ProcessEnv = process.env): Logger {
  const env = earlyEnv(rawEnv);
  return createLogger({
    dir: logsDir(dataDir(env)),
    level: env.APOCO_ENV === 'prod' ? 'info' : 'debug',
    stderr: env.APOCO_ENV !== 'prod',
  });
}

/**
 * The data folder, read before anything else (the Chromium profile and the single-instance lock go
 * inside it), with the same fallbacks as openLog, so all three always agree on the folder.
 */
export function earlyDataDir(rawEnv: NodeJS.ProcessEnv = process.env): string {
  return dataDir(earlyEnv(rawEnv));
}

function earlyEnv(rawEnv: NodeJS.ProcessEnv): AppEnv {
  const attempts: NodeJS.ProcessEnv[] = [
    rawEnv,
    { APOCO_DATA_DIR: rawEnv['APOCO_DATA_DIR'], APOCO_ENV: rawEnv['APOCO_ENV'] },
    { APOCO_DATA_DIR: rawEnv['APOCO_DATA_DIR'] },
  ];
  for (const attempt of attempts) {
    try {
      return parseEnv(attempt);
    } catch {
      // Try with fewer variables.
    }
  }
  return parseEnv({});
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
