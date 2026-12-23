#!/usr/bin/env node
// chiaki-web relay: serves the web client, authenticates it, and bridges one
// WebSocket session to one chiaki-webd process talking to a PS5 on the LAN.
//
// Everything is set up from the browser (first visit creates the password).
// CLI fallbacks:
//   node server.js set-password
//   node server.js register --host 192.168.1.50 --account-id <base64> --pin 12345678 [--console-pin 1234]
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { WebSocketServer } = require('ws');
const { parseAnyExport } = require('./imports');

const CONFIG_PATH = process.env.CHIAKI_WEB_CONFIG || path.join(__dirname, 'config.json');
const WEB_ROOT = path.join(__dirname, '..', 'web');
const HEX32 = /^[0-9a-f]{32}$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

// PS Remote Play app OAuth client, as used by chiaki-ng's "PSN Login"
const PSN = {
  CLIENT_ID: 'ba495a24-818c-472b-b12d-ff231c1b5745',
  CLIENT_SECRET: 'mvaiZkRsAsI1IBkY',
  TOKEN_URL: 'https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/token',
  REDIRECT: 'https://remoteplay.dl.playstation.net/remoteplay/redirect',
  SCOPE: 'psn:clientapp referenceDataService:countryConfig.read pushNotification:webSocket.desktop.connect sessionManager:remotePlaySession.system.update',
};
PSN.LOGIN_URL = 'https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/authorize?service_entity=urn:service-entity:psn'
  + `&response_type=code&client_id=${PSN.CLIENT_ID}&redirect_uri=${PSN.REDIRECT}&scope=${encodeURIComponent(PSN.SCOPE)}`
  + '&request_locale=en_US&ui=pr&service_logo=ps&layout_type=popup&smcid=remoteplay&prompt=always&PlatformPrivacyWs1=minimal&';

// ------------------------------------------------------------------ config

function loadConfig() {
  const defaults = {
    listen_host: '127.0.0.1',
    listen_port: 8080,
    webd_path: path.join(__dirname, '..', 'streamer', 'chiaki-webd'),
    password_hash: null,
    psn_account_id: null,
    verbose_logging: false,
    consoles: [],
    hidden: [], // MACs of discovered consoles hidden from the list (chiaki-ng "Hidden Consoles")
  };
  let c = {};
  if (fs.existsSync(CONFIG_PATH)) c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const cfg = { ...defaults, ...c };
  // migrate the single-console layout from v0.1
  if (c.ps5 && c.ps5.regist_key && !cfg.consoles.length) {
    cfg.consoles.push(makeConsole({ ...c.ps5 }));
  }
  delete cfg.ps5;
  return cfg;
}
function saveConfig(c) {
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}
function makeConsole(o) {
  return {
    id: o.mac ? o.mac.replace(/:/g, '').toLowerCase() : crypto.randomBytes(6).toString('hex'),
    nickname: o.nickname || 'PS5',
    host: o.host || null,
    mac: o.mac ? o.mac.replace(/:/g, '').toLowerCase() : null,
    regist_key: o.regist_key,
    morning: o.morning,
    console_pin: /^\d{4}$/.test(o.console_pin || '') ? o.console_pin : '',
    auto_connect: !!o.auto_connect,
  };
}
// Add or replace (same MAC = same console, re-paired)
function upsertConsole(cfg, con) {
  const i = cfg.consoles.findIndex((c) => c.id === con.id);
  if (i >= 0) cfg.consoles[i] = { ...cfg.consoles[i], ...con };
  else cfg.consoles.push(con);
}
function publicConsole(c) {
  const { regist_key, morning, ...rest } = c;
  return { ...rest, console_pin_set: !!c.console_pin, console_pin: undefined };
}

// ------------------------------------------------------------------ auth

// Logins survive server restarts (reinstall, update, crash): kept in
// sessions.json next to config.json, as SHA-256 of the token (never the token).
const SESSIONS_PATH = path.join(path.dirname(CONFIG_PATH), 'sessions.json');
const sessions = new Map(); // sha256(token) -> expiry ms
try {
  const now = Date.now();
  for (const [k, exp] of Object.entries(JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8')))) if (exp > now) sessions.set(k, exp);
} catch {}
let saveSessionsTimer = null;
function saveSessions() {
  clearTimeout(saveSessionsTimer);
  saveSessionsTimer = setTimeout(() => {
    try {
      const tmp = SESSIONS_PATH + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
      fs.renameSync(tmp, SESSIONS_PATH);
    } catch (e) { console.warn('could not save sessions:', e.message); }
  }, 200);
}
const tokenKey = (t) => crypto.createHash('sha256').update(t).digest('hex');
const SESSION_TTL = 1000 * 60 * 60 * 24 * 30;
let lastFailedLogin = 0;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
}
function verifyPassword(cfg, pw) {
  if (!cfg.password_hash || typeof pw !== 'string') return false;
  const [, saltHex, hashHex] = cfg.password_hash.split('$');
  const want = Buffer.from(hashHex, 'hex');
  const got = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), want.length);
  return crypto.timingSafeEqual(want, got);
}
function tokenFromReq(req) {
  const m = /(?:^|;\s*)cw_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
function isAuthed(req) {
  const t = tokenFromReq(req);
  if (!t) return false;
  const k = tokenKey(t), exp = sessions.get(k), now = Date.now();
  if (!exp || exp < now) { if (sessions.delete(k)) saveSessions(); return false; }
  // sliding expiry: a login in use doesn't run out (renewed at most daily)
  if (exp - now < SESSION_TTL - 86400000) { sessions.set(k, now + SESSION_TTL); saveSessions(); }
  return true;
}
function newSessionCookie() {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(tokenKey(token), Date.now() + SESSION_TTL);
  saveSessions();
  return `cw_session=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}`;
}

// ------------------------------------------------------------------ network: Local vs Remote profile
// Like chiaki-ng's "Settings for: Local / Remote": a browser on the server's
// LAN gets the Local profile, one coming in over WireGuard gets Remote.

function clientIp(req) {
  let ip = req.socket.remoteAddress || '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (loopback && req.headers['x-forwarded-for']) ip = req.headers['x-forwarded-for'].split(',')[0].trim();
  return ip.replace(/^::ffff:/, '');
}
function ipToInt(ip) { return ip.split('.').reduce((a, o) => ((a << 8) | +o) >>> 0, 0); }
function networkOf(req) {
  const ip = clientIp(req);
  if (!IPV4.test(ip)) return 'local';
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/^(wg|tun|tailscale)/.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const mask = ipToInt(a.netmask);
      if ((ipToInt(a.address) & mask) === (ipToInt(ip) & mask)) return 'local';
    }
  }
  return ip === '127.0.0.1' ? 'local' : 'remote';
}

// ------------------------------------------------------------------ helpers

function sendJson(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function readJson(req, limit) {
  try { return JSON.parse(await readBody(req, limit)); } catch { return {}; }
}
function runWebd(cfg, args, timeout = 6000) {
  return new Promise((resolve) => {
    execFile(cfg.webd_path, args, { timeout }, (err, stdout) => {
      const lines = String(stdout || '').trim().split('\n').filter(Boolean);
      const parsed = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      resolve(parsed);
    });
  });
}
// Console status lookups: requests that arrive together share one lookup, and
// a result is reused for 1.5 s (opening the menu asks for the same thing twice).
const discCache = new Map(); // key -> { at, promise }
function cachedLookup(key, run, ttl = 1500) {
  const e = discCache.get(key);
  if (e && (e.pending || Date.now() - e.at < ttl)) return e.promise;
  const entry = { at: 0, pending: true };
  entry.promise = run().finally(() => { entry.pending = false; entry.at = Date.now(); });
  discCache.set(key, entry);
  return entry.promise;
}
function forgetLookup(host) { discCache.delete(`one:${host}`); discCache.delete('all'); }
async function discoverOne(cfg, host) {
  if (!host) return { state: 'unknown' };
  return cachedLookup(`one:${host}`, async () => (await runWebd(cfg, ['discover', '--host', host]))[0] || { state: 'unknown' });
}
async function discoverAll(cfg) {
  return cachedLookup('all', async () => (await runWebd(cfg, ['discover', '--broadcast'])).filter((h) => h.host));
}
function macFromHostId(id) { return String(id || '').toLowerCase().replace(/[^0-9a-f]/g, ''); }

async function psnAccountIdFromRedirect(redirectUrl) {
  let code = String(redirectUrl || '').trim();
  if (code.startsWith('http')) {
    if (!code.startsWith(PSN.REDIRECT)) throw new Error('That URL should start with ' + PSN.REDIRECT);
    code = new URL(code).searchParams.get('code');
  }
  if (!code) throw new Error('No code in that URL. Copy the whole address after signing in.');
  const basic = 'Basic ' + Buffer.from(`${PSN.CLIENT_ID}:${PSN.CLIENT_SECRET}`).toString('base64');
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, scope: PSN.SCOPE, redirect_uri: PSN.REDIRECT });
  const tr = await fetch(PSN.TOKEN_URL, {
    method: 'POST', headers: { Authorization: basic, 'Content-Type': 'application/x-www-form-urlencoded' }, body,
  });
  const tok = await tr.json().catch(() => ({}));
  if (!tok.access_token) throw new Error(tok.error_description || 'PSN rejected the code (it expires quickly, try signing in again)');
  const ur = await fetch(`${PSN.TOKEN_URL}/${tok.access_token}`, { headers: { Authorization: basic } });
  const info = await ur.json().catch(() => ({}));
  if (!info.user_id) throw new Error('PSN did not return an account ID');
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(info.user_id));
  return b.toString('base64');
}

// ------------------------------------------------------------------ HTTP

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
};
// Web files: kept in memory with an ETag (content hash). The browser still
// checks each load ("no-cache"), but an unchanged file costs a 304 with no body
// instead of a full download. Files change only on reinstall (server restart);
// the mtime check also picks up edits made in place.
const staticCache = new Map(); // file -> { mtimeMs, etag, data }
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(WEB_ROOT, p));
  if (!file.startsWith(WEB_ROOT + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
    let e = staticCache.get(file);
    const send = () => {
      const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: e.etag };
      if (req.headers['if-none-match'] === e.etag) { res.writeHead(304, headers); return res.end(); }
      res.writeHead(200, headers);
      res.end(e.data);
    };
    if (e && e.mtimeMs === st.mtimeMs) return send();
    fs.readFile(file, (err2, data) => {
      if (err2) { res.writeHead(404); return res.end('not found'); }
      e = { mtimeMs: st.mtimeMs, data, etag: `"${crypto.createHash('sha1').update(data).digest('base64url').slice(0, 16)}"` };
      staticCache.set(file, e);
      send();
    });
  });
}

async function handleApi(req, res, url, cfg) {
  const p = url.pathname, m = req.method;

  // ---- unauthenticated
  if (p === '/api/setup' && m === 'GET')
    return sendJson(res, 200, { ok: true, password_set: !!cfg.password_hash, authed: isAuthed(req) });

  if (p === '/api/setup/password' && m === 'POST') {
    // First visit only: whoever reaches the server first (LAN/VPN) sets it.
    if (cfg.password_hash) return sendJson(res, 403, { ok: false, error: 'Password already set' });
    const { password } = await readJson(req);
    if (typeof password !== 'string' || password.length < 10) return sendJson(res, 400, { ok: false, error: 'Use at least 10 characters' });
    cfg.password_hash = hashPassword(password);
    saveConfig(cfg);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': newSessionCookie() });
  }

  if (p === '/api/login' && m === 'POST') {
    if (Date.now() - lastFailedLogin < 2000) return sendJson(res, 429, { ok: false, error: 'Slow down' });
    const { password } = await readJson(req);
    if (!verifyPassword(cfg, password)) {
      lastFailedLogin = Date.now();
      return sendJson(res, 401, { ok: false, error: cfg.password_hash ? 'Wrong password' : 'No password set yet' });
    }
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': newSessionCookie() });
  }

  if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: 'login required' });

  // ---- account
  if (p === '/api/logout' && m === 'POST') {
    sessions.delete(tokenKey(tokenFromReq(req) || '')); saveSessions();
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'cw_session=; Path=/; Max-Age=0' });
  }
  if (p === '/api/password' && m === 'POST') {
    const { current, password } = await readJson(req);
    if (!verifyPassword(cfg, current)) return sendJson(res, 401, { ok: false, error: 'Current password is wrong' });
    if (typeof password !== 'string' || password.length < 10) return sendJson(res, 400, { ok: false, error: 'Use at least 10 characters' });
    cfg.password_hash = hashPassword(password);
    saveConfig(cfg);
    sessions.clear(); saveSessions(); // sign out every other device
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': newSessionCookie() });
  }

  // cheap: lets the page notice LAN <-> VPN changes without reloading
  // (also renews the browser's login cookie, so a login in use never expires)
  if (p === '/api/network' && m === 'GET') return sendJson(res, 200, { ok: true, network: networkOf(req) },
    { 'Set-Cookie': `cw_session=${tokenFromReq(req)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}` });

  // ---- consoles
  if (p === '/api/consoles' && m === 'GET') {
    const states = await Promise.all(cfg.consoles.map((c) => discoverOne(cfg, c.host)));
    return sendJson(res, 200, {
      ok: true, network: networkOf(req), busy: active && !active.ending ? active.consoleId : null, hidden: cfg.hidden || [],
      consoles: cfg.consoles.map((c, i) => ({ ...publicConsole(c), state: states[i].state || 'unknown', app: states[i].app || '' })),
    });
  }
  if (p === '/api/discover' && m === 'GET') {
    const found = await discoverAll(cfg);
    return sendJson(res, 200, { ok: true, hosts: found.map((h) => ({
      host: h.host, name: h.name, state: h.state, app: h.app, mac: macFromHostId(h.host_id),
      registered: cfg.consoles.some((c) => c.mac && c.mac === macFromHostId(h.host_id)),
      hidden: (cfg.hidden || []).includes(macFromHostId(h.host_id)),
    })) });
  }
  if (p === '/api/hidden' && m === 'POST') {
    const { mac, hidden } = await readJson(req);
    const id = macFromHostId(mac);
    if (id.length !== 12) return sendJson(res, 400, { ok: false, error: 'Bad MAC' });
    cfg.hidden = (cfg.hidden || []).filter((x) => x !== id);
    if (hidden) cfg.hidden.push(id);
    saveConfig(cfg);
    return sendJson(res, 200, { ok: true });
  }
  const cm = /^\/api\/consoles\/([0-9a-f]{12})(\/wake)?$/.exec(p);
  if (cm) {
    const con = cfg.consoles.find((c) => c.id === cm[1]);
    if (!con) return sendJson(res, 404, { ok: false, error: 'No such console' });
    if (cm[2] && m === 'POST') {
      if (!con.host) return sendJson(res, 400, { ok: false, error: 'Console has no IP set' });
      const r = await runWebd(cfg, ['wake', '--host', con.host, '--regist-key', con.regist_key]);
      forgetLookup(con.host); // its state is about to change
      return sendJson(res, 200, r[0] || { ok: false });
    }
    if (m === 'PATCH') {
      const b = await readJson(req);
      if (typeof b.nickname === 'string' && b.nickname.trim()) con.nickname = b.nickname.trim().slice(0, 64);
      if (typeof b.host === 'string') {
        if (!IPV4.test(b.host)) return sendJson(res, 400, { ok: false, error: 'IP must be IPv4, like 192.168.1.50' });
        con.host = b.host;
      }
      if (typeof b.console_pin === 'string') {
        if (b.console_pin && !/^\d{4}$/.test(b.console_pin)) return sendJson(res, 400, { ok: false, error: 'Console PIN is 4 digits' });
        con.console_pin = b.console_pin;
      }
      if (typeof b.auto_connect === 'boolean') {
        for (const c of cfg.consoles) c.auto_connect = false; // only one can auto-connect
        con.auto_connect = b.auto_connect;
      }
      saveConfig(cfg);
      return sendJson(res, 200, { ok: true, console: publicConsole(con) });
    }
    if (m === 'DELETE') {
      cfg.consoles = cfg.consoles.filter((c) => c !== con);
      saveConfig(cfg);
      return sendJson(res, 200, { ok: true });
    }
  }

  // ---- pairing ("Register New" in chiaki-ng)
  if (p === '/api/regist' && m === 'POST') {
    const b = await readJson(req);
    const broadcast = !!b.broadcast;
    if (!broadcast && !IPV4.test(b.host || '')) return sendJson(res, 400, { ok: false, error: 'Enter the PS5 IP (or tick Broadcast)' });
    if (!/^[A-Za-z0-9+/]{11}=$/.test(b.account_id || '')) return sendJson(res, 400, { ok: false, error: 'PSN Account-ID must be base64, like AbCdEfGhIjk=' });
    if (!/^\d{8}$/.test(b.pin || '')) return sendJson(res, 400, { ok: false, error: 'Remote Play PIN is 8 digits' });
    if (b.console_pin && !/^\d{4}$/.test(b.console_pin)) return sendJson(res, 400, { ok: false, error: 'Console PIN is 4 digits' });
    const args = ['regist', '--account-id', b.account_id, '--pin', b.pin];
    if (broadcast) args.push('--broadcast'); else args.push('--host', b.host);
    if (b.console_pin) args.push('--console-pin', b.console_pin);
    const [r] = await runWebd(cfg, args, 30000);
    if (!r || !r.ok) return sendJson(res, 200, { ok: false, error: (r && r.error) || 'Registration failed' });
    let host = broadcast ? null : b.host;
    if (!host) { // broadcast pairing: find the IP by MAC
      const mac = r.mac.replace(/:/g, '');
      host = ((await discoverAll(cfg)).find((h) => macFromHostId(h.host_id) === mac) || {}).host || null;
    }
    const con = makeConsole({ nickname: r.nickname, mac: r.mac, host, regist_key: r.regist_key, morning: r.morning, console_pin: b.console_pin });
    upsertConsole(cfg, con);
    cfg.psn_account_id = b.account_id;
    saveConfig(cfg);
    return sendJson(res, 200, { ok: true, console: publicConsole(con) });
  }

  // ---- PSN account ID ("PSN Login" / "Public Lookup" / "Clear PSN Token")
  if (p === '/api/psn' && m === 'GET')
    return sendJson(res, 200, { ok: true, account_id: cfg.psn_account_id, login_url: PSN.LOGIN_URL, redirect_prefix: PSN.REDIRECT });
  if (p === '/api/psn' && m === 'DELETE') {
    cfg.psn_account_id = null; saveConfig(cfg);
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/psn/login' && m === 'POST') {
    const { redirect_url } = await readJson(req, 16384);
    try {
      const id = await psnAccountIdFromRedirect(redirect_url);
      cfg.psn_account_id = id; saveConfig(cfg);
      return sendJson(res, 200, { ok: true, account_id: id });
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (p === '/api/psn/lookup' && m === 'POST') {
    const { online_id } = await readJson(req);
    if (!/^[A-Za-z0-9_-]{3,16}$/.test(online_id || '')) return sendJson(res, 400, { ok: false, error: 'Enter a PSN online ID (username)' });
    try {
      const r = await fetch(`https://psn.flipscreen.games/search.php?username=${encodeURIComponent(online_id)}`);
      const j = await r.json();
      if (!j.encoded_id) return sendJson(res, 200, { ok: false, error: j.error || 'Not found' });
      return sendJson(res, 200, { ok: true, account_id: j.encoded_id });
    } catch { return sendJson(res, 200, { ok: false, error: 'Lookup service unreachable from the server' }); }
  }

  // ---- server-side settings
  if (p === '/api/server-settings' && m === 'GET')
    return sendJson(res, 200, { ok: true, verbose_logging: !!cfg.verbose_logging });
  if (p === '/api/server-settings' && m === 'PATCH') {
    const b = await readJson(req);
    if (typeof b.verbose_logging === 'boolean') cfg.verbose_logging = b.verbose_logging;
    saveConfig(cfg);
    return sendJson(res, 200, { ok: true });
  }

  // ---- export / import ("Export settings to file" / "Import settings from file")
  if (p === '/api/export' && m === 'GET') {
    return sendJson(res, 200, {
      chiaki_web_export: 1, exported: new Date().toISOString(),
      psn_account_id: cfg.psn_account_id, verbose_logging: !!cfg.verbose_logging,
      hidden: cfg.hidden || [],
      consoles: cfg.consoles,
    });
  }
  if (p === '/api/import' && m === 'POST') {
    // Parse only; the browser shows what it found and then calls /api/import/apply
    const { content } = await readJson(req, 4 * 1024 * 1024);
    let parsed;
    try { parsed = parseAnyExport(content); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    // Fill in what the source app didn't store: IPs (found by MAC on the LAN)
    // and MACs (asked from the console at its IP; the Switch file has none)
    let found = null;
    for (const c of parsed.consoles) {
      if (!c.host && c.mac) {
        found = found || await discoverAll(cfg);
        c.host = (found.find((h) => macFromHostId(h.host_id) === c.mac) || {}).host || null;
      }
      if (!c.mac && c.host && IPV4.test(c.host)) {
        const d = await discoverOne(cfg, c.host);
        if (d.host_id) c.mac = macFromHostId(d.host_id);
      }
    }
    return sendJson(res, 200, { ok: true, kind: parsed.kind, label: parsed.label, report: parsed.report,
      psn_account_id: parsed.psn_account_id, client: parsed.client, server: parsed.server,
      consoles: parsed.consoles.map((c) => ({
        nickname: c.nickname, mac: c.mac, host: c.host, regist_key: c.regist_key, morning: c.morning,
        console_pin: c.console_pin || '', auto_connect: !!c.auto_connect,
        exists: cfg.consoles.some((x) => (x.mac && x.mac === c.mac) || (x.regist_key === c.regist_key)),
      })) });
  }
  if (p === '/api/import/apply' && m === 'POST') {
    const b = await readJson(req, 64 * 1024);
    let n = 0;
    for (const c of b.consoles || []) {
      if (!HEX32.test(c.regist_key || '') || !HEX32.test(c.morning || '')) continue;
      if (c.host && !IPV4.test(c.host)) continue;
      const con = makeConsole(c);
      // same pairing imported again without a MAC: replace, don't duplicate
      const same = cfg.consoles.find((x) => x.regist_key === con.regist_key && x.morning === con.morning);
      if (same && !c.mac) con.id = same.id;
      // re-importing from a source that lacks a field must not wipe it
      const prev = cfg.consoles.find((x) => x.id === con.id);
      if (prev) {
        if (!con.console_pin) con.console_pin = prev.console_pin || '';
        if (!con.host) con.host = prev.host;
        if (!con.auto_connect) con.auto_connect = !!prev.auto_connect;
      }
      if (con.auto_connect) for (const x of cfg.consoles) if (x.id !== con.id) x.auto_connect = false;
      upsertConsole(cfg, con); n++;
    }
    if (Array.isArray(b.hidden)) cfg.hidden = [...new Set([...(cfg.hidden || []), ...b.hidden.map(macFromHostId).filter((x) => x.length === 12)])];
    if (typeof b.psn_account_id === 'string' && /^[A-Za-z0-9+/]{11}=$/.test(b.psn_account_id)) cfg.psn_account_id = b.psn_account_id;
    if (typeof b.verbose_logging === 'boolean') cfg.verbose_logging = b.verbose_logging;
    saveConfig(cfg);
    return sendJson(res, 200, { ok: true, imported: n });
  }

  return sendJson(res, 404, { ok: false });
}

async function handleHttp(req, res) {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url, loadConfig());
    serveStatic(req, res);
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { ok: false, error: 'server error' });
  }
}

// ------------------------------------------------------------------ streaming

const VIDEO = 1, AUDIO = 2, EVENT = 3, HAPTICS = 4;
const IN_PAD = 1, IN_MOTION = 2, IN_COMMAND = 3, IN_MIC = 4;
const ALLOWED_CMDS = new Set(['idr', 'stop', 'home', 'sleep', 'pin', 'mic']);
let active = null; // { ws, proc, consoleId }

function frame(type, payload) {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

// A session the browser has already left (Disconnect / Rest mode) is still
// telling the PS5 goodbye. A new stream waits for that (up to 4 s) rather than
// killing it half-way, which would leave the PS5 briefly refusing the new one.
async function startSession(ws, params) {
  if (active?.ending && active.proc.exitCode === null) {
    const old = active.proc;
    await new Promise((r) => { old.once('exit', r); setTimeout(r, 4000); });
    if (ws.readyState !== ws.OPEN) return; // the browser gave up meanwhile
  }
  startSessionNow(ws, params);
}
function startSessionNow(ws, params) {
  const cfg = loadConfig();
  const con = cfg.consoles.find((c) => c.id === params.console) || cfg.consoles[0];
  if (!con || !con.host) {
    ws.send(JSON.stringify({ type: 'quit', reason: con ? 'Console has no IP address set' : 'No PS5 registered yet', error: true }));
    return ws.close();
  }
  // One PS5 = one stream. A new client takes over from the old one.
  if (active) {
    try { active.ws.send(JSON.stringify({ type: 'quit', reason: 'Another device took over', error: true })); } catch {}
    active.ws.close();
    active.proc.kill('SIGTERM');
  }

  const res = [360, 540, 720, 1080].includes(+params.res) ? +params.res : 720;
  const fps = +params.fps === 30 ? 30 : 60;
  // 0 = PS5 default for the resolution; otherwise chiaki-ng's range (2-50 Mbps)
  const bitrate = (parseInt(params.bitrate, 10) || 0) > 0 ? Math.max(2000, Math.min(50000, parseInt(params.bitrate, 10))) : 0;
  const codec = ['h264', 'h265', 'h265hdr'].includes(params.codec) ? params.codec : 'h264';
  const loss = Math.max(0.01, Math.min(0.5, parseFloat(params.loss) || 0.05));
  const args = ['stream', '--host', con.host, '--regist-key', con.regist_key, '--morning', con.morning,
    '--res', String(res), '--fps', String(fps), '--codec', codec, '--packet-loss-max', String(loss)];
  if (bitrate) args.push('--bitrate', String(bitrate));
  if (con.console_pin) args.push('--login-pin', con.console_pin);
  if (params.idr === '0') args.push('--no-idr-on-fec');
  if (params.haptics === '1') args.push('--haptics-audio');

  const env = { ...process.env, CHIAKI_WEBD_VERBOSE: cfg.verbose_logging ? '1' : '0' };
  const proc = spawn(cfg.webd_path, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
  const sess = { ws, proc, consoleId: con.id };
  active = sess;
  console.log(`[session] ${con.nickname} ${res}p${fps} ${codec} ${bitrate || 'default'}kbps`);
  ws.send(JSON.stringify({ type: 'console', nickname: con.nickname, id: con.id }));

  // Drop policy: if the VPN link can't keep up, skip video until the next
  // keyframe instead of letting latency grow. ~0.35 s of video, floor 256 KB.
  const effKbps = bitrate || { 360: 2000, 540: 6000, 720: 10000, 1080: 15000 }[res];
  const maxBuffered = Math.max(256 * 1024, (effKbps * 1000 / 8) * 0.35);
  let waitingForKey = false, lastIdrReq = 0, dropped = 0, lastCongestionMsg = 0;

  const toWebd = (type, payload) => { if (proc.stdin.writable) proc.stdin.write(frame(type, payload)); };
  const requestIdr = () => {
    if (Date.now() - lastIdrReq > 1000) { lastIdrReq = Date.now(); toWebd(IN_COMMAND, Buffer.from('{"cmd":"idr"}')); }
  };

  let buf = Buffer.alloc(0);
  proc.stdout.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 5) {
      const len = buf.readUInt32LE(1);
      if (buf.length < 5 + len) break;
      const type = buf[0];
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      if (ws.readyState !== ws.OPEN) continue;

      if (type === EVENT) {
        ws.send(payload.toString('utf8'));
      } else if (type === VIDEO) {
        const isKey = (payload[0] & 1) === 1;
        if (waitingForKey && !isKey) { dropped++; requestIdr(); continue; }
        if (ws.bufferedAmount > maxBuffered) {
          waitingForKey = true; dropped++; requestIdr();
          if (Date.now() - lastCongestionMsg > 2000) {
            lastCongestionMsg = Date.now();
            ws.send(JSON.stringify({ type: 'congestion', dropped, buffered: ws.bufferedAmount }));
          }
          continue;
        }
        waitingForKey = false;
        ws.send(Buffer.concat([Buffer.from([VIDEO]), payload]), { binary: true });
      } else if (type === AUDIO || type === HAPTICS) {
        if (ws.bufferedAmount > maxBuffered * 2) continue;
        ws.send(Buffer.concat([Buffer.from([type]), payload]), { binary: true });
      }
    }
  });
  proc.stderr.on('data', (d) => process.stderr.write(`[webd] ${d}`));
  proc.on('exit', (code) => {
    console.log(`[session] streamer exited (${code})`);
    if (active === sess) active = null;
    if (ws.readyState === ws.OPEN) ws.close();
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const b = Buffer.from(data);
      if (b.length < 1) return;
      if (b[0] === IN_PAD && b.length <= 64) toWebd(IN_PAD, b.subarray(1));
      else if (b[0] === IN_MOTION && b.length === 25) toWebd(IN_MOTION, b.subarray(1));
      else if (b[0] === 3 && b.length > 1 && b.length <= 4097 && (b.length - 1) % 2 === 0) toWebd(IN_MIC, b.subarray(1)); // mic PCM
      return;
    }
    let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.cmd === 'ping') return ws.send(JSON.stringify({ type: 'pong', t: msg.t }));
    if (!ALLOWED_CMDS.has(msg.cmd)) return;
    const out = { cmd: msg.cmd };
    if (msg.cmd === 'pin') out.pin = String(msg.pin || '').replace(/\D/g, '').slice(0, 8);
    if (msg.cmd === 'mic') out.on = msg.on === true;
    if (msg.cmd === 'stop' || msg.cmd === 'sleep') sess.ending = true; // the browser has already left
    toWebd(IN_COMMAND, Buffer.from(JSON.stringify(out)));
  });
  ws.on('close', () => {
    try { proc.stdin.end(); } catch {}
    setTimeout(() => { if (proc.exitCode === null) proc.kill('SIGTERM'); }, 3000);
  });
}

function runServer() {
  const cfg = loadConfig();
  if (!cfg.password_hash) console.warn('No password yet: open the web page to create one.');
  const server = http.createServer(handleHttp);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws' || !isAuthed(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws._socket.setNoDelay(true);
      startSession(ws, Object.fromEntries(url.searchParams));
    });
  });
  server.listen(cfg.listen_port, cfg.listen_host, () =>
    console.log(`chiaki-web listening on http://${cfg.listen_host}:${cfg.listen_port} (Caddy provides HTTPS)`));
}

// ------------------------------------------------------------------ CLI fallbacks

function argValue(name) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; }

async function cliSetPassword() {
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  const pw = await new Promise((r) => rl.question('New web password (min 10 chars): ', r));
  rl.close();
  if (!pw || pw.length < 10) { console.error('Too short.'); process.exit(1); }
  const c = loadConfig(); c.password_hash = hashPassword(pw); saveConfig(c);
  console.log('Password saved to', CONFIG_PATH);
}
async function cliRegister() {
  const host = argValue('--host'), account = argValue('--account-id'), pin = argValue('--pin'), cpin = argValue('--console-pin');
  if (!host || !account || !pin) {
    console.error('usage: node server.js register --host <PS5 IP> --account-id <base64> --pin <8 digits> [--console-pin <4 digits>]');
    process.exit(2);
  }
  const c = loadConfig();
  const args = ['regist', '--host', host, '--account-id', account, '--pin', pin];
  if (cpin) args.push('--console-pin', cpin);
  const [r] = await runWebd(c, args, 30000);
  if (!r || !r.ok) { console.error('Registration failed:', r ? r.error : 'no response'); process.exit(1); }
  upsertConsole(c, makeConsole({ nickname: r.nickname, mac: r.mac, host, regist_key: r.regist_key, morning: r.morning, console_pin: cpin }));
  c.psn_account_id = account;
  saveConfig(c);
  console.log(`Registered ${r.nickname || 'PS5'} (${r.mac}).`);
}

const mode = process.argv[2];
if (mode === 'set-password') cliSetPassword();
else if (mode === 'register') cliRegister();
else runServer();
