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
import { EXTRACTOR_SYSTEM, ROUTER_SYSTEM, TUTOR_SYSTEM } from './agents.js';

/** The prompts the app ships. An agent without one isn't built yet, so it has nothing to edit. */
export const DEFAULT_PROMPTS = {
  router: ROUTER_SYSTEM,
  tutor: TUTOR_SYSTEM,
  extractor: EXTRACTOR_SYSTEM,
} as const satisfies Partial<Record<AgentId, string>>;
export type PromptedAgent = keyof typeof DEFAULT_PROMPTS;
type Defaults = Partial<Record<AgentId, string>>;

export interface Prompt {
  readonly version: number;
  readonly text: string;
}

/**
 * settings.prompt_defaults: per agent, the versions that hold a shipped default, e.g.
 * {"tutor":[1,3]}. A prompt is edited unless its latest version is listed there or is the
 * shipped text itself. So a missing or damaged record fails toward "edited": a newer default
 * never replaces text that might be the learner's.
 */
const DEFAULTS_SETTING = 'prompt_defaults';
const Marks = z.record(z.string(), z.unknown());
const VersionList = z.array(z.number().int().positive());
const BUILDER_SETTING = 'builder_mode';

const Row = z.object({ version: z.number().int().positive(), system_text: z.string() });

function versions(db: Db, agent: AgentId): Prompt[] {
  return z
    .array(Row)
    .parse(
      db
        .prepare(
          'SELECT version, system_text FROM prompt_versions WHERE agent = ? ORDER BY version',
        )
        .all(agent),
    )
    .map((r) => ({ version: r.version, text: r.system_text }));
}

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

/** Each agent's well-formed list of default versions; damaged entries are left out. */
function allMarks(db: Db): Map<string, Set<number>> {
  const parsed = Marks.safeParse(readSetting(db, DEFAULTS_SETTING));
  const marks = new Map<string, Set<number>>();
  for (const [agent, value] of Object.entries(parsed.success ? parsed.data : {})) {
    const list = VersionList.safeParse(value);
    if (list.success) marks.set(agent, new Set(list.data));
  }
  return marks;
}

function markDefault(db: Db, agent: AgentId, version: number): void {
  const marks = allMarks(db);
  marks.set(agent, new Set([...(marks.get(agent) ?? []), version]));
  writeSetting(
    db,
    DEFAULTS_SETTING,
    Object.fromEntries([...marks].map(([name, set]) => [name, [...set].sort((x, y) => x - y)])),
  );
}

function append(db: Db, agent: AgentId, version: number, text: string, now: number): void {
  db.prepare(
    'INSERT INTO prompt_versions (agent, version, system_text, created_at) VALUES (?, ?, ?, ?)',
  ).run(agent, version, text, now);
}

function isEdited(db: Db, agent: AgentId, current: Prompt, shipped: string): boolean {
  if (current.text === shipped) return false;
  return allMarks(db).get(agent)?.has(current.version) !== true;
}

/**
 * Makes the shipped default the current version unless the learner has edited the prompt:
 * version 1 on first run, the next version when a newer default ships. Idempotent. A default
 * that an earlier version already shipped (running an older build again) adds nothing: the
 * current default keeps running, so alternating builds can't add a row every launch.
 */
function seedOne(db: Db, agent: AgentId, text: string, now: number): Prompt {
  const current = latest(db, agent);
  if (current === undefined) {
    append(db, agent, 1, text, now);
    markDefault(db, agent, 1);
    return { version: 1, text };
  }
  if (isEdited(db, agent, current, text)) return current;
  if (current.text === text) {
    if (allMarks(db).get(agent)?.has(current.version) !== true)
      markDefault(db, agent, current.version);
    return current;
  }
  const marked = allMarks(db).get(agent) ?? new Set<number>();
  const shippedBefore = versions(db, agent).some((v) => marked.has(v.version) && v.text === text);
  if (shippedBefore) return current;
  const next = { version: current.version + 1, text };
  append(db, agent, next.version, text, now);
  markDefault(db, agent, next.version);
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
  raw: string,
  baseVersion: number,
  defaults: Defaults = DEFAULT_PROMPTS,
  now = Date.now(),
): PromptSaveResult {
  const parsed = PromptTextSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: 'malformed' };
  const text = parsed.data;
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
          : { ...current, edited: isEdited(db, agent, current, defaultText), defaultText },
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
