// Fuzzy Command Palette (Ctrl+Shift+P) and Session/Terminal Switcher (Ctrl+K).

import { el, icon, setChildren } from "./dom.js";
import { fuzzyScore } from "../protocol.js";
import { formatChord } from "../keymap.js";

export class PaletteController {
  constructor(rootContainer) {
    this.rootContainer = rootContainer;
    this.backdropEl = el("div", {
      class: "rr-palette-backdrop",
      hidden: true,
      onClick: (ev) => {
        if (ev.target === this.backdropEl) this.close();
      },
    });
    this.inputEl = el("input", {
      type: "text",
      class: "rr-palette-input",
      placeholder: "Type a command, session, or tab…",
      "aria-label": "Search commands, sessions, and tabs",
      autocomplete: "off",
      spellcheck: "false",
    });
    this.listEl = el("div", {
      class: "rr-palette-list",
      role: "listbox",
      tabindex: "0",
      "aria-label": "Matching commands",
    });
    this.dialogEl = el("div", {
      class: "rr-palette-dialog",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Command Palette",
      tabindex: "-1",
    },
      el("div", { class: "rr-palette-head" }, icon("search", 15), this.inputEl),
      this.listEl,
    );
    this.backdropEl.appendChild(this.dialogEl);
    this.rootContainer.appendChild(this.backdropEl);

    this.allItems = [];
    this.filtered = [];
    this.selectedIdx = 0;
    this.onCloseCallback = null;

    this.resize = new ResizeObserver(() => {
      if (this.isOpen()) this._highlightSelected();
    });
    this.resize.observe(this.listEl);

    this.inputEl.addEventListener("input", () => {
      this.selectedIdx = 0;
      this.listEl.scrollTop = 0;
      this._renderList();
    });

    // Bind keyboard navigation & focus trap on the entire dialog so Tab never traps Escape!
    this.dialogEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        this.close();
      } else if (ev.key === "Tab") {
        ev.preventDefault();
        ev.stopPropagation();
        if (this.filtered.length) {
          this.selectedIdx = (this.selectedIdx + (ev.shiftKey ? -1 : 1) + this.filtered.length) % this.filtered.length;
          this._highlightSelected();
        }
        this.inputEl.focus();
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        ev.stopPropagation();
        if (this.filtered.length) {
          this.selectedIdx = (this.selectedIdx + 1) % this.filtered.length;
          this._highlightSelected();
        }
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        ev.stopPropagation();
        if (this.filtered.length) {
          this.selectedIdx = (this.selectedIdx - 1 + this.filtered.length) % this.filtered.length;
          this._highlightSelected();
        }
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        ev.stopPropagation();
        const chosen = this.filtered[this.selectedIdx];
        if (chosen && !chosen.disabled) {
          this.close();
          chosen.action?.();
        }
      }
    });
  }

  isOpen() {
    return !this.backdropEl.hidden;
  }

  open({ title = "Command Palette", placeholder = "Type a command, session, or tab…", items = [], onClose = null }) {
    this.dialogEl.setAttribute("aria-label", title);
    this.inputEl.placeholder = placeholder;
    this.inputEl.value = "";
    this.allItems = items;
    this.selectedIdx = 0;
    this.onCloseCallback = onClose;
    this.backdropEl.hidden = false;
    this._renderList();
    queueMicrotask(() => this.inputEl.focus());
  }

  close() {
    if (this.backdropEl.hidden) return;
    this.backdropEl.hidden = true;
    const cb = this.onCloseCallback;
    this.onCloseCallback = null;
    cb?.();
  }

  _renderList() {
    const q = this.inputEl.value.trim();
    const scored = [];
    for (const item of this.allItems) {
      const hay = `${item.label} ${item.category || ""} ${item.detail || ""}`;
      const score = fuzzyScore(q, hay);
      if (score !== null) {
        scored.push({ item, score: score + (item.priority || 0) });
      }
    }
    if (q) scored.sort((a, b) => b.score - a.score);
    this.filtered = scored.slice(0, 60).map((s) => s.item);
    this.selectedIdx = Math.min(this.selectedIdx, Math.max(0, this.filtered.length - 1));

    if (!this.filtered.length) {
      setChildren(this.listEl, el("div", { class: "rr-palette-empty", text: "No matching items" }));
      return;
    }

    const rows = this.filtered.map((item, idx) =>
      el("button", {
        type: "button",
        role: "option",
        disabled: item.disabled,
        "aria-disabled": String(Boolean(item.disabled)),
        tabindex: "-1",
        "aria-selected": String(idx === this.selectedIdx),
        class: `rr-palette-row${idx === this.selectedIdx ? " active" : ""}`,
        onPointermove: ev => {
          if (ev.pointerType !== "mouse" || ev.buttons || !(ev.movementX || ev.movementY)) return;
          this.selectedIdx = idx;
          this._highlightSelected();
        },
        onClick: () => {
          this.close();
          item.action?.();
        },
      },
        el("span", { class: "rr-palette-cat", text: item.category || "Action" }),
        el("span", { class: "rr-palette-main" },
          el("span", { class: "rr-palette-lbl", text: item.label }),
          item.detail ? el("span", { class: "rr-palette-det", text: item.detail }) : null,
        ),
        item.shortcut ? el("kbd", { class: "rr-ctx-kbd", text: formatChord(item.shortcut) }) : null,
      ),
    );
    setChildren(this.listEl, ...rows);
  }

  _highlightSelected() {
    const rows = this.listEl.querySelectorAll(".rr-palette-row");
    rows.forEach((row, i) => {
      const active = i === this.selectedIdx;
      row.classList.toggle("active", active);
      row.setAttribute("aria-selected", String(active));
      if (active) row.scrollIntoView({ block: "nearest" });
    });
  }

  dispose() {
    this.resize.disconnect();
    this.backdropEl.remove();
  }
}
