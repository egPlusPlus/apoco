import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, openDb } from '../../src/main/db/db.js';
import { startTelemetry, type Telemetry } from '../../src/main/telemetry/tracing.js';
import {
  IDLE_MS,
  Listener,
  MAX_LISTEN_MS,
  MAX_UTTERANCE_MS,
  type Transcriber,
  type TranscriberSource,
} from '../../src/main/voice/listener.js';
import { bytes, chunks, concat, silence, tone } from '../support/pcm.js';

let telemetry: Telemetry | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await telemetry?.shutdown();
  telemetry = undefined;
});

const SAID = 'Cache-aside loads on a miss.';

interface Script {
  available?: boolean;
  text?: string;
  fail?: boolean;
  /** Holds each run until released. */
  hold?: boolean;
}

function setup(script: Script = {}) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'apoco-listen-')), 'tutor.db'));
  migrate(db);
  telemetry = startTelemetry(db, { APOCO_ENV: 'ci' });
  const heard: number[] = [];
  const held: (() => void)[] = [];
  let opened = 0;
  let closed = 0;
  const transcriber: Transcriber = {
    transcribe: async (samples) => {
      heard.push(samples.length);
      if (script.hold === true) await new Promise<void>((r) => held.push(r));
      if (script.fail === true) throw new Error('whisper-cli failed');
      return script.text ?? SAID;
    },
  };
  const source: TranscriberSource = {
    open: () => {
      opened += 1;
      return Promise.resolve(script.available === false ? undefined : transcriber);
    },
    close: () => {
      closed += 1;
    },
  };
  const listener = new Listener({ source, tracer: telemetry.tracer });
  const spans = () =>
    (
      db.prepare("SELECT name, attributes, status FROM spans WHERE name LIKE 'voice.%'").all() as {
        name: string;
        attributes: string;
        status: string;
      }[]
    ).map((s) => ({ ...s, attributes: JSON.parse(s.attributes) as Record<string, unknown> }));
  return {
    listener,
    heard,
    held,
    spans,
    opened: () => opened,
    closed: () => closed,
  };
}

async function started(listener: Listener): Promise<string> {
  const r = await listener.start();
  if (!r.ok) throw new Error('not started');
  return r.listenId;
}

/** Sends audio in 100 ms chunks and collects every answer. */
async function stream(listener: Listener, id: string, audio: Int16Array) {
  const answers = [];
  for (const c of chunks(audio, 1_600)) answers.push(await listener.push(id, bytes(c)));
  return answers;
}

const ms = (n: number) => n * 16;

describe('Listener', () => {
  it('is unavailable without a transcriber (no whisper-cli or no checked model)', async () => {
    const { listener, spans } = setup({ available: false });
    expect(await listener.start()).toEqual({ ok: false, error: 'unavailable' });
    expect(spans()).toMatchObject([
      { name: 'voice.listen', attributes: { 'voice.end': 'unavailable' } },
    ]);
  });

  it('answers the chunk that ends an utterance with its transcript, after an 800 ms pause', async () => {
    const { listener, heard } = setup();
    const id = await started(listener);
    const answers = await stream(listener, id, concat(tone(1_000), silence(900)));
    const said = answers.filter((a) => a.ok && a.transcript !== null);
    expect(said).toEqual([{ ok: true, transcript: { ok: true, text: SAID } }]);
    // The 18th chunk ends at 1.8 s: 1 s of speech, then the 800 ms pause.
    expect(answers.findIndex((a) => a.ok && a.transcript !== null)).toBe(17);
    expect(heard).toHaveLength(1);
    // The speech, the pause and a little of the silence before it, never more than was sent.
    expect(heard[0]).toBeGreaterThanOrEqual(ms(1_800));
    expect(heard[0]).toBeLessThanOrEqual(ms(1_900));
  });

  it('keeps listening after a transcript: each utterance gets its own', async () => {
    const { listener, heard } = setup();
    const id = await started(listener);
    const answers = await stream(
      listener,
      id,
      concat(tone(600), silence(900), tone(700), silence(900)),
    );
    expect(answers.filter((a) => a.ok && a.transcript !== null)).toHaveLength(2);
    expect(heard).toHaveLength(2);
  });

  it('keeps at most 300 ms of silence before speech, however long the wait', async () => {
    const { listener, heard } = setup();
    const id = await started(listener);
    await stream(listener, id, concat(silence(10_000), tone(600), silence(900)));
    expect(heard[0]).toBeLessThanOrEqual(ms(300 + 600 + 900));
  });

  it('on release, transcribes the speech left, and the listen ends', async () => {
    const { listener, heard } = setup();
    const id = await started(listener);
    await stream(listener, id, tone(800));
    expect(await listener.stop(id)).toEqual({ ok: true, transcript: { ok: true, text: SAID } });
    expect(heard).toEqual([ms(800)]);
    expect(await listener.push(id, bytes(tone(100)))).toEqual({
      ok: false,
      error: 'not-listening',
    });
    expect(await listener.stop(id)).toEqual({ ok: false, error: 'not-listening' });
  });

  it('gives no transcript for silence, or for speech shorter than half a second', async () => {
    const { listener, heard } = setup();
    let id = await started(listener);
    await stream(listener, id, silence(2_000));
    expect(await listener.stop(id)).toEqual({ ok: true, transcript: null });
    id = await started(listener);
    const answers = await stream(listener, id, concat(tone(100), silence(300)));
    expect(answers.every((a) => a.ok && a.transcript === null)).toBe(true);
    expect(await listener.stop(id)).toEqual({ ok: true, transcript: null });
    expect(heard).toEqual([]);
  });

  it('an empty transcript is no transcript', async () => {
    const { listener } = setup({ text: '' });
    const id = await started(listener);
    await stream(listener, id, tone(800));
    expect(await listener.stop(id)).toEqual({ ok: true, transcript: null });
  });

  it('cuts an utterance at 30 s without a pause', async () => {
    expect(MAX_UTTERANCE_MS).toBe(30_000);
    const { listener, heard } = setup();
    const id = await started(listener);
    const answers = await stream(listener, id, tone(31_000));
    expect(answers.filter((a) => a.ok && a.transcript !== null)).toHaveLength(1);
    expect(heard[0]).toBe(ms(30_000));
  });

  it('a failed transcription is reported, and listening goes on', async () => {
    const { listener } = setup({ fail: true });
    const id = await started(listener);
    const answers = await stream(listener, id, concat(tone(600), silence(900)));
    expect(answers.filter((a) => a.ok && a.transcript !== null)).toEqual([
      { ok: true, transcript: { ok: false, error: 'failed' } },
    ]);
    expect(await listener.push(id, bytes(tone(100)))).toEqual({ ok: true, transcript: null });
  });

  it('runs one transcription at a time and refuses a third waiting utterance', async () => {
    const { listener, heard, held } = setup({ hold: true });
    const id = await started(listener);
    const utterance = bytes(concat(tone(600), silence(900)));
    const replies = [1, 2, 3, 4].map(() => listener.push(id, utterance));
    const fourth = await replies[3];
    expect(fourth).toEqual({ ok: true, transcript: { ok: false, error: 'busy' } });
    await vi.waitFor(() => {
      expect(heard).toHaveLength(1);
    });
    held.shift()?.();
    await vi.waitFor(() => {
      expect(heard).toHaveLength(2);
    });
    held.shift()?.();
    await vi.waitFor(() => {
      expect(heard).toHaveLength(3);
    });
    held.shift()?.();
    expect(await Promise.all(replies.slice(0, 3))).toEqual(
      Array(3).fill({ ok: true, transcript: { ok: true, text: SAID } }),
    );
  });

  it('refuses a listen id it did not give, and a replaced listen', async () => {
    const { listener } = setup();
    expect(await listener.push('01ARZ3NDEKTSV4RRFFQ69G5FAV', bytes(tone(100)))).toEqual({
      ok: false,
      error: 'not-listening',
    });
    const first = await started(listener);
    const second = await started(listener);
    expect(await listener.push(first, bytes(tone(100)))).toEqual({
      ok: false,
      error: 'not-listening',
    });
    expect(await listener.push(second, bytes(tone(100)))).toEqual({ ok: true, transcript: null });
  });

  it('drops a listen that gets no audio for 2 s (a closed or crashed window)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { listener, heard, spans } = setup();
    const id = await started(listener);
    await listener.push(id, bytes(tone(600)));
    await vi.advanceTimersByTimeAsync(IDLE_MS - 100);
    expect(await listener.push(id, bytes(tone(100)))).toEqual({ ok: true, transcript: null });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(await listener.push(id, bytes(tone(100)))).toEqual({
      ok: false,
      error: 'not-listening',
    });
    expect(heard).toEqual([]);
    expect(spans()).toMatchObject([{ name: 'voice.listen', attributes: { 'voice.end': 'idle' } }]);
  });

  it('ends a listen that passes its length cap', async () => {
    const { listener } = setup();
    const id = await started(listener);
    const second = bytes(silence(1_000));
    for (let s = 0; s < MAX_LISTEN_MS / 1_000; s++)
      expect(await listener.push(id, second)).toEqual({ ok: true, transcript: null });
    expect(await listener.push(id, second)).toEqual({ ok: false, error: 'too-long' });
    expect(await listener.push(id, second)).toEqual({ ok: false, error: 'not-listening' });
  });

  it('close() ends the listen, closes the source and refuses new listens', async () => {
    const { listener, closed, opened } = setup();
    const id = await started(listener);
    listener.close();
    expect(closed()).toBe(1);
    expect(await listener.push(id, bytes(tone(100)))).toEqual({
      ok: false,
      error: 'not-listening',
    });
    expect(await listener.start()).toEqual({ ok: false, error: 'unavailable' });
    expect(opened()).toBe(1);
  });

  it('records sizes and durations only: never audio or text', async () => {
    const { listener, spans } = setup();
    const id = await started(listener);
    await stream(listener, id, concat(tone(600), silence(900)));
    await listener.stop(id);
    const recorded = spans();
    expect(recorded.map((s) => s.name).sort()).toEqual(['voice.listen', 'voice.transcribe']);
    // The utterance ends with the pause, at 1.4 s; the last 100 ms is the next one's silence.
    expect(recorded.find((s) => s.name === 'voice.transcribe')?.attributes).toEqual({
      'voice.audio_ms': 1_400,
      'voice.text_chars': SAID.length,
      'voice.outcome': 'ok',
    });
    expect(recorded.find((s) => s.name === 'voice.listen')?.attributes).toEqual({
      'voice.audio_ms': 1_500,
      'voice.chunks': 15,
      'voice.utterances': 1,
      'voice.end': 'stopped',
    });
    expect(JSON.stringify(recorded)).not.toContain('Cache');
  });
});
