/* eslint-disable security/detect-non-literal-fs-filename, security/detect-non-literal-regexp -- fixed files inside this repository; patterns built from escaped channel names */
// scripts/check-ipc-registry [feature...] | --all
// Checks that IPC features are assembled from their own modules, not listed in shared files:
// - each named feature (default: every one found) has a module exporting ipcContract with that
//   name, and none of its channel names appears in a shared IPC file (HOTSPOTS);
// - no shared IPC file imports a feature module (one exporting ipcContract, ipcFeature or
//   ipcPreload): they reach the window and main only through the generated registries;
// - no two features claim a name or a channel;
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
