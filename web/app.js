import { DualSenseHID, BTN } from './dualsense.js';

// ------------------------------------------------------------------ presets
// The PS5 encodes at whatever profile the session asks for, so "cellular" is
// simply a lower resolution/fps/bitrate requested at connect time. Changing it
// means a quick reconnect (the PS5 can't switch profiles mid-session).
const PRESETS = [
  { id: 'lan',      label: 'LAN · 1080p60 · 15 Mbps',     res: 1080, fps: 60, bitrate: 15000 },
  { id: 'wifi',     label: 'Fast VPN · 720p60 · 10 Mbps', res: 720,  fps: 60, bitrate: 10000 },
  { id: 'lte',      label: 'Cellular · 720p30 · 5 Mbps',  res: 720,  fps: 30, bitrate: 5000 },
  { id: 'cell',     label: 'Cellular · 540p30 · 3 Mbps',  res: 540,  fps: 30, bitrate: 3000 },
  { id: 'cell-low', label: 'Weak signal · 360p30 · 1.5 Mbps', res: 360, fps: 30, bitrate: 1500 },
];

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem('cw.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('cw.' + k, JSON.stringify(v)); } catch {} },
};

const settings = {
  preset: store.get('preset', 'wifi'),
  codec: store.get('codec', 'auto'),
  autoDown: store.get('autoDown', true),
  custom: store.get('custom', { res: 720, fps: 60, bitrate: 8000 }),
};

function currentProfile() {
  if (settings.preset === 'custom') return { ...settings.custom };
  return { ...(PRESETS.find((p) => p.id === settings.preset) || PRESETS[1]) };
}

// ------------------------------------------------------------------ UI basics

function toast(msg, ms = 3500) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}

function show(view) {
  for (const v of ['login-view', 'home-view', 'stream-view']) $(v).hidden = v !== view;
}

async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: 'same-origin', ...opts });
  if (r.status === 401) { show('login-view'); throw new Error('login required'); }
  return r.json();
}

// ------------------------------------------------------------------ login / home

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: $('password').value }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.ok) { $('password').value = ''; refreshStatus(); }
  else $('login-error').textContent = j.error || 'Login failed';
});

async function refreshStatus() {
  let s;
  try { s = await api('/api/status'); } catch { return; }
  show('home-view');
  if (!s.registered) {
    $('ps5-state').textContent = 'Not registered — run "node server.js register" on the server';
    $('connect-btn').disabled = true;
    return;
  }
  $('ps5-name').textContent = s.nickname || 'PS5';
  const label = { ready: 'On', standby: 'Rest mode', offline: 'Not responding', unknown: 'Unknown' };
  $('ps5-state').textContent = (label[s.state] || s.state) + (s.app ? ` · ${s.app}` : '') + (s.busy ? ' · streaming elsewhere' : '');
  $('wake-btn').hidden = s.state !== 'standby';
  $('connect-btn').disabled = false;
}

$('wake-btn').addEventListener('click', async () => {
  await api('/api/wake', { method: 'POST' });
  toast('Wake-up sent. The PS5 takes ~15 s to boot.');
  setTimeout(refreshStatus, 15000);
});
$('logout-btn').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }).catch(() => {}); show('login-view'); });

function buildSettingsUI() {
  for (const sel of [$('preset'), $('preset-live')]) {
    sel.innerHTML = '';
    for (const p of PRESETS) sel.add(new Option(p.label, p.id));
    sel.add(new Option('Custom', 'custom'));
    sel.value = settings.preset;
  }
  $('codec').value = settings.codec;
  $('auto-down').checked = settings.autoDown;
  $('custom-res').value = settings.custom.res;
  $('custom-fps').value = settings.custom.fps;
  $('custom-bitrate').value = settings.custom.bitrate;
  $('custom-row').hidden = settings.preset !== 'custom';
}
function saveSettingsFromUI(sourceSelect) {
  settings.preset = sourceSelect.value;
  settings.codec = $('codec').value;
  settings.autoDown = $('auto-down').checked;
  settings.custom = {
    res: +$('custom-res').value, fps: +$('custom-fps').value,
    bitrate: Math.max(500, Math.min(50000, +$('custom-bitrate').value || 8000)),
  };
  for (const [k, v] of Object.entries(settings)) store.set(k, v);
  $('preset').value = $('preset-live').value = settings.preset;
  $('custom-row').hidden = settings.preset !== 'custom';
}
for (const id of ['preset', 'codec', 'auto-down', 'custom-res', 'custom-fps', 'custom-bitrate'])
  $(id).addEventListener('change', () => saveSettingsFromUI($('preset')));
$('preset-live').addEventListener('change', () => {
  saveSettingsFromUI($('preset-live'));
  if (session) session.reconnect('Switching quality…');
});

// ------------------------------------------------------------------ input

const input = {
  hid: null,
  pad: { buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0, touches: [{ active: false, x: 0, y: 0 }, { active: false, x: 0, y: 0 }] },
  keys: new Set(),
  lastSent: '',
};

function updateControllerLabel() {
  const gp = [...navigator.getGamepads()].filter(Boolean);
  let txt = 'No controller — keyboard works (see ?)';
  if (input.hid?.device) txt = `${input.hid.name} · full support`;
  else if (gp.length) txt = `${gp[0].id.replace(/\(.*?\)/g, '').trim()} · buttons & sticks`;
  for (const el of document.querySelectorAll('.controller-label')) el.textContent = txt;
  $('hid-btn').hidden = !DualSenseHID.supported() || !!input.hid?.device;
}
window.addEventListener('gamepadconnected', updateControllerLabel);
window.addEventListener('gamepaddisconnected', updateControllerLabel);

async function attachHid(device) {
  const ds = new DualSenseHID({
    onState: (s) => { input.pad = s; sendPad(); },
    onMotion: (g, a) => session?.sendMotion(g, a),
    onDisconnect: () => { input.hid = null; updateControllerLabel(); toast('DualSense disconnected'); },
  });
  await ds.open(device);
  input.hid = ds;
  updateControllerLabel();
  toast(`${ds.name} connected: touchpad, motion, rumble and adaptive triggers on`);
}
$('hid-btn').addEventListener('click', async () => {
  try {
    const dev = await DualSenseHID.request();
    if (dev) await attachHid(dev);
  } catch (e) { toast('Could not open controller: ' + e.message); }
});

// Gamepad API (any controller, including DualSense over Bluetooth on phones/Quest)
function readGamepad() {
  const gp = [...navigator.getGamepads()].find((g) => g && g.connected);
  if (!gp) return null;
  const b = (i) => !!gp.buttons[i]?.pressed;
  const v = (i) => gp.buttons[i]?.value || 0;
  const ax = (i) => Math.max(-32768, Math.min(32767, Math.round((gp.axes[i] || 0) * 32767)));
  let buttons = 0;
  const map = [[0, BTN.CROSS], [1, BTN.MOON], [2, BTN.BOX], [3, BTN.PYRAMID], [4, BTN.L1], [5, BTN.R1],
    [8, BTN.SHARE], [9, BTN.OPTIONS], [10, BTN.L3], [11, BTN.R3], [12, BTN.UP], [13, BTN.DOWN],
    [14, BTN.LEFT], [15, BTN.RIGHT], [16, BTN.PS], [17, BTN.TOUCHPAD]];
  for (const [i, bit] of map) if (b(i)) buttons |= bit;
  return {
    buttons, l2: Math.round(v(6) * 255), r2: Math.round(v(7) * 255),
    lx: ax(0), ly: ax(1), rx: ax(2), ry: ax(3),
    touches: [{ active: false, x: 0, y: 0 }, { active: false, x: 0, y: 0 }],
    _gp: gp,
  };
}

// Keyboard fallback for testing without a controller
const KEYMAP = {
  KeyJ: BTN.CROSS, KeyK: BTN.MOON, KeyU: BTN.BOX, KeyI: BTN.PYRAMID,
  ArrowUp: BTN.UP, ArrowDown: BTN.DOWN, ArrowLeft: BTN.LEFT, ArrowRight: BTN.RIGHT,
  KeyQ: BTN.L1, KeyE: BTN.R1, KeyZ: BTN.L3, KeyX: BTN.R3,
  Enter: BTN.OPTIONS, Backspace: BTN.SHARE, KeyT: BTN.TOUCHPAD, KeyP: BTN.PS,
};
window.addEventListener('keydown', (e) => {
  if (!session || e.target.tagName === 'INPUT') return;
  if (KEYMAP[e.code] || ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Digit1', 'Digit3'].includes(e.code)) {
    input.keys.add(e.code); e.preventDefault();
  }
});
window.addEventListener('keyup', (e) => input.keys.delete(e.code));
function readKeyboard() {
  if (!input.keys.size) return null;
  let buttons = 0;
  for (const k of input.keys) if (KEYMAP[k]) buttons |= KEYMAP[k];
  const k = (c) => input.keys.has(c);
  return {
    buttons, l2: k('Digit1') ? 255 : 0, r2: k('Digit3') ? 255 : 0,
    lx: (k('KeyD') - k('KeyA')) * 32767, ly: (k('KeyS') - k('KeyW')) * 32767, rx: 0, ry: 0,
    touches: [{ active: false, x: 0, y: 0 }, { active: false, x: 0, y: 0 }],
  };
}

function encodePad(p) {
  const b = new ArrayBuffer(25);
  const v = new DataView(b);
  v.setUint8(0, 1);
  v.setUint32(1, p.buttons >>> 0, true);
  v.setUint8(5, p.l2); v.setUint8(6, p.r2);
  v.setInt16(7, p.lx, true); v.setInt16(9, p.ly, true);
  v.setInt16(11, p.rx, true); v.setInt16(13, p.ry, true);
  p.touches.forEach((t, i) => {
    v.setUint8(15 + i * 5, t.active ? 1 : 0);
    v.setUint16(16 + i * 5, t.x, true);
    v.setUint16(18 + i * 5, t.y, true);
  });
  return b;
}

function sendPad() {
  if (!session) return;
  // HID pad takes priority; otherwise Gamepad API, then keyboard; OR them so
  // keyboard shortcuts still work while a pad is connected.
  let p = input.hid?.device ? input.pad : (readGamepad() || null);
  const kb = readKeyboard();
  if (!p) p = kb || { ...input.pad, buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 };
  else if (kb) p = { ...p, buttons: p.buttons | kb.buttons, l2: Math.max(p.l2, kb.l2), r2: Math.max(p.r2, kb.r2) };
  const enc = encodePad(p);
  const key = new Uint8Array(enc).join(',');
  if (key === input.lastSent) return;
  input.lastSent = key;
  session.sendBinary(enc);
}

function inputLoop() {
  if (!input.hid?.device) sendPad();
  requestAnimationFrame(inputLoop);
}
// rAF stops in background tabs; poll at a lower rate as a backstop
setInterval(() => { if (!input.hid?.device) sendPad(); }, 16);

// ------------------------------------------------------------------ stream session

let session = null;

function h264CodecString(data) {
  for (let i = 0; i + 4 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && (data[i + 3] & 0x1f) === 7) {
      const hex = (x) => x.toString(16).padStart(2, '0');
      return `avc1.${hex(data[i + 4])}${hex(data[i + 5])}${hex(data[i + 6])}`;
    }
  }
  return 'avc1.640033';
}

class StreamSession {
  constructor(profile, codec) {
    this.profile = profile;
    this.codec = codec;
    this.canvas = $('video');
    this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.decoder = null;
    this.needKey = true;
    this.audioDecoder = null;
    this.audioTs = 0;
    this.stats = { frames: 0, bytes: 0, dropped: 0, rtt: 0, congestion: [] };
    this.closedByUser = false;
    this.wakeLock = null;
  }

  async start() {
    show('stream-view');
    $('stream-status').textContent = 'Connecting to PS5…';
    $('stream-status').hidden = false;
    await this.setupAudio();
    const p = this.profile;
    const q = new URLSearchParams({ res: p.res, fps: p.fps, bitrate: p.bitrate, codec: this.codec });
    this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?${q}`);
    this.ws.binaryType = 'arraybuffer';
    this.ws.onmessage = (e) => (typeof e.data === 'string' ? this.onEvent(JSON.parse(e.data)) : this.onMedia(new Uint8Array(e.data)));
    this.ws.onclose = () => this.onClosed();
    this.pingTimer = setInterval(() => this.sendJson({ cmd: 'ping', t: performance.now() }), 2000);
    this.statsTimer = setInterval(() => this.updateStats(), 1000);
    try { this.wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  }

  sendJson(o) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(o)); }
  sendBinary(b) { if (this.ws?.readyState === 1) this.ws.send(b); }
  sendMotion(g, a) {
    const b = new ArrayBuffer(25);
    const v = new DataView(b);
    v.setUint8(0, 2);
    [...g, ...a].forEach((x, i) => v.setFloat32(1 + i * 4, x, true));
    this.sendBinary(b);
  }

  // ---- events
  onEvent(ev) {
    switch (ev.type) {
      case 'starting':
        $('stream-status').textContent = `Starting ${ev.width}×${ev.height} @ ${ev.fps} fps, ${(ev.bitrate / 1000).toFixed(1)} Mbps…`;
        break;
      case 'connected':
        $('stream-status').hidden = true;
        input.lastSent = '';
        sendPad();
        break;
      case 'audio_header': this.configureAudio(ev); break;
      case 'login_pin': {
        const pin = prompt(ev.incorrect ? 'Wrong PIN. Enter the PS5 Remote Play PIN:' : 'Enter the PS5 Remote Play PIN:');
        if (pin) this.sendJson({ cmd: 'pin', pin });
        break;
      }
      case 'rumble':
        if (input.hid?.device) input.hid.setRumble(ev.left, ev.right);
        else this.gamepadRumble(ev.left, ev.right);
        break;
      case 'triggers': input.hid?.device && input.hid.setTriggers(ev.type_left, ev.left, ev.type_right, ev.right); break;
      case 'led': input.hid?.device && input.hid.setLed(ev.r, ev.g, ev.b); break;
      case 'player_index': input.hid?.device && input.hid.setPlayer(ev.index); break;
      case 'congestion': this.onCongestion(); break;
      case 'pong': this.stats.rtt = performance.now() - ev.t; break;
      case 'quit':
        this.quitReason = ev.reason + (ev.detail ? `: ${ev.detail}` : '');
        this.quitError = ev.error;
        break;
    }
  }

  gamepadRumble(left, right) {
    const gp = [...navigator.getGamepads()].find((g) => g?.vibrationActuator);
    gp?.vibrationActuator.playEffect('dual-rumble', {
      duration: 120, strongMagnitude: left / 255, weakMagnitude: right / 255,
    }).catch(() => {});
  }

  onCongestion() {
    const now = Date.now();
    this.stats.congestion = this.stats.congestion.filter((t) => now - t < 15000);
    this.stats.congestion.push(now);
    if (!settings.autoDown || settings.preset === 'custom' || this.stats.congestion.length < 3) {
      toast('Connection can’t keep up — try a lower quality');
      return;
    }
    const idx = PRESETS.findIndex((p) => p.id === settings.preset);
    if (idx >= 0 && idx < PRESETS.length - 1) {
      settings.preset = PRESETS[idx + 1].id;
      store.set('preset', settings.preset);
      $('preset').value = $('preset-live').value = settings.preset;
      this.reconnect(`Network too slow — dropping to ${PRESETS[idx + 1].label}`);
    }
  }

  // ---- video
  async configureVideo(keyData) {
    const config = {
      codec: this.codec === 'h264' ? h264CodecString(keyData)
        : this.codec === 'h265hdr' ? 'hev1.2.4.L153.B0' : 'hev1.1.6.L153.B0',
      optimizeForLatency: true,
      hardwareAcceleration: 'prefer-hardware',
    };
    let sup = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
    if (!sup.supported) {
      delete config.hardwareAcceleration;
      sup = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
    }
    if (!sup.supported) {
      this.fail(`This browser can't decode ${config.codec}. Pick H.264 in settings.`);
      return false;
    }
    this.decoder = new VideoDecoder({
      output: (frame) => this.drawFrame(frame),
      error: (e) => {
        console.warn('decoder error', e);
        this.decoder = null; this.needKey = true;
        this.sendJson({ cmd: 'idr' });
      },
    });
    this.decoder.configure(config);
    return true;
  }

  drawFrame(frame) {
    if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
      this.canvas.width = frame.displayWidth;
      this.canvas.height = frame.displayHeight;
    }
    this.ctx.drawImage(frame, 0, 0);
    frame.close();
    this.stats.frames++;
  }

  async onMedia(buf) {
    this.stats.bytes += buf.length;
    if (buf[0] === 1) {
      const isKey = (buf[1] & 1) === 1;
      const data = buf.subarray(6);
      if (this.needKey) {
        if (!isKey) return;
        if (!this.decoder) {
          if (this.configuring) return;
          this.configuring = true;
          const ok = await this.configureVideo(data);
          this.configuring = false;
          if (!ok) return;
        }
        this.needKey = false;
      }
      // Decoder falling behind (slow device): skip to next keyframe rather than lag
      if (this.decoder.decodeQueueSize > 4 && !isKey) {
        this.stats.dropped++; this.needKey = true; this.sendJson({ cmd: 'idr' });
        return;
      }
      try {
        this.decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: performance.now() * 1000, data }));
      } catch (e) {
        console.warn(e); this.needKey = true; this.sendJson({ cmd: 'idr' });
      }
    } else if (buf[0] === 2 && this.audioDecoder?.state === 'configured') {
      this.audioDecoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: this.audioTs, data: buf.subarray(1) }));
      this.audioTs += this.audioFrameUs;
    }
  }

  // ---- audio
  async setupAudio() {
    this.actx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    await this.actx.audioWorklet.addModule('audio-worklet.js');
    this.player = new AudioWorkletNode(this.actx, 'pcm-player', { outputChannelCount: [2] });
    this.player.connect(this.actx.destination);
    await this.actx.resume();
  }

  configureAudio({ channels, rate, frame_size }) {
    if (!('AudioDecoder' in window)) { toast('No audio: this browser lacks WebCodecs audio'); return; }
    this.audioFrameUs = (frame_size / rate) * 1e6;
    this.audioDecoder?.close?.();
    this.audioDecoder = new AudioDecoder({
      output: (ad) => {
        const planes = [];
        for (let c = 0; c < ad.numberOfChannels; c++) {
          const p = new Float32Array(ad.numberOfFrames);
          ad.copyTo(p, { planeIndex: c, format: 'f32-planar' });
          planes.push(p);
        }
        ad.close();
        this.player.port.postMessage({ planes }, planes.map((p) => p.buffer));
      },
      error: (e) => console.warn('audio decoder', e),
    });
    this.audioDecoder.configure({ codec: 'opus', sampleRate: rate, numberOfChannels: channels });
  }

  // ---- lifecycle
  updateStats() {
    const s = this.stats;
    $('stats').textContent =
      `${s.frames} fps · ${((s.bytes * 8) / 1e6).toFixed(1)} Mbps · RTT ${s.rtt.toFixed(0)} ms` +
      (s.dropped ? ` · ${s.dropped} skipped` : '') + ` · ${this.profile.res}p${this.profile.fps} ${this.codec.toUpperCase()}`;
    s.frames = 0; s.bytes = 0;
  }

  reconnect(msg) {
    toast(msg);
    this.closedByUser = true;
    this.teardown();
    setTimeout(() => startStream(), 1500); // give the PS5 a moment to release the session
  }

  stop() { this.closedByUser = true; this.sendJson({ cmd: 'stop' }); setTimeout(() => this.teardown(), 500); }

  fail(msg) { this.quitReason = msg; this.quitError = true; this.closedByUser = false; this.teardown(); }

  onClosed() {
    if (this.closedByUser) return;
    this.teardown();
  }

  teardown() {
    if (this.tornDown) return;
    this.tornDown = true;
    clearInterval(this.pingTimer); clearInterval(this.statsTimer);
    try { this.ws?.close(); } catch {}
    try { this.decoder?.close(); } catch {}
    try { this.audioDecoder?.close(); } catch {}
    try { this.actx?.close(); } catch {}
    try { this.wakeLock?.release(); } catch {}
    input.hid?.resetEffects();
    if (session === this) session = null;
    if (!this.closedByUser || this.quitError) {
      show('home-view');
      if (this.quitReason) toast(this.quitError ? `Disconnected — ${this.quitReason}` : this.quitReason, 6000);
      refreshStatus();
    } else if (!session) {
      show('home-view'); refreshStatus();
    }
  }
}

// "auto": H.265 like chiaki-ng's PS5 default when this browser can decode it
// in hardware (about 30-40% less bandwidth), otherwise H.264.
async function resolveCodec() {
  if (settings.codec !== 'auto') return settings.codec;
  try {
    const r = await VideoDecoder.isConfigSupported({ codec: 'hev1.1.6.L153.B0', hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true });
    return r.supported ? 'h265' : 'h264';
  } catch { return 'h264'; }
}

async function startStream() {
  if (!('VideoDecoder' in window)) {
    toast('This browser has no WebCodecs. Use Chrome, Edge, or the Quest browser over HTTPS.', 8000);
    return;
  }
  session = new StreamSession(currentProfile(), await resolveCodec());
  await session.start();
}

$('connect-btn').addEventListener('click', () => startStream());
$('disconnect-btn').addEventListener('click', () => session?.stop());
$('ps-btn').addEventListener('click', () => session?.sendJson({ cmd: 'home' }));
$('fullscreen-btn').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else $('stream-view').requestFullscreen({ navigationUI: 'hide' }).then(() => screen.orientation?.lock?.('landscape').catch(() => {})).catch(() => {});
});
$('stats-btn').addEventListener('click', () => { $('stats').hidden = !$('stats').hidden; });
$('help-btn').addEventListener('click', () => { $('help').hidden = !$('help').hidden; });

// auto-hide stream toolbar
let toolbarTimer;
function pokeToolbar() {
  $('toolbar').classList.add('visible');
  clearTimeout(toolbarTimer);
  toolbarTimer = setTimeout(() => $('toolbar').classList.remove('visible'), 3000);
}
$('stream-view').addEventListener('pointermove', pokeToolbar);
$('stream-view').addEventListener('pointerdown', pokeToolbar);

// ------------------------------------------------------------------ boot

buildSettingsUI();
updateControllerLabel();
requestAnimationFrame(inputLoop);
DualSenseHID.findGranted().then((d) => d && attachHid(d)).catch(() => {});
if (!window.isSecureContext) toast('Not a secure context: open this page over HTTPS or streaming won’t work.', 10000);
refreshStatus();
