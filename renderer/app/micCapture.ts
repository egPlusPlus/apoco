import { PcmChunker } from '../../src/shared/pcm';

/** Served from renderer/public; see that file. */
const WORKLET_URL = '/pcm-capture-worklet.js';

export interface MicCapture {
  /** Sends what is left, stops the mic's tracks (its indicator goes off) and closes the audio. */
  stop(): void;
}

/**
 * Opens the mic and streams it as 16 kHz mono Int16 chunks of 100 ms. The AudioContext asks
 * for 16 kHz; if it runs at another rate the chunker resamples.
 */
export async function openMic(
  onChunk: (pcm: Uint8Array<ArrayBuffer>) => void,
): Promise<MicCapture> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    video: false,
  });
  const ctx = new AudioContext({ sampleRate: 16_000 });
  const release = () => {
    for (const track of stream.getTracks()) track.stop();
    void ctx.close().catch(() => undefined);
  };
  try {
    await ctx.audioWorklet.addModule(WORKLET_URL);
    const source = ctx.createMediaStreamSource(stream);
    // No outputs: Chromium pulls it anyway, and nothing is played back.
    const node = new AudioWorkletNode(ctx, 'pcm-capture', { numberOfOutputs: 0 });
    const chunker = new PcmChunker(ctx.sampleRate);
    node.port.onmessage = (event: MessageEvent<Float32Array>) => {
      for (const chunk of chunker.push(event.data)) onChunk(chunk);
    };
    source.connect(node);
    let stopped = false;
    return {
      stop: () => {
        if (stopped) return;
        stopped = true;
        node.port.onmessage = null;
        source.disconnect();
        const rest = chunker.flush();
        if (rest !== undefined) onChunk(rest);
        release();
      },
    };
  } catch (error: unknown) {
    release();
    throw error;
  }
}
