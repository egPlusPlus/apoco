/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { VoiceModels } from '../../src/main/voice/voiceModels.js';
import { voiceReady } from '../../src/shared/ipc.js';
import { fakeOnnx, fakePiperConfig, fakeWhisper } from '../support/voiceFakes.js';

const Row = z.object({
  id: z.string().length(26),
  kind: z.enum(['whisper', 'piper']),
  path: z.string(),
  sha256: z.string(),
  sample_rate: z.number(),
  added_at: z.number(),
});
const SpanRow = z.object({ name: z.string(), attributes: z.string(), status: z.string() });

let telemetry: Telemetry | undefined;
afterEach(async () => {
  await telemetry?.shutdown();
  telemetry = undefined;
});

function setup(db: Db = openDb(':memory:')) {
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const dir = mkdtempSync(join(tmpdir(), 'apoco-voice-store-'));
  const models = new VoiceModels({ db, tracer: telemetry.tracer, now: () => 1_700_000_000_000 });
  const rows = () =>
    z.array(Row).parse(db.prepare('SELECT * FROM voice_models ORDER BY kind').all());
  const spans = () =>
    z
      .array(SpanRow)
      .parse(
        db.prepare("SELECT name, attributes, status FROM spans WHERE name LIKE 'voice.%'").all(),
      );
  const put = (name: string, bytes: Buffer | string) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
  return { db, dir, models, rows, spans, put };
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('VoiceModels', () => {
  it('starts with nothing set up', () => {
    const { models } = setup();
    expect(models.status()).toEqual({ whisper: null, piper: null });
    expect(voiceReady(models.status())).toBe(false);
  });

  it('stores an accepted whisper model by path and hash, and shows only its name', async () => {
    const { models, rows, put, dir } = setup();
    const path = put('ggml-tiny.en.bin', fakeWhisper());
    const result = await models.add('whisper', path);
    const status = { whisper: { name: 'ggml-tiny.en.bin', state: 'ok' }, piper: null };
    expect(result).toEqual({ ok: true, status });
    expect(rows()).toEqual([
      {
        id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/) as unknown,
        kind: 'whisper',
        path,
        sha256: sha(fakeWhisper()),
        sample_rate: 16000,
        added_at: 1_700_000_000_000,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(dir);
  });

  it('turns voice on only when both pass', async () => {
    const { models, put, rows, dir } = setup();
    expect(await models.add('piper', put('v.onnx', fakeOnnx()))).toEqual({
      ok: false,
      error: 'config-missing',
    });
    expect(voiceReady(models.status())).toBe(false);
    put('v.onnx.json', fakePiperConfig(22050));
    const result = await models.add('piper', join(dir, 'v.onnx'));
    expect(result.ok).toBe(true);
    expect(voiceReady(models.status())).toBe(false);
    await models.add('whisper', put('ggml-base.bin', fakeWhisper()));
    expect(models.status()).toEqual({
      whisper: { name: 'ggml-base.bin', state: 'ok' },
      piper: { name: 'v.onnx', state: 'ok' },
    });
    expect(voiceReady(models.status())).toBe(true);
    expect(rows().find((r) => r.kind === 'piper')?.sample_rate).toBe(22050);
  });

  it('keeps the earlier model when a new one fails, and replaces it when one passes', async () => {
    const { models, rows, put } = setup();
    const first = put('ggml-a.bin', fakeWhisper());
    await models.add('whisper', first);
    expect(await models.add('whisper', put('ggml-b.bin', Buffer.from('nope')))).toEqual({
      ok: false,
      error: 'wrong-format',
    });
    expect(rows().map((r) => r.path)).toEqual([first]);

    const second = put('ggml-c.bin', fakeWhisper(Buffer.from('other')));
    await models.add('whisper', second);
    expect(rows().map((r) => r.path)).toEqual([second]);
    expect(models.status().whisper).toEqual({ name: 'ggml-c.bin', state: 'ok' });
  });

  it('says missing when a stored file, or a voice json, is gone', async () => {
    const { models, put } = setup();
    const bin = put('ggml-a.bin', fakeWhisper());
    const onnx = put('v.onnx', fakeOnnx());
    const json = put('v.onnx.json', fakePiperConfig());
    await models.add('whisper', bin);
    await models.add('piper', onnx);
    expect(voiceReady(models.status())).toBe(true);
    rmSync(json);
    expect(models.status().piper).toEqual({ name: 'v.onnx', state: 'missing' });
    rmSync(bin);
    expect(models.status().whisper).toEqual({ name: 'ggml-a.bin', state: 'missing' });
    expect(voiceReady(models.status())).toBe(false);
  });

  it('survives a restart: the choice is in tutor.db', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apoco-voice-db-'));
    const file = join(dir, 'tutor.db');
    const first = setup(openDb(file));
    await first.models.add('whisper', first.put('ggml-a.bin', fakeWhisper()));
    await telemetry?.shutdown();
    telemetry = undefined;
    first.db.close();

    const again = setup(openDb(file));
    expect(again.models.status().whisper).toEqual({ name: 'ggml-a.bin', state: 'ok' });
  });

  it('reports storage-failed and keeps the earlier row when the write fails', async () => {
    const { db, models, rows, put } = setup();
    const first = put('ggml-a.bin', fakeWhisper());
    await models.add('whisper', first);
    db.exec(
      "CREATE TRIGGER no_insert BEFORE INSERT ON voice_models BEGIN SELECT RAISE(ABORT, 'x'); END",
    );
    expect(await models.add('whisper', put('ggml-b.bin', fakeWhisper()))).toEqual({
      ok: false,
      error: 'storage-failed',
    });
    expect(rows().map((r) => r.path)).toEqual([first]);
  });

  it('records one voice.model.add span with kind, outcome and size, never the path', async () => {
    const { models, spans, put, dir } = setup();
    const bytes = fakeWhisper();
    await models.add('whisper', put('ggml-secret-name.bin', bytes));
    await models.add('piper', put('nothing-beside.onnx', fakeOnnx()));
    const recorded = spans();
    expect(recorded.map((s) => s.name)).toEqual(['voice.model.add', 'voice.model.add']);
    const [ok, bad] = recorded.map((s) =>
      z.record(z.string(), z.unknown()).parse(JSON.parse(s.attributes)),
    );
    expect(ok).toMatchObject({
      'voice.kind': 'whisper',
      'voice.outcome': 'ok',
      'voice.file_bytes': bytes.length,
    });
    expect(bad).toMatchObject({ 'voice.kind': 'piper', 'voice.outcome': 'config-missing' });
    for (const s of recorded) {
      expect(s.attributes).not.toContain(dir);
      expect(s.attributes).not.toContain('secret-name');
    }
  });
});
/* eslint-enable security/detect-non-literal-fs-filename -- end of file */
