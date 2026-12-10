/* eslint-disable security/detect-non-literal-fs-filename -- paths are fresh mkdtemp folders made by this test */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrate, openDb, type Db } from '../../src/main/db/db.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import { sha256Of, type Hasher } from '../../src/main/voice/modelFiles.js';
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

function setup(
  db: Db = openDb(':memory:'),
  dir = mkdtempSync(join(tmpdir(), 'apoco-voice-store-')),
  hash?: Hasher,
) {
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const models = new VoiceModels({
    db,
    tracer: telemetry.tracer,
    now: () => 1_700_000_000_000,
    ...(hash === undefined ? {} : { hash }),
  });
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

  it('hands main the Whisper model’s path only while it is there and passed its check', async () => {
    const { db, dir, put, models } = setup();
    expect(models.whisperPath()).toBeUndefined();
    const bin = put('ggml-tiny.en.bin', fakeWhisper());
    await models.add('whisper', bin);
    expect(models.whisperPath()).toBe(bin);

    // A new run that hasn't finished its check yet, then one that found the file changed.
    const tracer = telemetry?.tracer;
    if (tracer === undefined) throw new Error('no telemetry');
    const fresh = new VoiceModels({ db, tracer });
    expect(fresh.whisperPath()).toBeUndefined();
    writeFileSync(bin, 'junk');
    await fresh.verify();
    expect(fresh.whisperPath()).toBeUndefined();
    rmSync(join(dir, 'ggml-tiny.en.bin'));
    expect(models.whisperPath()).toBeUndefined();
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

  /** A first run that stores a whisper model and a piper voice, then closes. */
  async function firstRun() {
    const dbDir = mkdtempSync(join(tmpdir(), 'apoco-voice-db-'));
    const file = join(dbDir, 'tutor.db');
    const first = setup(openDb(file));
    const bin = first.put('ggml-a.bin', fakeWhisper());
    const onnx = first.put('v.onnx', fakeOnnx());
    const json = first.put('v.onnx.json', fakePiperConfig(22050));
    await first.models.add('whisper', bin);
    await first.models.add('piper', onnx);
    expect(voiceReady(first.models.status())).toBe(true);
    await telemetry?.shutdown();
    telemetry = undefined;
    first.db.close();
    const next = (hash?: Hasher) => setup(openDb(file), first.dir, hash);
    return { bin, onnx, json, next };
  }

  it('survives a restart: the choice is in tutor.db, and passes its checks again', async () => {
    const { next } = await firstRun();
    const again = next();
    await again.models.verify();
    expect(again.models.status()).toEqual({
      whisper: { name: 'ggml-a.bin', state: 'ok' },
      piper: { name: 'v.onnx', state: 'ok' },
    });
    expect(voiceReady(again.models.status())).toBe(true);
  });

  it('says checking, without waiting, until the launch check of a stored model finishes', async () => {
    const { next } = await firstRun();
    const opened: (() => void)[] = [];
    const gate = new Promise<undefined>((resolve) => {
      opened.push(() => {
        resolve(undefined);
      });
    });
    const again = next(async (h) => {
      await gate;
      return sha256Of(h);
    });
    const verified = again.models.verify();
    // status() answers at once, while the hash is still running.
    expect(again.models.status()).toEqual({
      whisper: { name: 'ggml-a.bin', state: 'checking' },
      piper: { name: 'v.onnx', state: 'checking' },
    });
    expect(voiceReady(again.models.status())).toBe(false);
    for (const open of opened) open();
    await verified;
    expect(voiceReady(again.models.status())).toBe(true);
  });

  it('turns voice off when a stored model was overwritten with junk', async () => {
    const { bin, next } = await firstRun();
    writeFileSync(bin, 'junk, not a model');
    const again = next();
    await again.models.verify();
    expect(again.models.status().whisper).toEqual({ name: 'ggml-a.bin', state: 'changed' });
    expect(voiceReady(again.models.status())).toBe(false);
  });

  it('turns voice off when a stored model still looks valid but its hash changed', async () => {
    const { bin, onnx, next } = await firstRun();
    writeFileSync(bin, fakeWhisper(Buffer.from('other tensors')));
    writeFileSync(onnx, Buffer.concat([fakeOnnx(), Buffer.from('more')]));
    const again = next();
    await again.models.verify();
    expect(again.models.status()).toEqual({
      whisper: { name: 'ggml-a.bin', state: 'changed' },
      piper: { name: 'v.onnx', state: 'changed' },
    });
  });

  it('turns voice off when a voice json changed its sample rate or broke', async () => {
    const { json, next } = await firstRun();
    writeFileSync(json, fakePiperConfig(16000));
    const a = next();
    await a.models.verify();
    expect(a.models.status().piper).toEqual({ name: 'v.onnx', state: 'changed' });
    await telemetry?.shutdown();
    telemetry = undefined;

    writeFileSync(json, '{ broken');
    const b = next();
    await b.models.verify();
    expect(b.models.status().piper).toEqual({ name: 'v.onnx', state: 'changed' });
  });

  it('says missing at launch when a stored file is gone', async () => {
    const { bin, json, next } = await firstRun();
    rmSync(bin);
    rmSync(json);
    const again = next();
    await again.models.verify();
    expect(again.models.status()).toEqual({
      whisper: { name: 'ggml-a.bin', state: 'missing' },
      piper: { name: 'v.onnx', state: 'missing' },
    });
  });

  it('hashes each stored model once per run, and not again after add()', async () => {
    const { next } = await firstRun();
    let hashes = 0;
    const again = next((h) => {
      hashes += 1;
      return sha256Of(h);
    });
    await again.models.verify();
    again.models.status();
    await again.models.verify();
    again.models.status();
    expect(hashes).toBe(2);

    await again.models.add('whisper', again.put('ggml-b.bin', fakeWhisper(Buffer.from('b'))));
    expect(hashes).toBe(3);
    await again.models.verify();
    expect(again.models.status().whisper).toEqual({ name: 'ggml-b.bin', state: 'ok' });
    expect(hashes).toBe(3);
  });

  it('starts the launch check from status() if nothing started it', async () => {
    const { next } = await firstRun();
    const again = next();
    expect(again.models.status().whisper?.state).toBe('checking');
    await again.models.verify();
    expect(again.models.status().whisper?.state).toBe('ok');
  });

  it('records a voice.model.verify span per stored model, with kind and outcome only', async () => {
    const { bin, next } = await firstRun();
    writeFileSync(bin, 'junk');
    const again = next();
    await again.models.verify();
    const verifies = again
      .spans()
      .filter((s) => s.name === 'voice.model.verify')
      .map((s) => z.record(z.string(), z.unknown()).parse(JSON.parse(s.attributes)));
    expect(verifies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ 'voice.kind': 'whisper', 'voice.outcome': 'changed' }),
        expect.objectContaining({ 'voice.kind': 'piper', 'voice.outcome': 'ok' }),
      ]),
    );
    expect(verifies).toHaveLength(2);
    for (const v of verifies) expect(JSON.stringify(v)).not.toContain(again.dir);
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
