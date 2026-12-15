// A tiny Chrome DevTools Protocol driver for UI scenario tests: no
// dependencies beyond Node (22+, for the built-in WebSocket) and a local
// Chrome or Chromium. Keys go through Input.dispatchKeyEvent, so they reach
// the page exactly as a real keyboard's would.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const CHROME_PATHS = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome-stable",
].filter(Boolean);

const KEYS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Tab: { code: "Tab", keyCode: 9 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  F2: { code: "F2", keyCode: 113 },
  F8: { code: "F8", keyCode: 119 },
};

export async function launch(url, { width = 1440, height = 900 } = {}) {
  const profile = mkdtempSync(path.join(os.tmpdir(), "overleafy-chrome-"));
  const port = 30000 + Math.floor(Math.random() * 20000);
  const exe = CHROME_PATHS.find((p) => existsSync(p));
  if (!exe) throw new Error("No Chrome found; set CHROME=/path/to/chrome");
  const chrome = spawn(
    exe,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      `--window-size=${width},${height}`,
      "--no-first-run",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let target;
  for (let i = 0; i < 100 && !target; i++) {
    await sleep(100);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((t) => t.type === "page");
    } catch {
      // Not up yet.
    }
  }
  if (!target) throw new Error("Chrome did not start");

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let nextId = 1;
  const pending = new Map();
  const consoleErrors = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method === "Runtime.exceptionThrown") {
      consoleErrors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url });

  const page = {
    consoleErrors,
    async eval(expression) {
      const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "eval failed");
      return result.result.value;
    },
    /** Waits until a JS expression is truthy. */
    async waitFor(expression, timeout = 15000, what = expression) {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (await page.eval(`!!(${expression})`).catch(() => false)) return;
        await sleep(100);
      }
      throw new Error(`Timed out waiting for ${what}`);
    },
    text: (selector) => page.eval(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`),
    /** Presses a chord like "Ctrl+Shift+E", "F2", "Enter" or "a". */
    async key(chord) {
      const parts = chord.split(/\+(?!$)/);
      const key = parts.pop();
      const mods = new Set(parts);
      // On macOS the editor's shortcuts use Cmd where Linux uses Ctrl (and
      // the app accepts either), so send Cmd there.
      if (process.platform === "darwin" && mods.delete("Ctrl")) mods.add("Meta");
      const modifiers = (mods.has("Alt") ? 1 : 0) | (mods.has("Ctrl") ? 2 : 0) | (mods.has("Meta") ? 4 : 0) | (mods.has("Shift") ? 8 : 0);
      let info = KEYS[key];
      if (!info) {
        if (/^F\d+$/.test(key)) info = { code: key, keyCode: 111 + Number(key.slice(1)) };
        else if (key.length === 1 && /[a-z]/i.test(key)) {
          info = { code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), text: key };
        } else if (key.length === 1 && /\d/.test(key)) info = { code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key };
        else info = { code: "", keyCode: 0, text: key };
      }
      const keyName = info.text && key.length === 1 ? (mods.has("Shift") ? key.toUpperCase() : key) : key;
      const text = modifiers & 2 || modifiers & 1 || modifiers & 4 ? undefined : info.text;
      await send("Input.dispatchKeyEvent", {
        type: text ? "keyDown" : "rawKeyDown",
        key: keyName,
        code: info.code,
        windowsVirtualKeyCode: info.keyCode,
        modifiers,
        text,
      });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code: info.code, windowsVirtualKeyCode: info.keyCode, modifiers });
      await sleep(30);
    },
    async type(text) {
      await send("Input.insertText", { text });
      await sleep(30);
    },
    async click(selector) {
      const box = await page.eval(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      if (!box) throw new Error(`No element ${selector}`);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
      }
      await sleep(30);
    },
    async shot(file) {
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(file, Buffer.from(data, "base64"));
    },
    async close() {
      ws.close();
      chrome.kill();
      await sleep(200);
      rmSync(profile, { recursive: true, force: true });
    },
  };
  return page;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
