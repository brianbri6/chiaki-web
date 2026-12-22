// Native DualSense / DualSense Edge support through WebHID (desktop Chrome/Edge).
// Gives what the Gamepad API can't: touchpad, gyro/accel, rumble, adaptive
// triggers, light bar and player LEDs. USB is the primary target; Bluetooth
// input + output (report 0x31 with CRC) also works when paired to the computer.
//
// Report layouts follow the Linux hid-playstation driver.

const SONY = 0x054c;
const DS_PIDS = [0x0ce6 /* DualSense */, 0x0df2 /* DualSense Edge */];

const GYRO_RES_PER_DEG_S = 1024;
const ACC_RES_PER_G = 8192;
const PLAYER_LEDS = [0x04, 0x0a, 0x15, 0x1b, 0x1f];

// chiaki button bits
export const BTN = {
  CROSS: 1 << 0, MOON: 1 << 1, BOX: 1 << 2, PYRAMID: 1 << 3,
  LEFT: 1 << 4, RIGHT: 1 << 5, UP: 1 << 6, DOWN: 1 << 7,
  L1: 1 << 8, R1: 1 << 9, L3: 1 << 10, R3: 1 << 11,
  OPTIONS: 1 << 12, SHARE: 1 << 13, TOUCHPAD: 1 << 14, PS: 1 << 15,
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Small event log (Settings -> Controllers -> DualSense log) to see where WebHID gets stuck
export const hidEvents = [];
export function hidLog(msg) {
  const t = new Date().toTimeString().slice(0, 8);
  hidEvents.push(`${t} ${msg}`);
  if (hidEvents.length > 40) hidEvents.shift();
}

export class DualSenseHID {
  constructor({ onState, onMotion, onDisconnect, onMuteButton }) {
    this.onState = onState;
    this.onMuteButton = onMuteButton;
    this.onMotion = onMotion;
    this.onDisconnect = onDisconnect;
    this.device = null;
    this.bluetooth = false;
    this.btSeq = 0;
    this.calib = null;
    // pending output state, sent coalesced
    this.out = {
      motorLeft: 0, motorRight: 0, rumbleDirty: false,
      trigLeft: null, trigRight: null,
      led: [0, 0, 64], ledDirty: true, player: 1, playerDirty: true,
      micLed: 0, micMute: false, micDirty: true,
      setupSent: false,
    };
    this.sendTimer = null;
  }

  static supported() { return 'hid' in navigator; }

  static isDualSense(d) { return d?.vendorId === SONY && DS_PIDS.includes(d.productId); }
  // Gamepad API entry of a DualSense ("... Vendor: 054c Product: 0ce6" / "DualSense Wireless Controller")
  static isDualSenseGamepad(gp) { return !!gp && (/054c/i.test(gp.id) && /0ce6|0df2/i.test(gp.id) || /DualSense/i.test(gp.id)); }

  // Reconnect to a controller the user already granted, without a prompt.
  static async findGranted() {
    return (await DualSenseHID.allGranted())[0] || null;
  }

  // every DualSense entry this site may use. Windows keeps a paired Bluetooth
  // DualSense listed even while it's on USB or off, so there can be a "ghost".
  static async allGranted() {
    if (!DualSenseHID.supported()) return [];
    const devs = (await navigator.hid.getDevices()).filter((d) => DualSenseHID.isDualSense(d));
    const bt = (d) => d.collections.some((c) => (c.inputReports || []).some((r) => r.reportId === 0x31));
    return devs.sort((a, b) => bt(a) - bt(b)); // USB first
  }

  // Full reset: revoke this site's WebHID permission for every DualSense, which
  // makes Chrome drop whatever it still holds, then ask again (needs a click).
  static async resetAndRequest() {
    const devs = (await navigator.hid.getDevices()).filter((d) => DualSenseHID.isDualSense(d));
    hidLog(`reset: forgetting ${devs.length} device(s)`);
    await Promise.all(devs.map((d) => Promise.race([d.forget?.() ?? d.close(), new Promise((r) => setTimeout(r, 1500))]).catch(() => {})));
    return DualSenseHID.request();
  }

  static async request() {
    const [dev] = await navigator.hid.requestDevice({
      filters: DS_PIDS.map((productId) => ({ vendorId: SONY, productId })),
    });
    return dev || null;
  }

  async open(device) {
    this.device = device;
    this.lastReport = 0;
    this.dead = false;
    // A controller Chrome still holds from a lost connection (USB unplug, sleep)
    // can leave open() hanging forever; bound it so the app never waits on it.
    if (!device.opened) {
      const ok = await Promise.race([device.open().then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
      if (!ok) { this.device = null; hidLog('open() hung > 3 s'); throw new Error('the controller isn’t answering (Chrome may still be holding it). Unplug it, wait 2 seconds and plug it back in'); }
    }
    // Bluetooth exposes a 0x31 input report; USB uses 0x01 with 63 data bytes.
    this.bluetooth = device.collections.some((c) => (c.inputReports || []).some((r) => r.reportId === 0x31));
    // Listen before anything else, so controls work immediately even if a
    // feature-report read below is slow; calibration/firmware fill in after.
    this.raw = { n: 0, ids: {} };
    this.btWoken = false;
    this.onReport = (e) => { this.raw.n++; this.raw.ids[e.reportId] = e.data.byteLength; this.handleInput(e); };
    device.addEventListener('inputreport', this.onReport);
    this.onHidDisconnect = (e) => { if (e.device === this.device) this.lost('unplugged'); };
    navigator.hid.addEventListener('disconnect', this.onHidDisconnect);
    // Watchdog: a DualSense sends input reports continuously (USB ~250/s, BT
    // ~100/s). Silence after reports were flowing means the link is gone
    // (sleep, cable, Bluetooth drop) even if Chrome hasn't said so: let go.
    this.watchdog = setInterval(() => {
      if (this.device && this.lastReport && performance.now() - this.lastReport > 2000) this.lost('no reports');
    }, 500);
    const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
    // both reads at once, bounded: a controller that doesn't answer must not hold up the connection
    await Promise.all([withTimeout(this.loadCalibration(), 1000), withTimeout(this.loadFirmware(), 1000)]);
    if (!this.calib) this.calib = { gyro: [0, 1, 2].map(() => ({ bias: 0, numer: 1, denom: 1 })), acc: [0, 1, 2].map(() => ({ bias: 0, numer: 1, denom: 1 })) };
    if (this.enhancedRumble === undefined) this.enhancedRumble = true;
    this.queueOutput();
    return this;
  }

  // resolves true once input reports flow, false after ms
  waitForReports(ms) {
    const t0 = performance.now();
    return new Promise((res) => {
      const iv = setInterval(() => {
        if (this.lastReport > t0 - 50) { clearInterval(iv); res(true); return; }
        // Bluetooth starts in a short "simple" report mode; reading the
        // calibration feature report and sending one output report switches it
        // to full reports (as SDL does). Do that once if only short ones arrive.
        if (this.device && this.raw.n && !this.btWoken) {
          this.btWoken = true;
          hidLog(`only short reports (${this.rawText}); switching to full reports`);
          this.loadCalibration().catch(() => {}); this.out.ledDirty = true; this.queueOutput();
        }
        else if (!this.device || performance.now() - t0 > ms) { clearInterval(iv); res(false); }
      }, 50);
    });
  }

  get rawText() {
    const ids = Object.entries(this.raw?.ids || {}).map(([id, len]) => `0x${(+id).toString(16).padStart(2, '0')}:${len}B`).join(' ');
    return `${this.raw?.n || 0} reports${ids ? ` ${ids}` : ''}`;
  }
  get kind() { return this.bluetooth ? 'Bluetooth' : 'USB'; }

  // reports arriving right now? (if not, the app falls back to the Gamepad API)
  get fresh() { return !!this.device && performance.now() - this.lastReport < 400; }

  // The connection is gone or stuck: drop everything at once without waiting
  // on the device (a hung close() / sendReport must not hold the page).
  lost(reason) {
    if (!this.device) return;
    const dev = this.device;
    console.warn('DualSense lost:', reason);
    hidLog(`lost: ${reason}`);
    this.dead = true;
    this.detach();
    try { dev.close().catch(() => {}); } catch {}
    this.onDisconnect?.(reason);
  }

  detach() {
    clearInterval(this.watchdog); this.watchdog = null;
    clearTimeout(this.sendTimer); this.sendTimer = null;
    try { this.device?.removeEventListener('inputreport', this.onReport); } catch {}
    try { navigator.hid.removeEventListener('disconnect', this.onHidDisconnect); } catch {}
    this.device = null;
  }

  // e.g. "🔋 75%", "🔌 45% charging", "🔋 full"
  get batteryText() {
    const b = this.battery;
    if (!b) return '';
    if (b.state === 'full') return '🔌 100% full';
    if (b.pct === null) return `🔋 ${b.state}`;
    return b.state === 'charging' ? `🔌 ${b.pct}% charging` : `🔋 ${b.pct}%`;
  }

  get firmwareText() { return this.firmware ? `${this.firmware >> 8}.${(this.firmware & 0xff).toString(16).padStart(2, '0')}` : 'unknown'; }

  get name() {
    return `${this.device?.productId === 0x0df2 ? 'DualSense Edge' : 'DualSense'} (${this.bluetooth ? 'Bluetooth' : 'USB'})`;
  }

  // Firmware version decides the rumble method, like SDL's HIDAPI PS5 driver
  // (which chiaki-ng uses): feature report 0x20, bytes 44-45. 2.24+ firmware
  // and the DualSense Edge use "improved rumble emulation" (byte 38 bit 2).
  async loadFirmware() {
    this.firmware = 0;
    try {
      const v = await this.device.receiveFeatureReport(0x20);
      if (v.byteLength >= 46) this.firmware = v.getUint8(44) | (v.getUint8(45) << 8);
    } catch {}
    this.enhancedRumble = this.device.productId === 0x0df2 || this.firmware === 0 || this.firmware >= 0x0224;
  }

  async loadCalibration() {
    const fallback = {
      gyro: [0, 1, 2].map(() => ({ bias: 0, numer: 1, denom: 1 })),
      acc: [0, 1, 2].map(() => ({ bias: 0, numer: 1, denom: 1 })),
    };
    try {
      const v = await this.device.receiveFeatureReport(0x05);
      // DataView includes the report ID at byte 0
      const s16 = (o) => v.getInt16(o, true);
      const gb = [s16(1), s16(3), s16(5)];
      const plus = [s16(7), s16(11), s16(15)], minus = [s16(9), s16(13), s16(17)];
      const speed = s16(19) + s16(21);
      const gyro = [0, 1, 2].map((i) => ({
        bias: gb[i],
        numer: speed * GYRO_RES_PER_DEG_S,
        denom: Math.abs(plus[i] - gb[i]) + Math.abs(minus[i] - gb[i]),
      }));
      const acc = [[23, 25], [27, 29], [31, 33]].map(([p, m]) => {
        const range = s16(p) - s16(m);
        return { bias: s16(p) - range / 2, numer: 2 * ACC_RES_PER_G, denom: range };
      });
      const sane = (c) => c.denom !== 0 && Number.isFinite(c.numer / c.denom);
      this.calib = {
        gyro: gyro.map((c, i) => (sane(c) ? c : fallback.gyro[i])),
        acc: acc.map((c, i) => (sane(c) ? c : fallback.acc[i])),
      };
    } catch (e) {
      console.warn('DualSense calibration read failed, using defaults', e);
      this.calib = fallback;
    }
  }

  handleInput(e) {
    let d = e.data;
    let o;
    if (e.reportId === 0x01 && d.byteLength >= 63) o = 0;          // USB full report
    else if (e.reportId === 0x31 && d.byteLength >= 64) o = 1;     // BT full report
    else return;                                                    // BT simple report: ignore until switched
    this.lastReport = performance.now();

    const u8 = (i) => d.getUint8(o + i);
    const s16 = (i) => d.getInt16(o + i, true);
    const stick = (v) => Math.max(-32768, Math.min(32767, Math.round(((v - 128) / 127) * 32767)));

    const b0 = u8(7), b1 = u8(8), b2 = u8(9);
    let buttons = 0;
    const hat = b0 & 0x0f;
    if (hat === 0 || hat === 1 || hat === 7) buttons |= BTN.UP;
    if (hat === 1 || hat === 2 || hat === 3) buttons |= BTN.RIGHT;
    if (hat === 3 || hat === 4 || hat === 5) buttons |= BTN.DOWN;
    if (hat === 5 || hat === 6 || hat === 7) buttons |= BTN.LEFT;
    if (b0 & 0x10) buttons |= BTN.BOX;
    if (b0 & 0x20) buttons |= BTN.CROSS;
    if (b0 & 0x40) buttons |= BTN.MOON;
    if (b0 & 0x80) buttons |= BTN.PYRAMID;
    if (b1 & 0x01) buttons |= BTN.L1;
    if (b1 & 0x02) buttons |= BTN.R1;
    if (b1 & 0x10) buttons |= BTN.SHARE;
    if (b1 & 0x20) buttons |= BTN.OPTIONS;
    if (b1 & 0x40) buttons |= BTN.L3;
    if (b1 & 0x80) buttons |= BTN.R3;
    if (b2 & 0x01) buttons |= BTN.PS;
    if (b2 & 0x02) buttons |= BTN.TOUCHPAD;
    const mute = !!(b2 & 0x04);
    if (mute && !this.muteWasDown) this.onMuteButton?.();
    this.muteWasDown = mute;

    const touches = [32, 36].map((t) => {
      const c = u8(t);
      const active = (c & 0x80) === 0;
      const x = u8(t + 1) | ((u8(t + 2) & 0x0f) << 8);
      const y = (u8(t + 2) >> 4) | (u8(t + 3) << 4);
      return { active, x: Math.min(x, 1919), y: Math.min(y, 1079) };
    });

    // Battery: status byte at 52 (hid-playstation: DS_STATUS_BATTERY_CAPACITY 0x0f,
    // DS_STATUS_CHARGING 0xf0): level 0-10 in steps of 10 %
    const st = u8(52), level = st & 0x0f, charging = st >> 4;
    this.battery = charging === 0x2 ? { pct: 100, state: 'full' }
      : charging === 0x0 || charging === 0x1 ? { pct: Math.min(level * 10 + 5, 100), state: charging ? 'charging' : 'discharging' }
      : { pct: null, state: charging === 0xa || charging === 0xb ? 'not charging' : 'error' };

    this.onState?.({
      buttons, l2: u8(4), r2: u8(5),
      lx: stick(u8(0)), ly: stick(u8(1)), rx: stick(u8(2)), ry: stick(u8(3)),
      touches,
    });

    if (this.onMotion && this.calib) {
      const g = [15, 17, 19].map((off, i) => {
        const c = this.calib.gyro[i];
        return (((s16(off) - c.bias) * c.numer) / c.denom / GYRO_RES_PER_DEG_S) * (Math.PI / 180); // rad/s
      });
      const a = [21, 23, 25].map((off, i) => {
        const c = this.calib.acc[i];
        return ((s16(off) - c.bias) * c.numer) / c.denom / ACC_RES_PER_G; // g
      });
      this.onMotion(g, a);
    }
  }

  // ---- output from the PS5 (events from chiaki) ----
  setRumble(left, right) {
    this.out.motorLeft = left; this.out.motorRight = right; this.out.rumbleDirty = true; this.queueOutput();
  }
  setTriggers(typeLeft, leftHex, typeRight, rightHex) {
    const parse = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
    this.out.trigLeft = [typeLeft, ...parse(leftHex)];
    this.out.trigRight = [typeRight, ...parse(rightHex)];
    this.queueOutput();
  }
  setLed(r, g, b) { this.out.led = [r, g, b]; this.out.ledDirty = true; this.queueOutput(); }
  // Mic mute LED, like chiaki-ng's Controller::SetDualsenseMic: solid while muted
  // during a stream (mode 1), off otherwise; the hardware mic is muted too.
  setMicMute(muted, led = muted) {
    this.out.micMute = muted; this.out.micLed = led ? 1 : 0; this.out.micDirty = true; this.queueOutput();
  }
  setPlayer(index) { this.out.player = index; this.out.playerDirty = true; this.queueOutput(); }
  resetEffects() {
    this.setRumble(0, 0);
    this.out.trigLeft = [0x05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    this.out.trigRight = [0x05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    this.queueOutput();
  }

  queueOutput() {
    if (this.sendTimer) return;
    // coalesce bursts (rumble arrives at up to ~100 Hz)
    this.sendTimer = setTimeout(() => { this.sendTimer = null; this.flush(); }, 8);
  }

  buildCommon() {
    const c = new Uint8Array(47);
    const o = this.out;
    if (o.motorLeft || o.motorRight) {
      // Same as SDL_hidapi_ps5.c: rumble emulation only while rumbling, and
      // "disable audio haptics" (0x02) only then. Leaving the rumble bits off
      // restores audio haptics, so USB haptics audio keeps working between rumbles.
      if (this.enhancedRumble) {
        c[38] |= 0x04; // improved rumble emulation (firmware 2.24+, Edge)
        c[2] = o.motorRight; c[3] = o.motorLeft;
      } else {
        c[0] |= 0x01; // rumble emulation; halved to match Xbox strength, like SDL
        c[2] = o.motorRight >> 1; c[3] = o.motorLeft >> 1;
      }
      c[0] |= 0x02; // disable audio haptics (only while rumbling)
    }
    o.rumbleDirty = false;
    if (o.trigRight) { c[0] |= 0x04; c.set(o.trigRight, 10); o.trigRight = null; }
    if (o.trigLeft) { c[0] |= 0x08; c.set(o.trigLeft, 21); o.trigLeft = null; }
    if (!o.setupSent) { c[38] |= 0x02; c[41] = 0x02; o.setupSent = true; } // stop the blue boot animation
    if (o.ledDirty) { c[1] |= 0x04; c[44] = o.led[0]; c[45] = o.led[1]; c[46] = o.led[2]; o.ledDirty = false; }
    if (o.micDirty) {
      c[1] |= 0x01 | 0x02;          // mic mute LED control + power save control
      c[8] = o.micLed;              // 0 off, 1 solid, 2 pulse
      c[9] = o.micMute ? 0x10 : 0;  // power save control: mic mute
      o.micDirty = false;
    }
    if (o.playerDirty) {
      c[1] |= 0x10;
      c[43] = PLAYER_LEDS[Math.max(0, Math.min(4, (o.player || 1) - 1))];
      o.playerDirty = false;
    }
    return c;
  }

  async flush() {
    if (!this.device || this.dead) return;
    // One output report in flight at a time. Queuing writes to a controller
    // that stopped answering piles up inside Chrome's HID service and can
    // wedge the device until Chrome restarts, so never stack them.
    if (this.writing) { this.queueOutput(); return; }
    this.writing = true;
    const common = this.buildCommon();
    const stuck = setTimeout(() => this.lost('output stuck'), 1000);
    try {
      if (!this.bluetooth) {
        await this.device.sendReport(0x02, common);
      } else {
        const data = new Uint8Array(77);
        data[0] = (this.btSeq << 4) & 0xf0; this.btSeq = (this.btSeq + 1) & 0x0f;
        data[1] = 0x10;
        data.set(common, 2);
        const crc = crc32(Uint8Array.from([0xa2, 0x31, ...data.subarray(0, 73)]));
        new DataView(data.buffer).setUint32(73, crc, true);
        await this.device.sendReport(0x31, data);
      }
    } catch (e) {
      console.warn('DualSense output failed', e);
      if (/disconnected|not opened|NotFoundError|NetworkError/i.test(`${e?.name} ${e?.message}`)) this.lost('output failed');
    } finally {
      clearTimeout(stuck);
      this.writing = false;
    }
  }

  async close() {
    const dev = this.device;
    if (!dev) return;
    const bounded = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 500))]);
    try { this.resetEffects(); clearTimeout(this.sendTimer); this.sendTimer = null; await bounded(this.flush()); } catch {}
    this.detach();
    try { await bounded(dev.close()); } catch {}
  }

  // Page going away (refresh, tab close, sleep): release the device right now so
  // Chrome doesn't keep it claimed. Synchronous start, nothing awaited.
  release() {
    const dev = this.device;
    if (!dev) return;
    this.dead = true;
    this.detach();
    try { dev.close().catch(() => {}); } catch {}
  }
}
