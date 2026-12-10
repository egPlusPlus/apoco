import { ulid } from 'ulid';
import type { Db } from '../db/db.js';
import type { AgentName, Effort, STOP_REASONS } from './agents.js';

export type StopReason = (typeof STOP_REASONS)[number];

/**
 * One agent_runs row: counts, ids and names only. There is deliberately no field for prompt
 * text, reply text, headers or the key, so none can be written.
 */
export interface AgentRun {
  readonly agent: AgentName;
  readonly model: string;
  readonly effort: Effort;
  readonly sessionId: string | null;
  readonly promptVersion: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** null only when the call failed before a reply arrived; then error is set. */
  readonly stopReason: StopReason | null;
  /** The thrown SDK error class name, StructuredOutputParseError, or null. */
  readonly error: string | null;
  readonly latencyMs: number;
}

/** Inserts the row and returns its id. */
export function recordAgentRun(db: Db, run: AgentRun, now = Date.now()): string {
  const id = ulid(now);
  db.prepare(
    `INSERT INTO agent_runs (id, agent, model, effort, session_id, prompt_version, input_tokens,
       output_tokens, cache_read, cache_write, stop_reason, error, latency_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    run.agent,
    run.model,
    run.effort,
    run.sessionId,
    run.promptVersion,
    run.inputTokens,
    run.outputTokens,
    run.cacheRead,
    run.cacheWrite,
    run.stopReason,
    run.error,
    run.latencyMs,
    now,
  );
  return id;
}
