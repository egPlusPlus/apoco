# Apoco

A Mac app (Electron + Next.js static export) that tutors you Socratically on your own notes, using Claude; local-first, for one learner.

## Commands

- Start: `scripts/start` Restart: `scripts/restart [--all]`
- New worktree: `scripts/setup-worktree` (installs from the local npm cache)
- All checks: `scripts/check` (before a PR; CI runs it) While working: `scripts/check --changed` (only what changed since origin/main) Trace check: `scripts/check-trace` E2E: `scripts/e2e-linux [playwright args]` (builds inside a Linux container; never run `npx playwright test` on the host, its windows take the owner's focus)

## Rules code can't enforce

- Never push to `main`, even with admin bypass: every change, including `chore: status` commits (this overrides any skill that says to commit them to main), goes on a branch with a PR.
- `architecture/` is the design to build; `prototype/` is reference only. Port its behavior with this project's types and tests; never copy its shortcuts (hard-coded data, regex-only key checks, missing errors).
- Risky (PRs wait for the owner's approval): the Claude API key path (storage, IPC, logs), notes and learning data (evidence, migrations), anything that spends API tokens, Electron security settings (sandbox, CSP, IPC surface).
- Tests never call the real Claude API or use a real key: inject a fake client. A real key costs the owner money and must never reach a test, log or fixture.
- Recordings (`tests/fixtures/recordings/`) are made only by the owner in record mode (`APOCO_RECORD`, docs/recording.md) and never contain the key; agents and CI never run record mode.
- A Claude call's max_tokens and input cap (CallInput requires both; the client refuses input over the cap) are named constants with a test pinning their literal values, so a change to what a call may spend is deliberate.
- Spans and logs hold sizes, durations and ids, never prompts, replies, transcripts or note text (privacy; the exporter truncates as a backstop, not a license).

## Builder skills

- `estack:typescript`: `**/*.ts`, `**/*.tsx`

## Models

- builder: opus medium
- reviewer: opus medium
- tests: opus medium
- pieces: sonnet medium
- research: sonnet low
