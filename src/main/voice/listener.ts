import { context, trace, type Span, type Tracer } from '@opentelemetry/api';
import { ulid } from 'ulid';
import {
  LISTEN_SAMPLE_RATE,
  type ListenResult,
  type ListenStartResult,
  type Transcript,
} from '../../shared/listenIpc.js';
import { inSpan } from '../telemetry/tracing.js';
import { PauseDetector } from './pauseDetector.js';

/** Turns one utterance (16 kHz mono Int16) into text. Rejects when it can't. */
export interface Transcriber {
  transcribe(samples: Int16Array): Promise<string>;
}

/** Hands out a transcriber when voice can run now; close() stops every run (app quit). */
export interface TranscriberSource {
  open(): Promise<Transcriber | undefined>;
  close(): void;
}

/** Whisper's window: a longer utterance is cut here and transcribed. */
export const MAX_UTTERANCE_MS = 30_000;
/**
 * Less voiced time than this is a click or a knock, not a word. A quiet "yes" or "no" holds
 * about 250 ms of voiced frames, so the bar sits well below that (bug-012).
 */
export const MIN_UTTERANCE_MS = 150;
/** No audio for this long: the window that held the mic is gone, so the listen is dropped. */
export const IDLE_MS = 2_000;
/** The most audio one listen takes; the mic isn't held for longer than this. */
export const MAX_LISTEN_MS = 10 * 60_000;
/** Silence kept before speech starts, so its first sound isn't clipped. */
const PREROLL_MS = 300;
/** Utterances running or waiting for whisper; more than this and the next is refused. */
const MAX_IN_FLIGHT = 3;
/** Replaced listen ids remembered, so a replaced window is told so rather than "not listening". */
const REMEMBER_REPLACED = 16;

const samplesOf = (ms: number) => (ms * LISTEN_SAMPLE_RATE) / 1000;
const msOf = (samples: number) => Math.round((samples * 1000) / LISTEN_SAMPLE_RATE);

interface Utterance {
  readonly samples: Int16Array;
  readonly voicedMs: number;
}

type End = 'stopped' | 'idle' | 'replaced' | 'too-long' | 'closed';

/** The window that holds the mic: its webContents id. */
export type Owner = number;

interface Listen {
  readonly id: string;
  readonly owner: Owner;
  readonly transcriber: Transcriber;
  readonly span: Span;
  readonly detector: PauseDetector;
  parts: Int16Array[];
  buffered: number;
  total: number;
  chunks: number;
  utterances: number;
  inFlight: number;
  queue: Promise<unknown>;
  idle: ReturnType<typeof setTimeout> | undefined;
}

export interface ListenerDeps {
  readonly source: TranscriberSource;
  readonly tracer: Tracer;
}

/**
 * One held mic at a time. Audio arrives in chunks; a pause (or the 30 s cap) ends an
 * utterance, which whisper transcribes, one at a time, and the transcript is the answer to the
 * chunk that ended it. Audio lives only in memory, for one utterance. Spans hold durations,
 * counts and outcomes, never audio or text.
 */
export class Listener {
  private current: Listen | undefined;
  private closed = false;
  private readonly replaced = new Set<string>();
  /** Starts run one after another, so the last one called is the one that holds the mic. */
  private starting: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ListenerDeps) {}

  start(owner: Owner): Promise<ListenStartResult> {
    const next = this.starting.then(() => this.open(owner));
    this.starting = next.catch(() => undefined);
    return next;
  }

  private async open(owner: Owner): Promise<ListenStartResult> {
    const span = this.deps.tracer.startSpan('voice.listen');
    const transcriber = this.closed ? undefined : await this.deps.source.open();
    if (transcriber === undefined || this.closed) {
      span.setAttribute('voice.end', 'unavailable');
      span.end();
      return { ok: false, error: 'unavailable' };
    }
    if (this.current !== undefined) this.end(this.current, 'replaced');
    const listen: Listen = {
      id: ulid(),
      owner,
      transcriber,
      span,
      detector: new PauseDetector(),
      parts: [],
      buffered: 0,
      total: 0,
      chunks: 0,
      utterances: 0,
      inFlight: 0,
      queue: Promise.resolve(),
      idle: undefined,
    };
    this.current = listen;
    this.arm(listen);
    return { ok: true, listenId: listen.id };
  }

  /** The caller's listen, or why it has none. Another window's listen is never its to use. */
  private find(owner: Owner, id: string): Listen | ListenResult {
    const listen = this.current;
    if (listen?.id === id && listen.owner === owner) return listen;
    return { ok: false, error: this.replaced.has(id) ? 'replaced' : 'not-listening' };
  }

  async push(owner: Owner, id: string, pcm: Uint8Array): Promise<ListenResult> {
    const listen = this.find(owner, id);
    if (!('transcriber' in listen)) return listen;
    // A copy, so the samples are aligned; IPC bytes are little-endian, as is every Mac.
    const samples = new Int16Array(pcm.slice().buffer);
    if (listen.total + samples.length > samplesOf(MAX_LISTEN_MS)) {
      this.end(listen, 'too-long');
      return { ok: false, error: 'too-long' };
    }
    listen.total += samples.length;
    listen.chunks += 1;
    this.arm(listen);
    listen.detector.push(samples);
    listen.parts.push(samples);
    listen.buffered += samples.length;
    if (!listen.detector.heardSpeech) this.keepLast(listen, samplesOf(PREROLL_MS));
    if (!listen.detector.paused && listen.buffered < samplesOf(MAX_UTTERANCE_MS))
      return { ok: true, transcript: null };
    return { ok: true, transcript: await this.transcribe(listen, this.take(listen)) };
  }

  async stop(owner: Owner, id: string): Promise<ListenResult> {
    const listen = this.find(owner, id);
    if (!('transcriber' in listen)) return listen;
    const speech = this.take(listen);
    this.end(listen, 'stopped');
    return { ok: true, transcript: await this.transcribe(listen, speech) };
  }

  /** Ends any listen, stops every whisper run and refuses new listens. */
  close(): void {
    this.closed = true;
    if (this.current !== undefined) this.end(this.current, 'closed');
    this.deps.source.close();
  }

  private arm(listen: Listen): void {
    clearTimeout(listen.idle);
    listen.idle = setTimeout(() => {
      if (this.current === listen) this.end(listen, 'idle');
    }, IDLE_MS);
  }

  private end(listen: Listen, why: End): void {
    clearTimeout(listen.idle);
    if (why === 'replaced') {
      this.replaced.add(listen.id);
      const oldest = this.replaced.values().next().value;
      if (this.replaced.size > REMEMBER_REPLACED && oldest !== undefined)
        this.replaced.delete(oldest);
    }
    if (this.current === listen) this.current = undefined;
    listen.parts = [];
    listen.buffered = 0;
    listen.span.setAttributes({
      'voice.audio_ms': msOf(listen.total),
      'voice.chunks': listen.chunks,
      'voice.utterances': listen.utterances,
      'voice.end': why,
    });
    listen.span.end();
  }

  /** Drops all but the last n samples of the buffer. */
  private keepLast(listen: Listen, n: number): void {
    while (listen.parts.length > 1 && listen.buffered - (listen.parts[0]?.length ?? 0) >= n) {
      listen.buffered -= listen.parts.shift()?.length ?? 0;
    }
  }

  /** The utterance so far and how much of it was speech; the buffer and detector start over. */
  private take(listen: Listen): Utterance {
    const out = new Int16Array(listen.buffered);
    let at = 0;
    for (const part of listen.parts) {
      out.set(part, at);
      at += part.length;
    }
    const voicedMs = listen.detector.voicedMs;
    listen.parts = [];
    listen.buffered = 0;
    listen.detector.reset();
    return { samples: out, voicedMs };
  }

  private async transcribe(listen: Listen, utterance: Utterance): Promise<Transcript | null> {
    // Measured on the speech itself, not the pre-roll and pause around it.
    if (utterance.voicedMs < MIN_UTTERANCE_MS) return null;
    const { samples } = utterance;
    if (listen.inFlight >= MAX_IN_FLIGHT) return { ok: false, error: 'busy' };
    listen.inFlight += 1;
    listen.utterances += 1;
    const run = listen.queue.then(() =>
      context.with(trace.setSpan(context.active(), listen.span), () =>
        inSpan(
          this.deps.tracer,
          'voice.transcribe',
          async (span): Promise<Transcript | null> => {
            let text: string;
            try {
              text = await listen.transcriber.transcribe(samples);
            } catch {
              span.setAttributes({ 'voice.text_chars': 0, 'voice.outcome': 'failed' });
              return { ok: false, error: 'failed' };
            }
            span.setAttributes({
              'voice.text_chars': text.length,
              'voice.outcome': text === '' ? 'empty' : 'ok',
            });
            return text === '' ? null : { ok: true, text };
          },
          { 'voice.audio_ms': msOf(samples.length) },
        ),
      ),
    );
    listen.queue = run.catch(() => undefined);
    try {
      return await run;
    } catch {
      return { ok: false, error: 'failed' };
    } finally {
      listen.inFlight -= 1;
    }
  }
}
