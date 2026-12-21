// DualSense haptics over USB audio, as chiaki-ng desktop does it
// (StreamSession::ConnectHaptics / PushHapticsFrame):
//   input:  stereo s16 haptics from the PS5 at 3000 Hz (30 samples per 10 ms packet)
//   output: 4 channels at the context rate (48 kHz): 1+2 silent, 3+4 = haptics L/R,
//           which drive the DualSense's left/right voice-coil actuators
//   at most 60 ms queued, so haptics never fall behind the game after a stall
const SRC_RATE = 3000;

class HapticsPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = sampleRate; // 1 s ring
    this.l = new Float32Array(this.cap);
    this.r = new Float32Array(this.cap);
    this.read = 0; this.write = 0; this.filled = 0;
    this.max = Math.round(sampleRate * 0.06);
    this.ratio = sampleRate / SRC_RATE;
    this.prevL = 0; this.prevR = 0;
    this.gain = 1;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d.gain !== undefined) this.gain = d.gain;
      else if (d.reset) { this.read = this.write = this.filled = 0; this.prevL = this.prevR = 0; }
      else if (d.pcm) this.push(d.pcm);
    };
  }

  // linear-interpolating upsample, continuous across packets
  push(pcm) {
    const n = pcm.length >> 1;
    for (let i = 0; i < n; i++) {
      const L = pcm[2 * i] / 32768, R = pcm[2 * i + 1] / 32768;
      for (let k = 1; k <= this.ratio; k++) {
        const t = k / this.ratio;
        this.l[this.write] = this.prevL + (L - this.prevL) * t;
        this.r[this.write] = this.prevR + (R - this.prevR) * t;
        this.write = (this.write + 1) % this.cap;
      }
      this.prevL = L; this.prevR = R;
    }
    this.filled = Math.min(this.cap, this.filled + n * this.ratio);
    if (this.filled > this.max) { // drop the oldest: keep at most 60 ms queued
      const skip = this.filled - this.max;
      this.read = (this.read + skip) % this.cap;
      this.filled -= skip;
    }
  }

  process(_in, outputs) {
    const out = outputs[0];
    if (out.length < 4) return true;
    const n = out[0].length, g = this.gain;
    const take = Math.min(n, this.filled);
    for (let i = 0; i < take; i++) {
      out[2][i] = Math.max(-1, Math.min(1, this.l[this.read] * g));
      out[3][i] = Math.max(-1, Math.min(1, this.r[this.read] * g));
      this.read = (this.read + 1) % this.cap;
    }
    this.filled -= take;
    // channels 1+2 and any shortfall stay zero (outputs are pre-zeroed)
    return true;
  }
}
registerProcessor('haptics-player', HapticsPlayer);
