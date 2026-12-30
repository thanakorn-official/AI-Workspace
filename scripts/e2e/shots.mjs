// Pictures of every page of the built program, for looking at the design, with a list of what a reader would trip
// over: controls without a name, words that are cut off, pages wider than their window and, in Thai, words in Latin
// letters alone (names among them are right). Not a test: it opens noah.exe on the data an end-to-end run kept
// (NOAH_E2E_KEEP=1), so the pages have runs, a conversation and a workflow in them, and writes PNGs into `review` there.
//
// Run: node scripts/e2e/shots.mjs <kept e2e folder> [en|th]
// Less of it: NOAH_SHOTS_THEMES=dark NOAH_SHOTS_WIDTHS=420,1280 NOAH_SHOTS_ONLY=home,tasks
// A long list of agents, as after an import: NOAH_SHOTS_MANY=1

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { built } from "./built.mjs";
import { $, $$, connect, openPage, openPanel, READY } from "./cdp.mjs";

const APP = process.env.NOAH_E2E_APP ?? built("release", "noah.exe");
const PORT = 9337;
const kept = process.argv[2];
const language = process.argv[3] ?? "en";
if (!kept) throw new Error("usage: node scripts/e2e/shots.mjs <kept e2e folder> [en|th]");
const listed = (name, usual) => (process.env[name] ?? usual).split(",").filter(Boolean);
const themes = listed("NOAH_SHOTS_THEMES", "light,dark");
const widths = listed("NOAH_SHOTS_WIDTHS", "420,760,1024,1280,1920").map(Number);
const only = listed("NOAH_SHOTS_ONLY", "");
const out = join(kept, "review");
mkdirSync(out, { recursive: true });

// As in the end-to-end test: only the fake Claude Code and Git are in reach, never the CLIs
// installed on this machine.
const gitDir = execFileSync("where", ["git"], { encoding: "utf8" }).split(/\r?\n/)[0].replace(/[\\/][^\\/]+$/, "");
const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
const app = spawn(APP, [], {
  stdio: "ignore",
  env: {
    ...process.env,
    PATH: [gitDir, join(systemRoot, "System32"), systemRoot].join(";"),
    Path: undefined,
    LOCALAPPDATA: join(kept, "local"),
    APPDATA: join(kept, "roaming"),
    NOAH_DATA_DIR: join(kept, "data"),
    NOAH_CLI_HOME: join(kept, "home"),
    TEMP: join(kept, "tmp"),
    TMP: join(kept, "tmp"),
    WEBVIEW2_USER_DATA_FOLDER: join(kept, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
  },
});

const AUDIT = `(() => {
  const seen = (one) => { const box = one.getBoundingClientRect(); return box.width > 1 && box.height > 1 && getComputedStyle(one).visibility !== "hidden"; };
  const named = (one) => one.getAttribute("aria-label") || one.title || one.textContent.trim() || [...(one.labels ?? [])].some((label) => label.textContent.trim());
  const nameless = ${$$("button, input, select, textarea, a[href]")}.filter(seen).filter((one) => !named(one)).map((one) => one.outerHTML.slice(0, 120));
  const cut = ${$$("button, label, summary, h1, h2, h3, .ui-badge")}.filter(seen).filter((one) => {
    const { overflowX, textOverflow } = getComputedStyle(one);
    return one.scrollWidth > one.clientWidth + 1 && overflowX !== "visible" && textOverflow !== "ellipsis";
  }).map((one) => one.textContent.trim().slice(0, 60));
  const main = ${$(".ui-main")};
  const wide = Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth, 0);
  const latin = [];
  const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (document.documentElement.lang === "th" && words.nextNode()) {
    const text = words.currentNode.textContent.trim();
    if (/[a-z]{3,}/i.test(text) && !/[\\u0e00-\\u0e7f]/.test(text) && !words.currentNode.parentElement.closest("pre, code, kbd, .path") && seen(words.currentNode.parentElement)) latin.push(text.slice(0, 60));
  }
  return { nameless, cut, wide, latin };
})()`;

try {
  let page = null;
  for (const end = Date.now() + 60_000; !page && Date.now() < end; ) {
    page = await connect(PORT).catch(() => null);
    if (!page) await new Promise((r) => setTimeout(r, 250));
  }
  if (!page || !(await page.waitFor(READY, 30_000))) throw new Error("the window does not open");
  if (process.env.NOAH_SHOTS_MANY) {
    const all = await page.invoke("list_agents", {});
    for (let i = all.filter((one) => one.id.startsWith("many-")).length; i < 80; i++) {
      await page.invoke("save_agent", { agent: { ...all[0], id: `many-${i}`, name: `Very long agent name number ${i} for testing`, specialty: "a-very-long-role-name-that-keeps-going", builtIn: false }, create: true });
    }
    if (!(await page.invoke("list_teams", {})).some((one) => one.id === "long-team")) {
      await page.invoke("save_team", { team: { id: "long-team", name: "Technology Business & Management and Operations", description: "x", icon: "users", enabled: true, levels: [{ name: "Team", agentIds: [] }], builtIn: false } });
    }
  }

  /** Clicks what comes into the page, if it does. */
  const press = async (selector) => {
    if (!(await page.waitFor(`!!${$(selector)}`, 5_000))) throw new Error(`${selector} is not there`);
    await page.click($(selector));
  };
  /** One of the three lists of the AI team page. */
  const list = async (index) => {
    await openPage(page, "agents");
    await page.click(`${$$(".toolbar .ui-choice input")}[${index}]`);
  };
  const project = async () => {
    if (await page.ev(`!!${$("#project-switch")}`)) return;
    await openPage(page, "workspace");
    await press(".projects .project-open");
    await page.waitFor(`!!${$("#project-switch")}`);
  };
  const panel = (name) => [name, async () => { await project(); await openPanel(page, name); }];
  const place = (name) => [name, () => openPage(page, name)];
  const PAGES = [
    ["home", async () => {
      if (await page.ev(`!!${$("#all-projects")}`)) await page.click($("#all-projects"));
      else await openPage(page, "workspace");
    }],
    ...["overview", "tree", "list", "tasks", "activity", "runs", "files", "notes", "memory", "usage"].map(panel),
    ["task", async () => { await project(); await openPanel(page, "tree"); await press('#panel-tree .node[data-kind="task"] .node-main'); }],
    ["options", async () => { await project(); await openPanel(page, "tree"); await press("#run-options"); }],
    ["find", async () => { await project(); await page.key("k", { ctrl: true }); }],
    place("chat"),
    ["agents", () => list(0)],
    ["agent", async () => { await list(0); await press(".agents li[data-id] .agent-who"); }],
    ["teams", () => list(1)],
    ["team", async () => { await list(1); await press(".agents li[data-team] button"); }],
    ["workflows", () => list(2)],
    ["drawing", async () => { await list(2); await press("li[data-workflow] button"); }],
    ...["accounts", "tokens", "pcs", "settings"].map(place),
  ].filter(([name]) => only.length === 0 || only.includes(name));

  const latin = new Set();
  let taken = 0;
  let found = 0;
  for (const theme of themes) {
    // "auto" follows Windows, which is dark here, so that it can be told from "light".
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme === "auto" ? "dark" : "light" }] });
    await page.size(1500, 900);
    await page.ev(`localStorage.setItem("noah.language", ${JSON.stringify(language)}); localStorage.setItem("noah.theme", ${JSON.stringify(theme)}); location.reload(); 1`);
    await page.sleep(800);
    await page.waitFor(READY, 30_000);
    for (const [name, open] of PAGES) {
      try {
        await open();
      } catch (error) {
        console.log(`${theme} ${name}: ${error.message}`);
        continue;
      }
      // The accounts ask each CLI whether it is signed in.
      if (name === "accounts") await page.waitFor(`!${$(".ui-bones")}`, 30_000);
      for (const width of widths) {
        await page.size(width, 800);
        await page.sleep(450);
        writeFileSync(join(out, `${language}-${theme}-${width}-${name}.png`), await page.screenshot());
        const { nameless, cut, wide, latin: words } = await page.ev(AUDIT);
        words.forEach((word) => latin.add(word));
        taken++;
        if (nameless.length + cut.length + wide > 0) {
          found++;
          console.log(`${theme} ${width} ${name}: ${JSON.stringify({ nameless, cut, wide })}`);
        }
      }
      await page.size(1500, 900);
      // Closes what stands over or beside the page.
      await page.key("Escape");
      await page.sleep(150);
    }
  }
  if (latin.size > 0) console.log(`in Latin letters: ${[...latin].sort().join(" | ")}`);
  if (page.errors.length > 0) console.log(`errors in the window: ${page.errors.join(" | ")}`);
  console.log(`${taken} pictures in ${out}, ${found} with something to look at`);
  page.close();
} finally {
  // Stops only the program started here, with its WebView2 children.
  execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
}
