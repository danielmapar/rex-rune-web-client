import { terminalAppearance, interfaceSettings } from "./appearance.js";
// Accessible Modal Suite: Settings (Interface / Terminal / Shortcuts / Notifications / About),
// Listening Ports, Program Resume, Remote Directory Browser, Rename, Paste Confirm, and Close Confirm.

import { CLIENT_VERSION, DeploymentLayoutChanged, deployedVersion, isUpgrade } from "../updates.js";
import { KEY_LAYOUT, CHARACTERS, layoutOrder } from "./keybar.js";
import { el, icon, setChildren } from "./dom.js";
import { REX_THEMES, parseGhosttyTheme } from "../themes.js";
import { DEFAULT_SHORTCUTS, eventToChord, formatChord } from "../keymap.js";
import { containsControlChars, sanitizeDisplayText, shellQuoteArg } from "../protocol.js";

const FOCUSABLE_SEL = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

let nextFieldId = 1;

export class ModalController {
  constructor(rootContainer, onOpen) {
    this.onOpen = onOpen;
    this.rootContainer = rootContainer;
    this.backdropEl = el("div", {
      class: "rr-modal-backdrop",
      hidden: true,
      onClick: (ev) => {
        if (ev.target === this.backdropEl) this.close();
      },
    });
    this.boxEl = el("div", {
      class: "rr-modal",
      role: "dialog",
      "aria-modal": "true",
      tabindex: "-1",
    });
    this.backdropEl.appendChild(this.boxEl);
    this.rootContainer.appendChild(this.backdropEl);
    this.onCloseCb = null;
    this._recorderCleanup = null;

    this._boundKey = (ev) => {
      if (this.backdropEl.hidden) return;
      if (this.interrupted && (ev.key === " " || ev.key === "Enter")) {
        ev.preventDefault();
        ev.stopPropagation();
      } else if (ev.key === "Escape") {
        // If a shortcut recorder is active, its capture listener handles Escape.
        if (this._recorderCleanup) return;
        ev.preventDefault();
        ev.stopPropagation();
        this.close();
      } else if (ev.key === "Tab") {
        this._trapTab(ev);
      }
    };
    document.addEventListener("keydown", this._boundKey);
  }

  _trapTab(ev) {
    const focusables = Array.from(this.boxEl.querySelectorAll(FOCUSABLE_SEL))
      .filter((node) => node.offsetParent !== null);
    if (!focusables.length) {
      ev.preventDefault();
      this.boxEl.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey) {
      if (document.activeElement === first || !this.boxEl.contains(document.activeElement)) {
        ev.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !this.boxEl.contains(document.activeElement)) {
      ev.preventDefault();
      first.focus();
    }
  }

  _clearRecorder() {
    if (this._recorderCleanup) {
      const fn = this._recorderCleanup;
      this._recorderCleanup = null;
      fn();
    }
  }

  isOpen() {
    return !this.backdropEl.hidden;
  }

  close() {
    this._clearRecorder();
    if (this.backdropEl.hidden) return;
    this.backdropEl.hidden = true;
    this.boxEl.textContent = "";
    const cb = this.onCloseCb;
    this.onCloseCb = null;
    cb?.();
  }

  _show(title, bodyNodes, footerNodes = [], { wide = false, onClose = null, initialFocusEl = null } = {}) {
    this._clearRecorder();
    this.interrupted = initialFocusEl === this.boxEl;
    this.onOpen?.();
    this.onCloseCb = onClose;
    this.boxEl.className = `rr-modal${wide ? " wide" : ""}`;
    this.boxEl.setAttribute("aria-label", title);
    const closeBtn = el("button", {
      type: "button",
      class: "rr-icon-btn sm",
      "aria-label": "Close modal",
      onClick: () => this.close(),
    }, icon("close", 14));
    setChildren(
      this.boxEl,
      el("div", { class: "rr-modal-head" },
        el("h2", { class: "rr-modal-title", text: title }),
        closeBtn,
      ),
      el("div", { class: "rr-modal-body" }, ...bodyNodes),
      footerNodes.length ? el("div", { class: "rr-modal-foot" }, ...footerNodes) : null,
    );
    this.backdropEl.hidden = false;
    queueMicrotask(() => {
      if (initialFocusEl && initialFocusEl.isConnected) {
        initialFocusEl.focus();
      } else {
        const first = this.boxEl.querySelector(FOCUSABLE_SEL) || closeBtn;
        first.focus();
      }
    });
  }

  openManualPaste({ onSubmit, onClose }) {
    const input = el("textarea", {
      class: "rr-input", rows: "4", "aria-label": "Text to paste", placeholder: "Paste text here",
      autocomplete: "off", autocorrect: "off", autocapitalize: "off", spellcheck: "false",
    });
    this._show("Paste from clipboard", [input], [
      el("button", { type: "button", class: "rr-btn", text: "Cancel", onClick: () => this.close() }),
      el("button", { type: "button", class: "rr-btn primary", text: "Paste", onClick: () => {
        const text = input.value;
        this.close();
        if (text) onSubmit(text);
      } }),
    ], { onClose, initialFocusEl: input });
  }

  openTextPrompt({ title, label, value = "", placeholder = "", confirmLabel = "Save", onSubmit, onClose }) {
    const id = `rr-prompt-${nextFieldId++}`;
    const input = el("input", {
      id,
      type: "text",
      class: "rr-input",
      value,
      placeholder,
      "aria-label": label || title,
    });
    const submit = () => {
      const next = input.value.trim();
      this.close();
      onSubmit?.(next);
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        submit();
      }
    });
    this._show(
      title,
      [
        label ? el("label", { class: "rr-field-lbl", for: id, text: label }) : null,
        input,
      ],
      [
        el("button", { type: "button", class: "rr-btn", text: "Cancel", onClick: () => this.close() }),
        el("button", { type: "button", class: "rr-btn primary", text: confirmLabel, onClick: submit }),
      ],
      { onClose, initialFocusEl: input },
    );
    queueMicrotask(() => {
      input.select();
    });
  }

  // Focus the dialog itself. A space or Enter in the dropped command
  // must not activate a button and send the rest to the shell.
  openInterrupted(onClose) {
    this._show("Input interrupted",
      [el("p", { class: "rr-modal-copy", text: "Input discarded. Check the terminal before typing again. Press Escape to return." })],
      [el("button", { type: "button", class: "rr-btn primary", text: "Review terminal", onClick: () => this.close() })],
      { initialFocusEl: this.boxEl, onClose });
  }

  openConfirm({ title, message, cancelLabel = "Keep running", confirmLabel = "Close", danger = true, onConfirm, onClose }) {
    const cancelBtn = el("button", { type: "button", class: "rr-btn", text: cancelLabel, onClick: () => this.close() });
    const confirmBtn = el("button", {
      type: "button",
      class: `rr-btn ${danger ? "danger" : "primary"}`,
      text: confirmLabel,
      onClick: () => {
        this.close();
        onConfirm?.();
      },
    });
    this._show(
      title,
      [el("p", { class: "rr-modal-copy", text: message })],
      [cancelBtn, confirmBtn],
      { onClose, initialFocusEl: cancelBtn },
    );
  }

  openPorts({ blockLabel, ports, processes = [], status = "ok", truncated = false, onClose }) {
    // Authentic Rex 1.0.1 rev-31 `ports` places `processes[]` at the top level, joined by `pid`.
    // Label priority per Rex API schema: `script`, then `argv0`, then `name`.
    const procByPid = new Map();
    if (Array.isArray(processes)) {
      for (const pr of processes) {
        if (pr && typeof pr.pid === "number") procByPid.set(pr.pid, pr);
      }
    }
    const formatProc = (pr, fallbackPid) => {
      const label = sanitizeDisplayText(pr?.script || pr?.argv0 || pr?.name || pr?.command || pr?.process, "unknown");
      const pid = pr?.pid ?? fallbackPid;
      return pid ? `${label} (${pid})` : label;
    };
    const notices = [];
    if (status === "unsupported") {
      notices.push(el("p", { class: "rr-modal-copy", text: "Port scanning is not supported by this Rex server." }));
    } else if (status && status !== "ok") {
      notices.push(el("p", { class: "rr-muted-sm", text: "Partial port list: some processes could not be inspected." }));
    }
    if (truncated) {
      notices.push(el("p", { class: "rr-muted-sm", text: "Port list truncated by server." }));
    }
    const rows = Array.isArray(ports) && ports.length
      ? el("table", { class: "rr-table" },
          el("thead", null, el("tr", null,
            el("th", { text: "Port" }),
            el("th", { text: "Proto" }),
            el("th", { text: "Address" }),
            el("th", { text: "Process" }),
          )),
          el("tbody", null, ...ports.map((p) => {
            const proto = sanitizeDisplayText(String(p.protocol || p.proto || "tcp"));
            let procText = "";
            if (typeof p.pid === "number" && procByPid.has(p.pid)) {
              procText = formatProc(procByPid.get(p.pid), p.pid);
            } else if (Array.isArray(p.processes) && p.processes.length) {
              procText = p.processes.map((pr) => formatProc(pr, p.pid)).join(", ");
            } else {
              procText = `${sanitizeDisplayText(p.process || "unknown")}${p.pid ? ` (${p.pid})` : ""}`;
            }
            return el("tr", null,
              el("td", { class: "rr-mono", text: sanitizeDisplayText(String(p.port ?? "")) }),
              el("td", { text: proto }),
              el("td", { class: "rr-mono", text: sanitizeDisplayText(String(p.address || "127.0.0.1")) }),
              el("td", { text: procText }),
            );
          })),
        )
      : (status === "unsupported" ? null : el("p", { class: "rr-modal-copy", text: "No listening ports reported in this pane." }));

    const closeBtn = el("button", { type: "button", class: "rr-btn primary", text: "Close", onClick: () => this.close() });
    this._show(
      `Listening Ports · ${sanitizeDisplayText(blockLabel, "pane")}`,
      [...notices, rows].filter(Boolean),
      [closeBtn],
      { wide: true, onClose, initialFocusEl: closeBtn },
    );
  }

  openResumeRecords({ blockLabel, records, onRunCommand, onClose }) {
    const list = Array.isArray(records) && records.length
      ? el("div", { class: "rr-list" }, ...records.map((rec) => {
          const rawArgs = Array.isArray(rec.command) ? rec.command.map(String) : null;
          const unsafeChars = rawArgs
            ? rawArgs.some(containsControlChars)
            : containsControlChars(typeof rec.command === "string" ? rec.command : String(rec.program || ""));
          const cmdToType = rawArgs
            ? rawArgs.map(shellQuoteArg).join(" ")
            : (typeof rec.command === "string" ? rec.command : String(rec.program || ""));
          const displayCmd = sanitizeDisplayText(cmdToType, "(program)");
          const displayCwd = sanitizeDisplayText(rec.cwd || "");
          // Rex 1.0.1 rev-31 omits `trusted` on untrusted records; anything other than `trusted === true` is untrusted!
          const isUntrusted = rec.trusted !== true;
          const reason = rec.untrusted_reason === "program_not_found" ? "Rex could not find the program" :
            rec.untrusted_reason === "program_in_dir" ? "Rex found only a different file in the working directory" :
            sanitizeDisplayText(rec.untrusted_reason || "");
          return el("div", { class: "rr-list-row" },
            el("div", { class: "rr-list-main" },
              el("div", { class: "rr-row-gap" },
                el("span", { class: "rr-mono", text: displayCmd }),
                isUntrusted
                  ? el("span", {
                      class: "rr-badge untrusted",
                      title: reason || "Untrusted resume record",
                      text: `Untrusted${reason ? ` (${reason})` : ""}`,
                    })
                  : null,
                unsafeChars ? el("span", { class: "rr-badge danger", text: "Blocked (control chars)" }) : null,
              ),
              displayCwd ? el("div", { class: "rr-muted-sm", text: displayCwd }) : null,
            ),
            cmdToType && !unsafeChars ? el("button", {
              type: "button",
              class: "rr-btn sm",
              text: isUntrusted ? "Type (untrusted)" : "Type",
              onClick: () => {
                this.close();
                onRunCommand?.(cmdToType);
              },
            }) : null,
          );
        }))
      : el("p", { class: "rr-modal-copy", text: "No program resume records available for this pane." });

    const closeBtn = el("button", { type: "button", class: "rr-btn primary", text: "Close", onClick: () => this.close() });
    this._show(
      `Program Resume · ${sanitizeDisplayText(blockLabel, "pane")}`,
      [list],
      [closeBtn],
      { wide: true, onClose, initialFocusEl: closeBtn },
    );
  }

  openDirectoryPicker({ initialPath, listDirFn, mode = "insert", onPick, onClose }) {
    let currentPath = sanitizeDisplayText(initialPath, "/");
    let loadSeq = 0;
    const inputId = `rr-dir-path-${nextFieldId++}`;
    const pathInput = el("input", {
      id: inputId,
      type: "text",
      class: "rr-input rr-mono",
      value: currentPath,
      "aria-label": "Remote directory path",
    });
    const listWrap = el("div", { class: "rr-list rr-dir-list" });
    const statusEl = el("div", { class: "rr-muted-sm", text: "" });
    let dirOk = false;
    const pickCurrentBtn = el("button", {
      type: "button",
      class: "rr-btn primary",
      disabled: true,
      text: mode === "cd" ? "cd to current folder" : "Insert current folder",
      onClick: () => {
        if (!dirOk || containsControlChars(currentPath)) return;
        this.close();
        onPick?.(currentPath, true);
      },
    });

    const load = async (dirPath) => {
      const seq = ++loadSeq;
      const reqPath = String(dirPath || "/");
      dirOk = false;
      pickCurrentBtn.disabled = true;
      currentPath = reqPath;
      pathInput.value = sanitizeDisplayText(reqPath, "/");
      statusEl.textContent = "Loading…";
      try {
        const res = await listDirFn(reqPath);
        if (seq !== loadSeq || !this.isOpen()) return;
        const status = typeof res?.status === "string" && res.status ? res.status : "invalid_response";
        if (status !== "ok") {
          statusEl.textContent = `Directory status: ${sanitizeDisplayText(status)}`;
          setChildren(listWrap, el("p", { class: "rr-modal-copy", text: `Cannot open "${sanitizeDisplayText(reqPath)}": ${sanitizeDisplayText(status)}` }));
          return;
        }
        const rawResolved = typeof res?.path === "string" && res.path ? res.path : reqPath;
        if (containsControlChars(rawResolved)) {
          statusEl.textContent = "Refused path containing unsafe control characters";
          setChildren(listWrap, el("p", { class: "rr-modal-copy", text: statusEl.textContent }));
          return;
        }
        dirOk = true;
        pickCurrentBtn.disabled = false;
        currentPath = rawResolved;
        pathInput.value = rawResolved;
        const entries = Array.isArray(res?.entries) ? res.entries : [];
        statusEl.textContent = `${entries.length} entries${res?.truncated ? " (truncated)" : ""}`;
        const rows = [];
        if (currentPath !== "/") {
          const parent = currentPath.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/";
          rows.push(el("button", {
            type: "button",
            class: "rr-list-btn",
            onClick: () => load(parent),
          }, icon("folder", 13), el("span", { text: ".." })));
        }
        for (const ent of entries) {
          const rawName = typeof ent?.name === "string" ? ent.name : "";
          if (!rawName) continue;
          // Validate raw name BEFORE display sanitization so control/BiDi chars can NEVER silently remap to a different filename!
          const unsafeName = containsControlChars(rawName) || rawName.includes("/");
          const displayName = sanitizeDisplayText(rawName, "(unnamed)");
          // Rex 1.0.1 list_dir omits `file` for directories and sets `file: true` for regular files.
          const isDir = ent.is_dir !== undefined ? Boolean(ent.is_dir) : !ent.file;
          const full = `${currentPath.replace(/\/+$/, "")}/${rawName}`;
          const canSelect = !unsafeName && (mode !== "cd" || isDir);
          rows.push(el("div", { class: "rr-list-row" },
            el("button", {
              type: "button",
              class: "rr-list-btn",
              disabled: !canSelect,
              onClick: () => {
                if (!canSelect) return;
                if (isDir) load(full);
                else {
                  this.close();
                  onPick?.(full, false);
                }
              },
            },
              icon(isDir ? "folder" : "terminal", 13),
              el("span", { class: "rr-mono", text: isDir ? `${displayName}/` : displayName }),
              unsafeName ? el("span", { class: "rr-badge danger", text: "Unsafe name" }) : null,
            ),
            el("button", {
              type: "button",
              class: "rr-btn sm",
              disabled: !canSelect,
              text: mode === "cd" ? "Go here" : "Insert",
              onClick: () => {
                if (!canSelect) return;
                this.close();
                onPick?.(full, isDir);
              },
            }),
          ));
        }
        setChildren(listWrap, ...rows);
      } catch (err) {
        if (seq !== loadSeq || !this.isOpen()) return;
        dirOk = false;
        pickCurrentBtn.disabled = true;
        statusEl.textContent = `Unable to list directory: ${err.message}`;
        setChildren(listWrap, el("p", { class: "rr-modal-copy", text: statusEl.textContent }));
      }
    };

    pathInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        load(pathInput.value.trim());
      }
    });

    this._show(
      mode === "cd" ? "Go to Directory…" : "Insert Remote Path…",
      [
        el("div", { class: "rr-row-gap" },
          pathInput,
          el("button", { type: "button", class: "rr-btn", text: "Open", onClick: () => load(pathInput.value.trim()) }),
        ),
        statusEl,
        listWrap,
      ],
      [
        el("button", { type: "button", class: "rr-btn", text: "Cancel", onClick: () => this.close() }),
        pickCurrentBtn,
      ],
      { wide: true, onClose, initialFocusEl: pathInput },
    );
    load(currentPath);
  }

  openSettings({ getSettings, settings, serverInfo, manifestUrl, config, getCustomThemes, customThemes, onUpdate, onAddCustomTheme, onClose }) {
    const readSettings = typeof getSettings === "function" ? getSettings : () => settings;
    const readCustomThemes = typeof getCustomThemes === "function" ? getCustomThemes : () => (customThemes || []);
    let tab = "interface";
    const bodyHost = el("div", { class: "rr-settings-body", role: "tabpanel", tabindex: "0" });
    const navHost = el("div", { class: "rr-settings-nav", role: "tablist", "aria-label": "Settings categories" });
    const tabs = [
      ["interface", "Interface"],
      ["terminal", "Terminal"],
      ["keyboard", "Keyboard"],
      ["shortcuts", "Shortcuts"],
      ["notifications", "Notifications"],
      ["updates", "Updates"],
      ["about", "About"],
    ];

    const search = el("input", {
      type: "search", class: "rr-input rr-settings-search", placeholder: "Find a setting…",
      "aria-label": "Find a setting", autocomplete: "off",
    });
    const results = el("div", { class: "rr-settings-results", hidden: true });
    const clearSearch = () => {
      search.value = "";
      results.hidden = true;
      results.textContent = "";
    };
    const renderTab = () => {
      this._clearRecorder();
      clearSearch();
      bodyHost.scrollTop = 0;
      setChildren(navHost, ...tabs.map(([id, lbl]) => el("button", {
        type: "button",
        role: "tab",
        id: `rr-stab-${id}`,
        "aria-selected": String(tab === id),
        class: `rr-settings-tab${tab === id ? " active" : ""}`,
        text: lbl,
        onClick: () => {
          tab = id;
          renderTab();
        },
      })));
      bodyHost.setAttribute("aria-labelledby", `rr-stab-${tab}`);

      renderControls(tab, bodyHost);
    };

    const renderControls = (tab, bodyHost) => {
      const s = readSettings();
      const extraThemes = readCustomThemes();
      if (tab === "interface") {
        const allThemes = [...REX_THEMES, ...extraThemes];
        const themeId = `rr-f-theme-${nextFieldId++}`;
        const themeSelect = el("select", {
          id: themeId,
          class: "rr-select",
          "aria-label": "Theme",
          onChange: (ev) => onUpdate({ themeId: ev.target.value }),
        }, ...allThemes.map((t) => el("option", {
          value: t.id,
          selected: t.id === s.themeId,
          text: `${t.name} (${t.dark ? "Dark" : "Light"})`,
        })));

        const densityId = `rr-f-density-${nextFieldId++}`;
        const densitySelect = el("select", {
          id: densityId,
          class: "rr-select",
          "aria-label": "Pane density",
          onChange: (ev) => onUpdate({ density: ev.target.value }),
        },
          el("option", { value: "comfortable", selected: s.density === "comfortable", text: "Comfortable" }),
          el("option", { value: "compact", selected: s.density === "compact", text: "Compact" }),
        );

        const outlineId = "rr-f-outline-" + nextFieldId++;
        const headersId = `rr-f-headers-${nextFieldId++}`;
        const headersSelect = el("select", {
          id: headersId,
          class: "rr-select",
          "aria-label": "Pane headers visibility",
          onChange: (ev) => onUpdate({ paneHeaders: ev.target.value }),
        },
          el("option", { value: "density", selected: s.paneHeaders === "density", text: "Follow density (default)" }),
          el("option", { value: "always", selected: s.paneHeaders === "always", text: "Always" }),
          el("option", { value: "hover", selected: s.paneHeaders === "hover", text: "On hover" }),
          el("option", { value: "never", selected: s.paneHeaders === "never", text: "Never" }),
        );

        const tabNumId = `rr-f-tabnum-${nextFieldId++}`;
        const confirmCloseId = `rr-f-confclose-${nextFieldId++}`;

        const zoomId = `rr-f-zoom-${nextFieldId++}`;
        const zoomDesc = el("div", { class: "rr-muted-sm", text: `${Math.round((s.uiScale || 1) * 100)}%` });
        const zoomRange = el("input", {
          id: zoomId,
          type: "range",
          min: "0.7",
          max: "1.5",
          step: "0.1",
          value: String(s.uiScale || 1),
          "aria-label": "UI Zoom",
          onInput: (ev) => {
            const val = Number(ev.target.value);
            zoomDesc.textContent = `${Math.round(val * 100)}%`;
            onUpdate({ uiScale: val });
          },
        });

        const importId = `rr-f-ghostty-${nextFieldId++}`;
        const importArea = el("textarea", {
          id: importId,
          class: "rr-textarea rr-mono",
          rows: "3",
          "aria-label": "Import Ghostty theme lines",
          placeholder: "Paste Ghostty theme lines (e.g. background = #10151c, palette = 0=#...)",
        });

        setChildren(bodyHost,
          this._settingRow("Theme", "Rex Rune built-in palettes (Midnight default)", themeSelect, themeId),
          this._settingRow("Pane Density", "Comfortable cards or Compact 1px splits", densitySelect, densityId),
          this._settingRow("Pane Headers", "Show pane title & quick Split/Zoom/Close controls", headersSelect, headersId),
          this._settingRow("Active Pane Outline", "Highlight the pane receiving keyboard input",
            this._checkbox(outlineId, "Active pane outline", s.activePaneOutline !== false, v => onUpdate({ activePaneOutline: v })), outlineId),
          this._settingRow("Show Tab Numbers", "Display 1..9 shortcut badges on tabs", this._checkbox(tabNumId, "Show tab numbers", s.showTabNumbers, (v) => onUpdate({ showTabNumbers: v })), tabNumId),
          ...interfaceSettings(this, confirmCloseId, s, onUpdate, serverInfo?.apiRevision),
          this._settingRow("Confirm Close", "Ask before closing panes/tabs (defaults to Keep running)", this._checkbox(confirmCloseId, "Confirm close", s.confirmClose, (v) => onUpdate({ confirmClose: v })), confirmCloseId),
          this._settingRow("UI Zoom", zoomDesc, zoomRange, zoomId),
          el("div", { class: "rr-setting-block" },
            el("label", { class: "rr-field-lbl", for: importId, text: "Import Ghostty Theme" }),
            importArea,
            el("button", {
              type: "button",
              class: "rr-btn sm",
              text: "Import Theme",
              onClick: () => {
                if (!importArea.value.trim()) return;
                const parsed = parseGhosttyTheme(importArea.value, `Custom ${extraThemes.length + 1}`);
                onAddCustomTheme?.(parsed);
                onUpdate({ themeId: parsed.id });
                importArea.value = "";
                renderTab();
              },
            }),
          ),
        );
      } else if (tab === "terminal") {
        const rendId = `rr-f-rend-${nextFieldId++}`;
        const familyId = "rr-f-family-" + nextFieldId++;
        const fontId = `rr-f-font-${nextFieldId++}`;
        const fontDesc = el("div", { class: "rr-muted-sm", text: `${s.fontSize}px` });
        const padId = `rr-f-pad-${nextFieldId++}`;
        const padDesc = el("div", { class: "rr-muted-sm", text: `${s.padding}px` });
        const sbId = `rr-f-sb-${nextFieldId++}`;
        const copySelId = `rr-f-copysel-${nextFieldId++}`;
        const confPasteId = `rr-f-confpaste-${nextFieldId++}`;

        setChildren(bodyHost,
          this._settingRow("Rendering Engine", "Rust WASM SIMD128 + Zero-Copy WebGL2 (fastest) or Canvas2D", el("select", {
            id: rendId,
            class: "rr-select",
            "aria-label": "Rendering engine",
            onChange: (ev) => onUpdate({ renderer: ev.target.value }),
          },
            el("option", { value: "auto", selected: s.renderer === "auto", text: "Automatic" }),
            el("option", { value: "webgl2", selected: s.renderer === "webgl2", text: "Rust WASM + WebGL2" }),
            el("option", { value: "canvas2d", selected: s.renderer === "canvas2d", text: "Rust WASM + Canvas2D Fallback" }),
          ), rendId),
          ...terminalAppearance(this, familyId, s, onUpdate),
          this._settingRow("Font Size", fontDesc, el("input", {
            id: fontId,
            type: "range",
            min: "10",
            max: "24",
            step: "0.5",
            value: String(s.fontSize),
            "aria-label": "Terminal font size",
            onInput: (ev) => {
              const val = Number(ev.target.value);
              fontDesc.textContent = `${val}px`;
              onUpdate({ fontSize: val });
            },
          }), fontId),
          this._settingRow("Pane Padding", padDesc, el("input", {
            id: padId,
            type: "range",
            min: "0",
            max: "24",
            step: "2",
            value: String(s.padding),
            "aria-label": "Pane padding",
            onInput: (ev) => {
              const val = Number(ev.target.value);
              padDesc.textContent = `${val}px`;
              onUpdate({ padding: val });
            },
          }), padId),
          this._settingRow("Scrollback Lines", "Lines kept per pane in zero-alloc ring buffer", el("select", {
            id: sbId,
            class: "rr-select",
            "aria-label": "Scrollback lines",
            onChange: (ev) => onUpdate({ scrollback: Number(ev.target.value) }),
          }, ...[5000, 20000, 50000, 100000].map((n) => el("option", {
            value: String(n),
            selected: s.scrollback === n,
            text: `${(n / 1000).toFixed(0)}k lines`,
          }))), sbId),
          this._settingRow("Copy on Selection", "Automatically copy selected text to clipboard", this._checkbox(copySelId, "Copy on selection", s.copyOnSelect, (v) => onUpdate({ copyOnSelect: v })), copySelId),
          this._settingRow("Confirm Multiline Paste", "Prompt before pasting multiline or >2 KiB text", this._checkbox(confPasteId, "Confirm multiline paste", s.confirmPaste, (v) => onUpdate({ confirmPaste: v })), confPasteId),
        );
      } else if (tab === "keyboard") {
        this._keyboardSettings(bodyHost, s, onUpdate);
      } else if (tab === "shortcuts") {
        const rows = DEFAULT_SHORTCUTS.map((sc) => {
          const eff = Object.prototype.hasOwnProperty.call(s.shortcuts || {}, sc.id)
            ? s.shortcuts[sc.id]
            : sc.keys;
          const btn = el("button", {
            type: "button",
            class: "rr-btn sm rr-mono",
            "aria-label": `Record shortcut for ${sc.label}`,
            text: eff ? formatChord(eff) : "(unbound)",
            onClick: () => {
              this._clearRecorder();
              btn.textContent = "Press keys…";
              const onKey = (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                if (ev.key === "Escape") {
                  this._clearRecorder();
                  renderTab();
                  return;
                }
                const chord = eventToChord(ev);
                if (!chord) return;
                this._clearRecorder();
                const latest = readSettings();
                onUpdate({ shortcuts: { ...(latest.shortcuts || {}), [sc.id]: chord } });
                renderTab();
              };
              window.addEventListener("keydown", onKey, true);
              this._recorderCleanup = () => window.removeEventListener("keydown", onKey, true);
            },
          });
          return el("div", { class: "rr-setting-row" },
            el("div", null,
              el("div", { class: "rr-setting-lbl", text: sc.label }),
              el("div", { class: "rr-muted-sm", text: sc.category }),
            ),
            btn,
          );
        });
        const sources = config.sources();
        const sharingId = "rr-share-" + nextFieldId++;
        const sharing = config.slot.options.localTargetId ? this._settingRow("Use this computer’s Rex config in every session",
          "Local bindings take priority when connected.", this._checkbox(sharingId, "Use this computer’s Rex config in every session",
            s.shareConfig !== false, shareConfig => { onUpdate({ shareConfig }); renderTab(); }), sharingId) : null;
        const files = sources.map(c => {
          const remote = c !== config;
          const skipped = remote && c.value.bindings.some(b => b.action === "client.key.forward");
          return el("details", { class: "rr-setting-block", open: true },
            el("summary", { class: "rr-setting-lbl", text: "Files · " + c.owner() }),
            el("div", { class: "rr-mono", text: c.value.path || "No path reported" }),
            skipped ? el("div", { text: "Local Lua function keys are skipped on this host. Use a named rex.action instead." }) : null,
            ...c.value.bindings.filter(b => b.action && !(remote && b.action === "client.key.forward")).map(b =>
              el("div", { class: "rr-muted-sm", text: sanitizeDisplayText(b.keys + " → " + b.action) })));
        });
        setChildren(bodyHost, sharing, ...files,
          el("div", { class: "rr-row-gap" },
            el("span", { class: "rr-muted-sm", text: "Click any chord to record a new binding (Esc cancels)." }),
            el("button", {
              type: "button",
              class: "rr-btn sm",
              text: "Reset Defaults",
              onClick: () => {
                onUpdate({ shortcuts: {} });
                renderTab();
              },
            }),
          ),
          ...rows,
        );
      } else if (tab === "notifications") {
        const workId = `rr-f-work-${nextFieldId++}`;
        const chimeId = `rr-f-chime-${nextFieldId++}`;
        const deskId = `rr-f-desk-${nextFieldId++}`;
        setChildren(bodyHost,
          this._settingRow("Working Word in Tabs", "Show muted 'Working' text on busy tabs (off by default)", this._checkbox(workId, "Show working word in tabs", s.showWorkingWord, (v) => onUpdate({ showWorkingWord: v })), workId),
          this._settingRow("Activity Sound Chime", "Play subtle chime for off-screen waiting/error/bell events", this._checkbox(chimeId, "Activity sound chime", s.chime, (v) => onUpdate({ chime: v })), chimeId),
          this._settingRow("Desktop Notifications", "Use browser Notification API for off-screen waiting prompts", this._checkbox(deskId, "Desktop notifications", s.desktopNotifications, async (v) => {
            if (v && typeof Notification === "function" && Notification.permission === "default") {
              await Notification.requestPermission().catch(() => {});
            }
            onUpdate({ desktopNotifications: v });
          }), deskId),
        );
      } else if (tab === "updates") {
        const status = el("p", { role: "status", text: manifestUrl ? "Checking deployment…" : "Updates are managed by the host." });
        const reload = el("button", {
          type: "button", class: "rr-btn primary", hidden: true, text: "Reload to finish",
          onClick: () => location.reload(),
        });
        setChildren(bodyHost,
          el("strong", { text: "Web client " + CLIENT_VERSION }), status, reload,
          el("p", { class: "rr-muted-sm", text: "Reloading reconnects this page. Server sessions keep running. Local slots and selections will reset." }));
        if (manifestUrl) deployedVersion(manifestUrl).then(version => {
          const newer = isUpgrade(version);
          status.textContent = newer ? "Version " + version + " is available." : "No newer version deployed.";
          reload.hidden = !newer;
        }).catch(error => {
          status.textContent = error instanceof DeploymentLayoutChanged
            ? "The deployment file list changed. Reload this page manually after deployment finishes."
            : "Could not check for updates. Reopen Updates to retry.";
        });
      } else {
        setChildren(bodyHost,
          el("div", { class: "rr-about-card" },
            el("h3", { text: "Rex Rune Web Client" }),
            el("p", { class: "rr-muted-sm", text: "Independent web client for Rex. Please report issues to danielmapar/rex-rune-web-client." }),
            el("dl", { class: "rr-kv" },
              el("dt", { text: "Engine" }), el("dd", { text: "rex-rune-core (Rust #![forbid(unsafe_code)]) + WebGL2 Instanced Atlas" }),
              el("dt", { text: "Rex Server" }), el("dd", { text: serverInfo?.serverVersion || "Connected" }),
              el("dt", { text: "Negotiated API" }), el("dd", { text: serverInfo?.apiRevision ? `Revision ${serverInfo.apiRevision}` : "—" }),
              el("dt", { text: "License" }), el("dd", { text: "MIT" }),
            ),
          ),
        );
      }
    };

    // Index the actual controls so shortcuts and keyboard settings are searchable too.
    const rows = ".rr-setting-row, .rr-setting-block";
    let index;
    search.addEventListener("input", () => {
      const query = search.value.trim().toLowerCase();
      if (!query) return clearSearch();
      index ??= tabs.filter(([id]) => id !== "updates" && id !== "about").flatMap(([id, section]) => {
        const scratch = el("div");
        renderControls(id, scratch);
        return [...scratch.querySelectorAll(rows)].map((row, position) => ({
          id, position, section, label: row.querySelector(".rr-setting-lbl, .rr-field-lbl")?.textContent || "",
        }));
      });
      const matches = index.filter(item => item.label.toLowerCase().includes(query));
      results.hidden = false;
      setChildren(results, ...matches.map(item => el("button", {
        type: "button", class: "rr-list-btn", text: item.section + " · " + item.label,
        onClick: () => {
          tab = item.id;
          renderTab();
          const row = bodyHost.querySelectorAll(rows)[item.position];
          row?.querySelector("button,input,select,textarea")?.focus();
          row?.scrollIntoView({ block: "nearest" });
        },
      })), matches.length ? null : el("span", { class: "rr-muted-sm", text: "No matching settings" }));
    });
    search.addEventListener("keydown", ev => {
      if (results.hidden) return;
      if (ev.key === "Enter") results.querySelector("button")?.click();
      else if (ev.key === "ArrowDown") results.querySelector("button")?.focus();
      else if (ev.key === "Escape") clearSearch();
      else return;
      ev.preventDefault();
      ev.stopPropagation();
    });
    renderTab();
    const doneBtn = el("button", { type: "button", class: "rr-btn primary", text: "Done", onClick: () => this.close() });
    this._show(
      "Settings",
      [search, results, el("div", { class: "rr-settings-layout" }, navHost, bodyHost)],
      [doneBtn],
      { wide: true, onClose },
    );
  }

  _keyboardSettings(host, s, update) {
    const heading = text => el("h3", { class: "rr-kb-heading", text });
    const field = (label, hint, control) => {
      control.id = `rr-kb-field-${nextFieldId++}`;
      if (!control.hasAttribute("aria-label")) control.setAttribute("aria-label", label);
      return this._settingRow(label, hint, control, control.id);
    };
    const check = (key, label, hint, aria = label) =>
      field(label, hint, this._checkbox("", aria, Boolean(s[key]), value => update({ [key]: value })));
    const select = (key, label, values) => field(label, "", el("select", {
      class: "rr-select", onChange: ev => update({ [key]: ev.target.value }),
    }, ...Object.entries(values).map(([value, text]) => el("option", { value, text, selected: s[key] === value }))));
    const range = (key, label, min, max, step, unit = "ms") => {
      const hint = el("div", { class: "rr-muted-sm", text: s[key] + " " + unit });
      return field(label, hint, el("input", {
        type: "range", min, max, step, value: String(s[key]),
        onInput: ev => { hint.textContent = ev.target.value + " " + unit; },
        onChange: ev => update({ [key]: Number(ev.target.value) }),
      }));
    };
    const layout = el("div", { class: "rr-kb-layout" });
    const hidden = new Set(Array.isArray(s.hiddenKeys) ? s.hiddenKeys : []);
    const order = layoutOrder(s).filter(id => id !== "joystick");
    const visible = id => this._checkbox(`rr-key-${id}`, "Show " + KEY_LAYOUT[id][0], !hidden.has(id), show => {
      if (show) hidden.delete(id);
      else hidden.add(id);
      update({ hiddenKeys: [...hidden] });
    });
    const renderOrder = () => setChildren(layout, ...order.map((id, i) => {
      const label = KEY_LAYOUT[id][0];
      const move = dir => el("button", {
        type: "button", class: "rr-btn xs", text: dir < 0 ? "↑" : "↓", disabled: !order[i + dir],
        "aria-label": "Move " + label + (dir < 0 ? " earlier" : " later"),
        onClick: () => {
          [order[i], order[i + dir]] = [order[i + dir], order[i]];
          update({ keyOrder: [...order] });
          renderOrder();
          layout.children[i + dir].querySelector("input").focus({ preventScroll: true });
        },
      });
      return el("div", { class: "rr-row-gap" },
        el("label", null, visible(id), " " + label), el("span", { class: "rr-spacer" }), move(-1), move(1));
    }));
    renderOrder();
    layout.hidden = true;
    const layoutButton = el("button", {
      type: "button", class: "rr-btn", text: "Key Bar Layout", "aria-expanded": "false",
      onClick: () => {
        layout.hidden = !layout.hidden;
        layoutButton.setAttribute("aria-expanded", String(!layout.hidden));
      },
    });
    setChildren(host,
      heading("On-Screen Keyboard"),
      check("autocorrect", "Autocorrect", "Allow OS predictions and corrections. Smart punctuation can change shell quotes.", "Autocorrect and predictive text"),
      check("keepKeyboardOpen", "Keep Keyboard Open", "Request the keyboard again on return to the terminal."),
      check("openKeyboardManually", "Open Keyboard Manually", "Use ⌨ to start typing after a tap or Take control."),
      range("floatingKeyboardHeight", "Floating keyboard space", 0, 480, 20, "px"),
      el("div", { class: "rr-muted-sm", text: "Reserve space while typing if a floating keyboard covers the prompt. Set to 0 for automatic sizing." }),
      heading("Hardware Keyboard"),
      select("keyRepeat", "Key Repeat", { system: "System", on: "Custom", off: "Off" }),
      range("keyRepeatDelayMs", "Delay Until Repeat", 150, 1000, 25),
      range("keyRepeatIntervalMs", "Key Repeat Interval", 25, 250, 5),
      check("repeatHeldLetters", "Repeat Held Letters", "Repeat letters with custom key repeat."),
      heading("Key Bar"),
      select("keyBarMode", "Mobile Key Bar", { auto: "Automatic", always: "Always", never: "Hidden" }),
      check("useSymbols", "Use Symbols", "Show ⎋ ⇥ ⌃ ⌥ ⇧ on the key bar."),
      typeof navigator.vibrate === "function" && check("keyBarHaptics", "Haptic Feedback", "Vibrate on each key or joystick step."),
      layoutButton, layout,
      field("Characters", "Punctuation keys", el("input", {
        class: "rr-input", value: s.characters ?? CHARACTERS, maxlength: "48",
        onChange: ev => update({ characters: ev.target.value }),
      })),
      heading("Shortcut Groups"),
      check("controlKeys", "Control shortcuts", "Add Ctrl+A through Ctrl+Z."),
      check("functionKeys", "Function keys", "Add F1 through F12."),
      field("Custom keys", "One literal shortcut per line, up to 24. Press Return separately.", el("textarea", {
        class: "rr-input", rows: "3", value: s.customKeys || "", maxlength: "1024",
        onChange: ev => update({ customKeys: ev.target.value }),
      })),
      heading("Joystick"),
      field("Show Joystick", "Pinned beside the keyboard button.", visible("joystick")),
      range("joystickRepeatDelayMs", "Repeat Delay", 120, 800, 20),
      range("joystickRepeatYMs", "Up and Down Interval", 25, 300, 5),
      range("joystickRepeatXMs", "Left and Right Interval", 25, 300, 5),
    );
  }

  _settingRow(label, desc, control, controlId = null) {
    return el("div", { class: "rr-setting-row" },
      el("div", null,
        controlId
          ? el("label", { class: "rr-setting-lbl", for: controlId, text: label })
          : el("div", { class: "rr-setting-lbl", text: label }),
        desc instanceof Node ? desc : (desc ? el("div", { class: "rr-muted-sm", text: desc }) : null),
      ),
      control,
    );
  }

  _checkbox(id, ariaLabel, checked, onChange) {
    return el("input", {
      id,
      type: "checkbox",
      class: "rr-check",
      "aria-label": ariaLabel,
      checked,
      onChange: (ev) => onChange(ev.target.checked),
    });
  }

  dispose() {
    this._clearRecorder();
    document.removeEventListener("keydown", this._boundKey);
    this.backdropEl.remove();
  }
}
