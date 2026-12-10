import {
  app,
  BrowserWindow,
  ipcMain,
  net,
  protocol,
  safeStorage,
  session,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  channels,
  HealthReportSchema,
  KeySetRequestSchema,
  KeySetResultSchema,
  KeyStatusSchema,
} from '../shared/ipc.js';
import { boot, openLog, type Core } from './boot.js';
import { checkHealth } from './health.js';
import { APP_ORIGIN, isAppSender } from './ipcSender.js';
import { KeyStore } from './key/keyStore.js';
import { safeStorageEncryptor } from './key/safeStorageEncryptor.js';
import { selectVerifier } from './key/selectVerifier.js';
import { registerSessionIpc } from './sessions/sessionIpc.js';
import { dataDir } from './paths.js';
import { pickModelFile } from './voice/modelDialog.js';
import { registerVoiceIpc } from './voice/voiceIpc.js';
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
    contents.on('will-navigate', (event, url) => {
      if (!isAppSender(url)) event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://')) void shell.openExternal(url);
      return { action: 'deny' };
    });
  });
}

function assertFromApp(event: IpcMainInvokeEvent): void {
  if (!isAppSender(event.senderFrame?.url)) throw new Error('unknown sender');
}

function registerIpc(c: Core): void {
  ipcMain.handle(channels.health, async (event) => {
    assertFromApp(event);
    const report = await checkHealth(c.db, c.telemetry.tracer, app.getVersion(), {
      'ipc.channel': channels.health,
    });
    return HealthReportSchema.parse(report);
  });

  const keys = new KeyStore({
    dir: dataDir(c.env),
    db: c.db,
    encryptor: safeStorageEncryptor(safeStorage, process.platform),
    verifier: selectVerifier(c.env, app),
    tracer: c.telemetry.tracer,
  });
  ipcMain.handle(channels.keyStatus, (event) => {
    assertFromApp(event);
    return KeyStatusSchema.parse(keys.status());
  });
  ipcMain.handle(channels.keySet, async (event, payload: unknown) => {
    assertFromApp(event);
    const text = KeySetRequestSchema.safeParse(payload);
    const result = text.success
      ? await keys.save(text.data)
      : ({ ok: false, error: 'malformed' } as const);
    return KeySetResultSchema.parse(result);
  });

  const voiceModels = new VoiceModels({ db: c.db, tracer: c.telemetry.tracer });
  registerVoiceIpc(ipcMain, { models: voiceModels, pickFile: pickModelFile });
  // Re-check stored models in the background; status() says 'checking' until it's done.
  void voiceModels.verify();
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
    registerIpc(core);
    registerSessionIpc(ipcMain, { db: core.db, tracer: core.telemetry.tracer });
    createWindow();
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
  void core?.close();
});
