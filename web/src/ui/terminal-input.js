import { rexRpc } from "../rex-schema.js";
import { MODE_BRACKETED_PASTE } from "../wasm-bridge.js";
import { containsControlChars, needsPasteConfirm, sanitizePasteText } from "../protocol.js";

// Translate the browser's overlapping key, edit and composition streams into
// one terminal operation per edit. An edit belongs to the pane where it began.
const EDIT_KEYS = {
  deleteContentBackward: "Backspace", deleteContentForward: "Delete",
  deleteWordBackward: "Ctrl+W", deleteSoftLineBackward: "Ctrl+U",
  insertLineBreak: "Enter", insertParagraph: "Enter",
};

export class TerminalInput {
  constructor(app) {
    this.app = app;
    this.sink = app.imeEl;
    this.word = "";
    this.sink.addEventListener("beforeinput", ev => this.before(ev));
    this.sink.addEventListener("input", ev => this.input(ev));
    this.sink.addEventListener("compositionstart", () => {
      this.stopRepeat();
      this.echo = this.commitEcho = this.pending = null;
      this.composition = { origin: app._inputContext() };
    });
    this.sink.addEventListener("compositionend", ev => {
      const commit = this.composition;
      this.composition = null;
      const data = ev.data ?? this.sink.value;
      if (app._validInput(commit?.origin)) {
        this.clearWord();
        if (data) app._sendText(data);
      } else {
        this.sink.value = this.word;
      }
      // WebKit can reinsert the old commit after another keydown. Keep its
      // duplicate guard independent of the intervening key's edit events.
      this.commitEcho = data;
      clearTimeout(this.commitTimer);
      this.commitTimer = setTimeout(() => { this.commitEcho = null; }, 0);
    });
  }

  clearWord() {
    this.word = this.sink.value = "";
  }

  reset() {
    this.stopRepeat();
    // Only invalidate this commit. The next pane can already receive edits.
    if (this.composition) this.composition.origin = null;
    this.clearWord();
  }

  markEcho(key) {
    // Adjacent browser events for this edit only. A later independent edit
    // can legitimately insert the exact same character again.
    this.echo = key;
    clearTimeout(this.echoTimer);
    this.echoTimer = setTimeout(() => { this.echo = null; }, 0);
  }

  edit(key) {
    // Word and line deletion are IME editing operations, not shortcuts.
    if (key.startsWith("Ctrl+")) {
      return this.app._sendVirtualKey({ key: key.slice(-1).toLowerCase(), ctrlKey: true, shortcut: true }, false);
    }
    return this.app._sendVirtualKey({ key });
  }

  before(ev) {
    if (ev.isComposing || this.composition?.origin || /Composition/.test(ev.inputType)) return;
    const key = EDIT_KEYS[ev.inputType];
    const data = key || ev.data;
    const duplicate = this.echo && this.echo === data;
    // With null event.data, compare the value after the browser inserts it.
    if (data && !duplicate) this.echo = null;
    this.pending = { origin: this.app._inputContext(), skip: duplicate || Boolean(key) };
    if (!data && this.commitEcho) {
      const { value, selectionStart, selectionEnd } = this.sink;
      this.pending.reinsertion = value.slice(0, selectionStart) + this.commitEcho + value.slice(selectionEnd);
    }
    if (duplicate || key) {
      if (ev.cancelable) ev.preventDefault();
      if (!duplicate) this.edit(key);
      else this.echo = null;
      this.clearWord();
      if (ev.cancelable) this.pending = null;
    }
  }

  input(ev) {
    if (ev.isComposing || this.composition?.origin) return;
    // compositionend is the only authority for committed composition text,
    // including late insertion events from an invalidated context.
    // Engines without insertFromComposition may expose an empty inputType.
    // A null-data insertion can replace the sink or be spliced into a word
    // retained for autocorrection. In both cases restore the current word.
    const value = this.sink.value;
    const reinserted = this.commitEcho && (!ev.inputType || ev.inputType.startsWith("insert")) &&
      (ev.data == null
        ? value === this.commitEcho || value === this.word + this.commitEcho || value === this.pending?.reinsertion
        : ev.data === this.commitEcho);
    if (/Composition/.test(ev.inputType) || (this.composition && !ev.inputType) || reinserted) {
      if (reinserted && !/Composition/.test(ev.inputType)) this.commitEcho = null;
      this.pending = null;
      this.sink.value = this.word;
      return;
    }
    const key = EDIT_KEYS[ev.inputType];
    const pending = this.pending;
    this.pending = null;
    const echo = this.echo;
    this.echo = null;
    if ((pending && (pending.skip || !this.app._validInput(pending.origin))) ||
        (echo && echo === (key || ev.data || value))) {
      this.clearWord();
      return;
    }
    if (key) {
      this.clearWord();
      this.edit(key);
      return;
    }
    const app = this.app;
    const origin = app._inputContext();
    if (!origin) return this.clearWord();
    // Dictation, Scan Text and drops can bypass the DOM paste event.
    const data = ev.data ?? (value.startsWith(this.word) ? value.slice(this.word.length) : value);
    if (/^insertFrom/.test(ev.inputType) || containsControlChars(data) || containsControlChars(value)) {
      this.clearWord();
      if (data && !origin.copy) app._pasteIntoBlock(origin.pane.blockId, data);
      return;
    }
    // Keep only the current word when predictions are requested. A replacement
    // edits that word, never text preceding it or a different terminal's line.
    if (app.settings.autocorrect && !origin.copy && !app.keyBar.hasModifiers() && !app.config.routesText(data) && value) {
      this.applyWord(value, origin);
    } else {
      this.clearWord();
      app._sendText(data);
    }
  }

  applyWord(value, origin) {
    const old = Array.from(this.word), next = Array.from(value);
    let i = 0;
    while (i < old.length && old[i] === next[i]) i++;
    const changes = "\x7f".repeat(old.length - i) + next.slice(i).join("");
    if (changes && !this.app._sendPtyInput(origin.pane.blockId, changes)) return this.clearWord();
    this.word = value.match(/[\p{L}\p{M}'’]{1,64}$/u)?.[0] || "";
    if (this.sink.value !== this.word) this.sink.value = this.word;
    return true;
  }

  stopRepeat() {
    clearTimeout(this.repeatTimer);
    this.held = this.heldOrigin = null;
  }

  keydown(ev) {
    const app = this.app;
    const s = app.settings;
    if (this.composition?.origin || ev.key === "Unidentified" || ev.key === "Dead") return;
    const origin = app._inputContext();
    if (!origin) return;
    this.echo = this.pending = null;
    const letter = /^Key[A-Z]$/.test(ev.code);
    const printable = Array.from(ev.key || "").length === 1;
    const code = ev.code || ev.key;
    const sticky = app.keyBar.hasModifiers();
    const repeatable = Boolean(ev.code && !ev.metaKey && !ev.ctrlKey && !ev.altKey &&
      (/^(Arrow(Left|Right|Up|Down)|Backspace|Delete|PageUp|PageDown|Home|End)$/.test(ev.code) || printable));
    if (ev.repeat) {
      if (s.keyRepeat === "off" || this.held !== code || !app._validInput(this.heldOrigin) ||
          (s.keyRepeat === "on" && repeatable)) {
        ev.preventDefault();
        this.markEcho(ev.key);
        return;
      }
    } else {
      this.stopRepeat();
      this.held = code;
      this.heldOrigin = origin;
    }
    // A printable leader already went through the global key router. If a
    // sequence failed, emit its final key literally instead of looking it up
    // again when the browser produces the matching autocorrect input.
    const predict = s.autocorrect && printable && !sticky && !app.config.routesText(ev.key) && !ev.ctrlKey && !ev.altKey && !ev.metaKey &&
      !this.composition?.origin && !origin.copy && ev.target === this.sink;
    // Allow the OS to edit the first character normally even with custom repeat.
    if (!predict) {
      if (!app._sendVirtualKey(ev, sticky)) {
        this.stopRepeat();
        if (printable && app.keyBar.mods.ctrl && !ev.metaKey) ev.preventDefault();
        return;
      }
      ev.preventDefault();
      if (origin.copy) ev.stopPropagation();
      if (sticky) this.stopRepeat();
      this.markEcho(ev.key);
    }
    // Only explicitly configured hardware events own a repeat timer. Mobile
    // IMEs commonly omit keyup and leave code blank or use keyCode 229.
    if (s.keyRepeat !== "on" || !repeatable || ev.repeat || sticky ||
        (letter && !s.repeatHeldLetters) || !app._validInput(origin)) return;
    const tick = () => {
      if (this.held !== code || !app._validInput(origin)) return this.stopRepeat();
      const sent = predict ? this.applyWord(this.word + ev.key, origin) : app._sendVirtualKey(ev, sticky);
      if (!sent) return this.stopRepeat();
      if (this.held) this.repeatTimer = setTimeout(tick, Math.max(25, s.keyRepeatIntervalMs));
    };
    this.repeatTimer = setTimeout(tick, Math.max(150, s.keyRepeatDelayMs));
  }

  dispose() {
    this.reset();
    clearTimeout(this.echoTimer);
    clearTimeout(this.commitTimer);
  }

  // Own the same input queue from the first clipboard read to the gateway
  // reply. Manual entry and confirmation start a fresh input epoch.
  async paste(blockId, rawText) {
    const { app } = this;
    const { config } = app;
    const ctx = app._inputContext();
    if (!blockId || !ctx || ctx.pane.blockId !== blockId || ctx.copy) return;
    const epoch = app.slots.selectionEpoch;
    const ready = () => app.slots.selectionEpoch === epoch && app._sameDestination(ctx) &&
      app._isPaneReadyForInput(ctx.pane) && app._isBlockVisible(blockId);
    const reject = () => app._rejectInput(blockId);
    const busy = () => {
      if (!config.pending) return false;
      if (config.pending.ctx.pane === ctx.pane) config.discard(config.pending);
      reject();
      return true;
    };
    if (!ready()) return reject();
    if (busy()) return;
    const hold = input => config.hold(input, () => app._validInput(input) && ready());
    const close = () => {
      app._activePasteModalBlockId = null;
      app._restoreTerminalFocus();
    };
    let pending;
    if (rawText === undefined) {
      pending = hold(ctx);
      try {
        rawText = await navigator.clipboard.readText();
      } catch {
        rawText = null;
      }
      if (config.pending !== pending) return;
      if (pending.failed || !pending.current() || !rawText) {
        if (pending.queue.length) config.discard(pending);
        const manual = rawText === null && pending.current() && !pending.failed && !pending.queue.length;
        config.pending = null;
        if (!manual) return reject();
        app._activePasteModalBlockId = blockId;
        app.modals.openManualPaste({
          onSubmit: value => ready() ? this.paste(blockId, value) : reject(),
          onClose: close,
        });
        return;
      }
    }
    const { text, stripped } = sanitizePasteText(rawText);
    const confirm = stripped || (app.settings.confirmPaste && needsPasteConfirm(text, stripped));
    if (pending && (!text || confirm)) {
      config.pending = null;
      // Do not replay keys typed before a safety prompt appeared.
      if (pending.queue.length) {
        config.discard(pending);
        return reject();
      }
      pending = null;
    }
    if (!text) return reject();
    const send = async () => {
      if (!pending) {
        const input = app._inputContext();
        if (!input || input.copy || !ready()) return reject();
        if (busy()) return;
        pending = hold(input);
      }
      app._markOperatorActivity();
      try {
        await app._rpc(rexRpc.blockPaste(ctx.session, blockId, text));
      } catch (err) {
        // Raw bytes are safe only after an explicit unsupported response.
        // A timeout or lost reply may already have applied the paste.
        if (config.pending !== pending) {
          if (app._isReauthBuffering(blockId)) app._poisonReauthBuffer(blockId);
          return;
        }
        if (pending.current() && !err?.unconfirmed && ["method_not_allowed", "unsupported"].includes(err?.code)) {
          const bracketed = app.wasm.cursorAndModes(ctx.pane.handle).modes & MODE_BRACKETED_PASTE;
          pending.queue.unshift([bracketed ? `\x1b[200~${text}\x1b[201~` : text, true]);
        } else {
          pending.failed = true;
          app._toast("Paste failed. Check the terminal before continuing.", "warn");
        }
      }
      config.release(pending);
      if (pending.failed || pending.queue.length) app._rejectInput(blockId);
    };
    if (confirm) {
      const lines = text.split(/\r?\n/).length;
      const warnNote = stripped ? " Unsafe escape/control characters were removed." : "";
      app._activePasteModalBlockId = blockId;
      app.modals.openConfirm({
        title: stripped ? "Confirm Sanitized Paste" : "Confirm Multiline Paste",
        message: `Paste ${text.length} characters across ${lines} lines into the active terminal?${warnNote}`,
        cancelLabel: "Cancel",
        confirmLabel: "Paste",
        danger: false,
        onConfirm: send,
        onClose: close,
      });
    } else {
      send();
    }
  }
}
