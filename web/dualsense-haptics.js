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

  // Every audio output the browser can see (labels need mic permission).
  static async outputs(ask = false) {
    if (!DualSenseHapticsAudio.supported()) return [];
    let ds = await navigator.mediaDevices.enumerateDevices();
    if (ask && !ds.some((d) => d.label)) {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      st.getTracks().forEach((t) => t.stop());
      ds = await navigator.mediaDevices.enumerateDevices();
    }
    return ds.filter((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  }

  // Returns the DualSense's audio output, or null. With ask=true, requests
  // microphone permission if needed so device names become visible.
  // preferred: a device label chosen by hand in Haptics diagnostics.
  static async findDevice(ask = false, preferred = '') {
    const outs = await DualSenseHapticsAudio.outputs(ask);
    if (preferred) { const m = outs.find((d) => d.label === preferred); if (m) return m; }
    // "Wireless Controller" alone also matches e.g. "Xbox Wireless Controller" headsets
    const cands = outs.filter((d) => NEEDLE.test(d.label) && !/xbox|xinput/i.test(d.label));
    return cands.find((d) => /DualSense/i.test(d.label)) || cands[0] || null;
  }

  get active() { return !!this.node; }

  async open(device) {
    await this.close();
    // route to the DualSense from the start (sinkId option, Chrome 110+), then
    // confirm it really is routed there and not to the default speakers
    let ctx;
    try { ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive', sinkId: device.deviceId }); }
    catch { ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' }); }
    try {
      if (ctx.sinkId !== device.deviceId) await ctx.setSinkId(device.deviceId);
      if (ctx.sinkId !== device.deviceId) throw new Error(`the browser kept the audio on the default output instead of “${device.label}”`);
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
      this.ctx = ctx; this.node = node; this.device = device; this.lastError = null;
      return true;
    } catch (e) {
      this.lastError = e.message;
      ctx.close().catch(() => {});
      throw e;
    }
  }

  // Diagnostics: a plain tone on chosen output channels (0-based) of the
  // DualSense audio device. Channels 0+1 are its speaker, 2+3 the actuators.
  tone(channels, { freq = 170, seconds = 0.8, level = 0.6 } = {}) {
    const ctx = this.ctx;
    if (!ctx) return false;
    ctx.resume().catch(() => {});
    const osc = new OscillatorNode(ctx, { frequency: freq });
    const amp = new GainNode(ctx, { gain: level });
    const merge = new ChannelMergerNode(ctx, { numberOfInputs: 4 });
    merge.channelInterpretation = 'discrete';
    osc.connect(amp);
    for (const ch of channels) amp.connect(merge, 0, ch);
    merge.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + seconds);
    osc.onended = () => { try { merge.disconnect(); } catch {} };
    return true;
  }

  // Chrome-side checks for haptics routing: permissions, policy, API support,
  // and what Chrome thinks the default / communications outputs are.
  static async chromeChecks() {
    const out = [];
    const ok = (good, text) => out.push(`${good ? '✔' : '✘'} ${text}`);
    ok(window.isSecureContext, `secure page (HTTPS): ${window.isSecureContext ? 'yes' : 'NO: audio device choice needs HTTPS'}`);
    let mic = 'unknown';
    try { mic = (await navigator.permissions.query({ name: 'microphone' })).state; } catch {}
    ok(mic === 'granted', `microphone permission: ${mic}${mic === 'granted' ? '' : ' (needed so Chrome shows audio device names; site settings → Microphone → Allow)'}`);
    const pol = document.permissionsPolicy || document.featurePolicy;
    if (pol?.allowsFeature) {
      ok(pol.allowsFeature('speaker-selection'), `page allowed to pick speakers (speaker-selection): ${pol.allowsFeature('speaker-selection') ? 'yes' : 'NO (server header)'}`);
      ok(pol.allowsFeature('microphone'), `page allowed to use the microphone: ${pol.allowsFeature('microphone') ? 'yes' : 'NO (server header)'}`);
    }
    const sink = typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype;
    ok(sink, `Chrome can route Web Audio to a chosen device (setSinkId): ${sink ? 'yes' : 'NO: update Chrome (110+)'}`);
    try {
      const ds = await navigator.mediaDevices.enumerateDevices();
      const outs = ds.filter((d) => d.kind === 'audiooutput');
      const def = outs.find((d) => d.deviceId === 'default'), com = outs.find((d) => d.deviceId === 'communications');
      out.push(`• Chrome's default output: ${def?.label || '(hidden)'}`);
      if (com) out.push(`• Windows communications output: ${com.label || '(hidden)'}`);
      const dsOut = outs.filter((d) => NEEDLE.test(d.label) && d.deviceId !== 'default' && d.deviceId !== 'communications');
      ok(dsOut.length > 0, `DualSense audio output visible to Chrome: ${dsOut.map((d) => d.label).join(', ') || 'NO (plug in by USB; check Windows Sound → Output)'}`);
      const ins = ds.filter((d) => d.kind === 'audioinput' && NEEDLE.test(d.label));
      if (ins.length) out.push(`• DualSense microphone: ${ins[0].label}`);
    } catch (e) { ok(false, `couldn't list audio devices: ${e.message}`); }
    out.push('• Windows can override where Chrome plays: Settings → System → Sound → Volume mixer → Chrome → Output device should be “Default”.');
    return out;
  }

  // what the browser actually opened
  info() {
    const c = this.ctx;
    if (!c) return `not open${this.lastError ? `: ${this.lastError}` : ''}`;
    const d = c.destination;
    return `${this.device?.label} · ${c.state} · ${c.sampleRate} Hz · device channels ${d.maxChannelCount}, using ${d.channelCount} (${d.channelInterpretation})`
      + ` · latency ${Math.round((c.baseLatency || 0) * 1000)}+${Math.round((c.outputLatency || 0) * 1000)} ms · routed to ${c.sinkId === this.device?.deviceId ? 'the device above' : c.sinkId ? 'ANOTHER device' : 'the DEFAULT output (wrong)'}`;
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
