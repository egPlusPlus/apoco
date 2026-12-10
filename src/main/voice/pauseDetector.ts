/** How long the speaker must stay quiet before an utterance ends (architecture "Voice"). */
export const PAUSE_MS = 800;
/** Samples per decision: 20 ms at 16 kHz. */
const FRAME_SAMPLES = 320;
const PAUSE_FRAMES = PAUSE_MS / 20;
/** A frame is speech when its RMS reaches 1% of full scale (-40 dBFS); room noise sits below. */
const SPEECH_RMS = 0.01 * 32_768;

/**
 * Energy-based pause detection over 16 kHz mono Int16 audio, fed in chunks of any size. It
 * only counts frames: no audio is kept beyond one partial frame.
 */
export class PauseDetector {
  private readonly frame = new Int16Array(FRAME_SAMPLES);
  private filled = 0;
  private speech = false;
  private quietFrames = 0;
  private voicedFrames = 0;

  /** Some speech was heard since the last reset. */
  get heardSpeech(): boolean {
    return this.speech;
  }

  /** How much of what was heard since the last reset was speech, in ms. */
  get voicedMs(): number {
    return this.voicedFrames * 20;
  }

  /** Speech was heard, then PAUSE_MS of silence. */
  get paused(): boolean {
    return this.speech && this.quietFrames >= PAUSE_FRAMES;
  }

  push(samples: Int16Array): void {
    let at = 0;
    while (at < samples.length) {
      const take = Math.min(FRAME_SAMPLES - this.filled, samples.length - at);
      this.frame.set(samples.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled === FRAME_SAMPLES) {
        this.decide();
        this.filled = 0;
      }
    }
  }

  reset(): void {
    this.filled = 0;
    this.speech = false;
    this.quietFrames = 0;
    this.voicedFrames = 0;
  }

  private decide(): void {
    // The RMS around the frame's mean, so a DC offset from the mic doesn't count as sound.
    let sum = 0;
    let squares = 0;
    for (const s of this.frame) {
      sum += s;
      squares += s * s;
    }
    const mean = sum / FRAME_SAMPLES;
    if (Math.sqrt(Math.max(0, squares / FRAME_SAMPLES - mean * mean)) >= SPEECH_RMS) {
      this.speech = true;
      this.quietFrames = 0;
      this.voicedFrames += 1;
    } else if (this.speech) this.quietFrames += 1;
  }
}
