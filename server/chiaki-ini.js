'use strict';
// Reads the .ini file written by chiaki-ng's Settings → Export Settings
// (Qt QSettings IniFormat) and pulls out registered PS5s.

// Inverse of Qt's QSettingsPrivate::iniEscapedString for a single value.
function unescapeQt(raw) {
  let out = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') { inQuotes = !inQuotes; continue; }
    if (ch !== '\\') { out += ch; continue; }
    const n = raw[++i];
    if (n === undefined) break;
    const simple = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
    if (n in simple) { out += simple[n]; continue; }
    if (n === 'x') {
      let hex = '';
      while (i + 1 < raw.length && /[0-9a-fA-F]/.test(raw[i + 1])) hex += raw[++i];
      out += String.fromCharCode(parseInt(hex || '0', 16));
      continue;
    }
    if (n >= '0' && n <= '7') {
      let oct = n;
      while (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
      continue;
    }
    out += n; // unknown escape: keep the char
  }
  return out;
}

// Returns a Buffer for @ByteArray(...) values, otherwise the string.
function decodeValue(raw) {
  const s = unescapeQt(raw.trim());
  if (s.startsWith('@ByteArray(') && s.endsWith(')'))
    return Buffer.from(s.slice(11, -1), 'latin1');
  return s;
}

function parseIni(text) {
  const sections = {};
  let cur = sections['General'] = {};
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim() || line.startsWith(';')) continue;
    const sec = /^\s*\[(.*)\]\s*$/.exec(line);
    if (sec) { cur = sections[sec[1]] = sections[sec[1]] || {}; continue; }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    cur[line.slice(0, eq).trim()] = decodeValue(line.slice(eq + 1));
  }
  return sections;
}

// QSettings arrays are stored as "1\key", "2\key", ... plus "size"
function readArray(section) {
  if (!section) return [];
  const items = [];
  for (const [k, v] of Object.entries(section)) {
    const m = /^(\d+)\\(.+)$/.exec(k);
    if (!m) continue;
    const idx = +m[1] - 1;
    (items[idx] = items[idx] || {})[m[2]] = v;
  }
  return items.filter(Boolean);
}

const PS5_TARGET_MIN = 1000000;

// -> { hosts: [{nickname, mac, regist_key, morning, host}], psn_account_id }
function parseChiakiNgExport(text) {
  const sec = parseIni(text);
  const manual = readArray(sec['manual_hosts']);
  const hosts = [];
  for (const h of readArray(sec['registered_hosts'])) {
    const target = parseInt(h.target, 10);
    const rk = h.rp_regist_key, key = h.rp_key, mac = h.server_mac;
    if (!Buffer.isBuffer(rk) || rk.length !== 16 || !Buffer.isBuffer(key) || key.length !== 16) continue;
    if (!(target >= PS5_TARGET_MIN)) continue; // PS4 hosts aren't supported here
    const macHex = Buffer.isBuffer(mac) && mac.length === 6 ? mac.toString('hex') : null;
    const m = manual.find((x) => Buffer.isBuffer(x.registered_mac) && macHex && x.registered_mac.toString('hex') === macHex);
    hosts.push({
      nickname: typeof h.server_nickname === 'string' ? h.server_nickname : 'PS5',
      mac: macHex,
      regist_key: rk.toString('hex'),
      morning: key.toString('hex'),
      host: m && typeof m.host === 'string' ? m.host : null,
    });
  }
  const settings = sec['settings'] || {};
  const acc = typeof settings.psn_account_id === 'string' ? settings.psn_account_id : null;
  return { hosts, psn_account_id: acc };
}

module.exports = { parseChiakiNgExport, parseIni, readArray, unescapeQt };
