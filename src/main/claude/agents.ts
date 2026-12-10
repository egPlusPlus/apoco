import type { BetaStopReason } from '@anthropic-ai/sdk/resources/beta/messages/messages';

/** Every agent runs on this one model, so they share one prompt cache. */
export const CLAUDE_MODEL = 'claude-opus-5-5';

/**
 * Effort per agent (architecture: "Ten agents, one model, different effort"). Thinking is
 * adaptive and can't be turned off on this model, so effort is the only depth control, and
 * the model's default (medium) is never relied on.
 */
export const AGENT_EFFORT = {
  router: 'low',
  tutor: 'medium',
  grader: 'high',
  extractor: 'high',
  verifier: 'high',
  planner: 'high',
  case_writer: 'high',
  quiz_writer: 'medium',
  scout: 'medium',
  compactor: 'low',
} as const satisfies Record<string, Effort>;

/** The levels agent_runs.effort accepts. */
export type Effort = 'low' | 'medium' | 'high' | 'max';

export type AgentName = keyof typeof AGENT_EFFORT;

export const AGENT_NAMES = Object.keys(AGENT_EFFORT) as readonly AgentName[];

export function effortFor(agent: AgentName): Effort {
  // eslint-disable-next-line security/detect-object-injection -- agent is a closed union of AGENT_EFFORT's own keys
  return AGENT_EFFORT[agent];
}

/**
 * Every stop_reason the installed SDK can return; agent_runs.stop_reason accepts exactly
 * these (migration 3). If an SDK upgrade adds one, the type check below fails, so the
 * CHECK constraint gets widened before a call can fail to record its row.
 */
export const STOP_REASONS = [
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'compaction',
  'refusal',
  'model_context_window_exceeded',
] as const satisfies readonly BetaStopReason[];

type Missing = Exclude<BetaStopReason, (typeof STOP_REASONS)[number]>;
/** Fails to compile if the SDK has a stop_reason that STOP_REASONS (and so the DB) lacks. */
export const EVERY_STOP_REASON_LISTED: [Missing] extends [never] ? true : Missing = true;
