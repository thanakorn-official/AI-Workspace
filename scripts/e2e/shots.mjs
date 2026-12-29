// Screenshots of every screen, for checking the design by eye. Not a test: it opens the built
// noah.exe on a data folder an end-to-end run kept (NOAH_E2E_KEEP=1), so the screens have runs,
// chat and a workflow in them, and writes PNGs into that folder's `review` subfolder.
//
// Run: node scripts/e2e/shots.mjs <kept e2e folder> [en|th]

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { built } from "./built.mjs";
import { connect, openPage, openTab } from "./cdp.mjs";

const APP = process.env.NOAH_E2E_APP ?? built("release", "noah.exe");
const PORT = 9337;
const kept = process.argv[2];
const language = process.argv[3] ?? "en";
if (!kept) throw new Error("usage: node scripts/e2e/shots.mjs <kept e2e folder> [en|th]");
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

try {
  for (let waited = 0; waited < 60_000; waited += 250) {
    try {
      await fetch(`http://127.0.0.1:${PORT}/json`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const page = await connect(PORT);
  await page.waitFor(`document.querySelectorAll(".rail [data-page]").length === 9`, 30_000);
  // A big roster, like an imported CSV: long names must not make any page wider than the window.
  if (process.env.NOAH_SHOTS_MANY) {
    const all = await page.invoke("list_agents", {});
    const base = all[0];
    for (let i = 0; i < 80 && !all.some((a) => a.id === "many-0"); i += 1) {
      await page.invoke("save_agent", { agent: { ...base, id: `many-${i}`, name: `Very long agent name number ${i} for testing`, specialty: "a-very-long-role-name-that-keeps-going", builtIn: false }, create: true });
    }
  }
  if (process.env.NOAH_SHOTS_MANY && !(await page.invoke("list_teams", {})).some((x) => x.id === "long-team")) {
    await page.invoke("save_team", { team: { id: "long-team", name: "Technology Business & Management and Operations", description: "x", icon: "users", enabled: true, levels: [{ name: "Team", agentIds: [] }], builtIn: false } });
  }
  const rail = (name) => openPage(page, name);
  const tab = (name) => page.click(`[...document.querySelectorAll("[role=tab], .settings-nav button")].find((b) => b.textContent.trim() === ${JSON.stringify(name)})`);

  for (const theme of (process.env.NOAH_SHOTS_THEMES ?? "light,dark").split(",")) {
    await page.ev(`localStorage.setItem("noah.language", ${JSON.stringify(language)}); localStorage.setItem("noah.theme", ${JSON.stringify(theme)}); localStorage.setItem("noah.runOptions", "open"); location.reload(); 1`);
    await page.sleep(800);
    await page.waitFor(`document.querySelectorAll(".rail [data-page]").length === 9`, 30_000);
    for (const [width, height] of (process.env.NOAH_SHOTS_WIDTHS ?? "620,900,1280,1920").split(",").map((w) => [Number(w), 800])) {
      await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      const shot = async (name) => {
        await page.sleep(600);
        writeFileSync(join(out, `${theme}-${width}-${name}.png`), await page.screenshot());
      };
      await rail("workspace");
      await page.click(`document.querySelector(".project-bar .back")`).catch(() => {});
      await shot("home");
      await page.click(`document.querySelector(".project-card")`).catch(() => {});
      await openTab(page, "runs").catch(() => {});
      await shot("runs");
      await page.click(`document.querySelectorAll(".runs li button")[0]`).catch(() => {});
      await shot("workspace");
      for (const panel of ["overview", "list", "progress", "usage"]) {
        await openTab(page, panel).catch(() => {});
        await shot(panel);
      }
      await openTab(page, "tree").catch(() => {});
      await page.click(`document.querySelector(".node-task .node-main")`).catch(() => {});
      await shot("details");
      await openTab(page, "tree").catch(() => {});
      await page.click(`document.querySelector(".team-picker-button")`).catch(() => {});
      await shot("team-picker");
      await page.click(`document.querySelector(".team-picker-button")`).catch(() => {});
      await openTab(page, "activity").catch(() => {});
      await shot("activity");
      await openTab(page, "tree").catch(() => {});
      await openTab(page, "memory").catch(() => {});
      await shot("memory");
      await openTab(page, "git").catch(() => {});
      await shot("git");
      await openTab(page, "tree").catch(() => {});
      await page.click(`document.querySelector(".rail .logo-button")`).catch(() => {});
      await shot("floating-chat");
      await page.click(`document.querySelector(".rail .logo-button")`).catch(() => {});
      await rail("chat");
      await shot("chat");
      await rail("agents");
      await page.click(`document.querySelector(".rail [data-page=agents]")`).catch(() => {});
      await shot("agents");
      await rail("tokens");
      await shot("tokens");
      await rail("agents");
      console.log(`${theme} ${width} agents overflow:`, await page.ev(`(() => { const m = document.querySelector(".page-main"); if (!m) return "no page-main"; const r = m.getBoundingClientRect(); const bad = [...m.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > r.left + m.clientWidth + 1).slice(0, 4).map((e) => e.className + ":" + Math.round(e.getBoundingClientRect().right - r.left - m.clientWidth)); return (m.scrollWidth - m.clientWidth) + " " + bad.join(" | "); })()`));
      await page.click(`document.querySelectorAll(".agent-card .agent-card-main")[1]`).catch(() => {});
      await shot("agent-editor");
      await rail("teams");
      await shot("teams");
      const wide = await page.ev(`[...document.querySelectorAll(".page-main")].map((m) => m.scrollWidth - m.clientWidth).join()`);
      const spill = await page.ev(`(() => { const list = document.querySelector(".group-list"); const editor = document.querySelector(".team-editor"); return [...list.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().right > editor.getBoundingClientRect().left + 1 && b.getBoundingClientRect().bottom <= editor.getBoundingClientRect().bottom && editor.getBoundingClientRect().left > list.getBoundingClientRect().left).length; })()`);
      console.log(`${theme} ${width} list buttons under the editor: ${spill}; teams horizontal overflow: ${wide}, add-agent options: ${await page.ev(`document.querySelector(".add-agent")?.options.length`)}`);
      await page.click(`document.querySelector(".page-actions .button-primary")`).catch(() => {});
      await page.type(`document.querySelector(".team-name")`, language === "th" ? "ทีมเว็บ" : "Web team").catch(() => {});
      await page.type(`document.querySelector(".team-field textarea")`, "Builds and styles web pages.").catch(() => {});
      for (let i = 0; i < 3; i += 1) await page.ev(`(() => { const s = document.querySelector(".add-agent"); s.value = s.options[1].value; s.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`).catch(() => {});
      await page.click(`document.querySelector(".icon-pick-button")`).catch(() => {});
      await shot("team-icons");
      await page.click(`document.querySelector(".icon-grid button[title=globe]")`).catch(() => {});
      await shot("team-editor");
      await rail("agents");
      await rail("workflows");
      await shot("workflows");
      await rail("pcs");
      await shot("pcs");
      await rail("accounts");
      await page.waitFor(`document.querySelectorAll(".cli-card").length === 3`, 30_000);
      await shot("accounts");
      await rail("settings");
      for (const [index, name] of ["appearance", "updates", "data", "about"].entries()) {
        await page.click(`document.querySelectorAll(".settings-nav button")[${index}]`).catch(() => {});
        await shot(`settings-${name}`);
      }
    }
  }
  console.log(`screenshots in ${out}`);
  page.close();
} finally {
  // Stops only the NOAH started here, with its WebView2 children.
  execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
}
