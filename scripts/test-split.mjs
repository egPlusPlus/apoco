// The source comparison behind scripts/check-test-split, kept free of I/O so
// tests/unit/checkTestSplit.test.ts can feed it mutated files.
//
// A split moves code; it never edits it. So, comparing statement text (comments aside):
// - blocks: every module-level describe/it/test call of the old file appears, whole, in exactly
//   one new file, keyed by its title. That covers each test's body and the code a describe runs
//   outside its tests (schemas, helpers, its own hooks);
// - the rest of the old file's module-level code (constants, functions, hooks; not imports) is
//   moved, not changed: every such statement in a new file or one of its new helpers equals one
//   of the old file's, with `export` dropped, and each old statement is somewhere;
// - imports bind the same things: a name the old file imported comes from the same module under
//   the same imported name (no `afterAll as afterEach`); any other import is a name a new
//   file or helper exports, under its own name;
// - hooks stay with their state: a file or helper that declares anything a module-level hook of
//   the old file uses (`telemetry` for the afterEach that shuts it down) runs that hook itself.
import { posix } from 'node:path';
import ts from 'typescript';

const BLOCKS = new Set(['describe', 'it', 'test']);
const HOOKS = new Set(['afterEach', 'beforeEach', 'afterAll', 'beforeAll']);

/** @param {ts.Expression} e the callee, e.g. `it.each([...])` or `describe.skip` */
function root(e) {
  while (ts.isCallExpression(e) || ts.isPropertyAccessExpression(e)) e = e.expression;
  return ts.isIdentifier(e) ? e.text : '';
}

/**
 * A module specifier as a repository path (relative ones, with .js read as .ts), else as written.
 * @param {string} from the importing file
 * @param {string} spec
 */
export function resolve(from, spec) {
  return spec.startsWith('.')
    ? posix.normalize(posix.join(posix.dirname(from), spec.replace(/\.js$/, '.ts')))
    : spec;
}

/**
 * One file's module-level code: blocks by title, and every other non-import statement.
 * @param {string} path
 * @param {string} text
 */
export function parse(path, text) {
  const src = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  /** @type {Map<string, string[]>} */
  const blocks = new Map();
  /** @type {{ text: string, hook: boolean, names: Set<string>, declares: Set<string> }[]} */
  const statements = [];
  /** @type {Map<string, { module: string, name: string }>} local name -> what it binds */
  const imports = new Map();
  for (const s of src.statements) {
    if (ts.isImportDeclaration(s)) {
      if (!ts.isStringLiteral(s.moduleSpecifier)) continue;
      const module = resolve(path, s.moduleSpecifier.text);
      const clause = s.importClause;
      if (clause?.name) imports.set(clause.name.text, { module, name: 'default' });
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings))
        imports.set(bindings.name.text, { module, name: '*' });
      if (bindings && ts.isNamedImports(bindings))
        for (const e of bindings.elements)
          imports.set(e.name.text, { module, name: (e.propertyName ?? e.name).text });
      continue;
    }
    if (ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)) {
      const kind = root(s.expression.expression);
      const [title] = s.expression.arguments;
      if (BLOCKS.has(kind) && title !== undefined) {
        const key = `${s.expression.expression.getText(src)} ${title.getText(src)}`;
        blocks.set(key, [...(blocks.get(key) ?? []), s.getText(src)]);
        continue;
      }
    }
    const exported = ts.canHaveModifiers(s)
      ? ts.getModifiers(s)?.find((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      : undefined;
    const body =
      exported === undefined
        ? s.getText(src)
        : text.slice(exported.getEnd(), s.getEnd()).replace(/^\s+/, '');
    /** @type {Set<string>} */
    const names = new Set();
    /** @param {ts.Node} n */
    const visit = (n) => {
      if (ts.isIdentifier(n)) names.add(n.text);
      ts.forEachChild(n, visit);
    };
    visit(s);
    /** @type {Set<string>} */
    const declares = new Set();
    if (ts.isVariableStatement(s))
      for (const d of s.declarationList.declarations)
        if (ts.isIdentifier(d.name)) declares.add(d.name.text);
    if (
      (ts.isFunctionDeclaration(s) ||
        ts.isInterfaceDeclaration(s) ||
        ts.isTypeAliasDeclaration(s) ||
        ts.isClassDeclaration(s)) &&
      s.name !== undefined
    )
      declares.add(s.name.text);
    const hook =
      ts.isExpressionStatement(s) &&
      ts.isCallExpression(s.expression) &&
      HOOKS.has(root(s.expression.expression));
    statements.push({ text: body, hook, names, declares });
  }
  return { blocks, statements, imports };
}

/**
 * Problems with a split, empty when the new files hold the old file's code unchanged.
 * @param {{ path: string, text: string }} old the file as it was on the base ref
 * @param {{ path: string, text: string }[]} units the new test files and the new helpers they import
 * @returns {string[]}
 */
export function compareSplit(old, units) {
  /** @type {string[]} */
  const problems = [];
  const was = parse(old.path, old.text);
  const now = units.map((u) => ({ path: u.path, ...parse(u.path, u.text) }));

  /** @type {Map<string, { path: string, text: string }[]>} */
  const moved = new Map();
  for (const u of now)
    for (const [key, texts] of u.blocks)
      moved.set(key, [...(moved.get(key) ?? []), ...texts.map((text) => ({ path: u.path, text }))]);
  for (const key of new Set([...was.blocks.keys(), ...moved.keys()])) {
    const w = was.blocks.get(key) ?? [];
    const n = moved.get(key) ?? [];
    if (w.length !== n.length)
      problems.push(`block ${key}: ${String(w.length)} in the old file, ${String(n.length)} now`);
    else if (n.some((b) => !w.includes(b.text)))
      problems.push(
        `block ${key} in ${n.map((b) => b.path).join(', ')}: text differs from the old file`,
      );
  }

  const oldTexts = new Set(was.statements.map((s) => s.text));
  /** @type {Set<string>} */
  const seen = new Set();
  for (const u of now)
    for (const s of u.statements) {
      seen.add(s.text);
      if (!oldTexts.has(s.text))
        problems.push(`${u.path}: not in the old file: ${s.text.split('\n')[0] ?? ''}`);
    }
  for (const s of was.statements)
    if (!seen.has(s.text))
      problems.push(`dropped from the old file: ${s.text.split('\n')[0] ?? ''}`);

  const unitPaths = new Set(units.map((u) => u.path));
  for (const u of now)
    for (const [local, bound] of u.imports) {
      const before = was.imports.get(local);
      const same = before
        ? before.module === bound.module && before.name === bound.name
        : unitPaths.has(bound.module) && bound.name === local;
      if (!same)
        problems.push(
          `${u.path}: imports ${local} as ${bound.name} from ${bound.module}; ${before ? `the old file had ${before.name} from ${before.module}` : 'the old file had no such import, and it is not a new file’s own export'}`,
        );
    }

  for (const hook of was.statements.filter((s) => s.hook)) {
    for (const u of now) {
      const state = u.statements.flatMap((s) => [...s.declares]).filter((d) => hook.names.has(d));
      if (state.length > 0 && !u.statements.some((s) => s.text === hook.text))
        problems.push(
          `${u.path}: declares ${state.join(', ')} but doesn't run the hook: ${hook.text.split('\n')[0] ?? ''}`,
        );
    }
  }
  return problems;
}

/**
 * The new files a pattern list names, without any base copy check-test-split left behind.
 * @param {string[]} paths what the patterns expanded to
 */
export function withoutBaseCopies(paths) {
  return [...new Set(paths)].filter((f) => !/(^|\/)__split_base_/.test(f)).sort();
}

/**
 * Hooks a helper registers at module level run in each test file only while vitest gives every
 * file its own module graph; with isolation off they register once, for the first file.
 * @param {{ test?: { isolate?: boolean | undefined } | undefined }} config vitest.config.mts's default export
 * @returns {string | undefined}
 */
export function isolationProblem(config) {
  return config.test?.isolate === true
    ? undefined
    : 'vitest.config.mts must set test.isolate: true: hooks moved into a shared helper run per file only when each file is isolated';
}
