import { DualSenseHID, BTN, hidEvents, hidLog } from './dualsense.js';
import { loadSettings, importSettings, renderSettings, QUALITY_LADDER, ACTIONS, comboMask, h, saveSettings } from './settings.js';
import { TouchControls, isTouchDevice } from './touch-controls.js';
import { DualSenseHapticsAudio } from './dualsense-haptics.js';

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

// Centred loading spinner while a menu waits on the server (shown only if it takes >200 ms)
const busy = {
  n: 0, timer: null,
  start() { if (this.n++ === 0) this.timer = setTimeout(() => { $('busy').hidden = false; }, 200); },
  end() { if (--this.n <= 0) { this.n = 0; clearTimeout(this.timer); $('busy').hidden = true; } },
};

async function api(path, opts = {}) {
  const quiet = !!opts.quiet;
  const init = { credentials: 'same-origin', ...opts };
  delete init.quiet;
  if (!quiet) busy.start();
  try { return await apiFetch(path, opts, init); } finally { if (!quiet) busy.end(); }
}
async function apiFetch(path, opts, init) {
  if (opts.json !== undefined) {
    init.method = init.method || 'POST';
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(opts.json);
    delete init.json;
  }
  let r;
  try { r = await fetch(path, init); }
  catch { return { ok: false, offline: true, error: 'Can’t reach the chiaki-web server' }; }
  if (r.status === 401 && !path.startsWith('/api/login')) {
    // mid-stream the stream view stays up: the session decides what to do
    if (!session) show('login-view');
    const e = new Error('login required'); e.loginRequired = true; throw e;
  }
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
async function loadDiscovered(quiet = false) {
  const r = await api('/api/discover', { quiet }).catch(() => ({}));
  state.discovered = r.ok ? r.hosts.filter((x) => !x.registered && !x.hidden) : [];
  state.hiddenFound = r.ok ? r.hosts.filter((x) => x.hidden) : [];
}

async function goHome() {
  show('home-view');
  // show the last known list straight away (instant after a disconnect), then
  // refresh console states behind it
  if (state.consoles?.length) renderHome();
  await loadConsoles();
  if (!$('home-view').hidden) renderHome();
  loadDiscovered(true).then(() => { if (!$('home-view').hidden) renderHome(); });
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

// ------------------------------------------------------------------ network watch (Local <-> Remote without reloading)
// The server classifies each request by its source address (LAN vs VPN).
// Re-check when the browser says the connection changed, when the page comes
// back to the foreground, and every 5 s as a backstop.
let signedOut = false;
async function refreshNetwork() {
  const r = await api('/api/network', { quiet: true }).catch((e) => { if (e.loginRequired) signedOut = true; return null; });
  if (r?.ok) signedOut = false;
  if (!r?.ok || r.network === state.network) return !!r?.ok;
  const was = state.network;
  state.network = r.network;
  $('network-badge').textContent = state.network === 'remote' ? 'Remote (VPN)' : 'Local';
  if (s.useProfile === 'auto' && session && !session.tornDown && !session.switching && !session.recovering && !sessionOverride) {
    const next = activeProfile();
    if (next.which !== session.profile.which) session.switchProfile(next, `Now on ${state.network === 'remote' ? 'Remote (VPN)' : 'Local'}, switching`);
  } else if (was && !session) {
    toast(`Now on ${state.network === 'remote' ? 'Remote (VPN)' : 'Local'}`);
  }
  return true;
}
const netCheckSoon = () => { setTimeout(refreshNetwork, 300); setTimeout(refreshNetwork, 2500); };
window.addEventListener('online', netCheckSoon);
navigator.connection?.addEventListener?.('change', () => { netCheckSoon(); session?.checkStall(1500); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) netCheckSoon(); });
setInterval(() => { if (!document.hidden && $('login-view').hidden && $('setup-view').hidden) refreshNetwork(); }, 5000);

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
  loadDiscovered(true).then(() => { if (!$('home-view').hidden) renderHome(); });
}

// ------------------------------------------------------------------ settings view

let settingsUI = null;
const loadHidden = loadConsoles;
async function openSettings(tab) {
  // Open straight away. Only a first visit waits for the console list; the
  // LAN search (about a second) updates the Consoles tab when it's done.
  if (!state.consoles?.length) await loadConsoles();
  else loadConsoles().then(() => { if (!$('settings-view').hidden && settingsUI?.current() === 'Consoles') settingsUI.show('Consoles'); });
  loadDiscovered(true).then(() => { if (!$('settings-view').hidden && settingsUI?.current() === 'Consoles') settingsUI.show('Consoles'); });
  show('settings-view');
  settingsUI = renderSettings({
    s, root: $('tab-body'), tabsEl: $('tabs'), api,
    hooks: {
      initialTab: tab,
      network: () => state.network,
      refreshHome: () => {},
      applyVideoLayout,
      afterRender: () => { updateControllerLabel(); showVersion(); },
      hidButton: () => h('span', { class: 'row gap' },
        h('button', { hidden: !DualSenseHID.supported(), onclick: connectHid }, 'Connect DualSense (USB / Bluetooth)'),
        h('button', { hidden: !DualSenseHID.supported(), onclick: resetHid, title: 'Makes Chrome let go of a stuck DualSense, then asks for it again' }, 'Reset DualSense')),
      hidLog: () => {
        const pre = h('pre', { class: 'hid-log small' }, hidEvents.join('\n') || '(nothing yet)');
        const iv = setInterval(() => { if (!pre.isConnected) return clearInterval(iv); pre.textContent = (hidEvents.join('\n') || '(nothing yet)') + (input.hid?.device ? `\nnow: ${input.hid.kind} entry, opened=${input.hid.device.opened}, reports ${input.hid.fresh ? 'flowing' : 'silent'} (${input.hid.rawText})` : '\nnow: not attached'); }, 1000);
        return h('details', {}, h('summary', {}, 'DualSense log'), pre,
          h('button', { onclick: () => navigator.clipboard?.writeText(pre.textContent).then(() => toast('Copied')) }, 'Copy log'));
      },
      testRumble,
      controllerChoices: () => {
        const list = [['auto', 'Auto (last used, DualSense first)']];
        if (DualSenseHID.supported() || connectedPads().some((g) => padKey(g) === 'dualsense')) list.push(['dualsense', `DualSense${input.hid?.device ? ` (${input.hid.bluetooth ? 'Bluetooth' : 'USB'}, connected)` : ''}`]);
        for (const g of connectedPads()) if (padKey(g) !== 'dualsense' && !list.some(([k]) => k === padKey(g))) list.push([padKey(g), padName(g)]);
        if (s.preferredController?.startsWith('gp:') && !list.some(([k]) => k === s.preferredController)) list.push([s.preferredController, `${s.preferredController.slice(3).replace(/\s*\(.*?\)\s*/g, ' ').trim()} (not connected)`]);
        return list;
      },
      enableAndTestHaptics,
      hapticsDiag: () => {
        const info = h('div', { class: 'muted small' });
        const upd = () => { info.textContent = haptics.info(); };
        const iv = setInterval(() => { if (!info.isConnected) return clearInterval(iv); upd(); }, 1000);
        upd();
        const play = async (chs, opts, what) => {
          if (!haptics.active && !(await ensureHaptics(true))) { upd(); return; }
          haptics.tone(chs, opts); upd();
          toast(`Playing on ${what}`, 2000);
        };
        // Chrome permissions / routing checks (refreshed while the panel is open)
        const checks = h('pre', { class: 'hid-log small' }, 'checking…');
        const runChecks = () => DualSenseHapticsAudio.chromeChecks().then((l) => { checks.textContent = l.join('\n'); }).catch(() => {});
        // (runs only while the panel is open; see the toggle handler below)
        const iv2 = setInterval(() => { if (!checks.isConnected) return clearInterval(iv2); if (checks.closest('details')?.open) runChecks(); }, 3000);
        // which audio output is the DualSense: chosen automatically, or by hand
        const pickEl = h('select', { onchange: async () => {
          s.hapticsDeviceName = pickEl.value; saveSettings(s);
          await haptics.close(); await ensureHaptics(true); upd();
          toast(haptics.active ? `Haptics now use “${haptics.device.label}”` : 'Could not open that device', 4000);
        } }, h('option', { value: '' }, 'Automatic (DualSense / Wireless Controller)'));
        let listed = false;
        const listOutputs = () => {
          if (listed) return; listed = true;
          if (s.hapticsDeviceName) pickEl.append(h('option', { value: s.hapticsDeviceName }, s.hapticsDeviceName));
          pickEl.value = s.hapticsDeviceName || '';
          DualSenseHapticsAudio.outputs(true).then((outs) => {
            pickEl.replaceChildren(pickEl.options[0], ...outs.map((d) => h('option', { value: d.label }, d.label)));
            pickEl.value = s.hapticsDeviceName || '';
            hidLog(`audio outputs: ${outs.map((d) => d.label).join(' | ') || '(none visible)'}`);
          }).catch(() => {});
        };
        return h('details', { ontoggle: (e) => { if (e.currentTarget.open) { listOutputs(); runChecks(); upd(); } } }, h('summary', {}, 'Haptics diagnostics'),
          h('p', { class: 'row gap wrap' }, h('span', {}, 'Haptics audio device:'), pickEl),
          h('p', { class: 'muted small' }, 'Must be the DualSense’s own output, often “Speakers (Wireless Controller)” or “… (DualSense Wireless Controller)”. If the tones come out of the PC speakers, pick the controller here.'),
          h('p', { class: 'muted small' }, 'Each button plays a tone on one part of the DualSense’s USB audio device. Tell which ones you feel or hear.'),
          h('div', { class: 'row gap wrap' },
            h('button', { onclick: () => play([0, 1], { freq: 440, level: 0.3 }, 'channels 1+2 (controller speaker: you should hear a beep)') }, 'Speaker beep (ch 1+2)'),
            h('button', { onclick: () => play([2], {}, 'channel 3 (left actuator)') }, 'Left actuator (ch 3)'),
            h('button', { onclick: () => play([3], {}, 'channel 4 (right actuator)') }, 'Right actuator (ch 4)'),
            h('button', { onclick: () => play([2, 3], {}, 'channels 3+4 (both actuators)') }, 'Both actuators (ch 3+4)'),
            h('button', { onclick: () => play([0, 1, 2, 3], {}, 'all 4 channels') }, 'All channels')),
          info,
          checks);
      },
      hapticsStatus: () => (haptics.active ? `On: ${haptics.device.label}` : !input.hid?.device ? 'Connect the DualSense by USB first'
        : input.hid.bluetooth ? 'Bluetooth: rumble emulation (haptics audio needs USB)' : 'Off (rumble emulation)'),
      setHapticGain: () => haptics.setGain(s.hapticIntensity / 100),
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
  const [psn, srv] = await Promise.all([api('/api/psn'), api('/api/server-settings')]);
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
    h('p', { class: 'muted small', id: 'version-line' }, 'chiaki-web, built on chiaki-ng’s core library. AGPL-3.0.'),
  ];
}

// Controllers → Test rumble: checks the browser ↔ controller part on its own
async function testRumble() {
  if (rumbleToHid()) {
    input.hid.setRumble(200, 200);
    setTimeout(() => input.hid?.setRumble(0, 0), 600);
    toast(`Rumbling ${input.hid.name} for 0.6 s`);
    return;
  }
  const a = pickController();
  const gp = a?.kind === 'gp' ? a.gp : connectedPads()[0];
  if (!gp) { toast('No controller found. Press a button on it first so the browser sees it.'); return; }
  if (!gp.vibrationActuator) { toast(`This browser doesn’t support vibration for “${gp.id}”.`, 6000); return; }
  try {
    const r = await gp.vibrationActuator.playEffect('dual-rumble', { duration: 600, strongMagnitude: 0.8, weakMagnitude: 0.8 });
    toast(r === 'complete' ? 'Rumble sent. If the controller didn’t vibrate, this browser/OS can’t drive its motors.' : `Rumble result: ${r}`, 6000);
  } catch (e) {
    toast(`Rumble failed: ${e.message}`, 6000);
  }
}

// Settings → Config: which version the server is serving (written by the installer)
async function showVersion() {
  const el = document.getElementById('version-line');
  if (!el) return;
  try {
    const v = await (await fetch('version.json', { cache: 'no-store' })).json();
    el.textContent = `chiaki-web ${v.commit} (${v.date}), built on chiaki-ng’s core library. AGPL-3.0.`;
  } catch { el.textContent = 'chiaki-web (version unknown: installed before version tracking; rerun the installer), built on chiaki-ng’s core library. AGPL-3.0.'; }
}

async function changePassword() {
  const current = prompt('Current password:');
  if (current === null) return;
  const pw = prompt('New password (at least 10 characters):');
  if (pw === null) return;
  const r = await api('/api/password', { json: { current, password: pw } });
  toast(r.ok ? 'Password changed. Other devices were signed out.' : r.error);
}

// ------------------------------------------------------------------ DualSense haptics over USB audio

const haptics = new DualSenseHapticsAudio();
const hapticsWanted = () => s.dualsenseHaptics === 'audio' && !!input.hid?.device && !input.hid.bluetooth && DualSenseHapticsAudio.supported();

// Open the DualSense's audio output for haptics. ask=true may show the browser's
// microphone prompt (needed once to see device names). Returns true when active.
async function ensureHaptics(ask = false) {
  if (!hapticsWanted()) { if (haptics.active) await haptics.close(); return false; }
  try {
    const dev = await DualSenseHapticsAudio.findDevice(ask, s.hapticsDeviceName);
    if (!dev) {
      if (ask) toast('DualSense audio device not found. Connect the controller by USB cable (Bluetooth has no haptics audio).', 7000);
      return false;
    }
    if (!haptics.active || haptics.device?.deviceId !== dev.deviceId) { await haptics.open(dev); hidLog(`haptics device: ${dev.label}`); }
    haptics.setGain(s.hapticIntensity / 100);
    return true;
  } catch (e) {
    toast(`DualSense haptics unavailable: ${e.message}. Using rumble instead.`, 9000);
    return false;
  }
}

// Keep the DualSense's haptics audio open whenever it's attached (so a stream
// started afterwards gets haptics, and a re-plug mid-stream plays them again);
// close it when the DualSense goes. The stream itself is not changed.
let hapticsSyncing = null;
function syncHaptics() {
  if (hapticsSyncing) return hapticsSyncing;
  hapticsSyncing = (async () => {
    if (hapticsWanted() && !haptics.active) await ensureHaptics(false);
    if (!hapticsWanted() && haptics.active) await haptics.close();
    const on = haptics.active;
    hapticsLog(`haptics ${on ? `on: ${haptics.device.label}` : 'off'} (${!input.hid?.device ? 'no DualSense over WebHID' : input.hid.bluetooth ? 'Bluetooth' : s.dualsenseHaptics !== 'audio' ? 'set to rumble' : on ? 'USB' : 'audio device not opened'})`);
  })().finally(() => { hapticsSyncing = null; });
  return hapticsSyncing;
}
function hapticsLog(msg) { if (msg !== hapticsLog.last) { hapticsLog.last = msg; hidLog(msg); } }

async function enableAndTestHaptics() {
  if (!input.hid?.device) { toast('Connect the DualSense first (Connect DualSense, USB).'); return; }
  if (input.hid.bluetooth) { toast('Haptics audio needs the USB cable; over Bluetooth rumble emulation is used.', 6000); return; }
  if (s.dualsenseHaptics !== 'audio') { s.dualsenseHaptics = 'audio'; }
  if (await ensureHaptics(true)) {
    haptics.test();
    toast(`Haptics audio on (${haptics.device.label}). You should feel a short buzz.`, 6000);
    settingsUI?.show('Controllers');
  }
}

// ------------------------------------------------------------------ input

const input = {
  hid: null,
  pad: { buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0, touches: [{ active: false, x: 0, y: 0 }, { active: false, x: 0, y: 0 }] },
  keys: new Set(),
  mouse: { active: false, x: 0, y: 0, click: false },
  lastSent: '',
  comboWasDown: false,
  virtual: 0, // on-screen buttons outside the touch controls (stream menu PS button)
};

// ---- which controller drives the PS5
// Every connected pad is a candidate: the DualSense over WebHID ("dualsense",
// used only while its reports are arriving; otherwise its Gamepad API entry
// stands in for it) and each Gamepad API pad. Settings → Controllers →
// Default Controller picks one; Auto uses the one you touched last, with the
// DualSense preferred until something else is used.
const ctl = { lastActive: new Map(), active: null };
const padKey = (gp) => (DualSenseHID.isDualSenseGamepad(gp) ? 'dualsense' : `gp:${gp.id}`);
const connectedPads = () => [...navigator.getGamepads()].filter((g) => g && g.connected);
const padName = (gp) => gp.id.replace(/\s*\(.*?\)\s*/g, ' ').trim() || 'Gamepad';

function noteGamepadActivity() {
  const now = performance.now();
  for (const gp of connectedPads()) {
    if (gp.buttons.some((x) => x.pressed) || gp.axes.some((a) => Math.abs(a) > 0.35)) ctl.lastActive.set(padKey(gp), now);
  }
}
function noteHidActivity(st) {
  if (st.buttons || st.l2 > 20 || st.r2 > 20 || Math.abs(st.lx) > 11000 || Math.abs(st.ly) > 11000
    || Math.abs(st.rx) > 11000 || Math.abs(st.ry) > 11000 || st.touches.some((t) => t.active)) ctl.lastActive.set('dualsense', performance.now());
}

function resolveController(key, pads) {
  if (key === 'dualsense') {
    if (input.hid?.fresh) return { key, kind: 'hid' };
    const gp = pads.find((g) => padKey(g) === 'dualsense');
    return gp ? { key, kind: 'gp', gp } : null;
  }
  const gp = pads.find((g) => padKey(g) === key);
  return gp ? { key, kind: 'gp', gp } : null;
}

function pickController() {
  const pads = connectedPads();
  if (s.preferredController && s.preferredController !== 'auto') {
    const c = resolveController(s.preferredController, pads);
    if (c) return c;
  }
  const keys = [];
  if (input.hid?.device || pads.some((g) => padKey(g) === 'dualsense')) keys.push('dualsense');
  for (const g of pads) if (!keys.includes(padKey(g))) keys.push(padKey(g));
  // most recently used first; ties keep order (DualSense first)
  keys.sort((x, y) => (ctl.lastActive.get(y) ?? -1) - (ctl.lastActive.get(x) ?? -1));
  for (const k of keys) { const c = resolveController(k, pads); if (c) return c; }
  return null;
}

function updateControllerLabel() {
  const pads = connectedPads();
  const c = ctl.active || pickController();
  let txt = s.keyboardAsController ? 'No controller · keyboard works' : 'No controller';
  if (c?.kind === 'hid' && input.hid) txt = `${input.hid.name} · connected`;
  else if (c?.kind === 'gp') txt = `${padName(c.gp)} · buttons & sticks${input.hid?.device && c.key === 'dualsense' ? ' (WebHID not responding)' : ''}`;
  const others = pads.length + (input.hid?.device && !pads.some((g) => padKey(g) === 'dualsense') ? 1 : 0) - (c ? 1 : 0);
  if (c && others > 0) txt += ` · +${others} more`;
  for (const el of document.querySelectorAll('.controller-label')) {
    // stream menu: "DualSense (USB) · connected · 🔌 75% charging" (battery follows in #battery-label)
    el.textContent = el.closest('#stream-view') ? txt.replace(/ · \+\d+ more$/, '') : txt;
  }
  // a DualSense visible as a plain gamepad but not yet allowed for WebHID: offer the one-time tap
  const dsSeen = pads.some((g) => padKey(g) === 'dualsense');
  // attached but silent (or a device that hung): offer the reset instead
  const stuck = DualSenseHID.supported() && dsSeen && !input.hid?.fresh && (!!input.hid?.device || hidTrouble);
  const offer = DualSenseHID.supported() && !input.hid?.device;
  for (const id of ['hid-btn', 'hid-btn-stream']) {
    const btn = $(id);
    if (!btn) continue;
    btn.hidden = !(offer || stuck) || (id === 'hid-btn-stream' && !dsSeen);
    btn.textContent = stuck ? 'DualSense full support stuck: reset' : dsSeen ? 'DualSense detected: enable full support' : 'Connect DualSense (USB) for full support';
    btn.dataset.reset = stuck ? '1' : '';
    btn.classList.toggle('primary', dsSeen);
  }
}
window.addEventListener('gamepadconnected', updateControllerLabel);
window.addEventListener('gamepaddisconnected', updateControllerLabel);
let labelKey = '';
setInterval(() => {
  const c = pickController();
  const k = `${c?.key}|${c?.kind}|${connectedPads().length}|${!!input.hid?.device}|${!!input.hid?.fresh}|${hidTrouble}`;
  if (k !== labelKey) { labelKey = k; ctl.active = c; updateControllerLabel(); }
}, 500);

let hidAttaching = null;
// HIDDevice objects that hung on open(): never touch them again (each retry
// on a wedged device makes it worse); a re-plug gives a fresh object.
const hidStuck = new WeakSet();
let hidTrouble = false; // last WebHID connection went silent or hung: the button resets instead
let reattachTimer = null;
function scheduleHidReattach() {
  clearTimeout(reattachTimer);
  let tries = 0;
  const tick = async () => {
    if (input.hid?.device || tries++ > 10) return;
    const d = await DualSenseHID.findGranted().catch(() => null);
    if (d && !hidStuck.has(d)) await attachHid(d, { quiet: true });
    if (!input.hid?.device) reattachTimer = setTimeout(tick, 3000);
  };
  reattachTimer = setTimeout(tick, 3000);
}

// The controller in use went away mid-stream (unplugged, sleep, battery, BT drop).
// Same as chiaki-ng (StreamSession::UpdateGamepads): drop it and send the state
// of whatever is left (another pad, keyboard, touch), or nothing pressed. No
// button is pressed for you; a game that pauses on release does that itself.
function controllerLost(name) {
  input.virtual = 0;
  sendPad();
  if (session) toast(`${name} disconnected`, 3000);
}
window.addEventListener('gamepaddisconnected', (e) => {
  const key = padKey(e.gamepad);
  if (ctl.active?.key !== key) return;
  if (key === 'dualsense' && input.hid?.fresh) return; // WebHID still delivering
  controllerLost(key === 'dualsense' ? 'DualSense' : padName(e.gamepad));
});
// Page going away or the computer going to sleep: let go of the DualSense so
// Chrome doesn't keep it claimed after a refresh.
window.addEventListener('pagehide', () => input.hid?.release());
document.addEventListener('freeze', () => input.hid?.release());
async function attachHid(device, { quiet = false } = {}) {
  if (input.hid?.device === device && input.hid.fresh) return;
  if (hidAttaching) return hidAttaching;
  hidAttaching = (async () => {
    if (input.hid) { const old = input.hid; input.hid = null; await old.close().catch(() => {}); }
    // Try this device and every other granted DualSense entry at once and keep
    // the one that really sends reports: on Windows a paired-but-absent
    // Bluetooth entry opens fine and then stays silent forever.
    const cands = [device, ...(await DualSenseHID.allGranted().catch(() => []))]
      .filter((d, i, arr) => d && arr.indexOf(d) === i && !hidStuck.has(d));
    if (!cands.length) throw new Error('the controller is still held from its last connection. Use “Reset DualSense”, or unplug it, wait 2 seconds and plug it back in');
    const mk = () => {
      const ds = new DualSenseHID({
        onState: (st) => { if (input.hid !== ds) return; input.pad = st; noteHidActivity(st); sendPad(); },
        onMotion: (g, a) => { if (input.hid === ds && ctl.active?.kind === 'hid') session?.sendMotion(s.gyroInverted ? g.map((x) => -x) : g, a); },
        onMuteButton: () => { if (input.hid === ds && session) toggleMic(); },
        onDisconnect: (reason) => {
          if (input.hid !== ds) return;
          input.hid = null; ctl.active = pickController(); haptics.close().then(syncHaptics); updateControllerLabel(); updateTouchControls();
          // still visible as a plain gamepad? then input carries on, nothing was lost
          if (!connectedPads().some((g) => padKey(g) === 'dualsense')) controllerLost('DualSense');
          else toast('DualSense full support stopped responding; using basic gamepad input');
          if (reason !== 'unplugged') { hidTrouble = true; scheduleHidReattach(); }
          updateControllerLabel();
        },
      });
      return ds;
    };
    hidLog(`attach: trying ${cands.length} DualSense entr${cands.length > 1 ? 'ies' : 'y'}`);
    let winner = null, fallback = null;
    for (let attempt = 1; attempt <= 3 && !winner; attempt++) {
      const tries = cands.map(async (d) => {
        const ds = mk();
        try { await ds.open(d); } catch (e) { hidStuck.add(d); hidLog(`  ${d.productName}: open failed: ${e.message}`); return null; }
        const ok = await ds.waitForReports(2000);
        hidLog(`  ${ds.kind} entry: ${ok ? 'reports flowing' : 'silent'} (${ds.rawText}), attempt ${attempt}`);
        return { ds, ok };
      });
      // first entry that sends wins straight away (a silent ghost entry would
      // otherwise hold every attach up for its full timeout)
      const first = await new Promise((resolve) => {
        let left = tries.length;
        tries.forEach((t) => t.then((r) => { if (r?.ok) resolve(r.ds); if (--left === 0) resolve(null); }));
      });
      if (first) for (const t of tries) t.then((r) => { if (r && r.ds !== first) r.ds.close().catch(() => {}); });
      const res = first ? [{ ds: first, ok: true }] : (await Promise.all(tries)).filter(Boolean);
      winner = res.find((r) => r.ok)?.ds || null;
      const keep = winner || (attempt === 3 ? (res.find((r) => r.ds.device === device) || res[0])?.ds : null);
      for (const r of res) if (r.ds !== keep) await r.ds.close().catch(() => {});
      fallback = keep;
      if (!winner && attempt < 3) await new Promise((r) => setTimeout(r, 800));
    }
    const ds = winner || fallback;
    if (!ds) throw new Error('the controller didn’t open');
    hidTrouble = !winner;
    input.hid = ds;
    ctl.lastActive.set('dualsense', performance.now());
    updateControllerLabel();
    updateTouchControls();
    if (winner) toast(quiet ? `${ds.name} connected` : `${ds.name} connected: touchpad, motion, haptics and adaptive triggers on`);
    else toast('DualSense opened, but it sends no data over WebHID. Using basic gamepad input meanwhile. Settings → Controllers → DualSense log shows why.', 9000);
    syncHaptics();
  })().catch((e) => { hidTrouble = true; hidLog(`attach failed: ${e.message}`); toast('Could not open the DualSense: ' + e.message, 7000); updateControllerLabel(); }).finally(() => { hidAttaching = null; });
  return hidAttaching;
}
// Chrome only shows its device picker during the click itself, so
// requestDevice() must be the first thing the click does: no await before it.
async function connectHid() {
  let pick;
  try { pick = DualSenseHID.request(); hidLog('picker: opened'); }
  catch (e) { hidLog(`picker: refused: ${e.message}`); toast('Chrome refused to open the controller picker: ' + e.message, 8000); return; }
  await useChosenHid(pick);
}
async function useChosenHid(pick) {
  let dev;
  try { dev = await pick; }
  catch (e) {
    hidLog(`picker: ${e.name}: ${e.message}`);
    if (e.name !== 'NotFoundError') toast('Could not open the controller picker: ' + e.message, 8000);
    return;
  }
  if (!dev) { hidLog('picker: nothing chosen'); return; }
  hidLog(`picker: chose ${dev.productName || 'DualSense'}`);
  clearTimeout(reattachTimer);
  await hidAttaching?.catch?.(() => {}); // a background attach must not swallow this one
  await attachHid(dev);
}
for (const id of ['hid-btn', 'hid-btn-stream']) $(id)?.addEventListener('click', (e) => (e.currentTarget.dataset.reset ? resetHid() : connectHid()));
// Auto-detect: a DualSense this site was allowed before attaches by itself when plugged in
navigator.hid?.addEventListener('connect', (e) => {
  if (!DualSenseHID.isDualSense(e.device)) return;
  hidLog('Chrome: DualSense plugged in');
  // give the controller a moment to finish starting before opening it
  setTimeout(() => { if (!input.hid?.fresh) attachHid(e.device, { quiet: true }); }, 600);
});
navigator.hid?.addEventListener('disconnect', (e) => { if (DualSenseHID.isDualSense(e.device)) hidLog('Chrome: DualSense unplugged'); });
async function resetHid() {
  clearTimeout(reattachTimer);
  // picker first (it must open inside the click); the reset runs alongside it
  let pick;
  try { pick = DualSenseHID.request(); hidLog('picker: opened (reset)'); }
  catch (e) { hidLog(`picker: refused: ${e.message}`); toast('Chrome refused to open the controller picker: ' + e.message, 8000); return; }
  if (input.hid) { const old = input.hid; input.hid = null; old.release(); }
  // forget every DualSense entry so Chrome lets go of whatever it still holds
  navigator.hid.getDevices().then((devs) => {
    const ds = devs.filter((d) => DualSenseHID.isDualSense(d));
    hidLog(`reset: forgetting ${ds.length} device(s)`);
    for (const d of ds) (d.forget?.() ?? d.close()).catch(() => {});
  }).catch(() => {});
  await useChosenHid(pick);
  updateControllerLabel();
}

const BTN_OF = {
  cross: BTN.CROSS, moon: BTN.MOON, box: BTN.BOX, pyramid: BTN.PYRAMID, up: BTN.UP, down: BTN.DOWN, left: BTN.LEFT, right: BTN.RIGHT,
  l1: BTN.L1, r1: BTN.R1, l3: BTN.L3, r3: BTN.R3, options: BTN.OPTIONS, share: BTN.SHARE, touchpad: BTN.TOUCHPAD, ps: BTN.PS,
};
const NO_TOUCH = () => [{ active: false, x: 0, y: 0 }, { active: false, x: 0, y: 0 }];

function readPad(gp) {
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
  const c = ctl.active = pickController();
  let p = c?.kind === 'hid' ? { ...input.pad } : c?.kind === 'gp' ? readPad(c.gp) : null;
  const kb = readKeyboard();
  if (!p) p = kb || { buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0, touches: NO_TOUCH() };
  else if (kb) p = { ...p, buttons: p.buttons | kb.buttons, l2: Math.max(p.l2, kb.l2), r2: Math.max(p.r2, kb.r2) };
  if (touch.mode !== 'off') {
    const t = touch.state;
    p = { ...p, buttons: p.buttons | t.buttons, l2: Math.max(p.l2, t.l2), r2: Math.max(p.r2, t.r2) };
    if (t.lx || t.ly) { p.lx = t.lx; p.ly = t.ly; }
    if (t.rx || t.ry) { p.rx = t.rx; p.ry = t.ry; }
    if (t.touches.some((x) => x.active)) p.touches = t.touches;
  }
  if (s.mouseTouchpad && touch.mode === 'off' && input.mouse.active && !p.touches[0].active)
    p.touches = [{ active: true, x: input.mouse.x, y: input.mouse.y }, p.touches[1]];
  if (input.mouse.click) p.buttons |= BTN.TOUCHPAD;
  p.buttons |= input.virtual;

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
// Gamepad API pads must be polled; HID reports push. Poll always so a silent
// WebHID connection can't block input, and so Auto sees which pad you touch.
function inputLoop() { noteGamepadActivity(); sendPad(); requestAnimationFrame(inputLoop); }
setInterval(() => { noteGamepadActivity(); sendPad(); }, 16);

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
  if (!s.mouseTouchpad || !session || touch.mode !== 'off') return;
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
// chiaki-ng PushHapticsFrame: Very weak /5, Weak /2, Normal, Strong x2, Very Strong x5
const HAPTIC_SCALE = { off: 0, veryweak: 0.2, weak: 0.5, normal: 1, strong: 2, verystrong: 5 };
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

// One AudioContext for the whole page. Browsers only let audio start from a
// user gesture; creating a new context on every reconnect (profile switch,
// auto-downgrade) left it suspended, and waiting on resume() hung the switch.
const audioOut = {
  actx: null, player: null, gain: null, ready: null,
  ensure() {
    if (!this.ready) {
      this.actx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
      this.ready = this.actx.audioWorklet.addModule('audio-worklet.js').then(() => {
        this.player = new AudioWorkletNode(this.actx, 'pcm-player', { outputChannelCount: [2] });
        this.gain = new GainNode(this.actx, { gain: s.volume / 100 });
        this.player.connect(this.gain).connect(this.actx.destination);
      });
    }
    // never await resume(): without a gesture it stays pending
    if (this.actx.state !== 'running') this.actx.resume().catch(() => {});
    return this.ready.then(async () => {
      this.gain.gain.value = s.volume / 100;
      this.player.port.postMessage({ config: { targetMs: s.audioBuffer, maxMs: Math.max(s.audioBuffer * 3, 80) } });
      await this.applySink();
    });
  },
  async applySink() {
    if (!this.actx.setSinkId) return;
    let sink = s.outputDevice;
    if (!sink && s.outputDeviceName) {
      const ds = (await navigator.mediaDevices?.enumerateDevices?.().catch(() => [])) || [];
      sink = (ds.find((d) => d.kind === 'audiooutput' && d.label && (d.label === s.outputDeviceName || d.label.includes(s.outputDeviceName))) || {}).deviceId || '';
    }
    if (sink !== this.sink) {
      this.sink = sink;
      await this.actx.setSinkId(sink).catch(() => toast('Saved audio output not found, using default'));
    }
  },
  reset() { this.player?.port.postMessage({ reset: true }); },
};

let rumblePad = null;
// the DualSense's motors via WebHID when it's the controller in use (even if its input currently comes from the Gamepad API)
const rumbleToHid = () => !!input.hid?.device && (!ctl.active || ctl.active.key === 'dualsense');
let hapticsHintShown = false;
function stopGamepadRumble() {
  const a = rumblePad?.vibrationActuator;
  rumblePad = null;
  if (!a) return;
  if (a.reset) a.reset().catch(() => {});
  else a.playEffect('dual-rumble', { duration: 1, strongMagnitude: 0, weakMagnitude: 0 }).catch(() => {});
}

const audioEnabled = () => s.audioVideo !== 'no-audio' && s.audioVideo !== 'neither';
const videoEnabled = () => s.audioVideo !== 'no-video' && s.audioVideo !== 'neither';
const profileLabel = (p) => `${p.res}p${p.fps} · ${(p.bitrate / 1000).toFixed(1)} Mbps`;

// A stream to one console. It owns the screen for its whole life; the
// connection to the PS5 underneath can be replaced (profile switch,
// auto-downgrade) without leaving the stream view: the old connection is shut
// down completely first, then a new one opens while the last frame stays up.
class StreamSession {
  constructor(consoleId, profile, codec) {
    this.consoleId = consoleId;
    this.profile = profile;
    this.codec = codec;
    this.canvas = $('video');
    this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.stats = { frames: 0, bytes: 0, dropped: 0, rtt: 0, congestion: [], lostWindow: [], lastWeakWarn: 0 };
    this.gen = 0;          // connection generation; events from older ones are ignored
    this.closedByUser = false;
  }

  async start() {
    show('stream-view');
    applyVideoLayout();
    updateTouchControls();
    $('stats').hidden = !s.showStats;
    // clear any frame left from a previous session
    this.ctx.fillStyle = '#000'; this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    setStatus('Connecting to PS5…');
    buildProfileMenu(this.profile);
    if (s.autoFullscreen) toggleFullscreen(true);
    if (audioEnabled()) audioOut.ensure().catch((e) => console.warn('audio', e));
    this.pingTimer = setInterval(() => this.sendJson({ cmd: 'ping', t: performance.now() }), 2000);
    this.statsTimer = setInterval(() => { this.updateStats(); this.checkStall(4000); }, 1000);
    try { this.wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
    // A PS5 that was just streaming (or just woke up) can refuse for a moment: retry those
    const retryable = (q) => !q || /in use|busy|session request|timeout|connection refused/i.test(`${q.reason} ${q.detail || ''}`);
    let ok = false;
    for (const delay of [0, 1500, 3000, 5000]) {
      if (delay) {
        setStatus(`PS5 busy (${this.conn.quit?.reason || 'no answer'}), retrying…`);
        await new Promise((r) => setTimeout(r, delay));
      }
      if (this.tornDown) return;
      ok = await this.connect();
      if (ok || this.tornDown || this.switching || !retryable(this.conn.quit)) break;
    }
    if (!ok && !this.switching && !this.tornDown) this.end();
  }

  // ---- one connection to the PS5
  // Resolves true once the first video frame is on screen (or the stream is
  // "connected" with video disabled), false if this connection failed.
  connect({ attempts = 1 } = {}) {
    return new Promise((resolve) => {
      const gen = ++this.gen;
      const c = this.conn = { gen, ws: null, decoder: null, audioDecoder: null, audioTs: 0, needKey: true,
        configuring: false, connected: false, firstFrame: false, quit: null, resolve, attemptsLeft: attempts - 1 };
      const p = this.profile;
      const q = new URLSearchParams({ console: this.consoleId, res: p.res, fps: p.fps, bitrate: p.bitrate, codec: this.codec,
        loss: (s.packetLossMax / 100).toFixed(2), idr: s.idrOnFec ? '1' : '0', haptics: haptics.active ? '1' : '0' });
      c.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?${q}`);
      c.ws.binaryType = 'arraybuffer';
      c.ws.onmessage = (e) => { if (c.gen === this.gen && !c.detached && !this.tornDown) typeof e.data === 'string' ? this.onEvent(c, JSON.parse(e.data)) : this.onMedia(c, new Uint8Array(e.data)); };
      c.ws.onclose = () => this.onConnClosed(c);
    });
  }

  // Shut a connection down completely: ask the streamer to end the PS5
  // session, then wait until the server reports the streamer has exited
  // (it closes the WebSocket). Only after that can the PS5 take a new session.
  closeConn(c, cmd = 'stop') {
    if (!c || c.closed) return Promise.resolve();
    return new Promise((resolve) => {
      c.onClosed = resolve;
      c.closing = true;
      try { if (c.ws.readyState === 1) c.ws.send(JSON.stringify({ cmd })); } catch {}
      // server closes the socket when chiaki-webd exits; don't wait forever
      c.closeTimer = setTimeout(() => { try { c.ws.close(); } catch {} }, 6000);
    });
  }

  disposeMedia(c) {
    try { c.decoder?.close(); } catch {}
    try { c.audioDecoder?.close(); } catch {}
    c.decoder = c.audioDecoder = null;
  }

  onConnClosed(c) {
    c.closed = true;
    clearTimeout(c.closeTimer);
    this.disposeMedia(c);
    if (c.onClosed) { c.onClosed(); return; }   // closed on purpose (switch / stop)
    if (c.gen !== this.gen) return;
    if (!c.firstFrame) {                        // failed before showing anything
      c.resolve(false);
      return;
    }
    // Dropped mid-stream. If the PS5/streamer ended it (a quit event came first),
    // that's final. Otherwise it's the network (Wi-Fi <-> cellular, VPN coming
    // up, a stall): reconnect on its own, holding the last frame.
    if (c.quit || this.closedByUser) { this.end(); return; }
    this.recover();
  }

  // No video/audio for a while on a live connection: treat it as lost.
  // (A network switch often leaves the old TCP connection hanging instead of closing it.)
  checkStall(ms) {
    const c = this.conn;
    if (!c || !c.firstFrame || c.closing || c.closed || this.switching || this.recovering || this.tornDown) return;
    if (performance.now() - (c.lastMedia || 0) > ms) { try { c.ws.close(); } catch {} }
  }

  async recover() {
    if (this.recovering || this.tornDown) return;
    this.recovering = true;
    input.hid?.resetEffects();
    stopGamepadRumble();
    haptics.reset();
    audioOut.reset();
    const t0 = performance.now();
    let ok = false;
    // keep the stream menu up while reconnecting: Disconnect stops the retries,
    // and the fullscreen button is right there
    $('toolbar').classList.add('pinned', 'visible');
    for (let attempt = 0; !this.tornDown && performance.now() - t0 < 60000; attempt++) {
      setStatus(attempt ? 'Connection lost, reconnecting…' : 'Connection lost, waiting for the network…');
      await new Promise((r) => setTimeout(r, attempt ? Math.min(4000, 1000 + attempt * 750) : 800));
      if (this.tornDown) return;
      // which network are we on now? (also confirms the server is reachable)
      if (!(await refreshNetwork())) {
        if (signedOut) { this.recovering = false; this.quitReason = 'Signed out of chiaki-web. Sign in again to reconnect'; this.quitError = true; this.end(); show('login-view'); return; }
        continue;
      }
      if (s.useProfile === 'auto') sessionOverride = null; // new network: its own profile
      const profile = activeProfile();
      if (profile.which !== this.profile.which || profile.bitrate !== this.profile.bitrate) {
        this.profile = profile; this.codec = await resolveCodec(profile.codec); buildProfileMenu(profile);
      }
      setStatus(`Reconnecting (${state.network === 'remote' ? 'Remote' : 'Local'} · ${profileLabel(this.profile)})…`);
      ok = await this.connect();
      if (ok || this.tornDown) break;
      await this.closeConn(this.conn);
    }
    this.recovering = false;
    if (!this.menuPinnedByUser) $('toolbar').classList.remove('pinned');
    if (this.tornDown) return;
    if (!ok) { this.quitReason = 'Connection lost and couldn’t reconnect within a minute'; this.quitError = true; this.end(); return; }
    setStatus(null);
    this.stats.congestion = [];
  }

  // ---- switch profile: close the old stream fully, open the new one, keep the last frame up
  async switchProfile(profile, reason) {
    if (this.switching || this.tornDown) return;
    this.switching = true;
    const old = this.conn;
    this.profile = profile;
    this.codec = await resolveCodec(profile.codec);
    buildProfileMenu(profile);
    setStatus(`${reason || 'Switching'} to ${profileLabel(profile)}…`);
    input.hid?.resetEffects();
    stopGamepadRumble();
    await this.closeConn(old);
    if (this.tornDown) return;
    audioOut.reset();
    // The PS5 needs a moment after the old session ends; retry while it's still busy
    const delays = [800, 1500, 2500, 4000, 6000];
    let ok = false;
    for (let i = 0; i < delays.length && !this.tornDown; i++) {
      await new Promise((r) => setTimeout(r, delays[i]));
      if (this.tornDown) return;
      ok = await this.connect();
      if (ok) break;
      const why = this.conn.quit?.reason || 'no answer';
      setStatus(`PS5 not ready (${why}), retrying…`);
      await this.closeConn(this.conn);
    }
    this.switching = false;
    if (!ok) { this.quitReason = 'Could not reopen the stream with the new profile'; this.quitError = true; this.end(); return; }
    setStatus(null);
    this.stats.congestion = [];
  }

  // ---- messages
  sendJson(o) { const ws = this.conn?.ws; if (ws?.readyState === 1 && !this.conn.closing) ws.send(JSON.stringify(o)); }
  sendBinary(b) { const ws = this.conn?.ws; if (ws?.readyState === 1 && !this.conn.closing) ws.send(b); }
  sendMic(pcm) {
    const b = new Uint8Array(1 + pcm.byteLength);
    b[0] = 3;
    b.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 1);
    this.sendBinary(b);
  }
  sendMotion(g, a) {
    const b = new ArrayBuffer(25);
    const v = new DataView(b);
    v.setUint8(0, 2);
    [...g, ...a].forEach((x, i) => v.setFloat32(1 + i * 4, x, true));
    this.sendBinary(b);
  }

  onEvent(c, ev) {
    switch (ev.type) {
      case 'console': this.nickname = ev.nickname; break;
      case 'starting':
        if (!this.switching) setStatus(`Starting ${ev.width}×${ev.height} @ ${ev.fps} fps, ${(ev.bitrate / 1000).toFixed(1)} Mbps…`);
        break;
      case 'connected':
        c.connected = true;
        input.lastSent = ''; sendPad();
        // mic: a new connection starts muted on the PS5; turn it back on if it was on
        // (profile switch), or on first connect with Start Mic Unmuted
        if (mic.on) this.sendJson({ cmd: 'mic', on: true });
        else if (s.startMicUnmuted && !this.micStarted) setMic(true, { quiet: true });
        else input.hid?.setMicMute(true);
        this.micStarted = true;
        $('mic-btn').classList.toggle('on', mic.on);
        $('mic-btn').textContent = mic.on ? '🎤 On' : '🎤 Muted';
        if (!videoEnabled()) { this.firstFrameShown(c); setStatus(`${s.audioVideo === 'neither' ? 'Audio and video' : 'Video'} disabled (Settings → General)`, { spinner: false }); }
        break;
      case 'audio_header': if (audioEnabled()) this.configureAudio(c, ev); break;
      case 'login_pin': {
        const pin = prompt(ev.incorrect ? 'Wrong PIN. Enter the PS5 Remote Play login PIN:' : 'Enter the PS5 Remote Play login PIN:');
        if (pin) this.sendJson({ cmd: 'pin', pin });
        break;
      }
      case 'rumble': {
        const k = RUMBLE_SCALE[s.rumble] ?? 1;
        const l = Math.min(255, Math.round(ev.left * k)), r = Math.min(255, Math.round(ev.right * k));
        if (rumbleToHid()) input.hid.setRumble(l, r); else this.gamepadRumble(l, r);
        break;
      }
      case 'haptic_rumble': {
        // DualSense haptics converted to rumble on the server; scaled like chiaki-ng's Rumble Haptics
        const k = HAPTIC_SCALE[s.rumble] ?? 1;
        let v = Math.min(65535, Math.round(ev.strength * k));
        if (v > 0 && v < 512) v = 512; // chiaki-ng's minimum for pads that drop the low bits
        const b = Math.round(v / 257);
        if (rumbleToHid()) input.hid.setRumble(b, b); else this.gamepadRumble(b, b);
        break;
      }
      case 'triggers': if (input.hid?.device) input.hid.setTriggers(ev.type_left, ev.left, ev.type_right, ev.right); break;
      case 'led': if (input.hid?.device) input.hid.setLed(ev.r, ev.g, ev.b); break;
      case 'player_index': if (input.hid?.device) input.hid.setPlayer(ev.index); break;
      case 'congestion': this.onCongestion(); break;
      case 'pong': this.stats.rtt = performance.now() - ev.t; break;
      case 'quit':
        c.quit = ev;
        if (!this.switching) { this.quitReason = ev.reason + (ev.detail ? `: ${ev.detail}` : ''); this.quitError = ev.error; }
        break;
    }
  }

  firstFrameShown(c) {
    if (c.firstFrame) return;
    c.firstFrame = true;
    if (!this.switching) setStatus(null);
    c.resolve(true);
  }

  // Same as chiaki-ng desktop (SDL_GameControllerRumble(..., 5000)): each rumble
  // event runs for up to 5 s, and the PS5 sends (0, 0) when it should stop.
  gamepadRumble(left, right) {
    if (!left && !right) { stopGamepadRumble(); return; }
    const a = ctl.active;
    const gp = a?.kind === 'gp' && a.gp.vibrationActuator ? a.gp : connectedPads().find((g) => g.vibrationActuator);
    if (!gp) return;
    if (rumblePad && rumblePad !== gp) stopGamepadRumble();
    rumblePad = gp;
    gp.vibrationActuator.playEffect('dual-rumble', {
      startDelay: 0, duration: 5000, strongMagnitude: left / 255, weakMagnitude: right / 255,
    }).catch(() => {});
  }

  onCongestion() {
    if (this.switching) return;
    const now = Date.now();
    this.stats.congestion = this.stats.congestion.filter((t) => now - t < 15000);
    this.stats.congestion.push(now);
    if (!s.autoDown || this.stats.congestion.length < 3) { toast('Connection can’t keep up. Try a lower quality.'); return; }
    const next = QUALITY_LADDER.find((q) => q.bitrate < this.profile.bitrate);
    if (next) {
      sessionOverride = { res: next.res, fps: next.fps, bitrate: next.bitrate };
      this.switchProfile({ ...this.profile, ...sessionOverride }, 'Network too slow, dropping');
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

  // ---- video
  async configureVideo(c, keyData) {
    const codec = this.codec === 'h264' ? h264CodecString(keyData) : this.codec === 'h265hdr' ? 'hev1.2.4.L153.B0' : 'hev1.1.6.L153.B0';
    // Try the configured acceleration first; on Auto also try the other modes,
    // because browsers sometimes only accept one of them for a given codec.
    const accels = s.hwDecoder === 'auto' ? ['no-preference', 'prefer-hardware', 'prefer-software'] : [HW[s.hwDecoder]];
    let config = null;
    for (const hardwareAcceleration of accels) {
      const cand = { codec, optimizeForLatency: true, hardwareAcceleration };
      const sup = await VideoDecoder.isConfigSupported(cand).catch(() => ({ supported: false }));
      if (sup.supported) { config = cand; break; }
    }
    if (c.closed) return false;
    if (!config) {
      if (this.codec !== 'h264') {
        // This browser can't decode H.265 (e.g. a profile imported from desktop chiaki-ng): fall back, don't end
        this.switchProfile({ ...this.profile, codec: 'h264' }, 'H.265 isn’t supported in this browser, switching');
        return false;
      }
      this.quitReason = `This browser can’t decode ${codec}${s.hwDecoder !== 'auto' ? ` with Hardware Decoder set to ${s.hwDecoder}` : ''}. Choose H264 in Settings → Stream.`;
      this.quitError = true;
      this.end();
      return false;
    }
    c.decodeErrors = 0;
    c.decoder = new VideoDecoder({
      output: (frame) => this.drawFrame(c, frame),
      error: (e) => {
        console.warn('decoder error', e);
        c.decoder = null; c.needKey = true;
        // repeated failures before any picture on Auto/H.265: fall back to H.264
        if (++c.decodeErrors >= 3 && !c.firstFrame && this.codec !== 'h264') {
          this.switchProfile({ ...this.profile, codec: 'h264' }, 'H.265 decoding failed, switching');
          return;
        }
        this.sendJson({ cmd: 'idr' });
      },
    });
    c.decoder.configure(config);
    return true;
  }

  drawFrame(c, frame) {
    // frames from a connection that's being replaced must not overwrite the held image
    if (c.gen !== this.gen || c.closing) { frame.close(); return; }
    if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
      this.canvas.width = frame.displayWidth; this.canvas.height = frame.displayHeight;
    }
    this.ctx.drawImage(frame, 0, 0);
    frame.close();
    this.stats.frames++;
    this.firstFrameShown(c);
  }

  async onMedia(c, buf) {
    if (c.closing) return;
    c.lastMedia = performance.now();
    this.stats.bytes += buf.length;
    if (buf[0] === 1) {
      const isKey = (buf[1] & 1) === 1;
      this.trackLoss((buf[2] | (buf[3] << 8) | (buf[4] << 16) | (buf[5] << 24)) >>> 0);
      if (!videoEnabled()) return;
      const data = buf.subarray(6);
      if (c.needKey) {
        if (!isKey) return;
        if (!c.decoder) {
          if (c.configuring) return;
          c.configuring = true;
          const ok = await this.configureVideo(c, data);
          c.configuring = false;
          if (!ok) return;
        }
        c.needKey = false;
      }
      if (c.decoder.decodeQueueSize > 4 && !isKey) { this.stats.dropped++; c.needKey = true; this.sendJson({ cmd: 'idr' }); return; }
      try {
        c.decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: performance.now() * 1000, data }));
      } catch (e) { console.warn(e); c.needKey = true; this.sendJson({ cmd: 'idr' }); }
    } else if (buf[0] === 4) {
      haptics.push(buf.subarray(1));
    } else if (buf[0] === 2 && c.audioDecoder?.state === 'configured') {
      c.audioDecoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: c.audioTs, data: buf.subarray(1) }));
      c.audioTs += c.audioFrameUs;
    }
  }

  // ---- audio
  configureAudio(c, { channels, rate, frame_size }) {
    if (!('AudioDecoder' in window)) { toast('No audio: this browser lacks WebCodecs audio'); return; }
    audioOut.ensure().then(() => {
      if (c.closed) return;
      c.audioFrameUs = (frame_size / rate) * 1e6;
      c.audioDecoder = new AudioDecoder({
        output: (ad) => {
          if (c.closing) { ad.close(); return; }
          const planes = [];
          for (let i = 0; i < ad.numberOfChannels; i++) {
            const pl = new Float32Array(ad.numberOfFrames);
            ad.copyTo(pl, { planeIndex: i, format: 'f32-planar' });
            planes.push(pl);
          }
          ad.close();
          audioOut.player.port.postMessage({ planes }, planes.map((pl) => pl.buffer));
        },
        error: (e) => console.warn('audio decoder', e),
      });
      c.audioDecoder.configure({ codec: 'opus', sampleRate: rate, numberOfChannels: channels });
    }).catch((e) => console.warn('audio', e));
  }

  updateStats() {
    const st = this.stats;
    $('stats').textContent = `${st.frames} fps · ${((st.bytes * 8) / 1e6).toFixed(1)} Mbps · RTT ${st.rtt.toFixed(0)} ms`
      + (st.dropped ? ` · ${st.dropped} skipped` : '') + ` · ${this.profile.res}p${this.profile.fps} ${this.codec.toUpperCase()}`
      + ` · ${this.profile.which === 'remote' ? 'Remote' : 'Local'}`
      + batteryStat();
    st.frames = 0; st.bytes = 0;
  }

  // ---- user disconnect
  async stop() {
    if (this.recovering) {
      this.closedByUser = true;
      this.quitReason = 'Stopped reconnecting';
      this.end();
      return;
    }
    let action = s.actionOnDisconnect;
    if (action === 'ask') {
      action = await confirmDialog('Disconnect from the PS5. Put it in rest mode too?', [['Cancel', 'cancel'], ['Just disconnect', 'nothing'], ['Rest mode', 'sleep', true]]);
      if (action === 'cancel' || !action) return;
    }
    this.closedByUser = true;
    this.detachConn(this.conn, action === 'sleep' ? 'sleep' : 'stop');
    this.end();
  }

  // Send the final command and let the connection finish closing on its own
  // (the server closes it once chiaki-webd has stopped the PS5 session).
  // Nothing from it reaches the page any more; 8 s fallback close.
  detachConn(c, cmd) {
    if (!c || c.closed) return;
    c.detached = true;
    c.onClosed = () => {};
    try { if (c.ws.readyState === 1) c.ws.send(JSON.stringify({ cmd })); } catch {}
    this.disposeMedia(c);
    setTimeout(() => { try { c.ws.close(); } catch {} }, 8000);
  }

  end() {
    if (this.tornDown) return;
    this.tornDown = true;
    clearInterval(this.pingTimer); clearInterval(this.statsTimer);
    const c = this.conn;
    if (c && !c.closed && !c.detached) { c.onClosed = () => {}; try { c.ws.close(); } catch {} this.disposeMedia(c); }
    try { this.wakeLock?.release(); } catch {}
    audioOut.reset();
    input.hid?.resetEffects();
    stopGamepadRumble();
    haptics.reset();
    mic.stop(); mic.on = false;
    input.hid?.setMicMute(false, false); // LED off outside a stream
    touch.releaseAll();
    if (session === this) session = null;
    if (!session) guardNavigation(false);
    sessionOverride = null;
    setStatus(null);
    $('toolbar').classList.remove('pinned');
    updateTouchControls();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    goHome();
    if (this.quitReason && (this.quitError || !this.closedByUser)) notice(this.quitReason, 7000);
    else if (this.closedByUser) notice('Disconnected', 1800, false);
  }
}

// Connection status: always in the middle of the screen, over the held frame
// while switching; with a spinner unless it's a steady state message.
function setStatus(text, { spinner = true } = {}) {
  const el = $('stream-status');
  el.hidden = !text;
  el.replaceChildren(...(text ? [spinner ? h('span', { class: 'spinner' }) : null, h('span', {}, text)].filter(Boolean) : []));
}

// Centred notice (used after a stream ends): tap or wait to dismiss
function notice(text, ms = 5000, isError = true, title = 'Disconnected') {
  const el = $('notice');
  el.replaceChildren(...[h('b', {}, isError ? title : text), isError ? h('span', {}, text) : null].filter(Boolean));
  el.classList.toggle('ok', !isError);
  el.hidden = false;
  clearTimeout(notice.t);
  notice.t = setTimeout(() => { el.hidden = true; }, ms);
}
$('notice').addEventListener('click', () => { $('notice').hidden = true; });

// DualSense battery for the stats line; says why when it can't be read
function batteryStat() {
  if (input.hid?.device) {
    if (input.hid.batteryText) return ` · DualSense ${input.hid.batteryText}`;
    return ' · DualSense battery: n/a (WebHID not responding)';
  }
  if (connectedPads().some((g) => padKey(g) === 'dualsense')) return ' · DualSense battery: needs full support (tap “DualSense detected”)';
  return '';
}

// Stream menu: DualSense battery next to the controller name
setInterval(() => {
  const el = $('battery-label');
  const txt = input.hid?.device && input.hid.batteryText ? `· ${input.hid.batteryText}` : '';
  el.hidden = !txt || !session || ctl.active?.kind !== 'hid';
  el.textContent = txt;
  el.classList.toggle('low', !!input.hid?.battery && input.hid.battery.state === 'discharging' && input.hid.battery.pct !== null && input.hid.battery.pct <= 15);
}, 1000);

async function startStream(consoleId) {
  if (!('VideoDecoder' in window)) { toast('This browser has no WebCodecs. Use Chrome, Edge, or the Quest browser over HTTPS.', 8000); return; }
  if (session) return;
  if (audioEnabled()) audioOut.ensure().catch(() => {}); // inside the click: allowed to start audio
  haptics.ctx?.resume().catch(() => {}); // opened at page load (no click yet): start it now
  busy.start(); // spinner until the stream screen (with its own centred status) is up
  try {
  if (hapticsWanted()) {
    const ok = await ensureHaptics(false);
    if (!ok && (await DualSenseHapticsAudio.permissionState()) !== 'granted' && !hapticsHintShown) {
      hapticsHintShown = true;
      toast('For real DualSense haptics, open Settings → Controllers → Enable haptics audio. Using rumble for now.', 8000);
    }
  }
  const profile = activeProfile();
  session = new StreamSession(consoleId, profile, await resolveCodec(profile.codec));
  } finally { busy.end(); }
  guardNavigation(true);
  await session.start();
}

// ------------------------------------------------------------------ accidental navigation protection
// While streaming: refresh / close tab / typing a URL asks "Leave site?";
// Back (button, Alt+Left, mouse side button, Android swipe-back) is caught
// and needs a second press within 2 s, which ends the stream instead of
// leaving the page; pull-to-refresh and overscroll gestures are off.
let navGuard = false, backArmedAt = 0;
function guardNavigation(on) {
  on = on && s.navProtection !== false;
  if (on === navGuard) return;
  navGuard = on;
  document.documentElement.classList.toggle('nav-guard', on);
  if (on) history.pushState({ chiakiStream: true }, '');
  else if (history.state?.chiakiStream) history.back(); // drop our extra entry
}
window.addEventListener('beforeunload', (e) => {
  if (!navGuard || !session) return;
  e.preventDefault();
  e.returnValue = ''; // Chrome shows its own "Leave site?" dialog
});
window.addEventListener('popstate', () => {
  if (!navGuard) return;
  if (!session) { navGuard = false; document.documentElement.classList.remove('nav-guard'); return; }
  const now = performance.now();
  if (now - backArmedAt < 2000) {
    backArmedAt = 0;
    history.pushState({ chiakiStream: true }, ''); // stays guarded if "Cancel" is picked
    session.stop(); // the guard comes off when the stream really ends
    return;
  }
  backArmedAt = now;
  history.pushState({ chiakiStream: true }, '');
  toast('Press Back again to end the stream', 2000);
});
// mouse side buttons (back/forward) would otherwise navigate before popstate
for (const ev of ['mousedown', 'mouseup', 'auxclick']) {
  window.addEventListener(ev, (e) => { if (navGuard && (e.button === 3 || e.button === 4)) e.preventDefault(); }, true);
}

// ------------------------------------------------------------------ microphone (chiaki-ng: mute button / Start Mic Unmuted)

const mic = {
  on: false, stream: null, src: null, node: null, sink: null, moduleLoaded: false,
  async pickDevice() {
    if (s.micDevice) return s.micDevice;
    const ds = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((d) => d.kind === 'audioinput');
    if (s.micDeviceName) { const m = ds.find((d) => d.label && (d.label === s.micDeviceName || d.label.includes(s.micDeviceName))); if (m) return m.deviceId; }
    // Auto: the DualSense's own mic when it's connected
    if (input.hid?.device || connectedPads().some((g) => padKey(g) === 'dualsense')) {
      const m = ds.find((d) => /DualSense|Wireless Controller/i.test(d.label) && d.deviceId !== 'default' && d.deviceId !== 'communications');
      if (m) return m.deviceId;
    }
    return '';
  },
  async start() {
    await audioOut.ensure();
    const ctx = audioOut.actx;
    const deviceId = await this.pickDevice();
    const proc = !!s.speechProcessing;
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined, channelCount: 1,
      echoCancellation: proc, noiseSuppression: proc, autoGainControl: proc,
    } });
    if (!this.moduleLoaded) { await ctx.audioWorklet.addModule('mic-worklet.js'); this.moduleLoaded = true; }
    this.src = ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(ctx, 'mic-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    this.sink = new GainNode(ctx, { gain: 0 }); // keeps the worklet running without playing the mic back
    this.src.connect(this.node).connect(this.sink).connect(ctx.destination);
    this.node.port.onmessage = (e) => session?.sendMic(e.data);
    return this.stream.getAudioTracks()[0]?.label || 'microphone';
  },
  stop() {
    try { this.src?.disconnect(); this.node?.disconnect(); this.sink?.disconnect(); } catch {}
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = this.src = this.node = this.sink = null;
  },
};

async function setMic(on, { quiet = false } = {}) {
  if (!session) return;
  if (on) {
    try {
      const label = await mic.start();
      mic.on = true;
      session.sendJson({ cmd: 'mic', on: true });
      if (!quiet) toast(`Mic on: ${label}`);
    } catch (e) {
      mic.stop(); mic.on = false;
      toast(`Microphone unavailable: ${e.message}`, 7000);
    }
  } else {
    mic.stop(); mic.on = false;
    session.sendJson({ cmd: 'mic', on: false });
    if (!quiet) toast('Mic muted');
  }
  input.hid?.setMicMute(!mic.on);
  $('mic-btn').classList.toggle('on', mic.on);
  $('mic-btn').textContent = mic.on ? '🎤 On' : '🎤 Muted';
}
const toggleMic = () => setMic(!mic.on);
$('mic-btn').addEventListener('click', () => toggleMic());

// ------------------------------------------------------------------ touch controls (chiaki-ng Android)

const touch = new TouchControls($('touch-controls'), () => sendPad(), () => pokeToolbar());
let touchOverride = null; // in-stream toggle: 'full' | 'touchpad' | 'off' (this page only)

function controllerConnected() {
  return !!input.hid?.device || [...navigator.getGamepads()].some((g) => g && g.connected);
}
function wantedTouchMode() {
  if (!session) return 'off';
  if (touchOverride) return touchOverride;
  if (s.touchControls === 'on') return 'full';
  if (s.touchControls === 'touchpad') return 'touchpad';
  if (s.touchControls === 'off') return 'off';
  // auto: a touchscreen phone/tablet without a controller connected
  return isTouchDevice() && !controllerConnected() ? 'full' : 'off';
}
function applyTouchOpacity() {
  const pct = touch.mode === 'touchpad' ? s.touchpadOnlyOpacity : s.touchOpacity;
  $('touch-controls').style.setProperty('--tc-opacity', String(Math.max(0, Math.min(100, pct)) / 100));
}
function updateTouchControls() {
  touch.setMode(wantedTouchMode());
  applyTouchOpacity();
  $('touch-btn').classList.toggle('on', touch.mode === 'full');
  $('touchpad-only-btn').classList.toggle('on', touch.mode === 'touchpad');
}
window.addEventListener('storage', applyTouchOpacity);
window.addEventListener('gamepadconnected', updateTouchControls);
window.addEventListener('gamepaddisconnected', updateTouchControls);
$('touch-btn').addEventListener('click', () => { touchOverride = touch.mode === 'full' ? 'off' : 'full'; updateTouchControls(); });
$('touchpad-only-btn').addEventListener('click', () => { touchOverride = touch.mode === 'touchpad' ? 'off' : 'touchpad'; updateTouchControls(); });

// ------------------------------------------------------------------ stream toolbar

function buildProfileMenu(p) {
  const sel = $('profile-live');
  const opts = [['local', `Local profile · ${s.local.res}p${s.local.fps}`], ['remote', `Remote profile · ${s.remote.res}p${s.remote.fps}`],
    ...QUALITY_LADDER.map((q, i) => [`q${i}`, q.label])];
  sel.replaceChildren(...opts.map(([v, t]) => h('option', { value: v }, t)));
  const qi = sessionOverride ? QUALITY_LADDER.findIndex((q) => q.bitrate === sessionOverride.bitrate && q.res === sessionOverride.res && q.fps === sessionOverride.fps) : -1;
  sel.value = qi >= 0 ? `q${qi}` : (p.which || 'local');
}
$('profile-live').addEventListener('change', () => {
  if (!session) return;
  const v = $('profile-live').value;
  if (v.startsWith('q')) { const q = QUALITY_LADDER[+v.slice(1)]; sessionOverride = { res: q.res, fps: q.fps, bitrate: q.bitrate }; }
  else sessionOverride = { ...s[v], which: v };
  session.switchProfile(activeProfile(), 'Switching');
});

function toggleFullscreen(force) {
  if (document.fullscreenElement && force !== true) document.exitFullscreen();
  else if (!document.fullscreenElement) $('stream-view').requestFullscreen({ navigationUI: 'hide' })
    .then(() => screen.orientation?.lock?.('landscape').catch(() => {})).catch(() => {});
}
function toggleMenu() { const on = $('toolbar').classList.toggle('pinned'); if (session) session.menuPinnedByUser = on; pokeToolbar(); }

$('disconnect-btn').addEventListener('click', () => session?.stop());
// On-screen PS button = the controller's PS button: down while pressed, up on release
// (short press opens the Control Center, hold goes Home, like on the pad).
// Held for at least 100 ms so a quick tap always registers.
{
  const ps = $('ps-btn');
  let downAt = 0, releaseTimer = null;
  const down = (e) => { e.preventDefault(); clearTimeout(releaseTimer); ps.setPointerCapture?.(e.pointerId); downAt = performance.now(); input.virtual |= BTN.PS; ps.classList.add('held'); sendPad(); };
  const up = () => {
    if (!(input.virtual & BTN.PS)) return;
    const wait = Math.max(0, 100 - (performance.now() - downAt));
    releaseTimer = setTimeout(() => { input.virtual &= ~BTN.PS; ps.classList.remove('held'); sendPad(); }, wait);
  };
  ps.addEventListener('pointerdown', down);
  ps.addEventListener('pointerup', up);
  ps.addEventListener('pointercancel', up);
  ps.addEventListener('lostpointercapture', up);
  ps.addEventListener('contextmenu', (e) => e.preventDefault());
}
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
$('stream-view').addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') pokeToolbar(); });
$('stream-view').addEventListener('pointerdown', (e) => {
  if (e.target.closest('#toolbar')) return pokeToolbar();
  // with touch controls up, a tap on the video area that isn't a control opens the menu (like Android's overlay)
  if (e.target.closest('#touch-controls')) return;
  if (!s.mouseTouchpad || touch.mode !== 'off') pokeToolbar();
});

// ------------------------------------------------------------------ start

updateControllerLabel();
requestAnimationFrame(inputLoop);
DualSenseHID.findGranted().then((d) => d && attachHid(d, { quiet: true })).catch(() => {});
if (!window.isSecureContext) toast('Not a secure context: open this page over HTTPS or streaming won’t work.', 10000);
boot();
