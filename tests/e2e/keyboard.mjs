import assert from "node:assert/strict";

export async function exerciseKeyboard(page, kb, focused) {
  const drain = () => page.evaluate(() => window.keys.splice(0));
  const settings = patch => page.evaluate(p => window.__rexRuneApp._updateSettings(p), patch);
  const edit = (type, data) => page.evaluate(([type, data]) => {
    const sink = window.__rexRuneApp.imeEl;
    sink.dispatchEvent(new InputEvent("beforeinput", { inputType: type, data, bubbles: true }));
    sink.value = data || "";
    sink.dispatchEvent(new InputEvent("input", { inputType: type, data, bubbles: true }));
  }, [type, data]);
  await page.evaluate(() => {
    const app = window.__rexRuneApp;
    window.keys = [];
    app.transport.sendInput = (_, data) => { window.keys.push(data); return true; };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { readText: async () => { throw Error("denied"); }, writeText: async () => {} },
    });
  });

  if (page.context().browser().browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    const point = async (id, name) => {
      const rect = await kb(name).boundingBox();
      return { id, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    };
    const touch = (type, ...touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    const esc = await point(1, "esc"), tab = await point(2, "tab");
    await touch("touchStart", esc);
    await touch("touchStart", esc, tab);
    await touch("touchEnd", esc);
    await touch("touchEnd");
    await cdp.detach();
    assert.deepEqual(await drain(), ["\x1b", "\t"], "Overlapping touches each commit on release");
  }
  // Exercise the same server binding through the touch key bar and IME.
  await page.evaluate(async () => {
    const s = window.__rexRuneApp;
    const { parseConfig } = await import("/web/src/ui/config.js");
    s.options.configTargets = [s.selectedTargetId];
    s.config.value = parseConfig({
      bindings: [
        { keys: ["ctrl+g"], action: "client.settings" },
        { keys: ["ctrl+w"], action: "client.settings" },
        { keys: ["`", "x"], action: "client.mode.enter", args: { name: "jobs" } },
        { keys: ["ctrl+b", "x"], action: "client.mode.enter", args: { name: "jobs" } },
        { mode: "jobs", keys: ["r"], action: "client.mode.exit" },
      ],
      modes: [{ name: "jobs", exclusive: true }],
    });
  });
  for (const autocorrect of [true, false]) {
    await settings({ autocorrect });
    await page.keyboard.press("Backquote");
    await page.keyboard.press("Backquote");
    assert.deepEqual(await drain(), [String.fromCharCode(96)], "A failed hardware sequence emits its last character exactly once");
    await kb("ctrl").tap();
    await page.keyboard.insertText("b");
    await page.keyboard.insertText("x");
    assert.equal(await page.evaluate(() => window.__rexRuneApp.config.stack.at(-1)?.name), "jobs");
    await page.keyboard.insertText("z");
    await page.keyboard.insertText("r");
    assert.equal(await page.evaluate(() => window.__rexRuneApp.config.stack.length), 0);
    await page.keyboard.insertText("`");
    await page.keyboard.insertText("x");
    assert.equal(await page.evaluate(() => window.__rexRuneApp.config.stack.at(-1)?.name), "jobs");
    await page.keyboard.insertText("r");
    await edit("deleteWordBackward");
    assert.deepEqual(await drain(), ["\x17"], "An OS word edit must not run a Ctrl+W binding");
    await page.keyboard.insertText("q");
    assert.deepEqual(await drain(), ["q"], "Only the character typed after mode exit reaches the PTY");
  }
  await kb("ctrl").tap();
  await page.keyboard.insertText("g");
  await page.getByRole("tab", { name: "Terminal", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await drain(), []);
  await page.evaluate(() => {
    const s = window.__rexRuneApp;
    s.config.reset();
    delete s.options.configTargets;
    s.imeEl.focus();
  });

  await kb("ctrl").tap();
  await page.evaluate(() => window.__rexRuneApp.imeEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Unidentified", bubbles: true })));
  await page.keyboard.insertText("l");
  await kb("alt").tap();
  await kb("ctrl-c").tap();
  await kb("alt").tap();
  await edit("deleteContentBackward");
  await kb("alt").tap();
  await edit("insertParagraph", "\n");
  await edit("deleteWordBackward");
  await edit("deleteSoftLineBackward");
  await kb("shift").tap();
  await page.keyboard.press("a");
  await kb("alt").tap();
  await page.keyboard.insertText("🙂x");
  assert.deepEqual((await drain()).join(""), "\x0c\x03\x1b\x7f\x1b\r\x17\x15A\x1b🙂x");

  await kb("ctrl").tap();
  await kb("ctrl").tap();
  await page.keyboard.insertText("abc");
  await settings({ keyBarMode: "never" });
  await page.keyboard.press("d");
  assert.deepEqual((await drain()).join(""), "\x01\x02\x03d");
  await settings({ keyBarMode: "auto" });
  await page.evaluate(() => {
    const sink = window.__rexRuneApp.imeEl;
    for (const [key, inputType] of [["Enter", "insertLineBreak"], ["Backspace", "deleteContentBackward"]]) {
      sink.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      sink.dispatchEvent(new InputEvent("beforeinput", { inputType }));
      sink.dispatchEvent(new InputEvent("input", { inputType }));
    }
    sink.dispatchEvent(new CompositionEvent("compositionstart"));
    sink.value = "nihao";
    sink.dispatchEvent(new CompositionEvent("compositionend", { data: "你好" }));
    sink.value = "你好";
    sink.dispatchEvent(new InputEvent("input", { data: "你好", inputType: "insertText" }));
    sink.dispatchEvent(new CompositionEvent("compositionstart"));
    sink.value = "東京";
    sink.dispatchEvent(new InputEvent("input", { isComposing: true, data: "東京" }));
    sink.dispatchEvent(new CompositionEvent("compositionend", { data: "東京" }));
  });
  assert.deepEqual(await drain(), ["\r", "\x7f", "你好", "東京"]);

  await page.keyboard.press("Control+Shift+X");
  for (const key of "hjklgGvy") await page.keyboard.insertText(key);
  await page.evaluate(() => window.__rexRuneApp._enterCopyMode());
  await kb("sym-/").tap();
  await page.waitForSelector(".rr-find-input:focus", { timeout: 3000 });
  await kb("ctrl-c").tap();
  assert.equal(await page.locator(".rr-find-input:focus").count(), 1);
  await kb("kb-toggle").tap();
  assert.equal(await page.locator(".rr-find-input:focus").count(), 0);
  await page.locator(".rr-find-input").tap();
  await kb("esc").tap();
  assert.equal(await page.locator(".rr-find-input:visible").count(), 0);
  await kb("ctrl-c").tap();
  assert.deepEqual(await drain(), [], "Copy Mode and Find cannot write to the PTY");
  await page.keyboard.press("Escape");
  await drain();

  await page.evaluate(() => window.__rexRuneApp._enterCopyMode());
  await kb("alt").tap();
  await kb("alt").tap();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await page.keyboard.press("d");
  assert.deepEqual(await drain(), ["d"], "Yank cancels locks and OS repeat on exit");
  await kb("paste").tap();
  const manual = page.getByLabel("Text to paste");
  await manual.fill("one\ntwo");
  await page.getByRole("button", { name: "Paste", exact: true }).click();
  await page.getByRole("dialog", { name: /Confirm Multiline/ }).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await drain(), []);

  await settings({ openKeyboardManually: true, keepKeyboardOpen: true });
  await page.locator(".rr-pane-canvas").first().tap();
  assert.equal(await focused(), false);
  await kb("kb-toggle").tap();
  assert.ok(await focused());
  await page.evaluate(() => {
    const app = window.__rexRuneApp;
    app.onDeactivate();
    app.onActivate();
  });
  assert.ok(await focused(), "Request keyboard on return");
  await settings({ floatingKeyboardHeight: 220 });
  await page.waitForSelector(".rr-root.is-kb-open");
  await kb("kb-toggle").tap();
  assert.equal(await focused(), false);
  await page.keyboard.press("x");
  assert.deepEqual(await drain(), ["x"], "Hardware typing survives soft-keyboard dismissal");
  await settings({ openKeyboardManually: false, floatingKeyboardHeight: 0 });
  await kb("kb-toggle").tap();
  await page.waitForSelector(".rr-root:not(.is-kb-open)");
  await kb("kb-toggle").tap();
  assert.equal(await focused(), false, "Dismiss a floating keyboard without a viewport change");
  await kb("kb-toggle").tap();
  const resize = height => page.evaluate(h => {
    visualViewport.height = h;
    visualViewport.dispatchEvent(new Event("resize"));
  }, height);
  await resize(460);
  await page.waitForSelector(".rr-root.is-kb-open");
  await resize(844);
  await page.waitForSelector(".rr-root:not(.is-kb-open)");
  assert.ok(await focused(), "Safari can retain DOM focus after the viewport expands");
  await page.evaluate(() => {
    window.refocused = false;
    window.__rexRuneApp.imeEl.addEventListener("focus", () => { window.refocused = true; }, { once: true });
  });
  await kb("kb-toggle").tap();
  assert.ok(await page.evaluate(() => window.refocused), "One tap reopens with stale DOM focus");
  await settings({ keepKeyboardOpen: false });
  await page.evaluate(() => {
    const app = window.__rexRuneApp;
    app.imeEl.blur();
    app._openCommandPalette();
  });
  await page.keyboard.press("Escape");
  assert.equal(await focused(), false, "Closing Commands after Done does not request another keyboard");
  await kb("kb-toggle").tap();
  assert.ok(await focused());

  await settings({ keyRepeat: "on", keyRepeatDelayMs: 150, keyRepeatIntervalMs: 40, repeatHeldLetters: true });
  await page.keyboard.down("a");
  await page.waitForFunction(() => window.keys.length >= 2, null, { timeout: 2400 });
  await page.keyboard.up("a");
  assert.ok((await drain()).every(k => k === "a"));
  // The runner can take longer than the repeat delay to deliver a tap.
  // Split the log at first contact so repeats before Ctrl are observable
  // and any further repeat after contact fails the test.
  await kb("ctrl").evaluate(button => {
    const mark = () => { window.beforeCtrl ??= window.keys.length; };
    for (const event of ["pointerdown", "touchstart"]) {
      button.addEventListener(event, mark, { once: true, capture: true });
    }
  });
  await page.keyboard.down("c");
  await page.waitForFunction(() => window.keys.length >= 2, null, { timeout: 2400 });
  await kb("ctrl").tap();
  await page.waitForTimeout(200);
  await page.keyboard.up("c");
  await page.keyboard.press("a");
  const beforeCtrl = await page.evaluate(() => window.beforeCtrl);
  const events = await drain();
  assert.ok(beforeCtrl >= 2 && events.slice(0, beforeCtrl).every(key => key === "c"));
  assert.deepEqual(events.slice(beforeCtrl), ["\x01"], "Held keys cannot pick up a new sticky modifier");
  await settings({ keyRepeat: "off" });
  await page.keyboard.down("b");
  await page.keyboard.down("b");
  await page.keyboard.up("b");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.deepEqual(await drain(), ["b", "\r"]);

  await settings({ keyRepeat: "on", autocorrect: true, repeatHeldLetters: true });
  for (const [type, data, title] of [
    ["insertText", "a\nb\n", /Confirm Multiline/],
    ["insertFromDrop", "c\nd", /Confirm Multiline/],
    ["insertReplacementText", "a\x1bb", /Confirm Sanitized/],
  ]) {
    await edit(type, data);
    await page.getByRole("dialog", { name: title }).waitFor();
    await page.keyboard.press("Escape");
    assert.deepEqual(await drain(), [], "Unsafe browser insertions use normal paste confirmation");
  }
  await page.keyboard.type("teh");
  await edit("insertReplacementText", "the");
  assert.equal((await drain()).join(""), "teh\x7f\x7fhe");
  await settings({ keyRepeat: "system", autocorrect: false, hiddenKeys: ["tab"], keyOrder: ["shift"], functionKeys: true, controlKeys: true, customKeys: "/help\nmake", useSymbols: true });
  assert.equal(await kb("tab").count(), 0);
  assert.equal(await page.locator(".rr-kb-scroll button").first().textContent(), "⇧");
  await kb("f12").tap();
  await kb("ctrl-u").tap();
  await page.getByRole("button", { name: "Insert /help" }).tap();
  assert.deepEqual(await drain(), ["\x1b[24~", "\x15", "/help"]);
  await kb("ctrl").tap();
  await page.getByRole("button", { name: "Insert make" }).tap();
  assert.equal(await kb("ctrl").getAttribute("aria-pressed"), "true");
  await page.keyboard.insertText("1");
  await page.keyboard.insertText("c");
  assert.deepEqual(await drain(), ["make", "\x03"], "Literal shortcuts bypass modifiers, unencodable input preserves Ctrl");
  await settings({ hiddenKeys: [], keyOrder: [], functionKeys: false, controlKeys: false, customKeys: "", useSymbols: false });

  // Exercise the native horizontally scrollable touch path, separate from pointer/mouse.
  const drag = await kb("up").evaluate(btn => {
    const point = x => ({ clientX: x, clientY: 15, identifier: 17 });
    for (const [type, x] of [["touchstart", 80], ["touchmove", 35], ["touchend", 25]]) {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      const changedTouches = [point(x)];
      Object.assign(ev, { touches: type === "touchend" ? [] : changedTouches, changedTouches });
      btn.dispatchEvent(ev);
      if (ev.defaultPrevented) return "blocked";
    }
    return window.keys.splice(0);
  });
  assert.deepEqual(drag, [], "Horizontal finger swipe cannot insert an arrow or block scrolling");

  const sequence = await page.evaluate(async () => {
    const app = window.__rexRuneApp;
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const arrow = document.querySelector('[data-rr-kb="up"]');
    const joy = document.querySelector(".rr-kb-joy");
    const fire = (target, type, x = 0, y = 0, id = 11) => target.dispatchEvent(
      new PointerEvent(type, { pointerId: id, clientX: x, clientY: y, bubbles: true, cancelable: true }),
    );
    fire(arrow, "pointerdown");
    fire(arrow, "pointermove", 48);
    fire(arrow, "pointerup", 48);
    fire(arrow, "pointerdown");
    fire(arrow, "pointercancel");
    const swipe = window.keys.splice(0);
    arrow.click();
    const assistive = window.keys.splice(0);
    fire(arrow, "pointerdown");
    await pause(300);
    fire(arrow, "pointerup");
    const hold = window.keys.splice(0);
    fire(joy, "pointerdown");
    fire(joy, "pointermove", 15, 13);
    fire(joy, "pointerdown", 0, 0, 12);
    fire(joy, "lostpointercapture", 0, 0, 12);
    fire(joy, "pointermove", 13, 15);
    fire(joy, "pointermove", 7, 0);
    fire(joy, "pointermove", 13, 0);
    fire(joy, "pointerup", 13, 0);
    const diagonal = window.keys.splice(0);
    fire(joy, "pointerdown");
    fire(joy, "pointerup", -20);
    const flick = window.keys.splice(0);
    fire(joy, "pointerdown");
    fire(joy, "pointermove", 0, 20);
    window.keys.length = 0;
    app.onDeactivate();
    await pause(220);
    app.onActivate();
    fire(arrow, "pointerdown");
    app.imeEl.dispatchEvent(new CompositionEvent("compositionstart"));
    const wins = app.views.get(app.activeSessionId).windows;
    await app._focusWindow(app.activeSessionId, wins[1].window_id);
    app.imeEl.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "x", code: "KeyX" }));
    app.imeEl.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: "y" }));
    app.imeEl.value = "y";
    app.imeEl.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "y" }));
    app.imeEl.value = "old";
    app.imeEl.dispatchEvent(new InputEvent("input", { inputType: "insertFromComposition", data: "old" }));
    app.imeEl.dispatchEvent(new CompositionEvent("compositionend", { data: "old" }));
    app.imeEl.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "z", code: "KeyZ" }));
    const intervening = window.keys.splice(0);
    app.imeEl.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: null }));
    app.imeEl.value = "old";
    app.imeEl.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: null }));
    app.imeEl.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, repeat: true, key: "Backspace", code: "Backspace" }));
    await pause(240);
    const leaks = window.keys.splice(0);
    await app._focusWindow(app.activeSessionId, wins[0].window_id);
    return { swipe, assistive, hold, diagonal, flick, intervening, leaks };
  });
  assert.deepEqual(sequence.swipe, []);
  assert.deepEqual(sequence.assistive, ["\x1b[A"]);
  assert.ok(sequence.hold.length >= 2 && sequence.hold.every(k => k === "\x1b[A"));
  assert.deepEqual(sequence.diagonal, ["\x1b[C"]);
  assert.deepEqual(sequence.flick, ["\x1b[D"]);
  assert.deepEqual(sequence.intervening, ["x", "y", "z"], "New hardware and software edits survive delayed IME events");
  assert.deepEqual(sequence.leaks, [], "No stale repeats or composition across contexts");

  await settings({ autocorrect: true });
  const retained = (word, stale, extra = "") => page.evaluate(async ([word, stale, extra]) => {
    const app = window.__rexRuneApp;
    const sink = app.imeEl;
    const wins = app.views.get(app.activeSessionId).windows;
    sink.dispatchEvent(new CompositionEvent("compositionstart"));
    await app._focusWindow(app.activeSessionId, wins[1].window_id);
    const insert = (text, data) => {
      sink.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data }));
      sink.value += text;
      sink.dispatchEvent(new InputEvent("input", { inputType: "insertText", data }));
    };
    insert(word, word);
    sink.dispatchEvent(new CompositionEvent("compositionend", { data: stale }));
    if (extra) insert(extra, null);
    insert(stale, null);
    const value = sink.value;
    await app._focusWindow(app.activeSessionId, wins[0].window_id);
    return value;
  }, [word, stale, extra]);
  assert.equal(await retained("y", "old"), "y");
  assert.deepEqual(await drain(), ["y"], "Stale IME insertion cannot extend an autocorrect word in another pane");
  assert.equal(await retained("cat", "a", "s"), "cats");
  assert.deepEqual(await drain(), ["cat", "s"], "A matching letter inside the word is not a reinserted commit");
}
