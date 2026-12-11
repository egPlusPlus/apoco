import type { Span, Tracer } from '@opentelemetry/api';
import { sep } from 'node:path';
import { ulid } from 'ulid';
import { z } from 'zod';
import type { ClaudeClient } from '../claude/claudeClient.js';
import type { ClaudeError } from '../claude/errors.js';
import type { Db } from '../db/db.js';
import type { Logger } from '../log/logger.js';
import type { NoteFailure } from '../../shared/notesIpc.js';
import { inSpan } from '../telemetry/tracing.js';
import { storeExtraction } from './extractionStore.js';
import {
  extractConcepts,
  extractorPrompt,
  type ExtractionBudget,
  type ExtractionFailure,
} from './extractor.js';
import { readNote } from './noteFiles.js';
import { splitNote } from './passageSplit.js';

/** Extraction spends tokens: a queued hash is sent at most this many times. */
export const MAX_TRIES = 2;

/** How long after a failed try the next may start. */
export const RETRY_MS = 10 * 60_000;

/**
 * When Anthropic can't be reached, is busy, rate-limits, or refuses the account (403, or a 400
 * such as billing_error, which every note would get alike), the pass
 * pauses without using a try (owner decision): first for PAUSE_MS (or as long as a 429's
 * retry-after asks), then twice as long each time in a row, up to MAX_PAUSE_MS. So while that
 * lasts at most one request goes out per pause, and any reply from the model ends the run.
 */
export const PAUSE_MS = 60_000;
export const MAX_PAUSE_MS = 30 * 60_000;

/** The longest a 429's retry-after is honoured: a longer one would stall extraction for days. */
export const MAX_RETRY_AFTER_MS = 60 * 60_000;

/**
 * Bigger notes aren't read: well past what EXTRACTION_BUDGET lets one note send (16 batches of
 * 48K characters), so such a note would be refused as too_large anyway.
 */
export const MAX_NOTE_BYTES = 4 * 1024 * 1024;

export interface ExtractionRunnerDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  readonly log: Pick<Logger, 'warn'>;
  /** The Claude client for the saved key; undefined while there is no usable key. */
  readonly client: () => Promise<Pick<ClaudeClient, 'structured'> | undefined>;
  /** The notes folder (a real path): only queued notes inside it are read. */
  readonly folder: () => string | undefined;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly retryMs?: number;
  readonly pauseMs?: number;
  readonly maxPauseMs?: number;
  readonly maxNoteBytes?: number;
  readonly budget?: Partial<ExtractionBudget>;
}

const Due = z.object({
  source_id: z.string(),
  path: z.string(),
  sha256: z.string(),
  tries: z.number(),
});
type Due = z.infer<typeof Due>;

/**
 * What one note's turn came to:
 * - extracted: written, queue row gone
 * - failed: a try counted; the row waits for its retry (or is given up on)
 * - skipped: nothing sent and nothing counted (unreadable, changed since queued, stale result)
 * - stop: the pass ends here, nothing counted (aborted, or the key was rejected)
 * - pause: the pass ends and the next waits, nothing counted (Anthropic unreachable, busy or
 *   rate-limiting, or the account can't make the request: a 403)
 * - suspect: a 400, nothing counted yet. It may be the account's (billing_error) or this note's;
 *   the pass tries the next note to tell which
 */
type Outcome = 'extracted' | 'failed' | 'skipped' | 'stop' | 'pause' | 'suspect';

/**
 * Extracts the notes waiting in extraction_queue, one at a time, oldest first, while a key
 * exists. Each note is read (and checked to still have the queued hash), split into passages,
 * sent to the extractor with the prompt current at that moment, and written in one transaction
 * with its queue-row delete (extractionStore.ts). A failure never loses the queue row. A failure
 * of the note's own (a reply that is cut off, refused, not the JSON asked for; a note too large;
 * a result that can't be saved)
 * counts a try: a hash is tried at most MAX_TRIES times, RETRY_MS apart, then given up on with
 * its reason until its bytes change. Being offline, busy or rate-limited pauses the pass instead
 * (PAUSE_MS…MAX_PAUSE_MS) without using a try. PDFs stay queued.
 *
 * kick() starts a pass (or one more after the running one); stop() aborts the call in flight
 * and ends the pass without counting a try (the key was removed); close() also refuses any
 * later pass (quitting).
 */
export class ExtractionRunner {
  private running: Promise<void> | undefined;
  private again = false;
  private closed = false;
  private controller: AbortController | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** No pass sends anything before this (unix ms). */
  private pausedUntil = 0;
  /** The last pause; 0 once a reply came back. */
  private lastPause = 0;
  /** What caused the pause: only the account's ends when a key is saved. */
  private pauseKind: 'service' | 'account' = 'service';
  /** Replies from the model so far: tells whether a later note's request got through. */
  private replies = 0;
  /** source:hash pairs whose 400 was shown to be the note's own (another note got through). */
  private readonly rejectedNotes = new Set<string>();

  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly retryMs: number;
  private readonly pauseMs: number;
  private readonly maxPauseMs: number;
  private readonly maxNoteBytes: number;

  constructor(private readonly deps: ExtractionRunnerDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => ulid());
    this.retryMs = deps.retryMs ?? RETRY_MS;
    this.pauseMs = deps.pauseMs ?? PAUSE_MS;
    this.maxPauseMs = deps.maxPauseMs ?? MAX_PAUSE_MS;
    this.maxNoteBytes = deps.maxNoteBytes ?? MAX_NOTE_BYTES;
  }

  kick(): void {
    if (this.closed) return;
    if (this.running !== undefined) {
      this.again = true;
      return;
    }
    this.running = (async () => {
      do await this.pass();
      while (this.takeAgain());
    })()
      .catch((error: unknown) => {
        this.deps.log.warn('notes.extraction_failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      })
      .finally(() => {
        this.running = undefined;
      });
  }

  /** Resolves once no pass is running. */
  async idle(): Promise<void> {
    while (this.running !== undefined) await this.running;
  }

  /**
   * A key was saved (or found invalid). A pause the account caused (403, 400) ends, since the
   * account may be fixed now; one for being offline, busy or rate-limited stays.
   */
  keySaved(): void {
    if (this.pauseKind === 'account') {
      this.pausedUntil = 0;
      this.lastPause = 0;
      this.pauseKind = 'service';
    }
    this.kick();
  }

  /** Aborts the call in flight and ends the pass; the note stays queued with no try counted. */
  stop(): void {
    this.again = false;
    this.controller?.abort();
  }

  /** stop(), and no pass starts after this. */
  close(): void {
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.stop();
  }

  private isClosed(): boolean {
    return this.closed;
  }

  private takeAgain(): boolean {
    const again = this.again && !this.closed;
    this.again = false;
    return again;
  }

  private async pass(): Promise<void> {
    const folder = this.deps.folder();
    if (folder === undefined || this.closed) return;
    if (this.now() < this.pausedUntil) {
      this.scheduleWake();
      return;
    }
    // No key: nothing to do. (Each note gets the client afresh below.)
    if ((await this.deps.client()) === undefined || this.isClosed()) return;
    const controller = new AbortController();
    this.controller = controller;
    try {
      await inSpan(this.deps.tracer, 'notes.extraction_pass', async (span) => {
        const due = this.due(folder);
        const counts = { extracted: 0, failed: 0, skipped: 0 };
        let outcome = 'done';
        /** A note that got a 400: the account's problem unless another note gets through. */
        let suspect: Due | undefined;
        for (const row of due) {
          if (controller.signal.aborted) {
            outcome = 'stopped';
            break;
          }
          // The folder may have changed since the pass began: its notes aren't this pass's.
          if (this.deps.folder() !== folder) {
            outcome = 'folder_changed';
            break;
          }
          // The client for the key saved now, so a key replaced mid-pass is used from the next
          // note on (ClientHolder.reset), and a key removed sends nothing more.
          const client = await this.deps.client();
          // (An abort while it loaded is caught by extractConcepts before any call.)
          if (client === undefined) {
            outcome = 'stopped';
            break;
          }
          const replies = this.replies;
          const result = await this.extractOne(client, folder, row, controller.signal);
          if (suspect !== undefined && this.replies > replies) {
            // This note's request got through, so the earlier 400 was that note's own.
            this.rejectedNotes.add(noteKey(suspect));
            this.countTry(suspect, 'rejected');
            counts.failed++;
            suspect = undefined;
          }
          if (result === 'suspect') {
            if (suspect === undefined) {
              suspect = row;
              continue;
            }
            // Two notes in a row: the account's problem. Neither uses a try.
            this.pause(undefined, 'account');
            suspect = undefined;
            outcome = 'paused';
            break;
          }
          if (result === 'stop' || result === 'pause') {
            outcome = result === 'stop' ? 'stopped' : 'paused';
            break;
          }
          // eslint-disable-next-line security/detect-object-injection -- a closed union
          counts[result]++;
        }
        // A 400 and no other note to compare: assume the account, and use no try.
        if (suspect !== undefined && outcome === 'done') {
          this.pause(undefined, 'account');
          outcome = 'paused';
        }
        span.setAttributes({
          'notes.due': due.length,
          'notes.extracted': counts.extracted,
          'notes.failed': counts.failed,
          'notes.skipped': counts.skipped,
          'notes.outcome': outcome,
        });
      });
    } finally {
      if (this.controller === controller) this.controller = undefined;
    }
    this.scheduleWake();
  }

  /** Queued notes (not PDFs) in the folder, not given up on, whose backoff is over. */
  private due(folder: string): Due[] {
    return z
      .array(Due)
      .parse(
        this.deps.db
          .prepare(
            `SELECT q.source_id, s.path, q.sha256, q.tries
             FROM extraction_queue q JOIN sources s ON s.id = q.source_id
             WHERE s.kind = 'note' AND s.path IS NOT NULL AND q.tries < ?
               AND (q.retry_at IS NULL OR q.retry_at <= ?)
             ORDER BY q.queued_at, q.source_id`,
          )
          .all(MAX_TRIES, this.now()),
      )
      .filter((row) => row.path.startsWith(folder + sep));
  }

  /** Wakes a pass when the pause, or else the earliest retry backoff, is up. */
  private scheduleWake(): void {
    if (this.closed) return;
    const next = z.object({ at: z.number().nullable() }).parse(
      this.deps.db
        .prepare(
          `SELECT min(q.retry_at) AS at FROM extraction_queue q JOIN sources s ON s.id = q.source_id
             WHERE s.kind = 'note' AND q.tries < ? AND q.retry_at IS NOT NULL`,
        )
        .get(MAX_TRIES),
    ).at;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const paused = this.pausedUntil > this.now() ? this.pausedUntil : undefined;
    const at = paused ?? next;
    if (at === null) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.kick();
      },
      Math.max(0, at - this.now()),
    );
    this.timer.unref();
  }

  private extractOne(
    client: Pick<ClaudeClient, 'structured'>,
    folder: string,
    row: Due,
    signal: AbortSignal,
  ): Promise<Outcome> {
    const attempt = row.tries + 1;
    return inSpan(
      this.deps.tracer,
      'notes.extract_note',
      async (span) => {
        const read = await readNote(folder, row.path, this.maxNoteBytes);
        if (!read.ok) {
          span.setAttribute('note.outcome', `read_${read.reason}`);
          // Too big to ever be extracted: given up on for this hash without a call.
          if (read.reason === 'too-large') {
            this.giveUp(row, 'too-large');
            return 'failed';
          }
          return 'skipped';
        }
        // Changed since it was queued: the library's next pass queues the new hash.
        if (read.sha256 !== row.sha256) {
          span.setAttribute('note.outcome', 'changed');
          return 'skipped';
        }
        const passages = splitNote(new TextDecoder('utf-8').decode(read.bytes));
        const sent = passages.map((p) => ({ id: this.newId(), heading: p.heading, text: p.text }));
        const passageIds = sent.map((p) => p.id);
        span.setAttribute('note.passages', passages.length);
        let concepts: Parameters<typeof storeExtraction>[1]['concepts'] = [];
        if (passages.length > 0) {
          if (signal.aborted) {
            span.setAttribute('note.outcome', 'aborted');
            return 'stop';
          }
          const result = await extractConcepts(
            { client, tracer: this.deps.tracer, prompt: extractorPrompt(this.deps.db) },
            sent,
            { signal, ...(this.deps.budget === undefined ? {} : { budget: this.deps.budget }) },
          );
          if (!result.ok) return this.failed(row, result.failure, span);
          concepts = result.concepts;
        }
        let stored;
        try {
          stored = storeExtraction(
            this.deps.db,
            { sourceId: row.source_id, sha256: row.sha256, passages, passageIds, concepts },
            { now: this.now(), newId: this.newId },
          );
        } catch (error: unknown) {
          this.deps.log.warn('notes.extraction_store_failed', {
            'source.id': row.source_id,
            error: error instanceof Error ? error.name : 'unknown',
          });
          span.setAttribute('note.outcome', 'store_failed');
          this.countTry(row, 'not-saved');
          return 'failed';
        }
        if (stored === 'stale') {
          span.setAttribute('note.outcome', 'stale');
          return 'skipped';
        }
        span.setAttributes({
          'note.outcome': 'ok',
          'claims.added': stored.claimsAdded,
          'claims.deleted': stored.claimsDeleted,
          'claims.dismissed': stored.claimsDismissed,
          'concepts.added': stored.conceptsAdded,
          'concepts.deleted': stored.conceptsDeleted,
        });
        if (passages.length > 0) this.replied();
        return 'extracted';
      },
      { 'source.id': row.source_id, 'note.try': attempt },
    );
  }

  private failed(row: Due, failure: ExtractionFailure, span: Span): Outcome {
    if (failure.kind === 'too_large') {
      span.setAttribute('note.outcome', `too_large_${failure.reason}`);
      this.giveUp(row, 'too-large');
      return 'failed';
    }
    if (failure.kind === 'unrecorded') {
      span.setAttribute('note.outcome', 'unrecorded');
      this.countTry(row, 'not-saved');
      return 'failed';
    }
    const error: ClaudeError = failure.error;
    span.setAttribute('note.outcome', error.kind);
    switch (error.kind) {
      case 'aborted':
      case 'auth':
        return 'stop';
      // Not this note's fault: Anthropic is unreachable or busy, or the account can't make the
      // request (403; a 400 such as billing_error). Every note would fail the same way.
      case 'connection':
      case 'overloaded':
        this.pause(undefined, 'service');
        return 'pause';
      case 'permission':
        this.pause(undefined, 'account');
        return 'pause';
      case 'rate_limit':
        this.pause(error.retryAfterSeconds, 'service');
        return 'pause';
      case 'invalid_request':
        // Shown before to be this note's own: a try, without asking another note again.
        if (this.rejectedNotes.has(noteKey(row))) return this.noteFailed(row, 'rejected');
        return 'suspect';
      case 'max_tokens':
      case 'context_window':
      case 'input_too_large':
        return this.noteFailed(row, 'cut-off');
      case 'refusal':
        return this.noteFailed(row, 'refused');
      case 'parse':
      case 'unexpected_stop':
      case 'invalid_limits':
      case 'unknown':
        return this.noteFailed(row, 'unusable-reply');
    }
  }

  /** A failure of this note's: Anthropic answered, so any pause run ends, and a try is used. */
  private noteFailed(row: Due, reason: NoteFailure): Outcome {
    this.replied();
    this.countTry(row, reason);
    return 'failed';
  }

  private replied(): void {
    this.lastPause = 0;
    this.replies++;
  }

  /**
   * Nothing is sent before the pause is up; each pause in a row doubles, up to the cap, and a
   * retry-after is honoured up to MAX_RETRY_AFTER_MS.
   */
  private pause(retryAfterSeconds: number | undefined, kind: 'service' | 'account'): void {
    const next =
      this.lastPause === 0 ? this.pauseMs : Math.min(this.lastPause * 2, this.maxPauseMs);
    this.lastPause = next;
    this.pauseKind = kind;
    const retryAfter = Math.min((retryAfterSeconds ?? 0) * 1000, MAX_RETRY_AFTER_MS);
    this.pausedUntil = this.now() + Math.max(next, retryAfter);
  }

  /**
   * One more try spent on this hash: the next waits RETRY_MS, or, if that was the last, the
   * hash is given up on with this reason.
   */
  private countTry(row: Due, reason: NoteFailure): void {
    const tries = row.tries + 1;
    const last = tries >= MAX_TRIES;
    this.deps.db
      .prepare(
        `UPDATE extraction_queue SET tries = ?, retry_at = ?, failure = ?
         WHERE source_id = ? AND sha256 = ?`,
      )
      .run(
        tries,
        last ? null : this.now() + this.retryMs,
        last ? reason : null,
        row.source_id,
        row.sha256,
      );
  }

  private giveUp(row: Due, reason: NoteFailure): void {
    this.deps.db
      .prepare(
        `UPDATE extraction_queue SET tries = ?, retry_at = NULL, failure = ?
         WHERE source_id = ? AND sha256 = ?`,
      )
      .run(MAX_TRIES, reason, row.source_id, row.sha256);
  }
}

/** A note's current bytes, as the 400 probe remembers them. */
function noteKey(row: Due): string {
  return `${row.source_id}:${row.sha256}`;
}
