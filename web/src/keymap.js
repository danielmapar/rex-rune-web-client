// Rex Rune Web Keyboard Shortcut Map & Rebinding Engine.
// Supports Linux/Windows (Ctrl) + macOS (Cmd) ergonomics plus browser-safe alternatives
// for shortcuts browsers reserve in non-fullscreen tabs (e.g. Ctrl+Alt+T / Ctrl+Alt+N).

export const DEFAULT_SHORTCUTS = [
  { id: "client.palette.toggle", label: "Command Palette", category: "Navigation", keys: "ctrl+shift+p" },
  { id: "session.switch", label: "Switch Session / Find Terminal", category: "Navigation", keys: "ctrl+k" },
  { id: "session.new", label: "New Session", category: "Sessions & Tabs", keys: "ctrl+alt+n" },
  { id: "client.tab.new", label: "New Tab", category: "Sessions & Tabs", keys: "ctrl+alt+t" },
  { id: "client.tab.rename", label: "Rename Active Tab", category: "Sessions & Tabs", keys: "ctrl+shift+f2" },
  { id: "client.tab.previous", label: "Previous Tab", category: "Sessions & Tabs", keys: "ctrl+pageup" },
  { id: "client.tab.next", label: "Next Tab", category: "Sessions & Tabs", keys: "ctrl+pagedown" },
  { id: "client.tab.move_left", label: "Move Tab Left", category: "Sessions & Tabs", keys: "ctrl+shift+pageup" },
  { id: "client.tab.move_right", label: "Move Tab Right", category: "Sessions & Tabs", keys: "ctrl+shift+pagedown" },
  { id: "client.tab.move_to_previous_session", label: "Move tab to previous session", category: "Sessions & Tabs", keys: "" },
  { id: "client.tab.move_to_next_session", label: "Move tab to next session", category: "Sessions & Tabs", keys: "" },
  { id: "client.undo_close", label: "Undo Close Tab / Session", category: "Sessions & Tabs", keys: "ctrl+shift+u" },
  { id: "pane.split_right", label: "Split Pane Right", category: "Panes", keys: "ctrl+shift+d" },
  { id: "pane.split_down", label: "Split Pane Down", category: "Panes", keys: "ctrl+alt+d" },
  { id: "pane.focus_left", label: "Focus Pane Left", category: "Panes", keys: "ctrl+alt+arrowleft" },
  { id: "pane.focus_right", label: "Focus Pane Right", category: "Panes", keys: "ctrl+alt+arrowright" },
  { id: "pane.focus_up", label: "Focus Pane Up", category: "Panes", keys: "ctrl+alt+arrowup" },
  { id: "pane.focus_down", label: "Focus Pane Down", category: "Panes", keys: "ctrl+alt+arrowdown" },
  { id: "pane.zoom", label: "Zoom / Restore Pane", category: "Panes", keys: "ctrl+shift+enter" },
  { id: "pane.actions", label: "Focused Pane Actions Menu", category: "Panes", keys: "ctrl+shift+space" },
  { id: "client.close", label: "Close Pane or Tab", category: "Panes", keys: "ctrl+alt+w" },
  { id: "pane.copy", label: "Copy Selection", category: "Text & View", keys: "ctrl+shift+c" },
  { id: "pane.paste", label: "Paste Clipboard", category: "Text & View", keys: "ctrl+shift+v" },
  { id: "pane.copy_mode", label: "Enter Vim Copy Mode", category: "Text & View", keys: "ctrl+shift+x" },
  { id: "client.search", label: "Find in Scrollback", category: "Text & View", keys: "ctrl+shift+f" },
  { id: "client.prompt.previous", label: "Previous Shell Prompt (OSC 133)", category: "Text & View", keys: "ctrl+shift+arrowup" },
  { id: "client.prompt.next", label: "Next Shell Prompt (OSC 133)", category: "Text & View", keys: "ctrl+shift+arrowdown" },
  { id: "pane.reconnect", label: "Resume Terminal Stream", category: "Text & View", keys: "ctrl+shift+r" },
  { id: "client.sidebar.toggle", label: "Toggle Sidebar", category: "Workspace", keys: "ctrl+shift+b" },
  { id: "client.activity.toggle", label: "Toggle Activity Center", category: "Workspace", keys: "ctrl+shift+a" },
  { id: "client.settings", label: "Open Settings", category: "Workspace", keys: "ctrl+," },
  { id: "client.history.back", label: "History Back", category: "Navigation", keys: "alt+[" },
  { id: "client.history.forward", label: "History Forward", category: "Navigation", keys: "alt+]" },
  { id: "client.zoom.in", label: "Zoom In", category: "Workspace", keys: "ctrl+=" },
  { id: "client.zoom.out", label: "Zoom Out", category: "Workspace", keys: "ctrl+-" },
  { id: "client.zoom.reset", label: "Reset Zoom", category: "Workspace", keys: "ctrl+0" },
];

/** Normalizes a KeyboardEvent into canonical chord notation like `"ctrl+shift+p"`. */
export function eventToChord(ev) {
  const parts = [];
  if (ev.ctrlKey || ev.metaKey) parts.push("ctrl");
  if (ev.altKey) parts.push("alt");
  if (ev.shiftKey) parts.push("shift");
  let k = String(ev.key || "").toLowerCase();
  if (k === " ") k = "space";
  if (k === "+") k = "=";
  if (k === "_" && ev.shiftKey) k = "-";
  if (["control", "shift", "alt", "meta"].includes(k)) return "";
  parts.push(k);
  return parts.join("+");
}

/** Matches a KeyboardEvent against the effective shortcut map (defaults + user overrides). */
export function matchShortcut(ev, overrides = {}) {
  const chord = eventToChord(ev);
  if (!chord) return null;
  for (const def of DEFAULT_SHORTCUTS) {
    const effective = Object.prototype.hasOwnProperty.call(overrides, def.id)
      ? overrides[def.id]
      : def.keys;
    if (effective && effective.toLowerCase() === chord) {
      return def.id;
    }
  }
  return null;
}

/** Formats `"ctrl+shift+p"` cleanly for menus & palette hints (`"Ctrl+Shift+P"`). */
export function formatChord(chord) {
  if (!chord) return "";
  return String(chord)
    .split("+")
    .map((p) => {
      if (p === "ctrl") return "Ctrl";
      if (p === "alt") return "Alt";
      if (p === "shift") return "Shift";
      if (p === "arrowup") return "↑";
      if (p === "arrowdown") return "↓";
      if (p === "arrowleft") return "←";
      if (p === "arrowright") return "→";
      if (p === "pageup") return "PgUp";
      if (p === "pagedown") return "PgDn";
      if (p === "space") return "Space";
      if (p === "enter") return "Enter";
      return p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1);
    })
    .join("+");
}
