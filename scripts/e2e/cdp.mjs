// A small Chrome DevTools Protocol client for driving NOAH's WebView2 window in tests.

export async function connect(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = targets.find((target) => target.type === "page");
  if (!page) throw new Error("NOAH's window is not open");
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
  const invoke = (command, args = {}) => ev(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
  // Sets a field's value the way React notices, as typing would.
  const type = (selector, value) =>
    ev(`(() => {
      const field = ${selector};
      const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
      return field.value;
    })()`);
  const click = (selector) => ev(`(() => { const element = ${selector}; if (!element) throw new Error("missing element"); element.click(); return true; })()`);
  const button = (text, within = "document") =>
    click(`[...${within}.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`);
  // A real mouse drag from one point to another, in window coordinates.
  const drag = async (x0, y0, x1, y1) => {
    const mouse = (type, x, y, buttons) => send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1 });
    await mouse("mouseMoved", x0, y0, 0);
    await mouse("mousePressed", x0, y0, 1);
    for (let step = 1; step <= 8; step++) {
      await mouse("mouseMoved", Math.round(x0 + ((x1 - x0) * step) / 8), Math.round(y0 + ((y1 - y0) * step) / 8), 1);
      await sleep(30);
    }
    await mouse("mouseReleased", x1, y1, 0);
  };
  const screenshot = async () => Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64");

  return { send, ev, sleep, waitFor, invoke, type, click, button, drag, screenshot, errors, close: () => ws.close() };
}

/** The page of the project each panel is on. */
const PAGE = { overview: "overview", tree: "workflow", list: "workflow", progress: "tasks", activity: "history", runs: "history", git: "files", notes: "knowledge", memory: "knowledge", usage: "usage" };

/** Shows one panel of the open project: its page in the menu, then its side when the page has two. */
export async function openTab(page, panel) {
  await page.click(`document.querySelector("#view-${PAGE[panel]}")`);
  await page.waitFor(`!document.querySelector("#tab-${panel}") === ${["overview", "progress", "git", "usage"].includes(panel)}`);
  await page.ev(`document.querySelector("#tab-${panel}")?.click(); 1`);
}

/** Opens a page of the program. An open project's own menu names only some of them, so this may go by way of Agents. */
export async function openPage(page, name) {
  const button = `document.querySelector(".rail [data-page=${name}]")`;
  if (!(await page.ev(`!!${button}`))) {
    await page.click(`document.querySelector(".rail [data-page=agents]")`);
    await page.waitFor(`!!${button}`);
  }
  await page.click(button);
}
