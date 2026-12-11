import { z } from 'zod';
import type { IpcContract } from './ipc.js';

/**
 * Builder mode channels (architecture "Agents": prompts live in prompt_versions, Builder mode
 * edits them, and each agent_run records which version ran). Kept apart from ipc.ts so this
 * work and key work don't edit the same lines.
 */
export const agentsChannels = {
  list: 'query:agents',
  save: 'agent:prompt:save',
  builderMode: 'query:builder-mode',
  setBuilderMode: 'settings:builder-mode',
} as const;

/**
 * The agents feature's part of the IPC contract (src/shared/ipc.ts). Main's half is
 * src/main/claude/agentsIpc.ts, the window's src/main/claude/agentsPreload.ts.
 */
export const ipcContract = {
  feature: 'agents',
  invoke: [
    agentsChannels.list,
    agentsChannels.save,
    agentsChannels.builderMode,
    agentsChannels.setBuilderMode,
  ],
  sync: [],
  events: [],
} as const satisfies IpcContract;

/** The ten agents (architecture "Ten agents, one model"); main's AGENT_EFFORT has exactly these. */
export const AGENT_IDS = [
  'router',
  'tutor',
  'grader',
  'extractor',
  'verifier',
  'planner',
  'case_writer',
  'quiz_writer',
  'scout',
  'compactor',
] as const;
export const AgentIdSchema = z.enum(AGENT_IDS);
export type AgentId = z.infer<typeof AgentIdSchema>;

/**
 * The longest prompt a save accepts, in UTF-16 code units (promptLength): every call sends it,
 * so a huge one costs every turn. The limit and the agent.prompt.save span count the same unit.
 */
export const MAX_PROMPT_UTF16 = 32_000;

/** A prompt's size in UTF-16 code units (JS string length), the unit MAX_PROMPT_UTF16 uses. */
export function promptLength(text: string): number {
  return text.length;
}

/**
 * Lone surrogates become U+FFFD, as String.prototype.toWellFormed does (ES2024, not in this
 * project's lib) and as SQLite's UTF-8 storage would. Same length, so the limit is unaffected.
 */
export function wellFormed(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD',
  );
}

/**
 * A prompt as saved: not blank, at most MAX_PROMPT_UTF16, made well-formed so what is stored is
 * what was compared (saving identical text adds nothing). Kept exactly as typed otherwise.
 */
export const PromptTextSchema = z
  .string()
  .refine((text) => promptLength(text) <= MAX_PROMPT_UTF16, { error: 'prompt too long' })
  .refine((text) => text.trim().length > 0, { error: 'a prompt cannot be blank' })
  .transform(wellFormed);

const VersionSchema = z.number().int().positive();

/**
 * One agent in Builder mode. prompt is null for an agent that has no shipped prompt yet (it
 * isn't built). edited: the current version isn't the shipped default.
 */
export const AgentViewSchema = z.strictObject({
  agent: AgentIdSchema,
  prompt: z
    .strictObject({
      version: VersionSchema,
      text: z.string(),
      edited: z.boolean(),
      defaultText: z.string(),
    })
    .nullable(),
});
export type AgentView = z.infer<typeof AgentViewSchema>;

export const AgentsViewSchema = z.array(AgentViewSchema).length(AGENT_IDS.length);

/** agent:prompt:save's payload. baseVersion is the version the edit started from. */
export const PromptSaveRequestSchema = z.strictObject({
  agent: AgentIdSchema,
  text: PromptTextSchema,
  baseVersion: VersionSchema,
});
export type PromptSaveRequest = z.infer<typeof PromptSaveRequestSchema>;

/**
 * - malformed: not a valid request (blank or too long a prompt, unknown agent); nothing saved
 * - no-prompt: the agent has no prompt to edit yet
 * - conflict: another save landed since baseVersion; nothing saved, reload and edit again
 * - builder-mode-off: settings.builder_mode is off, so main refuses to edit prompts
 */
export const PromptSaveResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), version: VersionSchema }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum(['malformed', 'no-prompt', 'conflict', 'builder-mode-off']),
  }),
]);
export type PromptSaveResult = z.infer<typeof PromptSaveResultSchema>;

/** settings.builder_mode: whether the sidebar shows Agents. */
export const BuilderModeSchema = z.strictObject({ on: z.boolean() });
export type BuilderMode = z.infer<typeof BuilderModeSchema>;

/** The Builder mode part of window.apoco (src/main/claude/agentsPreload.ts). */
declare module './ipc.js' {
  interface ApocoBridge {
    agents(): Promise<AgentView[]>;
    /** Saves text as the agent's next prompt version; old versions are never changed. */
    savePrompt(request: PromptSaveRequest): Promise<PromptSaveResult>;
    builderMode(): Promise<BuilderMode>;
    setBuilderMode(mode: BuilderMode): Promise<BuilderMode>;
  }
}
