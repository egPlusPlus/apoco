import { createRequire } from 'node:module';

/**
 * Electron downloads its binary lazily, the first time its package is resolved. With several
 * spec files, parallel workers would each start that download into the same folder and corrupt
 * it, so resolve it here once, before any worker launches the app.
 */
export default function globalSetup(): void {
  // In Node (outside Electron), the electron package exports the executable path. Resolving it
  // installs the binary synchronously when it is missing, and throws if that install fails.
  const executable: unknown = createRequire(__filename)('electron');
  if (typeof executable !== 'string') {
    throw new Error('Expected the electron package to export its executable path.');
  }
}
