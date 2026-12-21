'use strict';
// Import consoles and settings from every chiaki / chiaki-ng flavour:
//
//   qt-ini   chiaki-ng desktop "Export settings to file" (.ini) on Windows,
//            Linux, macOS and Steam Deck; also the raw Chiaki.conf of chiaki,
//            chiaki4deck and chiaki-ng on Linux (~/.config/Chiaki/Chiaki.conf).
//            Consoles + all settings that have a browser equivalent.
//   android  chiaki / chiaki-ng Android "Export Settings" JSON
//            ({"format":"chiaki-settings", ...}). Consoles only: the Android
//            app doesn't export its stream preferences.
//   switch   chiaki-ng Nintendo Switch chiaki.conf. Consoles, PSN Account-ID
//            and resolution/FPS.
//   web      chiaki-web's own JSON export.

const { parseIni, readArray } = require('./chiaki-ini');

const HEX32 = /^[0-9a-f]{32}$/;
const B64_ACC = /^[A-Za-z0-9+/]{11}=$/;
const PS5_TARGET_MIN = 1000000;
const TARGET_NAMES = { PS4_UNKNOWN: 0, PS4_8: 800, PS4_9: 900, PS4_10: 1000, PS5_UNKNOWN: 1000000, PS5_1: 1000100 };

const DEFAULT_BITRATE = { 360: 2000, 540: 6000, 720: 10000, 1080: 15000 };

// ------------------------------------------------------------------ helpers

const b64hex = (s, len) => {
  try {
    const b = Buffer.from(String(s || ''), 'base64');
    return b.length === len ? b.toString('hex') : null;
  } catch { return null; }
};
const macHex = (m) => {
  if (Buffer.isBuffer(m)) return m.length === 6 ? m.toString('hex') : null;
  const s = String(m || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  return s.length === 12 ? s : null;
};
const targetValue = (t) => (typeof t === 'number' ? t : t in TARGET_NAMES ? TARGET_NAMES[t] : parseInt(t, 10));
const bool = (v) => v === true || v === 'true' || v === '1' || v === 1;
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };

// Qt QKeySequence names (as stored in chiaki-ng's [keymap]) -> KeyboardEvent.code
const QT_KEY = {
  Return: 'Enter', Enter: 'Enter', Backspace: 'Backspace', Tab: 'Tab', Esc: 'Escape', Escape: 'Escape', Space: 'Space',
  Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown',
  Ins: 'Insert', Del: 'Delete', Home: 'Home', End: 'End', PgUp: 'PageUp', PgDown: 'PageDown',
  '\\': 'Backslash', '[': 'BracketLeft', ']': 'BracketRight', '=': 'Equal', '-': 'Minus', ';': 'Semicolon',
  "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '`': 'Backquote', '+': 'NumpadAdd', '*': 'NumpadMultiply',
  Shift: 'ShiftLeft', Ctrl: 'ControlLeft', Alt: 'AltLeft', Meta: 'MetaLeft', CapsLock: 'CapsLock',
  Print: 'PrintScreen', Pause: 'Pause', NumLock: 'NumLock', ScrollLock: 'ScrollLock', Menu: 'ContextMenu',
};
function qtKeyToCode(name) {
  if (typeof name !== 'string' || !name) return null;
  if (name in QT_KEY) return QT_KEY[name];
  if (/^[A-Z]$/i.test(name)) return 'Key' + name.toUpperCase();
  if (/^[0-9]$/.test(name)) return 'Digit' + name;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(name)) return name;
  return null;
}

// chiaki-ng [keymap] button names -> chiaki-web action ids, with chiaki-ng's
// built-in defaults (only changed keys are written to the file)
const KEYMAP = [
  ['cross', 'cross', 'Return'], ['moon', 'moon', 'Backspace'], ['box', 'box', '\\'], ['pyramid', 'pyramid', 'C'],
  ['d-pad_left', 'left', 'Left'], ['d-pad_right', 'right', 'Right'], ['d-pad_up', 'up', 'Up'], ['d-pad_down', 'down', 'Down'],
  ['l1', 'l1', '2'], ['r1', 'r1', '3'], ['l3', 'l3', '5'], ['r3', 'r3', '6'],
  ['options', 'options', 'O'], ['share', 'share', 'F'], ['touchpad', 'touchpad', 'T'], ['ps', 'ps', 'Esc'],
  ['l2', 'l2', '1'], ['r2', 'r2', '4'],
  ['left_stick_right', 'ls_right', ']'], ['left_stick_left', 'ls_left', '['],
  ['left_stick_up', 'ls_up', 'Ins'], ['left_stick_down', 'ls_down', 'Del'],
  ['right_stick_right', 'rs_right', '='], ['right_stick_left', 'rs_left', '-'],
  ['right_stick_up', 'rs_up', 'PgUp'], ['right_stick_down', 'rs_down', 'PgDown'],
];

// Settings with no browser equivalent, reported back so nothing is silently dropped
const NATIVE_ONLY = [
  [/^placebo|render_backend|vsync|vulkan|use_zero_copy|direct_frame_mapping|display_target|hw_decode_engine|^decoder$/, 'Renderer (libplacebo/Vulkan/zero-copy)'],
  [/^steamdeck|add_steam_shortcut/, 'Steam Deck options'],
  [/noise_suppress_level|echo_suppress_level/, 'Speech processing levels (the browser’s own processing is used)'],
  [/^dpad_touch/, 'Dpad Touchpad Emulation'],
  [/port_guessing/, 'Hole punching (remote over PSN)'],
  [/custom_resolution|zoom_factor|geometry/, 'Window size and zoom factor'],
  [/suspend_action/, 'Action On Suspend'],
  [/allow_joystick_background_events/, 'Background Controller Events'],
  [/psn_auth_token|psn_refresh_token/, 'PSN token (Account-ID is imported instead)'],
  [/(_ps4)$|codec_ps4/, 'PS4 profiles'],
  [/controller_mapping|vidpid/, 'SDL controller mappings'],
];

// ------------------------------------------------------------------ qt-ini (chiaki-ng desktop, Chiaki.conf)

function fromQtIni(text) {
  const sec = parseIni(text);
  const set = sec['settings'] || {};
  const manual = readArray(sec['manual_hosts']);
  const autoMac = macHex(set.auto_connect_mac);
  const autoOn = bool(set.automatic_connect);

  const consoles = [];
  let ps4Skipped = 0;
  for (const h of readArray(sec['registered_hosts'])) {
    const rk = h.rp_regist_key, key = h.rp_key;
    if (!Buffer.isBuffer(rk) || rk.length !== 16 || !Buffer.isBuffer(key) || key.length !== 16) continue;
    if (!(targetValue(h.target) >= PS5_TARGET_MIN)) { ps4Skipped++; continue; }
    const mac = macHex(h.server_mac);
    const m = manual.find((x) => mac && macHex(x.registered_mac) === mac);
    consoles.push({
      nickname: typeof h.server_nickname === 'string' ? h.server_nickname : 'PS5',
      mac, regist_key: rk.toString('hex'), morning: key.toString('hex'),
      host: m && typeof m.host === 'string' ? m.host : null,
      console_pin: /^\d{4}$/.test(String(h.console_pin || '')) ? String(h.console_pin) : '',
      auto_connect: autoOn && !!mac && mac === autoMac,
    });
  }
  const hidden = readArray(sec['hidden_hosts']).map((x) => macHex(x.server_mac)).filter(Boolean);

  // ---- settings
  const client = {}, applied = [], unsupported = new Set();
  const take = (label, fn) => { try { if (fn() !== false) applied.push(label); } catch {} };
  const has = (k) => k in set;

  if (has('disconnect_action')) take('Action On Disconnect', () => {
    const v = { ask: 'ask', sleep: 'sleep', nothing: 'nothing' }[set.disconnect_action];
    if (!v) return false; client.actionOnDisconnect = v;
  });
  if (has('audio_video_disabled')) take('Audio/Video', () => {
    client.audioVideo = ['both', 'no-audio', 'no-video', 'neither'][parseInt(set.audio_video_disabled, 10)] || 'both';
  });
  if (has('streamer_mode')) take('Streamer Mode', () => { client.streamerMode = bool(set.streamer_mode); });
  if (has('stream_menu_enabled')) take('Stream Menu Shortcut Enabled', () => { client.menuShortcut = bool(set.stream_menu_enabled); });
  if (['stream_menu_shortcut1', 'stream_menu_shortcut2', 'stream_menu_shortcut3', 'stream_menu_shortcut4'].some(has)) take('Stream Menu Combo', () => {
    const defaults = [9, 10, 11, 12];
    client.menuComboButtons = [1, 2, 3, 4].map((i, j) => {
      const v = has(`stream_menu_shortcut${i}`) ? parseInt(set[`stream_menu_shortcut${i}`], 10) : defaults[j];
      return v >= 1 && v <= 16 ? v : 0;
    });
  });
  if (has('hw_decoder')) take('Hardware Decoder', () => {
    client.hwDecoder = set.hw_decoder === 'none' ? 'software' : set.hw_decoder === 'auto' ? 'auto' : 'hardware';
  });
  if (has('window_type')) take('Window Type', () => {
    const t = set.window_type;
    client.windowType = t === 'Zoom' ? 'zoom' : t === 'Stretch' ? 'stretch' : 'fit';
    client.autoFullscreen = t === 'Fullscreen' || t === 'Zoom' || t === 'Stretch';
  });
  if (has('fullscreen_doubleclick')) take('Toggle Fullscreen on Double-click', () => { client.dblClickFullscreen = bool(set.fullscreen_doubleclick); });
  if (has('hide_cursor')) take('Hide Cursor during Stream', () => { client.hideCursor = bool(set.hide_cursor); });

  // Stream: Local / Remote PS5 profiles. chiaki-ng's defaults are 1080p / 720p, 60 fps, H265.
  const RES = { '360p': 360, '540p': 540, '720p': 720, '1080p': 1080 };
  const CODEC = { h264: 'h264', h265: 'h265', h265_hdr: 'h265hdr' };
  for (const [which, label, resDefault] of [['local', 'Local', 1080], ['remote', 'Remote', 720]]) {
    const keys = [`resolution_${which}_ps5`, `fps_${which}_ps5`, `bitrate_${which}_ps5`, `codec_${which}_ps5`];
    // older chiaki versions had a single profile: settings/resolution, fps, bitrate, codec
    const legacy = which === 'local' && !keys.some(has) && ['resolution', 'fps', 'bitrate', 'codec'].some(has);
    const k = legacy ? ['resolution', 'fps', 'bitrate', 'codec'] : keys;
    if (!k.some(has) && which === 'remote' && !legacy) continue;
    if (!k.some(has)) continue;
    take(`Stream ${label} profile`, () => {
      const res = RES[set[k[0]]] || resDefault;
      const fps = parseInt(set[k[1]], 10) === 30 ? 30 : 60;
      const br = parseInt(set[k[2]], 10);
      const codec = CODEC[set[k[3]]] || 'h265';
      client[which] = { res, fps, bitrate: br > 0 ? Math.max(2000, br) : DEFAULT_BITRATE[res], codec };
    });
  }

  if (has('audio_buffer_size')) take('Audio Buffer Size', () => {
    // bytes of 48 kHz 16-bit stereo; 0 means chiaki-ng's default (9600 = 50 ms)
    const b = parseInt(set.audio_buffer_size, 10) || 9600;
    client.audioBuffer = Math.max(20, Math.min(200, Math.round(b / 192 / 10) * 10));
  });
  if (has('audio_volume')) take('Audio Volume', () => {
    client.volume = Math.max(0, Math.min(100, Math.round((parseInt(set.audio_volume, 10) / 128) * 100)));
  });
  if (has('audio_out_device')) take('Output Device', () => {
    if (!set.audio_out_device) return false;
    client.outputDeviceName = String(set.audio_out_device); client.outputDevice = '';
  });
  if (has('audio_in_device')) take('Input Device', () => { if (!set.audio_in_device) return false; client.micDeviceName = String(set.audio_in_device); client.micDevice = ''; });
  if (has('start_mic_unmuted')) take('Start Mic Unmuted', () => { client.startMicUnmuted = bool(set.start_mic_unmuted); });
  if (has('enable_speech_processing')) take('Speech Processing', () => { client.speechProcessing = bool(set.enable_speech_processing); });
  if (has('wifi_dropped_notif_percent')) take('Weak Wifi Notification', () => {
    client.weakWifi = Math.max(1, Math.min(20, parseInt(set.wifi_dropped_notif_percent, 10) || 3));
  });
  if (has('packet_loss_reported_max') || has('packet_loss_max')) take('Packet Loss Reported Max', () => {
    let v = num(set.packet_loss_reported_max ?? set.packet_loss_max);
    if (v === null) return false;
    if (v <= 1) v *= 100;
    client.packetLossMax = Math.max(1, Math.min(20, Math.round(v)));
  });
  if (has('idr_on_fec_failure')) take('Request IDR Frame on FEC Failure', () => { client.idrOnFec = bool(set.idr_on_fec_failure); });
  if (has('show_stream_stats')) take('Show Stream Stats During Gameplay', () => { client.showStats = bool(set.show_stream_stats); });
  if (has('keyboard_enabled')) take('Keyboard as controller', () => { client.keyboardAsController = bool(set.keyboard_enabled); });
  if (has('mouse_touch_enabled')) take('Enable Mouse Touchpad', () => { client.mouseTouchpad = bool(set.mouse_touch_enabled); });
  if (has('buttons_by_pos')) take('Buttons By Position', () => { client.buttonsByPosition = bool(set.buttons_by_pos); });
  if (has('gyro_inverted')) take('Invert Gyro', () => { client.gyroInverted = bool(set.gyro_inverted); });
  if (has('haptic_override')) take('True Haptics Intensity', () => {
    const v = num(set.haptic_override);
    if (v === null) return false;
    client.hapticIntensity = Math.max(0, Math.min(200, Math.round((v * 100) / 10) * 10));
  });
  if (has('rumble_haptics_intensity')) take('Rumble Haptics', () => {
    const v = { Off: 'off', 'Very weak': 'veryweak', Weak: 'weak', Normal: 'normal', Strong: 'strong', 'Very Strong': 'verystrong' }[set.rumble_haptics_intensity];
    if (!v) return false; client.rumble = v;
  });

  // Keys: chiaki-ng's defaults plus whatever was changed in [keymap]
  const km = sec['keymap'] || {};
  if (Object.keys(set).length || Object.keys(km).length) take('Keys (keyboard mapping)', () => {
    const keys = {};
    for (const [ngName, id, def] of KEYMAP) keys[id] = qtKeyToCode(ngName in km ? km[ngName] : def) || '';
    client.keys = keys;
  });

  // Report everything else in [settings] that has no browser equivalent
  for (const k of Object.keys(set)) {
    for (const [re, label] of NATIVE_ONLY) if (re.test(k)) { unsupported.add(label); break; }
  }
  if (Object.keys(sec).some((s) => s.startsWith('placebo'))) unsupported.add('Renderer (libplacebo/Vulkan/zero-copy)');
  if (ps4Skipped) unsupported.add(`${ps4Skipped} PS4 console${ps4Skipped > 1 ? 's' : ''} (chiaki-web is PS5 only)`);

  const server = {};
  if ('log_verbose' in set) { server.verbose_logging = bool(set.log_verbose); applied.push('Verbose Logging'); }
  if (hidden.length) { server.hidden = hidden; applied.push('Hidden Consoles'); }
  if (autoOn && autoMac) applied.push('Auto-Connect');

  return {
    kind: 'chiaki-ng', label: 'chiaki-ng desktop settings (Qt .ini / Chiaki.conf)',
    consoles,
    psn_account_id: B64_ACC.test(set.psn_account_id || '') ? set.psn_account_id : null,
    client: Object.keys(client).length ? client : null,
    server,
    report: { applied, unsupported: [...unsupported] },
  };
}

// ------------------------------------------------------------------ Android JSON

function fromAndroid(j) {
  const s = j.settings || {};
  const manual = s.manual_hosts || [];
  const consoles = [];
  let ps4Skipped = 0;
  for (const h of s.registered_hosts || []) {
    if (!(targetValue(h.target) >= PS5_TARGET_MIN)) { ps4Skipped++; continue; }
    const regist_key = b64hex(h.rp_regist_key, 16), morning = b64hex(h.rp_key, 16);
    if (!regist_key || !morning) continue;
    const mac = macHex(h.server_mac);
    const m = manual.find((x) => mac && macHex(x.server_mac) === mac);
    consoles.push({ nickname: h.server_nickname || 'PS5', mac, regist_key, morning, host: m ? m.host : null, console_pin: '', auto_connect: false });
  }
  const unsupported = ['Stream preferences (the Android app doesn’t include them in its export)'];
  if (ps4Skipped) unsupported.push(`${ps4Skipped} PS4 console${ps4Skipped > 1 ? 's' : ''} (chiaki-web is PS5 only)`);
  return {
    kind: 'android', label: 'chiaki / chiaki-ng Android export',
    consoles, psn_account_id: null, client: null, server: {},
    report: { applied: ['Registered consoles', 'Manual hosts (IPs)'], unsupported },
  };
}

// ------------------------------------------------------------------ Nintendo Switch chiaki.conf

function fromSwitch(text) {
  const global = {}, hosts = [];
  let cur = global;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = /^\[(.*)\]$/.exec(line);
    if (sec) { cur = { _name: sec[1] }; hosts.push(cur); continue; }
    const m = /^([a-z_]+)\s*=\s*"?(.*?)"?$/.exec(line);
    if (m) cur[m[1]] = m[2];
  }
  const RES = { '360p': 360, '540p': 540, '720p': 720, '1080p': 1080 };
  const consoles = [];
  let ps4Skipped = 0;
  for (const h of hosts) {
    if (!(targetValue(h.target) >= PS5_TARGET_MIN)) { ps4Skipped++; continue; }
    const regist_key = b64hex(h.rp_regist_key, 16), morning = b64hex(h.rp_key, 16);
    if (!regist_key || !morning) continue;
    consoles.push({ nickname: h._name, mac: null, regist_key, morning, host: h.host_addr || null, console_pin: '', auto_connect: false });
  }
  const client = {}, applied = ['Registered consoles'];
  const firstRes = RES[global.video_resolution] || RES[(hosts.find((h) => h.video_resolution) || {}).video_resolution];
  const firstFps = parseInt(global.video_fps || (hosts.find((h) => h.video_fps) || {}).video_fps, 10);
  if (firstRes || firstFps) {
    const res = firstRes || 720, fps = firstFps === 30 ? 30 : 60;
    client.local = { res, fps, bitrate: DEFAULT_BITRATE[res], codec: 'auto' };
    applied.push('Resolution / FPS (as the Local profile)');
  }
  const acc = global.psn_account_id || (hosts.find((h) => h.psn_account_id) || {}).psn_account_id;
  if (B64_ACC.test(acc || '')) applied.push('PSN Account-ID');
  const unsupported = [];
  if (hosts.some((h) => 'haptic' in h) || 'haptic' in global) unsupported.push('Switch haptics');
  if (ps4Skipped) unsupported.push(`${ps4Skipped} PS4 console${ps4Skipped > 1 ? 's' : ''} (chiaki-web is PS5 only)`);
  return {
    kind: 'switch', label: 'chiaki-ng Nintendo Switch chiaki.conf',
    consoles, psn_account_id: B64_ACC.test(acc || '') ? acc : null,
    client: Object.keys(client).length ? client : null, server: {},
    report: { applied, unsupported },
  };
}

// ------------------------------------------------------------------ chiaki-web JSON

function fromWeb(j) {
  return {
    kind: 'web', label: 'chiaki-web settings export',
    consoles: (j.consoles || []).filter((c) => HEX32.test(c.regist_key || '') && HEX32.test(c.morning || '')),
    psn_account_id: j.psn_account_id || null,
    client: j.client || null,
    server: { verbose_logging: j.verbose_logging, hidden: j.hidden || [] },
    report: { applied: ['Consoles', 'PSN Account-ID', 'Browser settings', 'Server settings'], unsupported: [] },
  };
}

// ------------------------------------------------------------------ detect

function parseAnyExport(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!t) throw new Error('Empty file');
  if (t.startsWith('{')) {
    let j;
    try { j = JSON.parse(t); } catch { throw new Error('Not valid JSON'); }
    if (j.chiaki_web_export) return fromWeb(j);
    if (j.format === 'chiaki-settings' || (j.settings && j.settings.registered_hosts)) return fromAndroid(j);
    throw new Error('Unrecognised JSON: expected a chiaki-web or chiaki Android settings export');
  }
  // Qt INI has [registered_hosts]/[settings] and "1\key=" array entries;
  // the Switch file has [Console] sections with host_addr = "..."
  if (/^\s*host_addr\s*=/m.test(t) && !/^\[registered_hosts\]/m.test(t)) return fromSwitch(t);
  if (/^\[(registered_hosts|settings|General|keymap|manual_hosts)\]/m.test(t) || /^\d+\\[a-z_]+=/m.test(t)) {
    const r = fromQtIni(t);
    if (!r.consoles.length && !r.client) throw new Error('No PS5 or settings found in that chiaki-ng file');
    return r;
  }
  throw new Error('Unrecognised file: expected chiaki-ng .ini / Chiaki.conf, chiaki Android .json, Switch chiaki.conf, or chiaki-web .json');
}

module.exports = { parseAnyExport, qtKeyToCode };
