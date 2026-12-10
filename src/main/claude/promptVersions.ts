import { z } from 'zod';
import {
  AGENT_IDS,
  PromptTextSchema,
  type AgentId,
  type AgentView,
  type BuilderMode,
  type PromptSaveResult,
} from '../../shared/agentsIpc.js';
import type { Db } from '../db/db.js';
import { TUTOR_SYSTEM } from './agents.js';

/** The prompts the app ships. An agent without one isn't built yet, so it has nothing to edit. */
export const DEFAULT_PROMPTS = { tutor: TUTOR_SYSTEM } as const satisfies Partial<
  Record<AgentId, string>
>;
export type PromptedAgent = keyof typeof DEFAULT_PROMPTS;
type Defaults = Partial<Record<AgentId, string>>;

export interface Prompt {
  readonly version: number;
  readonly text: string;
}

/**
 * settings.prompt_defaults: per agent, the version that holds a shipped default. When the latest
 * version is a later one, the learner edited the prompt, and a newer shipped default must not
 * replace it. Missing (rows written before Builder mode): every row came from the code.
 */
const DEFAULTS_SETTING = 'prompt_defaults';
const DefaultVersions = z.record(z.string(), z.number().int().positive());
const BUILDER_SETTING = 'builder_mode';

const Row = z.object({ version: z.number().int().positive(), system_text: z.string() });

function latest(db: Db, agent: AgentId): Prompt | undefined {
  const row: unknown = db
    .prepare(
      'SELECT version, system_text FROM prompt_versions WHERE agent = ? ORDER BY version DESC LIMIT 1',
    )
    .get(agent);
  if (row === undefined) return undefined;
  const { version, system_text } = Row.parse(row);
  return { version, text: system_text };
}

function readSetting(db: Db, key: string): unknown {
  const row = z
    .object({ value: z.string() })
    .optional()
    .parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(key));
  return row === undefined ? undefined : JSON.parse(row.value);
}

function writeSetting(db: Db, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, JSON.stringify(value));
}

function defaultVersions(db: Db): Map<string, number> {
  const parsed = DefaultVersions.safeParse(readSetting(db, DEFAULTS_SETTING));
  return new Map(Object.entries(parsed.success ? parsed.data : {}));
}

function markDefault(db: Db, agent: AgentId, version: number): void {
  const marks = defaultVersions(db).set(agent, version);
  writeSetting(db, DEFAULTS_SETTING, Object.fromEntries(marks));
}

function append(db: Db, agent: AgentId, version: number, text: string, now: number): void {
  db.prepare(
    'INSERT INTO prompt_versions (agent, version, system_text, created_at) VALUES (?, ?, ?, ?)',
  ).run(agent, version, text, now);
}

function isEdited(db: Db, agent: AgentId, current: Prompt): boolean {
  const marked = defaultVersions(db).get(agent);
  return marked !== undefined && marked !== current.version;
}

/**
 * Makes the shipped default the current version unless the learner has edited the prompt:
 * version 1 on first run, the next version when a newer default ships. Idempotent.
 */
function seedOne(db: Db, agent: AgentId, text: string, now: number): Prompt {
  const current = latest(db, agent);
  if (current !== undefined && isEdited(db, agent, current)) return current;
  const next =
    current === undefined
      ? { version: 1, text }
      : current.text === text
        ? current
        : { version: current.version + 1, text };
  if (next !== current) append(db, agent, next.version, text, now);
  if (defaultVersions(db).get(agent) !== next.version) markDefault(db, agent, next.version);
  return next;
}

/** Run at startup: every shipped prompt is in prompt_versions before any call. */
export function seedPrompts(db: Db, defaults: Defaults = DEFAULT_PROMPTS, now = Date.now()): void {
  db.transaction(() => {
    for (const agent of AGENT_IDS) {
      // eslint-disable-next-line security/detect-object-injection -- agent is a closed union
      const text = defaults[agent];
      if (text !== undefined) seedOne(db, agent, text, now);
    }
  }).immediate();
}

/** The version a call sends: the latest saved one, seeding the default if there is none yet. */
export function currentPrompt(
  db: Db,
  agent: PromptedAgent,
  defaults: Defaults = DEFAULT_PROMPTS,
  now = Date.now(),
): Prompt {
  return (
    db
      .transaction(() => {
        // eslint-disable-next-line security/detect-object-injection -- agent is a closed union
        const text = defaults[agent];
        return (
          latest(db, agent) ?? (text === undefined ? undefined : seedOne(db, agent, text, now))
        );
      })
      .immediate() ?? fail(agent)
  );
}

function fail(agent: string): never {
  throw new Error(`no prompt for ${agent}`);
}

/**
 * Saves text as the agent's next version. Old versions are never changed. A save that didn't
 * start from the current version is a conflict, so one window can't silently undo another's.
 */
export function savePrompt(
  db: Db,
  agent: AgentId,
  text: string,
  baseVersion: number,
  defaults: Defaults = DEFAULT_PROMPTS,
  now = Date.now(),
): PromptSaveResult {
  if (!PromptTextSchema.safeParse(text).success) return { ok: false, error: 'malformed' };
  // eslint-disable-next-line security/detect-object-injection -- agent is a closed union
  const defaultText = defaults[agent];
  if (defaultText === undefined) return { ok: false, error: 'no-prompt' };
  return db
    .transaction((): PromptSaveResult => {
      const current = latest(db, agent) ?? seedOne(db, agent, defaultText, now);
      if (current.version !== baseVersion) return { ok: false, error: 'conflict' };
      if (current.text === text) return { ok: true, version: current.version };
      const version = current.version + 1;
      append(db, agent, version, text, now);
      // Saving the shipped text back counts as unedited, so newer defaults apply again.
      if (text === defaultText) markDefault(db, agent, version);
      return { ok: true, version };
    })
    .immediate();
}

/**
 * Every agent in order, each with its current prompt (or null if it has none yet). Read-only:
 * seedPrompts ran at startup.
 */
export function listAgents(db: Db, defaults: Defaults = DEFAULT_PROMPTS): AgentView[] {
  return AGENT_IDS.map((agent) => {
    // eslint-disable-next-line security/detect-object-injection -- agent is a closed union
    const defaultText = defaults[agent];
    const current = defaultText === undefined ? undefined : latest(db, agent);
    return {
      agent,
      prompt:
        defaultText === undefined || current === undefined
          ? null
          : { ...current, edited: isEdited(db, agent, current), defaultText },
    };
  });
}

export function builderMode(db: Db): BuilderMode {
  return { on: readSetting(db, BUILDER_SETTING) === true };
}

export function setBuilderMode(db: Db, mode: BuilderMode): BuilderMode {
  writeSetting(db, BUILDER_SETTING, mode.on);
  return builderMode(db);
}
