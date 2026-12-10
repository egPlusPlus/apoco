// Preloaded into the app's main process by the key e2e tests (`-r`, after Playwright's loader).
// Playwright's Electron loader appends --password-store=basic, which on Linux makes safeStorage
// use the 'basic_text' backend that Apoco refuses. Removing that one switch lets Chromium pick
// the desktop's keyring, as it does when a person launches the app. On macOS the switch is unused.
'use strict';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- `-r` preloads must be CommonJS
require('electron').app.commandLine.removeSwitch('password-store');
