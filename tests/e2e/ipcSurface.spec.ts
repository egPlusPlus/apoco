/* eslint-disable no-restricted-syntax -- this test inspects ipcMain and the ipc registries from outside, to check the running app's IPC surface */
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contract } from '../../src/shared/ipc.js';

// The running app's IPC surface is exactly the contract: the invoke channels in
// src/shared/ipc.ts (plus Electron's own), one listener per sync channel, and no other message
// listeners anywhere, on webContents or any frame.

const ELECTRON_OWN = ['IMPORT_SHARED_TEXTURE_RELEASE_RENDERER_TO_MAIN'];

async function launch(): Promise<ElectronApplication> {
  const app = await electron.launch({
    chromiumSandbox: true,
    args: ['.'],
    env: {
      ...process.env,
      APOCO_DATA_DIR: mkdtempSync(join(tmpdir(), 'apoco-e2e-')),
      APOCO_ENV: 'ci',
    },
  });
  await app.firstWindow();
  return app;
}

test('the main process answers exactly the contract’s channels and listens for nothing else', async () => {
  const app = await launch();
  try {
    const invoke: readonly string[] = contract.invoke;
    const sync: readonly string[] = contract.sync;
    const surface = await app.evaluate(
      ({ ipcMain, webContents }, names) => {
        // Private, but the only list there is. If it disappears, this test fails loudly.
        const handlers: unknown = Reflect.get(ipcMain, '_invokeHandlers');
        const secondHandler = names.invoke.map((name) => {
          try {
            ipcMain.handle(name, () => undefined);
            return 'accepted';
          } catch (error: unknown) {
            return error instanceof Error ? error.message : 'threw';
          }
        });
        const registry = (r: Electron.IpcMain) => {
          const own: unknown = Reflect.get(r, '_invokeHandlers');
          return { handlers: own instanceof Map ? own.size : null, events: r.eventNames() };
        };
        return {
          handlers: handlers instanceof Map ? [...handlers.keys()].map(String) : null,
          secondHandler,
          events: ipcMain.eventNames().map(String),
          syncListeners: names.sync.map((c) => ipcMain.listenerCount(c)),
          contents: webContents.getAllWebContents().map((wc) => ({
            message: wc.listenerCount('ipc-message'),
            sync: wc.listenerCount('ipc-message-sync'),
            own: registry(wc.ipc),
            frames: wc.mainFrame.framesInSubtree.map((f) => registry(f.ipc)),
          })),
        };
      },
      { invoke, sync },
    );

    expect(
      surface.handlers,
      'ipcMain._invokeHandlers is gone; recheck the IPC check',
    ).not.toBeNull();
    expect([...(surface.handlers ?? [])].sort()).toEqual([...ELECTRON_OWN, ...invoke].sort());
    // Each contract channel is already taken: Electron refuses a second handler.
    for (const result of surface.secondHandler) {
      expect(result).toMatch(/second handler/);
    }
    expect([...surface.events].sort()).toEqual(['error', ...sync].sort());
    expect(surface.syncListeners).toEqual(sync.map(() => 1));
    expect(surface.contents.length).toBeGreaterThan(0);
    const empty = { handlers: 0, events: ['error'] };
    for (const wc of surface.contents) {
      expect(wc.message).toBe(0);
      expect(wc.sync).toBe(0);
      expect(wc.own).toEqual(empty);
      expect(wc.frames.length).toBeGreaterThan(0);
      for (const frame of wc.frames) expect(frame).toEqual(empty);
    }
  } finally {
    await app.close();
  }
});

/** Opens a hidden window after `change`: the check runs again for each new webContents. */
async function changeThenOpenWindow(
  app: ElectronApplication,
  change: 'nothing' | 'swap handler' | 'frame handler',
): Promise<void> {
  await app.evaluate(({ BrowserWindow, ipcMain, webContents }, what) => {
    if (what === 'swap handler') {
      // Same channel name, different code: identity, not names.
      ipcMain.removeHandler('key:status');
      ipcMain.handle('key:status', () => ({ state: 'missing' }));
    } else if (what === 'frame handler') {
      webContents.getAllWebContents()[0]?.mainFrame.ipc.handle('x', () => 1);
    }
    void new BrowserWindow({ show: false }).loadURL('about:blank');
  }, change);
}

function exitCode(app: ElectronApplication): Promise<number | null> {
  return new Promise((resolve) => {
    app.process().on('exit', (code) => {
      resolve(code);
    });
  });
}

test.describe('the surface is checked again as windows and frames appear', () => {
  test('an unchanged surface keeps running', async () => {
    const app = await launch();
    try {
      await changeThenOpenWindow(app, 'nothing');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(app.process().exitCode).toBeNull();
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(
        2,
      );
    } finally {
      await app.close();
    }
  });

  for (const change of ['swap handler', 'frame handler'] as const) {
    test(`a ${change} after startup makes the app quit with 1`, async () => {
      const app = await launch();
      const exited = exitCode(app);
      // The app may quit before evaluate answers.
      await changeThenOpenWindow(app, change).catch(() => undefined);
      expect(await exited).toBe(1);
    });
  }
});
/* eslint-enable no-restricted-syntax -- end of file */
