/* eslint-disable security/detect-non-literal-fs-filename -- fresh mkdtemp folders made by this test */
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claimDataDir, showWindow, type InstanceApp } from '../../src/main/singleInstance.js';

let root: string | undefined;
afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function fakeApp(ready: boolean, lock: boolean): { app: InstanceApp; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    app: {
      isReady: () => ready,
      setPath: (name, path) => calls.push(`setPath ${name} ${path}`),
      requestSingleInstanceLock: () => {
        calls.push('lock');
        return lock;
      },
    },
  };
}

describe('claimDataDir', () => {
  it('moves the profile into the data folder before taking the lock', () => {
    root = mkdtempSync(join(tmpdir(), 'apoco-claim-'));
    const dataDir = join(root, 'data');
    const { app, calls } = fakeApp(false, true);
    expect(claimDataDir(app, dataDir)).toBe(true);
    expect(calls).toEqual([`setPath userData ${join(dataDir, 'chromium')}`, 'lock']);
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
  });

  it('reports a folder another instance owns', () => {
    root = mkdtempSync(join(tmpdir(), 'apoco-claim-'));
    expect(claimDataDir(fakeApp(false, false).app, root)).toBe(false);
  });

  it('refuses to run once the app is ready, when the profile path is already in use', () => {
    const { app, calls } = fakeApp(true, true);
    expect(() => claimDataDir(app, join(tmpdir(), 'unused'))).toThrow(/before the app is ready/);
    expect(calls).toEqual([]);
  });
});

describe('showWindow', () => {
  function fakeWindow(minimized: boolean): {
    calls: string[];
    win: Parameters<typeof showWindow>[0];
  } {
    const calls: string[] = [];
    return {
      calls,
      win: {
        isMinimized: () => minimized,
        restore: () => calls.push('restore'),
        show: () => calls.push('show'),
        focus: () => calls.push('focus'),
      },
    };
  }

  it('restores a minimized window, then shows and focuses it', () => {
    const { win, calls } = fakeWindow(true);
    showWindow(win);
    expect(calls).toEqual(['restore', 'show', 'focus']);
  });

  it('shows and focuses a window that is not minimized', () => {
    const { win, calls } = fakeWindow(false);
    showWindow(win);
    expect(calls).toEqual(['show', 'focus']);
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
