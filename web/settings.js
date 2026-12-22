// Per-browser settings, organized like chiaki-ng's Settings dialog tabs.
// Console list, PSN Account-ID and verbose logging live on the server instead
// (they're shared by every device).

export const QUALITY_LADDER = [
  { label: '1080p60 · 15 Mbps', res: 1080, fps: 60, bitrate: 15000 },
  { label: '720p60 · 10 Mbps', res: 720, fps: 60, bitrate: 10000 },
  { label: '720p30 · 5 Mbps (cellular)', res: 720, fps: 30, bitrate: 5000 },
  { label: '540p30 · 3 Mbps (cellular)', res: 540, fps: 30, bitrate: 3000 },
  { label: '360p30 · 2 Mbps (weak signal)', res: 360, fps: 30, bitrate: 2000 },
];

// chiaki-ng's lowest bitrate (its bitrate slider starts at 2 Mbps); lower makes the PS5 stream glitch
export const MIN_BITRATE = 2000;

// chiaki-ng's default bitrate for each resolution preset
export const DEFAULT_BITRATE = { 360: 2000, 540: 6000, 720: 10000, 1080: 15000 };

export const ACTIONS = [
  ['cross', '✕ Cross'], ['moon', '○ Circle'], ['box', '□ Square'], ['pyramid', '△ Triangle'],
  ['up', 'D-pad Up'], ['down', 'D-pad Down'], ['left', 'D-pad Left'], ['right', 'D-pad Right'],
  ['l1', 'L1'], ['r1', 'R1'], ['l2', 'L2'], ['r2', 'R2'], ['l3', 'L3'], ['r3', 'R3'],
  ['options', 'Options'], ['share', 'Create'], ['touchpad', 'Touchpad click'], ['ps', 'PS'],
  ['ls_up', 'Left stick up'], ['ls_down', 'Left stick down'], ['ls_left', 'Left stick left'], ['ls_right', 'Left stick right'],
  ['rs_up', 'Right stick up'], ['rs_down', 'Right stick down'], ['rs_left', 'Right stick left'], ['rs_right', 'Right stick right'],
];

export const DEFAULT_KEYS = {
  cross: 'KeyJ', moon: 'KeyK', box: 'KeyU', pyramid: 'KeyI',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  l1: 'KeyQ', r1: 'KeyE', l2: 'Digit1', r2: 'Digit3', l3: 'KeyZ', r3: 'KeyX',
  options: 'Enter', share: 'Backspace', touchpad: 'KeyT', ps: 'KeyP',
  ls_up: 'KeyW', ls_down: 'KeyS', ls_left: 'KeyA', ls_right: 'KeyD',
  rs_up: 'Numpad8', rs_down: 'Numpad5', rs_left: 'Numpad4', rs_right: 'Numpad6',
};

export const DEFAULTS = {
  version: 2,
  // General
  actionOnDisconnect: 'ask',      // ask | sleep | nothing
  audioVideo: 'both',             // both | no-audio | no-video | neither
  streamerMode: false,
  menuShortcut: true,
  menuComboButtons: [9, 10, 11, 12], // chiaki-ng indices: 9 L1, 10 R1, 11 L3, 12 R3
  // Video
  hwDecoder: 'auto',              // auto | hardware | software
  windowType: 'fit',              // fit | zoom | stretch
  autoFullscreen: false,
  dblClickFullscreen: false,
  hideCursor: true,
  // Stream (chiaki-ng "Settings for: Local / Remote")
  useProfile: 'auto',             // auto | local | remote
  local: { res: 1080, fps: 60, bitrate: 15000, codec: 'auto' },
  remote: { res: 720, fps: 30, bitrate: 5000, codec: 'auto' },
  autoDown: true,
  // Audio/Wifi
  audioBuffer: 50,                // ms
  volume: 100,                    // %
  outputDevice: '',
  outputDeviceName: '',           // from a chiaki-ng import; matched by label
  weakWifi: 3,                    // % dropped
  packetLossMax: 5,               // %
  idrOnFec: false,
  showStats: false,
  // Keys / Controllers
  keys: { ...DEFAULT_KEYS },
  keyboardAsController: true,
  mouseTouchpad: false,
  buttonsByPosition: false,
  rumble: 'normal',               // off | veryweak | weak | normal | strong | verystrong
  gyroInverted: false,
  onControllerLost: 'pause',      // pause (tap PS: PS5 menu) | release (just let go of every button)
  navProtection: true,            // while streaming: confirm refresh/close, double Back to end the stream
  dualsenseHaptics: 'audio',      // audio (USB haptics, like chiaki-ng) | rumble
  hapticIntensity: 100,
  hapticsDeviceName: '',          // audio output used for haptics ('' = find the DualSense automatically)           // % (chiaki-ng "True Haptics Intensity" / haptic_override)
  touchControls: 'auto',
  touchOpacity: 100,              // % for the full on-screen controller
  touchpadOnlyOpacity: 0,         // % for Touchpad Only (0 = invisible, still touchable)
  micDevice: '',                  // '' = Auto (the DualSense's mic when it's connected)
  micDeviceName: '',              // from a chiaki-ng import; matched by label
  startMicUnmuted: false,         // chiaki-ng "Start Mic Unmuted"
  speechProcessing: false,        // chiaki-ng "Speech Processing" -> browser noise suppression + echo cancellation
  preferredController: 'auto',    // auto | dualsense | gp:<Gamepad id>          // auto (touchscreen, no controller) | on | touchpad | off
};

const KEY = 'cw.settings';

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (!(k in base)) continue;
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object' ? { ...base[k], ...v } : v;
  }
  return out;
}

function clampProfiles(s) {
  for (const k of ['local', 'remote']) if (s[k]) s[k].bitrate = Math.max(MIN_BITRATE, Math.min(50000, +s[k].bitrate || DEFAULT_BITRATE[s[k].res] || 10000));
  return s;
}
export function loadSettings() {
  try { return clampProfiles(merge(DEFAULTS, JSON.parse(localStorage.getItem(KEY) || '{}'))); } catch { return { ...DEFAULTS }; }
}
export function saveSettings(s) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {}
}
// Apply an imported (possibly partial) settings object on top of the current ones
export function importSettings(s, obj) {
  Object.assign(s, clampProfiles(merge(s, obj)));
  saveSettings(s);
}

// chiaki-ng's stream-menu button list: index 1..16 -> chiaki button bit (1 << (i-1))
export const COMBO_BUTTONS = ['Not Used', 'Cross', 'Moon', 'Box', 'Pyramid', 'Dpad Left', 'Dpad Right', 'Dpad Up', 'Dpad Down',
  'L1', 'R1', 'L3', 'R3', 'Options', 'Share', 'Touchpad', 'PS'];
export const comboMask = (s) => (s.menuComboButtons || []).reduce((m, i) => (i > 0 ? m | (1 << (i - 1)) : m), 0);

// ------------------------------------------------------------------ form helpers

const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid);
  return el;
};

function row(label, control, hint) {
  return h('div', { class: 'setting' },
    h('div', { class: 'setting-label' }, label, hint ? h('div', { class: 'muted small' }, hint) : null),
    h('div', { class: 'setting-control' }, control));
}
function select(s, key, options, onChange) {
  const el = h('select', { onchange: () => { s[key] = isNaN(+el.value) || el.value === '' ? el.value : +el.value; saveSettings(s); onChange?.(); } },
    options.map(([v, t]) => h('option', { value: v }, t)));
  el.value = String(s[key]);
  return el;
}
function check(s, key, onChange) {
  const el = h('input', { type: 'checkbox', onchange: () => { s[key] = el.checked; saveSettings(s); onChange?.(); } });
  el.checked = !!s[key];
  return el;
}
function range(s, key, min, max, step, fmt) {
  const out = h('span', { class: 'range-val' }, fmt(s[key]));
  const el = h('input', { type: 'range', min, max, step, value: s[key],
    oninput: () => { out.textContent = fmt(+el.value); }, onchange: () => { s[key] = +el.value; saveSettings(s); } });
  return h('span', { class: 'row gap' }, el, out);
}

function profileEditor(s, which) {
  const p = s[which];
  const save = () => saveSettings(s);
  const res = h('select', { onchange: () => { p.res = +res.value; p.bitrate = DEFAULT_BITRATE[p.res]; br.value = p.bitrate; save(); } },
    [360, 540, 720, 1080].map((r) => h('option', { value: r }, `${r}p`)));
  res.value = p.res;
  const fps = h('select', { onchange: () => { p.fps = +fps.value; save(); } }, [30, 60].map((f) => h('option', { value: f }, `${f} fps`)));
  fps.value = p.fps;
  const br = h('input', { type: 'number', min: MIN_BITRATE, max: 50000, step: 500, value: p.bitrate,
    onchange: () => { p.bitrate = Math.max(MIN_BITRATE, Math.min(50000, +br.value || DEFAULT_BITRATE[p.res])); br.value = p.bitrate; save(); } });
  const codec = h('select', { onchange: () => { p.codec = codec.value; save(); } },
    [['auto', 'Auto (H.265 if this browser can)'], ['h264', 'H264'], ['h265', 'H265'], ['h265hdr', 'H265 HDR']].map(([v, t]) => h('option', { value: v }, t)));
  codec.value = p.codec;
  const quick = h('select', { onchange: () => {
    const q = QUALITY_LADDER[+quick.value]; if (!q) return;
    Object.assign(p, { res: q.res, fps: q.fps, bitrate: q.bitrate }); res.value = p.res; fps.value = p.fps; br.value = p.bitrate; save(); quick.value = '';
  } }, h('option', { value: '' }, 'Quick preset…'), QUALITY_LADDER.map((q, i) => h('option', { value: i }, q.label)));
  quick.value = '';
  return [row('Resolution:', res), row('FPS:', fps), row('Bitrate:', h('span', { class: 'row gap' }, br, 'kbps')), row('Codec:', codec), row('', quick)];
}

// ------------------------------------------------------------------ tabs

export function renderSettings({ s, root, tabsEl, api, hooks }) {
  const TABS = {
    General: () => [
      row('Action On Disconnect:', select(s, 'actionOnDisconnect', [['ask', 'Ask'], ['sleep', 'Enter Rest Mode'], ['nothing', 'Do Nothing']])),
      row('Audio/Video:', select(s, 'audioVideo', [['both', 'Audio and Video Enabled'], ['no-audio', 'Audio Disabled'], ['no-video', 'Video Disabled'], ['neither', 'Audio and Video Disabled']])),
      row('Streamer Mode (Hides Info)', check(s, 'streamerMode', hooks.refreshHome), 'Hides console names, IPs and MAC addresses'),
      row('Stream Menu Shortcut Enabled', check(s, 'menuShortcut')),
      row('Accidental Navigation Protection', check(s, 'navProtection'), 'While streaming: refresh or closing the tab asks first; Back needs a second press and ends the stream instead of leaving the page'),
      row('Stream Menu Combo:', h('span', { class: 'row gap wrap' }, [0, 1, 2, 3].map((i) => {
        const el = h('select', { onchange: () => { s.menuComboButtons[i] = +el.value; saveSettings(s); } },
          COMBO_BUTTONS.map((t, v) => h('option', { value: v }, t)));
        el.value = String(s.menuComboButtons[i] || 0);
        return el;
      }))),
    ],
    Video: () => [
      row('Hardware Decoder:', select(s, 'hwDecoder', [['auto', 'Auto'], ['hardware', 'Hardware only'], ['software', 'Software only']]),
        'WebCodecs decode in the browser'),
      row('Window Type:', select(s, 'windowType', [['fit', 'Fit (letterbox)'], ['zoom', 'Zoom (fill, crop edges)'], ['stretch', 'Stretch']], hooks.applyVideoLayout)),
      row('Start Stream in Fullscreen', check(s, 'autoFullscreen')),
      row('Toggle Fullscreen on Double-click:', check(s, 'dblClickFullscreen')),
      row('Hide Cursor during Stream', check(s, 'hideCursor')),
    ],
    Stream: () => {
      const which = h('select', {}, h('option', { value: 'local' }, 'Local'), h('option', { value: 'remote' }, 'Remote'));
      const box = h('div');
      const draw = () => box.replaceChildren(...profileEditor(s, which.value));
      which.onchange = draw;
      which.value = hooks.network() === 'remote' ? 'remote' : 'local';
      draw();
      return [
        row('Use Profile:', select(s, 'useProfile', [['auto', 'Auto (Local on LAN, Remote over VPN)'], ['local', 'Always Local'], ['remote', 'Always Remote']]),
          `This browser is on: ${hooks.network() === 'remote' ? 'Remote (VPN)' : 'Local (LAN)'}`),
        row('Settings for:', which), box,
        row('Drop quality automatically', check(s, 'autoDown'), 'Reconnects one step lower if the network can’t keep up (cellular)'),
      ];
    },
    'Audio/Wifi': () => {
      const dev = h('select', { onchange: () => {
        s.outputDevice = dev.value; s.outputDeviceName = dev.selectedOptions[0]?.dataset.label || ''; saveSettings(s);
      } }, h('option', { value: '' }, 'Auto'));
      navigator.mediaDevices?.enumerateDevices?.().then((ds) => {
        ds.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default')
          .forEach((d, i) => dev.append(h('option', { value: d.deviceId, 'data-label': d.label }, d.label || `Output ${i + 1}`)));
        dev.value = s.outputDevice;
        if (!dev.value && s.outputDeviceName) dev.append(h('option', { value: '', selected: true }, `${s.outputDeviceName} (from chiaki-ng, matched at stream start)`));
      }).catch(() => {});
      const canPick = 'setSinkId' in AudioContext.prototype;
      return [
        row('Output Device:', canPick ? dev : h('span', { class: 'muted' }, 'Not supported in this browser')),
        row('Input Device:', (() => {
          const inp = h('select', { onchange: () => { s.micDevice = inp.value; s.micDeviceName = inp.selectedOptions[0]?.dataset.label || ''; saveSettings(s); } },
            h('option', { value: '' }, 'Auto (DualSense mic if connected)'));
          navigator.mediaDevices?.enumerateDevices?.().then((ds) => {
            ds.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications')
              .forEach((d, i) => inp.append(h('option', { value: d.deviceId, 'data-label': d.label }, d.label || `Microphone ${i + 1}`)));
            inp.value = s.micDevice;
          }).catch(() => {});
          return inp;
        })(), 'The microphone sent to the PS5 (party chat, games)'),
        row('Start Mic Unmuted:', check(s, 'startMicUnmuted')),
        row('Speech Processing:', check(s, 'speechProcessing'), 'Noise suppression + echo cancellation (the browser’s)'),
        row('Audio Buffer Size:', range(s, 'audioBuffer', 20, 200, 10, (v) => `${v} ms`)),
        row('Audio Volume:', range(s, 'volume', 0, 100, 5, (v) => `${v}%`)),
        row('Weak Wifi Notification:', range(s, 'weakWifi', 1, 20, 1, (v) => `>= ${v}% dropped packets`)),
        row('Packet Loss Reported Max:', range(s, 'packetLossMax', 1, 20, 1, (v) => `${v}% packet loss`)),
        row('Request IDR Frame on FEC Failure', check(s, 'idrOnFec')),
        row('Show Stream Stats During Gameplay', check(s, 'showStats')),
      ];
    },
    Consoles: () => hooks.consolesTab(h),
    Keys: () => {
      const rows = ACTIONS.map(([id, label]) => {
        const b = h('button', { class: 'keycap', onclick: () => {
          b.textContent = 'Press a key… (Esc clears)';
          const onKey = (e) => {
            e.preventDefault(); e.stopPropagation();
            window.removeEventListener('keydown', onKey, true);
            for (const k of Object.keys(s.keys)) if (s.keys[k] === e.code && k !== id) s.keys[k] = '';
            s.keys[id] = e.code === 'Escape' ? '' : e.code;
            saveSettings(s); hooks.rerender();
          };
          window.addEventListener('keydown', onKey, true);
        } }, s.keys[id] || '—');
        return row(label, b);
      });
      return [
        h('p', { class: 'muted small' }, 'Click a key to change it. Keys are used when “Keyboard as controller” is on (Controllers tab).'),
        ...rows,
        h('button', { onclick: () => { s.keys = { ...DEFAULT_KEYS }; saveSettings(s); hooks.rerender(); } }, 'Reset to defaults'),
      ];
    },
    Controllers: () => [
      h('p', { class: 'controller-label muted' }),
      hooks.hidButton(),
      row('Default Controller:', select(s, 'preferredController', hooks.controllerChoices()),
        'Which pad controls the PS5 when several are connected. Press a button on a pad if it isn’t listed.'),
      row('On-Screen Controls:', select(s, 'touchControls', [['auto', 'Auto (touchscreen without a controller)'], ['on', 'Always on'], ['touchpad', 'Touchpad Only'], ['off', 'Off']]),
        'The touch controller from chiaki-ng Android. Can also be toggled from the stream menu.'),
      row('On-Screen Controls opacity:', range(s, 'touchOpacity', 0, 100, 5, (v) => `${v}%`), 'Applies immediately'),
      row('Touchpad Only opacity:', range(s, 'touchpadOnlyOpacity', 0, 100, 5, (v) => (v ? `${v}%` : '0% (invisible)')),
        'The touchpad still works when invisible'),
      row('Keyboard as controller', check(s, 'keyboardAsController')),
      row('Enable Mouse Touchpad', check(s, 'mouseTouchpad'), 'Mouse or finger on the video acts as the touchpad; right-click or two-finger tap clicks it'),
      row('Buttons By Position:', check(s, 'buttonsByPosition'), 'Use buttons by position instead of by label (Nintendo-style pads)'),
      row('DualSense Haptics:', select(s, 'dualsenseHaptics', [['audio', 'True haptics over USB audio (like chiaki-ng)'], ['rumble', 'Rumble emulation']]),
        'USB only. The PS5’s haptics audio is played on the DualSense’s actuators through its own audio device.'),
      row('Haptics audio', h('button', { onclick: () => hooks.enableAndTestHaptics() }, 'Enable & test haptics'), hooks.hapticsStatus()),
      hooks.hapticsDiag(),
      row('True Haptics Intensity:', (() => {
        const out = h('span', { class: 'range-val' }, `${s.hapticIntensity}%`);
        const el = h('input', { type: 'range', min: 0, max: 200, step: 10, value: s.hapticIntensity,
          oninput: () => { out.textContent = `${el.value}%`; }, onchange: () => { s.hapticIntensity = +el.value; saveSettings(s); hooks.setHapticGain(); } });
        return h('span', { class: 'row gap' }, el, out);
      })()),
      row('Test rumble', h('button', { onclick: () => hooks.testRumble() }, 'Vibrate 0.6 s'), 'Checks whether this browser can vibrate your controller'),
      row('Rumble Haptics:', select(s, 'rumble', [['off', 'Off'], ['veryweak', 'Very weak'], ['weak', 'Weak'], ['normal', 'Normal'], ['strong', 'Strong'], ['verystrong', 'Very Strong']])),
      row('Invert Gyro', check(s, 'gyroInverted'), 'Flip motion controls (DualSense over WebHID)'),
      hooks.hidLog(),
      row('When Controller Disconnects:', select(s, 'onControllerLost', [['pause', 'Pause (open PS5 menu)'], ['release', 'Release all buttons only']]), 'Mid-stream: unplugged, asleep, battery or Bluetooth drop'),
    ],
    Config: () => hooks.configTab(h),
  };

  let current = hooks.initialTab || 'General';
  function draw() {
    tabsEl.replaceChildren(...Object.keys(TABS).map((t) =>
      h('button', { role: 'tab', 'aria-selected': t === current ? 'true' : 'false', class: t === current ? 'active' : '', onclick: () => { current = t; draw(); } }, t)));
    const body = TABS[current]();
    Promise.resolve(body).then((b) => { root.replaceChildren(...[].concat(b)); hooks.afterRender?.(); });
  }
  hooks.rerender = draw;
  draw();
  return { show: (t) => { current = t; draw(); } };
}

export { h };
