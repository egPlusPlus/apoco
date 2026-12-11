# Recording a session for replay tests

Tests never call Claude (AGENTS.md). To test against real replies, the owner records one real
session once, and tests replay it. **Only the owner records**, with their own key; agents and CI
never run record mode, and a recording never contains the key.

## Record

```bash
scripts/record-session tests/fixtures/recordings/<name>
```

This builds the app and opens it with `APOCO_ENV=dev`, a fresh temporary data folder (deleted when the script exits) and
`APOCO_RECORD=<that folder>` (absolute; it must be empty or not exist). Record mode is honoured
only in an unpackaged app with `APOCO_ENV=dev` set explicitly (the default doesn't count), and writes nowhere but that folder.

1. Enter your key in the new profile (it is a fresh one, so none of your notes are there).
2. Use a **made-up sample note** and made-up answers: everything you send is saved.
3. Do the session you want tests to replay, then quit the app.

Each Claude call becomes one file, `NNNN-<agent>.json`: the agent, the request body, the reply's
status and content type, and the raw reply (SSE events for a stream). Request headers are never
written. A call whose file would contain `sk-ant-` or your key is not written, including a key
written with `\u` or `%` escapes, split across streamed deltas, blocks or messages (or between the
request and the reply), or in base64 (an image, a `data:` URL, a run inside a sentence); `ABORTED.txt`
appears instead and nothing after it is recorded. Record again in a new folder. SDK retries are off
while recording, so a failed call is recorded as the failure.

## Check before committing

- No `ABORTED.txt` in the folder, and `grep -r sk-ant- <folder>` finds nothing.
- Read every file: only the sample note and your made-up answers, nothing personal.

## Replay in tests

- Unit: `replayTransport(loadRecording(dir))` from `src/main/claude/recording.ts` gives a `fetch`
  for `ClaudeClient` (see `tests/unit/replayFixture.test.ts`).
- E2E: launch with `APOCO_ENV=ci` and `APOCO_TEST_REPLAY=<absolute folder>` (unpackaged only; see
  `tests/e2e/replay.spec.ts`).

Each request takes the next recorded call for its agent and must match it, path and body, or it
fails with `recording is stale: <agent> request differs at <path>` (in the e2e, in main.log, which
also logs each served call with the calls left). No
request field is ignored today: requests carry no ids or times (see `IGNORED_REQUEST_FIELDS`).
A stale recording means a prompt or request shape changed: record again. The hand-made
`ask-cache-aside` recording was made with record mode against a fake upstream; remake it the same
way if it goes stale.
