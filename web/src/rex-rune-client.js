// Public decoupled library entrypoint for Rex Rune Web Client.
// Consumed both by standalone deployments and embedded host applications.

import { RexRuneWorkspace } from "./ui/workspace.js";
export { CLIENT_VERSION } from "./updates.js";
export { GatewayRexTransport, MockRexTransport, filterTargets } from "./transport.js";
export { REX_THEMES, getThemeById, parseGhosttyTheme } from "./themes.js";
export { loadRexRuneWasm } from "./wasm-bridge.js";
export {
  MIN_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  SHELL_LAYOUT,
  clampSplitRatio,
  collectWindowBlocks,
  firstLeafBlockId,
  getActiveWindow,
  getFloatingLayers,
  getSessionId,
  getSessionWindows,
  getTiledLayer,
  getWindowId,
  getZoomedBlockId,
  lastLeafBlockId,
  resizeAnchorsForSplit,
  resolveRenderLayout,
  rexRpc,
} from "./rex-schema.js";
export {
  FRAME_INPUT,
  FRAME_OUTPUT,
  CLOSE_REAUTH_REQUIRED,
  containsControlChars,
  decodeBinaryFrame,
  decodeRexPwdUrl,
  encodeInputFrame,
  encodeKeyEvent,
  fuzzyScore,
  hasEmbeddedCredentials,
  isSafeTerminalLink,
  needsPasteConfirm,
  parseOsc7501,
  resolveSessionLabel,
  resolveTabLabel,
  sanitizeDisplayText,
  sanitizePasteText,
  shellQuoteArg,
} from "./protocol.js";

/**
 * Mounts a full Rex Rune Web browser terminal workspace into `container`.
 *
 * @param {HTMLElement} container
 * @param {object} options
 * @param {object} options.transport - GatewayRexTransport, MockRexTransport, or custom adapter
 * @param {string|Uint8Array} [options.wasmUrl] - URL or raw bytes of rex_rune_wasm.wasm
 * @param {string} [options.manifestUrl] Same-origin web client deployment manifest for Settings → Updates.
 * @param {string[]} [options.configTargets] Trusted targets supporting client.keymap and config RPCs.
 * @param {string} [options.localTargetId] Trusted local target, already connected in a slot.
 * @param {string[]} [options.relayMethods] Methods authorized for local custom actions on the selected host.
 * @param {function} [options.onToast]
 * @param {function} [options.onAttentionChange]
 * @param {function} [options.onTitleChange]
 * @param {function} [options.onStateChange] Receives { state, detail } for transport state changes.
 * @param {function} [options.onViewportChange] Host sizes its shell synchronously using
 *   { height, offsetTop, scale, keyboardOpen }. Restore normal layout when keyboardOpen is false.
 * @param {object} [options.initialSettings]
 */
export function mountRexRuneClient(container, options = {}) {
  return new RexRuneWorkspace(container, options);
}
