import { perApp } from '../features.js';

/**
 * Which version of each session's draft main last wrote itself (key-04: a 401 puts the unsent
 * message back as the draft). A window's draft save names the revision it was typed against;
 * one typed against an earlier revision is superseded, so a save that was in flight when main
 * restored the draft can't overwrite it. The window learns the new revision from turn:error
 * (or query:session) and saves its merged text against it.
 *
 * In memory only: every revision starts at 0 when the app starts, as every window does.
 */
export class DraftRevisions {
  private readonly bySession = new Map<string, number>();

  current(sessionId: string): number {
    return this.bySession.get(sessionId) ?? 0;
  }

  /** main has just rewritten this session's draft. Returns the new revision. */
  bump(sessionId: string): number {
    const next = this.current(sessionId) + 1;
    this.bySession.set(sessionId, next);
    return next;
  }

  /** A save typed against `rev` (0 when the window names none) came too late. */
  superseded(sessionId: string, rev: number | undefined): boolean {
    return (rev ?? 0) < this.current(sessionId);
  }
}

/** The app's one DraftRevisions, shared by the sessions and turns features. */
export const appDrafts = perApp(() => new DraftRevisions());
