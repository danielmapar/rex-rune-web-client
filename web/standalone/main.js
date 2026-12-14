import { mountRexRuneClient, GatewayRexTransport, MockRexTransport } from "../src/rex-rune-client.js";

// Strictly restrict query-string endpoints to same-origin paths (blocks scheme, protocol-relative //, and /./..// normalization bypasses).
export function safeSameOriginUrl(raw, fallback) {
  if (!raw || typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.startsWith("//") || trimmed.includes("\\") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return fallback;
  if (!trimmed.startsWith("/") && !trimmed.startsWith("./") && !trimmed.startsWith("../")) return fallback;
  try {
    const resolved = new URL(trimmed, window.location.href);
    if (resolved.origin !== window.location.origin) return fallback;
    if (resolved.pathname.startsWith("//")) return fallback;
    return `${resolved.pathname}${resolved.search}`;
  } catch {
    return fallback;
  }
}

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") || "mock";
const transport = mode === "gateway"
  ? new GatewayRexTransport({
      targetsUrl: safeSameOriginUrl(params.get("targets"), "/api/v2/terminal/targets.json"),
      wsBaseUrl: safeSameOriginUrl(params.get("ws"), "/api/v2/terminal/ws"),
    })
  : new MockRexTransport();

const app = mountRexRuneClient(document.getElementById("app"), {
  transport,
  manifestUrl: "../../dist/manifest.json",
  wasmUrl: safeSameOriginUrl(params.get("wasm"), "../../target/wasm32-unknown-unknown/release/rex_rune_wasm.wasm"),
  onTitleChange: (title) => { document.title = title; },
});
window.__rexRuneApp = app;
