import { SpanStatusCode, type Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import type { ClaudeClient } from '../claude/claudeClient.js';
import type { ClaudeError } from '../claude/errors.js';
import { currentPrompt } from '../claude/promptVersions.js';
import { MAX_PROMPT_UTF16 } from '../../shared/agentsIpc.js';
import type { Db } from '../db/db.js';

/** A current passage of the note, as the extractor needs it. */
export interface PassageForExtraction {
  readonly id: string;
  readonly heading: string;
  readonly text: string;
}

export interface ExtractedClaim {
  readonly text: string;
  readonly rubric: string;
  /** Real passage ids, each once, in the order cited. Never empty. */
  readonly passageIds: readonly string[];
  /** The agent_runs row of the call that made it (claims.agent_run_id). */
  readonly runId: string;
}

export interface ExtractedConcept {
  /** normaliseConceptName(name): how concepts are matched, here and in the database. */
  readonly key: string;
  readonly name: string;
  readonly summary: string;
  /** Never empty. */
  readonly claims: readonly ExtractedClaim[];
}

export interface ExtractionCounts {
  readonly passages: number;
  readonly batches: number;
  readonly concepts: number;
  readonly claims: number;
  readonly droppedConcepts: number;
  readonly droppedClaims: number;
  readonly droppedRefs: number;
}

export type ExtractionFailure =
  | { readonly kind: 'claude'; readonly error: ClaudeError }
  /** A call whose agent_runs row couldn't be written. */
  | { readonly kind: 'unrecorded' }
  /**
   * Refused before any call: one passage is bigger than a batch ('passage', batches 0), or
   * the note needs more calls than maxBatches ('batches').
   */
  | {
      readonly kind: 'too_large';
      readonly reason: 'passage' | 'batches';
      readonly batches: number;
    };

/** All or nothing: a failed batch discards what earlier batches returned. runIds: every call. */
export type ExtractionResult =
  | {
      readonly ok: true;
      readonly concepts: readonly ExtractedConcept[];
      readonly runIds: readonly string[];
      readonly counts: ExtractionCounts;
    }
  | { readonly ok: false; readonly failure: ExtractionFailure; readonly runIds: readonly string[] };

export interface ExtractionBudget {
  /** Most characters of passage JSON one request carries (about a quarter as many tokens). */
  readonly batchChars: number;
  /** Most requests one note may take; a bigger note is refused before any is made. */
  readonly maxBatches: number;
}

/** ~12K input tokens a call; 16 calls covers a note of roughly 750 KB. */
export const EXTRACTION_BUDGET: ExtractionBudget = { batchChars: 48_000, maxBatches: 16 };

/**
 * The reply's cap, thinking included. A 48K-character batch is about 12K input tokens; its
 * concepts, claims and rubrics come to well under half that as JSON, which leaves room for
 * adaptive thinking at high effort. A reply cut off here is a max_tokens failure (no partial
 * result); notes-02c tries a hash at most twice.
 */
export const EXTRACTOR_MAX_TOKENS = 16_000;

/**
 * The input cap the client enforces for one batch (bug-022), as inputChars counts it: the
 * longest prompt the app saves, the batch's passage JSON (at most batchChars, as batch()
 * measures it) and room for the {"passages":…} wrapper. A batch batch() accepts always fits.
 */
export function extractorMaxInputChars(batchChars: number): number {
  return MAX_PROMPT_UTF16 + batchChars + 64;
}

/** Longest fields kept; a longer one is dropped as invalid rather than cut. */
const LIMITS = { name: 200, summary: 2_000, claim: 1_000, rubric: 2_000 } as const;

export interface Prompt {
  readonly version: number;
  readonly text: string;
}

/** The extractor's current system prompt (shipped or edited in Builder mode) and its version. */
export function extractorPrompt(db: Db): Prompt {
  return currentPrompt(db, 'extractor');
}

export interface ExtractorDeps {
  readonly client: Pick<ClaudeClient, 'structured'>;
  readonly tracer: Tracer;
  readonly prompt: Prompt;
}

/**
 * The reply's shape, sent as the structured output schema. Deliberately loose (plain strings):
 * the checks that matter (refs, empty or overlong fields) happen below, item by item.
 */
export const ExtractionReply = z.object({
  concepts: z.array(
    z.object({
      name: z.string(),
      summary: z.string(),
      claims: z.array(
        z.object({ text: z.string(), rubric: z.string(), passages: z.array(z.string()) }),
      ),
    }),
  ),
});
type Reply = z.infer<typeof ExtractionReply>;

/**
 * How concept names are matched: invisible (default-ignorable) code points removed, NFKC, lower
 * case, runs of spaces, hyphens and underscores as one space. Locale-specific case pairs (İ/ı,
 * ß/ss) are not folded, so those names can still arrive as two concepts.
 */
export function normaliseConceptName(name: string): string {
  return name
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_‐‑‒–—]+/gu, ' ')
    .trim();
}

/** Empty once invisible (default-ignorable) code points and surrounding space are gone. */
const blank = (text: string) =>
  text.replace(/\p{Default_Ignorable_Code_Point}/gu, '').trim() === '';

const claimKey = (text: string) =>
  text
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ');

/**
 * Asks the extractor for the concepts and claims in a note's passages. Passages go in batches
 * under budget.batchChars, each passage named only by a ref local to its batch (p1, p2…);
 * the reply's refs are mapped back to real ids, and anything else is dropped: unknown or
 * repeated refs, claims left without a citation or missing text or rubric, concepts without a
 * name or a claim. Concepts are merged across batches by normalised name. Writes nothing but
 * each call's agent_runs row; the caller stores the result.
 */
export function extractConcepts(
  deps: ExtractorDeps,
  passages: readonly PassageForExtraction[],
  options: { readonly budget?: Partial<ExtractionBudget>; readonly signal?: AbortSignal } = {},
): Promise<ExtractionResult> {
  const budget = { ...EXTRACTION_BUDGET, ...options.budget };
  return deps.tracer.startActiveSpan('notes.extract', async (span) => {
    try {
      const result = await run(deps, passages, budget, options.signal);
      if (result.ok) {
        const c = result.counts;
        span.setAttributes({
          'extract.passages': c.passages,
          'extract.batches': c.batches,
          'extract.concepts': c.concepts,
          'extract.claims': c.claims,
          'extract.dropped_concepts': c.droppedConcepts,
          'extract.dropped_claims': c.droppedClaims,
          'extract.dropped_refs': c.droppedRefs,
          'extract.outcome': 'ok',
          'prompt.version': deps.prompt.version,
        });
        span.setStatus({ code: SpanStatusCode.OK });
      } else {
        const outcome =
          result.failure.kind === 'claude' ? result.failure.error.kind : result.failure.kind;
        span.setAttributes({
          'extract.passages': passages.length,
          'extract.calls': result.runIds.length,
          'extract.outcome': outcome,
          'prompt.version': deps.prompt.version,
        });
        span.setStatus({ code: SpanStatusCode.ERROR, message: outcome });
      }
      return result;
    } catch (error: unknown) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.name : 'UnknownError',
      });
      throw error;
    } finally {
      span.end();
    }
  });
}

async function run(
  deps: ExtractorDeps,
  passages: readonly PassageForExtraction[],
  budget: ExtractionBudget,
  signal: AbortSignal | undefined,
): Promise<ExtractionResult> {
  const batches = batch(passages, budget.batchChars);
  if (batches === undefined)
    return { ok: false, failure: { kind: 'too_large', reason: 'passage', batches: 0 }, runIds: [] };
  if (batches.length > budget.maxBatches)
    return {
      ok: false,
      failure: { kind: 'too_large', reason: 'batches', batches: batches.length },
      runIds: [],
    };

  const merged = new Merger();
  const runIds: string[] = [];
  for (const items of batches) {
    // Checked here too: a call started on an aborted signal would still write a run row.
    if (signal?.aborted === true)
      return { ok: false, failure: { kind: 'claude', error: { kind: 'aborted' } }, runIds };
    const result = await deps.client.structured(
      { agent: 'extractor', promptVersion: deps.prompt.version },
      {
        system: deps.prompt.text,
        messages: [
          { role: 'user', content: JSON.stringify({ passages: items.map((i) => i.sent) }) },
        ],
        maxTokens: EXTRACTOR_MAX_TOKENS,
        maxInputChars: extractorMaxInputChars(budget.batchChars),
        ...(signal === undefined ? {} : { signal }),
      },
      ExtractionReply,
      { stream: true },
    );
    if (result.runId !== null) runIds.push(result.runId);
    if (!result.ok)
      return {
        ok: false,
        failure:
          result.error.kind === 'unrecorded'
            ? { kind: 'unrecorded' }
            : { kind: 'claude', error: result.error },
        runIds,
      };
    merged.add(result.value, new Map(items.map((i) => [i.sent.ref, i.id])), result.runId);
  }
  return { ok: true, ...merged.result(passages.length, batches.length), runIds };
}

interface Item {
  readonly id: string;
  readonly sent: { readonly ref: string; readonly heading: string; readonly text: string };
}

/**
 * Consecutive passages in groups whose JSON array stays within maxChars, refs restarting at p1
 * in every group. Undefined if a passage can't fit even alone.
 */
function batch(passages: readonly PassageForExtraction[], maxChars: number): Item[][] | undefined {
  const batches: Item[][] = [];
  let current: Item[] = [];
  let size = 2; // []
  for (const p of passages) {
    const make = (n: number): Item => ({
      id: p.id,
      sent: { ref: `p${String(n)}`, heading: p.heading, text: p.text },
    });
    let item = make(current.length + 1);
    const cost = JSON.stringify(item.sent).length + (current.length === 0 ? 0 : 1);
    if (current.length > 0 && size + cost > maxChars) {
      batches.push(current);
      current = [];
      size = 2;
      item = make(1);
    }
    size += JSON.stringify(item.sent).length + (current.length === 0 ? 0 : 1);
    if (size > maxChars) return undefined;
    current.push(item);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

interface MutableConcept {
  key: string;
  name: string;
  summary: string;
  claims: Map<string, { text: string; rubric: string; passageIds: string[]; runId: string }>;
}

/** Validates each batch's reply and merges it into the concepts so far. */
class Merger {
  private readonly concepts = new Map<string, MutableConcept>();
  private droppedConcepts = 0;
  private droppedClaims = 0;
  private droppedRefs = 0;

  add(reply: Reply, refs: ReadonlyMap<string, string>, runId: string): void {
    for (const c of reply.concepts) {
      const name = c.name.trim();
      const key = normaliseConceptName(name);
      const summary = c.summary.trim();
      if (
        key === '' ||
        name.length > LIMITS.name ||
        blank(summary) ||
        summary.length > LIMITS.summary
      ) {
        this.droppedConcepts++;
        this.droppedClaims += c.claims.length;
        continue;
      }
      const claims: { text: string; rubric: string; passageIds: string[] }[] = [];
      for (const k of c.claims) {
        const passageIds = this.cite(k.passages, refs);
        const text = k.text.trim();
        const rubric = k.rubric.trim();
        if (
          passageIds.length === 0 ||
          blank(text) ||
          blank(rubric) ||
          text.length > LIMITS.claim ||
          rubric.length > LIMITS.rubric
        ) {
          this.droppedClaims++;
          continue;
        }
        claims.push({ text, rubric, passageIds });
      }
      if (claims.length === 0) {
        // Merged into a concept that already has claims, it adds nothing; alone, it is dropped.
        if (!this.concepts.has(key)) this.droppedConcepts++;
        continue;
      }
      let concept = this.concepts.get(key);
      if (concept === undefined) {
        concept = {
          key,
          name,
          summary,
          claims: new Map(),
        };
        this.concepts.set(key, concept);
      }
      for (const k of claims) {
        const existing = concept.claims.get(claimKey(k.text));
        if (existing === undefined) concept.claims.set(claimKey(k.text), { ...k, runId });
        else
          for (const id of k.passageIds)
            if (!existing.passageIds.includes(id)) existing.passageIds.push(id);
      }
    }
  }

  /** The real ids of a claim's refs: each known ref once; anything else counts as dropped. */
  private cite(refs: readonly string[], known: ReadonlyMap<string, string>): string[] {
    const ids: string[] = [];
    for (const ref of refs) {
      const id = known.get(ref.trim());
      if (id === undefined || ids.includes(id)) this.droppedRefs++;
      else ids.push(id);
    }
    return ids;
  }

  result(
    passages: number,
    batches: number,
  ): { concepts: ExtractedConcept[]; counts: ExtractionCounts } {
    const concepts = [...this.concepts.values()].map((c) => ({
      key: c.key,
      name: c.name,
      summary: c.summary,
      claims: [...c.claims.values()],
    }));
    return {
      concepts,
      counts: {
        passages,
        batches,
        concepts: concepts.length,
        claims: concepts.reduce((n, c) => n + c.claims.length, 0),
        droppedConcepts: this.droppedConcepts,
        droppedClaims: this.droppedClaims,
        droppedRefs: this.droppedRefs,
      },
    };
  }
}
