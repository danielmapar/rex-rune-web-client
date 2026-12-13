// Safe, zero-innerHTML DOM construction primitives and crisp inline SVG icon registry.
// `appendNodes` structurally ignores null / undefined / boolean children so literal "null"
// text nodes can NEVER leak into the UI.

const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_PATHS = {
  keyboard: ["M2 5h20v14H2z", "M5 9h.4m3 0h.4m3 0h.4m3 0h.4m3 0h.4", "M5 12h.4m3 0h.4m3 0h.4m3 0h.4m3 0h.4", "M8 15h8"],
  sidebar: ["M3 4h18v16H3z", "M9 4v16"],
  plus: ["M12 5v14", "M5 12h14"],
  close: ["M6 6l12 12", "M18 6l-12 12"],
  splitH: ["M3 4h18v16H3z", "M12 4v16"],
  splitV: ["M3 4h18v16H3z", "M3 12h18"],
  zoom: ["M4 9V4h5", "M20 9V4h-5", "M4 15v5h5", "M20 15v5h-5"],
  search: ["M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14z", "M20 20l-4.2-4.2"],
  command: ["M7 7a2 2 0 1 1 2 2H7V7z", "M17 7a2 2 0 1 0-2 2h2V7z", "M7 17a2 2 0 1 0 2-2H7v2z", "M17 17a2 2 0 1 1-2-2h2v2z", "M9 9h6v6H9z"],
  settings: ["M12 8.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 0 0 0-7z", "M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3a1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.6 1.6 0 0 0-1-1.5a1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8a1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.6 1.6 0 0 0 1.5-1a1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.6 1.6 0 0 0 1 1.5a1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.6 1.6 0 0 0-1.4 1z"],
  bell: ["M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9", "M13.73 21a2 2 0 0 1-3.46 0"],
  bellOff: ["M13.73 21a2 2 0 0 1-3.46 0", "M18.63 13A17.9 17.9 0 0 1 18 8a6 6 0 0 0-9.33-5", "M6.26 6.26A5.9 5.9 0 0 0 6 8c0 7-3 9-3 9h14", "M2 2l20 20"],
  refresh: ["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"],
  terminal: ["M4 17l6-5-6-5", "M12 19h8"],
  folder: ["M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"],
  edit: ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"],
  hand: ["M18 11V6a2 2 0 0 0-4 0v4", "M14 10V4a2 2 0 0 0-4 0v6", "M10 10.5V6a2 2 0 0 0-4 0v8", "M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2a8 8 0 0 1-6-2.7"],
  undo: ["M9 14L4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"],
  chevronLeft: ["M15 18l-6-6 6-6"],
  chevronRight: ["M9 18l6-6-6-6"],
  chevronUp: ["M18 15l-6-6-6 6"],
  chevronDown: ["M6 9l6 6 6-6"],
  minimize: ["M5 12h14"],
  float: ["M4 8h12v12H4z", "M8 4h12v12"],
  dock: ["M4 4h16v16H4z", "M4 14h16"],
  copy: ["M9 9h11v11H9z", "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"],
  ports: ["M4 6h16", "M4 12h16", "M4 18h16", "M8 6v12", "M16 6v12"],
  dots: ["M5 12h.01", "M12 12h.01", "M19 12h.01"],
  server: ["M3 4h18v6H3z", "M3 14h18v6H3z", "M7 7h.01", "M7 17h.01"],
};

/** Appends only real DOM nodes or non-empty strings/numbers, silently ignoring null/undefined/boolean. */
export function appendNodes(parent, ...children) {
  for (const child of children) {
    if (child === null || child === undefined || typeof child === "boolean") continue;
    if (Array.isArray(child)) {
      appendNodes(parent, ...child);
    } else if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }
  return parent;
}

/** Replaces all children of `parent` safely (never stringifies null/undefined/boolean). */
export function setChildren(parent, ...children) {
  parent.textContent = "";
  return appendNodes(parent, ...children);
}

/** Creates an HTMLElement with attributes, event listeners (`on*`), and safe children. */
export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "text") {
        node.textContent = String(v);
      } else if (k === "class" || k === "className") {
        node.className = String(v);
      } else if (k === "style" && typeof v === "object") {
        Object.assign(node.style, v);
      } else if (k === "dataset" && typeof v === "object") {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
        }
      } else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) {
        node.setAttribute(k, "");
        if (k in node) node[k] = true;
      } else {
        if (k === "value" && ("value" in node)) node.value = String(v);
        else if (k === "checked" && ("checked" in node)) node.checked = Boolean(v);
        else if (k === "selected" && ("selected" in node)) node.selected = Boolean(v);
        else node.setAttribute(k, String(v));
      }
    }
  }
  appendNodes(node, ...children);
  return node;
}

/** Creates a crisp inline SVG icon with `aria-hidden="true"`. */
export function icon(name, size = 14) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("rr-ico");
  const paths = ICON_PATHS[name] || ICON_PATHS.terminal;
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}
