// Microphone capture for the PS5: mono, resampled to 16 kHz, posted as 10 ms
// chunks (160 samples, s16). The server upsamples to 48 kHz stereo and
// Opus-encodes with chiaki's encoder, the same as chiaki-ng desktop.
const OUT_RATE = 16000, CHUNK = 160;

class MicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / OUT_RATE; // input samples per output sample
    this.pos = 0;                      // fractional read position
    this.acc = 0; this.accN = 0;       // box filter over each output step (anti-alias)
    this.buf = new Int16Array(CHUNK);
    this.n = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i]; this.accN++;
      this.pos += 1;
      if (this.pos >= this.step) {
        this.pos -= this.step;
        const v = Math.max(-1, Math.min(1, this.acc / this.accN));
        this.acc = 0; this.accN = 0;
        this.buf[this.n++] = Math.round(v * 32767);
        if (this.n === CHUNK) {
          this.port.postMessage(this.buf, [this.buf.buffer]);
          this.buf = new Int16Array(CHUNK);
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('mic-capture', MicCapture);
