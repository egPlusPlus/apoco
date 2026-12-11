import {
  app,
  BrowserWindow,
  net,
  protocol,
  safeStorage,
  session,
  shell,
  webContents,
  type Session,
} from 'electron';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { channels } from '../shared/ipc.js';
import { AttachmentStore } from './attachments/attachmentStore.js';
import { boot, earlyDataDir, openLog, type Core } from './boot.js';
import { ClientHolder } from './claude/clientHolder.js';
import { seedPrompts } from './claude/promptVersions.js';
import { selectClaudeTransport } from './claude/selectTransport.js';
import { checkHealth } from './health.js';
import { openWindowRequest } from './externalLinks.js';
import { appWindowsSink } from './ipcEvents.js';
import { ipcSurfaceNow, wireIpcMain } from './ipcMainWiring.js';
import { enforceIpcSurface, type Registered } from './ipcSurface.js';
import { APP_ORIGIN, isAppSender } from './ipcSender.js';
import { keyService } from './key/keyService.js';
import { KeyStore } from './key/keyStore.js';
import { safeStorageEncryptor } from './key/safeStorageEncryptor.js';
import { selectVerifier } from './key/selectVerifier.js';
import { pickNotesFolder } from './notes/folderDialog.js';
import { ExtractionRunner } from './notes/extractionRunner.js';
import { NotesLibrary } from './notes/notesLibrary.js';
import { dataDir } from './paths.js';
import { DraftRevisions } from './sessions/draftRevisions.js';
import { TurnRunner } from './sessions/turns.js';
import { claimDataDir, secondInstanceRelay, showWindow } from './singleInstance.js';
import { inSpan } from './telemetry/tracing.js';
import { pickModelFile } from './voice/modelDialog.js';
import { lockPermissions } from './mediaPermission.js';
import { Listener } from './voice/listener.js';
import { selectTranscriber } from './voice/selectTranscriber.js';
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

// One Apoco per data folder (bug-001), with Electron's profile inside that folder (bug-004).
// Runs before anything opens a file there; a second launch on the same folder quits untouched
// and the running instance brings its window forward ('second-instance' below).
const ownsDataDir = claimDataDir(app, earlyDataDir());
if (!ownsDataDir) app.quit();

let core: Core | undefined;
/** What registerIpc registered; the runtime surface check compares against it. */
let registered: Registered | undefined;
/** The notes folder's watcher; stopped on quit. */
let notes: NotesLibrary | undefined;
/** Extracts queued notes while a key exists; stopped on quit and when the key is removed. */
let extraction: ExtractionRunner | undefined;
let turns: TurnRunner | undefined;
/** The held mic's listen and its whisper-cli runs; closed (runs killed) on quit. */
let listener: Listener | undefined;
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
  // Only the microphone, only for the app's own pages (hold-to-talk), in every session.
  lockPermissions(session.defaultSession);
  app.on('session-created', lockPermissions);
  // The app never downloads anything (an Alt+click on a link would; chat-06 review).
  const refuseDownloads = (s: Session): void => {
    s.on('will-download', (event) => {
      event.preventDefault();
      log.warn('app.download_refused');
    });
  };
  refuseDownloads(session.defaultSession);
  app.on('session-created', refuseDownloads);
  app.on('web-contents-created', (_event, contents) => {
    // After whatever code created it has run, its IPC surface must still be empty.
    setImmediate(checkIpcSurface);
    contents.on('did-frame-finish-load', checkIpcSurface);
    contents.on('will-navigate', (event, url) => {
      if (!isAppSender(url)) event.preventDefault();
    });
    // No new windows: a web link opens in the default browser instead (chat-06).
    contents.setWindowOpenHandler(
      ({ url }) =>
        openWindowRequest(url, {
          open: (href) => shell.openExternal(href),
          tracer: () => core?.telemetry.tracer,
        }).decision,
    );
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
  // Shipped prompts become versions before any call (a newer one never replaces your edit).
  seedPrompts(c.db);
  const keys = new KeyStore({
    dir: dataDir(c.env),
    db: c.db,
    encryptor: safeStorageEncryptor(safeStorage, process.platform),
    verifier: selectVerifier(c.env, app),
    tracer: c.telemetry.tracer,
    // Removing the key aborts in-flight Claude requests and drops the client holding it.
    forgetKey: () => {
      claude.forget();
    },
  });
  const transport = selectClaudeTransport(c.env, app, { tracer: c.telemetry.tracer, log });
  // Turn and key events outlive the window that caused them: they go to every app window.
  const events = appWindowsSink(() => webContents.getAllWebContents());
  // Every key status change reaches every window; a 401 makes that key invalid (key-04).
  const keyIpc = keyService({
    keys,
    resetClient: () => {
      claude.reset();
      // A key was saved (or found invalid): a pause the account caused ends, and queued notes
      // are tried with the new key.
      extraction?.keySaved();
    },
    events,
    log,
  });
  const claude: ClientHolder = new ClientHolder(
    keys,
    { db: c.db, tracer: c.telemetry.tracer, ...transport },
    () => {
      turns?.abortAll();
      extraction?.stop();
    },
    (generation) => keyIpc.rejected(generation),
  );
  const drafts = new DraftRevisions();
  const attachments = new AttachmentStore(c.db, dataDir(c.env));
  turns = new TurnRunner({
    db: c.db,
    attachments,
    tracer: c.telemetry.tracer,
    client: () => claude.get(),
    rejectedCurrentKey: (client) => claude.rejection(client),
    drafts,
    events,
    log,
  });
  const voiceModels = new VoiceModels({ db: c.db, tracer: c.telemetry.tracer });
  const whisperHost = {
    isPackaged: app.isPackaged,
    getAppPath: () => app.getAppPath(),
    resourcesPath: process.resourcesPath,
  };
  listener = new Listener({
    source: selectTranscriber(c.env, whisperHost, () => voiceModels.whisperPath()),
    tracer: c.telemetry.tracer,
  });
  notes = new NotesLibrary({
    db: c.db,
    tracer: c.telemetry.tracer,
    log,
    appDataDir: dataDir(c.env),
    recorded: () => {
      extraction?.kick();
    },
  });
  const library = notes;
  extraction = new ExtractionRunner({
    db: c.db,
    tracer: c.telemetry.tracer,
    log,
    client: () => claude.get(),
    folder: () => library.folderPath(),
  });
  registered = wireIpcMain({
    health: () =>
      checkHealth(c.db, c.telemetry.tracer, app.getVersion(), { 'ipc.channel': channels.health }),
    keys: keyIpc,
    sessions: { db: c.db, tracer: c.telemetry.tracer, drafts },
    turns,
    voice: { models: voiceModels, pickFile: pickModelFile },
    listen: { listener, db: c.db, tracer: c.telemetry.tracer },
    notes: { store: notes, pickFolder: pickNotesFolder, tracer: c.telemetry.tracer },
    usage: { db: c.db, tracer: c.telemetry.tracer },
    attachments: { store: attachments, tracer: c.telemetry.tracer },
    agents: { db: c.db, tracer: c.telemetry.tracer },
  });
  // Re-check stored models in the background; voice:status says 'checking' until it's done.
  void voiceModels.verify();
  // Watch the folder chosen on an earlier run, if any; the notes view says 'scanning' meanwhile.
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

/** A second launch on this data folder: bring the window forward, or open one if none is left. */
const secondInstance = secondInstanceRelay((deferred) => {
  let reopened = false;
  const bringForward = (): void => {
    const win = BrowserWindow.getAllWindows()[0];
    reopened = win === undefined;
    if (win === undefined) createWindow();
    else showWindow(win);
  };
  // After startup core is always set; the fallback keeps the window logic out of reach of a
  // missing tracer. inSpan calls its function synchronously, so `reopened` is set below.
  if (core === undefined) bringForward();
  else {
    void inSpan(
      core.telemetry.tracer,
      'app.second_instance',
      (span) => {
        bringForward();
        span.setAttribute('window.reopened', reopened);
      },
      { deferred },
    );
  }
  log.info('app.second_instance', { 'window.reopened': reopened, deferred });
});

app.enableSandbox();
app
  .whenReady()
  .then(async () => {
    if (!ownsDataDir) return;
    lockDown();
    core = await boot();
    log.info('app.boot', { version: app.getVersion(), env: core.env.APOCO_ENV });
    serveRenderer();
    wireIpc(core);
    createWindow();
    checkIpcSurface();
    secondInstance.ready();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  })
  .catch((error: unknown) => {
    log.error('app.start_failed', { error });
    app.exit(1);
  });

app.on('second-instance', () => {
  secondInstance.arrive();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

/** How long quitting waits for streaming turns to store their partial replies. */
const QUIT_SETTLE_MS = 2_000;
let closing: Promise<void> | undefined;

/**
 * Stops streaming turns, waits (briefly) for each to store its partial reply, agent_runs row
 * and span, then flushes telemetry and closes the database. Never rejects.
 */
async function closeDown(): Promise<void> {
  // Stop watching first: a pass that is still hashing then drops its result instead of
  // writing to a database that is about to close.
  notes?.close();
  // Aborts an extraction in flight; its note stays queued with no try counted.
  extraction?.close();
  // Ends a held mic's listen and kills any whisper-cli still running.
  listener?.close();
  const running = turns;
  if (running !== undefined) {
    running.abortAll();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, QUIT_SETTLE_MS);
    });
    await Promise.race([running.settled(), timeout]).catch(() => undefined);
    clearTimeout(timer);
  }
  // The aborted call records its agent_runs row and span before the database closes.
  const extracting = extraction;
  if (extracting !== undefined) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, QUIT_SETTLE_MS);
    });
    await Promise.race([extracting.idle(), timeout]).catch(() => undefined);
    clearTimeout(timer);
  }
  await core?.close().catch((error: unknown) => {
    log.error('app.close_failed', { error });
  });
}

// will-quit comes after every window has closed, so the windows' last draft saves (sendSync on
// pagehide) are in. The quit is held until closeDown() is done, then the app exits: app.quit()
// again from here doesn't reliably finish. A launch that never booted (a second instance on
// this data folder, a failed start) has nothing to close and quits at once.
app.on('will-quit', (event) => {
  if (closing !== undefined || core === undefined) return;
  event.preventDefault();
  closing = closeDown().finally(() => {
    app.exit(0);
  });
});
