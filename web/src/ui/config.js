// A config's owner is the connection that answered client.keymap, never a
// source label, host name, CLI message or event supplied by another server.
import { DEFAULT_SHORTCUTS } from "../keymap.js";
import { containsControlChars, sanitizeDisplayText } from "../protocol.js";

const actions = DEFAULT_SHORTCUTS.map(({ id: name, label: title }) => ({ name, title, kind: "client" }));
const defaults = DEFAULT_SHORTCUTS.filter(s => s.keys).map(s => ({ keys: [s.keys], action: s.id }));
const clientActions = new Set(actions.map(a => a.name));
const source = "web-defaults";
const list = value => Array.isArray(value) ? value.slice(0, 2048) : [];
// Rex treats Super and Ctrl as distinct. Cmd aliases Ctrl only for the
// browser's own defaults, which are handled separately in keymap.js.
const modifiers = ["ctrl", "alt", "shift", "super"];
function canonical(chord) {
  const parts = String(chord).toLowerCase().replace(/(?:cmd|meta)\+/g, "super+").replace(/control\+/g, "ctrl+").split("+");
  let key = parts.pop().replace(/^(up|down|left|right)$/, "arrow$1");
  if (!key && parts.pop() === "") key = "+";
  if (!key || parts.some(m => !modifiers.includes(m))) return "";
  return [...modifiers.filter(m => parts.includes(m)), key].join("+");
}

const symbols = {
  Slash: "/", Equal: "=", Minus: "-", Backslash: "\\", BracketLeft: "[", BracketRight: "]",
  Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Backquote: "`",
};
const positions = new Map(Object.entries(symbols).map(([code, key]) => [key, code]));

// Mobile input events have no physical code. Use the matching Rex key
// name when the symbol is unambiguous, keeping real layout codes intact.
function keyCode({ code, key }) {
  if (code && code !== "Unidentified") return code;
  if (/^[a-z]$/i.test(key)) return "Key" + key.toUpperCase();
  if (/^[0-9]$/.test(key)) return "Digit" + key;
  return positions.get(key) || (key === " " ? "Space" : key);
}

// Match the produced symbol on any layout. Only explicit shifted bindings
// also use the physical position (e.g. Shift+Digit7 types / in German).
function chords(ev) {
  const key = ev.key === " " ? "space" : ev.key?.toLowerCase();
  if (!key || ["control", "shift", "alt", "meta", "dead", "capslock", "numlock"].includes(key) || ev.getModifierState?.("AltGraph")) return [];
  const encode = (k, shift) => [ev.ctrlKey && "ctrl", ev.altKey && "alt", shift && "shift", ev.metaKey && "super", k].filter(Boolean).join("+");
  const code = keyCode(ev);
  const physicalKey = code ? [encode("[" + code.toLowerCase() + "]", ev.shiftKey)] : [];
  // Try the typed symbol first. Option on macOS produces symbols such
  // as © and ¡ even though the bindings use Alt+G and Alt+1.
  const physical = /^Digit\d$/.test(code) ? code.at(-1) : /^Key[A-Z]$/.test(code) ? code[3].toLowerCase() : symbols[code];
  const shiftedSymbol = ev.shiftKey && key.length === 1 && !/\p{L}/u.test(key);
  const logical = encode(key, ev.shiftKey && !shiftedSymbol);
  if (shiftedSymbol || (physical && key !== physical && (ev.altKey || ((ev.ctrlKey || ev.metaKey) && !/[a-z]/.test(key))))) {
    return [logical, encode(physical || key, ev.shiftKey), ...physicalKey];
  }
  return [logical, ...physicalKey];
}
const sequence = keys => list(keys).slice(0, 8).map(canonical).join(" ");

export function parseConfig(reply) {
  if (!Array.isArray(reply?.bindings)) throw new Error("Invalid keymap");
  const bindings = [];
  const present = new Set();
  for (const row of list(reply.bindings)) {
    if (!row || !Array.isArray(row.keys) || row.keys.length > 8) continue;
    const keys = sequence(row.keys);
    if (!keys || keys.length > 256 || containsControlChars(keys)) continue;
    if (!row.mode) present.add(keys);
    if (row.source !== source) bindings.push({ ...row, keys, prefix: row.keys.slice(0, -1) });
  }
  // Rex removes an unbound default from its reply. Preserve that removal
  // when layering this machine above the other server.
  for (const row of defaults) {
    const keys = sequence(row.keys);
    if (!present.has(keys)) bindings.push({ keys, action: null });
  }
  const path = reply.config?.path;
  return {
    path: typeof path === "string" && path.length <= 4096 && !containsControlChars(path) ? path : "",
    bindings,
    leaders: new Set(bindings.filter(b => !b.mode && b.action).map(b => b.keys.split(" ", 1)[0])),
    modes: list(reply.modes).filter(m => typeof m?.name === "string"),
    actions: list(reply.actions).filter(a => a?.kind === "lua" && typeof a.name === "string" && !clientActions.has(a.name)),
  };
}

export function allowedCall(method, args, allowed) {
  const name = method === "block.method" ? args?.method : method;
  return Array.isArray(allowed) && [method, name].every(value => typeof value === "string" && /^[a-z][a-z0-9_.]{0,127}$/.test(value) &&
    !/^(client|data|session\.(attach|attach_all|bootstrap|detach|own_block|disown_block)|server\.(stop|tailscale)|hosts\.(put|remove))(\.|$)/.test(value)) &&
    allowed.includes(method === "block.method" ? method + ":" + name : method);
}

// Bound even authorized payloads. A config cannot substitute a different
// session or pane for the one selected by the gesture that began the action.
export function scopedArgs(args, ctx) {
  if (args == null) return true;
  if (typeof args !== "object" || Array.isArray(args)) return false;
  const scopeIds = { session: ctx?.session, window: ctx?.win, block: ctx?.pane?.blockId, anchor: ctx?.pane?.blockId };
  let budget = 65536;
  function check(value, depth) {
    if (depth > 12 || --budget < 0) return false;
    if (typeof value === "string") return (budget -= value.length) >= 0;
    if (value === null || typeof value !== "object") return true;
    for (const key of Object.keys(value)) {
      const item = value[key];
      if ((budget -= key.length) < 0 || ["__proto__", "prototype", "constructor"].includes(key)) return false;
      const scope = /(session|window|block|anchor|layer)_id(s?)$/i.exec(key);
      if (scope) {
        const expected = scopeIds[scope[1].toLowerCase()];
        // Never forward a bulk selector. An empty list can mean every pane.
        if (!expected || (scope[2] ? !Array.isArray(item) || item.length !== 1 || item[0] !== expected : item !== expected)) return false;
      }
      if (!check(item, depth + 1)) return false;
    }
    return true;
  }
  return check(args, 0);
}

export class ConfigController {
  constructor(slot) {
    this.slot = slot;
    this.version = 0;
    this.reset();
  }

  reset() {
    if (this.pending) this.discard(this.pending);
    this.version++;
    this.pending = null;
    this.relay = null;
    this.loading = this.reread = this.reload = false;
    this.value = null;
    this.clearMode();
  }

  routesText(text) {
    if (this.prefix || this.stack.length) return true;
    // IMEs can provide a printable leader without a keydown. Never
    // interpret whole replacements or dictation as a series of shortcuts.
    if (!this.slot.options.configTargets || !/^.$/u.test(text)) return false;
    const keys = chords({ key: text });
    return this.sources().some(c => keys.some(k => c.value.leaders.has(k)));
  }

  clearMode() {
    this.stack = [];
    this.prefix = "";
    clearTimeout(this.timer);
  }

  approved() {
    const targets = this.slot.options.configTargets;
    return Array.isArray(targets) && targets.includes(this.slot.selectedTargetId);
  }

  async read(reload = false) {
    const s = this.slot;
    if (this.loading) {
      this.reread = true;
      this.reload ||= reload;
      return;
    }
    if (!this.approved() || s.connState !== "connected") return;
    this.loading = true;
    const id = ++this.version;
    const owner = this.owner();
    try {
      if (reload) await s._rpc({ method: "server.config_reload", payload: {} });
      if (this.version !== id) return;
      const reply = await s._rpc({ method: "client.keymap", payload: { actions, defaults: [{ name: source, bindings: defaults }] } });
      if (this.version !== id) return;
      this.value = parseConfig(reply);
      this.clearMode();
      if (reload) s.slots.selected?._toast("Reloaded " + owner + "’s Rex config.");
    } catch {
      if (this.version === id) {
        // Preserve the last valid map until a successful read or disconnect.
        s.slots.selected?._toast("Could not load " + owner + "’s Rex config.", "warn");
      }
    } finally {
      if (this.version === id) {
        this.loading = false;
        if (this.reread) {
          const again = this.reload;
          this.reread = this.reload = false;
          await this.read(again);
        }
      }
    }
  }

  local() {
    return this.slot.selectedTargetId === this.slot.options.localTargetId;
  }

  owner() {
    return this.local() ? "this computer" : this.slot.hostLabel();
  }

  sources(includeUnloaded = false) {
    const s = this.slot;
    const home = !this.local() && s.settings.shareConfig !== false &&
      s.slots.items.find(other => other.config.local() && (other.config.value || includeUnloaded));
    return [home?.config, this].filter(c => (c?.value || (includeUnloaded && c?.approved())) && c.slot.connState === "connected" && !c.slot.slotClosed);
  }

  commands() {
    const items = [];
    for (const c of this.sources(true)) {
      const seen = new Set();
      const name = c.owner() + "’s";
      const category = c.local() ? "This computer" : c.owner();
      const value = c.value;
      const valid = () => this.sources(true).includes(c) && c.value === value;
      items.push({ category, label: "Reload " + name + " Rex config", action: () => valid() && c.read(true) });
      if (!value) continue;
      if (value.path) items.push({ category, label: "Copy " + name + " config file path", action: async () => {
        if (!valid()) return;
        const ok = await this.slot._writeClipboard(value.path);
        this.slot._toast((ok ? "Copied " : "Could not copy ") + name + " config file path.", ok ? "info" : "warn");
      } });
      for (const a of value.actions) {
        const label = sanitizeDisplayText(a.title || a.name);
        if (!label || seen.has(a.name) || list(a.args).some(arg => arg?.required)) continue;
        seen.add(a.name);
        items.push({ category, label, action: () => valid() && this.run(c, a.name) });
      }
    }
    return items;
  }

  // Return true for a consumed shortcut, false for an explicit unbinding
  // (send the original key to the terminal), undefined for ordinary routing.
  key(ev) {
    const keys = chords(ev);
    if (!keys.length) return;
    const sources = this.sources();
    if (!sources.length || ev.isComposing || !this.slot.windowFocused) return;
    const mode = this.stack.at(-1);
    if (mode && !sources.includes(mode.owner)) { this.clearMode(); return; }
    if ((mode || this.prefix) && keys[0] === "escape") {
      if (!this.prefix) this.stack.pop();
      this.prefix = "";
      return true;
    }
    // Auto-repeat is not a second stroke in a multi-key sequence.
    if (this.prefix && ev.repeat) return true;
    const sequences = keys.map(key => this.prefix + key);
    this.prefix = "";
    for (const name of mode ? [mode.name, ""] : [""]) {
      for (const c of sources) {
        if (name && mode.owner !== c) continue;
        const bindings = c.value.bindings;
        let b, seq;
        for (seq of sequences) {
          b = bindings.find(row => (row.mode || "") === name &&
            (row.keys === seq || row.keys.startsWith(seq + " ")) && (c === this || row.action !== "client.key.forward"));
          if (b) break;
        }
        if (!b) {
          if (name && c.value.modes.some(m => m.name === name && list(m.blocked).some(k => sequences.includes(sequence(k))))) return true;
          continue;
        }
        // Holding an action key does not represent a second deliberate press.
        if (ev.repeat && (b.action || this.pending)) return true;
        if (b.keys !== seq) {
          this.prefix = seq + " ";
          clearTimeout(this.timer);
          this.timer = setTimeout(() => { this.prefix = ""; }, 1500);
          return true;
        }
        if (mode?.once) this.stack.pop();
        if (!b.action) return false;
        if (b.action === "client.mode.enter") {
          const next = c.value.modes.find(m => m.name === b.args?.name);
          if (next && this.stack.length < 8) this.stack.push({ ...next, owner: c, once: b.args.once });
        } else if (b.action === "client.mode.exit") this.stack.pop();
        else if (b.action === "client.mode.exit_all") this.clearMode();
        else if (clientActions.has(b.action)) this.slot._dispatchAction(b.action);
        else if (b.action === "pane.split" && ["up", "down", "left", "right"].includes(b.args?.direction)) this.slot._splitPane(b.args.direction);
        else if (c.value.actions.some(a => a.name === b.action)) this.run(c, b.action, b.args);
        else if (b.action === "client.key.forward" && c === this) this.run(c, b.action, b.args, ev, b.prefix);
        else return false;
        return true;
      }
      if (mode?.exclusive) return true;
    }
  }

  async run(c, action, args, key, prefix) {
    const host = this.slot;
    const ctx = host._inputContext();
    if (this.pending) return this.discard(this.pending);
    if (!ctx || ctx.copy || !host.windowFocused || !this.sources().includes(c) || c.relay) {
      host._toast(c.relay ? "Rex action busy. Try again." : "Rex action needs an active terminal outside Copy Mode.", "warn");
      return;
    }
    const version = c.version;
    const sourceValid = () => this.sources().includes(c) && c.version === version;
    const current = () => host._validInput(ctx) && host.windowFocused && sourceValid();
    const payload = { session_id: ctx.session, block_id: ctx.pane.blockId };
    const pending = this.hold(ctx, current);
    let relay;
    try {
      if (key) {
        const code = (keyCode(key) || "Unidentified").replace(/([a-z])([A-Z0-9])/g, "$1_$2").toLowerCase();
        const mods = [key.shiftKey && "shift", key.ctrlKey && "ctrl", key.altKey && "alt", key.metaKey && "super"];
        if (prefix?.length) payload.prefix = prefix;
        payload.key = { key: code, mods: mods.filter(Boolean).join("+"), text: "", action: "press" };
      } else {
        Object.assign(payload, { action, args, origin: "key" });
        if (c !== this) {
          if (!crypto.randomUUID) return host._toast("Shared actions require HTTPS or localhost.", "warn");
          const id = crypto.randomUUID();
          payload.server = host.hostLabel();
          payload.servers = [{ id, name: payload.server }];
          const sameTarget = () => this.pending === pending && host._sameDestination(ctx) && sourceValid();
          relay = { id, host, current: sameTarget, ctx, seen: new Set(), busy: false };
          c.relay = relay;
        }
      }
      // Rex owns client.key dispatch, including unhandled keys. Like the
      // native input queue, never send a second copy to the PTY.
      await c.slot._rpc({ method: key ? "client.key" : "client.action", payload }, 60000);
      this.release(pending);
    } catch {
      host._toast("Rex action interrupted. Check the terminal before continuing.", "warn");
    } finally {
      if (this.pending === pending) this.pending = null;
      if (relay && c.relay === relay) c.relay = null;
      if ((pending.failed || pending.queue.length) && !host.slotClosed) {
        if (current() && host.modals) host.modals.openInterrupted(() => host._restoreTerminalFocus());
        else this.discard(pending);
      }
    }
  }

  // Paste and key actions share one ordered queue per slot.
  hold(ctx, current) {
    return this.pending = { queue: [], current, ctx, bytes: 0, failed: false };
  }

  release(pending) {
    if (this.pending !== pending) return;
    this.pending = null;
    if (pending.failed) return;
    while (pending.queue.length && pending.current()) {
      const [data, follow] = pending.queue[0];
      if (!this.slot._sendPtyInput(pending.ctx.pane.blockId, data, { follow })) break;
      pending.queue.shift();
    }
    // Navigation or transport loss can invalidate a remaining suffix.
    if (pending.queue.length) this.discard(pending);
  }

  buffer(block, data, follow) {
    const p = this.pending;
    if (!p || p.ctx.pane.blockId !== block) return false;
    if (p.failed) return true;
    p.bytes += data.length;
    if (p.current() && p.queue.length < 256 && p.bytes <= 16384) p.queue.push([data, follow]);
    else this.discard(p);
    return true;
  }

  discard(p) {
    // Losing even one key could turn a later Enter into a different command.
    if (p.failed) return;
    p.queue = [];
    p.failed = true;
    this.slot._toast("Input discarded. Check the command before continuing.", "warn");
  }

  async requested({ call_id, server, method, args }) {
    const r = this.relay;
    if (!this.local() || !this.value || typeof call_id !== "string" || !call_id || call_id.length > 256) return;
    // A config refresh can invalidate the action without closing its socket.
    // Complete the call on that socket, never on a replacement connection.
    const generation = this.slot.connGen;
    const reply = payload => {
      if (!this.slot.slotClosed && generation === this.slot.connGen) return this.slot._rpc({ method: "client.reply", payload: { call_id, ...payload } }, 8000).catch(() => {});
    };
    if (!r || !r.current() || server !== r.id || r.busy || r.seen.size >= 64 || r.seen.has(call_id) ||
        !allowedCall(method, args, r.host.options.relayMethods || []) || !scopedArgs(args, r.ctx)) {
      return reply({ error: { code: "refused", message: "Request outside the allowed action scope" } });
    }
    r.seen.add(call_id);
    r.busy = true;
    try {
      const result = await r.host._rpc({ method, payload: args ?? {} }, 8000);
      if (r.current() && this.relay === r) await reply({ result });
      else await reply({ error: { code: "cancelled", message: "Action context changed" } });
    } catch {
      await reply({ error: { code: "failed", message: "Host call failed or timed out and may have run" } });
    } finally {
      r.busy = false;
    }
  }
}
