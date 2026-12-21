// Low-latency playout buffer for decoded Opus audio.
// Keeps about the configured buffer (default 50 ms) queued; if the network bunches packets up, it drops
// the oldest audio instead of letting delay grow.
class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.channels = 2;
    this.cap = sampleRate; // 1 s ring per channel
    this.ring = [new Float32Array(this.cap), new Float32Array(this.cap)];
    this.read = 0;
    this.write = 0;
    this.filled = 0;
    this.started = false;
    this.target = Math.round(sampleRate * 0.04);
    this.max = Math.round(sampleRate * 0.12);
    this.port.onmessage = (e) => {
      if (e.data.reset) {
        // new connection: drop whatever was queued from the old one
        this.read = this.write = this.filled = 0;
        this.started = false;
      } else if (e.data.config) {
        // Audio Buffer Size setting
        this.target = Math.round(sampleRate * (e.data.config.targetMs / 1000));
        this.max = Math.round(sampleRate * (e.data.config.maxMs / 1000));
      } else this.push(e.data);
    };
  }

  push({ planes }) {
    const n = planes[0].length;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < this.channels; c++) this.ring[c][this.write] = (planes[c] || planes[0])[i];
      this.write = (this.write + 1) % this.cap;
    }
    this.filled = Math.min(this.cap, this.filled + n);
    if (this.filled > this.max) {
      const skip = this.filled - this.target;
      this.read = (this.read + skip) % this.cap;
      this.filled -= skip;
    }
    if (!this.started && this.filled >= this.target) this.started = true;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const n = out[0].length;
    if (!this.started || this.filled < n) {
      if (this.filled < n) this.started = false; // underrun: rebuffer to target
      return true; // outputs are pre-zeroed
    }
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < out.length; c++) out[c][i] = this.ring[Math.min(c, 1)][this.read];
      this.read = (this.read + 1) % this.cap;
    }
    this.filled -= n;
    return true;
  }
}
registerProcessor('pcm-player', PcmPlayer);
