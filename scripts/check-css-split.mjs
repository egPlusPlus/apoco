/* eslint-disable security/detect-non-literal-fs-filename -- paths are the renderer's stylesheets, found under renderer/ */
// scripts/check-css-split <primitives | all> [--structure-only] [--base <ref>]
// Checks a stage of splitting the renderer's stylesheets (css-02 primitives, css-03 all): the
// structure rules in scripts/css-split.mjs, then, unless --structure-only, that the app looks the
// same as on the base ref (scripts/check-no-visual-change --base <ref>, default origin/main).
// Exit 0 when all hold, 1 with the problems listed otherwise, 2 on bad arguments.
import { spawnSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { checkSplit, STAGES } from './css-split.mjs';

const USAGE = 'usage: scripts/check-css-split <primitives | all> [--structure-only] [--base <ref>]';

/** @returns {never} */
function usage() {
  console.error(USAGE);
  process.exit(2);
}

/**
 * @param {string[]} argv
 * @returns {{ stage: 'primitives' | 'all', base: string, structureOnly: boolean }}
 */
function parseArgs(argv) {
  let base = 'origin/main';
  let structureOnly = false;
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv.at(i) ?? '';
    if (a === '--base') {
      i += 1;
      base = argv.at(i) ?? '';
    } else if (a === '--structure-only') structureOnly = true;
    else positional.push(a);
  }
  const [stage, ...rest] = positional;
  if ((stage === 'primitives' || stage === 'all') && rest.length === 0 && base !== '')
    return { stage, base, structureOnly };
  return usage();
}

const { stage, base, structureOnly } = parseArgs(process.argv.slice(2));
const GLOBALS = 'renderer/app/globals.css';
const PRIMITIVES = 'renderer/app/primitives.css';
const read = (/** @type {string} */ file) => ({ file, text: readFileSync(file, 'utf8') });

const problems = checkSplit(stage, {
  globals: read(GLOBALS),
  primitives: existsSync(PRIMITIVES) ? read(PRIMITIVES) : undefined,
  others: globSync('renderer/**/*.css', { exclude: ['renderer/out/**', 'renderer/.next/**'] })
    .filter((f) => f !== GLOBALS && f !== PRIMITIVES)
    .sort()
    .map(read),
  layout: readFileSync('renderer/app/layout.tsx', 'utf8'),
});
if (problems.length > 0) {
  console.error(`check-css-split ${stage}: ${String(problems.length)} problem(s):`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`check-css-split ${stage}: structure holds (stages: ${STAGES.join(', ')})`);
if (structureOnly) process.exit(0);

console.log(`check-css-split ${stage}: comparing how the app looks with ${base}`);
const visual = spawnSync('scripts/check-no-visual-change', ['--base', base], { stdio: 'inherit' });
process.exit(visual.status ?? 1);
/* eslint-enable security/detect-non-literal-fs-filename -- end of the disable at the top */
