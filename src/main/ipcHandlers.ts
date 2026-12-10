import type { z } from 'zod';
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
import { isAppSender } from './ipcSender.js';

/** The part of an invoke event the guard reads. Electron's IpcMainInvokeEvent fits. */
export interface InvokeEvent {
  readonly senderFrame: { readonly url: string } | null | undefined;
}

/** The part of ipcMain this module uses, so tests can register against a fake. */
export interface IpcLike {
  handle(channel: string, listener: (event: InvokeEvent, ...args: unknown[]) => unknown): void;
}

/** What the handlers call. KeyStore fits keys. */
export interface IpcDeps {
  health(): Promise<HealthReport>;
  readonly keys: {
    status(): Promise<KeyStatus>;
    save(text: string): Promise<KeySetResult>;
    test(): Promise<KeyTestResult>;
    remove(): Promise<KeyRemoveResult>;
  };
}

type Channel = (typeof channels)[keyof typeof channels];

interface Spec<P, R> {
  /** The one argument the channel takes; z.undefined() for none. */
  readonly payload: z.ZodType<P>;
  /** Parsed before it is sent, so nothing outside the contract crosses IPC. */
  readonly result: z.ZodType<R>;
  /** What to answer for a bad payload. Without it a bad payload throws. */
  readonly refused?: R;
  run(payload: P): R | Promise<R>;
}

/**
 * The only way a handler gets registered: the sender must be the app's own window, and the
 * arguments exactly one payload of the channel's shape, before run() is called. (Lint forbids
 * calling ipcMain.handle anywhere else.)
 */
function guarded<P, R>(ipc: IpcLike, channel: Channel, spec: Spec<P, R>): void {
  ipc.handle(channel, async (event, ...args) => {
    if (!isAppSender(event.senderFrame?.url)) throw new Error('unknown sender');
    const parsed = args.length <= 1 ? spec.payload.safeParse(args[0]) : undefined;
    if (!parsed?.success) {
      if (spec.refused === undefined) throw new Error(`unexpected payload on ${channel}`);
      return spec.result.parse(spec.refused);
    }
    return spec.result.parse(await spec.run(parsed.data));
  });
}

/**
 * Registers every channel in the contract (src/shared/ipc.ts), each behind the guard, and
 * returns the channels it registered, for main's runtime check of the IPC surface.
 */
export function registerIpc(target: IpcLike, deps: IpcDeps): readonly string[] {
  const registered: string[] = [];
  const ipc: IpcLike = {
    handle(channel, listener) {
      registered.push(channel);
      target.handle(channel, listener);
    },
  };
  guarded(ipc, channels.health, {
    payload: NoPayloadSchema,
    result: HealthReportSchema,
    run: () => deps.health(),
  });
  guarded(ipc, channels.keyStatus, {
    payload: NoPayloadSchema,
    result: KeyStatusSchema,
    run: () => deps.keys.status(),
  });
  guarded(ipc, channels.keySet, {
    payload: KeySetRequestSchema,
    result: KeySetResultSchema,
    // key-01's contract: a payload that isn't one short string is answered as a malformed key.
    refused: { ok: false, error: 'malformed' },
    run: (text) => deps.keys.save(text),
  });
  guarded(ipc, channels.keyTest, {
    payload: NoPayloadSchema,
    result: KeyTestResultSchema,
    run: () => deps.keys.test(),
  });
  guarded(ipc, channels.keyRemove, {
    payload: NoPayloadSchema,
    result: KeyRemoveResultSchema,
    run: () => deps.keys.remove(),
  });
  return registered;
}
