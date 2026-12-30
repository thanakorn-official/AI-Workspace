// Checks the Windows installer `tauri build` made: it installs, the installed NOAH opens and works,
// and the uninstaller removes it again.
//
// The install goes to a temporary folder without shortcuts, and the installed NOAH runs on
// temporary data (NOAH_DATA_DIR), so the user's own data is never opened. The uninstaller runs
// without /DELETEAPPDATA, which would delete %APPDATA%\app.noah.desktop. The script stops before
// installing if NOAH is already installed, so it never replaces or removes a real installation.
//
// Run: pnpm tauri build, then pnpm e2e:installer (Windows only).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { built } from "./built.mjs";
import { $, connect, openPage, READY } from "./cdp.mjs";

if (process.platform !== "win32") {
  console.log("The installer check runs on Windows only.");
  process.exit(0);
}

const ROOT = resolve(import.meta.dirname, "..", "..");
const CONFIG = JSON.parse(readFileSync(join(ROOT, "src-tauri", "tauri.conf.json"), "utf8"));
const VERSION = CONFIG.version;
const BUNDLES = built("release", "bundle", "nsis");
const SETUP = join(BUNDLES, `${CONFIG.productName}_${VERSION}_x64-setup.exe`);
const UNINSTALL_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${CONFIG.productName}`;
// The installer also remembers its choices here; the uninstaller keeps that unless app data is deleted.
const CHOICES_KEY = `HKCU\\Software\\${CONFIG.identifier.split(".")[1]}\\${CONFIG.productName}`;
const PORT = Number(process.env.NOAH_E2E_PORT ?? 9335);

let failures = 0;
function check(label, ok, extra = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${extra ? `  [${extra}]` : ""}`);
  return ok;
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const keyExists = (key) => spawnSync("reg", ["query", key], { stdio: "ignore" }).status === 0;
function fingerprint(path) {
  if (!existsSync(path)) return "missing";
  const stat = statSync(path);
  return `${stat.size}:${stat.mtimeMs}`;
}

if (!existsSync(SETUP)) throw new Error(`Build the installer first (pnpm tauri build): ${SETUP} is missing`);
if (keyExists(UNINSTALL_KEY)) {
  console.log("AI Workspace is installed on this computer. The check stops here so it does not touch that installation.");
  process.exit(1);
}

const choicesBefore = keyExists(CHOICES_KEY);
const realData = join(process.env.APPDATA, CONFIG.identifier);
const realBefore = ["noah.sqlite", "noah.sqlite-wal"].map((name) => fingerprint(join(realData, name)));
const temp = mkdtempSync(join(tmpdir(), "noah-install-"));
const target = join(temp, "AI Workspace");
for (const dir of ["data", "home", "tmp", "webview"]) mkdirSync(join(temp, dir));

let app = null;
let installed = false;
try {
  // 1. Install, silently and without shortcuts. NSIS wants /D= last and unquoted, though the folder has a space.
  const install = spawnSync(SETUP, ["/S", "/NS", `/D=${target}`], { stdio: "ignore", timeout: 180_000, windowsVerbatimArguments: true });
  installed = existsSync(join(target, "noah.exe"));
  check("installer finished", install.status === 0, `exit ${install.status}`);
  check("AI Workspace installed in the chosen folder", installed && existsSync(join(target, "uninstall.exe")), readdirSync(temp).join(","));
  check("license and third-party notices installed", existsSync(join(target, "LICENSE.txt")) && readFileSync(join(target, "THIRD_PARTY_NOTICES.txt"), "utf8").includes("--- tauri "), installed ? readdirSync(target).join(",") : "");
  check("installed NOAH is listed in Windows' installed apps", keyExists(UNINSTALL_KEY));
  if (!installed) throw new Error("nothing to open");

  // 2. Open the installed NOAH on temporary data.
  app = spawn(join(target, "noah.exe"), [], {
    stdio: "ignore",
    env: {
      ...process.env,
      NOAH_DATA_DIR: join(temp, "data"),
      NOAH_CLI_HOME: join(temp, "home"),
      TEMP: join(temp, "tmp"),
      TMP: join(temp, "tmp"),
      WEBVIEW2_USER_DATA_FOLDER: join(temp, "webview"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
    },
  });
  let open = false;
  for (let waited = 0; waited < 60_000 && !open; waited += 250) {
    open = await fetch(`http://127.0.0.1:${PORT}/json`).then(() => true, () => false);
    if (!open) await sleep(250);
  }
  check("installed NOAH opened its window", open);
  const page = await connect(PORT);
  check("pages are drawn", await page.waitFor(READY, 30_000));
  const overview = await page.invoke("app_overview");
  check("it is this version", overview.version === VERSION, overview.version);
  check("it uses the temporary data folder", overview.dataDir.toLowerCase().startsWith(temp.toLowerCase()), overview.dataDir);
  check("its database is set up", overview.schemaVersion > 0 && overview.agentCount > 0, `schema ${overview.schemaVersion}`);
  await openPage(page, "settings");
  check("settings open, with this version", await page.waitFor(`${$(".ui-page-head h1")}?.textContent === ${$(".ui-nav [data-to=settings] span")}.textContent && ${$(".ui-main")}.textContent.includes(${JSON.stringify(VERSION)})`));
  writeFileSync(join(temp, "installed.png"), await page.screenshot());
  check("no errors in the window", page.errors.length === 0, page.errors.join(" | "));
  page.close();
} catch (error) {
  check(error.message, false);
} finally {
  if (app) {
    // taskkill also reports an error when a WebView2 child ended first; the uninstall must follow anyway.
    spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore", timeout: 30_000 });
    await sleep(1500);
  }
}

// 3. Uninstall. The NSIS uninstaller copies itself away and finishes in the background, so wait.
if (installed) {
  spawnSync(join(target, "uninstall.exe"), ["/S"], { stdio: "ignore", timeout: 120_000 });
  let gone = false;
  for (let waited = 0; waited < 60_000 && !gone; waited += 500) {
    gone = !existsSync(join(target, "noah.exe")) && !keyExists(UNINSTALL_KEY);
    if (!gone) await sleep(500);
  }
  check("uninstaller removed NOAH and its listing", gone);
}

// Remove what the installer remembered (the install folder) only if this run made the key and
// everything in it points into this run's temporary folder.
if (!choicesBefore && keyExists(CHOICES_KEY)) {
  const listing = spawnSync("reg", ["query", CHOICES_KEY, "/s"], { encoding: "utf8" }).stdout ?? "";
  const values = listing.split(/\r?\n/).filter((line) => line.trim() !== "" && !line.startsWith("HKEY_"));
  if (values.every((line) => line.toLowerCase().includes(temp.toLowerCase()))) spawnSync("reg", ["delete", CHOICES_KEY, "/f"], { stdio: "ignore" });
  check("no registry entries left behind", !keyExists(CHOICES_KEY), values.join(" "));
}

const realAfter = ["noah.sqlite", "noah.sqlite-wal"].map((name) => fingerprint(join(realData, name)));
check("the user's own NOAH data was not touched", JSON.stringify(realBefore) === JSON.stringify(realAfter));

if (failures === 0) {
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  } catch (error) {
    console.log(`could not remove ${temp}: ${error.message}`);
  }
} else console.log(`kept for a look: ${temp}`);
console.log(failures === 0 ? "installer: all checks passed" : `installer: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
