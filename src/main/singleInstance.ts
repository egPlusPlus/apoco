import { mkdirSync } from 'node:fs';
import { chromiumDir } from './paths.js';

/** The parts of Electron's app that claimDataDir uses. */
export interface InstanceApp {
  isReady(): boolean;
  setPath(name: 'userData', path: string): void;
  requestSingleInstanceLock(): boolean;
}

/**
 * Puts Electron's profile inside the data folder, then takes the single-instance lock, which
 * Electron keys on that profile folder: so the lock is per data folder (one Apoco per folder, and
 * tests on separate folders run in parallel). Must run before the app is ready, before anything
 * opens a file in the folder. Returns false when another instance already owns the folder; the
 * caller must then quit without touching it.
 */
export function claimDataDir(app: InstanceApp, dataDir: string): boolean {
  if (app.isReady()) throw new Error('claimDataDir must run before the app is ready');
  // Owner-only, like the logs and secrets folders inside it; Chromium would create it 0755.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the data folder from paths.ts
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  app.setPath('userData', chromiumDir(dataDir));
  return app.requestSingleInstanceLock();
}

/** The parts of a BrowserWindow that showWindow uses. */
export interface ShowableWindow {
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

/** Brings an existing window forward when a second launch hands over to this instance. */
export function showWindow(win: ShowableWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
