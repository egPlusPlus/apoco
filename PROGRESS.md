# Progress

## Now

20 of 38 features merged: the db, app shell, key setup and checks, tutor chat with streaming, Markdown and image attachments, Settings, the notes folder and passage splitting, the extractor agent (not wired in yet), Builder mode with locked prompt versions, and voice (whisper transcription, hold to talk). No real Claude key has been used; everything runs against fakes.

## In flight

Nothing. Grind paused on 2026-12-10 for the owner's plugin update.

## Tried and failed

- @electron/rebuild for better-sqlite3: not needed; v13 ships N-API prebuilds that load in both Node and Electron.
- Chromium's `--use-file-for-fake-audio-capture` doesn't work in voice e2e: the sandboxed audio service can't read the file and `app.enableSandbox()` overrides `--no-sandbox`. Voice e2e swaps getUserMedia for a WebAudio stream instead.
- Electron's nativeImage returns an empty image for WebP and GIF; chat-05 uses sharp in main.

## Lessons

- Hold-to-release controls must not rely on pointer capture alone: the button can move away from the pointer (a new message lands) and the release is lost. Listen for pointerup/pointercancel on the window.
- Every image in history was re-sent each turn; requests must be bounded (chat-05 replays the 3 newest images within 15 MB base64).

## Next

notes-02c (wire the extractor into the notes pass), then chat-03/04/07/08, notes-03/04, course-_, review-_, voice-03. Open medium bug: bug-010.
