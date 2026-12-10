import { z } from 'zod';
import type { Db } from '../db/db.js';
import type { AgentName } from './agents.js';

const Version = z.object({ version: z.number().int().positive() });

/**
 * The prompt_versions.version holding exactly this system text for the agent, added as the
 * next version if no row holds it yet. So the code's prompt is what runs, and every
 * agent_runs.prompt_version points at the text that was sent.
 */
export function promptVersion(
  db: Db,
  agent: AgentName,
  systemText: string,
  now = Date.now(),
): number {
  return db.transaction(() => {
    const found: unknown = db
      .prepare(
        `SELECT version FROM prompt_versions WHERE agent = ? AND system_text = ?
         ORDER BY version DESC LIMIT 1`,
      )
      .get(agent, systemText);
    if (found !== undefined) return Version.parse(found).version;
    const top = z
      .object({ v: z.number().int().nonnegative() })
      .parse(
        db
          .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM prompt_versions WHERE agent = ?')
          .get(agent),
      ).v;
    db.prepare(
      'INSERT INTO prompt_versions (agent, version, system_text, created_at) VALUES (?, ?, ?, ?)',
    ).run(agent, top + 1, systemText, now);
    return top + 1;
  })();
}
