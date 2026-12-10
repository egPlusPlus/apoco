import { randomUUID } from 'node:crypto';
import { boot } from '../boot.js';
import { checkHealth } from '../health.js';

/** Runs the health action once, tagged with smoke.run_id, and prints the run id. */
async function main(): Promise<void> {
  const runId = process.argv[2] ?? randomUUID();
  const core = await boot();
  try {
    const report = await checkHealth(
      core.db,
      core.telemetry.tracer,
      core.env.APOCO_VERSION ?? 'dev',
      {
        'smoke.run_id': runId,
      },
    );
    if (report.db !== 'ok') throw new Error('health check failed');
    process.stdout.write(`${runId}\n`);
  } finally {
    await core.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`smoke failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
