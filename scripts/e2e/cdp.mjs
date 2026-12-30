// A small Chrome DevTools Protocol client for driving the WebView2 window of AI Workspace in tests.

const KEYS = { Tab: 9, Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40 };
const text = (value) => JSON.stringify(value);

export async function connect(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = targets.find((target) => target.type === "page");
  if (!page) throw new Error("the window is not open");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let next = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener("message", (message) => {
    const data = JSON.parse(String(message.data));
    if (data.id) {
      pending.get(data.id)?.(data);
      pending.delete(data.id);
    } else if (data.method === "Runtime.exceptionThrown") {
      errors.push(data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text);
    } else if (data.method === "Runtime.consoleAPICalled" && data.params.type === "error") {
      errors.push(data.params.args.map((arg) => arg.value ?? arg.description).join(" "));
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++next;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Runtime.enable");
  // The window acts as if somebody worked in it, whatever else is in front on this computer.
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const ev = async (expression) => {
    const reply = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (reply.result.exceptionDetails) {
      throw new Error(`${expression.slice(0, 160)} -> ${reply.result.exceptionDetails.exception?.description}`);
    }
    return reply.result.result.value;
  };
  const waitFor = async (expression, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await ev(expression).catch(() => false)) return true;
      await sleep(150);
    }
    return false;
  };
  const invoke = (command, args = {}) => ev(`window.__TAURI_INTERNALS__.invoke(${text(command)}, ${text(args)})`);
  // Sets the value of a field or a list the way React notices, as typing or picking would.
  const type = (selector, value) =>
    ev(`(() => {
      const field = ${selector};
      if (!field) throw new Error("missing field");
      const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(field, ${text(value)});
      field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
      return field.value;
    })()`);
  const click = (selector) => ev(`(() => { const element = ${selector}; if (!element) throw new Error("missing element"); element.click(); return true; })()`);
  const button = (name, within = "document") =>
    click(`[...${within}.querySelectorAll("button")].find((b) => b.textContent.trim() === ${text(name)})`);
  /** A key press that goes to whatever has the focus. */
  const key = async (name, { ctrl = false, shift = false } = {}) => {
    const press = { key: name, code: name.length === 1 ? `Key${name.toUpperCase()}` : name, windowsVirtualKeyCode: KEYS[name] ?? name.toUpperCase().charCodeAt(0), modifiers: (ctrl ? 2 : 0) + (shift ? 8 : 0) };
    // Only with its text does Enter send a form.
    await send("Input.dispatchKeyEvent", name === "Enter" && !shift ? { type: "keyDown", ...press, text: "\r" } : { type: "rawKeyDown", ...press });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...press });
  };
  const mouse = (kind, x, y, pressed = false) =>
    send("Input.dispatchMouseEvent", { type: kind, x: Math.round(x), y: Math.round(y), button: kind === "mouseMoved" && !pressed ? "none" : "left", buttons: pressed ? 1 : 0, clickCount: kind === "mouseMoved" ? 0 : 1 });
  /** Holds the mouse button at one point and moves to another, in window coordinates. `before` is waited for there. */
  const drag = async (x0, y0, x1, y1, before) => {
    await mouse("mouseMoved", x0, y0);
    await mouse("mousePressed", x0, y0, true);
    for (let step = 1; step <= 8; step++) {
      await mouse("mouseMoved", x0 + ((x1 - x0) * step) / 8, y0 + ((y1 - y0) * step) / 8, true);
      await sleep(30);
    }
    await before?.();
    await mouse("mouseReleased", x1, y1);
  };
  const size = (width, height, deviceScaleFactor = 1) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false });
  const screenshot = async () => Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64");

  return { send, ev, sleep, waitFor, invoke, type, click, button, key, mouse, drag, size, screenshot, errors, close: () => ws.close() };
}

/** What the code in the window asks for, written shorter: one element, and all of them. */
export const $ = (selector) => `document.querySelector(${text(selector)})`;
export const $$ = (selector) => `[...document.querySelectorAll(${text(selector)})]`;

/** Whether the menu is drawn: with its pages the window is ready. */
export const READY = `document.querySelectorAll(".ui-nav [data-to]").length >= 7`;

const place = (name) => $(`.ui-nav [data-to=${name}]`);

/** Opens a page of the program. An open project's own menu names only some of them, so this may go by way of the
 *  agents, whose page has the whole menu beside it. */
export async function openPage(page, name) {
  if (!(await page.ev(`!!${place(name)}`))) {
    await page.click(place("agents"));
    await page.waitFor(`!!${place(name)}`);
  }
  await page.click(place(name));
  await page.waitFor(`${place(name)}?.getAttribute("aria-current") === "page"`);
}

/** The page of the project each panel is on, and which side of it where the page has two. */
const PANEL = {
  overview: ["overview"], tree: ["workflow", 0], list: ["workflow", 1], tasks: ["tasks"], activity: ["history", 0], runs: ["history", 1],
  files: ["files"], notes: ["knowledge", 0], memory: ["knowledge", 1], usage: ["usage"],
};

/** Shows one panel of the open project. */
export async function openPanel(page, panel) {
  const [view, side] = PANEL[panel];
  await page.click(place(view));
  if (side !== undefined) {
    const choice = `${$$(".ui-page-head .ui-choice input")}[${side}]`;
    await page.waitFor(`${place(view)}.getAttribute("aria-current") === "page" && !!${choice}`);
    await page.click(choice);
  }
  if (!(await page.waitFor(`${$(`#panel-${panel}`)}?.hidden === false`))) throw new Error(`the panel ${panel} does not open`);
}

/** Opens a menu and picks one thing in it, by its key. */
export async function pickItem(page, menu, item) {
  const entry = $(`.ui-popover[data-open] [data-item="${item}"]`);
  await page.click(menu);
  if (!(await page.waitFor(`!!${entry}`))) throw new Error(`${item} is not in the menu`);
  await page.click(entry);
}

/** The button that answers a question with yes. */
export const YES = $("dialog[open] [data-kind=danger]");

/** Whether the window says something with these words in it, as it does for a moment after something was done. */
export const told = (page, words, ms) => page.waitFor(`${$$(".ui-toast span")}.some((line) => line.textContent.includes(${text(words)}))`, ms);
/** What the window says at the moment, for a failed check. */
export const toasts = (page) => page.ev(`${$$(".ui-toast span")}.map((line) => line.textContent).join(" | ")`);
