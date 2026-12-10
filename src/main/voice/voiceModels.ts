import type { Tracer } from '@opentelemetry/api';
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { ulid } from 'ulid';
import { z } from 'zod';
import type { VoiceKind, VoiceModel, VoicePickResult, VoiceStatus } from '../../shared/ipc.js';
import type { Db } from '../db/db.js';
import { inSpan } from '../telemetry/tracing.js';
import { checkModel, piperConfigPath, type CheckedModel, type Hasher } from './modelFiles.js';
import type { VoiceModelStore } from './voiceIpc.js';

export interface VoiceModelsDeps {
  readonly db: Db;
  readonly tracer: Tracer;
  readonly now?: () => number;
  readonly hash?: Hasher;
}

const StoredRow = z.object({ kind: z.enum(['whisper', 'piper']), path: z.string() });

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
 * hash. The window learns only each file's name and whether it is still there.
 */
export class VoiceModels implements VoiceModelStore {
  constructor(private readonly deps: VoiceModelsDeps) {}

  status(): VoiceStatus {
    const rows = z
      .array(StoredRow)
      .parse(this.deps.db.prepare('SELECT kind, path FROM voice_models').all());
    const find = (kind: VoiceKind): VoiceModel | null => {
      const row = rows.find((r) => r.kind === kind);
      if (row === undefined) return null;
      const present =
        isRegularFile(row.path) && (kind === 'whisper' || isRegularFile(piperConfigPath(row.path)));
      return { name: basename(row.path), state: present ? 'ok' : 'missing' };
    };
    return { whisper: find('whisper'), piper: find('piper') };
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
      this.deps.db.transaction(() => {
        this.deps.db.prepare('DELETE FROM voice_models WHERE kind = ?').run(model.kind);
        this.deps.db
          .prepare(
            'INSERT INTO voice_models (id, kind, path, sha256, sample_rate, added_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(ulid(), model.kind, model.path, model.sha256, model.sampleRate, now());
      })();
    } catch {
      return { ok: false, error: 'storage-failed' };
    }
    return { ok: true, status: this.status() };
  }
}
