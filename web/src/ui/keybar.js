// Touch accessory. Only the joystick captures pointers. The strip remains a native scroller.
import { el, icon, setChildren } from "./dom.js";

export const KEY_LAYOUT = {
  esc: ["Esc", "Escape", "⎋"], tab: ["Tab", "Tab", "⇥"], "shift-tab": ["⇧Tab", "Tab", "⇧⇥"],
  ctrl: ["Ctrl", "Control modifier", "⌃"], alt: ["Alt", "Option modifier", "⌥"],
  shift: ["Shift", "Shift modifier", "⇧"], "ctrl-c": ["^C", "Interrupt (Ctrl+C)"],
  left: ["←", "ArrowLeft"], down: ["↓", "ArrowDown"], up: ["↑", "ArrowUp"], right: ["→", "ArrowRight"],
  paste: ["Paste", "Paste clipboard"], palette: ["Commands", "Command Palette"],
  home: ["Home", "Home"], end: ["End", "End"], pgup: ["PgUp", "PageUp"], pgdn: ["PgDn", "PageDown"],
  delete: ["Del", "Delete"], return: ["Return", "Enter"], joystick: ["Joystick", "Virtual arrow joystick"],
};
export const CHARACTERS = "|/~-_\x5c`{}[]";
const MODS = ["ctrl", "alt", "shift"];

export function layoutOrder(settings) {
  const custom = Array.isArray(settings.keyOrder) ? settings.keyOrder : [];
  return [...new Set([...custom, ...Object.keys(KEY_LAYOUT)])].filter(id => Object.hasOwn(KEY_LAYOUT, id));
}

export class MobileKeyBar {
  constructor({ getSettings, isSelected, isKeyboardOpen, context, valid, send, paste, palette, toggle, restore, onVisibility }) {
    Object.assign(this, { getSettings, isSelected, isKeyboardOpen, context, valid, send, paste, palette, toggle, restore, onVisibility });
    this.el = el("div", { class: "rr-keybar", role: "group", "aria-label": "Terminal keys", hidden: true });
    this.media = [matchMedia("(pointer: coarse)"), matchMedia("(hover: none)")];
    this.mediaChanged = () => this.syncVisibility();
    for (const mq of this.media) mq.addEventListener("change", this.mediaChanged);
    this.mods = {};
    this.presses = new Map();
    this.suppressClick = new WeakSet();
    this._bindButtons();
    this.configure();
  }

  get coarse() {
    return this.media[0].matches || (this.media[1].matches && navigator.maxTouchPoints > 0);
  }

  hasModifiers() { return MODS.some(id => this.mods[id]); }

  resetModifiers(oneShotOnly = false) {
    for (const id of MODS) {
      if (!oneShotOnly || this.mods[id] === 1) this.mods[id] = 0;
    }
    this._paintMods();
  }

  _paintMods() {
    for (const id of MODS) {
      const btn = this.buttons.get(id);
      if (!btn) continue;
      const state = this.mods[id];
      btn.classList.toggle("is-armed", state === 1);
      btn.classList.toggle("is-locked", state === 2);
      btn.setAttribute("aria-pressed", String(Boolean(state)));
      btn.title = KEY_LAYOUT[id][1] + ["", " armed, tap to lock", " locked, tap to release"][state || 0];
      btn.setAttribute("aria-label", btn.title);
    }
  }

  _haptic() {
    if (this.getSettings().keyBarHaptics) {
      try { navigator.vibrate?.(6); } catch {}
    }
  }

  cancel() {
    for (const p of this.presses.values()) {
      clearTimeout(p.timer);
      this.suppressClick.add(p.btn);
    }
    this.presses.clear();
    clearTimeout(this.press?.timer);
    this.press = null;
    this.joy?.classList.remove("is-active");
    if (this.thumb) this.thumb.style.transform = "";
  }

  _live(press) {
    const tracked = press.btn ? this.presses.get(press.id) : this.press;
    return tracked === press && !this.el.hidden && this.valid(press.origin);
  }

  _repeat(press, key) {
    clearTimeout(press.timer);
    const s = this.getSettings();
    const interval = key === "ArrowLeft" || key === "ArrowRight" ? s.joystickRepeatXMs : s.joystickRepeatYMs;
    const next = () => {
      if (!this._live(press)) return this.cancel();
      press.fired = true;
      this._haptic();
      this.send({ key });
      if (this._live(press)) press.timer = setTimeout(next, Math.min(300, Math.max(25, interval || 80)));
    };
    press.timer = setTimeout(next, Math.min(800, Math.max(120, s.joystickRepeatDelayMs || 280)));
  }

  _activate(btn, origin) {
    if (this.el.hidden || !this.valid(origin)) return;
    const id = btn.dataset.rrKb;
    this._haptic();
    if (origin.fieldAction) return origin.fieldAction();
    if (id === "kb-toggle") return this.toggle();
    if (id === "paste") return this.paste();
    if (id === "palette") return this.palette();
    if (MODS.includes(id)) {
      this.mods[id] = ((this.mods[id] || 0) + 1) % 3;
      this._paintMods();
    } else {
      this.send(this.keys.get(btn));
    }
    if (this.valid(origin)) this.restore(origin);
  }

  _bindButtons() {
    const button = ev => ev.target.closest("button[data-rr-kb]");
    const start = (ev, point, id) => {
      const btn = button(point.target ? point : ev);
      if (!btn || this.press || this.presses.has(id)) return;
      const origin = this.context(btn.dataset.rrKb);
      this.suppressClick.delete(btn);
      const press = { btn, origin, id, x: point.clientX, y: point.clientY };
      this.presses.set(id, press);
      const key = this.keys.get(btn)?.key;
      if (origin && key?.startsWith("Arrow")) this._repeat(press, key);
    };
    const finish = (ev, point, id, up) => {
      const p = this.presses.get(id);
      if (!p) return;
      const moved = !point || Math.hypot(point.clientX - p.x, point.clientY - p.y) > 8;
      if (!moved && !up) return;
      this.suppressClick.add(p.btn);
      const fire = !moved && !p.fired && this._live(p);
      clearTimeout(p.timer);
      this.presses.delete(id);
      if (!moved && ev.cancelable) ev.preventDefault();
      if (fire) this._activate(p.btn, p.origin);
      else if (!moved && p.fired && this.valid(p.origin)) this.restore(p.origin);
    };
    // Cancel the synthetic mouse sequence only after a tap has won over native pan-x.
    this.el.addEventListener("touchstart", ev => {
      // A second finger may already be pressing the next key, or resting
      // outside the strip. Resolve each tap on release after checking travel.
      for (const t of ev.changedTouches) start(ev, t, "t" + t.identifier);
    }, { passive: true });
    for (const type of ["touchmove", "touchend", "touchcancel"]) {
      this.el.addEventListener(type, ev => {
        for (const t of ev.changedTouches) finish(ev, type === "touchcancel" ? null : t, "t" + t.identifier, type === "touchend");
      }, { passive: type !== "touchend" });
    }
    this.el.addEventListener("mousedown", ev => ev.preventDefault());
    this.el.addEventListener("pointerdown", ev => {
      if (ev.button !== 0 || (ev.pointerType === "touch" && "ontouchstart" in window)) return;
      start(ev, ev, ev.pointerId);
    });
    for (const type of ["pointermove", "pointerup", "pointercancel", "pointerout", "lostpointercapture"]) {
      this.el.addEventListener(type, ev => {
        if (type === "pointerout" && button(ev)?.contains(ev.relatedTarget)) return;
        finish(ev, type === "pointerup" || type === "pointermove" ? ev : null, ev.pointerId, type === "pointerup");
      });
    }
    this.el.addEventListener("click", ev => {
      const btn = button(ev);
      if (!btn) return;
      ev.preventDefault();
      // Native keyboard and assistive clicks have no preceding pointer sequence.
      if (!ev.detail || !this.suppressClick.has(btn)) this._activate(btn, this.context(btn.dataset.rrKb));
      this.suppressClick.delete(btn);
    });
  }

  _joystick() {
    this.thumb = el("span", { class: "rr-kb-joy-thumb", "aria-hidden": "true" });
    const joy = this.joy = el("div", {
      class: "rr-kb-joy", "aria-hidden": "true",
      "data-rr-kb": "joystick", title: "Drag to move or hold to repeat",
    }, this.thumb);
    joy.addEventListener("pointerdown", ev => {
      if (this.press || this.presses.size || ev.button !== 0) return;
      const origin = this.context();
      if (!origin) return;
      ev.preventDefault();
      this.press = { origin, id: ev.pointerId, x: ev.clientX, y: ev.clientY, start: performance.now() };
      joy.classList.add("is-active");
      try { joy.setPointerCapture(ev.pointerId); } catch {}
    });
    const move = (ev, up) => {
      const p = this.press;
      if (!p || p.btn || ev.pointerId !== p.id) return;
      if (!this._live(p)) return this.cancel();
      const dx = ev.clientX - p.x, dy = ev.clientY - p.y;
      const dist = Math.hypot(dx, dy);
      const scale = Math.min(1, 11 / dist);
      this.thumb.style.transform = `translate(${dx * scale}px, ${dy * scale}px)`;
      if (dist < (p.dir ? 5 : 9)) {
        p.dir = null;
        clearTimeout(p.timer);
      } else if (!up || (!p.fired && performance.now() - p.start < 220)) {
        // Retain the current axis through a narrow band around the diagonal.
        const horizontal = p.dir === "ArrowLeft" || p.dir === "ArrowRight";
        const xWins = Math.abs(dx) > Math.abs(dy) * (!p.dir ? 1 : horizontal ? 0.75 : 1.33);
        const key = xWins ? (dx > 0 ? "ArrowRight" : "ArrowLeft") : (dy > 0 ? "ArrowDown" : "ArrowUp");
        if (key !== p.dir) {
          p.dir = key;
          p.fired = true;
          this._haptic();
          this.send({ key });
          if (!up && this._live(p)) this._repeat(p, key);
        }
      }
      if (up) {
        this.cancel();
        if (this.valid(p.origin)) this.restore(p.origin);
      }
    };
    joy.addEventListener("pointermove", ev => move(ev, false));
    joy.addEventListener("pointerup", ev => move(ev, true));
    joy.addEventListener("touchend", ev => ev.preventDefault(), { passive: false });
    for (const type of ["lostpointercapture", "pointercancel"]) {
      joy.addEventListener(type, ev => {
        if (this.press?.id === ev.pointerId) this.cancel();
      });
    }
    return joy;
  }

  configure() {
    const s = this.getSettings();
    const signature = JSON.stringify([s.keyOrder, s.hiddenKeys, s.useSymbols, s.characters, s.controlKeys, s.functionKeys, s.customKeys]);
    if (this.signature !== signature) {
      this.signature = signature;
      this.cancel();
      this.keys = new Map();
      this.buttons = new Map();
      const row = el("div", { class: "rr-kb-scroll" });
      const add = (id, label, name, event, cls = "") => {
        const btn = el("button", {
          type: "button", class: "rr-kb-btn " + cls, "aria-label": name, "data-rr-kb": id, text: label,
        });
        this.keys.set(btn, event);
        this.buttons.set(id, btn);
        row.append(btn);
        return btn;
      };
      const hidden = new Set(Array.isArray(s.hiddenKeys) ? s.hiddenKeys : []);
      for (const id of layoutOrder(s)) {
        if (hidden.has(id) || id === "joystick") continue;
        const [label, name, symbol] = KEY_LAYOUT[id];
        const event = id === "ctrl-c" ? { key: "c", ctrlKey: true, shortcut: true } : { key: name, shiftKey: id === "shift-tab" };
        add(id, s.useSymbols && symbol || label, id === "shift-tab" ? "Shift Tab" : name, event, name.startsWith("Arrow") ? "arrow" : "");
      }
      for (const c of new Set(Array.from(String(s.characters ?? CHARACTERS)).slice(0, 48))) {
        add("sym-" + c, c, "Insert " + c, { key: c }, "sym");
      }
      if (s.controlKeys) {
        for (const key of "abcdefghijklmnopqrstuvwxyz") {
          if (key === "c" && !hidden.has("ctrl-c")) continue;
          add("ctrl-" + key, "^" + key.toUpperCase(), "Control " + key, { key, ctrlKey: true, shortcut: true });
        }
      }
      if (s.functionKeys) {
        for (let i = 1; i <= 12; i++) add("f" + i, "F" + i, "F" + i, { key: "F" + i });
      }
      for (const text of String(s.customKeys || "").split("\n").filter(Boolean).slice(0, 24)) {
        if (!/[\x00-\x1f\x7f-\x9f]/.test(text)) add("custom-" + this.keys.size, text, "Insert " + text, { text });
      }
      this.toggleBtn = add("kb-toggle", "⌨", "Toggle keyboard", null, "kb-toggle");
      setChildren(this.toggleBtn, icon("keyboard", 20));
      setChildren(this.el, row, hidden.has("joystick") ? null : this._joystick(), this.toggleBtn);
      this.resetModifiers();
    }
    this.syncVisibility();
  }

  syncVisibility() {
    const mode = this.getSettings().keyBarMode;
    const open = this.isKeyboardOpen();
    const show = this.isSelected() && (mode === "always" || (mode === "auto" && (this.coarse || open)));
    if (!show) {
      this.cancel();
      this.resetModifiers();
    }
    this.el.hidden = !show;
    this.toggleBtn.classList.toggle("is-armed", open);
    this.toggleBtn.setAttribute("aria-pressed", String(open));
    this.toggleBtn.title = open ? "Hide keyboard" : "Show keyboard";
    this.onVisibility(show);
  }

  dispose() {
    this.cancel();
    for (const mq of this.media) mq.removeEventListener("change", this.mediaChanged);
  }
}
