import { contextBridge, ipcRenderer } from 'electron';
import type { ApocoBridge } from '../shared/ipc.js';
import { ipcPreloads } from '../generated/ipcPreloads.js';

// Bundled into one file (scripts/build-preload.mjs), since a sandboxed preload can only require
// 'electron'. What it bundles imports only types from src/shared, so channel names are
// type-checked, not imported, and no package (zod, say) ends up in the preload.

// window.apoco is every feature module's part (exported as ipcPreload, found by
// scripts/ipc-registry.mjs); the type makes sure each method a feature declares is there.
const bridge: ApocoBridge = ipcPreloads(ipcRenderer);

contextBridge.exposeInMainWorld('apoco', bridge);
