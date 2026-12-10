import type { IpcMainInvokeEvent } from 'electron';
import {
  channels,
  VoicePickRequestSchema,
  VoicePickResultSchema,
  VoiceStatusSchema,
  type VoiceKind,
  type VoicePickResult,
  type VoiceStatus,
} from '../../shared/ipc.js';
import { isAppSender } from '../ipcSender.js';

/** ipcMain's handle(), passed in so this file never imports ipcMain itself. */
export interface InvokeRegistrar {
  handle(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ): void;
}

export interface VoiceModelStore {
  status(): VoiceStatus;
  add(kind: VoiceKind, path: string): Promise<VoicePickResult>;
}

export interface VoiceIpcDeps {
  readonly models: VoiceModelStore;
  /** Shows main's native open dialog; undefined when it is closed without a choice. */
  readonly pickFile: (kind: VoiceKind, event: IpcMainInvokeEvent) => Promise<string | undefined>;
}

function assertFromApp(event: IpcMainInvokeEvent): void {
  if (!isAppSender(event.senderFrame?.url)) throw new Error('unknown sender');
}

/**
 * voice:status and voice:model:pick. The window only names a kind; the path comes from main's
 * own file dialog, so the window can't make main read an arbitrary file.
 */
export function registerVoiceIpc(ipc: InvokeRegistrar, deps: VoiceIpcDeps): void {
  ipc.handle(channels.voiceStatus, (event) => {
    assertFromApp(event);
    return VoiceStatusSchema.parse(deps.models.status());
  });
  ipc.handle(channels.voicePick, async (event, payload) => {
    assertFromApp(event);
    const request = VoicePickRequestSchema.safeParse(payload);
    if (!request.success) return VoicePickResultSchema.parse({ ok: false, error: 'malformed' });
    const path = await deps.pickFile(request.data.kind, event);
    if (path === undefined) return VoicePickResultSchema.parse({ ok: false, error: 'canceled' });
    return VoicePickResultSchema.parse(await deps.models.add(request.data.kind, path));
  });
}
