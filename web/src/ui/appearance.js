import { el, setChildren } from "./dom.js";
import { containsControlChars } from "../protocol.js";
import { fontOptions, styleWeight, WEIGHTS } from "../appearance.js";

// Query Local Font Access only after an explicit gesture. Keep the list
// inside this picker. Only the selected font becomes a saved preference.
function fontPicker(id, current, onPick) {
  const families = [
    ["Default", "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, monospace"],
    ["System monospace", "ui-monospace, monospace"],
    ...["JetBrains Mono", "Fira Code", "Cascadia Code", "DejaVu Sans Mono", "Menlo", "Consolas", "Courier New"]
      .map(name => [name, name + ", monospace"]),
  ];
  if (current && !families.some(([, value]) => value === current)) {
    let label = current;
    if (typeof current === "string" && current.endsWith('", monospace')) {
      try { label = JSON.parse(current.slice(0, -", monospace".length)); } catch { /* custom fallback */ }
    }
    families.push([label, current]);
  }
  const weights = new Map();
  const status = el("span", { role: "status", class: "rr-muted-sm" });
  const select = () => onPick(picker.value, [...(weights.get(picker.selectedOptions[0]?.text) || WEIGHTS)].sort((a,b) => a-b));
  const picker = el("select", {
    id, class: "rr-select", "aria-label": "Terminal font family",
    onChange: select,
  }, ...families.map(([text, value]) => el("option", { text, value, selected: current === value })));
  if (typeof window.queryLocalFonts !== "function") return picker;
  const load = el("button", {
    type: "button", class: "rr-btn sm", text: "Show installed fonts",
    onClick: async () => {
      load.disabled = true;
      try {
        const fonts = await window.queryLocalFonts();
        if (!picker.isConnected) return;
        const known = new Set(Array.from(picker.options, option => option.text));
        const values = new Set(Array.from(picker.options, option => option.value));
        for (const { family, style } of fonts) {
          if (!weights.has(family)) weights.set(family, new Set());
          weights.get(family).add(styleWeight(style));
        }
        const names = weights.keys();
        for (const text of [...names].sort()) {
          if (known.has(text) || typeof text !== "string" || !text || text.length > 128 || containsControlChars(text)) continue;
          const value = JSON.stringify(text) + ", monospace";
          if (!values.has(value)) picker.append(el("option", { text, value }));
        }
        status.textContent = "Installed fonts loaded.";
        load.hidden = true;
        if (weights.has(picker.selectedOptions[0]?.text)) select();
        picker.focus();
      } catch {
        status.textContent = "Font access was denied or unavailable. Check local font permission in site settings before retrying.";
        load.disabled = false;
        load.textContent = "Retry installed fonts";
      }
    },
  });
  return el("div", { class: "rr-font-picker" }, picker, load, status);
}

function select(label, current, entries, change) {
  return el("select", { class: "rr-select", "aria-label": label, onChange: e => change(e.target.value) },
    ...entries.map(([value, text]) => el("option", { value: String(value), text, selected: current === value })));
}

function fields(modal, prefix) {
  let next = 0;
  return (label, desc, control) => {
    control.id ||= prefix + "-" + next++;
    return modal._settingRow(label, desc, control, control.id);
  };
}

export function interfaceSettings(modal, prefix, s, update, revision) {
  const row = fields(modal, prefix);
  return [
    row("Rounded window corners", "Round floating terminal windows.", modal._checkbox("", "Rounded window corners",
      s.rounded, rounded => update({ rounded }))),
    row("If a program is running", "With Confirm Close enabled, skip the question only for verified idle shells on API 33+. Keep them for ten minutes.",
      modal._checkbox("", "If a program is running", s.confirmIfRunning, confirmIfRunning => update({ confirmIfRunning }))),
    row("Undo Close time limit", revision >= 33 ? "Programs keep running until the limit expires." :
      revision >= 20 ? "This host holds closed programs for one minute unless Off." : "This host cannot undo closes.",
      select("Undo Close time limit", s.undoSeconds, [[0, "Off"], [30, "30 seconds"], [60, "1 minute"], [120, "2 minutes"],
        [300, "5 minutes"]], v => update({ undoSeconds: Number(v) }))),
  ];
}

export function terminalAppearance(modal, id, s, update) {
  const row = fields(modal, id);
  const spec = fontOptions(s);
  const normal = select("Font weight", null, [], v => update({ fontWeight: Number(v) }));
  const bold = select("Bold weight", null, [], v => update({ boldWeight: Number(v) }));
  function populate(choices, selected, heavy) {
    const options = value => choices.map(w => el("option", { text: String(w), value: String(w), selected: w === value }));
    setChildren(normal, ...options(selected));
    setChildren(bold, el("option", { value: "0", text: "Automatic", selected: !heavy }), ...options(heavy));
  }
  populate(s.fontWeights?.length ? s.fontWeights : WEIGHTS, spec.weight, s.boldWeight);
  const family = fontPicker(id, s.fontFamily, (fontFamily, fontWeights) => {
    const closest = (a,b) => Math.abs(a - Number(normal.value)) - Math.abs(b - Number(normal.value));
    const fontWeight = [...fontWeights].sort(closest)[0];
    const boldWeight = fontWeights.includes(Number(bold.value)) ? Number(bold.value) : 0;
    populate(fontWeights, fontWeight, boldWeight);
    update({ fontFamily, fontWeights, fontWeight, boldWeight });
  });
  const custom = el("input", { type: "number", class: "rr-input", min: "400", max: "10000",
    disabled: s.blinkSpeed !== "custom", value: String(s.blinkMs), "aria-label": "Blink duration",
    onChange: e => {
      const blinkMs = Math.max(400, Math.min(10000, Math.round(Number(e.target.value) || 1000)));
      e.target.value = String(blinkMs);
      update({ blinkMs });
    } });
  const preview = el("span", { class: "rr-cursor-preview", "aria-hidden": "true" });
  const previewShape = shape => { preview.textContent = ["", "█", "▁", "▏"][shape]; };
  previewShape(s.cursorShape);
  return [
    modal._settingRow("Font Family", "Uses local fonts with a monospace fallback", family, id),
    row("Font weight", "Load installed fonts to list reported weights.", normal),
    row("Italic", "Use italic for ordinary text.", modal._checkbox("", "Italic", spec.italic, fontItalic => update({ fontItalic }))),
    row("Bold weight", "Automatic targets 300 above the ordinary weight.", bold),
    row("Fallback fonts", "Enter family names in order, separated by commas.", el("input", {
      class: "rr-input", type: "text", maxlength: "640", value: s.fallbackFonts || "", "aria-label": "Fallback fonts",
      onChange: e => update({ fallbackFonts: e.target.value }),
    })),
    row("Cursor", preview, select("Cursor shape", s.cursorShape, [[1, "Block"], [2, "Underline"], [3, "Bar"]],
      value => { previewShape(value); update({ cursorShape: Number(value) }); })),
    row("Force style", "Override the program’s cursor shape and steady cursor request.",
      modal._checkbox("", "Force style", s.forceCursor, forceCursor => update({ forceCursor }))),
    row("Blink speed", "Reduced motion keeps the cursor steady.", select("Blink speed", s.blinkSpeed,
      [["off", "Off"], ["slow", "Slow"], ["normal", "Normal"], ["fast", "Fast"], ["custom", "Custom"]],
      blinkSpeed => { custom.disabled = blinkSpeed !== "custom"; update({ blinkSpeed }); })),
    row("Blink duration", "One cycle in milliseconds, from 400 to 10,000.", custom),
  ];
}
