/* eslint-disable no-restricted-syntax -- this test inspects ipcMain and webContents.ipc from outside, to check the running app's IPC surface */
import { _electron as electron, expect, test } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { channels } from '../../src/shared/ipc.js';

// The running app's IPC surface is exactly the contract: the invoke channels in
// src/shared/ipc.ts (plus Electron's own), and no message listeners anywhere.

const ELECTRON_OWN = ['IMPORT_SHARED_TEXTURE_RELEASE_RENDERER_TO_MAIN'];

test('the main process answers exactly the contract’s channels and listens for nothing else', async () => {
  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      APOCO_DATA_DIR: mkdtempSync(join(tmpdir(), 'apoco-e2e-')),
      APOCO_ENV: 'ci',
    },
  });
  try {
    await app.firstWindow();
    const contract = Object.values(channels);
    const surface = await app.evaluate(({ ipcMain, webContents }, names) => {
      // Private, but the only list there is. If it disappears, this test fails loudly.
      const handlers: unknown = Reflect.get(ipcMain, '_invokeHandlers');
      const secondHandler = names.map((name) => {
        try {
          ipcMain.handle(name, () => undefined);
          return 'accepted';
        } catch (error: unknown) {
          return error instanceof Error ? error.message : 'threw';
        }
      });
      return {
        handlers: handlers instanceof Map ? [...handlers.keys()].map(String) : null,
        secondHandler,
        events: ipcMain.eventNames().map(String),
        contents: webContents.getAllWebContents().map((wc) => {
          const own: unknown = Reflect.get(wc.ipc, '_invokeHandlers');
          return {
            message: wc.listenerCount('ipc-message'),
            sync: wc.listenerCount('ipc-message-sync'),
            ownHandlers: own instanceof Map ? own.size : null,
            ownEvents: wc.ipc.eventNames().map(String),
          };
        }),
      };
    }, contract);

    expect(
      surface.handlers,
      'ipcMain._invokeHandlers is gone; recheck the IPC check',
    ).not.toBeNull();
    expect([...(surface.handlers ?? [])].sort()).toEqual([...ELECTRON_OWN, ...contract].sort());
    // Each contract channel is already taken: Electron refuses a second handler.
    for (const result of surface.secondHandler) {
      expect(result).toMatch(/second handler/);
    }
    expect(surface.events).toEqual(['error']);
    expect(surface.contents.length).toBeGreaterThan(0);
    for (const wc of surface.contents) {
      expect(wc).toEqual({ message: 0, sync: 0, ownHandlers: 0, ownEvents: ['error'] });
    }
  } finally {
    await app.close();
  }
});
/* eslint-enable no-restricted-syntax -- end of file */
