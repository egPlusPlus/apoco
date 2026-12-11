# Progress

## Now

23 of 40 features merged, now including the router (chat-03), the extraction runner (notes-02c) and record-and-replay test fixtures (test-01). No real Claude key has been used; everything runs against fakes.

## In flight

Grind 2026-12-11 (eStack 2.4.0, --figure-it-out): ipc-01→04 and css-01→03 first, then the normal order. Owner approved merging the ipc PRs after a clean review and green CI for this run.

- ipc-01 merged (#37), ipc-02 merged (#38), ipc-03 merged (#39), ipc-04 merged (#42); ipc-05 (owner-approved follow-up: split ipc-01 pin per feature): session build-ipc-05
- css-01: builder session [build css-01](local_11a30d48-d95f-4665-afb6-d91a477c2c57)
- bug-025 fixed (#35); AGENTS.md skills+models and docker deny merged (#34)

## Decided while you were away

- ipc-02: feature modules are found by a generated, git-ignored registry (src/generated/), and the preload is bundled by esbuild from that list; the glob approach broke next build and vitest (#38).

## Hotspots

src/shared/ipc.ts, src/main/preload.ts, src/main/main.ts, tests/unit/ipcHandlers.test.ts (every IPC feature appends to them; ipc-02..04 remove this). Note for ipc-04: tests/unit/preloadSurface.test.ts (ipc-01's pin) lists every method, so each new feature edits it too. renderer/app/globals.css (css-02/03).

## Tried and failed

- @electron/rebuild for better-sqlite3: not needed; v13 ships N-API prebuilds that load in both Node and Electron.
- Chromium's `--use-file-for-fake-audio-capture` doesn't work in voice e2e: the sandboxed audio service can't read the file and `app.enableSandbox()` overrides `--no-sandbox`. Voice e2e swaps getUserMedia for a WebAudio stream instead.
- Electron's nativeImage returns an empty image for WebP and GIF; chat-05 uses sharp in main.

## Lessons

- Hold-to-release controls must not rely on pointer capture alone: the button can move away from the pointer (a new message lands) and the release is lost. Listen for pointerup/pointercancel on the window.
- Every image in history was re-sent each turn; requests must be bounded (chat-05 replays the 3 newest images within 15 MB base64).

## Next

ipc-04 merged 2026-12-11: IPC features are self-registering modules (pause lifted). Until ipc-05 merges, a feature adding a window.apoco method still edits tests/unit/preloadSurface.test.ts.

dev-01, bug-013, bug-011 (flaky, high), bug-022 (bounded Claude calls, high), then chat-04, chat-07, chat-08, notes-03/04, course-_, review-_, voice-03. Open medium bug: bug-010.
