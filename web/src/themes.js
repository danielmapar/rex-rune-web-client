// Rex Rune 0.19.0 Curated Theme Catalog (Midnight default + 17 dark & light palettes)
// plus Ghostty / JSON theme import support.

export const REX_THEMES = [
  {
    id: "midnight", name: "Midnight", dark: true,
    bg: "#0D1117", surface: "#131820", elevated: "#1A212C", border: "#263040",
    fg: "#E6EDF3", muted: "#8B949E", accent: "#58A6FF", warning: "#E3B341",
    danger: "#FF6B63", success: "#3FB950", cursor: "#58A6FF", selectionBg: "#264F78",
    ansi: ["#484F58", "#FF7B72", "#3FB950", "#D29922", "#58A6FF", "#BC8CFF", "#39C5CF", "#B1BAC4", "#6E7681", "#FFA198", "#56D364", "#E3B341", "#79C0FF", "#D2A8FF", "#56D4DD", "#F0F6FC"],
  },
  {
    id: "s2code-dark", name: "S2Code Dark", dark: true,
    bg: "#111318", surface: "#171A21", elevated: "#20242E", border: "#2D3342",
    fg: "#E2E8F0", muted: "#94A3B8", accent: "#60A5FA", warning: "#FBBF24",
    danger: "#F87171", success: "#4ADE80", cursor: "#60A5FA", selectionBg: "#1E3A5F",
    ansi: ["#334155", "#F87171", "#4ADE80", "#FBBF24", "#60A5FA", "#C084FC", "#22D3EE", "#CBD5E1", "#64748B", "#FCA5A5", "#86EFAC", "#FDE047", "#93C5FD", "#D8B4FE", "#67E8F9", "#F8FAFC"],
  },
  {
    id: "catppuccin-mocha", name: "Catppuccin Mocha", dark: true,
    bg: "#1E1E2E", surface: "#181825", elevated: "#313244", border: "#45475A",
    fg: "#CDD6F4", muted: "#A6ADC8", accent: "#B4BEFE", warning: "#F9E2AF",
    danger: "#F38BA8", success: "#A6E3A1", cursor: "#F5E0DC", selectionBg: "#45475A",
    ansi: ["#45475A", "#F38BA8", "#A6E3A1", "#F9E2AF", "#89B4FA", "#F5C2E7", "#94E2D5", "#BAC2DE", "#585B70", "#F7AEC2", "#C2ECBF", "#FCD682", "#AECCFC", "#F398DA", "#B1EAE1", "#A6ADC8"],
  },
  {
    id: "catppuccin-macchiato", name: "Catppuccin Macchiato", dark: true,
    bg: "#24273A", surface: "#1E2030", elevated: "#363A4F", border: "#494D64",
    fg: "#CAD3F5", muted: "#A5ADCB", accent: "#B7BDF8", warning: "#EED49F",
    danger: "#ED8796", success: "#A6DA95", cursor: "#F4DBD6", selectionBg: "#494D64",
    ansi: ["#494D64", "#ED8796", "#A6DA95", "#EED49F", "#8AADF4", "#F5BDE6", "#8BD5CA", "#B8C0E0", "#5B6078", "#F2A7B2", "#BDE3B0", "#F4E3C1", "#ADC5F7", "#F493DA", "#A5DED6", "#A5ADCB"],
  },
  {
    id: "catppuccin-frappe", name: "Catppuccin Frappe", dark: true,
    bg: "#303446", surface: "#292C3C", elevated: "#414559", border: "#51576D",
    fg: "#C6D0F5", muted: "#B5BFE2", accent: "#BABBF1", warning: "#E5C890",
    danger: "#F49EA0", success: "#A6D189", cursor: "#F2D5CF", selectionBg: "#51576D",
    ansi: ["#51576D", "#E78284", "#A6D189", "#E5C890", "#8CAAEE", "#F4B8E4", "#81C8BE", "#B5BFE2", "#626880", "#EDA0A2", "#B9DBA2", "#ECD7AE", "#ADC2F3", "#F38ED8", "#98D2CA", "#A5ADCE"],
  },
  {
    id: "gruvbox-dark", name: "Gruvbox Dark", dark: true,
    bg: "#282828", surface: "#1D2021", elevated: "#3C3836", border: "#504945",
    fg: "#EBDBB2", muted: "#B5A895", accent: "#8EC07C", warning: "#FABD2F",
    danger: "#FF8575", success: "#B8BB26", cursor: "#EBDBB2", selectionBg: "#504945",
    ansi: ["#282828", "#CC241D", "#98971A", "#D79921", "#458588", "#B16286", "#689D6A", "#A89984", "#928374", "#FB4934", "#B8BB26", "#FABD2F", "#83A598", "#D3869B", "#8EC07C", "#EBDBB2"],
  },
  {
    id: "abyssal-trench", name: "Abyssal Trench", dark: true,
    bg: "#06101A", surface: "#0D1720", elevated: "#16202A", border: "#25323D",
    fg: "#B8CDD9", muted: "#798A96", accent: "#4FE3C1", warning: "#D4B25E",
    danger: "#E26A6A", success: "#52C79A", cursor: "#4FE3C1", selectionBg: "#143349",
    ansi: ["#0E1C29", "#E26A6A", "#52C79A", "#D4B25E", "#4A90C9", "#9179C9", "#3FBDC9", "#9DB4C2", "#47606F", "#F18787", "#74DCB2", "#E6CA7F", "#6DABDD", "#AB95DC", "#64D5DF", "#DCEBF3"],
  },
  {
    id: "basalt-shore", name: "Basalt Shore", dark: true,
    bg: "#14181A", surface: "#1B1F21", elevated: "#25282A", border: "#33383A",
    fg: "#C8D3D3", muted: "#899292", accent: "#7FD8C4", warning: "#D2B071",
    danger: "#DD7A72", success: "#7CBFA0", cursor: "#7FD8C4", selectionBg: "#23393C",
    ansi: ["#1F2527", "#DD7A72", "#7CBFA0", "#D2B071", "#729FC0", "#A68FC0", "#66C2B5", "#A9B7B7", "#576466", "#EA948D", "#97D5B7", "#E3C78E", "#8FB8D4", "#BCAAD4", "#86D9CC", "#E5EDED"],
  },
  {
    id: "cathode-amber", name: "Cathode Amber", dark: true,
    bg: "#140F08", surface: "#1A160F", elevated: "#241F18", border: "#3A2F1E",
    fg: "#F0C88A", muted: "#9F845C", accent: "#FFB642", warning: "#FFE742",
    danger: "#E8763F", success: "#B8A83F", cursor: "#FFB642", selectionBg: "#4A3212",
    ansi: ["#241A0E", "#E8763F", "#B8A83F", "#FFB642", "#C98D4F", "#CF8A62", "#D4A852", "#CFA972", "#7A6238", "#F2925F", "#D0C05E", "#FFCC70", "#DCA86E", "#E2A67F", "#E7C077", "#FFE8C2"],
  },
  {
    id: "charcoal-atelier", name: "Charcoal Atelier", dark: true,
    bg: "#161616", surface: "#1D1D1D", elevated: "#262626", border: "#373635",
    fg: "#D6D2CC", muted: "#918E8A", accent: "#F07958", warning: "#CFBA7A",
    danger: "#EA7E60", success: "#9AAB84", cursor: "#E05D3A", selectionBg: "#3A3835",
    ansi: ["#222222", "#D96A4D", "#9AAB84", "#CFAE7A", "#8AA0B4", "#B193A8", "#8FAFA8", "#B5B1AB", "#5F5C58", "#E8886E", "#B3C39D", "#E0C493", "#A4B9CC", "#C8ADC0", "#A8C7C0", "#EFECE7"],
  },
  {
    id: "cinder-peak", name: "Cinder Peak", dark: true,
    bg: "#151011", surface: "#1C1718", elevated: "#252021", border: "#383030",
    fg: "#DDCCC6", muted: "#948784", accent: "#FF6B4A", warning: "#F0B94F",
    danger: "#F25C4A", success: "#97AD72", cursor: "#FF6B4A", selectionBg: "#45262A",
    ansi: ["#231A1B", "#F25C4A", "#97AD72", "#F0A04F", "#9188C4", "#D47A94", "#8FB2A8", "#C0B0AB", "#6D5A58", "#FF7F68", "#B1C58D", "#FCBA70", "#ABA3D6", "#E596AC", "#A9CABF", "#F2E7E3"],
  },
  {
    id: "cobalt-foundry", name: "Cobalt Foundry", dark: true,
    bg: "#10151C", surface: "#171C22", elevated: "#20252C", border: "#2F363E",
    fg: "#C2CEDB", muted: "#848E99", accent: "#4FA8FF", warning: "#D4A95F",
    danger: "#E57373", success: "#81B366", cursor: "#4FA8FF", selectionBg: "#1F3A5C",
    ansi: ["#1A2129", "#E57373", "#81B366", "#D4A95F", "#4F95E0", "#9D85CF", "#56B3C4", "#A2B0BE", "#56626F", "#EF8F8F", "#9CC983", "#E5C07E", "#74AEEC", "#B5A0E0", "#78CBDA", "#E2EAF2"],
  },
  {
    id: "tokyo-night", name: "Tokyo Night", dark: true,
    bg: "#1A1B26", surface: "#16161E", elevated: "#24283B", border: "#3B4261",
    fg: "#C0CAF5", muted: "#7AA2F7", accent: "#7AA2F7", warning: "#E0AF68",
    danger: "#F7768E", success: "#9ECE6A", cursor: "#C0CAF5", selectionBg: "#33467C",
    ansi: ["#15161E", "#F7768E", "#9ECE6A", "#E0AF68", "#7AA2F7", "#BB9AF7", "#7DCFFF", "#A9B1D6", "#414868", "#F7768E", "#9ECE6A", "#E0AF68", "#7AA2F7", "#BB9AF7", "#7DCFFF", "#C0CAF5"],
  },
  {
    id: "dracula", name: "Dracula", dark: true,
    bg: "#282A36", surface: "#21222C", elevated: "#343746", border: "#44475A",
    fg: "#F8F8F2", muted: "#98A4C7", accent: "#BD93F9", warning: "#F1FA8C",
    danger: "#FF7A7A", success: "#50FA7B", cursor: "#F8F8F2", selectionBg: "#44475A",
    ansi: ["#21222C", "#FF5555", "#50FA7B", "#F1FA8C", "#BD93F9", "#FF79C6", "#8BE9FD", "#F8F8F2", "#6272A4", "#FF6E6E", "#69FF94", "#FFFFA5", "#D6ACFF", "#FF92DF", "#A4FFFF", "#FFFFFF"],
  },
  {
    id: "nord", name: "Nord", dark: true,
    bg: "#2E3440", surface: "#242933", elevated: "#3B4252", border: "#4C566A",
    fg: "#ECEFF4", muted: "#88C0D0", accent: "#88C0D0", warning: "#EBCB8B",
    danger: "#F299A1", success: "#A3BE8C", cursor: "#D8DEE9", selectionBg: "#434C5E",
    ansi: ["#3B4252", "#BF616A", "#A3BE8C", "#EBCB8B", "#81A1C1", "#B48EAD", "#88C0D0", "#E5E9F0", "#4C566A", "#BF616A", "#A3BE8C", "#EBCB8B", "#81A1C1", "#B48EAD", "#8FBCBB", "#ECEFF4"],
  },
  {
    id: "rose-pine", name: "Rose Pine", dark: true,
    bg: "#191724", surface: "#1F1D2E", elevated: "#26233A", border: "#403D52",
    fg: "#E0DEF4", muted: "#908CAA", accent: "#C4A7E7", warning: "#F6C177",
    danger: "#EB6F92", success: "#9CCFD8", cursor: "#E0DEF4", selectionBg: "#403D52",
    ansi: ["#26233A", "#EB6F92", "#31748F", "#F6C177", "#9CCFD8", "#C4A7E7", "#EBBCBA", "#E0DEF4", "#6E6A86", "#EB6F92", "#31748F", "#F6C177", "#9CCFD8", "#C4A7E7", "#EBBCBA", "#E0DEF4"],
  },
  {
    id: "paper-light", name: "Paper Light", dark: false,
    bg: "#F7F8FA", surface: "#FFFFFF", elevated: "#EDF0F5", border: "#D0D7DE",
    fg: "#1F2328", muted: "#57606A", accent: "#0550AE", warning: "#8A5300",
    danger: "#B61924", success: "#116329", cursor: "#0550AE", selectionBg: "#BBDFFF",
    ansi: ["#24292F", "#CF222E", "#116329", "#4D2D00", "#0969DA", "#8250DF", "#1B7C83", "#6E7781", "#57606A", "#A40E26", "#1A7F37", "#633C01", "#218BFF", "#A475F9", "#3192AA", "#8C959F"],
  },
  {
    id: "catppuccin-latte", name: "Catppuccin Latte", dark: false,
    bg: "#EFF1F5", surface: "#E6E9EF", elevated: "#DCE0E8", border: "#BCC0CC",
    fg: "#4C4F69", muted: "#5C5F77", accent: "#1752C9", warning: "#8A4F00",
    danger: "#A50A2B", success: "#1B6615", cursor: "#DC8A78", selectionBg: "#ACB0BE",
    ansi: ["#5C5F77", "#D20F39", "#40A02B", "#DF8E1D", "#1E66F5", "#EA76CB", "#179299", "#ACB0BE", "#6C6F85", "#D20F39", "#40A02B", "#DF8E1D", "#1E66F5", "#EA76CB", "#179299", "#BCC0CC"],
  },
];

export function getThemeById(id) {
  return REX_THEMES.find((t) => t.id === id) || REX_THEMES[0];
}

/** Applies a Rex Rune theme onto CSS custom properties of `rootEl`. */
export function applyThemeCssVars(rootEl, theme) {
  if (!rootEl || !theme) return;
  const s = rootEl.style;
  s.setProperty("--rr-bg", theme.bg);
  s.setProperty("--rr-surface", theme.surface);
  s.setProperty("--rr-elevated", theme.elevated);
  s.setProperty("--rr-border", theme.border);
  s.setProperty("--rr-fg", theme.fg);
  s.setProperty("--rr-muted", theme.muted);
  s.setProperty("--rr-accent", theme.accent);
  s.setProperty("--rr-warning", theme.warning);
  s.setProperty("--rr-danger", theme.danger);
  s.setProperty("--rr-success", theme.success);
  s.setProperty("--rr-cursor", theme.cursor || theme.accent);
  s.setProperty("--rr-sel", theme.selectionBg || "#264F78");
  rootEl.dataset.themeMode = theme.dark ? "dark" : "light";
}

/** Parses Ghostty text theme format (`background = #...`, `palette = 0=#...`). */
export function parseGhosttyTheme(text, fallbackName = "Imported Theme") {
  const base = structuredClone(REX_THEMES[0]);
  base.id = `custom-${Date.now().toString(36)}`;
  base.name = fallbackName;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().toLowerCase();
    const v = line.slice(eq + 1).trim();
    if (k === "background" && /^#[0-9a-f]{6}$/i.test(v)) base.bg = v;
    else if (k === "foreground" && /^#[0-9a-f]{6}$/i.test(v)) base.fg = v;
    else if (k === "cursor-color" && /^#[0-9a-f]{6}$/i.test(v)) base.cursor = v;
    else if (k === "selection-background" && /^#[0-9a-f]{6}$/i.test(v)) base.selectionBg = v;
    else if (k === "palette") {
      const m = /^(\d+)\s*=\s*(#[0-9a-f]{6})$/i.exec(v);
      if (m) {
        const idx = Number(m[1]);
        if (idx >= 0 && idx < 16) base.ansi[idx] = m[2];
      }
    }
  }
  return base;
}
