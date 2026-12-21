import { DualSenseHID, BTN } from './dualsense.js';
import { loadSettings, importSettings, renderSettings, QUALITY_LADDER, ACTIONS, comboMask, h } from './settings.js';

const $ = (id) => document.getElementById(id);
const s = loadSettings();
const state = { consoles: [], discovered: [], network: 'local', busy: null, autoConnected: false };

// ------------------------------------------------------------------ small UI helpers

function toast(msg, ms = 3500) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}
const VIEWS = ['setup-view', 'login-view', 'home-view', 'settings-view', 'stream-view'];
function show(view) { for (const v of VIEWS) $(v).hidden = v !== view; }

async function api(path, opts = {}) {
  const init = { credentials: 'same-origin', ...opts };
  if (opts.json !== undefined) {
    init.method = init.method || 'POST';
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.json);
    delete init.json;
  }
  const r = await fetch(path, init);
  if (r.status === 401 && !path.startsWith('/api/login')) { show('login-view'); throw new Error('login required'); }
  return r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
}

function confirmDialog(text, buttons) {
  return new Promise((resolve) => {
    const d = $('confirm-dialog');
    $('confirm-text').textContent = text;
    $('confirm-buttons').replaceChildren(...buttons.map(([label, value, primary]) =>
      h('button', { class: primary ? 'primary' : '', value }, label)));
    d.returnValue = '';
    d.onclose = () => resolve(d.returnValue || null);
    d.showModal();
  });
}
for (const d of document.querySelectorAll('dialog'))
  d.addEventListener('click', (e) => { if (e.target.matches('[data-close]')) d.close(); });

const mask = (txt, kind) => (!s.streamerMode ? txt : kind === 'ip' ? '•••.•••.•.••' : kind === 'mac' ? '••:••:••:••:••:••' : 'PS5');
const fmtMac = (m) => (m ? m.match(/../g).join(':').toUpperCase() : '');

// ------------------------------------------------------------------ boot / auth

async function boot() {
  const st = await api('/api/setup').catch(() => null);
  if (!st) return show('login-view');
  if (!st.password_set) return show('setup-view');
  if (!st.authed) return show('login-view');
  goHome();
}

$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('setup-password').value;
  if (pw !== $('setup-password2').value) { $('setup-error').textContent = 'Passwords don’t match'; return; }
  const r = await api('/api/setup/password', { json: { password: pw } });
  if (!r.ok) { $('setup-error').textContent = r.error; return; }
  goHome();
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await api('/api/login', { json: { password: $('password').value } });
  if (r.ok) { $('password').value = ''; $('login-error').textContent = ''; goHome(); }
  else $('login-error').textContent = r.error || 'Login failed';
});

// ------------------------------------------------------------------ home: console list

const STATE_LABEL = { ready: 'On', standby: 'Rest mode', offline: 'Not responding', unknown: 'Unknown' };

async function loadConsoles() {
  const r = await api('/api/consoles');
  if (!r.ok) return;
  state.consoles = r.consoles; state.network = r.network; state.busy = r.busy; state.hiddenMacs = r.hidden || [];
}
async function loadDiscovered() {
  const r = await api('/api/discover').catch(() => ({}));
  state.discovered = r.ok ? r.hosts.filter((x) => !x.registered && !x.hidden) : [];
  state.hiddenFound = r.ok ? r.hosts.filter((x) => x.hidden) : [];
}

async function goHome() {
  show('home-view');
  await loadConsoles();
  renderHome();
  loadDiscovered().then(() => { if (!$('home-view').hidden) renderHome(); });
  const auto = state.consoles.find((c) => c.auto_connect);
  if (auto && !state.autoConnected && auto.state === 'ready') { state.autoConnected = true; startStream(auto.id); }
}

function renderHome() {
  $('network-badge').textContent = state.network === 'remote' ? 'Remote (VPN)' : 'Local';
  $('console-list').replaceChildren(...state.consoles.map((c) => h('article', { class: 'console-card' },
    h('div', { class: `dot ${c.state}` }),
    h('div', { class: 'grow' },
      h('h2', { class: 'plain' }, mask(c.nickname, 'name')),
      h('p', { class: 'muted small' }, `${STATE_LABEL[c.state] || c.state}${c.app ? ' · ' + c.app : ''}`
        + `${c.host ? ' · ' + mask(c.host, 'ip') : ' · no IP set'}${state.busy === c.id ? ' · streaming' : ''}${c.auto_connect ? ' · auto-connect' : ''}`)),
    c.state === 'standby' ? h('button', { onclick: () => wake(c) }, 'Wake') : null,
    h('button', { class: 'primary', disabled: !c.host, onclick: () => startStream(c.id) }, 'Connect'),
    h('button', { title: 'Console settings', onclick: () => openSettings('Consoles') }, '⋯'))));

  $('discovered-list').replaceChildren(...state.discovered.map((d) => h('article', { class: 'console-card dim' },
    h('div', { class: `dot ${d.state}` }),
    h('div', { class: 'grow' },
      h('h2', { class: 'plain' }, mask(d.name || 'PS5', 'name')),
      h('p', { class: 'muted small' }, `Found on network · ${mask(d.host, 'ip')} · not registered`)),
    h('button', { title: 'Hide this console', onclick: async () => { await api('/api/hidden', { json: { mac: d.mac, hidden: true } }); goHome(); } }, 'Hide'),
    h('button', { class: 'primary', onclick: () => openPair({ host: d.host }) }, 'Register'))));

  $('empty-state').hidden = state.consoles.length > 0;
  updateControllerLabel();
}

async function wake(c) {
  const r = await api(`/api/consoles/${c.id}/wake`, { method: 'POST' });
  toast(r.ok ? 'Wake-up sent. The PS5 takes about 15 s to start.' : r.error || 'Wake failed');
  setTimeout(() => { if (!$('home-view').hidden) goHome(); }, 15000);
}

$('refresh-btn').addEventListener('click', () => goHome());
$('settings-btn').addEventListener('click', () => openSettings());
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-action]');
  if (!a) return;
  if (a.dataset.action === 'pair') openPair();
  if (a.dataset.action === 'import') $('import-file').click();
});

// ------------------------------------------------------------------ pairing ("Register Console")

async function openPair(prefill = {}) {
  $('pair-error').textContent = '';
  $('pair-host').value = prefill.host || '';
  $('pair-host').disabled = false;
  $('pair-broadcast').checked = false;
  $('pair-pin').value = ''; $('pair-cpin').value = '';
  $('pair-found').replaceChildren();
  const psn = await api('/api/psn');
  $('pair-account').value = psn.account_id || '';
  // like chiaki-ng: the login/lookup buttons only show when no Account-ID is saved yet
  $('pair-account-tools').hidden = !!psn.account_id;
  $('pair-dialog').showModal();
  if (!prefill.host) findForPair();
}

async function findForPair() {
  $('pair-found').replaceChildren(h('span', { class: 'muted small' }, 'Searching the LAN…'));
  const r = await api('/api/discover');
  const hosts = r.ok ? r.hosts : [];
  $('pair-found').replaceChildren(...(hosts.length ? hosts.map((x) => h('button', { type: 'button', class: 'chip',
    onclick: () => { $('pair-host').value = x.host; $('pair-broadcast').checked = false; $('pair-host').disabled = false; } },
    `${mask(x.name || 'PS5', 'name')} · ${mask(x.host, 'ip')}${x.registered ? ' (registered)' : ''}`))
    : [h('span', { class: 'muted small' }, 'No PS5 answered. Check it is on or in rest mode, or type its IP.')]));
}
$('pair-find').addEventListener('click', findForPair);
$('pair-broadcast').addEventListener('change', () => { $('pair-host').disabled = $('pair-broadcast').checked; });

$('pair-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('pair-error').textContent = '';
  $('pair-submit').disabled = true; $('pair-submit').textContent = 'Registering…';
  const r = await api('/api/regist', { json: {
    host: $('pair-host').value.trim(), broadcast: $('pair-broadcast').checked,
    account_id: $('pair-account').value.trim(), pin: $('pair-pin').value.trim(), console_pin: $('pair-cpin').value.trim(),
  } });
  $('pair-submit').disabled = false; $('pair-submit').textContent = 'Register';
  if (!r.ok) { $('pair-error').textContent = r.error; return; }
  $('pair-dialog').close();
  toast(`Registered ${mask(r.console.nickname, 'name')}`);
  refreshAfterChange();
});

// ------------------------------------------------------------------ PSN Account-ID (PSN Login / Public Lookup)

let psnCallback = null;
async function openPsn(mode, cb) {
  psnCallback = cb;
  const psn = await api('/api/psn');
  $('psn-title').textContent = mode === 'login' ? 'PSN Login' : 'Public Lookup';
  $('psn-login-part').hidden = mode !== 'login';
  $('psn-lookup-part').hidden = mode === 'login';
  $('psn-login-link').href = psn.login_url;
  $('psn-redirect').value = ''; $('psn-online-id').value = ''; $('psn-error').textContent = '';
  $('psn-form').dataset.mode = mode;
  $('psn-dialog').showModal();
}
$('psn-login-btn').addEventListener('click', () => openPsn('login', (id) => { $('pair-account').value = id; }));
$('psn-lookup-btn').addEventListener('click', () => openPsn('lookup', (id) => { $('pair-account').value = id; }));
$('psn-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = $('psn-form').dataset.mode;
  $('psn-submit').disabled = true;
  const r = mode === 'login'
    ? await api('/api/psn/login', { json: { redirect_url: $('psn-redirect').value } })
    : await api('/api/psn/lookup', { json: { online_id: $('psn-online-id').value.trim() } });
  $('psn-submit').disabled = false;
  if (!r.ok) { $('psn-error').textContent = r.error; return; }
  $('psn-dialog').close();
  psnCallback?.(r.account_id);
  toast(`PSN Account-ID: ${s.streamerMode ? '••••' : r.account_id}`);
});

// ------------------------------------------------------------------ import / export

$('import-file').addEventListener('change', async () => {
  const f = $('import-file').files[0];
  $('import-file').value = '';
  if (!f) return;
  if (f.size > 2 * 1024 * 1024) { toast('File too large'); return; }
  const r = await api('/api/import', { json: { content: await f.text() } });
  if (!r.ok) { toast(r.error || 'Import failed', 6000); return; }
  showImport(r);
});

let pendingImport = null;
function showImport(r) {
  pendingImport = r;
  $('import-error').textContent = '';
  $('import-kind').textContent = `${r.label}.` + (r.consoles.length ? ' The PS5 pairing comes with it, so no PIN is needed. Missing IPs were looked up on the LAN.' : '');
  const rep = r.report || { applied: [], unsupported: [] };
  $('import-report').replaceChildren(
    rep.applied.length ? h('details', { open: rep.applied.length <= 8 }, h('summary', {}, `Will import (${rep.applied.length})`),
      h('ul', { class: 'small' }, rep.applied.map((x) => h('li', {}, x)))) : null,
    rep.unsupported.length ? h('details', {}, h('summary', {}, `No browser equivalent, skipped (${rep.unsupported.length})`),
      h('ul', { class: 'small muted' }, rep.unsupported.map((x) => h('li', {}, x)))) : null);
  $('import-consoles').replaceChildren(...r.consoles.map((c, i) => h('div', { class: 'import-row' },
    h('label', { class: 'row gap' }, h('input', { type: 'checkbox', checked: true, 'data-i': i, class: 'imp-check' }),
      h('b', {}, mask(c.nickname, 'name')), h('span', { class: 'muted small' }, mask(fmtMac(c.mac), 'mac') + (c.exists ? ' · replaces existing' : ''))),
    h('label', {}, 'IP', h('input', { class: 'imp-host', 'data-i': i, value: c.host || '', placeholder: 'not found, type the PS5 IP', inputmode: 'decimal' })))));
  $('import-client-row').hidden = !r.client;
  $('import-client-label').textContent = r.kind === 'web' ? 'Also import this browser’s settings (profiles, keys, controllers)' : 'Also import its settings into this browser (profiles, keys, controllers, audio, video)';
  $('import-dialog').showModal();
}
$('import-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = pendingImport;
  const chosen = [...document.querySelectorAll('.imp-check')].filter((c) => c.checked).map((c) => {
    const i = +c.dataset.i;
    return { ...r.consoles[i], host: document.querySelector(`.imp-host[data-i="${i}"]`).value.trim() || null };
  });
  const srv = r.server || {};
  const res = await api('/api/import/apply', { json: { consoles: chosen, psn_account_id: r.psn_account_id, verbose_logging: srv.verbose_logging, hidden: srv.hidden } });
  if (!res.ok) { $('import-error').textContent = res.error; return; }
  if (r.client && $('import-client').checked) importSettings(s, r.client);
  $('import-dialog').close();
  const parts = [`${res.imported} console${res.imported === 1 ? '' : 's'}`];
  if (r.psn_account_id) parts.push('PSN Account-ID');
  if (r.client && $('import-client').checked) parts.push('settings');
  toast(`Imported ${parts.join(', ')}`);
  refreshAfterChange();
});

async function exportSettings() {
  const r = await api('/api/export');
  const blob = new Blob([JSON.stringify({ ...r, client: s }, null, 2)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `chiaki-web-settings-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a); a.click(); a.remove();
  toast('Exported. The file contains your PS5 pairing keys, so keep it private.', 6000);
}

async function refreshAfterChange() {
  await loadConsoles();
  if (!$('settings-view').hidden) settingsUI?.show('Consoles'); else renderHome();
  loadDiscovered().then(() => { if (!$('home-view').hidden) renderHome(); });
}

// ------------------------------------------------------------------ settings view

let settingsUI = null;
const loadHidden = loadConsoles;
async function openSettings(tab) {
  await Promise.all([loadConsoles(), loadDiscovered()]);
  show('settings-view');
  settingsUI = renderSettings({
    s, root: $('tab-body'), tabsEl: $('tabs'), api,
    hooks: {
      initialTab: tab,
      network: () => state.network,
      refreshHome: () => {},
      applyVideoLayout,
      afterRender: updateControllerLabel,
      hidButton: () => h('button', { hidden: !DualSenseHID.supported(), onclick: connectHid }, 'Connect DualSense (USB / Bluetooth)'),
      consolesTab,
      configTab,
    },
  });
}
$('settings-back').addEventListener('click', () => goHome());

function consolesTab() {
  const list = state.consoles.map((c) => {
    const ip = h('input', { value: c.host || '', placeholder: 'PS5 IP', inputmode: 'decimal', class: 'grow' });
    const saveIp = h('button', { onclick: async () => {
      const r = await api(`/api/consoles/${c.id}`, { method: 'PATCH', json: { host: ip.value.trim() } });
      toast(r.ok ? 'IP saved' : r.error); if (r.ok) refreshAfterChange();
    } }, 'Save');
    const auto = h('input', { type: 'checkbox', checked: c.auto_connect, onchange: async () => {
      await api(`/api/consoles/${c.id}`, { method: 'PATCH', json: { auto_connect: auto.checked } }); refreshAfterChange();
    } });
    return h('article', { class: 'card console-settings' },
      h('div', { class: 'row' }, h('h2', { class: 'plain' }, mask(c.nickname, 'name')), h('span', { class: 'muted small' }, mask(fmtMac(c.mac), 'mac'))),
      h('label', {}, 'Host', h('div', { class: 'row gap' }, ip, saveIp)),
      h('label', { class: 'row gap' }, auto, 'Auto-Connect when this page opens'),
      h('div', { class: 'row gap wrap' },
        h('button', { onclick: async () => {
          const pin = prompt('Console Pin (4 digits): the PS5’s Remote Play login PIN. It’s entered for you when the PS5 asks. Leave empty to clear.', '');
          if (pin === null) return;
          const r = await api(`/api/consoles/${c.id}`, { method: 'PATCH', json: { console_pin: pin.trim() } });
          toast(r.ok ? (pin.trim() ? 'Console PIN set' : 'Console PIN cleared') : r.error); refreshAfterChange();
        } }, c.console_pin_set ? 'Change Console Pin' : 'Set Console Pin'),
        h('button', { onclick: () => wake(c), disabled: !c.host }, 'Wake'),
        h('button', { class: 'danger', onclick: async () => {
          if (await confirmDialog(`Delete ${mask(c.nickname, 'name')}? You’ll need to pair again (or re-import) to use it.`, [['Cancel', 'no'], ['Delete', 'yes', true]]) !== 'yes') return;
          await api(`/api/consoles/${c.id}`, { method: 'DELETE' }); refreshAfterChange();
        } }, 'Delete')));
  });
  return [
    h('div', { class: 'row gap wrap' },
      h('button', { class: 'primary', onclick: () => openPair() }, 'Register New'),
      h('button', { onclick: () => $('import-file').click() }, 'Import from chiaki-ng…')),
    h('h2', {}, 'Registered Consoles'),
    ...(list.length ? list : [h('p', { class: 'muted' }, 'None yet.')]),
    ...(state.hiddenMacs?.length ? [h('h2', {}, 'Hidden Consoles'), ...state.hiddenMacs.map((mac) => {
      const seen = (state.hiddenFound || []).find((x) => x.mac === mac);
      return h('div', { class: 'setting' }, h('div', { class: 'setting-label' }, seen ? mask(seen.name, 'name') : 'PS5',
        h('div', { class: 'muted small' }, mask(fmtMac(mac), 'mac'))),
        h('div', { class: 'setting-control' }, h('button', { onclick: async () => {
          await api('/api/hidden', { json: { mac, hidden: false } }); await loadHidden(); settingsUI.show('Consoles');
        } }, 'Unhide')));
    })] : []),
  ];
}

async function configTab() {
  const psn = await api('/api/psn');
  const srv = await api('/api/server-settings');
  const verbose = h('input', { type: 'checkbox', onchange: () =>
    api('/api/server-settings', { method: 'PATCH', json: { verbose_logging: verbose.checked } }) });
  verbose.checked = !!srv.verbose_logging;
  const rowEl = (label, control, hint) => h('div', { class: 'setting' },
    h('div', { class: 'setting-label' }, label, hint ? h('div', { class: 'muted small' }, hint) : null), h('div', { class: 'setting-control' }, control));
  return [
    h('h2', {}, 'PSN'),
    rowEl('PSN Account-ID:', h('code', {}, psn.account_id ? (s.streamerMode ? '••••••••••••' : psn.account_id) : 'not set'), 'Used when pairing new consoles'),
    h('div', { class: 'row gap wrap' },
      h('button', { onclick: () => openPsn('login', () => settingsUI.show('Config')) }, 'Login to PSN'),
      h('button', { onclick: () => openPsn('lookup', async (id) => { await api('/api/import/apply', { json: { consoles: [], psn_account_id: id } }); settingsUI.show('Config'); }) }, 'Public Lookup'),
      h('button', { onclick: async () => { await api('/api/psn', { method: 'DELETE' }); settingsUI.show('Config'); } }, 'Clear PSN Account-ID')),
    h('h2', {}, 'Settings file'),
    h('div', { class: 'row gap wrap' },
      h('button', { onclick: exportSettings }, 'Export settings to file'),
      h('button', { onclick: () => $('import-file').click() }, 'Import settings from file')),
    h('p', { class: 'muted small' }, 'Import takes a chiaki-web export (.json) or chiaki-ng’s “Export settings to file” (.ini), including its PS5 pairing.'),
    h('h2', {}, 'Server'),
    rowEl('Verbose Logging', verbose, 'Protocol-level logs in journalctl -u chiaki-web'),
    h('div', { class: 'row gap wrap' },
      h('button', { onclick: changePassword }, 'Change password'),
      h('button', { onclick: async () => { await api('/api/logout', { method: 'POST' }); show('login-view'); } }, 'Sign out')),
    h('p', { class: 'muted small' }, 'chiaki-web, built on chiaki-ng’s core library. AGPL-3.0.'),
  ];
}

async function changePassword() {
  const current = prompt('Current password:');
  if (current === null) return;
  const pw = prompt('New password (at least 10 characters):');
  if (pw === null) return;
  const r = await api('/api/password', { json: { current, password: pw } });
  toast(r.ok ? 'Password changed. Other devices were signed out.' : r.error);
}

// ------------------------------------------------------------------ input

const input = {
  hid: null,
  pad: { buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0, touches: [{ active: false, x: 0, y: 0 }, { active: false, x: 0, y: 0 }] },
  keys: new Set(),
  mouse: { active: false, x: 0, y: 0, click: false },
  lastSent: '',
  comboWasDown: false,
};

function updateControllerLabel() {
  const gp = [...navigator.getGamepads()].filter(Boolean);
  let txt = s.keyboardAsController ? 'No controller · keyboard works' : 'No controller';
  if (input.hid?.device) txt = `${input.hid.name} · full support`;
  else if (gp.length) txt = `${gp[0].id.replace(/\(.*?\)/g, '').trim()} · buttons & sticks`;
  for (const el of document.querySelectorAll('.controller-label')) el.textContent = txt;
  $('hid-btn').hidden = !DualSenseHID.supported() || !!input.hid?.device;
}
window.addEventListener('gamepadconnected', updateControllerLabel);
window.addEventListener('gamepaddisconnected', updateControllerLabel);

async function attachHid(device) {
  const ds = new DualSenseHID({
    onState: (st) => { input.pad = st; sendPad(); },
    onMotion: (g, a) => session?.sendMotion(s.gyroInverted ? g.map((x) => -x) : g, a),
    onDisconnect: () => { input.hid = null; updateControllerLabel(); toast('DualSense disconnected'); },
  });
  await ds.open(device);
  input.hid = ds;
  updateControllerLabel();
  toast(`${ds.name} connected: touchpad, motion, rumble and adaptive triggers on`);
}
async function connectHid() {
  try { const dev = await DualSenseHID.request(); if (dev) await attachHid(dev); }
  catch (e) { toast('Could not open controller: ' + e.message); }
}
$('hid-btn').addEventListener('click', connectHid);

const BTN_OF = {
  cross: BTN.CROSS, moon: BTN.MOON, box: BTN.BOX, pyramid: BTN.PYRAMID, up: BTN.UP, down: BTN.DOWN, left: BTN.LEFT, right: BTN.RIGHT,
  l1: BTN.L1, r1: BTN.R1, l3: BTN.L3, r3: BTN.R3, options: BTN.OPTIONS, share: BTN.SHARE, touchpad: BTN.TOUCHPAD, ps: BTN.PS,
};
const NO_TOUCH = () => [{ active: false, x: 0, y: 0 }, { active: false, x: 0, y: 0 }];

function readGamepad() {
  const gp = [...navigator.getGamepads()].find((g) => g && g.connected);
  if (!gp) return null;
  const b = (i) => !!gp.buttons[i]?.pressed;
  const v = (i) => gp.buttons[i]?.value || 0;
  const ax = (i) => Math.max(-32768, Math.min(32767, Math.round((gp.axes[i] || 0) * 32767)));
  // Buttons By Position: face buttons follow physical position, not label
  const face = s.buttonsByPosition ? [[1, BTN.CROSS], [0, BTN.MOON], [3, BTN.BOX], [2, BTN.PYRAMID]]
    : [[0, BTN.CROSS], [1, BTN.MOON], [2, BTN.BOX], [3, BTN.PYRAMID]];
  let buttons = 0;
  for (const [i, bit] of [...face, [4, BTN.L1], [5, BTN.R1], [8, BTN.SHARE], [9, BTN.OPTIONS], [10, BTN.L3], [11, BTN.R3],
    [12, BTN.UP], [13, BTN.DOWN], [14, BTN.LEFT], [15, BTN.RIGHT], [16, BTN.PS], [17, BTN.TOUCHPAD]]) if (b(i)) buttons |= bit;
  return { buttons, l2: Math.round(v(6) * 255), r2: Math.round(v(7) * 255), lx: ax(0), ly: ax(1), rx: ax(2), ry: ax(3), touches: NO_TOUCH() };
}

window.addEventListener('keydown', (e) => {
  if (!session || !s.keyboardAsController || e.target.closest('input,select,textarea,dialog')) return;
  if (Object.values(s.keys).includes(e.code)) { input.keys.add(e.code); e.preventDefault(); sendPad(); }
});
window.addEventListener('keyup', (e) => { if (input.keys.delete(e.code)) sendPad(); });
window.addEventListener('blur', () => { input.keys.clear(); sendPad(); });

function readKeyboard() {
  if (!s.keyboardAsController || !input.keys.size) return null;
  const k = (action) => !!s.keys[action] && input.keys.has(s.keys[action]);
  let buttons = 0;
  for (const [action, bit] of Object.entries(BTN_OF)) if (k(action)) buttons |= bit;
  return {
    buttons, l2: k('l2') ? 255 : 0, r2: k('r2') ? 255 : 0,
    lx: (k('ls_right') - k('ls_left')) * 32767, ly: (k('ls_down') - k('ls_up')) * 32767,
    rx: (k('rs_right') - k('rs_left')) * 32767, ry: (k('rs_down') - k('rs_up')) * 32767,
    touches: NO_TOUCH(),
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
  let p = input.hid?.device ? { ...input.pad } : readGamepad();
  const kb = readKeyboard();
  if (!p) p = kb || { buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0, touches: NO_TOUCH() };
  else if (kb) p = { ...p, buttons: p.buttons | kb.buttons, l2: Math.max(p.l2, kb.l2), r2: Math.max(p.r2, kb.r2) };
  if (s.mouseTouchpad && input.mouse.active && !p.touches[0].active)
    p.touches = [{ active: true, x: input.mouse.x, y: input.mouse.y }, p.touches[1]];
  if (input.mouse.click) p.buttons |= BTN.TOUCHPAD;

  // Stream menu shortcut (chiaki-ng's L1+R1+L3+R3 by default)
  const combo = comboMask(s);
  const down = !!(s.menuShortcut && combo && (p.buttons & combo) === combo);
  if (down && !input.comboWasDown) toggleMenu();
  input.comboWasDown = down;

  const enc = encodePad(p);
  const key = new Uint8Array(enc).join(',');
  if (key === input.lastSent) return;
  input.lastSent = key;
  session.sendBinary(enc);
}
function inputLoop() { if (!input.hid?.device) sendPad(); requestAnimationFrame(inputLoop); }
setInterval(() => { if (!input.hid?.device) sendPad(); }, 16);

// Mouse / finger as touchpad (Enable Mouse Touchpad)
function videoPoint(e) {
  const c = $('video'), r = c.getBoundingClientRect();
  const vw = c.width || 1920, vh = c.height || 1080;
  let x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  if (s.windowType !== 'stretch') {
    const scale = (s.windowType === 'zoom' ? Math.max : Math.min)(r.width / vw, r.height / vh);
    const w = vw * scale, hgt = vh * scale;
    x = (e.clientX - r.left - (r.width - w) / 2) / w;
    y = (e.clientY - r.top - (r.height - hgt) / 2) / hgt;
  }
  return { x: Math.round(Math.min(1, Math.max(0, x)) * 1919), y: Math.round(Math.min(1, Math.max(0, y)) * 1079) };
}
const pointers = new Set();
$('video').addEventListener('pointerdown', (e) => {
  if (!s.mouseTouchpad || !session) return;
  pointers.add(e.pointerId);
  $('video').setPointerCapture(e.pointerId);
  if (e.button === 2 || pointers.size === 2) { input.mouse.click = true; setTimeout(() => { input.mouse.click = false; sendPad(); }, 120); }
  else Object.assign(input.mouse, { active: true, ...videoPoint(e) });
  sendPad();
});
$('video').addEventListener('pointermove', (e) => { if (input.mouse.active) { Object.assign(input.mouse, videoPoint(e)); sendPad(); } });
const endTouch = (e) => { pointers.delete(e.pointerId); if (!pointers.size) { input.mouse.active = false; sendPad(); } };
$('video').addEventListener('pointerup', endTouch);
$('video').addEventListener('pointercancel', endTouch);
$('video').addEventListener('contextmenu', (e) => { if (s.mouseTouchpad) e.preventDefault(); });

// ------------------------------------------------------------------ stream session

let session = null;
let sessionOverride = null; // quality picked from the in-stream menu, this connection only
const RUMBLE_SCALE = { off: 0, veryweak: 0.25, weak: 0.5, normal: 1, strong: 1.6, verystrong: 2.4 };

function activeBaseProfile() {
  const which = s.useProfile === 'auto' ? (state.network === 'remote' ? 'remote' : 'local') : s.useProfile;
  return { ...s[which], which };
}
function activeProfile() {
  return sessionOverride ? { ...activeBaseProfile(), ...sessionOverride } : activeBaseProfile();
}

function h264CodecString(data) {
  for (let i = 0; i + 4 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && (data[i + 3] & 0x1f) === 7) {
      const hex = (x) => x.toString(16).padStart(2, '0');
      return `avc1.${hex(data[i + 4])}${hex(data[i + 5])}${hex(data[i + 6])}`;
    }
  }
  return 'avc1.640033';
}
const HW = { auto: 'no-preference', hardware: 'prefer-hardware', software: 'prefer-software' };

// "auto": H.265 like chiaki-ng's PS5 default when this browser can decode it, else H.264
async function resolveCodec(codec) {
  if (codec !== 'auto') return codec;
  try {
    const r = await VideoDecoder.isConfigSupported({ codec: 'hev1.1.6.L153.B0', hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true });
    return r.supported ? 'h265' : 'h264';
  } catch { return 'h264'; }
}

function applyVideoLayout() {
  $('video').style.objectFit = { fit: 'contain', zoom: 'cover', stretch: 'fill' }[s.windowType] || 'contain';
  $('stream-view').classList.toggle('hide-cursor', !!s.hideCursor);
}

class StreamSession {
  constructor(consoleId, profile, codec) {
    this.consoleId = consoleId;
    this.profile = profile;
    this.codec = codec;
    this.canvas = $('video');
    this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.decoder = null;
    this.needKey = true;
    this.audioDecoder = null;
    this.audioTs = 0;
    this.stats = { frames: 0, bytes: 0, dropped: 0, rtt: 0, congestion: [], lostWindow: [], lastWeakWarn: 0 };
    this.closedByUser = false;
  }

  async start() {
    show('stream-view');
    applyVideoLayout();
    $('stats').hidden = !s.showStats;
    $('stream-status').textContent = 'Connecting to PS5…';
    $('stream-status').hidden = false;
    buildProfileMenu(this.profile);
    if (s.autoFullscreen) toggleFullscreen(true);
    if (s.audioVideo !== 'no-audio' && s.audioVideo !== 'neither') await this.setupAudio().catch((e) => console.warn('audio', e));
    const p = this.profile;
    const q = new URLSearchParams({ console: this.consoleId, res: p.res, fps: p.fps, bitrate: p.bitrate, codec: this.codec,
      loss: (s.packetLossMax / 100).toFixed(2), idr: s.idrOnFec ? '1' : '0' });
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

  onEvent(ev) {
    switch (ev.type) {
      case 'console': this.nickname = ev.nickname; break;
      case 'starting':
        $('stream-status').textContent = `Starting ${ev.width}×${ev.height} @ ${ev.fps} fps, ${(ev.bitrate / 1000).toFixed(1)} Mbps…`;
        break;
      case 'connected':
        $('stream-status').hidden = s.audioVideo !== 'no-video' && s.audioVideo !== 'neither';
        if (!$('stream-status').hidden) $('stream-status').textContent = `${s.audioVideo === 'neither' ? 'Audio and video' : 'Video'} disabled (Settings → General)`;
        input.lastSent = ''; sendPad();
        break;
      case 'audio_header': if (s.audioVideo !== 'no-audio' && s.audioVideo !== 'neither') this.configureAudio(ev); break;
      case 'login_pin': {
        const pin = prompt(ev.incorrect ? 'Wrong PIN. Enter the PS5 Remote Play login PIN:' : 'Enter the PS5 Remote Play login PIN:');
        if (pin) this.sendJson({ cmd: 'pin', pin });
        break;
      }
      case 'rumble': {
        const k = RUMBLE_SCALE[s.rumble] ?? 1;
        const l = Math.min(255, Math.round(ev.left * k)), r = Math.min(255, Math.round(ev.right * k));
        if (input.hid?.device) input.hid.setRumble(l, r); else this.gamepadRumble(l, r);
        break;
      }
      case 'triggers': if (input.hid?.device) input.hid.setTriggers(ev.type_left, ev.left, ev.type_right, ev.right); break;
      case 'led': if (input.hid?.device) input.hid.setLed(ev.r, ev.g, ev.b); break;
      case 'player_index': if (input.hid?.device) input.hid.setPlayer(ev.index); break;
      case 'congestion': this.onCongestion(); break;
      case 'pong': this.stats.rtt = performance.now() - ev.t; break;
      case 'quit':
        this.quitReason = ev.reason + (ev.detail ? `: ${ev.detail}` : '');
        this.quitError = ev.error;
        break;
    }
  }

  gamepadRumble(left, right) {
    if (!left && !right && !this.rumbling) return;
    this.rumbling = !!(left || right);
    const gp = [...navigator.getGamepads()].find((g) => g?.vibrationActuator);
    gp?.vibrationActuator.playEffect('dual-rumble', { duration: 150, strongMagnitude: left / 255, weakMagnitude: right / 255 }).catch(() => {});
  }

  onCongestion() {
    const now = Date.now();
    this.stats.congestion = this.stats.congestion.filter((t) => now - t < 15000);
    this.stats.congestion.push(now);
    if (!s.autoDown || this.stats.congestion.length < 3) { toast('Connection can’t keep up. Try a lower quality.'); return; }
    const next = QUALITY_LADDER.find((q) => q.bitrate < this.profile.bitrate);
    if (next) {
      sessionOverride = { res: next.res, fps: next.fps, bitrate: next.bitrate };
      this.reconnect(`Network too slow, dropping to ${next.label}`);
    }
  }

  // Weak Wifi Notification: share of video frames lost on the way from the PS5
  trackLoss(lost) {
    const w = this.stats.lostWindow;
    w.push(lost);
    if (w.length > 300) w.shift();
    const totalLost = w.reduce((a, b) => a + b, 0);
    const pct = (100 * totalLost) / (w.length + totalLost);
    if (w.length >= 120 && pct >= s.weakWifi && Date.now() - this.stats.lastWeakWarn > 30000) {
      this.stats.lastWeakWarn = Date.now();
      toast(`Weak connection: ${pct.toFixed(1)}% of video lost`);
    }
  }

  async configureVideo(keyData) {
    const config = {
      codec: this.codec === 'h264' ? h264CodecString(keyData) : this.codec === 'h265hdr' ? 'hev1.2.4.L153.B0' : 'hev1.1.6.L153.B0',
      optimizeForLatency: true,
      hardwareAcceleration: HW[s.hwDecoder] || 'no-preference',
    };
    const sup = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
    if (!sup.supported) {
      this.fail(`This browser can’t decode ${config.codec}${s.hwDecoder !== 'auto' ? ` with Hardware Decoder set to ${s.hwDecoder}` : ''}. Choose H264 in Settings → Stream.`);
      return false;
    }
    this.decoder = new VideoDecoder({
      output: (frame) => this.drawFrame(frame),
      error: (e) => { console.warn('decoder error', e); this.decoder = null; this.needKey = true; this.sendJson({ cmd: 'idr' }); },
    });
    this.decoder.configure(config);
    return true;
  }

  drawFrame(frame) {
    if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
      this.canvas.width = frame.displayWidth; this.canvas.height = frame.displayHeight;
    }
    this.ctx.drawImage(frame, 0, 0);
    frame.close();
    this.stats.frames++;
  }

  async onMedia(buf) {
    this.stats.bytes += buf.length;
    if (buf[0] === 1) {
      const isKey = (buf[1] & 1) === 1;
      this.trackLoss((buf[2] | (buf[3] << 8) | (buf[4] << 16) | (buf[5] << 24)) >>> 0);
      if (s.audioVideo === 'no-video' || s.audioVideo === 'neither') return;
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
      if (this.decoder.decodeQueueSize > 4 && !isKey) { this.stats.dropped++; this.needKey = true; this.sendJson({ cmd: 'idr' }); return; }
      try {
        this.decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: performance.now() * 1000, data }));
      } catch (e) { console.warn(e); this.needKey = true; this.sendJson({ cmd: 'idr' }); }
    } else if (buf[0] === 2 && this.audioDecoder?.state === 'configured') {
      this.audioDecoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: this.audioTs, data: buf.subarray(1) }));
      this.audioTs += this.audioFrameUs;
    }
  }

  async setupAudio() {
    this.actx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    let sink = s.outputDevice;
    if (!sink && s.outputDeviceName && this.actx.setSinkId) {
      const ds = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) || [];
      sink = (ds.find((d) => d.kind === 'audiooutput' && d.label && (d.label === s.outputDeviceName || d.label.includes(s.outputDeviceName))) || {}).deviceId || '';
    }
    if (sink && this.actx.setSinkId) await this.actx.setSinkId(sink).catch(() => toast('Saved audio output not found, using default'));
    await this.actx.audioWorklet.addModule('audio-worklet.js');
    this.player = new AudioWorkletNode(this.actx, 'pcm-player', { outputChannelCount: [2] });
    this.player.port.postMessage({ config: { targetMs: s.audioBuffer, maxMs: Math.max(s.audioBuffer * 3, 80) } });
    this.gain = new GainNode(this.actx, { gain: s.volume / 100 });
    this.player.connect(this.gain).connect(this.actx.destination);
    await this.actx.resume();
  }

  configureAudio({ channels, rate, frame_size }) {
    if (!('AudioDecoder' in window) || !this.player) { toast('No audio: this browser lacks WebCodecs audio'); return; }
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

  updateStats() {
    const st = this.stats;
    $('stats').textContent = `${st.frames} fps · ${((st.bytes * 8) / 1e6).toFixed(1)} Mbps · RTT ${st.rtt.toFixed(0)} ms`
      + (st.dropped ? ` · ${st.dropped} skipped` : '') + ` · ${this.profile.res}p${this.profile.fps} ${this.codec.toUpperCase()}`
      + ` · ${this.profile.which === 'remote' ? 'Remote' : 'Local'}`;
    st.frames = 0; st.bytes = 0;
  }

  reconnect(msg) {
    toast(msg);
    this.closedByUser = true;
    this.teardown(true);
    setTimeout(() => startStream(this.consoleId), 1500);
  }

  async stop() {
    let action = s.actionOnDisconnect;
    if (action === 'ask') {
      action = await confirmDialog('Disconnect from the PS5. Put it in rest mode too?', [['Cancel', 'cancel'], ['Just disconnect', 'nothing'], ['Rest mode', 'sleep', true]]);
      if (action === 'cancel' || !action) return;
    }
    this.closedByUser = true;
    this.sendJson({ cmd: action === 'sleep' ? 'sleep' : 'stop' });
    setTimeout(() => this.teardown(), action === 'sleep' ? 1500 : 500);
  }

  fail(msg) { this.quitReason = msg; this.quitError = true; this.closedByUser = false; this.teardown(); }
  onClosed() { if (!this.tornDown) this.teardown(); }

  teardown(silent) {
    if (this.tornDown) return;
    this.tornDown = true;
    clearInterval(this.pingTimer); clearInterval(this.statsTimer);
    for (const x of [() => this.ws?.close(), () => this.decoder?.close(), () => this.audioDecoder?.close(), () => this.actx?.close(), () => this.wakeLock?.release()]) {
      try { x(); } catch {}
    }
    input.hid?.resetEffects();
    if (session === this) session = null;
    if (silent) return;
    sessionOverride = null;
    $('toolbar').classList.remove('pinned');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    goHome();
    if (this.quitReason && (this.quitError || !this.closedByUser)) toast(`Disconnected: ${this.quitReason}`, 6000);
  }
}

async function startStream(consoleId) {
  if (!('VideoDecoder' in window)) { toast('This browser has no WebCodecs. Use Chrome, Edge, or the Quest browser over HTTPS.', 8000); return; }
  if (session) return;
  const profile = activeProfile();
  session = new StreamSession(consoleId, profile, await resolveCodec(profile.codec));
  await session.start();
}

// ------------------------------------------------------------------ stream toolbar

function buildProfileMenu(p) {
  const sel = $('profile-live');
  const opts = [['local', `Local profile · ${s.local.res}p${s.local.fps}`], ['remote', `Remote profile · ${s.remote.res}p${s.remote.fps}`],
    ...QUALITY_LADDER.map((q, i) => [`q${i}`, q.label])];
  sel.replaceChildren(...opts.map(([v, t]) => h('option', { value: v }, t)));
  const qi = sessionOverride ? QUALITY_LADDER.findIndex((q) => q.bitrate === sessionOverride.bitrate && q.res === sessionOverride.res) : -1;
  sel.value = qi >= 0 ? `q${qi}` : p.which;
}
$('profile-live').addEventListener('change', () => {
  const v = $('profile-live').value;
  if (v.startsWith('q')) { const q = QUALITY_LADDER[+v.slice(1)]; sessionOverride = { res: q.res, fps: q.fps, bitrate: q.bitrate }; }
  else sessionOverride = { ...s[v], which: v };
  session?.reconnect('Switching quality…');
});

function toggleFullscreen(force) {
  if (document.fullscreenElement && force !== true) document.exitFullscreen();
  else if (!document.fullscreenElement) $('stream-view').requestFullscreen({ navigationUI: 'hide' })
    .then(() => screen.orientation?.lock?.('landscape').catch(() => {})).catch(() => {});
}
function toggleMenu() { $('toolbar').classList.toggle('pinned'); pokeToolbar(); }

$('disconnect-btn').addEventListener('click', () => session?.stop());
$('ps-btn').addEventListener('click', () => session?.sendJson({ cmd: 'home' }));
$('fullscreen-btn').addEventListener('click', () => toggleFullscreen());
$('video').addEventListener('dblclick', () => { if (s.dblClickFullscreen) toggleFullscreen(); });
$('stats-btn').addEventListener('click', () => { $('stats').hidden = !$('stats').hidden; });
$('help-btn').addEventListener('click', () => {
  $('help').hidden = !$('help').hidden;
  $('help').replaceChildren(h('b', {}, 'Keyboard: '),
    ACTIONS.filter(([id]) => s.keys[id]).map(([id, label]) => `${label} ${s.keys[id].replace(/^Key|^Digit/, '')}`).join(' · '));
});

let toolbarTimer;
function pokeToolbar() {
  $('toolbar').classList.add('visible');
  $('stream-view').classList.add('show-cursor');
  clearTimeout(toolbarTimer);
  toolbarTimer = setTimeout(() => {
    if (!$('toolbar').classList.contains('pinned')) $('toolbar').classList.remove('visible');
    $('stream-view').classList.remove('show-cursor');
  }, 3000);
}
$('stream-view').addEventListener('pointermove', pokeToolbar);
$('stream-view').addEventListener('pointerdown', (e) => { if (!s.mouseTouchpad || e.target.closest('#toolbar')) pokeToolbar(); });

// ------------------------------------------------------------------ start

updateControllerLabel();
requestAnimationFrame(inputLoop);
DualSenseHID.findGranted().then((d) => d && attachHid(d)).catch(() => {});
if (!window.isSecureContext) toast('Not a secure context: open this page over HTTPS or streaming won’t work.', 10000);
boot();
