// Bundles the preload into one file. A sandboxed preload may require only 'electron' (and a few
// Node builtins), not the app's own modules, so the feature slices it spreads into window.apoco
// (src/main/generated/ipcPreloads.ts) are bundled in. Run by `npm run build:main` after tsc, over
// tsc's own dist/main/preload.js.
import { build } from 'esbuild';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './ipc-registry.mjs';

/**
 * @param {{ outfile?: string, write?: boolean }} [options]
 * @returns {Promise<{ code: string, inputs: string[] }>} the bundle's code (when not written) and
 *   the files it bundled, relative to the root
 */
export async function buildPreload(options = {}) {
  const { outfile = join(ROOT, 'dist', 'main', 'preload.js'), write = true } = options;
  const result = await build({
    entryPoints: [join(ROOT, 'src', 'main', 'preload.ts')],
    outfile,
    write,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2023',
    external: ['electron'],
    sourcemap: write,
    metafile: true,
    absWorkingDir: ROOT,
    logLevel: 'warning',
  });
  const code = result.outputFiles?.find((f) => f.path.endsWith('.js'))?.text ?? '';
  return { code, inputs: Object.keys(result.metafile.inputs) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildPreload();
