/* eslint-disable security/detect-non-literal-fs-filename, security/detect-non-literal-regexp -- fixed files inside this repository; patterns built from escaped channel names */
// scripts/check-ipc-registry [feature...] | --all
// Checks that IPC features are assembled from their own modules, not listed in shared files:
// - each named feature (default: every one found) has a module exporting ipcContract with that
//   name, and none of its channel names appears in a shared IPC file (HOTSPOTS);
// - no shared IPC file imports a feature module (one exporting ipcContract, ipcFeature or
//   ipcPreload): they reach the window and main only through the generated registries;
// - no shared IPC source file value-imports what a feature's main module (ipcFeature)
//   value-imports from its own folder: a feature's services are built by its factory
//   (ipcFeature.open), not by main.ts;
// - no two features claim a name, a channel or a window.apoco method (a later slice would
//   silently replace an earlier one, or the preload's own method);
// - the bundled preload requires nothing but electron (the sandbox allows nothing else) and
//   bundles only the app's own files, no package.
// --all also requires that no channel of the whole contract appears in a shared IPC file, which
// holds only once every feature, key and health included, is a module.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { build } from 'esbuild';
import { z } from 'zod';
import { buildPreload } from './build-preload.mjs';
import { generate, ROOT } from './ipc-registry.mjs';

/** The files every IPC feature used to edit. */
const HOTSPOTS = [
  'src/shared/ipc.ts',
  'src/main/preload.ts',
  'src/main/main.ts',
  'src/main/ipcHandlers.ts',
  'tests/unit/ipcHandlers.test.ts',
];

const Channels = z.object({
  invoke: z.array(z.string()),
  sync: z.array(z.string()),
  events: z.array(z.string()),
});
const Registry = z.object({
  ipcContracts: z.array(Channels.extend({ feature: z.string().min(1) })),
  contract: Channels,
});

/**
 * Bundles the shared registry and contract (plain data and zod) and loads them in this process.
 * @returns {Promise<z.infer<typeof Registry>>}
 */
async function loadRegistry() {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-ipc-registry-'));
  try {
    const outfile = join(dir, 'registry.cjs');
    await build({
      stdin: {
        contents: [
          "export { ipcContracts } from './src/generated/ipcContracts';",
          "export { contract } from './src/shared/ipc';",
        ].join('\n'),
        resolveDir: ROOT,
        loader: 'ts',
      },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'error',
    });
    /** @type {unknown} */
    const loaded = createRequire(import.meta.url)(outfile);
    return Registry.parse(loaded);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** An ipcRenderer, or electron itself, whose every property is a function that does nothing. */
const INERT = 'new Proxy({}, { get: () => () => undefined })';

/**
 * Bundles CommonJS from stdin and loads it in this process.
 * @param {string} contents
 * @param {import('esbuild').Plugin[]} plugins
 * @returns {Promise<unknown>} its exports
 */
async function loadBundle(contents, plugins = []) {
  const dir = mkdtempSync(join(tmpdir(), 'apoco-ipc-bridge-'));
  try {
    const outfile = join(dir, 'bundle.cjs');
    await build({
      stdin: { contents, resolveDir: ROOT, loader: 'ts' },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      plugins,
      logLevel: 'error',
    });
    /** @type {unknown} */
    const loaded = createRequire(import.meta.url)(outfile);
    return loaded;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const Methods = z.record(z.string(), z.array(z.string()));

/**
 * The window.apoco methods each preload slice adds, by file, and the ones the preload defines
 * itself (loaded with a stand-in electron and no slices).
 * @param {string[]} slices root-relative preload slice files
 */
async function bridgeMethods(slices) {
  const perSlice = Methods.parse(
    await loadBundle(
      [
        ...slices.map((f, i) => `import { ipcPreload as p${String(i)} } from './${f}';`),
        `const ipc = ${INERT};`,
        `export const methods = { ${slices.map((f, i) => `${JSON.stringify(f)}: Object.keys(p${String(i)}(ipc))`).join(', ')} };`,
      ].join('\n'),
    ).then((m) => z.object({ methods: z.unknown() }).parse(m).methods),
  );
  /** @type {import('esbuild').Plugin} */
  const standIns = {
    name: 'stand-ins',
    setup(b) {
      b.onResolve({ filter: /^electron$|generated\/ipcPreloads\.js$/ }, (a) => ({
        path: a.path,
        namespace: 'stand-in',
      }));
      b.onLoad({ filter: /.*/, namespace: 'stand-in' }, (a) => ({
        contents:
          a.path === 'electron'
            ? `export const ipcRenderer = ${INERT};
               export const contextBridge = { exposeInMainWorld: (_n, api) => { globalThis.apocoBridge = api; } };`
            : 'export const ipcPreloads = () => ({});',
        loader: 'js',
      }));
    },
  };
  const own = await loadBundle(
    "import './src/main/preload.ts'; export const methods = Object.keys(globalThis.apocoBridge);",
    [standIns],
  );
  return { perSlice, own: z.object({ methods: z.array(z.string()) }).parse(own).methods };
}

/** @param {string} text */
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where a channel name appears in a file, as a whole name (not part of a longer one).
 * @param {string} source
 * @param {string} channel
 */
function mentions(source, channel) {
  return new RegExp(`(?<![\\w:-])${escape(channel)}(?![\\w:-])`).test(source);
}

/**
 * The repository files a source file imports (relative specifiers only), as root-relative .ts
 * paths, whether written with .js, with .ts or without an extension.
 * @param {string} file root-relative
 * @param {string} source
 */
function importedFiles(file, source) {
  const specifiers = [
    ...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
    ...source.matchAll(/\bimport\s*\(?\s*['"]([^'"]+)['"]/g),
    ...source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]/g),
  ]
    .map((m) => m[1] ?? '')
    .filter((s) => s.startsWith('.'));
  return specifiers.map((s) =>
    relative(ROOT, resolve(ROOT, dirname(file), s.replace(/\.(js|ts)$/, '')) + '.ts'),
  );
}

/**
 * The repository files a source file value-imports (not `import type`), as importedFiles gives
 * them.
 * @param {string} file root-relative
 * @param {string} source
 */
function valueImportedFiles(file, source) {
  const values = [...source.matchAll(/^import\s+(?!type\b)[^;]*?\bfrom\s+['"]([^'"]+)['"]/gms)]
    .map((m) => `import x from '${m[1] ?? ''}'`)
    .join('\n');
  return importedFiles(file, values);
}

async function main() {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const named = args.filter((a) => a !== '--all');
  if (args.some((a) => a.startsWith('-') && a !== '--all')) {
    process.stderr.write('usage: scripts/check-ipc-registry [feature...] | --all\n');
    return 2;
  }

  const found = generate();
  const { ipcContracts, contract } = await loadRegistry();
  /** @type {string[]} */
  const problems = [];

  const byName = new Map(ipcContracts.map((c) => [c.feature, c]));
  if (byName.size !== ipcContracts.length) problems.push('two feature modules share a name');
  const claimed = ipcContracts.flatMap((c) => [...c.invoke, ...c.sync, ...c.events]);
  for (const c of new Set(claimed.filter((c, i) => claimed.indexOf(c) !== i)))
    problems.push(`${c} is claimed by two feature modules`);

  const sources = new Map(HOTSPOTS.map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));

  const names = named.length > 0 && !all ? named : [...byName.keys()];
  for (const name of names) {
    const feature = byName.get(name);
    if (feature === undefined) {
      problems.push(`${name}: no module exports an ipcContract for this feature`);
      continue;
    }
    for (const channel of [...feature.invoke, ...feature.sync, ...feature.events]) {
      for (const [file, source] of sources)
        if (mentions(source, channel)) problems.push(`${name}: ${file} names ${channel}`);
    }
  }

  if (all) {
    for (const channel of [...contract.invoke, ...contract.sync, ...contract.events]) {
      for (const [file, source] of sources)
        if (mentions(source, channel)) problems.push(`${file} names ${channel}`);
    }
  }

  const modules = new Set([...found.contracts, ...found.features, ...found.preloads]);
  for (const [file, source] of sources) {
    for (const imported of importedFiles(file, source))
      if (modules.has(imported)) problems.push(`${file} imports the feature module ${imported}`);
  }

  // What each feature's factory builds: the files its main module value-imports from its own
  // folder (its stores, runners, dialogs). No shared IPC file may import them.
  /** @type {Map<string, string>} */
  const services = new Map();
  for (const feature of found.features) {
    const folder = dirname(feature) + '/';
    const source = readFileSync(join(ROOT, feature), 'utf8');
    for (const imported of valueImportedFiles(feature, source))
      if (imported.startsWith(folder)) services.set(imported, feature);
  }
  // Tests may build a feature's services themselves (ipcHandlers.test.ts makes its deps).
  for (const [file, source] of [...sources].filter(([f]) => f.startsWith('src/'))) {
    for (const imported of valueImportedFiles(file, source)) {
      const feature = services.get(imported);
      if (feature !== undefined)
        problems.push(`${file} imports ${imported}, which ${feature}'s factory builds`);
    }
  }

  const { perSlice, own } = await bridgeMethods(found.preloads);
  /** @type {Map<string, string>} */
  const owner = new Map(own.map((m) => [m, 'src/main/preload.ts']));
  for (const [file, methods] of Object.entries(perSlice)) {
    for (const m of methods) {
      const earlier = owner.get(m);
      if (earlier !== undefined)
        problems.push(`window.apoco.${m} is defined by ${earlier} and ${file}`);
      else owner.set(m, file);
    }
  }

  const preload = await buildPreload({ write: false });
  const requires = [...preload.code.matchAll(/\brequire\("([^"]+)"\)/g)].map((m) => m[1]);
  const extra = [...new Set(requires)].filter((r) => r !== 'electron');
  if (extra.length > 0) problems.push(`the bundled preload requires ${extra.join(', ')}`);
  const packages = preload.inputs.filter((f) => !f.startsWith('src/'));
  if (packages.length > 0) problems.push(`the bundled preload holds ${packages.join(', ')}`);

  if (problems.length > 0) {
    for (const p of problems) process.stderr.write(`check-ipc-registry: ${p}\n`);
    return 1;
  }
  const summary = names.map((n) => {
    const c = byName.get(n);
    const count = c === undefined ? 0 : c.invoke.length + c.sync.length + c.events.length;
    return `${n} (${String(count)} channels)`;
  });
  process.stdout.write(
    `check-ipc-registry: ok: ${summary.length > 0 ? summary.join(', ') : 'no feature modules'}\n`,
  );
  return 0;
}

process.exitCode = await main();
/* eslint-enable security/detect-non-literal-fs-filename, security/detect-non-literal-regexp -- end of file */
