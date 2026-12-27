// The end-to-end test of "My PCs": two windows of the built app stand in for two PCs. Each has its
// own data folder and name, and a stand-in for Cast (noah-peers/examples/two_casts.rs) connects them inside
// this PC, so nothing reaches the network and Windows asks nothing. No CLI runs.
//
// Run: pnpm tauri build --no-bundle, cargo build -p noah-peers --example two_casts, then pnpm e2e:pcs
// Keep the temporary folder for a look afterwards: NOAH_E2E_KEEP=1 pnpm e2e:pcs

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { built } from "./built.mjs";
import { connect } from "./cdp.mjs";

const APP = process.env.NOAH_E2E_APP ?? built("release", "noah.exe");
if (process.platform !== "win32") throw new Error("This test needs Windows.");
const CASTS = process.env.NOAH_E2E_CASTS ?? built("debug", join("examples", "two_casts.exe"));
if (!existsSync(CASTS)) throw new Error(`Build the stand-in first (cargo build -p noah-peers --example two_casts): ${CASTS} is missing`);
if (!existsSync(APP)) throw new Error(`Build AI Workspace first (pnpm tauri build --no-bundle): ${APP} is missing`);

let failures = 0;
function check(label, ok, extra = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${extra ? `  [${extra}]` : ""}`);
  return ok;
}
function must(label, ok, extra = "") {
  if (!check(label, ok, extra)) throw new Error(`stopping: ${label}`);
}

const listens = (port) => new Promise((resolve) => {
  const server = createServer().once("error", () => resolve(null)).listen(port, "127.0.0.1", () => {
    const found = server.address().port;
    server.close(() => resolve(found));
  });
});
const temp = mkdtempSync(join(tmpdir(), "noah-e2e-pcs-"));
const shots = join(temp, "shots");
mkdirSync(shots);
const gitDir = execFileSync("where", ["git"], { encoding: "utf8" }).split(/\r?\n/)[0].replace(/[\\/][^\\/]+$/, "");
const windows = process.env.SystemRoot ?? "C:\\Windows";

/** One "PC": a window of its own, with its own data. */
async function pc(name) {
  const root = join(temp, name.toLowerCase());
  const folder = (part) => {
    mkdirSync(join(root, part), { recursive: true });
    return join(root, part);
  };
  const debug = await listens(0);
  const env = {
    ...process.env,
    PATH: [gitDir, join(windows, "System32"), windows].join(";"),
    Path: undefined,
    COMPUTERNAME: name,
    NOAH_DATA_DIR: folder("data"),
    NOAH_CLI_HOME: folder("home"),
    LOCALAPPDATA: folder("local"),
    APPDATA: folder("roaming"),
    TEMP: folder("tmp"),
    TMP: folder("tmp"),
    WEBVIEW2_USER_DATA_FOLDER: folder("webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debug}`,
  };
  const app = spawn(APP, [], { env, stdio: "ignore" });
  const self = { name, app, projects: folder("projects"), page: null };
  open.push(self);
  let page = null;
  for (const end = Date.now() + 60_000; !page && Date.now() < end; ) {
    page = await connect(debug).catch(() => null);
    if (!page) await new Promise((r) => setTimeout(r, 250));
  }
  must(`${name}: window opened`, page !== null);
  self.page = page;
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 940, deviceScaleFactor: 1, mobile: false });
  const ready = `document.querySelectorAll(".rail [data-page]").length > 0`;
  await page.waitFor(ready, 30_000);
  await page.ev(`localStorage.setItem("noah.language", "en"); localStorage.setItem("noah.theme", "light"); location.reload(); 1`);
  await page.sleep(500);
  must(`${name}: window ready`, await page.waitFor(ready, 30_000));
  return self;
}
const open = [];
const helpers = [];

const shot = async (from, name) => writeFileSync(join(shots, `${name}.png`), await from.page.screenshot());
const goTo = (from, name) => from.page.click(`document.querySelector(".rail [data-page=${name}]")`);
const text = (path) => (existsSync(path) ? readFileSync(path, "utf8").replaceAll("\r\n", "\n") : null);
const git = (cwd, ...args) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const notice = (from) => from.page.ev(`document.querySelector(".notice")?.textContent ?? ""`);
/** Opens the project named shop from Home, which also asks the other PC how it stands. */
async function openShop(from) {
  await goTo(from, "workspace");
  const card = `[...document.querySelectorAll(".project-card")].find((c) => c.textContent.includes("shop"))`;
  must(`${from.name}: Home lists the project`, await from.page.waitFor(`!!${card}`));
  await from.page.click(card);
  must(`${from.name}: project opened`, await from.page.waitFor(`document.querySelector(".project-bar h1")?.textContent === "shop"`));
}
const stands = (from, state) => from.page.waitFor(`document.querySelector(".sync-bar")?.dataset.state === "${state}" && !document.querySelector(".sync-bar").dataset.busy`, 60_000);
/** Presses the one button. */
async function pull(from, there) {
  await openShop(from);
  must(`${from.name}: ${there} has something new`, await stands(from, "news"), await from.page.ev(`document.querySelector(".sync-bar")?.textContent ?? ""`));
  await from.page.button(`Pull from ${there}`, `document.querySelector(".sync-bar")`);
}
const stateOf = (from) => from.page.ev(`document.querySelector(".sync-bar")?.textContent ?? "no bar"`);
const same = (from) => stands(from, "same");

try {
  const [desk, laptop] = await Promise.all([pc("DESK"), pc("LAPTOP")]);

  // A folder with two repositories in it, one with a change that is not committed, and a secret.
  const shop = join(desk.projects, "shop");
  for (const part of ["web", "api"]) {
    const dir = join(shop, part);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "page.txt"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\n");
    writeFileSync(join(dir, ".gitignore"), ".env\n");
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", part);
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
  }
  writeFileSync(join(shop, "web", "draft.txt"), "not committed\n");
  await desk.page.invoke("add_project", { path: shop });
  await desk.page.invoke("save_project_memory", { project: shop, content: "Prices are in baht." });

  // 1. Cast connects them.
  await desk.page.ev(`location.reload(); 1`);
  await desk.page.sleep(500);
  await desk.page.waitFor(`!!document.querySelector(".rail [data-page=pcs]")`);
  for (const one of [desk, laptop]) {
    await goTo(one, "pcs");
    must(`${one.name}: says that Cast is needed`, await one.page.waitFor(`!!document.querySelector("[data-cast=missing]") && !document.querySelector("#pcs-mine")`));
  }
  const casts = spawn(CASTS, [join(temp, "desk", "data", "CastNoah"), "DESK", join(temp, "laptop", "data", "CastNoah"), "LAPTOP"], { stdio: ["pipe", "pipe", "inherit"] });
  helpers.push(casts);
  const said = [];
  casts.stdout.on("data", (data) => said.push(...String(data).split(/\r?\n/).filter(Boolean)));
  const cast = async (line) => {
    casts.stdin.write(`${line}\n`);
    for (const end = Date.now() + 5_000; said.at(-1) !== line && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  };
  // Asked and answered: a PC that could not say would be a problem.
  const nothingFar = async () => {
    const far = await laptop.page.invoke("far_projects");
    return far.projects.length === 0 && far.problems.length === 0;
  };
  const mine = `[...document.querySelectorAll("#pcs-mine")][0].closest("section")`;
  must("the window notices that Cast was opened", await desk.page.waitFor(`!!document.querySelector("[data-cast=on]")`, 15_000));
  check("nothing is shared at first", await desk.page.waitFor(`${mine}.querySelector("input:not(:disabled)")?.checked === false`));

  const lists = (from, name) => from.page.waitFor(`[...document.querySelectorAll(".pcs-list strong")].some((s) => s.textContent === "${name}")`, 60_000);
  must("both PCs see each other", (await lists(laptop, "DESK")) && (await lists(desk, "LAPTOP")));
  check("an unshared project stays unseen", (await nothingFar()));

  // 2. The project is ticked on one PC and copied to the other.
  await desk.page.click(`${mine}.querySelector("input")`);
  for (let i = 0; i < 100 && (await desk.page.invoke("shared_projects")).length === 0; i++) await desk.page.sleep(100);
  await laptop.page.button("Look again");
  must("a ticked project shows up on the other PC", await laptop.page.waitFor(`!!document.querySelector("[data-far-project=shop]")`));
  await shot(laptop, "1-far-project");
  const filler = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(import.meta.dirname, "file-dialog.ps1"), "-ProcessId", String(laptop.app.pid), "-Path", laptop.projects], { stdio: ["ignore", "pipe", "ignore"] });
  const filled = new Promise((resolve) => filler.on("exit", (code) => resolve(code === 0)));
  await laptop.page.button("Copy to this PC…");
  must("the folder dialog was filled", await filled);
  const copy = join(laptop.projects, "shop");
  must("the project arrives", await laptop.page.waitFor(`!!document.querySelector("[data-far-project=shop] button.link")`, 30_000), await notice(laptop));
  check("both repositories came, with their history", ["web", "api"].every((part) => git(join(copy, part), "log", "--format=%s") === part));
  check("a change that is not committed came too", text(join(copy, "web", "draft.txt")) === "not committed\n");
  check("ignored files stayed behind", !existsSync(join(copy, "web", ".env")) && !existsSync(join(copy, "api", ".env")));
  check("the project's memory came along", (await laptop.page.invoke("get_project_memory", { project: copy })) === "Prices are in baht.");
  await openShop(laptop);
  check("the copy is the same as the original", await same(laptop));

  // 3. One PC goes on; the other catches up with one button, and can go back.
  const page = (root, part = "web") => join(root, part, "page.txt");
  const change = (path, from, to) => writeFileSync(path, text(path).replace(from, to));
  change(page(shop), "one", "ONE desk");
  git(join(shop, "web"), "commit", "-q", "-am", "desk works");
  change(page(shop, "api"), "one", "API desk");
  await pull(laptop, "DESK");
  check("one press brings everything over", (await same(laptop)) && text(page(copy)).startsWith("ONE desk\n") && text(page(copy, "api")).startsWith("API desk\n"), await notice(laptop));
  check("the commit came with it", git(join(copy, "web"), "log", "-1", "--format=%s") === "desk works");
  await shot(laptop, "2-pulled");
  await laptop.page.click(`document.querySelector(".sync-bar .icon-button")`);
  check("undo brings the files and the branch back", (await stands(laptop, "news")) && text(page(copy)).startsWith("one\n") && git(join(copy, "web"), "log", "-1", "--format=%s") === "web");
  await pull(laptop, "DESK");
  check("it can be pulled again", (await same(laptop)) && text(page(copy)).startsWith("ONE desk\n"), `${await stateOf(laptop)}; ${text(page(copy)).split("\n")[0]}; ${await notice(laptop)}`);

  // 4. Both PCs go on at once, in different lines: both changes stay, whichever way it goes.
  change(page(shop), "seven", "SEVEN desk");
  change(page(copy), "three", "THREE laptop");
  await pull(laptop, "DESK");
  must("the pull ends", await laptop.page.waitFor(`document.querySelector(".sync-bar")?.dataset.state === "ours"`, 60_000), await stateOf(laptop));
  check("changes of both PCs are put together", text(page(copy)) === "ONE desk\ntwo\nTHREE laptop\nfour\nfive\nsix\nSEVEN desk\n", JSON.stringify(text(page(copy))));
  check("a pull changes nothing on the other PC", text(page(shop)) === "ONE desk\ntwo\nthree\nfour\nfive\nsix\nSEVEN desk\n");
  await pull(desk, "LAPTOP");
  check("the other PC gets the same", (await same(desk)) && text(page(shop)) === text(page(copy)));

  // 5. Both changed the same line: nothing changes until the user has said whose stays.
  change(page(shop), "five", "FIVE desk");
  change(page(copy), "five", "FIVE laptop");
  await pull(laptop, "DESK");
  must("the same line asks first", await laptop.page.waitFor(`document.querySelector("dialog[open] .clash-files")?.textContent.includes("web/page.txt")`, 60_000));
  check("nothing changed while it asks", text(page(copy)).includes("FIVE laptop"));
  await shot(laptop, "3-clash");
  await laptop.page.button("Take DESK's version");
  await laptop.page.waitFor(`!document.querySelector("dialog[open]")`, 60_000);
  check("the chosen version is there", text(page(copy)).includes("FIVE desk") && (await same(laptop)));

  // 6. A project that is not ticked any more is out of reach at once.
  await goTo(desk, "pcs");
  await desk.page.waitFor(`${mine}?.querySelector("input:not(:disabled)")?.checked === true`);
  await desk.page.click(`${mine}.querySelector("input")`);
  for (let i = 0; i < 100 && (await desk.page.invoke("shared_projects")).length > 0; i++) await desk.page.sleep(100);
  await goTo(laptop, "pcs");
  check("an unticked project is gone from the other PC", (await nothingFar()));
  check("the copy stays", text(page(copy)).includes("FIVE desk"));

  // 7. In Cast, its user stops this PC from using the projects, and allows it again.
  const linked = `[...document.querySelectorAll("#pcs-linked")][0].closest("section").textContent`;
  await cast("refuse 1");
  check("the page says whose right is missing", await laptop.page.waitFor(`${linked}.includes("DESK does not let this PC use its projects")`, 15_000));
  check("the other side says it too", await desk.page.waitFor(`${linked}.includes("This PC does not let LAPTOP use its projects")`, 15_000));
  await shot(laptop, "4-not-let");
  await cast("allow 1");
  check("and it works again", await laptop.page.waitFor(`!${linked}.includes("does not let")`, 15_000));

  // 8. AI Workspace is closed there, then Cast is.
  desk.page.close();
  execFileSync("taskkill", ["/PID", String(desk.app.pid), "/T", "/F"], { stdio: "ignore" });
  await laptop.page.sleep(1_500);
  await laptop.page.button("Look again");
  check("the page says that nobody answers there", await laptop.page.waitFor(`document.querySelector("[data-far-problem=DESK]")?.textContent.includes("AI Workspace is not open on that PC")`, 20_000));
  await cast("close 1");
  check("a PC whose Cast is closed is gone", await laptop.page.waitFor(`![...document.querySelectorAll(".pcs-list strong")].some((s) => s.textContent === "DESK")`, 40_000));

  for (const one of open) check(`${one.name}: no errors in the window`, one.page.errors.length === 0, one.page.errors.join(" | "));
} catch (error) {
  failures++;
  console.log(`FAIL ${error.message}`);
  for (const one of open) {
    const nothing = new Promise((r) => setTimeout(() => r(null), 5_000));
    const picture = one.page && (await Promise.race([one.page.screenshot().catch(() => null), nothing]));
    if (picture) writeFileSync(join(shots, `failure-${one.name}.png`), picture);
  }
} finally {
  for (const helper of helpers) helper.kill();
  // Stops only the windows started here, with their WebView2 children.
  for (const one of open) {
    one.page?.close();
    try {
      execFileSync("taskkill", ["/PID", String(one.app.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      // Gone already.
    }
  }
}

if (failures === 0 && !process.env.NOAH_E2E_KEEP) {
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  } catch (error) {
    console.log(`could not remove ${temp}: ${error.message}`);
  }
} else console.log(`kept for a look: ${temp}`);
console.log(failures === 0 ? "e2e:pcs: all checks passed" : `e2e:pcs: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
