import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EXTRACTOR_SYSTEM, ROUTER_SYSTEM, TUTOR_SYSTEM } from '../../src/main/claude/agents.js';
import {
  builderMode,
  currentPrompt,
  DEFAULT_PROMPTS,
  listAgents,
  savePrompt,
  seedPrompts,
  setBuilderMode,
} from '../../src/main/claude/promptVersions.js';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { AGENT_IDS, MAX_PROMPT_UTF16 } from '../../src/shared/agentsIpc.js';

// Written from the agents-01 entry and architecture "Agents" / prompt_versions: shipped prompts
// become version 1, every save is a new version, old ones never change, and a call uses the
// latest. Decision recorded here: a newer shipped default replaces an unedited prompt (as a new
// version) but never the learner's edit; saving the default text again counts as unedited.

const V1 = 'DEFAULT-ONE ask one question at a time';
const V2 = 'DEFAULT-TWO ask one question at a time, kindly';
const EDIT = 'EDITED never give the answer';

function fresh(): Db {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

const Row = z.object({ agent: z.string(), version: z.number(), system_text: z.string() });
const rows = (db: Db) =>
  z
    .array(Row)
    .parse(
      db.prepare('SELECT agent, version, system_text FROM prompt_versions ORDER BY version').all(),
    );

describe('seedPrompts', () => {
  it('makes each shipped prompt version 1, once', () => {
    const db = fresh();
    seedPrompts(db);
    seedPrompts(db);
    seedPrompts(db);
    expect(rows(db)).toEqual([
      { agent: 'router', version: 1, system_text: ROUTER_SYSTEM },
      { agent: 'tutor', version: 1, system_text: TUTOR_SYSTEM },
      { agent: 'extractor', version: 1, system_text: EXTRACTOR_SYSTEM },
    ]);
    expect(Object.keys(DEFAULT_PROMPTS)).toEqual(['router', 'tutor', 'extractor']);
  });

  it('adds a newer shipped default as the next version when the prompt was not edited', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    seedPrompts(db, { tutor: V2 });
    seedPrompts(db, { tutor: V2 });
    expect(rows(db).map((r) => [r.version, r.system_text])).toEqual([
      [1, V1],
      [2, V2],
    ]);
    expect(currentPrompt(db, 'tutor', { tutor: V2 })).toEqual({ version: 2, text: V2 });
  });

  it('keeps the learner’s edit when a newer default ships', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    expect(savePrompt(db, 'tutor', EDIT, 1, { tutor: V1 })).toEqual({ ok: true, version: 2 });
    seedPrompts(db, { tutor: V2 });
    expect(currentPrompt(db, 'tutor', { tutor: V2 })).toEqual({ version: 2, text: EDIT });
    const tutor = listAgents(db, { tutor: V2 }).find((a) => a.agent === 'tutor');
    expect(tutor?.prompt).toEqual({ version: 2, text: EDIT, edited: true, defaultText: V2 });
  });

  it('follows defaults again once the learner saves the default text back', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    savePrompt(db, 'tutor', EDIT, 1, { tutor: V1 });
    expect(savePrompt(db, 'tutor', V1, 2, { tutor: V1 })).toEqual({ ok: true, version: 3 });
    seedPrompts(db, { tutor: V2 });
    expect(currentPrompt(db, 'tutor', { tutor: V2 })).toEqual({ version: 4, text: V2 });
  });

  it('a row from before Builder mode that matches the shipped default counts as the default', () => {
    const db = fresh();
    db.prepare("INSERT INTO prompt_versions VALUES ('tutor', 1, ?, 1)").run(V1);
    seedPrompts(db, { tutor: V1 });
    seedPrompts(db, { tutor: V2 });
    expect(currentPrompt(db, 'tutor', { tutor: V2 })).toEqual({ version: 2, text: V2 });
  });

  // Fail toward "edited": without a trustworthy record, a prompt that isn't the shipped text
  // might be the learner's, so a newer default must not replace it.
  it.each([
    ['deleted', null],
    ['the wrong shape', '[]'],
    ['a wrong-shaped entry', '{"tutor":"x"}'],
    ['not naming the latest version', '{"tutor":[1]}'],
  ])('keeps the learner’s edit when settings.prompt_defaults is %s', (_what, value) => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    expect(savePrompt(db, 'tutor', EDIT, 1, { tutor: V1 })).toEqual({ ok: true, version: 2 });
    if (value === null) db.prepare("DELETE FROM settings WHERE key = 'prompt_defaults'").run();
    else db.prepare("UPDATE settings SET value = ? WHERE key = 'prompt_defaults'").run(value);
    seedPrompts(db, { tutor: V2 });
    expect(currentPrompt(db, 'tutor', { tutor: V2 })).toEqual({ version: 2, text: EDIT });
    expect(rows(db)).toHaveLength(2);
    expect(listAgents(db, { tutor: V2 }).find((a) => a.agent === 'tutor')?.prompt?.edited).toBe(
      true,
    );
  });

  it('switching between two shipped versions (a downgrade and back) adds no rows', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    seedPrompts(db, { tutor: V2 });
    for (let launch = 0; launch < 4; launch += 1) seedPrompts(db, { tutor: launch % 2 ? V2 : V1 });
    expect(rows(db).map((r) => r.system_text)).toEqual([V1, V2]);
    expect(currentPrompt(db, 'tutor', { tutor: V1 })).toEqual({ version: 2, text: V2 });
  });
});

describe('savePrompt', () => {
  it('adds a new version and leaves every older one exactly as it was', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    const before = rows(db);
    expect(savePrompt(db, 'tutor', EDIT, 1, { tutor: V1 })).toEqual({ ok: true, version: 2 });
    expect(savePrompt(db, 'tutor', `${EDIT}!`, 2, { tutor: V1 })).toEqual({
      ok: true,
      version: 3,
    });
    expect(rows(db).slice(0, 1)).toEqual(before);
    expect(rows(db).map((r) => r.system_text)).toEqual([V1, EDIT, `${EDIT}!`]);
    expect(currentPrompt(db, 'tutor', { tutor: V1 })).toEqual({ version: 3, text: `${EDIT}!` });
  });

  it('saving the current text again adds nothing', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    expect(savePrompt(db, 'tutor', V1, 1, { tutor: V1 })).toEqual({ ok: true, version: 1 });
    expect(rows(db)).toHaveLength(1);
  });

  it('two saves from the same version: the first lands, the second is a conflict', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    expect(savePrompt(db, 'tutor', 'FROM-WINDOW-A', 1, { tutor: V1 })).toEqual({
      ok: true,
      version: 2,
    });
    expect(savePrompt(db, 'tutor', 'FROM-WINDOW-B', 1, { tutor: V1 })).toEqual({
      ok: false,
      error: 'conflict',
    });
    expect(rows(db).map((r) => r.system_text)).toEqual([V1, 'FROM-WINDOW-A']);
  });

  it('refuses a blank or too-long prompt and saves nothing', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    for (const bad of ['', '   \n\t', 'x'.repeat(MAX_PROMPT_UTF16 + 1)]) {
      expect(savePrompt(db, 'tutor', bad, 1, { tutor: V1 })).toEqual({
        ok: false,
        error: 'malformed',
      });
    }
    expect(savePrompt(db, 'tutor', 'x'.repeat(MAX_PROMPT_UTF16), 1, { tutor: V1 })).toEqual({
      ok: true,
      version: 2,
    });
    expect(rows(db)).toHaveLength(2);
  });

  it('stores a lone surrogate as U+FFFD, so saving the same text again is a no-op', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    const broken = 'ask \uD800 one question';
    expect(savePrompt(db, 'tutor', broken, 1, { tutor: V1 })).toEqual({ ok: true, version: 2 });
    expect(currentPrompt(db, 'tutor', { tutor: V1 }).text).toBe('ask \uFFFD one question');
    expect(savePrompt(db, 'tutor', broken, 2, { tutor: V1 })).toEqual({ ok: true, version: 2 });
    expect(rows(db)).toHaveLength(2);
  });

  it('counts the limit in UTF-16 code units: 16,000 emoji fit, 16,001 do not', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    const emoji = '\u{1F600}'; // two UTF-16 code units, one code point
    expect(MAX_PROMPT_UTF16).toBe(32_000);
    expect(savePrompt(db, 'tutor', emoji.repeat(16_001), 1, { tutor: V1 })).toEqual({
      ok: false,
      error: 'malformed',
    });
    expect(savePrompt(db, 'tutor', emoji.repeat(16_000), 1, { tutor: V1 })).toEqual({
      ok: true,
      version: 2,
    });
  });

  it('refuses an agent with no shipped prompt', () => {
    const db = fresh();
    expect(savePrompt(db, 'grader', EDIT, 1, { tutor: V1 })).toEqual({
      ok: false,
      error: 'no-prompt',
    });
    expect(rows(db)).toEqual([]);
  });
});

describe('listAgents', () => {
  it('lists all ten agents in order, with the prompt for those that have one', () => {
    const db = fresh();
    seedPrompts(db, { tutor: V1 });
    const agents = listAgents(db, { tutor: V1 });
    expect(agents.map((a) => a.agent)).toEqual([...AGENT_IDS]);
    expect(agents.find((a) => a.agent === 'tutor')?.prompt).toEqual({
      version: 1,
      text: V1,
      edited: false,
      defaultText: V1,
    });
    expect(agents.filter((a) => a.prompt !== null)).toHaveLength(1);
  });
});

describe('builder mode', () => {
  it('is off until turned on, and is kept in settings.builder_mode', () => {
    const db = fresh();
    expect(builderMode(db)).toEqual({ on: false });
    expect(setBuilderMode(db, { on: true })).toEqual({ on: true });
    expect(builderMode(db)).toEqual({ on: true });
    expect(db.prepare("SELECT value FROM settings WHERE key = 'builder_mode'").get()).toEqual({
      value: 'true',
    });
    expect(setBuilderMode(db, { on: false })).toEqual({ on: false });
    expect(builderMode(db)).toEqual({ on: false });
  });
});

describe('prompt_versions is append-only in code', () => {
  it('no source file updates or deletes a prompt_versions row', () => {
    const src = join(__dirname, '..', '..', 'src');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.ts'),
    );
    const offenders = files.filter((f) =>
      /(UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+prompt_versions/i.test(
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- files under src
        readFileSync(join(src, f), 'utf8'),
      ),
    );
    expect(offenders).toEqual([]);
  });
});
