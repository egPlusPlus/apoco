/* eslint-disable security/detect-non-literal-fs-filename -- paths are test files inside this repository, given on the command line */
// scripts/check-test-split <old test file> <new file or quoted glob>... [--base <ref>] [--max-lines <n>]
// Checks that a test file was split into others without changing a test. Reusable for any split:
// name the file as it was on the base ref (default origin/main) and every file its tests went to.
// - every new file exists and has at most --max-lines lines (default 400);
// - the same full test names (describe path and title, it.each cases expanded, as vitest reports
//   them), each with the same result, as the old file run on the base ref (it runs a copy of it
//   beside the old path, so its relative imports resolve, and deletes the copy afterwards);
// - the same tests, read from the source: for every test, its describe path, title (and it.each
//   table) and body text, compared as written;
// - every new file passes run alone, and again run alone with --sequence.shuffle (the seed is
//   printed, so a failure can be rerun).
// Shared setup moved into a helper isn't compared; the type check and the runs above cover it.
// Exit 0 when all hold, 1 with the differences listed otherwise, 2 on bad arguments.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import ts from 'typescript';
import { z } from 'zod';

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

const newFiles = [...new Set(patterns.flatMap((p) => (isGlob(p) ? globSync(p) : [p])))]
  .filter((f) => !f.includes('__split_base_'))
  .sort();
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
 * Every it/test call in files, keyed by describe path, table and title, valued by body text.
 * @param {string[]} files
 */
function bodies(files) {
  /** @type {Map<string, string[]>} */
  const found = new Map();
  /** @param {ts.Expression} e */
  const root = (e) => {
    while (ts.isCallExpression(e) || ts.isPropertyAccessExpression(e)) e = e.expression;
    return ts.isIdentifier(e) ? e.text : '';
  };
  for (const file of files) {
    const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    /** @param {ts.Node} n @param {string[]} path */
    const visit = (n, path) => {
      const [first] = ts.isCallExpression(n) ? n.arguments : [];
      const last = ts.isCallExpression(n) ? n.arguments.at(-1) : undefined;
      if (ts.isCallExpression(n) && first !== undefined && last !== undefined && first !== last) {
        const kind = root(n.expression);
        const title = first.getText(src);
        if (kind === 'describe') {
          ts.forEachChild(last, (c) => {
            visit(c, [...path, title]);
          });
          return;
        }
        if (kind === 'it' || kind === 'test') {
          const key = [...path, `${n.expression.getText(src)} ${title}`].join(' > ');
          found.set(key, [...(found.get(key) ?? []), last.getText(src)]);
          return;
        }
      }
      ts.forEachChild(n, (c) => {
        visit(c, path);
      });
    };
    visit(src, []);
  }
  return found;
}

// Same bodies, read from the source.
compare(bodies([copy]), bodies(newFiles), (key, w, n) =>
  w.length === n.length
    ? `source "${key}": body text differs`
    : `source "${key}": ${String(w.length)} on ${base}, ${String(n.length)} now`,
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
