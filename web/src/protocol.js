// Pure Rex protocol helpers, binary frame codecs, and security guards.
// Zero DOM dependencies so every helper is unit-tested cleanly in Node and browser.

import { collectWindowBlocks, getSessionId, SHELL_LAYOUT } from "./rex-schema.js";

export { collectWindowBlocks, SHELL_LAYOUT };

export const FRAME_OUTPUT = 0x01;
export const FRAME_INPUT = 0x02;
export const CLOSE_REAUTH_REQUIRED = 4401;
export const MAX_PASTE_CONFIRM_CHARS = 2048;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Matches C0/C1 control characters and BiDi isolate/override characters.
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;
// Matches C0/C1 EXCEPT tab (\x09), LF (\x0A), CR (\x0D), plus BiDi override characters.
const PASTE_UNSAFE_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;

/** Encodes a browser -> gateway binary PTY input frame: [0x02, idLen, ...idUtf8, ...payload]. */
export function encodeInputFrame(blockId, input) {
  const idBytes = textEncoder.encode(String(blockId || ""));
  if (!idBytes.length || idBytes.length > 255) return null;
  const payload = input instanceof Uint8Array ? input : textEncoder.encode(String(input ?? ""));
  if (!payload.length) return null;
  const out = new Uint8Array(2 + idBytes.length + payload.length);
  out[0] = FRAME_INPUT;
  out[1] = idBytes.length;
  out.set(idBytes, 2);
  out.set(payload, 2 + idBytes.length);
  return out;
}

/** Decodes a gateway -> browser binary PTY output frame (`0x01`). */
export function decodeBinaryFrame(raw) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.length < 2 || bytes[0] !== FRAME_OUTPUT) return null;
  const idLen = bytes[1];
  if (!idLen || bytes.length < 2 + idLen) return null;
  const blockId = textDecoder.decode(bytes.subarray(2, 2 + idLen));
  const data = bytes.subarray(2 + idLen);
  return { kind: FRAME_OUTPUT, blockId, data };
}

/** Allows ONLY http: and https: URLs for clickable terminal links. */
export function isSafeTerminalLink(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/** Returns true when a URL carries embedded credentials (`user@host`) that may spoof a destination. */
export function hasEmbeddedCredentials(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

/** Strips all control & BiDi spoofing characters from untrusted UI labels, titles, and paths. */
export function sanitizeDisplayText(text, fallback = "") {
  if (text === null || text === undefined) return fallback;
  const cleaned = String(text).replace(CONTROL_AND_BIDI_RE, "").trim();
  return cleaned || fallback;
}

/** Returns true if `text` contains any control/BiDi character unsafe to type into a shell. */
export function containsControlChars(text) {
  if (typeof text !== "string") return true;
  CONTROL_AND_BIDI_RE.lastIndex = 0;
  return CONTROL_AND_BIDI_RE.test(text);
}

/**
 * Decodes Rex 1.0.1 `pwd` values (which are `file://host/path` URLs) into clean local paths.
 * Returns `""` if the URL scheme is unsupported or malformed.
 */
export function decodeRexPwdUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("/")) return s;
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol !== "file:") return "";
      return decodeURIComponent(u.pathname || "/");
    } catch {
      return "";
    }
  }
  return "";
}

/** POSIX single-quotes an argument safely so shell metacharacters (including `=`) cannot alter command semantics. */
export function shellQuoteArg(arg) {
  const s = String(arg ?? "");
  if (!s.length) return "''";
  if (/^[a-zA-Z0-9_./:+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Strips C0/C1 control sequences (including ESC `\x1b` which could break out of bracketed paste!)
 * and BiDi overrides while keeping printable characters, Tab, LF, and CR.
 * Returns `{ text, stripped }`.
 */
export function sanitizePasteText(raw) {
  const src = String(raw ?? "");
  const text = src.replace(PASTE_UNSAFE_RE, "");
  return { text, stripped: text.length !== src.length };
}

/** Returns true if a paste should prompt confirmation before sending. */
export function needsPasteConfirm(text, stripped = false) {
  const s = String(text ?? "");
  if (!s.length) return false;
  return stripped || s.includes("\n") || s.includes("\r") || s.length > MAX_PASTE_CONFIRM_CHARS;
}

/** Formats a tab display name cleanly (never returns "null" or "undefined" or BiDi overrides). */
export function resolveTabLabel(win, index = 0) {
  const wLbl = sanitizeDisplayText(win?.label);
  if (wLbl) return wLbl;
  const blocks = collectWindowBlocks(win);
  for (const b of blocks) {
    const bLbl = sanitizeDisplayText(b?.label) || sanitizeDisplayText(b?.title) || sanitizeDisplayText(b?.process);
    if (bLbl) return bLbl;
  }
  return `Tab ${index + 1}`;
}

/** Formats a session display name cleanly (never returns "null" or "undefined"). */
export function resolveSessionLabel(session, index = 0) {
  const sLbl = sanitizeDisplayText(session?.label);
  if (sLbl) return sLbl;
  const sid = sanitizeDisplayText(getSessionId(session));
  if (sid) return `Session ${sid.replace(/^session:/, "").slice(0, 6)}`;
  return `Session ${index + 1}`;
}

/** Safely decodes standard or URL-safe base64 UTF-8 used by real Rex 1.0.1 OSC 7501 `title`/`msg` fields. */
function decodeBase64Utf8Strict(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  try {
    const norm = s.replace(/-/g, "+").replace(/_/g, "/");
    if (norm.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(norm)) return null;
    if (norm.includes("=") && norm.length % 4 !== 0) return null;
    const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
    let decoded;
    if (typeof atob === "function") {
      const bin = atob(padded);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } else if (typeof Buffer !== "undefined") {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(padded, "base64"));
    } else {
      return null;
    }
    if (/[\x00-\x1f\x7f-\x9f]/.test(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

function isValidOsc7501Id(id) {
  if (!id) return true; // empty string = root record
  return /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(id);
}

/** Strict state mapper for raw OSC 7501 reports (returns `null` on missing/unknown states per Rex OSC 7501 spec). */
function parseRawOsc7501State(raw) {
  const s = String(raw ?? "").toLowerCase().trim();
  if (!s) return null;
  if (s === "clear") return { state: "idle", clear: true };
  if (s === "idle") return { state: "idle", clear: false };
  if (["blocked", "needs_input", "needs_you", "waiting", "approval", "prompt", "attention"].includes(s)) {
    return { state: "waiting", clear: false };
  }
  if (["error", "failed", "failure", "crash"].includes(s)) return { state: "error", clear: false };
  if (["paused", "pause", "suspended"].includes(s)) return { state: "paused", clear: false };
  if (["done", "finished", "complete", "completed", "success"].includes(s)) return { state: "done", clear: false };
  if (["working", "running", "busy", "active"].includes(s)) return { state: "working", clear: false };
  return null;
}

/**
 * Normalizes Rex 1.0.1 `progress_report` state values (string enum `"remove"|"set"|"error"|"indeterminate"|"pause"`
 * or numeric OSC 9;4 codes `0..4`) into canonical numeric state `0..4`.
 */
export function normalizeProgressState(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.min(4, Math.trunc(raw)));
  }
  const s = String(raw ?? "").toLowerCase().trim();
  if (!s || s === "remove" || s === "none" || s === "clear" || s === "0") return 0;
  if (s === "set" || s === "normal" || s === "default" || s === "1") return 1;
  if (s === "error" || s === "fail" || s === "failed" || s === "2") return 2;
  if (s === "indeterminate" || s === "busy" || s === "3") return 3;
  if (s === "pause" || s === "paused" || s === "warning" || s === "4") return 4;
  return 0;
}

/**
 * Parses OSC 7501 Rex program activity payloads per the Rex program-status specification:
 * - Official Rex 1.0.1 colon-separated `id=...:state=blocked|working|done|idle|error|clear:kind=...:title=<b64>:msg=<b64>`
 * - Legacy semicolon-separated `key=value` pairs & JSON `{ id, state, title/label, msg/detail }`
 * - Ignores support queries (`?`), missing/unknown states, invalid IDs, control characters, and malformed base64 (`null`).
 */
export function parseOsc7501(raw) {
  const rawStr = String(raw ?? "");
  // Validate C0, DEL, and C1 controls on the original payload BEFORE trimming (S3-R7-P3-3 / S4-R8-P3-01).
  if (/[\x00-\x1f\x7f-\x9f]/.test(rawStr)) return null;
  const s = rawStr.trim();
  // Support queries (`?`) are non-report payloads and must be discarded (S3-R6-P2-1).
  if (!s || s.startsWith("?")) return null;
  if (s.toLowerCase() === "clear") {
    return { id: "", state: "idle", label: "", detail: "", clear: true, ts: Date.now() };
  }
  if (s.startsWith("{")) {
    try {
      const obj = JSON.parse(s);
      if (!obj || typeof obj !== "object") return null;
      const id = String(obj.id ?? "");
      if (!isValidOsc7501Id(id)) return null;
      const mapped = parseRawOsc7501State(obj.state ?? obj.status);
      if (!mapped) return null;
      return {
        id,
        state: mapped.state,
        label: sanitizeDisplayText(obj.title || obj.label || obj.effective_app || obj.app || ""),
        detail: sanitizeDisplayText(obj.msg || obj.detail || obj.message || ""),
        clear: mapped.clear,
        ts: Date.now(),
      };
    } catch {
      return null;
    }
  }
  const fields = {};
  let hasClear = false;
  // Detect delimiter cleanly: legacy `;`-separated reports vs official Rex 1.0.1 `:`-separated grammar (with base64 `title`/`msg`).
  const hasSemiKv =
    s.includes(";") &&
    /(?:^|;)\s*(?:state|status|id|kind|app|label|detail|message|title|msg|clear)(?:=|$|;)/i.test(s);
  const isColonGrammar =
    !hasSemiKv &&
    (/(?:^|:)(?:state|id|kind|app|title|msg|progress)=/i.test(s) || /(?:^|:)clear(?:$|:)/i.test(s));
  const sep = isColonGrammar ? ":" : ";";
  for (const part of s.split(sep)) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      const k = part.slice(0, eq).trim().toLowerCase();
      const v = part.slice(eq + 1).trim();
      fields[k] = v;
    } else if (part.trim().toLowerCase() === "clear") {
      hasClear = true;
    }
  }
  const id = String(fields.id ?? "");
  if (!isValidOsc7501Id(id)) return null;

  let state = "idle";
  let clear = hasClear;
  if (!hasClear) {
    const rawState = fields.state !== undefined ? fields.state : fields.status;
    const mapped = parseRawOsc7501State(rawState);
    if (!mapped) return null; // Missing or unknown state MUST be ignored per Rex OSC 7501 spec (S3-R7-P2-2)!
    state = mapped.state;
    clear = mapped.clear;
  }

  let rawTitle = "";
  if (fields.title !== undefined) {
    if (isColonGrammar) {
      const dec = decodeBase64Utf8Strict(fields.title);
      if (dec === null) return null; // Discard malformed base64 reports (S3-R7-P3-3)!
      rawTitle = dec;
    } else {
      rawTitle = fields.title;
    }
  } else {
    rawTitle = fields.label || fields.app || "";
  }

  let rawMsg = "";
  if (fields.msg !== undefined) {
    if (isColonGrammar) {
      const dec = decodeBase64Utf8Strict(fields.msg);
      if (dec === null) return null; // Discard malformed base64 reports (S3-R7-P3-3)!
      rawMsg = dec;
    } else {
      rawMsg = fields.msg;
    }
  } else {
    rawMsg = fields.detail || fields.message || "";
  }

  return {
    id,
    state,
    label: sanitizeDisplayText(rawTitle),
    detail: sanitizeDisplayText(rawMsg),
    clear,
    ts: Date.now(),
  };
}

export function normalizeActivityState(raw) {
  const s = String(raw || "").toLowerCase().trim();
  if (["blocked", "needs_input", "needs_you", "waiting", "approval", "prompt", "attention"].includes(s)) return "waiting";
  if (["error", "failed", "failure", "crash"].includes(s)) return "error";
  if (["paused", "pause", "suspended"].includes(s)) return "paused";
  if (["done", "finished", "complete", "completed", "success"].includes(s)) return "done";
  if (["working", "running", "busy", "active"].includes(s)) return "working";
  return "idle";
}

/** Fast V8-native subsequence fuzzy scorer (benchmarked 8x faster than single-call WASM bridge). */
export function fuzzyScore(needle, haystack) {
  if (!needle) return 0;
  const nl = needle.toLowerCase();
  const hl = String(haystack || "").toLowerCase();
  const nLen = nl.length;
  const hLen = hl.length;
  if (nLen > hLen) return null;

  let ni = 0;
  let score = 0;
  let consecutive = 0;
  let prev = -2;
  let target = nl.charCodeAt(0);

  for (let hi = 0; hi < hLen; hi++) {
    if (hl.charCodeAt(hi) === target) {
      let bonus = 10;
      if (hi === 0) {
        bonus += 24;
      } else {
        const p = hl.charCodeAt(hi - 1);
        if (p === 32 || p === 45 || p === 95 || p === 47 || p === 58 || p === 46) {
          bonus += 18;
        }
      }
      if (prev === hi - 1) {
        consecutive++;
        bonus += 12 * Math.min(consecutive, 4);
      } else {
        consecutive = 0;
        if (prev >= 0) bonus -= Math.min(hi - prev - 1, 8);
      }
      score += bonus;
      prev = hi;
      ni++;
      if (ni === nLen) {
        return score - Math.min(hLen - nLen, 40);
      }
      target = nl.charCodeAt(ni);
    }
  }
  return null;
}

/** Encodes a browser KeyboardEvent into VT/xterm terminal input bytes (AltGraph & Ctrl+2..8 safe). */
export function encodeKeyEvent(ev, { appCursor = false } = {}) {
  if (ev.metaKey || ev.isComposing || ev.keyCode === 229) return null;
  const key = ev.key;
  const isAltGraph = typeof ev.getModifierState === "function" && ev.getModifierState("AltGraph");
  // On European/Windows keyboards, AltGr sets both ctrlKey and altKey for printable chars (`[`, `@`, `{`).
  if (isAltGraph && key && key.length === 1) {
    return key;
  }

  const ctrl = ev.ctrlKey;
  const alt = ev.altKey;
  const shift = ev.shiftKey;

  const modNum = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  const csiMod = (code, suffix = "~") => (modNum > 1 ? `\x1b[${code};${modNum}${suffix}` : `\x1b[${code}${suffix}`);
  const arrow = (letter) => {
    if (modNum > 1) return `\x1b[1;${modNum}${letter}`;
    return appCursor ? `\x1bO${letter}` : `\x1b[${letter}`;
  };

  switch (key) {
    case "Enter": return alt ? "\x1b\r" : "\r";
    case "Backspace": return ctrl ? "\x08" : (alt ? "\x1b\x7f" : "\x7f");
    case "Tab": return shift ? "\x1b[Z" : "\t";
    case "Escape": return "\x1b";
    case "ArrowUp": return arrow("A");
    case "ArrowDown": return arrow("B");
    case "ArrowRight": return arrow("C");
    case "ArrowLeft": return arrow("D");
    case "Home": return modNum > 1 ? `\x1b[1;${modNum}H` : (appCursor ? "\x1bOH" : "\x1b[H");
    case "End": return modNum > 1 ? `\x1b[1;${modNum}F` : (appCursor ? "\x1bOF" : "\x1b[F");
    case "Insert": return csiMod("2");
    case "Delete": return csiMod("3");
    case "PageUp": return csiMod("5");
    case "PageDown": return csiMod("6");
    case "F1": return modNum > 1 ? `\x1b[1;${modNum}P` : "\x1bOP";
    case "F2": return modNum > 1 ? `\x1b[1;${modNum}Q` : "\x1bOQ";
    case "F3": return modNum > 1 ? `\x1b[1;${modNum}R` : "\x1bOR";
    case "F4": return modNum > 1 ? `\x1b[1;${modNum}S` : "\x1bOS";
    case "F5": return csiMod("15");
    case "F6": return csiMod("17");
    case "F7": return csiMod("18");
    case "F8": return csiMod("19");
    case "F9": return csiMod("20");
    case "F10": return csiMod("21");
    case "F11": return csiMod("23");
    case "F12": return csiMod("24");
    default: break;
  }

  if (ctrl && key.length === 1) {
    const code = key.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) {
      const ch = String.fromCharCode(code - 64);
      return alt ? `\x1b${ch}` : ch;
    }
    const ctrlMap = {
      " ": "\x00",
      "2": "\x00",
      "3": "\x1b",
      "4": "\x1c",
      "5": "\x1d",
      "6": "\x1e",
      "7": "\x1f",
      "8": "\x7f",
      "/": "\x1f",
      "-": "\x1f",
    };
    if (ctrlMap[key] !== undefined) {
      return alt ? `\x1b${ctrlMap[key]}` : ctrlMap[key];
    }
    // Never fall through unhandled Ctrl chords as literal ASCII!
    return null;
  }

  if (!ctrl && (key.length === 1 || key.length === 2 && key.codePointAt(0) > 0xffff)) {
    return alt ? `\x1b${key}` : key;
  }
  return null;
}
