// Accessible right-click & action context menu controller (Tabs, Sessions, Panes).
// Supports viewport clamping, dividers, sub-headers, keyboard arrows/Enter/Escape/Tab, and zero innerHTML.

import { el, icon, setChildren } from "./dom.js";
import { formatChord } from "../keymap.js";

export class ContextMenuController {
  constructor(rootContainer) {
    this.rootContainer = rootContainer;
    this.menuEl = el("div", {
      class: "rr-ctx-menu",
      role: "menu",
      hidden: true,
      tabindex: "-1",
    });
    this.rootContainer.appendChild(this.menuEl);
    this.items = [];
    this.activeIdx = -1;
    this.onCloseCb = null;
    this._returnFocusEl = null;

    this._boundDocDown = (ev) => {
      if (!this.menuEl.hidden && !this.menuEl.contains(ev.target)) {
        this.close();
      }
    };
    this._boundKeyDown = (ev) => {
      if (this.menuEl.hidden) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        this.close(true);
      } else if (ev.key === "Tab") {
        ev.preventDefault();
        ev.stopPropagation();
        this.close(true);
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        ev.stopPropagation();
        this._move(1);
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        ev.stopPropagation();
        this._move(-1);
      } else if (ev.key === "Home") {
        ev.preventDefault();
        ev.stopPropagation();
        this._focusIndex(0);
      } else if (ev.key === "End") {
        ev.preventDefault();
        ev.stopPropagation();
        const btns = this._enabledButtons();
        if (btns.length) this._focusIndex(btns.length - 1);
      } else if (ev.key === "Enter" || ev.key === " ") {
        const btn = this._enabledButtons()[this.activeIdx];
        if (btn) {
          ev.preventDefault();
          ev.stopPropagation();
          btn.click();
        }
      }
    };
    document.addEventListener("mousedown", this._boundDocDown, true);
    document.addEventListener("keydown", this._boundKeyDown, true);
  }

  isOpen() {
    return !this.menuEl.hidden;
  }

  open({ x, y, items, ariaLabel = "Context menu", onClose = null }) {
    const filtered = (items || []).filter(Boolean);
    if (!filtered.length) return;
    this._returnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.onCloseCb = onClose;
    this.items = filtered;
    this.activeIdx = -1;
    this.menuEl.setAttribute("aria-label", ariaLabel);

    const nodes = [];
    for (const item of filtered) {
      if (item.divider) {
        nodes.push(el("div", { class: "rr-ctx-divider", role: "separator" }));
        continue;
      }
      if (item.heading) {
        nodes.push(el("div", { class: "rr-ctx-heading", text: item.heading }));
        continue;
      }
      const btn = el("button", {
        type: "button",
        role: "menuitem",
        class: `rr-ctx-item${item.danger ? " danger" : ""}`,
        disabled: Boolean(item.disabled),
        "data-ctx-action": item.id || "",
        onMouseEnter: () => {
          const idx = this._enabledButtons().indexOf(btn);
          if (idx >= 0) this.activeIdx = idx;
        },
        onClick: (ev) => {
          ev.stopPropagation();
          this.close(false);
          item.action?.();
        },
      },
        item.icon ? icon(item.icon, 13) : el("span", { class: "rr-ctx-ico-pad" }),
        el("span", { class: "rr-ctx-label", text: item.label }),
        item.shortcut ? el("kbd", { class: "rr-ctx-kbd", text: formatChord(item.shortcut) }) : null,
      );
      nodes.push(btn);
    }

    setChildren(this.menuEl, ...nodes);
    this.menuEl.hidden = false;
    this.menuEl.style.left = "0px";
    this.menuEl.style.top = "0px";

    const hostRect = this.rootContainer.getBoundingClientRect();
    const menuRect = this.menuEl.getBoundingClientRect();
    const relX = x - hostRect.left;
    const relY = y - hostRect.top;
    const clampedX = Math.max(6, Math.min(relX, hostRect.width - menuRect.width - 8));
    const clampedY = Math.max(6, Math.min(relY, hostRect.height - menuRect.height - 8));
    this.menuEl.style.left = `${Math.round(clampedX)}px`;
    this.menuEl.style.top = `${Math.round(clampedY)}px`;
    this._move(1);
  }

  _enabledButtons() {
    return Array.from(this.menuEl.querySelectorAll(".rr-ctx-item:not(:disabled)"));
  }

  _focusIndex(idx) {
    const btns = this._enabledButtons();
    if (!btns.length) return;
    this.activeIdx = ((idx % btns.length) + btns.length) % btns.length;
    btns[this.activeIdx].focus();
  }

  _move(dir) {
    const btns = this._enabledButtons();
    if (!btns.length) return;
    this.activeIdx = (this.activeIdx + dir + btns.length) % btns.length;
    btns[this.activeIdx].focus();
  }

  close(restoreFocus = false) {
    if (this.menuEl.hidden) return;
    this.menuEl.hidden = true;
    this.menuEl.textContent = "";
    this.activeIdx = -1;
    const cb = this.onCloseCb;
    this.onCloseCb = null;
    const prev = this._returnFocusEl;
    this._returnFocusEl = null;
    if (restoreFocus) {
      if (cb) cb();
      else if (prev && prev.isConnected) prev.focus({ preventScroll: true });
    }
  }

  dispose() {
    document.removeEventListener("mousedown", this._boundDocDown, true);
    document.removeEventListener("keydown", this._boundKeyDown, true);
    this.menuEl.remove();
  }
}
