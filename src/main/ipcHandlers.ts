import { z } from 'zod';
import {
  channels,
  HealthReportSchema,
  KeyRemoveResultSchema,
  KeySetRequestSchema,
  KeySetResultSchema,
  KeyStatusSchema,
  KeyTestResultSchema,
  NoPayloadSchema,
  type HealthReport,
  type KeyRemoveResult,
  type KeySetResult,
  type KeyStatus,
  type KeyTestResult,
} from '../shared/ipc.js';
import { registerAttachmentIpc, type AttachmentIpcDeps } from './attachments/attachmentIpc.js';
import { registerAgentsIpc, type AgentsIpcDeps } from './claude/agentsIpc.js';
import { guarded, type IpcLike, type IpcListener, type IpcSyncListener } from './ipcGuard.js';
import type { Registered } from './ipcSurface.js';
import { registerNotesIpc, type NotesIpcDeps } from './notes/notesIpc.js';
import { registerSessionIpc, type SessionIpcDeps } from './sessions/sessionIpc.js';
import { registerTurnIpc, type TurnIpcDeps } from './sessions/turnIpc.js';
import { registerUsageIpc, type UsageIpcDeps } from './usage/usageIpc.js';
import { registerListenIpc, type ListenIpcDeps } from './voice/listenIpc.js';
import { registerVoiceIpc, type VoiceIpcDeps } from './voice/voiceIpc.js';

/** What the handlers call. KeyStore fits keys. */
export interface IpcDeps {
  health(): Promise<HealthReport>;
  readonly keys: {
    status(): Promise<KeyStatus>;
    save(text: string): Promise<KeySetResult>;
    test(): Promise<KeyTestResult>;
    remove(): Promise<KeyRemoveResult>;
  };
  readonly sessions: SessionIpcDeps;
  readonly voice: VoiceIpcDeps;
  readonly listen: ListenIpcDeps;
  readonly notes: NotesIpcDeps;
  readonly turns: TurnIpcDeps['turns'];
  readonly usage: UsageIpcDeps;
  readonly attachments: AttachmentIpcDeps;
  readonly agents: AgentsIpcDeps;
}

/** No arguments, or one undefined (what invoke(channel, undefined) sends). */
const NO_ARGS = z.tuple([NoPayloadSchema.optional()]);

/**
 * Registers every channel in the contract (src/shared/ipc.ts), each behind the guard in
 * ipcGuard.ts, and returns the exact functions it registered, for main's runtime check that
 * nothing replaced or joined them.
 */
export function registerIpc(target: IpcLike, deps: IpcDeps): Registered {
  const invoke = new Map<string, IpcListener>();
  const sync = new Map<string, IpcSyncListener>();
  const ipc: IpcLike = {
    handle(channel, listener) {
      invoke.set(channel, listener);
      target.handle(channel, listener);
    },
    on(channel, listener) {
      sync.set(channel, listener);
      return target.on(channel, listener);
    },
  };
  guarded(ipc, channels.health, {
    args: NO_ARGS,
    result: HealthReportSchema,
    run: () => deps.health(),
  });
  guarded(ipc, channels.keyStatus, {
    args: NO_ARGS,
    result: KeyStatusSchema,
    run: () => deps.keys.status(),
  });
  guarded(ipc, channels.keySet, {
    args: z.tuple([KeySetRequestSchema]),
    result: KeySetResultSchema,
    // key-01's contract: a payload that isn't one short string is answered as a malformed key.
    refused: { ok: false, error: 'malformed' },
    run: (_span, text) => deps.keys.save(text),
  });
  guarded(ipc, channels.keyTest, {
    args: NO_ARGS,
    result: KeyTestResultSchema,
    run: () => deps.keys.test(),
  });
  guarded(ipc, channels.keyRemove, {
    args: NO_ARGS,
    result: KeyRemoveResultSchema,
    run: () => deps.keys.remove(),
  });
  registerSessionIpc(ipc, deps.sessions);
  registerVoiceIpc(ipc, deps.voice);
  registerListenIpc(ipc, deps.listen);
  registerNotesIpc(ipc, deps.notes);
  registerTurnIpc(ipc, { ...deps.sessions, turns: deps.turns });
  registerUsageIpc(ipc, deps.usage);
  registerAttachmentIpc(ipc, deps.attachments);
  registerAgentsIpc(ipc, deps.agents);
  return { invoke, sync };
}
