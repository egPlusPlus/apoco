import { describe, expect, it } from 'vitest';
import { PAUSE_MS, PauseDetector } from '../../src/main/voice/pauseDetector.js';
import { chunks, concat, silence, tone } from '../support/pcm.js';

function feed(detector: PauseDetector, samples: Int16Array, size: number): boolean[] {
  return chunks(samples, size).map((c) => {
    detector.push(c);
    return detector.paused;
  });
}

describe('PauseDetector', () => {
  it('waits 800 ms after speech', () => {
    expect(PAUSE_MS).toBe(800);
  });

  it('reports a pause once 800 ms of silence follow speech, not before', () => {
    const d = new PauseDetector();
    d.push(tone(500));
    expect(d.heardSpeech).toBe(true);
    expect(d.paused).toBe(false);
    d.push(silence(780));
    expect(d.paused).toBe(false);
    d.push(silence(20));
    expect(d.paused).toBe(true);
  });

  it('never pauses on silence alone, however long', () => {
    const d = new PauseDetector();
    d.push(silence(5_000));
    expect(d.heardSpeech).toBe(false);
    expect(d.paused).toBe(false);
  });

  it('treats quiet room noise as silence', () => {
    const d = new PauseDetector();
    d.push(tone(1_000, 0.005));
    expect(d.heardSpeech).toBe(false);
  });

  it('speech inside the wait starts the count again', () => {
    const d = new PauseDetector();
    d.push(concat(tone(300), silence(700), tone(100), silence(700)));
    expect(d.paused).toBe(false);
    d.push(silence(100));
    expect(d.paused).toBe(true);
  });

  it('gives the same answer whatever the chunk size, frames split across chunks included', () => {
    const audio = concat(tone(330), silence(810));
    for (const size of [1, 37, 160, 333, 1_600, audio.length]) {
      const seen = feed(new PauseDetector(), audio, size);
      // 20 ms frames: speech ends with the frame holding 330 ms, at 340 ms; the pause, at 1140.
      expect(seen.indexOf(true)).toBe(seen.length - 1);
    }
  });

  it('reset forgets the speech and the silence', () => {
    const d = new PauseDetector();
    d.push(concat(tone(300), silence(900)));
    expect(d.paused).toBe(true);
    d.reset();
    expect(d.paused).toBe(false);
    expect(d.heardSpeech).toBe(false);
    d.push(silence(900));
    expect(d.paused).toBe(false);
  });
});
