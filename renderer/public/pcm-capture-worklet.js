// The mic's audio thread: hands the first channel to the window in blocks of about 40 ms.
// Plain JS, served from the app's own origin, so the CSP needs no change. The window turns the
// blocks into 16 kHz Int16 chunks (src/shared/pcm.ts).
const BLOCK = 2048;

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(BLOCK);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel === undefined) return true;
    let at = 0;
    while (at < channel.length) {
      const take = Math.min(BLOCK - this.filled, channel.length - at);
      this.block.set(channel.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled === BLOCK) {
        this.port.postMessage(this.block);
        this.block = new Float32Array(BLOCK);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
