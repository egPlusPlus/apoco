import type { Span, Tracer } from '@opentelemetry/api';
import type { z } from 'zod';
import type { InvokeChannel, SyncChannel } from '../shared/ipc.js';
import { isAppSender } from './ipcSender.js';
import { inSpan } from './telemetry/tracing.js';

/** The part of an IPC event the guard reads. Electron's IpcMainInvokeEvent fits. */
export interface IpcSenderEvent {
  readonly senderFrame?: { readonly url: string } | null;
  /** The sending window's webContents; its id says which window asked. */
  readonly sender?: { readonly id: number };
}
/** An IpcMainEvent from sendSync: the reply is the first value assigned to returnValue. */
export interface IpcSyncEvent extends IpcSenderEvent {
  returnValue: unknown;
}
export type IpcListener = (event: IpcSenderEvent, ...args: unknown[]) => Promise<unknown>;
export type IpcSyncListener = (event: IpcSyncEvent, ...args: unknown[]) => void;

/** The part of ipcMain the guard uses, so tests can register against a fake. */
export interface IpcLike {
  handle(channel: string, listener: IpcListener): void;
  on(channel: string, listener: IpcSyncListener): unknown;
}

export interface Spec<A extends unknown[], R> {
  /** The arguments, as a tuple: exactly these, no more. */
  readonly args: z.ZodType<A>;
  /** Parsed before it is sent, so nothing outside the contract crosses IPC. */
  readonly result: z.ZodType<R>;
  /** What to answer for bad arguments. Without it, bad arguments throw. */
  readonly refused?: R;
  /** Runs each call in a span of this name, with the channel as an attribute. */
  readonly trace?: { readonly tracer: Tracer; readonly span: string };
  run(span: Span | undefined, ...args: A): R | Promise<R>;
}

export interface SyncSpec<A extends unknown[], R> extends Spec<A, R> {
  /** The renderer is blocked until it gets an answer, so a sync channel always has one. */
  readonly refused: R;
  readonly trace: { readonly tracer: Tracer; readonly span: string };
  run(span: Span | undefined, ...args: A): R;
}

/** The sender and argument checks every channel shares. Errors carry no payload text. */
function accept<A extends unknown[]>(
  channel: string,
  args: z.ZodType<A>,
  event: IpcSenderEvent,
  raw: unknown[],
): { ok: true; args: A } | { ok: false } {
  if (!isAppSender(event.senderFrame?.url)) throw new Error('unknown sender');
  const parsed = args.safeParse(raw);
  return parsed.success ? { ok: true, args: parsed.data } : { ok: false };
}

function refuse<R>(channel: string, spec: Pick<Spec<unknown[], R>, 'refused' | 'result'>): R {
  if (spec.refused === undefined) throw new Error(`malformed payload on ${channel}`);
  return spec.result.parse(spec.refused);
}

/**
 * Registers one invoke channel: the sender must be the app's own window and the arguments
 * exactly the spec's tuple before run() is called, and the result is parsed before it crosses
 * IPC. Only registerIpc's modules call this (lint keeps ipcMain itself out of reach).
 */
export function guarded<A extends unknown[], R>(
  ipc: IpcLike,
  channel: InvokeChannel,
  spec: Spec<A, R>,
): void {
  register(ipc, channel, spec, (span, _event, args) => spec.run(span, ...args));
}

/** guarded(), with the asking window's webContents id passed to run() first. */
export function guardedFrom<A extends unknown[], R>(
  ipc: IpcLike,
  channel: InvokeChannel,
  spec: Omit<Spec<A, R>, 'run'> & {
    run(span: Span | undefined, window: number, ...args: A): R | Promise<R>;
  },
): void {
  register(ipc, channel, spec, (span, event, args) => {
    const window = event.sender?.id;
    if (window === undefined) throw new Error('unknown sender');
    return spec.run(span, window, ...args);
  });
}

function register<A extends unknown[], R>(
  ipc: IpcLike,
  channel: InvokeChannel,
  spec: Omit<Spec<A, R>, 'run'>,
  run: (span: Span | undefined, event: IpcSenderEvent, args: A) => R | Promise<R>,
): void {
  const call = async (span: Span | undefined, event: IpcSenderEvent, raw: unknown[]) => {
    const accepted = accept(channel, spec.args, event, raw);
    if (!accepted.ok) return refuse(channel, spec);
    return spec.result.parse(await run(span, event, accepted.args));
  };
  const { trace } = spec;
  ipc.handle(channel, (event, ...raw) =>
    trace === undefined
      ? call(undefined, event, raw)
      : inSpan(trace.tracer, trace.span, (span) => call(span, event, raw), {
          'ipc.channel': channel,
        }),
  );
}

/**
 * The sendSync form of guarded(): same checks, and it always answers, `refused` unless the
 * sender, the arguments and the work all check out. run() is synchronous, and inSpan calls its
 * callback before its first await, so the work is done before the listener returns.
 *
 * Electron sends the reply on the first assignment to returnValue, so it is assigned once,
 * after the work, never as an early default.
 */
export function guardedSync<A extends unknown[], R>(
  ipc: IpcLike,
  channel: SyncChannel,
  spec: SyncSpec<A, R>,
): void {
  ipc.on(channel, (event, ...raw) => {
    let reply = spec.refused;
    const work = (span: Span | undefined) => {
      const accepted = accept(channel, spec.args, event, raw);
      if (!accepted.ok) throw new Error(`malformed payload on ${channel}`);
      reply = spec.result.parse(spec.run(span, ...accepted.args));
    };
    inSpan(spec.trace.tracer, spec.trace.span, work, { 'ipc.channel': channel }).catch(
      () => undefined,
    );
    event.returnValue = reply;
  });
}
