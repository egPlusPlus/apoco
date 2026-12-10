import type { Tracer } from '@opentelemetry/api';
import { externalHref } from '../shared/links.js';
import { inSpan } from './telemetry/tracing.js';

export interface ExternalLinkDeps {
  /** Opens the address in the default browser (shell.openExternal). */
  readonly open: (url: string) => Promise<void>;
  /** Undefined until telemetry has started. */
  readonly tracer: () => Tracer | undefined;
}

/**
 * A page asked for a new window (a link with target=_blank, window.open). The app never opens
 * one: the decision is always deny. A web link (externalHref) goes to the default browser
 * instead; anything else is dropped. `done` settles when that is over and never rejects.
 * The span holds the scheme and the outcome, never the address.
 */
export function openWindowRequest(
  url: string,
  deps: ExternalLinkDeps,
): { decision: { action: 'deny' }; done: Promise<void> } {
  const href = externalHref(url);
  const open = async (): Promise<void> => {
    if (href !== undefined) await deps.open(href);
  };
  const tracer = deps.tracer();
  const attributes: Record<string, string | boolean> =
    href === undefined
      ? { 'link.allowed': false }
      : { 'link.allowed': true, 'link.scheme': new URL(href).protocol.slice(0, -1) };
  const run =
    tracer === undefined ? open() : inSpan(tracer, 'link.open_external', open, attributes);
  return { decision: { action: 'deny' }, done: run.catch(() => undefined) };
}
