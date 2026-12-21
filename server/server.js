#!/usr/bin/env node
// chiaki-web relay: serves the web client, authenticates it, and bridges one
// WebSocket session to one chiaki-webd process talking to the PS5 on the LAN.
//
//   node server.js                    run the server (reads config.json)
//   node server.js set-password       set the web login password
//   node server.js register --host 192.168.1.50 --account-id <base64> --pin 12345678
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { WebSocketServer } = require('ws');

const CONFIG_PATH = process.env.CHIAKI_WEB_CONFIG || path.join(__dirname, 'config.json');
const WEB_ROOT = path.join(__dirname, '..', 'web');

function loadConfig() {
  const defaults = {
    listen_host: '127.0.0.1',
    listen_port: 8080,
    webd_path: path.join(__dirname, '..', 'streamer', 'chiaki-webd'),
    password_hash: null,
    ps5: { host: null, regist_key: null, morning: null, nickname: null },
  };
  if (!fs.existsSync(CONFIG_PATH)) return defaults;
  const c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return { ...defaults, ...c, ps5: { ...defaults.ps5, ...(c.ps5 || {}) } };
}
function saveConfig(c) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
}

// ------------------------------------------------------------------ CLI modes

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function cliSetPassword() {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((r) => rl.question(q, r));
  const pw = await ask('New web password (min 10 chars): ');
  rl.close();
  if (!pw || pw.length < 10) { console.error('Too short.'); process.exit(1); }
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 32);
  const c = loadConfig();
  c.password_hash = `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
  saveConfig(c);
  console.log('Password saved to', CONFIG_PATH);
}

function cliRegister() {
  const host = argValue('--host'), account = argValue('--account-id'), pin = argValue('--pin');
  if (!host || !account || !pin) {
    console.error('usage: node server.js register --host <PS5 IP> --account-id <base64> --pin <8 digits>');
    process.exit(2);
  }
  const c = loadConfig();
  execFile(c.webd_path, ['regist', '--host', host, '--account-id', account, '--pin', pin],
    { timeout: 30000 }, (err, stdout, stderr) => {
      let res;
      try { res = JSON.parse(stdout.trim().split('\n').pop()); } catch { res = null; }
      if (!res || !res.ok) {
        console.error('Registration failed:', res ? res.error : (stderr || err));
        process.exit(1);
      }
      c.ps5 = { host, regist_key: res.regist_key, morning: res.morning, nickname: res.nickname };
      saveConfig(c);
      console.log(`Registered with ${res.nickname || 'PS5'} (${res.mac}). Saved to ${CONFIG_PATH}`);
    });
}

// ------------------------------------------------------------------ auth

const sessions = new Map(); // token -> expiry ms
const SESSION_TTL = 1000 * 60 * 60 * 24 * 30;
let lastFailedLogin = 0;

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
  const exp = sessions.get(t);
  if (!exp || exp < Date.now()) { sessions.delete(t); return false; }
  return true;
}

// ------------------------------------------------------------------ HTTP

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json',
};

function sendJson(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function runWebd(cfg, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cfg.webd_path, args, { timeout }, (err, stdout) => {
      try { resolve(JSON.parse(stdout.trim().split('\n').pop())); } catch { resolve({ ok: false }); }
    });
  });
}

function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(WEB_ROOT, p));
  if (!file.startsWith(WEB_ROOT + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

async function handleHttp(req, res) {
  const cfg = loadConfig();
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/login' && req.method === 'POST') {
      // crude brute-force brake: one failed attempt per 2 s, globally
      if (Date.now() - lastFailedLogin < 2000) return sendJson(res, 429, { ok: false, error: 'slow down' });
      let body; try { body = JSON.parse(await readBody(req)); } catch { body = {}; }
      if (!verifyPassword(cfg, body.password)) {
        lastFailedLogin = Date.now();
        return sendJson(res, 401, { ok: false, error: cfg.password_hash ? 'wrong password' : 'no password set on server' });
      }
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, Date.now() + SESSION_TTL);
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `cw_session=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}`,
      });
    }
    if (url.pathname.startsWith('/api/')) {
      if (!isAuthed(req)) return sendJson(res, 401, { ok: false, error: 'login required' });
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        sessions.delete(tokenFromReq(req));
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'cw_session=; Path=/; Max-Age=0' });
      }
      if (url.pathname === '/api/status') {
        if (!cfg.ps5.host) return sendJson(res, 200, { ok: true, registered: false });
        const d = await runWebd(cfg, ['discover', '--host', cfg.ps5.host]);
        return sendJson(res, 200, { ok: true, registered: !!cfg.ps5.regist_key, nickname: cfg.ps5.nickname,
          state: d.state || 'unknown', app: d.app || '', busy: !!active });
      }
      if (url.pathname === '/api/wake' && req.method === 'POST') {
        if (!cfg.ps5.regist_key) return sendJson(res, 400, { ok: false, error: 'not registered' });
        const r = await runWebd(cfg, ['wake', '--host', cfg.ps5.host, '--regist-key', cfg.ps5.regist_key]);
        return sendJson(res, 200, r);
      }
      return sendJson(res, 404, { ok: false });
    }
    serveStatic(req, res);
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { ok: false, error: 'server error' });
  }
}

// ------------------------------------------------------------------ streaming

const VIDEO = 1, AUDIO = 2, EVENT = 3;
const IN_PAD = 1, IN_MOTION = 2, IN_COMMAND = 3;
const ALLOWED_CMDS = new Set(['idr', 'stop', 'home', 'sleep', 'pin']);
let active = null; // { ws, proc }

function frame(type, payload) {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function startSession(ws, params) {
  const cfg = loadConfig();
  if (!cfg.ps5.regist_key) {
    ws.send(JSON.stringify({ type: 'quit', reason: 'PS5 not registered on server', error: true }));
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
  const bitrate = Math.max(0, Math.min(50000, parseInt(params.bitrate, 10) || 0));
  const codec = ['h264', 'h265', 'h265hdr'].includes(params.codec) ? params.codec : 'h264';
  const args = ['stream', '--host', cfg.ps5.host, '--regist-key', cfg.ps5.regist_key, '--morning', cfg.ps5.morning,
    '--res', String(res), '--fps', String(fps), '--codec', codec];
  if (bitrate) args.push('--bitrate', String(bitrate));

  const proc = spawn(cfg.webd_path, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const sess = { ws, proc };
  active = sess;
  console.log(`[session] start ${res}p${fps} ${codec} ${bitrate || 'default'}kbps`);

  // Drop policy: if the VPN link can't keep up, skip video until the next
  // keyframe instead of letting latency grow without bound.
  // ~0.35 s of video at the requested bitrate, floor 256 KB.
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
      } else if (type === AUDIO) {
        if (ws.bufferedAmount > maxBuffered * 2) continue;
        ws.send(Buffer.concat([Buffer.from([AUDIO]), payload]), { binary: true });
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
      return;
    }
    let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.cmd === 'ping') return ws.send(JSON.stringify({ type: 'pong', t: msg.t }));
    if (!ALLOWED_CMDS.has(msg.cmd)) return;
    const out = { cmd: msg.cmd };
    if (msg.cmd === 'pin') out.pin = String(msg.pin || '').replace(/\D/g, '').slice(0, 8);
    toWebd(IN_COMMAND, Buffer.from(JSON.stringify(out)));
  });
  ws.on('close', () => {
    // closing stdin makes chiaki-webd stop the session cleanly; kill as backstop
    try { proc.stdin.end(); } catch {}
    setTimeout(() => { if (proc.exitCode === null) proc.kill('SIGTERM'); }, 3000);
  });
}

function runServer() {
  const cfg = loadConfig();
  if (!cfg.password_hash) console.warn('WARNING: no password set. Run: node server.js set-password');
  if (!cfg.ps5.regist_key) console.warn('WARNING: PS5 not registered. Run: node server.js register ...');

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
    console.log(`chiaki-web listening on http://${cfg.listen_host}:${cfg.listen_port} (put Caddy/HTTPS in front)`));
}

const mode = process.argv[2];
if (mode === 'set-password') cliSetPassword();
else if (mode === 'register') cliRegister();
else runServer();
