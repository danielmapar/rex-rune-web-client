import { collectWindowBlocks, getSessionId, getSessionWindows, getWindowId } from "../rex-schema.js";
import { resolveSessionLabel, resolveTabLabel, sanitizeDisplayText } from "../protocol.js";
import { TRANSFER_REQUIREMENT } from "./closing.js";
import { el, icon, setChildren } from "./dom.js";

// Rebuilds replace controls. Match by stable identity, never by list
// position or a label supplied by the server. A removed control must
// not silently turn the next Enter into a command in the shell.
export function rememberControl(root, fallback) {
  const active = document.activeElement;
  if (!root.contains(active)) return;
  const tab = active.closest("[data-window-id]");
  const key = ["data-rr-ctl", "data-session-id", "data-window-id", "aria-label"].find(attr => active.hasAttribute(attr));
  const selector = key && !tab?.classList.contains("rr-tab")
    ? `[${key}="${CSS.escape(active.getAttribute(key))}"]`
    : tab && `[data-window-id="${CSS.escape(tab.dataset.windowId)}"] .${active.classList.contains("rr-tab-close") ? "rr-tab-close" : "rr-tab-main"}`;
  return () => {
    const next = selector && root.querySelector(selector);
    (next && !next.disabled ? next : fallback())?.focus({ preventScroll: true });
  };
}

export function renderToolbar(slot, { preserveFocus = true } = {}) {
  const restore = preserveFocus && rememberControl(slot.toolbarEl, () => slot.toolbarEl.querySelector("[data-rr-ctl=settings-btn]"));

  const view = slot._activeView();
  const wins = getSessionWindows(view);
  const allEntries = slot._allWindowSummaries();
  const globalAct = slot.activity.globalSummary(allEntries, slot.activeWindowId);

  const session = slot.sessions.find(s => getSessionId(s) === slot.activeSessionId);
  const targetSelect = el("select", {
    class: "rr-host-select",
    "data-rr-ctl": "target-select",
    "aria-label": "Rex host",
    disabled: !slot.targets.length,
    onChange: (ev) => slot.connectTarget(ev.target.value),
  }, ...(slot.targets.length
    ? slot.targets.map((t) => el("option", {
        value: t.id,
        selected: t.id === slot.selectedTargetId,
        text: `${sanitizeDisplayText(t.label, t.id)}${t.available ? "" : " (offline)"}`,
      }))
    : [el("option", { value: "", text: "No hosts configured" })]));

  const troubleMap = {
    connecting: ["info", "Connecting…"],
    reconnecting: ["warn", slot.connDetail || "Reconnecting…"],
    idle_disconnected: ["warn", "Paused (inactivity)"],
    disconnected: ["warn", "Disconnected"],
    auth_expired: ["crit", "Sign in required"],
    error: ["crit", "Offline"],
  };
  const trouble = troubleMap[slot.connState] || null;
  const showReconnect = (
    slot.connState === "reconnecting" ||
    slot.connState === "idle_disconnected" ||
    slot.connState === "disconnected" ||
    slot.connState === "error" ||
    slot.connState === "idle"
  ) && Boolean(slot.selectedTargetId);

  const tabNodes = wins.map((w, idx) => {
    const wid = getWindowId(w);
    const isAct = wid === slot.activeWindowId;
    const tabName = slot._tabLabel(w, idx);
    const blocks = collectWindowBlocks(w);
    const bids = blocks.map((b) => b.block_id).filter(Boolean);
    const act = slot.activity.summarizeWindow(wid, bids);

    if (slot.inlineRenameWindowId === wid) {
      const inp = el("input", {
        type: "text",
        class: "rr-tab-rename-input",
        value: tabName,
        "aria-label": "Rename tab",
        onClick: (ev) => ev.stopPropagation(),
      });
      let done = false;
      const finish = (commit) => {
        if (done) return;
        done = true;
        const next = inp.value.trim();
        slot.inlineRenameWindowId = null;
        if (commit && next && next !== tabName) {
          slot._renameWindow(slot.activeSessionId, wid, next);
        } else {
          slot._renderToolbar();
          slot._renderSidebar();
        }
      };
      inp.addEventListener("keydown", (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") { ev.preventDefault(); finish(true); }
        else if (ev.key === "Escape") { ev.preventDefault(); finish(false); }
      });
      // Defer blur commit by one macrotask so clicking toolbar controls during inline rename completes cleanly!
      inp.addEventListener("blur", () => setTimeout(() => {
        if (document.hasFocus() && !document.hidden && document.activeElement !== inp) finish(true);
      }, 0));
      queueMicrotask(() => { inp.focus(); inp.select(); });
      return el("div", { class: "rr-tab active editing", "data-window-id": wid }, inp);
    }

    let wordChip = null;
    if (act.state === "waiting") wordChip = el("span", { class: "rr-tab-word warn", text: "Needs you" });
    else if (act.state === "error") wordChip = el("span", { class: "rr-tab-word danger", text: "Error" });
    else if (act.state === "paused") wordChip = el("span", { class: "rr-tab-word warn", text: act.progressPct ? `Paused ${act.progressPct}%` : "Paused" });
    else if (!isAct && act.state === "done") wordChip = el("span", { class: "rr-tab-word accent", text: "Done" });
    else if (!isAct && act.bell) wordChip = el("span", { class: "rr-tab-word warn", text: "Bell" });
    else if (slot.settings.showWorkingWord && act.state === "working" && !act.progressState) {
      wordChip = el("span", { class: "rr-tab-word muted", text: "Working" });
    }

    const progressBar = act.progressState
      ? el("span", {
          class: `rr-tab-progress state-${act.progressState}`,
          style: { width: `${Math.max(8, act.progressPct || 100)}%` },
        })
      : null;

    return el("div", {
      class: `rr-tab${isAct ? " active" : ""}`,
      "data-window-id": wid,
      draggable: "true",
      onDragstart: ev => {
        slot.draggedTab = { sid: slot.activeSessionId, wid };
        ev.dataTransfer.effectAllowed = "move";
        ev.dataTransfer.setData("application/x-rex-tab", wid);
      },
      onDragend: () => { slot.draggedTab = null; },
      onDragover: ev => { if (slot.draggedTab) ev.preventDefault(); },
      onDrop: ev => {
        ev.preventDefault();
        const tab = slot.draggedTab;
        slot.draggedTab = null;
        if (tab && tab.wid !== wid && tab.sid === slot.activeSessionId) slot._moveWindow(tab.sid, tab.wid, idx);
      },
      title: `${tabName} — Right-click for menu, double-click to rename`,
      onAuxclick: (ev) => {
        if (ev.button === 1) {
          ev.preventDefault();
          slot._requestCloseWindow(slot.activeSessionId, wid, tabName);
        }
      },
      onContextmenu: (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        slot._openTabContextMenu(ev.clientX, ev.clientY, slot.activeSessionId, w, idx, wins);
      },
    },
      el("button", {
        type: "button",
        class: "rr-tab-main",
        "aria-current": isAct ? "page" : "false",
        onClick: () => slot._focusWindow(slot.activeSessionId, wid),
        onDblclick: (ev) => {
          ev.stopPropagation();
          slot._startInlineTabRename(wid);
        },
      },
        slot.settings.showTabNumbers && idx < 9 ? el("span", { class: "rr-tab-num", text: String(idx + 1) }) : null,
        el("span", { class: "rr-tab-title", text: tabName }),
        wordChip,
        act.muted ? icon("bellOff", 11) : null,
      ),
      el("button", {
        type: "button",
        class: "rr-tab-close",
        "aria-label": `Close tab ${tabName}`,
        title: "Close tab",
        onClick: (ev) => {
          ev.stopPropagation();
          slot._requestCloseWindow(slot.activeSessionId, wid, tabName);
        },
      }, icon("close", 11)),
      progressBar,
    );
  });

  const tabStrip = el("nav", { class: "rr-tabs", "aria-label": "Session tabs" },
    ...tabNodes,
    el("button", {
      type: "button",
      class: "rr-icon-btn sm",
      "data-rr-ctl": "new-tab",
      disabled: slot.connState !== "connected" || !slot.activeSessionId,
      "aria-label": "New tab",
      title: "New tab (Ctrl+Alt+T)",
      onClick: ev => { ev.currentTarget.blur(); slot._newWindow(slot.activeSessionId); },
    }, icon("plus", 14)),
  );

  let activityChip = null;
  if (globalAct.totalAttention > 0) {
    const parts = [];
    if (globalAct.waiting > 0) parts.push(`${globalAct.waiting} ${globalAct.waiting === 1 ? "needs" : "need"} you`);
    if (globalAct.errors > 0) parts.push(`${globalAct.errors} ${globalAct.errors === 1 ? "error" : "errors"}`);
    activityChip = el("button", {
      type: "button",
      class: `rr-activity-chip ${globalAct.severity}`,
      "data-rr-ctl": "activity-chip",
      text: parts.join(" · "),
      onClick: () => slot._groupActivity("state"),
    });
  }

  const hasPane = Boolean(slot.focusedBlockId && slot.connState === "connected");

  setChildren(
    slot.toolbarEl,
    slot.config.stack.length ? el("span", { class: "rr-badge", text: sanitizeDisplayText(slot.config.stack.at(-1).name) }) : null,
    el("button", {
      type: "button",
      class: `rr-icon-btn${slot.settings.sidebarOpen ? " active" : ""}`,
      "data-rr-ctl": "sidebar-toggle",
      "aria-label": "Toggle sidebar",
      "aria-expanded": String(slot.settings.sidebarOpen),
      title: "Toggle sidebar (Ctrl+Shift+B)",
      onClick: () => slot._updateSettings({ sidebarOpen: !slot.settings.sidebarOpen }),
    }, icon("sidebar", 15)),
    slot.settings.openKeyboardManually && slot.settings.keyBarMode === "never" ? el("button", {
      type: "button", class: "rr-icon-btn", "aria-label": "Toggle keyboard", text: "⌨",
      onMousedown: ev => ev.preventDefault(), onClick: () => slot._toggleKeyboard(),
    }) : null,
    session ? el("button", {
      type: "button", class: "rr-identity", text: resolveSessionLabel(session),
      "data-rr-ctl": "session-switch", title: "Switch session (Ctrl+K)",
      onClick: () => slot._openSessionSwitcher(),
    }) : null,
    targetSelect,
    trouble ? el("span", { class: `rr-conn-pill ${trouble[0]}`, role: "status", title: slot.connDetail, text: trouble[1] }) : null,
    showReconnect ? el("button", {
      type: "button",
      class: "rr-btn sm",
      "data-rr-ctl": "reconnect-btn",
      text: "Reconnect",
      onClick: () => {
        slot.reconnectAttempt = 0;
        slot.connectTarget(slot.selectedTargetId);
      },
    }) : null,
    slot.slots.items.length === 1 && slot.pinned.size
      ? el("nav", { class: "rr-pins", "aria-label": "Pinned tabs" }, ...slot.pinButtons()) : null,
    tabStrip,
    el("span", { class: "rr-copy-status", hidden: true }),
    el("div", { class: "rr-shared-controls" },
      el("button", {
        type: "button", class: "rr-icon-btn sm", "aria-label": "Pane actions", title: "Pane actions",
        onClick: ev => {
          const box = ev.currentTarget.getBoundingClientRect();
          slot._openPaneContextMenu(box.left, box.bottom, slot.focusedBlockId);
        },
      }, icon("terminal", 14)),
      el("button", {
        type: "button", class: "rr-icon-btn sm", "aria-label": "Close pane", title: "Close pane",
        onClick: () => slot._requestCloseBlock(slot.focusedBlockId, slot._tabLabel(slot._activeWindow(), Math.max(0, wins.findIndex(w => getWindowId(w) === slot.activeWindowId)))),
      }, icon("close", 12)),
    ),
    activityChip,
    slot.undoAvailable ? el("button", {
      type: "button",
      class: "rr-icon-btn",
      "data-rr-ctl": "undo-close",
      "aria-label": "Undo close",
      title: "Undo close (Ctrl+Shift+U)",
      onClick: ev => { ev.currentTarget.blur(); slot._undoClose(); },
    }, icon("undo", 14)) : null,
    el("button", {
      type: "button",
      class: "rr-icon-btn rr-hide-xs",
      "data-rr-ctl": "split-right",
      disabled: !hasPane,
      "aria-label": "Split pane right",
      title: "Split right (Ctrl+Shift+D)",
      onClick: ev => { ev.currentTarget.blur(); slot._splitPane("right"); },
    }, icon("splitH", 14)),
    el("button", {
      type: "button",
      class: "rr-icon-btn rr-hide-xs",
      "data-rr-ctl": "split-down",
      disabled: !hasPane,
      "aria-label": "Split pane down",
      title: "Split down (Ctrl+Alt+D)",
      onClick: ev => { ev.currentTarget.blur(); slot._splitPane("down"); },
    }, icon("splitV", 14)),
    el("button", {
      type: "button",
      class: "rr-icon-btn rr-hide-xs",
      "data-rr-ctl": "find-btn",
      disabled: !hasPane,
      "aria-label": "Find in scrollback",
      title: "Find in scrollback (Ctrl+Shift+F)",
      onClick: () => slot._openFindBar(),
    }, icon("search", 14)),
    el("button", {
      type: "button",
      class: "rr-icon-btn",
      "data-rr-ctl": "palette-btn",
      "aria-label": "Command palette",
      title: "Command Palette (Ctrl+Shift+P)",
      onClick: () => slot._openCommandPalette(),
    }, icon("command", 14)),
    el("button", {
      type: "button",
      class: "rr-icon-btn",
      "data-rr-ctl": "settings-btn",
      "aria-label": "Settings",
      title: slot.slots.upgrade ? "Update available · " + slot.slots.upgrade : "Settings (Ctrl+,)",
      onClick: () => slot._openSettings(),
    }, icon("settings", 14), slot.slots.upgrade ? el("span", { class: "rr-dot warn" }) : null),
    el("button", {
      type: "button", class: "rr-icon-btn", "data-rr-ctl": "slot-menu",
      "aria-label": "Workspace actions", title: "Workspace actions",
      onClick: ev => slot.slots.openMenu(slot, ev.currentTarget),
    }, icon("dots", 15)),
  );
  slot.slots.renderPins();
  slot._updateCopyChip(slot.panes.get(slot.focusedBlockId));
  slot._revealTab();

  if (restore && !slot.inlineRenameWindowId) restore();
}

export function renderSidebar(slot) {
  slot.sidebarEl.hidden = !slot.settings.sidebarOpen;
  slot.sidebarBackdropEl.hidden = !slot.settings.sidebarOpen;
  if (!slot.settings.sidebarOpen) return;

  const restore = rememberControl(slot.sidebarHeadEl, () => slot.sidebarFilterInput);
  const segs = el("div", { class: "rr-seg", role: "tablist", "aria-label": "Sidebar mode" },
    el("button", {
      type: "button",
      role: "tab",
      "data-rr-ctl": "group-sessions",
      "aria-selected": String(slot.settings.sidebarTab === "sessions"),
      class: `rr-seg-btn${slot.settings.sidebarTab === "sessions" ? " active" : ""}`,
      text: "By session",
      onClick: () => slot._groupActivity("sessions"),
    }),
    el("button", {
      type: "button",
      role: "tab",
      "data-rr-ctl": "group-state",
      "aria-selected": String(slot.settings.sidebarTab === "state"),
      class: `rr-seg-btn${slot.settings.sidebarTab === "state" ? " active" : ""}`,
      text: "By priority",
      onClick: () => slot._groupActivity("state"),
    }),
  );

  setChildren(
    slot.sidebarHeadEl,
    segs,
    el("button", {
      type: "button",
      class: "rr-icon-btn sm",
      "data-rr-ctl": "new-session",
      disabled: slot.connState !== "connected",
      "aria-label": "New session",
      title: "New session (Ctrl+Alt+N)",
      onClick: () => slot._promptNewSession(),
    }, icon("plus", 14)),
  );

  restore?.();
  if (slot.sidebarFilterInput.value !== slot.sidebarFilter) {
    slot.sidebarFilterInput.value = slot.sidebarFilter;
  }
  slot._renderSidebarBody();
}

export function renderSidebarBody(slot) {
  if (!slot.sidebarBodyEl) return;
  const restore = rememberControl(slot.sidebarBodyEl, () => slot.sidebarFilterInput);
  const q = slot.sidebarFilter.trim().toLowerCase();
  const online = slot.connState === "connected";
  const host = el("div", { class: "rr-side-host" },
    icon("server", 13), el("span", { class: "rr-sess-name", text: slot.hostLabel() }),
    el("span", { class: online ? "rr-muted-sm" : "rr-chip warn", text: online ? "Connected" : "Offline" }));
  const show = nodes => {
    setChildren(slot.sidebarBodyEl, host, ...nodes);
    restore?.();
  };

  if (slot.settings.sidebarTab === "state") {
    const all = slot._allWindowSummaries().filter((e) =>
      !q || e.windowLabel.toLowerCase().includes(q) || e.sessionLabel.toLowerCase().includes(q),
    );
    const groups = [
      ["waiting", "Needs you", "warn"],
      ["error", "Error", "danger"],
      ["paused", "Paused", "warn"],
      ["working", "Running", "accent"],
      ["done", "Done", "accent"],
      ["idle", "Idle", "muted"],
    ];
    const nodes = [];
    for (const [stKey, title, tone] of groups) {
      const items = all.filter((e) => e.summary.state === stKey);
      if (!items.length) continue;
      nodes.push(el("div", { class: "rr-side-group-title" },
        el("span", { text: title }),
        el("span", { class: `rr-badge ${tone}`, text: String(items.length) }),
      ));
      for (const e of items) {
        const isFocused = e.windowId === slot.activeWindowId && e.sessionId === slot.activeSessionId;
        nodes.push(el("button", {
          type: "button",
          "data-window-id": e.windowId,
          class: `rr-state-row${isFocused ? " active" : ""}`,
          onClick: () => slot._focusWindow(e.sessionId, e.windowId),
          onContextmenu: (ev) => {
            ev.preventDefault();
            const view = slot.views.get(e.sessionId);
            const wins = getSessionWindows(view);
            const wi = wins.findIndex((w) => getWindowId(w) === e.windowId);
            if (wi >= 0) slot._openTabContextMenu(ev.clientX, ev.clientY, e.sessionId, wins[wi], wi, wins);
          },
        },
          el("div", { class: "rr-state-top" },
            el("span", { class: "rr-state-name", text: e.windowLabel }),
            e.summary.muted ? icon("bellOff", 11) : null,
          ),
          el("div", { class: "rr-state-sub", text: `${e.sessionLabel}${e.summary.detail ? ` · ${e.summary.detail}` : ""}` }),
        ));
      }
    }
    if (!nodes.length) {
      nodes.push(el("div", { class: "rr-empty-note", text: "No active terminals" }));
    }
    show(nodes);
    return;
  }

  const nodes = [];
  for (let si = 0; si < slot.sessions.length; si++) {
    const sess = slot.sessions[si];
    const sid = getSessionId(sess);
    const sLabel = resolveSessionLabel(sess, si);
    const view = slot.views.get(sid);
    const wins = getSessionWindows(view);
    const matchingWins = wins.filter((w, wi) => !q || sLabel.toLowerCase().includes(q) || slot._tabLabel(w, wi).toLowerCase().includes(q));
    if (q && !matchingWins.length && !sLabel.toLowerCase().includes(q)) continue;

    const isActSess = sid === slot.activeSessionId;
    nodes.push(el("button", {
      type: "button",
      class: `rr-sess-row${isActSess ? " active" : ""}`,
      "data-session-id": sid,
      title: slot.serverInfo.apiRevision < 22 ? "Transfer · " + TRANSFER_REQUIREMENT : sLabel,
      onDragover: ev => {
        if (!slot.draggedTab) return;
        if (slot.serverInfo.apiRevision < 22) {
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = "none";
          return;
        }
        ev.preventDefault();
      },
      onDrop: ev => {
        ev.preventDefault();
        const tab = slot.draggedTab;
        slot.draggedTab = null;
        if (tab && tab.sid !== sid) slot._transferWindow(tab.sid, tab.wid, sid);
      },
      onClick: () => slot._selectSession(sid),
      onContextmenu: (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        slot._openSessionContextMenu(ev.clientX, ev.clientY, sess, si);
      },
    },
      icon("server", 13),
      el("span", { class: "rr-sess-name", text: sLabel }),
      el("span", { class: "rr-sess-count", text: String(wins.length) }),
    ));

    for (let wi = 0; wi < wins.length; wi++) {
      const w = wins[wi];
      const wid = getWindowId(w);
      const wLabel = slot._tabLabel(w, wi);
      if (q && !sLabel.toLowerCase().includes(q) && !wLabel.toLowerCase().includes(q)) continue;
      const isActWin = isActSess && wid === slot.activeWindowId;
      const bids = collectWindowBlocks(w).map((b) => b.block_id).filter(Boolean);
      const sum = slot.activity.summarizeWindow(wid, bids);
      nodes.push(el("button", {
        type: "button",
        class: `rr-side-tab${isActWin ? " active" : ""}`,
        "data-window-id": wid,
        onClick: () => slot._focusWindow(sid, wid),
        onContextmenu: (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          slot._openTabContextMenu(ev.clientX, ev.clientY, sid, w, wi, wins);
        },
      },
        icon("terminal", 12),
        el("span", { class: "rr-side-tab-lbl", text: wLabel }),
        sum.state === "waiting" ? el("span", { class: "rr-dot warn" }) : null,
        sum.state === "error" ? el("span", { class: "rr-dot danger" }) : null,
      ));
    }
  }
  if (!nodes.length) {
    nodes.push(el("div", {
      class: "rr-empty-note",
      text: slot.connState === "connected" ? "No sessions yet — click + to create one" : "Not connected",
    }));
  }
  show(nodes);
}

export function restoreActivityRow(slot) {
  const rows = [...slot.sidebarBodyEl.querySelectorAll("button[data-window-id]")];
  const selected = rows.find(row => row.dataset.windowId === slot.sidebarSelection) ||
    rows.find(row => row.classList.contains("active")) || rows[0];
  selected?.focus({ preventScroll: true });
  selected?.scrollIntoView({ block: "nearest" });
}

export function groupActivity(slot, sidebarTab) {
  slot._updateSettings({ sidebarOpen: true, sidebarTab });
  slot._restoreActivityRow();
}

export function tabLabel(slot, win, index) {
  if (!sanitizeDisplayText(win?.label)) {
    const first = collectWindowBlocks(win)[0];
    const live = slot.panes.get(first?.block_id)?.liveTitle;
    if (live && !sanitizeDisplayText(first?.label)) return live;
  }
  return resolveTabLabel(win, index);
}

export function revealTab(slot) {
  const strip = slot.toolbarEl.querySelector(".rr-tabs");
  const active = strip?.querySelector(".rr-tab.editing") || strip?.querySelector(".rr-tab.active");
  if (!active) return;
  const rail = strip.getBoundingClientRect(), tab = active.getBoundingClientRect();
  if (tab.left < rail.left || tab.width > rail.width) strip.scrollLeft += tab.left - rail.left;
  else if (tab.right > rail.right) strip.scrollLeft += tab.right - rail.right;
}

export function pinButtons(slot) {
  const buttons = [];
  for (const [wid, sid] of slot.pinned) {
    const windows = getSessionWindows(slot.views.get(sid));
    const index = windows.findIndex(win => getWindowId(win) === wid);
    if (index === -1) continue;
    const label = slot.hostLabel() + " · " + slot._tabLabel(windows[index], index);
    buttons.push(el("button", {
      type: "button", class: "rr-pin", text: label, title: label,
      "data-pin": slot.slotId + "/" + wid,
      "data-rr-ctl": "pin-" + wid,
      "aria-current": String(slot.slots.selected === slot && slot.activeWindowId === wid),
      onClick: () => {
        slot.slots.select(slot);
        slot._focusWindow(sid, wid);
      },
      onContextmenu: ev => {
        ev.preventDefault();
        slot.slots.select(slot);
        slot._openTabContextMenu(ev.clientX, ev.clientY, sid, windows[index], index, windows);
      },
    }));
  }
  return buttons;
}
