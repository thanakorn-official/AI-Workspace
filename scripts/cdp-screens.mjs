#!/usr/bin/env node
/**
 * Drives the running NOAH window over the Chrome DevTools Protocol and captures every page in every
 * theme, language and width. Start NOAH with
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 pnpm tauri dev
 * then run: node scripts/cdp-screens.mjs <output folder> [port]
 *
 * Besides the PNGs it writes report.json: console errors, controls without a name, text cut off by
 * its box, and Latin-only text seen in Thai mode (to spot missing translations).
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const out = path.resolve(process.argv[2] ?? "cdp-screens");
const port = Number(process.argv[3] ?? 9222);
const pages = ["workspace", "chat", "agents", "accounts", "tokens", "pcs", "settings"];
const themes = ["light", "dark", "auto"];
const languages = ["en", "th"];
const widths = [1000, 1800];
const height = 900;

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const target = targets.find((item) => item.type === "page" && /localhost|tauri/.test(item.url));
if (!target) throw new Error(`No NOAH page on port ${port}: ${JSON.stringify(targets.map((item) => item.url))}`);

const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});
let nextId = 0;
const pending = new Map();
const consoleErrors = [];
socket.addEventListener("message", (message) => {
  const data = JSON.parse(String(message.data));
  if (data.id !== undefined) {
    const waiter = pending.get(data.id);
    pending.delete(data.id);
    if (data.error) waiter?.reject(new Error(data.error.message));
    else waiter?.resolve(data.result);
  } else if (data.method === "Runtime.exceptionThrown") {
    consoleErrors.push(data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text);
  } else if (data.method === "Runtime.consoleAPICalled" && data.params.type === "error") {
    consoleErrors.push(data.params.args.map((arg) => arg.value ?? arg.description).join(" "));
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "evaluate failed");
  return result.result.value;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(expression, timeout = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await evaluate(expression).catch(() => false)) return;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${expression}`);
}

await send("Runtime.enable");
await send("Page.enable");
await mkdir(out, { recursive: true });
// Right after the start the window has no page of its own yet, and then nothing may be kept.
await waitFor(`document.querySelectorAll(".ui-nav [data-to]").length >= ${pages.length}`, 60_000);

// What the page looks like to a reader: unnamed controls, clipped text and, in Thai, Latin-only text.
const audit = `(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden"; };
  const unnamed = [...document.querySelectorAll("button, input, select, textarea, [role=switch]")]
    .filter(visible)
    .filter((el) => {
      const label = el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent.trim() || (el.id && document.querySelector('label[for="' + el.id + '"]')?.textContent.trim()) || el.closest("label")?.textContent.trim();
      return !label;
    })
    .map((el) => el.outerHTML.slice(0, 120));
  const clipped = [...document.querySelectorAll("button, .node-title, h1, h2, h3, label, summary, .ui-badge")]
    .filter(visible)
    .filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== "ellipsis" && getComputedStyle(el).overflow !== "visible")
    .map((el) => el.textContent.trim().slice(0, 60));
  const latin = [];
  if (document.documentElement.lang === "th") {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent.trim();
      const parent = walker.currentNode.parentElement;
      if (!text || !parent || !visible(parent) || parent.closest("code, pre, kbd, .path, .ui-prose, .node-sub")) continue;
      if (/[a-z]{3,}/i.test(text) && !/[\\u0E00-\\u0E7F]/.test(text)) latin.push(text.slice(0, 80));
    }
  }
  return { unnamed, clipped: [...new Set(clipped)], latin: [...new Set(latin)] };
})()`;

const report = { shots: [], consoleErrors };
for (const theme of themes) {
  // "auto" follows Windows; show it with Windows in dark mode so it differs from "light".
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme === "auto" ? "dark" : "light" }] });
  for (const language of languages) {
    await evaluate(`localStorage.setItem("noah.theme", ${JSON.stringify(theme)}); localStorage.setItem("noah.language", ${JSON.stringify(language)}); true`);
    for (const width of widths) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      // Mark the old page so the wait below only passes once the reloaded one is up.
      await evaluate("window.__noahOld = true");
      await send("Page.reload", { ignoreCache: false });
      await waitFor(`!window.__noahOld && document.querySelectorAll(".ui-nav [data-to]").length >= ${pages.length}`);
      for (const page of pages) {
        await evaluate(`document.querySelector(".ui-nav [data-to=${page}]").click(); true`);
        // The accounts ask each CLI whether it is signed in; give that time to answer.
        if (page === "accounts") await waitFor(`!document.querySelector(".ui-bones")`, 30_000).catch(() => {});
        await sleep(page === "workspace" ? 700 : 400);
        const name = `${page}-${theme}-${language}-${width}.png`;
        const shot = await send("Page.captureScreenshot", { format: "png" });
        await writeFile(path.join(out, name), Buffer.from(shot.data, "base64"));
        const found = await evaluate(audit);
        report.shots.push({ name, ...found });
      }
    }
  }
}
await send("Emulation.clearDeviceMetricsOverride");
await send("Emulation.setEmulatedMedia", { features: [] });
await writeFile(path.join(out, "report.json"), JSON.stringify(report, null, 2));
socket.close();
const problems = report.shots.filter((shot) => shot.unnamed.length || shot.clipped.length || shot.latin.length);
console.log(`${report.shots.length} screenshots in ${out}; ${consoleErrors.length} console errors; ${problems.length} with findings (see report.json)`);
