// Plays the PS5's DualSense haptics on a USB-connected DualSense, through its
// own 4-channel USB audio device, the way chiaki-ng desktop does.
//
// Finding the device: browsers only reveal audio device names after the page
// has microphone permission, so enabling this asks for it once (the DualSense
// has a mic, and the permission is only used to read device names).

const NEEDLE = /DualSense|Wireless Controller/i; // chiaki-ng's DUALSENSE_AUDIO_DEVICE_NEEDLE (Windows / Linux)

export class DualSenseHapticsAudio {
  constructor() { this.ctx = null; this.node = null; this.device = null; this.gain = 1; }

  static supported() {
    return typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype && !!navigator.mediaDevices?.enumerateDevices;
  }

  static async permissionState() {
    try { return (await navigator.permissions.query({ name: 'microphone' })).state; } catch { return 'prompt'; }
  }

  // Returns the DualSense's audio output, or null. With ask=true, requests
  // microphone permission if needed so device names become visible.
  static async findDevice(ask = false) {
    if (!DualSenseHapticsAudio.supported()) return null;
    let ds = await navigator.mediaDevices.enumerateDevices();
    const labelsHidden = !ds.some((d) => d.label);
    if (labelsHidden && ask) {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      st.getTracks().forEach((t) => t.stop());
      ds = await navigator.mediaDevices.enumerateDevices();
    }
    return ds.find((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications' && NEEDLE.test(d.label)) || null;
  }

  get active() { return !!this.node; }

  async open(device) {
    await this.close();
    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    try {
      await ctx.setSinkId(device.deviceId);
      const max = ctx.destination.maxChannelCount;
      if (max < 4) {
        throw new Error(`the DualSense audio device opened with ${max} channels; set it to 4 channels `
          + '(Windows: Sound settings → DualSense → Quadraphonic; macOS: Audio MIDI Setup → quadraphonic; Linux: profile “Analog Surround 4.0”)');
      }
      ctx.destination.channelCount = 4;
      ctx.destination.channelCountMode = 'explicit';
      ctx.destination.channelInterpretation = 'discrete';
      await ctx.audioWorklet.addModule('haptics-worklet.js');
      const node = new AudioWorkletNode(ctx, 'haptics-player', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [4],
        channelCount: 4, channelCountMode: 'explicit', channelInterpretation: 'discrete',
      });
      node.connect(ctx.destination);
      node.port.postMessage({ gain: this.gain });
      ctx.resume().catch(() => {}); // never await: it can stay pending without a gesture
      this.ctx = ctx; this.node = node; this.device = device;
      return true;
    } catch (e) {
      ctx.close().catch(() => {});
      throw e;
    }
  }

  setGain(g) { this.gain = g; this.node?.port.postMessage({ gain: g }); }
  push(bytes) {
    if (!this.node) return;
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    // copy: the websocket buffer is reused/neutered by the transfer
    const pcm = new Int16Array(bytes.byteLength >> 1);
    new Uint8Array(pcm.buffer).set(bytes.subarray(0, pcm.byteLength));
    this.node.port.postMessage({ pcm }, [pcm.buffer]);
  }
  reset() { this.node?.port.postMessage({ reset: true }); }

  // 0.4 s test buzz on both actuators, paced in 10 ms packets like the PS5 sends
  test() {
    if (!this.node) return;
    const pcm = new Int16Array(2 * 1200);
    for (let i = 0; i < 1200; i++) { const v = Math.round(20000 * Math.sin((2 * Math.PI * 170 * i) / 3000)); pcm[2 * i] = v; pcm[2 * i + 1] = v; }
    let off = 0;
    const t = setInterval(() => {
      if (off >= pcm.length || !this.node) { clearInterval(t); return; }
      this.push(new Uint8Array(pcm.buffer, off * 2, 120)); off += 60;
    }, 10);
  }

  async close() {
    try { this.node?.disconnect(); } catch {}
    try { await this.ctx?.close(); } catch {}
    this.ctx = this.node = this.device = null;
  }
}
