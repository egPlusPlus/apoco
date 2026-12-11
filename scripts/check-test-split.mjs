/* eslint-disable security/detect-non-literal-fs-filename -- paths are test files inside this repository, given on the command line */
// scripts/check-test-split <old test file> <new file or quoted glob>... [--base <ref>] [--max-lines <n>]
// Checks that a test file was split into others without changing a test. Reusable for any split:
// name the file as it was on the base ref (default origin/main) and every file its tests went to.
// - every new file exists and has at most --max-lines lines (default 400);
// - the same full test names (describe path and title, it.each cases expanded, as vitest reports
//   them), each with the same result, as the old file run on the base ref (it runs a copy of it
//   beside the old path, so its relative imports resolve, and deletes the copy afterwards);
// - the same code, read from the source (scripts/test-split.mjs): every module-level
//   describe/it/test block whole, and every other module-level statement of the old file moved
//   unchanged (export aside) into the new files or the new helpers they import, hooks staying
//   with the state they reset, and imports binding what they bound; new helpers are followed
//   through each other's imports, and a helper that existed on the base ref must be unchanged;
// - vitest.config.mts sets test.isolate: true (a helper's module-level hooks run per file only then);
// - every new file passes run alone, and again run alone with --sequence.shuffle (the seed is
//   printed, so a failure can be rerun).
// Exit 0 when all hold, 1 with the differences listed otherwise, 2 on bad arguments.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { z } from 'zod';
import { compareSplit, isolationProblem, resolve, withoutBaseCopies } from './test-split.mjs';

const USAGE =
  "usage: scripts/check-test-split <old test file> <new file or 'glob'>... [--base <ref>] [--max-lines <n>]";

/** @param {string[]} argv */
function parseArgs(argv) {
  let base = 'origin/main';
  let maxLines = 400;
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv.at(i) ?? '';
    if (a === '--base') {
      i += 1;
      base = argv.at(i) ?? '';
    } else if (a === '--max-lines') {
      i += 1;
      maxLines = Number(argv.at(i));
    } else positional.push(a);
  }
  const [oldFile, ...patterns] = positional;
  if (oldFile === undefined || patterns.length === 0 || base === '' || !(maxLines > 0)) {
    console.error(USAGE);
    process.exit(2);
  }
  return { base, maxLines, oldFile, patterns };
}

const { base, maxLines, oldFile, patterns } = parseArgs(process.argv.slice(2));
/** @type {string[]} */
const problems = [];
const isGlob = (/** @type {string} */ p) => /[*?[{]/.test(p);

const newFiles = withoutBaseCopies(patterns.flatMap((p) => (isGlob(p) ? globSync(p) : [p])));
for (const p of patterns) {
  if (!isGlob(p) && !existsSync(p)) problems.push(`missing: ${p}`);
}
if (newFiles.length === 0) problems.push(`no files match ${patterns.join(' ')}`);
for (const f of newFiles.filter((f) => existsSync(f))) {
  const n = readFileSync(f, 'utf8').split('\n').length - 1;
  if (n > maxLines) problems.push(`${f}: ${String(n)} lines, more than ${String(maxLines)}`);
}
if (problems.length > 0) finish();

const scratch = mkdtempSync(join(tmpdir(), 'check-test-split-'));
const copy = join(dirname(oldFile), `__split_base_${String(process.pid)}_${basename(oldFile)}`);
process.on('exit', () => {
  rmSync(copy, { force: true });
  rmSync(scratch, { recursive: true, force: true });
});
process.on('SIGINT', () => {
  process.exit(130);
});
writeFileSync(copy, execFileSync('git', ['show', `${base}:${oldFile}`], { encoding: 'utf8' }));

const Report = z.object({
  testResults: z.array(
    z.object({
      name: z.string(),
      message: z.string().optional(),
      assertionResults: z.array(
        z.object({ ancestorTitles: z.array(z.string()), title: z.string(), status: z.string() }),
      ),
    }),
  ),
});

/**
 * Runs vitest on files and reads its JSON report.
 * @param {string[]} files
 * @param {string[]} extra vitest options
 * @param {string} label how problems name this run
 * @returns {{ ok: boolean, names: Map<string, string[]> }} each full test name's results
 */
function run(files, extra, label) {
  const out = join(scratch, `report-${String(Math.random()).slice(2)}.json`);
  const r = spawnSync(
    'node_modules/.bin/vitest',
    ['run', '--reporter=json', `--outputFile=${out}`, ...extra, ...files],
    { encoding: 'utf8' },
  );
  /** @type {Map<string, string[]>} */
  const names = new Map();
  if (!existsSync(out)) {
    problems.push(`${label}: vitest wrote no report\n${r.stderr}`);
    return { ok: false, names };
  }
  for (const file of Report.parse(JSON.parse(readFileSync(out, 'utf8'))).testResults) {
    if (file.assertionResults.length === 0)
      problems.push(`${label}: ${file.name} ran no tests ${file.message ?? ''}`);
    for (const t of file.assertionResults) {
      const name = [...t.ancestorTitles, t.title].join(' > ');
      names.set(name, [...(names.get(name) ?? []), t.status]);
    }
  }
  return { ok: r.status === 0, names };
}

/**
 * Two multimaps hold the same values under the same keys; one problem per key that differs.
 * @param {Map<string, string[]>} was on the base ref
 * @param {Map<string, string[]>} now in the new files
 * @param {(key: string, was: string[], now: string[]) => string} describe
 */
function compare(was, now, describe) {
  for (const key of new Set([...was.keys(), ...now.keys()])) {
    const w = [...(was.get(key) ?? [])].sort();
    const n = [...(now.get(key) ?? [])].sort();
    if (w.length !== n.length || w.some((x, i) => x !== n.at(i)))
      problems.push(describe(key, w, n));
  }
}

// Same names, same results.
const before = run([copy], [], `${oldFile} on ${base}`).names;
const after = run(newFiles, [], 'the new files').names;
compare(
  before,
  after,
  (name, w, n) =>
    `test "${name}": ${w.join(',') || 'absent'} on ${base}, ${n.join(',') || 'absent'} now`,
);

/**
 * Every repository file the new files import, directly or through another new file: those not
 * on the base ref are helpers the split made, and those on it are helpers it may only reuse.
 * @param {string[]} files
 */
function helpers(files) {
  /** @type {Set<string>} */
  const made = new Set();
  /** @type {Set<string>} */
  const reused = new Set();
  const todo = [...files];
  for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
    const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    for (const s of src.statements) {
      if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
      if (!s.moduleSpecifier.text.startsWith('.')) continue;
      const path = resolve(file, s.moduleSpecifier.text);
      if (!existsSync(path) || made.has(path) || reused.has(path) || files.includes(path)) continue;
      if (spawnSync('git', ['cat-file', '-e', `${base}:${path}`]).status === 0) reused.add(path);
      else {
        made.add(path);
        todo.push(path);
      }
    }
  }
  return { made: [...made], reused: [...reused] };
}

// Same code, read from the source.
const { made, reused } = helpers(newFiles);
for (const path of reused) {
  const diff = execFileSync('git', ['diff', base, '--', path], { encoding: 'utf8' });
  if (diff !== '') problems.push(`${path} existed on ${base} and changed:\n${diff}`);
}
const config = z
  .object({ default: z.object({ test: z.object({ isolate: z.boolean().optional() }).optional() }) })
  .parse(await import(pathToFileURL('vitest.config.mts').href));
const isolation = isolationProblem(config.default);
if (isolation !== undefined) problems.push(isolation);
problems.push(
  ...compareSplit(
    { path: oldFile, text: readFileSync(copy, 'utf8') },
    [...newFiles, ...made].map((path) => ({
      path,
      text: readFileSync(path, 'utf8'),
    })),
  ),
);

// Each new file on its own, in order and shuffled.
const seed = String(Math.floor(Math.random() * 1e9));
for (const f of newFiles) {
  if (!run([f], [], `${f} alone`).ok) problems.push(`${f} fails run alone`);
  if (!run([f], ['--sequence.shuffle', `--sequence.seed=${seed}`], `${f} shuffled`).ok)
    problems.push(`${f} fails run alone with --sequence.shuffle --sequence.seed=${seed}`);
}

console.log(
  `check-test-split: ${String(before.size)} tests from ${oldFile} on ${base}, ${String(after.size)} in ${String(newFiles.length)} files`,
);
finish();

/** @returns {never} */
function finish() {
  if (problems.length === 0) {
    console.log('check-test-split: same tests, same results, every file passes alone and shuffled');
    process.exit(0);
  }
  for (const p of problems) console.error(`check-test-split: ${p}`);
  process.exit(1);
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
