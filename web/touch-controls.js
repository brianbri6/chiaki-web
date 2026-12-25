// On-screen touch controls, a port of chiaki-ng Android's
// (android/app/src/main/java/com/metallic/chiaki/touchcontrols/*,
//  res/layout/fragment_controls.xml, res/layout/fragment_touchpad_only.xml).
// Same layout (dp -> CSS px), same artwork, same behaviour:
//   - analog sticks float: the base appears where the finger lands (radius 48, handle 32),
//     output is box-normalized like AnalogStickView
//   - 8-way D-pad with a 0.3 centre deadzone (DPadView)
//   - touchpad: finger positions map to the PS5 touchpad; a short tap (<200 ms, <32 px of
//     movement) clicks, holding still 500 ms keeps it pressed (TouchpadView)
//   - overlapping buttons: the one whose centre is closest wins (ButtonView.bestFittingTouchView)
//   - 10 ms vibration on press (ButtonHaptics)
//   - "Touchpad Only" mode shows just a full-size touchpad

import { ART } from './touch-art.js';
import { BTN } from './dualsense.js';

const TOUCHPAD_W = 1920, TOUCHPAD_H = 942; // chiaki ControllerState.TOUCHPAD_WIDTH/HEIGHT
const STICK_RADIUS = 48, HANDLE_RADIUS = 32;
const DPAD_DEADZONE = 0.3;
const PRESS_MAX_MOVE = 32, SHORT_PRESS_MS = 200, HOLD_DELAY_MS = 500;

const svg = (name) => ART[name] || '';
// Share / Options: Android's drawables are tiny 16x32 dp pills with an "S" / "O".
// Same look as the other buttons (see-through fill, cut-out lettering, same idle /
// pressed colours), but wide enough for the full label.
const pill = (text, on) => {
  const id = `tc-cut-${text}-${on ? 1 : 0}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 68 32"><mask id="${id}"><rect width="68" height="32" fill="#fff"/><text x="34" y="20.2" text-anchor="middle" font-family="system-ui,sans-serif" font-size="11.5" font-weight="600" fill="#000">${text}</text></mask><rect width="68" height="32" rx="16" fill="${on ? 'rgba(255,255,255,0.533)' : 'rgba(255,255,255,0.133)'}" mask="url(#${id})"/></svg>`;
};
const buttonArt = (b, on) => (b.label ? pill(b.label, on) : svg(b.art + (on ? '_pressed' : '')));
const haptic = () => { try { navigator.vibrate?.(10); } catch {} };

// Each element: id, art (idle / pressed), CSS box (dp) and inner padding (dp), chiaki button bit
// Mirrors fragment_controls.xml. Boxes use left/right/top/bottom like ConstraintLayout.
const BUTTONS = [
  { id: 'l2', bit: 'L2', art: 'button_l2', box: { left: 0, top: 0, w: 88, h: 80 }, pad: [8, 8, 8, 16] },
  { id: 'l1', bit: BTN.L1, art: 'button_l1', box: { left: 40, top: 32, w: 80, h: 80 }, pad: [8, 8, 8, 8] },
  { id: 'share', bit: BTN.SHARE, label: 'SHARE', box: { left: 124, top: 48, w: 72, h: 48 }, pad: [8, 2, 8, 2] },
  { id: 'r2', bit: 'R2', art: 'button_r2', box: { right: 0, top: 0, w: 88, h: 80 }, pad: [8, 16, 8, 8] },
  { id: 'r1', bit: BTN.R1, art: 'button_r1', box: { right: 40, top: 32, w: 80, h: 80 }, pad: [8, 8, 8, 8] },
  { id: 'options', bit: BTN.OPTIONS, label: 'OPTIONS', box: { right: 124, top: 48, w: 72, h: 48 }, pad: [8, 2, 8, 2] },
  { id: 'l3', bit: BTN.L3, art: 'button_l3', box: { left: 0, bottom: 0, w: 64, h: 64 }, pad: [0, 0, 0, 0] },
  { id: 'r3', bit: BTN.R3, art: 'button_r3', box: { right: 0, bottom: 0, w: 64, h: 64 }, pad: [0, 0, 0, 0] },
  { id: 'ps', bit: BTN.PS, art: 'button_home', box: { centerX: true, bottom: 0, w: 48, h: 48 }, pad: [8, 8, 8, 8] },
];
// face buttons: 176x176 group, 32 from the right, vertically centred with 32 bottom margin;
// each button is a half of it with padding [top, right, bottom, left]
const FACE = [
  { id: 'cross', bit: BTN.CROSS, art: 'button_cross', rel: { left: 0, top: 88, w: 176, h: 88 }, pad: [24, 64, 16, 64] },
  { id: 'moon', bit: BTN.MOON, art: 'button_moon', rel: { left: 88, top: 0, w: 88, h: 176 }, pad: [64, 16, 64, 24] },
  { id: 'pyramid', bit: BTN.PYRAMID, art: 'button_pyramid', rel: { left: 0, top: 0, w: 176, h: 88 }, pad: [16, 64, 24, 64] },
  { id: 'box', bit: BTN.BOX, art: 'button_box', rel: { left: 0, top: 0, w: 88, h: 176 }, pad: [64, 24, 64, 16] },
];
const DPAD_BITS = { UP: BTN.UP, DOWN: BTN.DOWN, LEFT: BTN.LEFT, RIGHT: BTN.RIGHT };
// DPadView.directionForPosition: atan2(x, y) + PI + section/2, 8 sections from UP counter-clockwise
const DIRS = ['UP', 'LEFT_UP', 'LEFT', 'LEFT_DOWN', 'DOWN', 'RIGHT_DOWN', 'RIGHT', 'RIGHT_UP'];

export class TouchControls {
  constructor(root, onChange, onBackgroundTap) {
    this.root = root;
    this.onChange = onChange;
    this.onBackgroundTap = onBackgroundTap;
    this.mode = 'off'; // off | full | touchpad
    this.state = this.emptyState();
    this.pointers = new Map(); // pointerId -> { kind, ... }
    this.root.className = 'touch-controls';
    this.root.addEventListener('pointerdown', (e) => this.down(e));
    this.root.addEventListener('pointermove', (e) => this.move(e));
    this.root.addEventListener('pointerup', (e) => this.up(e));
    this.root.addEventListener('pointercancel', (e) => this.up(e));
    this.root.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('resize', () => this.layout());
  }

  emptyState() {
    return { buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0,
      touches: [{ active: false, x: 0, y: 0 }, { active: false, x: 0, y: 0 }], touchpadClick: false };
  }

  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.releaseAll();
    this.build();
  }

  // ---------------------------------------------------------------- DOM

  build() {
    this.root.replaceChildren();
    this.root.hidden = this.mode === 'off';
    this.els = {};
    if (this.mode === 'off') return;
    const add = (id, html, cls = '') => {
      const el = document.createElement('div');
      el.className = `tc ${cls}`;
      el.dataset.id = id;
      el.innerHTML = html;
      this.root.append(el);
      this.els[id] = el;
      return el;
    };
    if (this.mode === 'touchpad') {
      add('touchpad', `<div class="tc-art idle">${svg('touchpad')}</div><div class="tc-art pressed">${svg('touchpad_pressed')}</div>`, 'tc-touchpad');
    } else {
      for (const b of BUTTONS) add(b.id, `<div class="tc-art idle">${buttonArt(b, false)}</div><div class="tc-art pressed">${buttonArt(b, true)}</div>`, 'tc-button');
      for (const b of FACE) add(b.id, `<div class="tc-art idle">${svg(b.art)}</div><div class="tc-art pressed">${svg(b.art + '_pressed')}</div>`, 'tc-button');
      add('dpad', `<div class="tc-art dpad-idle">${svg('dpad_idle')}</div><div class="tc-art dpad-straight">${svg('dpad_left')}</div><div class="tc-art dpad-diag">${svg('dpad_left_up')}</div>`, 'tc-dpad');
      add('touchpad', `<div class="tc-art idle">${svg('touchpad')}</div><div class="tc-art pressed">${svg('touchpad_pressed')}</div>`, 'tc-touchpad');
      for (const side of ['left', 'right']) {
        add(`stick-${side}`, `<div class="stick-base">${svg('analog_stick_base')}</div><div class="stick-handle">${svg('analog_stick_handle')}</div>`, 'tc-stick');
      }
    }
    this.layout();
  }

  layout() {
    if (this.mode === 'off' || !this.els) return;
    const W = this.root.clientWidth || window.innerWidth, H = this.root.clientHeight || window.innerHeight;
    const place = (el, x, y, w, h) => Object.assign(el.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
    const setPad = (el, [t, r, b, l]) => { for (const a of el.querySelectorAll('.tc-art')) Object.assign(a.style, { inset: `${t}px ${r}px ${b}px ${l}px` }); };
    this.rects = {};
    const rect = (id, x, y, w, h) => { this.rects[id] = { x, y, w, h }; place(this.els[id], x, y, w, h); };

    if (this.mode === 'touchpad') {
      // fragment_touchpad_only: full-size touchpad, 1920:942, centred
      const scale = Math.min(W / TOUCHPAD_W, H / TOUCHPAD_H);
      const w = TOUCHPAD_W * scale, h = TOUCHPAD_H * scale;
      rect('touchpad', (W - w) / 2, (H - h) / 2, w, h);
      setPad(this.els.touchpad, [0, 0, 0, 0]);
      return;
    }

    for (const b of BUTTONS) {
      const { w, h } = b.box;
      const x = b.box.centerX ? (W - w) / 2 : b.box.left !== undefined ? b.box.left : W - b.box.right - w;
      const y = b.box.top !== undefined ? b.box.top : H - b.box.bottom - h;
      rect(b.id, x, y, w, h);
      setPad(this.els[b.id], b.pad);
    }
    // face buttons group: right margin 32, centred vertically with bottom margin 32
    const fx = W - 32 - 176, fy = (H - 32 - 176) / 2;
    for (const b of FACE) {
      rect(b.id, fx + b.rel.left, fy + b.rel.top, b.rel.w, b.rel.h);
      setPad(this.els[b.id], b.pad);
    }
    this.faceRect = { x: fx, y: fy, w: 176, h: 176 };
    // dpad: 160x160, padding 16, left margin 16, centred vertically with bottom margin 16
    const dy = (H - 16 - 160) / 2;
    rect('dpad', 16, dy, 160, 160);
    setPad(this.els.dpad, [16, 16, 16, 16]);
    // touchpad: top 32, width max 300, ratio 1920:942, centred
    const tw = Math.min(300, W), th = tw * TOUCHPAD_H / TOUCHPAD_W;
    rect('touchpad', (W - tw) / 2, 32, tw, th);
    setPad(this.els.touchpad, [0, 0, 0, 0]);
    // Share / Options sit between L1 / R1 and the touchpad; where that gap is too
    // narrow (portrait, very small phones) they go just below the touchpad
    const gap = (W - tw) / 2 - 124 - 4;
    if (gap < 72) {
      const below = gap < 54;
      const w = below ? 72 : gap, y = below ? 32 + th + 4 : 48;
      rect('share', below ? W / 2 - 8 - w : 124, y, w, 48);
      rect('options', below ? W / 2 + 8 : W - 124 - w, y, w, 48);
    }
    // sticks: left half below the dpad, right half below the face buttons (whole region is touchable)
    this.stickRegions = {
      left: { x: 0, y: dy + 160, w: W / 2, h: H - (dy + 160) },
      right: { x: W / 2, y: fy + 176, w: W / 2, h: H - (fy + 176) },
    };
    for (const side of ['left', 'right']) this.els[`stick-${side}`].style.display = 'none';
  }

  // ---------------------------------------------------------------- hit testing

  inside(r, x, y) { return r && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h; }

  hit(x, y) {
    if (this.mode === 'touchpad') return this.inside(this.rects.touchpad, x, y) ? { kind: 'touchpad' } : null;
    // buttons first (closest centre among those containing the point)
    let best = null, bestD = Infinity;
    for (const b of [...BUTTONS, ...FACE]) {
      const r = this.rects[b.id];
      if (!this.inside(r, x, y)) continue;
      const d = (x - (r.x + r.w / 2)) ** 2 + (y - (r.y + r.h / 2)) ** 2;
      if (d < bestD) { bestD = d; best = b; }
    }
    if (best) return { kind: 'button', btn: best };
    if (this.inside(this.rects.dpad, x, y)) return { kind: 'dpad' };
    if (this.inside(this.rects.touchpad, x, y)) return { kind: 'touchpad' };
    for (const side of ['left', 'right']) if (this.inside(this.stickRegions[side], x, y)) return { kind: 'stick', side };
    return null; // ControlsBackgroundView: swallow
  }

  local(e) {
    const r = this.root.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  // ---------------------------------------------------------------- events

  down(e) {
    e.preventDefault();
    const { x, y } = this.local(e);
    const h = this.hit(x, y);
    if (!h) { this.onBackgroundTap?.(); return; }
    this.root.setPointerCapture(e.pointerId);
    const p = { ...h, x0: x, y0: y };
    this.pointers.set(e.pointerId, p);
    if (h.kind === 'button') { this.pressButton(h.btn, true); haptic(); }
    else if (h.kind === 'dpad') { this.updateDpad(p, x, y, true); }
    else if (h.kind === 'stick') { p.cx = x; p.cy = y; this.showStick(h.side, x, y, 0, 0); }
    else if (h.kind === 'touchpad') this.touchStart(p, e, x, y);
    this.emit();
  }

  move(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const { x, y } = this.local(e);
    if (p.kind === 'dpad') this.updateDpad(p, x, y, false);
    else if (p.kind === 'stick') this.updateStick(p, x, y);
    else if (p.kind === 'touchpad') this.touchMove(p, x, y);
    else return;
    this.emit();
  }

  up(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    this.pointers.delete(e.pointerId);
    if (p.kind === 'button') {
      // another finger may still hold the same button
      if (![...this.pointers.values()].some((q) => q.kind === 'button' && q.btn === p.btn)) this.pressButton(p.btn, false);
    } else if (p.kind === 'dpad') this.setDpad(null);
    else if (p.kind === 'stick') this.releaseStick(p.side);
    else if (p.kind === 'touchpad') this.touchEnd(p);
    this.emit();
  }

  releaseAll() {
    for (const p of this.pointers.values()) clearTimeout(p.holdTimer);
    this.pointers.clear();
    clearTimeout(this.clickTimer);
    this.state = this.emptyState();
    this.emit();
  }

  // ---------------------------------------------------------------- buttons

  pressButton(b, on) {
    if (b.bit === 'L2') this.state.l2 = on ? 255 : 0;
    else if (b.bit === 'R2') this.state.r2 = on ? 255 : 0;
    else this.state.buttons = on ? this.state.buttons | b.bit : this.state.buttons & ~b.bit;
    this.els[b.id]?.classList.toggle('pressed', on);
  }

  // ---------------------------------------------------------------- dpad (DPadView)

  updateDpad(p, x, y, isDown) {
    const r = this.rects.dpad;
    const xFrac = 2 * ((x - r.x) / r.w - 0.5), yFrac = 2 * ((y - r.y) / r.h - 0.5);
    if (!isDown && xFrac * xFrac + yFrac * yFrac < DPAD_DEADZONE ** 2 && this.dpad) return; // keep state in deadzone
    const section = (Math.PI * 2) / 8;
    let angle = Math.atan2(xFrac, yFrac) + Math.PI + section * 0.5;
    const idx = Math.floor(angle / section) % 8;
    const dir = DIRS[idx];
    if (dir !== this.dpad) haptic();
    this.setDpad(dir);
  }

  setDpad(dir) {
    this.dpad = dir;
    let bits = 0;
    if (dir) for (const part of dir.split('_')) bits |= DPAD_BITS[part];
    this.state.buttons = (this.state.buttons & ~(BTN.UP | BTN.DOWN | BTN.LEFT | BTN.RIGHT)) | bits;
    const el = this.els.dpad;
    if (!el) return;
    const diag = !!dir && dir.includes('_');
    el.classList.toggle('active', !!dir);
    el.classList.toggle('diag', diag);
    // drawables point left / left-up; rotate like DPadView.onDraw
    const rot = !dir ? 0 : { LEFT: 0, LEFT_UP: 0, UP: 90, RIGHT_UP: 90, RIGHT: 180, RIGHT_DOWN: 180, DOWN: 270, LEFT_DOWN: 270 }[dir];
    for (const a of el.querySelectorAll('.dpad-straight, .dpad-diag')) a.style.transform = `rotate(${rot}deg)`;
  }

  // ---------------------------------------------------------------- analog sticks (AnalogStickView)

  showStick(side, cx, cy, hx, hy) {
    const el = this.els[`stick-${side}`];
    const R = STICK_RADIUS + HANDLE_RADIUS;
    Object.assign(el.style, { display: 'block', left: `${cx - R}px`, top: `${cy - R}px`, width: `${2 * R}px`, height: `${2 * R}px` });
    const handle = el.querySelector('.stick-handle');
    Object.assign(handle.style, {
      left: `${R - HANDLE_RADIUS + hx * STICK_RADIUS}px`, top: `${R - HANDLE_RADIUS + hy * STICK_RADIUS}px`,
      width: `${2 * HANDLE_RADIUS}px`, height: `${2 * HANDLE_RADIUS}px`,
    });
  }

  updateStick(p, x, y) {
    const dx = x - p.cx, dy = y - p.cy;
    const len = Math.hypot(dx, dy);
    let sx = 0, sy = 0, hx = 0, hy = 0;
    if (len > 0) {
      const strength = len > STICK_RADIUS ? 1 : len / STICK_RADIUS;
      const nx = dx / len, ny = dy / len;
      hx = nx * strength; hy = ny * strength;
      const m = Math.abs(nx) > Math.abs(ny) ? Math.abs(nx) : Math.abs(ny);
      sx = (nx / m) * strength; sy = (ny / m) * strength;
    }
    const v = (f) => Math.max(-32768, Math.min(32767, Math.round(f * 32767)));
    if (p.side === 'left') { this.state.lx = v(sx); this.state.ly = v(sy); } else { this.state.rx = v(sx); this.state.ry = v(sy); }
    this.showStick(p.side, p.cx, p.cy, hx, hy);
  }

  releaseStick(side) {
    if (side === 'left') { this.state.lx = 0; this.state.ly = 0; } else { this.state.rx = 0; this.state.ry = 0; }
    this.els[`stick-${side}`].style.display = 'none';
  }

  // ---------------------------------------------------------------- touchpad (TouchpadView)

  touchPos(x, y) {
    const r = this.rects.touchpad;
    const tx = Math.max(0, Math.min(TOUCHPAD_W - 1, Math.floor((TOUCHPAD_W * (x - r.x)) / r.w)));
    const ty = Math.max(0, Math.min(TOUCHPAD_H - 1, Math.floor((TOUCHPAD_H * (y - r.y)) / r.h)));
    // chiaki's PS5 touchpad is 1920x1080; TouchpadView uses 1920x942 and the lib scales: keep ratio
    return { x: tx, y: Math.round((ty * 1079) / (TOUCHPAD_H - 1)) };
  }

  touchStart(p, e, x, y) {
    const slot = this.state.touches.findIndex((t) => !t.active);
    if (slot < 0) { p.kind = 'none'; return; }
    p.slot = slot;
    p.t0 = performance.now();
    p.maxDist = 0;
    this.state.touches[slot] = { active: true, ...this.touchPos(x, y) };
    p.holdTimer = setTimeout(() => {
      if (p.maxDist < PRESS_MAX_MOVE) { p.holding = true; this.setTouchpadClick(true); haptic(); }
    }, HOLD_DELAY_MS);
  }

  touchMove(p, x, y) {
    if (p.slot === undefined) return;
    p.maxDist = Math.max(p.maxDist, Math.hypot(x - p.x0, y - p.y0));
    this.state.touches[p.slot] = { active: true, ...this.touchPos(x, y) };
  }

  touchEnd(p) {
    if (p.slot === undefined) return;
    clearTimeout(p.holdTimer);
    this.state.touches[p.slot] = { active: false, x: 0, y: 0 };
    if (p.holding) { this.setTouchpadClick(false); return; }
    if (p.maxDist < PRESS_MAX_MOVE && performance.now() - p.t0 < HOLD_DELAY_MS) {
      // short press: click for SHORT_BUTTON_PRESS_DURATION_MS
      haptic();
      this.setTouchpadClick(true);
      clearTimeout(this.clickTimer);
      this.clickTimer = setTimeout(() => { this.setTouchpadClick(false); this.emit(); }, SHORT_PRESS_MS);
    }
  }

  setTouchpadClick(on) {
    this.state.touchpadClick = on;
    this.state.buttons = on ? this.state.buttons | BTN.TOUCHPAD : this.state.buttons & ~BTN.TOUCHPAD;
    this.els.touchpad?.classList.toggle('pressed', on);
  }

  emit() { this.onChange?.(this.state); }
}

// A touchscreen phone/tablet (coarse primary pointer with touch points)
export function isTouchDevice() {
  return (navigator.maxTouchPoints || 0) > 0 && matchMedia('(pointer: coarse)').matches;
}
