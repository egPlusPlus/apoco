import { app, BrowserWindow, net, protocol, safeStorage, session, shell } from 'electron';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { channels } from '../shared/ipc.js';
import { boot, openLog, type Core } from './boot.js';
import { checkHealth } from './health.js';
import { ipcSurfaceNow, wireIpcMain } from './ipcMainWiring.js';
import { enforceIpcSurface, type Registered } from './ipcSurface.js';
import { APP_ORIGIN, isAppSender } from './ipcSender.js';
import { KeyStore } from './key/keyStore.js';
import { safeStorageEncryptor } from './key/safeStorageEncryptor.js';
import { selectVerifier } from './key/selectVerifier.js';
import { pickNotesFolder } from './notes/folderDialog.js';
import { NotesLibrary } from './notes/notesLibrary.js';
import { dataDir } from './paths.js';
import { pickModelFile } from './voice/modelDialog.js';
import { VoiceModels } from './voice/voiceModels.js';

const SCHEME = 'app';
const ORIGIN = APP_ORIGIN;
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let core: Core | undefined;
/** What registerIpc registered; the runtime surface check compares against it. */
let registered: Registered | undefined;
/** The notes folder's watcher; stopped on quit. */
let notes: NotesLibrary | undefined;
const log = openLog();

function rendererRoot(): string {
  return join(app.getAppPath(), 'renderer', 'out');
}

/** Serves the static Next.js export. Paths can't escape the export folder. */
function serveRenderer(): void {
  const root = rendererRoot();
  protocol.handle(SCHEME, async (request) => {
    const { pathname } = new URL(request.url);
    let rel = decodeURIComponent(pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    else if (!/\.[a-z0-9]+$/i.test(rel)) rel += '.html';
    const file = normalize(join(root, rel));
    if (!file.startsWith(root + sep)) return new Response('Not found', { status: 404 });
    const res = await net.fetch(pathToFileURL(file).toString());
    const headers = new Headers(res.headers);
    headers.set('Content-Security-Policy', CSP);
    return new Response(res.body, { status: res.status, headers });
  });
}

function lockDown(): void {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });
  app.on('web-contents-created', (_event, contents) => {
    // After whatever code created it has run, its IPC surface must still be empty.
    setImmediate(checkIpcSurface);
    contents.on('did-frame-finish-load', checkIpcSurface);
    contents.on('will-navigate', (event, url) => {
      if (!isAppSender(url)) event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://')) void shell.openExternal(url);
      return { action: 'deny' };
    });
  });
}

/**
 * Refuses to run with an IPC surface other than the contract: logs and quits, in every env.
 * Runs after startup and as webContents and frames appear. If the surface can't even be read,
 * that counts as a problem too.
 */
function checkIpcSurface(): void {
  if (core === undefined || registered === undefined) return;
  let problems: string[];
  try {
    problems = ipcSurfaceNow(registered);
  } catch {
    problems = ['the IPC surface could not be read'];
  }
  enforceIpcSurface(problems, log, (code) => {
    app.exit(code);
  });
}

/** Every IPC handler, each behind the sender and payload guard in ipcHandlers.ts. */
function wireIpc(c: Core): void {
  const keys = new KeyStore({
    dir: dataDir(c.env),
    db: c.db,
    encryptor: safeStorageEncryptor(safeStorage, process.platform),
    verifier: selectVerifier(c.env, app),
    tracer: c.telemetry.tracer,
    // main doesn't create a ClaudeClient (src/main/claude) yet. When it holds one, abort its
    // in-flight requests and drop it here, so the removed key leaves memory too.
    forgetKey: () => undefined,
  });
  const voiceModels = new VoiceModels({ db: c.db, tracer: c.telemetry.tracer });
  notes = new NotesLibrary({
    db: c.db,
    tracer: c.telemetry.tracer,
    log,
    appDataDir: dataDir(c.env),
  });
  registered = wireIpcMain({
    health: () =>
      checkHealth(c.db, c.telemetry.tracer, app.getVersion(), { 'ipc.channel': channels.health }),
    keys,
    sessions: { db: c.db, tracer: c.telemetry.tracer },
    voice: { models: voiceModels, pickFile: pickModelFile },
    notes: { store: notes, pickFolder: pickNotesFolder, tracer: c.telemetry.tracer },
  });
  // Re-check stored models in the background; voice:status says 'checking' until it's done.
  void voiceModels.verify();
  // Watch the folder chosen on an earlier run, if any; query:notes says 'scanning' meanwhile.
  void notes.resume();
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Apoco',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  void win.loadURL(`${ORIGIN}/`);
}

app.enableSandbox();
app
  .whenReady()
  .then(async () => {
    lockDown();
    core = await boot();
    log.info('app.boot', { version: app.getVersion(), env: core.env.APOCO_ENV });
    serveRenderer();
    wireIpc(core);
    createWindow();
    checkIpcSurface();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  })
  .catch((error: unknown) => {
    log.error('app.start_failed', { error });
    app.exit(1);
  });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  notes?.close();
  void core?.close();
});
