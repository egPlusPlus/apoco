# Progress

## Now

23 of 40 features merged, now including the router (chat-03), the extraction runner (notes-02c) and record-and-replay test fixtures (test-01). No real Claude key has been used; everything runs against fakes.

## In flight

Grind resumed 2026-12-10 on eStack 1.4.0: dev-01 (faster checks) and the flaky-test bugs first, then bug-022, then chat-04.

## Tried and failed

- @electron/rebuild for better-sqlite3: not needed; v13 ships N-API prebuilds that load in both Node and Electron.
- Chromium's `--use-file-for-fake-audio-capture` doesn't work in voice e2e: the sandboxed audio service can't read the file and `app.enableSandbox()` overrides `--no-sandbox`. Voice e2e swaps getUserMedia for a WebAudio stream instead.
- Electron's nativeImage returns an empty image for WebP and GIF; chat-05 uses sharp in main.

## Lessons

- Hold-to-release controls must not rely on pointer capture alone: the button can move away from the pointer (a new message lands) and the release is lost. Listen for pointerup/pointercancel on the window.
- Every image in history was re-sent each turn; requests must be bounded (chat-05 replays the 3 newest images within 15 MB base64).

## Next

Paused (owner, 2026-12-10): no new feature that adds an IPC channel starts until ipc-04 merges; ipc-01→04 make IPC features register themselves so the four hotspot files stop conflicting.

dev-01, bug-013, bug-011 (flaky, high), bug-022 (bounded Claude calls, high), then chat-04, chat-07, chat-08, notes-03/04, course-_, review-_, voice-03. Open medium bug: bug-010.
