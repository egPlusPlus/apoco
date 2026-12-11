import type { Tracer } from '@opentelemetry/api';
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { ulid } from 'ulid';
import { z } from 'zod';
import type { VoiceKind, VoiceModel, VoicePickResult, VoiceStatus } from '../../shared/ipc.js';
import type { Db } from '../db/db.js';
import { perApp } from '../features.js';
import { inSpan } from '../telemetry/tracing.js';
import { checkModel, piperConfigPath, type CheckedModel, type Hasher } from './modelFiles.js';
import type { VoiceModelStore } from './voiceIpc.js';

export interface VoiceModelsDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  readonly now?: () => number;
  readonly hash?: Hasher;
}

const StoredRow = z.object({
  id: z.string(),
  kind: z.enum(['whisper', 'piper']),
  path: z.string(),
  sha256: z.string(),
  sample_rate: z.number(),
});
type StoredRow = z.infer<typeof StoredRow>;

/** What this run's check of a stored row found. */
type Verdict = 'ok' | 'missing' | 'changed';

function isRegularFile(path: string): boolean {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a path stored by add(), which main's own dialog picked
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The chosen Whisper model and Piper voice, one of each, stored in voice_models by path and
 * hash. The window learns only each file's name and its state.
 *
 * Each run re-checks every stored row once (header checks, then the full hash against the
 * stored one) in the background: status() never waits for it and says 'checking' meanwhile.
 * The verdict is kept for the run, keyed by row id, so a big model is hashed once.
 */
export class VoiceModels implements VoiceModelStore {
  /** Row id to its check: running, then settled with a verdict. */
  private readonly checks = new Map<string, Promise<Verdict>>();
  private readonly verdicts = new Map<string, Verdict>();

  constructor(private readonly deps: VoiceModelsDeps) {}

  status(): VoiceStatus {
    const rows = this.rows();
    const find = (kind: VoiceKind): VoiceModel | null => {
      const row = rows.find((r) => r.kind === kind);
      if (row === undefined) return null;
      return { name: basename(row.path), state: this.stateOf(row) };
    };
    return { whisper: find('whisper'), piper: find('piper') };
  }

  /** The Whisper model's path, for main's own use, while it is there and passed this run's check. */
  whisperPath(): string | undefined {
    const row = this.rows().find((r) => r.kind === 'whisper');
    return row !== undefined && this.stateOf(row) === 'ok' ? row.path : undefined;
  }

  /** Starts this run's check of every stored row not yet checked; resolves when all are done. */
  async verify(): Promise<void> {
    await Promise.all(this.rows().map((row) => this.checkOnce(row)));
  }

  private rows(): StoredRow[] {
    return z
      .array(StoredRow)
      .parse(
        this.deps.db.prepare('SELECT id, kind, path, sha256, sample_rate FROM voice_models').all(),
      );
  }

  private stateOf(row: StoredRow): VoiceModel['state'] {
    // A file deleted mid-run shows at once; the cached verdict covers the rest.
    const present =
      isRegularFile(row.path) &&
      (row.kind === 'whisper' || isRegularFile(piperConfigPath(row.path)));
    if (!present) return 'missing';
    const verdict = this.verdicts.get(row.id);
    if (verdict !== undefined) return verdict;
    void this.checkOnce(row);
    return 'checking';
  }

  private checkOnce(row: StoredRow): Promise<Verdict> {
    const running = this.checks.get(row.id);
    if (running !== undefined) return running;
    const check = this.check(row).then((verdict) => {
      this.verdicts.set(row.id, verdict);
      return verdict;
    });
    this.checks.set(row.id, check);
    return check;
  }

  /** Never rejects: anything that goes wrong is a verdict. */
  private check(row: StoredRow): Promise<Verdict> {
    return inSpan(
      this.deps.tracer,
      'voice.model.verify',
      async (span) => {
        let verdict: Verdict;
        try {
          const result = await checkModel(row.kind, row.path, this.deps.hash);
          if (result.ok)
            verdict =
              result.model.sha256 === row.sha256 && result.model.sampleRate === row.sample_rate
                ? 'ok'
                : 'changed';
          else
            verdict =
              result.error === 'missing' || result.error === 'config-missing'
                ? 'missing'
                : 'changed';
        } catch {
          verdict = 'changed';
        }
        span.setAttribute('voice.outcome', verdict);
        return verdict;
      },
      { 'voice.kind': row.kind },
    ).catch(() => 'changed' as const);
  }

  /** Checks the file and, if it passes, makes it the model of its kind. Otherwise nothing changes. */
  add(kind: VoiceKind, path: string): Promise<VoicePickResult> {
    return inSpan(
      this.deps.tracer,
      'voice.model.add',
      async (span) => {
        const checked = await checkModel(kind, path, this.deps.hash);
        if (checked.ok) span.setAttribute('voice.file_bytes', checked.model.size);
        const result: VoicePickResult = checked.ok
          ? this.store(checked.model)
          : { ok: false, error: checked.error };
        span.setAttribute('voice.outcome', result.ok ? 'ok' : result.error);
        return result;
      },
      { 'voice.kind': kind },
    );
  }

  private store(model: CheckedModel): VoicePickResult {
    const now = this.deps.now ?? Date.now;
    try {
      const id = ulid();
      this.deps.db.transaction(() => {
        this.deps.db.prepare('DELETE FROM voice_models WHERE kind = ?').run(model.kind);
        this.deps.db
          .prepare(
            'INSERT INTO voice_models (id, kind, path, sha256, sample_rate, added_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(id, model.kind, model.path, model.sha256, model.sampleRate, now());
      })();
      // Just checked and hashed: this run needs no second look.
      this.verdicts.set(id, 'ok');
      this.checks.set(id, Promise.resolve('ok'));
    } catch {
      return { ok: false, error: 'storage-failed' };
    }
    return { ok: true, status: this.status() };
  }
}

/** The app's one VoiceModels, shared by the voice feature (status, pick) and listen (whisperPath). */
export const appVoiceModels = perApp((app) => new VoiceModels({ db: app.db, tracer: app.tracer }));
