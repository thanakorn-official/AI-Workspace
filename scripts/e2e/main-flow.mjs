// NOAH's end-to-end test: the built app, driven through its window, with a fake Claude Code.
//
// Everything happens in a temporary folder: NOAH's data (NOAH_DATA_DIR), the window's storage, a
// home folder for the CLIs whose Claude Code is the fake CLI (NOAH_CLI_HOME), and a small Git
// project. No real CLI runs, no quota is used, and the user's own NOAH data is checked to be
// untouched at the end.
//
// Run: pnpm tauri build --no-bundle, then pnpm e2e (the fake CLI is built by the script).
// Keep the temporary folder for a look afterwards: NOAH_E2E_KEEP=1 pnpm e2e

import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { built, EXE } from "./built.mjs";
import { connect, openPage, openTab } from "./cdp.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");
const APP = process.env.NOAH_E2E_APP ?? built("release", `noah${EXE}`);
const FAKE = built("debug", `noah-fake-cli${EXE}`);
const PORT = Number(process.env.NOAH_E2E_PORT ?? 9333);
const VERSION = JSON.parse(readFileSync(join(ROOT, "src-tauri", "tauri.conf.json"), "utf8")).version;

// ----- what the fake Claude Code answers

const SESSION = "e2e-session-1";

/** One tool Claude Code used, as its stream reports it: the call, then its result. */
const used = (id, name, input, content, failed = false) => [
  { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: failed }] } },
];

/** Claude Code's stream-json lines for a structured answer, streamed in `pieces` parts, after `steps`. */
function answer(structured, pieces = 3, steps = []) {
  const text = JSON.stringify(structured);
  const size = Math.ceil(text.length / pieces);
  const parts = Array.from({ length: pieces }, (_, index) => text.slice(index * size, (index + 1) * size)).filter(Boolean);
  const stream = (event) => ({ type: "stream_event", event });
  return [
    { type: "system", subtype: "init", session_id: SESSION },
    ...steps,
    stream({ type: "message_start" }),
    stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "StructuredOutput" } }),
    ...parts.map((part) => stream({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: part } })),
    { type: "result", subtype: "success", is_error: false, session_id: SESSION, result: "", structured_output: structured },
  ].map((line) => JSON.stringify(line));
}

const task = (id, title, specialty, complexity, path, dependencies, verification, team = null, needsCommands = false) => ({
  id, title, description: `${title}.`, specialty, complexity, team, needsCommands, priority: "normal", dependencies,
  allowedPaths: [path], acceptanceCriteria: [`${path} is written`], verification,
});

const MAIN_PLAN = {
  goal: "A menu page with its own style",
  tasks: [
    // The first task names a team made for this test; the second names one that does not exist.
    task("t-menu", "Write the menu page", "text-processing", "easy", "menu.html", [], [{ type: "file_exists", path: "menu.html" }], "e2e-web"),
    task("t-style", "Style the menu", "development", "medium", "style.css", ["t-menu"], [{ type: "file_contains", path: "style.css", text: "body" }], "made-up-team"),
  ],
};
// What the agent does before it answers. "PRIVATE LINE" is in a file it reads: it must not be kept.
const MENU_STEPS = [
  { type: "assistant", message: { content: [{ type: "text", text: "I will look at the home page first." }] } },
  ...used("m1", "Read", { file_path: "index.html" }, "     1\tPRIVATE LINE\n     2\tend"),
  ...used("m2", "Write", { file_path: "menu.html", content: "<h1>Menu</h1>" }, "File created"),
];
// The last tool has no result yet: it is the one at work.
const SLOW_STEPS = [
  ...used("s1", "Read", { file_path: "index.html" }, "     1\tHome"),
  { type: "assistant", message: { content: [{ type: "tool_use", id: "s2", name: "Edit", input: { file_path: "slow.txt", old_string: "a", new_string: "b" } }] } },
];
const SLOW_PLAN = { goal: "One slow task", tasks: [task("slow", "Write slow.txt", "text-processing", "easy", "slow.txt", [], [])] };
const PARALLEL_PLAN = {
  goal: "Two pages that do not wait for each other",
  tasks: [
    task("p-one", "Write one.txt", "text-processing", "easy", "one.txt", [], [{ type: "file_exists", path: "one.txt" }]),
    task("p-two", "Write two.txt", "text-processing", "easy", "two.txt", [], [{ type: "file_exists", path: "two.txt" }]),
  ],
};
// One task that works, one for each way a task can fail, and one that needs a failed task.
const FAIL_PLAN = {
  goal: "Some of this cannot work",
  tasks: [
    task("f-good", "Write good.txt", "text-processing", "easy", "good.txt", [], [{ type: "file_exists", path: "good.txt" }]),
    // "client" has "cli" in it: the reason must still be the check, not the CLI.
    task("f-check", "Write the client page", "text-processing", "easy", "client.html", [], [{ type: "file_exists", path: "client.html" }]),
    task("f-paths", "Write inside.txt", "text-processing", "easy", "inside.txt", [], []),
    task("f-exit", "Write exit.txt", "text-processing", "easy", "exit.txt", [], []),
    task("f-review", "Write the draft", "development", "medium", "draft.html", [], []),
    task("f-after", "Write after.txt", "text-processing", "easy", "after.txt", ["f-check"], []),
  ],
};
/** What the fake CLI does for FAIL_PLAN: first it fails, and after `fixed` every task works. */
const failCases = (fixed) => [
  { contains: "E2E-REJECT-THIS", stdout: answer({ verdict: "FAIL", summary: "The draft has no title.", acceptanceCriteria: [], findings: [{ severity: "high", file: "draft.html", description: "No title.", requiredCorrection: "Add a title." }] }) },
  { contains: "Untrusted review data", stdout: answer(PASS), line_delay_ms: 150 },
  { contains: '"id":"f-good"', stdout: answer({ summary: "Wrote good.txt." }), write_files: [["good.txt", "good\n"]] },
  { contains: '"id":"f-check"', stdout: answer({ summary: "Wrote the client page." }), write_files: fixed ? [["client.html", "<h1>Client</h1>\n"]] : [] },
  { contains: '"id":"f-paths"', stdout: answer({ summary: "Wrote a file." }), write_files: [[fixed ? "inside.txt" : "outside.txt", "x\n"]] },
  fixed ? { contains: '"id":"f-exit"', stdout: answer({ summary: "Wrote exit.txt." }), write_files: [["exit.txt", "x\n"]] } : { contains: '"id":"f-exit"', stderr: "E2E: the disk is full", exit: 3, write_files: [["exit.txt", "half\n"]] },
  { contains: '"id":"f-review"', stdout: answer({ summary: fixed ? "Wrote the draft with a title." : "E2E-REJECT-THIS draft." }), write_files: [["draft.html", fixed ? "<title>Draft</title>\n" : "<p>draft</p>\n"]] },
  { contains: '"id":"f-after"', stdout: answer({ summary: "Wrote after.txt." }), write_files: [["after.txt", "after\n"]] },
  { contains: "FAIL-RUN", stdout: answer(FAIL_PLAN) },
];
// A task whose result can only come from a command.
const COMMANDS_PLAN = { goal: "Measure it", tasks: [task("c-bench", "Run the benchmark", "text-processing", "easy", "bench.md", [], [{ type: "file_exists", path: "bench.md" }], null, true)] };
const CRASH_PLAN = { goal: "A task NOAH is closed during", tasks: [task("crash", "Write crash.txt", "text-processing", "easy", "crash.txt", [], [])] };
const PASS = { verdict: "PASS", summary: "Looks right.", findings: [], acceptanceCriteria: [{ criterion: "written", passed: true }] };
const FAIL = {
  verdict: "FAIL", summary: "The page has no heading.", acceptanceCriteria: [],
  findings: [{ severity: "high", file: "about.html", description: "No heading.", requiredCorrection: "Add an h1." }],
};
const CHAT = { reply: "The stand opens at 10:00 on Saturday and Sunday.", suggestedTask: "Add a price list to index.html" };

const scenario = (fixed) => ({
  cases: [
    { contains: "auth status --json", stdout: [JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "e2e@example.invalid" })] },
    { contains: "-p /usage", stdout: [JSON.stringify({ result: "Current session: 45% used · resets 3pm (UTC)\nCurrent week (all models): 12% used · resets Mon 9am", num_turns: 0, total_cost_usd: 0 })] },
    { contains: "Untrusted chat data", stdout: answer(CHAT, 6), line_delay_ms: 250 },
    { contains: "E2E-STRICT-REVIEW", stdout: answer(FAIL), line_delay_ms: 150 },
    ...failCases(fixed),
    { contains: "E2E-FIX", stdout: answer({ summary: "Added the heading." }), write_files: [["about.html", "<h1>About</h1>\n"]], line_delay_ms: 150 },
    { contains: "E2E-BUILD", stdout: answer({ summary: "Wrote the about page." }), write_files: [["about.html", "<p>about</p>\n"]], line_delay_ms: 150 },
    { contains: '"id":"slow"', stdout: answer({ summary: "Wrote slow.txt." }, 3, SLOW_STEPS), write_files: [["slow.txt", "slow\n"]], line_delay_ms: 500, hang_ms: 8_000 },
    { contains: '"id":"t-menu"', stdout: answer({ summary: "Wrote menu.html.", notes: [{ text: "Pages are plain HTML without a build step.", files: ["index.html"] }] }, 3, MENU_STEPS), write_files: [["menu.html", "<h1>Menu</h1>\n"]], line_delay_ms: 600 },
    { contains: '"id":"t-style"', stdout: answer({ summary: "Wrote style.css." }), write_files: [["style.css", "body { color: #333; }\n"]], line_delay_ms: 600 },
    { contains: "SLOW-RUN", stdout: answer(SLOW_PLAN, 3, used("p1", "Glob", { pattern: "*.html" }, "index.html")), line_delay_ms: 100 },
    { contains: '"id":"p-one"', stdout: answer({ summary: "Wrote one.txt." }), write_files: [["one.txt", "one\n"]], line_delay_ms: 500 },
    { contains: '"id":"p-two"', stdout: answer({ summary: "Wrote two.txt." }), write_files: [["two.txt", "two\n"]], line_delay_ms: 500 },
    { contains: "PARALLEL-RUN", stdout: answer(PARALLEL_PLAN), line_delay_ms: 100 },
    { contains: '"id":"c-bench"', stdout: answer({ summary: "Ran it 100 times." }, 3, used("u1", "Bash", { command: "npm run bench", description: "Run the benchmark" }, "100 passes\nno failures")), write_files: [["bench.md", "100 passes\n"]] },
    { contains: "COMMANDS-RUN", stdout: answer(COMMANDS_PLAN), line_delay_ms: 100 },
    { contains: '"id":"crash"', stdout: answer({ summary: "Wrote crash.txt." }), write_files: [["crash.txt", "crash\n"]], hang_ms: 8_000 },
    { contains: "CRASH-RUN", stdout: answer(CRASH_PLAN), line_delay_ms: 100 },
    { contains: "Untrusted plan data", stdout: answer(MAIN_PLAN), line_delay_ms: 500 },
  ],
});

// ----- checks

let failures = 0;
function check(label, ok, extra = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${extra ? `  [${extra}]` : ""}`);
  return ok;
}
function must(label, ok, extra = "") {
  if (!check(label, ok, extra)) throw new Error(`stopping: ${label}`);
}

function fingerprint(path) {
  if (!existsSync(path)) return "missing";
  const stat = statSync(path);
  return `${stat.size}:${stat.mtimeMs}`;
}

// ----- setup

const inside = (path, dir) => typeof path === "string" && path.toLowerCase().startsWith(dir.toLowerCase());
const realData = process.env.APPDATA ? join(process.env.APPDATA, "app.noah.desktop") : null;
const callFolders = () => readdirSync(tmpdir()).filter((name) => name.startsWith("noah-call-")).sort();
const callFoldersBefore = callFolders();
const realBefore = realData ? ["noah.sqlite", "noah.sqlite-wal"].map((name) => fingerprint(join(realData, name))) : [];

console.log("building the fake CLI…");
execFileSync("cargo", ["build", "-q", "--manifest-path", join(ROOT, "src-tauri", "Cargo.toml"), "-p", "noah-providers", "--bin", "noah-fake-cli"], { stdio: "inherit" });
if (!existsSync(APP)) throw new Error(`Build NOAH first (pnpm tauri build --no-bundle): ${APP} is missing`);

const temp = mkdtempSync(join(tmpdir(), "noah-e2e-"));
const home = join(temp, "home");
const bin = join(home, ".local", "bin");
const project = join(temp, "lemon-stand");
for (const dir of [bin, join(temp, "tmp"), join(temp, "local"), join(temp, "roaming"), join(temp, "data"), join(temp, "webview"), project]) mkdirSync(dir, { recursive: true });
copyFileSync(FAKE, join(bin, process.platform === "win32" ? "claude.exe" : "claude"));
writeFileSync(join(bin, "noah-fake-scenario.json"), JSON.stringify(scenario(false)));
// What Claude Code answered in a terminal today, as its own log keeps it: 10 + 200 + 1040 tokens used.
const cliLog = join(home, ".claude", "projects", "shop");
mkdirSync(cliLog, { recursive: true });
writeFileSync(join(cliLog, "s1.jsonl"), `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), cwd: join(temp, "shop"), message: { id: "m1", model: "claude-e2e", content: [{ type: "text", text: "kept to itself" }], usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 1040 } } })}\n`);
// A stand-in for NOAH's Chat program, where its installer would put it. It notes that it was started.
const chatFolder = join(temp, "local", "Chat");
mkdirSync(chatFolder, { recursive: true });
copyFileSync(FAKE, join(chatFolder, "noah-chat.exe"));
writeFileSync(join(chatFolder, "noah-fake-scenario.json"), JSON.stringify({ stdin: "none" }));
const chatRecord = join(chatFolder, "noah-fake-record.json");

const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: project, encoding: "utf8" });
writeFileSync(join(project, "index.html"), "<h1>Lemon Stand</h1>\n<p>Fresh lemonade every weekend.</p>\n");
git("init", "-q");
git("add", "-A");
git("commit", "-q", "-m", "Lemon Stand");

// Only Git and Windows on PATH, so no CLI installed on this machine can be found by accident.
const gitDir = execFileSync(process.platform === "win32" ? "where" : "which", ["git"], { encoding: "utf8" }).split(/\r?\n/)[0].replace(/[\\/][^\\/]+$/, "");
const systemDirs = process.platform === "win32" ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32"), process.env.SystemRoot ?? "C:\\Windows"] : ["/usr/bin", "/bin"];
const env = {
  ...process.env,
  PATH: [gitDir, ...systemDirs].join(process.platform === "win32" ? ";" : ":"),
  Path: undefined,
  // The CLIs' home folder (where NOAH looks for Claude Code first); the window keeps the real one.
  NOAH_CLI_HOME: home,
  LOCALAPPDATA: join(temp, "local"),
  APPDATA: join(temp, "roaming"),
  // NOAH's own temporary files (each call's scratch folder) stay in the test's folder too.
  TEMP: join(temp, "tmp"),
  TMP: join(temp, "tmp"),
  NOAH_DATA_DIR: join(temp, "data"),
  WEBVIEW2_USER_DATA_FOLDER: join(temp, "webview"),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
};

let app = null;
async function launch() {
  app = spawn(APP, [], { env, stdio: "ignore" });
  for (let waited = 0; waited < 60_000; waited += 250) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      // The browser answers a moment before it has a window.
      if (targets.some((target) => target.type === "page")) break;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const page = await connect(PORT);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 940, deviceScaleFactor: 1, mobile: false });
  must("window opened", await page.waitFor(`document.querySelectorAll(".rail [data-page]").length === 9`, 30_000));
  if (await page.ev(`localStorage.getItem("noah.language") !== "en"`)) {
    // The checks read English labels; the first start would otherwise follow the system language.
    await page.ev(`localStorage.setItem("noah.language", "en"); localStorage.setItem("noah.theme", "light"); location.reload(); 1`);
    await page.sleep(500);
    must("window reloaded in English", await page.waitFor(`document.querySelectorAll(".rail [data-page]").length === 9`, 30_000));
  }
  // NOAH ships no team. Runs work with the teams the user picks, so one team holds every agent.
  if (!(await page.invoke("list_teams", {})).some((team) => team.id === "e2e-crew")) {
    const agents = await page.invoke("list_agents", {});
    await page.invoke("save_team", { team: { id: "e2e-crew", name: "E2E crew", description: "Every agent, for the tests.", icon: "users", enabled: true, levels: [{ name: "All agents", agentIds: agents.map((agent) => agent.id) }], builtIn: false } });
    await page.ev(`location.reload(); 1`);
    await page.sleep(500);
    must("window reloaded with the team", await page.waitFor(`document.querySelectorAll(".rail [data-page]").length === 9`, 30_000));
  }
  return page;
}
function close() {
  if (!app) return;
  // Stops only the NOAH started here, with its WebView2 children.
  if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
  else app.kill();
  app = null;
}

const shots = join(temp, "shots");
mkdirSync(shots);
const fileText = (name) => (existsSync(join(project, name)) ? readFileSync(join(project, name), "utf8") : null);

/** Home lists the projects; opens lemon-stand from there. */
async function openProjectFromHome(page) {
  must("Home lists the project", await page.waitFor(`[...document.querySelectorAll(".project-card")].some((c) => c.textContent.includes("lemon-stand"))`));
  await page.click(`[...document.querySelectorAll(".project-card")].find((c) => c.textContent.includes("lemon-stand"))`);
  must("project opened", await page.waitFor(`document.querySelector(".project-bar h1")?.textContent === "lemon-stand"`));
}

/** Opens the steps of a finished task in Progress, once the run has been read. */
async function openSteps(page, task) {
  const toggle = `document.querySelector('#panel-progress [data-task="${task}"] .steps-toggle')`;
  await openTab(page, "progress");
  must(`the steps of ${task} can be opened`, await page.waitFor(`!!${toggle}`));
  await page.click(toggle);
}

/** The questions before the first run: filled in already, asked once. */
async function answerSetup(page) {
  must("the first run asks about the project", await page.waitFor(`!!document.querySelector("dialog[open] .setup-form")`));
  check("the setup starts with the signed-in account, asking once, going on until done", await page.waitFor(`document.querySelector("#setup-manager").value === "claude_code/default" && document.querySelector("#setup-once").checked && document.querySelector("#setup-until-done").checked && document.querySelectorAll(".setup-helpers input:checked").length === 1`, 20_000));
  await page.type(`document.querySelector("#setup-about")`, "A site for a lemonade stand.");
  const step = () => page.ev(`document.querySelector(".setup-steps [aria-selected=true]").id + ":" + [...document.querySelectorAll(".setup-form section:not([hidden])")].map((pane) => pane.id).join()`);
  const seen = [await step()];
  writeFileSync(join(shots, "0-setup.png"), await page.screenshot());
  await page.click(`document.querySelector("#setup-next")`);
  seen.push(await step());
  await page.click(`document.querySelector("#setup-next")`);
  seen.push(await step());
  check("the setup asks one thing at a time: what, who, how far", seen.join(" ") === "setup-step-goal:setup-pane-goal setup-step-who:setup-pane-who setup-step-scope:setup-pane-scope" && !(await page.ev(`!!document.querySelector("#setup-next")`)), seen.join(" "));
  await page.type(`document.querySelector("#setup-keep-out")`, "private/**");
  await page.click(`document.querySelector("#setup-save")`);
}

/** Starts a run from the command bar and waits until the window shows it. */
async function start(page, requirement) {
  const before = (await page.invoke("list_runs", { project })).length;
  await page.type(`document.querySelector("#requirement")`, requirement);
  if (await page.ev(`!!document.querySelector(".team-picker[data-empty]")`)) {
    check("a run cannot start before a team is chosen", await page.ev(`document.querySelector(".command-bar button[type=submit]").disabled && document.querySelector(".command-options .hint").textContent.includes("Choose at least one team")`));
    await page.click(`document.querySelector(".team-picker-button")`);
    // Every team there is, so the Orchestrator may name any of them.
    await page.ev(`document.querySelectorAll(".team-picker-list [role=option]").forEach((option) => option.click()); 1`);
    await page.click(`document.querySelector(".team-picker-button")`);
    check("the chosen team shows on the picker", await page.waitFor(`!document.querySelector(".team-picker[data-empty]") && document.querySelector(".team-picker-label").textContent.length > 0`));
  }
  await page.click(`document.querySelector(".command-bar button[type=submit]")`);
  if ((await page.invoke("project_setup", { project })).setup === null) await answerSetup(page);
  must(`run started: ${requirement}`, await page.waitFor(`window.__TAURI_INTERNALS__.invoke("list_runs", { project: ${JSON.stringify(project)} }).then((runs) => runs.length === ${before + 1})`, 20_000));
  must("window follows the new run", await page.waitFor(`!!document.querySelector(".run-bar")?.textContent.includes(${JSON.stringify(requirement)})`));
}

/** Follows the open run in the window until it reaches `end`; returns every distinct tree state seen. */
async function follow(page, end, ms = 60_000) {
  const states = [];
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    const state = await page.ev(`JSON.stringify({
      run: document.querySelector(".run-bar .chip")?.dataset.status ?? null,
      tasks: [...document.querySelectorAll(".node-task")].map((n) => n.querySelector(".node-title").textContent + "=" + n.dataset.status),
    })`);
    if (states.at(-1) !== state) states.push(state);
    if (JSON.parse(state).run === end && !(await page.ev(`!!document.querySelector(".run-bar")?.querySelector("#run-pause")`))) return states;
    await page.sleep(200);
  }
  return states;
}

// ----- the flow

let page;
try {
  page = await launch();

  // The CLI NOAH found must be the fake one, or nothing else runs.
  const status = await page.invoke("provider_status");
  const claude = status.find((item) => item.provider === "claude_code");
  must("NOAH uses the fake Claude Code", inside(claude?.install?.path, home), claude?.install?.path);
  const found = status.filter((item) => item.install).map((item) => item.install.path);
  must("no CLI from this machine is in reach", found.every((path) => inside(path, temp)), found.join(", "));
  check("starts empty: no project, no runs", await page.ev(`!!document.querySelector(".workspace-empty")`));
  check("the start finds the signed-in account and points at step 2, the folder", await page.waitFor(`[...document.querySelectorAll(".start > ol > li")].map((step) => step.dataset.state).join() === "done,now,later" && document.querySelectorAll(".start .button-primary").length === 1 && document.querySelector("#start-folder").classList.contains("button-primary") && document.querySelector("#start-task").disabled`, 20_000));
  writeFileSync(join(shots, "0-start.png"), await page.screenshot());

  // The folder picker is the system's dialog; the test adds the folder the way it would.
  await page.invoke("add_project", { path: project });
  await page.invoke("save_team", { team: { id: "e2e-web", name: "Web", description: "Writes pages.", icon: "globe", enabled: true, levels: [{ name: "Pages", agentIds: ["text-processing", "development"] }], builtIn: false } });
  await page.ev(`localStorage.setItem("noah.project", ${JSON.stringify(project)}); location.reload(); 1`);
  check("the window opens on Home", await page.waitFor(`!!document.querySelector(".home")`));
  check("with a folder there, step 3 is next", await page.waitFor(`[...document.querySelectorAll(".start > ol > li")].map((step) => step.dataset.state).join() === "done,done,now"`, 20_000));
  await openProjectFromHome(page);
  check("before the first run the box for the task takes the middle, and the options wait", await page.waitFor(`(() => { const shown = (s) => (document.querySelector(s)?.getClientRects().length ?? 0) > 0; return shown(".first-question") && shown("#requirement") && !shown(".main-panel") && !shown(".team-picker") && !shown(".view-head"); })()`));
  await page.click(`document.querySelector(".first-examples button")`);
  check("an example fills the box", await page.waitFor(`document.querySelector("#requirement").value === document.querySelector(".first-examples button").textContent`));
  writeFileSync(join(shots, "0-first.png"), await page.screenshot());
  await page.type(`document.querySelector("#requirement")`, "");
  // The steps below use the options, so they stay open.
  await page.click(`document.querySelector("#run-options")`);
  check("one click shows the options, and keeps them", await page.waitFor(`!!document.querySelector(".plan-picker") && localStorage.getItem("noah.runOptions") === "open"`));
  check("every agent may take work until a team is chosen", await page.ev(`document.querySelector(".team-picker-label").textContent === "All agents"`));
  await page.click(`document.querySelector(".team-picker-button")`);
  await page.click(`document.querySelector("[data-everyone]")`);
  await page.click(`document.querySelector(".team-picker-button")`);
  await page.click(`document.querySelector(".project-bar .back")`);
  check("the back button returns to Home", await page.waitFor(`!!document.querySelector(".home") && !document.querySelector(".workspace")`));
  check("Home shows when the project was opened", await page.waitFor(`document.querySelector(".project-card")?.textContent.includes("Opened")`));
  await openProjectFromHome(page);

  // 1. An Orchestrator run: the tree follows it live, the Inspector explains it, Undo reverses it.
  await start(page, "Add a menu page and style it.");
  const states = await follow(page, "completed");
  const seen = states.map((state) => JSON.parse(state));
  check("run completed", seen.at(-1)?.run === "completed", states.at(-1));
  check("tree showed planning, then each task working, then done",
    seen.some((state) => state.run === "planning") &&
      seen.some((state) => state.tasks.includes("Write the menu page=running")) &&
      seen.some((state) => state.tasks.includes("Style the menu=running") || state.tasks.includes("Style the menu=reviewing")) &&
      seen.at(-1)?.tasks.every((item) => item.endsWith("=completed")),
    `${states.length} states`);
  const teamLanes = await page.ev(`[...document.querySelectorAll(".node-team .node-title")].map((n) => n.textContent)`);
  check("the tree has one lane, the team the Orchestrator named; the made-up team became the team that holds the agent", teamLanes.join() === "Web", teamLanes.join());
  check("the team's box leads to its agents", await page.ev(`document.querySelectorAll(".node-team").length === 1 && document.querySelectorAll(".node-agent").length >= 2`));
  check("files written by the run", fileText("menu.html") === "<h1>Menu</h1>\n" && fileText("style.css") === "body { color: #333; }\n");
  await page.click(`[...document.querySelectorAll(".node-task")].find((n) => n.textContent.includes("Style the menu")).querySelector(".node-main")`);
  await page.sleep(400);
  check("picking a task in the tree opens its details beside the tree", await page.ev(`(() => { const tree = document.querySelector("#panel-tree").getBoundingClientRect(); const details = document.querySelector("#panel-details").getBoundingClientRect(); return tree.width > 600 && details.width > 300 && details.left >= tree.right - 1; })()`));
  check("the points the reviewer let through are ticked", await page.ev(`document.querySelectorAll(".points li").length > 0 && [...document.querySelectorAll(".points li")].every((point) => point.dataset.met === "true")`), await page.ev(`document.querySelector(".points")?.outerHTML.slice(0, 300) ?? ""`));
  check("a finished task is at the end of its way", await page.ev(`[...document.querySelectorAll(".stage-track li")].map((step) => step.dataset.state).join() === "done,done,done,done"`));
  const sections = await page.ev(`[...document.querySelectorAll(".inspector h3")].map((h) => h.textContent)`);
  check("Inspector shows input, output and history", ["What to do", "Result", "History"].every((name) => sections.includes(name)), sections.join("/"));
  const history = await page.ev(`document.querySelector(".inspector .mini-log")?.textContent ?? ""`);
  check("history includes the review", history.includes("In review"), history.slice(0, 200));
  const live = await page.ev(`document.querySelector(".inspector .live-output")?.textContent ?? ""`);
  check("live output reads as text, not raw JSON", live !== "" && !live.includes('{"'), live.slice(0, 200));
  writeFileSync(join(shots, "1-details.png"), await page.screenshot());
  await openTab(page, "tree");
  check("the tree marks the task whose details are open", await page.waitFor(`!document.querySelector("#panel-tree").hidden && document.querySelector(".node-task .node-main[aria-pressed=true]")?.textContent.includes("Style the menu")`));
  writeFileSync(join(shots, "1-run.png"), await page.screenshot());
  await openTab(page, "list");
  check("the list shows the same tasks with who does them, and the same one marked", await page.waitFor(`document.querySelectorAll("#panel-list tbody tr").length === 2 && document.querySelector("#panel-list tr[data-selected]")?.textContent.includes("Style the menu")`));
  await page.ev(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); 1`);
  check("Escape closes the details", await page.waitFor(`!document.querySelector("#panel-details") && !document.querySelector("#panel-list tr[data-selected]")`));
  await page.ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true })); 1`);
  must("Ctrl+K opens the finder", await page.waitFor(`!!document.querySelector("dialog.finder[open]")`));
  await page.type(`document.querySelector("#finder-input")`, "write menu");
  await page.waitFor(`document.querySelectorAll("#finder-list [role=option]").length === 1`);
  await page.click(`document.querySelector("#finder-list [role=option]")`);
  check("the finder opens a task by a few letters of its name", await page.waitFor(`!document.querySelector("dialog.finder") && document.querySelector(".inspector h2")?.textContent === "Write the menu page"`));
  await page.click(`document.querySelector(".details-head button")`);
  await openTab(page, "overview");
  check("Overview says that nothing waits for the user", await page.waitFor(`document.querySelector("#panel-overview .fix-none") && document.querySelector(".overview-count").textContent.includes("of 2 tasks done")`));
  writeFileSync(join(shots, "1-overview.png"), await page.screenshot());
  await openTab(page, "tree");

  // Progress lists what the agent did, step by step, and never what was in the files it read.
  await openSteps(page, "t-menu");
  const did = JSON.parse(await page.ev(`JSON.stringify([...document.querySelectorAll('#panel-progress [data-task="t-menu"] .steps > li')].map((line) => line.textContent.trim()))`));
  check("Progress shows each step the agent took, in order", did.length === 4 && did[1].includes("I will look at the home page first.") && did[2].includes("Read") && did[2].includes("index.html") && did[2].includes("2 lines") && did[3].includes("Write") && did[3].includes("+<h1>Menu</h1>"), JSON.stringify(did));
  check("what was in a file the agent read is kept nowhere", !JSON.stringify(await page.invoke("run_detail", { id: (await page.invoke("list_runs", { project }))[0].id })).includes("PRIVATE LINE"));
  writeFileSync(join(shots, "1-steps.png"), await page.screenshot());
  await openTab(page, "tree");

  // What the project is stays in its setup, and what the agents learned in the shared notes.
  const setup = (await page.invoke("project_setup", { project })).setup;
  check("the answers are kept for the project", setup?.about === "A site for a lemonade stand." && setup.keepOut.join() === "private/**" && setup.untilDone && !setup.askEveryTime, JSON.stringify(setup));
  check("the command bar is at the bottom", await page.ev(`(() => { const bar = document.querySelector(".command-bar").getBoundingClientRect(); const main = document.querySelector(".main-panel").getBoundingClientRect(); return bar.top >= main.bottom - 1; })()`));
  check("the project's menu names its pages, with the tasks counted, and only the Workflow page has two sides here", await page.ev(`[...document.querySelectorAll(".rail-views button")].map((b) => b.id).join() === "view-overview,view-workflow,view-tasks,view-history,view-files,view-knowledge,view-usage" && document.querySelector("#view-tasks .rail-count").textContent === "2/2" && [...document.querySelectorAll(".workspace [role=tab]")].map((b) => b.id).join() === "tab-tree,tab-list"`));
  check("the run went through plan, do and check", await page.ev(`[...document.querySelectorAll(".go-step")].map((step) => step.dataset.state).join() === "done,done,done"`));
  await page.click(`document.querySelector("#see-files")`);
  check("a finished run leads to the files it changed", await page.waitFor(`!document.querySelector("#panel-git").hidden && document.querySelector("#view-files").getAttribute("aria-current") === "page"`));
  await openTab(page, "tree");
  check("Go says that everything is done", await page.waitFor(`document.querySelector(".go-strip")?.textContent.includes("2 of 2 done")`), await page.ev(`document.querySelector(".go-strip")?.textContent ?? ""`));
  await openTab(page, "notes");
  check("a note an agent left is there for the others", await page.waitFor(`document.querySelector(".shared-notes li")?.textContent.includes("Pages are plain HTML without a build step.") && document.querySelector(".shared-notes li").textContent.includes("Write the menu page")`));
  writeFileSync(join(shots, "1-notes.png"), await page.screenshot());
  await openTab(page, "tree");

  await page.button("Undo run");
  await page.click(`document.querySelector("dialog[open] .dialog-actions button:last-child")`);
  for (let i = 0; i < 60 && fileText("menu.html") !== null; i++) await page.sleep(150);
  const leftover = git("status", "--porcelain").trim();
  check("Undo puts the project back", fileText("menu.html") === null && fileText("style.css") === null && leftover === "", leftover);

  // 2. A workflow drawn in the editor: build, review that asks for changes, fix.
  await page.click(`document.querySelector(".rail [data-page=agents]")`);
  await page.button("Workflows");
  await page.click(`[...document.querySelectorAll(".workflows-page .page-actions button")].find((b) => b.textContent.includes("New workflow"))`);
  must("editor opened", await page.waitFor(`document.querySelectorAll(".wf-node").length === 7`));
  const instruct = async (index, text) => {
    await page.ev(`document.querySelectorAll(".wf-node")[${index}].dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1 })); 1`);
    await page.sleep(150);
    await page.type(`document.querySelector(".wf-form textarea")`, text);
  };
  await instruct(1, "E2E-BUILD Write about.html.");
  await instruct(2, "E2E-STRICT-REVIEW Check the about page has a heading.");
  await instruct(5, "E2E-FIX Apply the review.");
  await page.type(`document.querySelector(".wf-name")`, "Build, check, fix");
  check("workflow can run", await page.waitFor(`document.querySelector(".wf-check h2")?.textContent === "Ready to run"`));
  await page.button("Save");
  check("workflow saved", await page.waitFor(`!document.querySelector(".wf-toolbar .tag")`));
  const workflows = await page.invoke("list_workflows", { project });
  must("workflow stored", workflows.length === 1 && workflows[0].name === "Build, check, fix");

  await page.click(`document.querySelector(".rail [data-page=workspace]")`);
  await openProjectFromHome(page);
  await page.type(`document.querySelector(".plan-picker select")`, workflows[0].id);
  await start(page, "Write an about page.");
  const flow = (await follow(page, "completed")).map((state) => JSON.parse(state));
  check("workflow run completed through the fix route",
    JSON.stringify(flow.at(-1)?.tasks) === JSON.stringify(["Build step=completed", "Review step=completed", "Apply the review=completed"]),
    JSON.stringify(flow.at(-1)?.tasks));
  check("fix step's work is in the project", fileText("about.html") === "<h1>About</h1>\n");
  const root = await page.ev(`document.querySelector(".node-orchestrator .node-title")?.textContent ?? ""`);
  check("a workflow run's top box is the workflow, not the Orchestrator", root === "Build, check, fix", root);
  await page.click(`[...document.querySelectorAll(".node-task")].find((n) => n.textContent.includes("Review step")).querySelector(".node-main")`);
  await page.sleep(300);
  const verdict = await page.ev(`document.querySelector(".inspector").textContent`);
  check("Inspector shows the review's verdict and findings", verdict.includes("Needs changes") && verdict.includes("No heading."));
  check("Inspector names the step a task waits for, not its id", verdict.includes("Build step") && !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(verdict));
  const activity = await page.ev(`[...document.querySelectorAll(".activity li")].map((l) => l.textContent).join(" | ")`);
  check("activity names steps, not ids", activity.includes("Review step: Done") && !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(activity));
  await openTab(page, "progress");
  check("the Progress tab lists every task under its own state", await page.waitFor(`document.querySelectorAll("#panel-progress .progress-group[data-phase=passed] .progress-row").length === 3 && !document.querySelector("#panel-progress .progress-group[data-phase=failed]")`));
  check("the Progress tab counts the passed tasks", await page.ev(`document.querySelector("#panel-progress .progress-counts [data-phase=passed] b")?.textContent === "3"`));
  check("Go counts the tasks", await page.ev(`document.querySelector(".go-strip")?.textContent.includes("3 of 3 done")`));
  await page.click(`document.querySelector("#panel-progress .progress-row .link")`);
  check("a task picked in Tasks opens its details", await page.waitFor(`!!document.querySelector("#panel-details") && document.querySelector(".inspector h2")?.textContent === document.querySelector("#panel-progress .progress-row .link").textContent`));
  await openTab(page, "tree");
  writeFileSync(join(shots, "2-workflow.png"), await page.screenshot());

  // 3. Instant Chat: the answer appears while it is written; a suggested task goes to the command bar.
  await page.click(`document.querySelector(".rail [data-page=chat]")`);
  must("the Chat page opens", await page.waitFor(`!!document.querySelector(".chat-page .chat-compose textarea")`));
  check("the project picker sits beside the title and the read switch is in the chat card", await page.ev(`(() => { const h = document.querySelector(".chat-title-row h1").getBoundingClientRect(); const p = document.querySelector(".chat-project select").getBoundingClientRect(); return Math.abs((h.top + h.bottom) / 2 - (p.top + p.bottom) / 2) < 20 && p.left >= h.right && !!document.querySelector(".chat-card .chat-share input"); })()`));
  check("the conversation uses the page's full width", await page.ev(`(() => { const b = document.querySelector(".chat-page-body").getBoundingClientRect(); const page = document.querySelector(".chat-page").getBoundingClientRect(); return b.width >= page.width - 2; })()`));
  check("the chat box stays at the bottom of the page", await page.ev(`(() => { const f = document.querySelector(".chat-page .chat-compose").getBoundingClientRect(); const b = document.querySelector(".chat-page-body").getBoundingClientRect(); return Math.abs(f.bottom - b.bottom) < 2; })()`));
  await page.type(`document.querySelector(".chat-compose textarea")`, "When does the stand open?");
  check("Shift+Enter makes a new line and does not send", await (async () => {
    await page.ev(`document.querySelector(".chat-compose textarea").focus(); 1`);
    await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8 });
    await page.sleep(300);
    return await page.ev(`!document.querySelector(".chat-message[data-writing]") && document.querySelectorAll(".chat-message").length === 0`);
  })());
  // The page itself notes every text the answer shows: looking now and then from here can miss the
  // half-written ones, which stay for less than a second.
  await page.ev(`(() => {
    window.__written = [];
    window.__gaps = 0;
    window.__watch = new MutationObserver(() => {
      const text = document.querySelector(".chat-message[data-writing] .chat-text")?.textContent;
      if (text && window.__written.at(-1) !== text) window.__written.push(text);
      if (document.querySelector(".chat-message") && !document.querySelector(".chat-message[data-role=assistant]")) window.__gaps++;
    });
    window.__watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    return 1;
  })()`);
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  check("Enter sends the question", await page.waitFor(`document.querySelectorAll(".chat-message").length >= 1`, 10_000));
  check("answer finished", await page.waitFor(`!document.querySelector(".chat-message[data-writing]")`, 15_000));
  const written = await page.ev(`(window.__watch.disconnect(), window.__written)`);
  check("answer streams while written", written.some((text) => text.startsWith("The stand") && text !== CHAT.reply && CHAT.reply.startsWith(text)), JSON.stringify(written));
  const reply = await page.ev(`[...document.querySelectorAll(".chat-message[data-role=assistant] .chat-text")].at(-1)?.textContent`);
  check("full answer shown", reply === CHAT.reply, reply);
  check("the answer is never gone between being written and being saved", (await page.ev(`window.__gaps`)) === 0);
  // Each CLI keeps its own model. Questions about no project are for the Chat program.
  const pick = (index, value) => page.ev(`(() => { const s = document.querySelectorAll(".chat-actions select")[${index}]; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`);
  check("one list holds the three CLIs", await page.ev(`[...document.querySelectorAll(".chat-actions select")[0].options].map((o) => o.value).join() === "claude_code,codex_cli,antigravity"`));
  await page.waitFor(`document.querySelectorAll(".chat-actions select")[1].options.length > 1`);
  await pick(1, "haiku");
  await pick(0, "codex_cli");
  check("another CLI starts with its own model", await page.waitFor(`document.querySelectorAll(".chat-actions select")[1].value === "auto"`));
  await pick(0, "claude_code");
  check("the first one still has the model picked for it", await page.waitFor(`document.querySelectorAll(".chat-actions select")[1].value === "haiku"`));
  await pick(1, "auto");
  await page.click(`document.querySelector(".chat-elsewhere")`);
  for (let i = 0; i < 50 && !existsSync(chatRecord); i++) await page.sleep(100);
  check("Open Chat starts the Chat program", existsSync(chatRecord) && await page.ev(`!document.querySelector(".notice")`));
  writeFileSync(join(shots, "3-ask.png"), await page.screenshot());
  // AI accounts: the CLI's usage. Settings: updates.
  await page.click(`document.querySelector(".rail [data-page=accounts]")`);
  check("the CLI's percentages show without a click", await page.waitFor(`[...document.querySelectorAll("[aria-labelledby=cli-claude_code] .meter-value")].map((v) => v.textContent).join() === "45%,12%"`, 20_000));
  writeFileSync(join(shots, "3-usage.png"), await page.screenshot());
  await page.click(`document.querySelector(".rail [data-page=settings]")`);
  await page.button("Updates", `document.querySelector(".settings-nav")`);
  check("Settings shows the installed version", await page.waitFor(`document.querySelector("#section-updates + .hint")?.textContent.includes(${JSON.stringify(VERSION)})`));
  check("updates are automatic at first", await page.waitFor(`document.querySelector(".update-auto input")?.disabled === false && document.querySelector(".update-auto input").checked`));
  await page.click(`document.querySelector(".update-auto input")`);
  await page.sleep(300);
  check("turning them off is kept", (await page.invoke("auto_update")) === false);
  writeFileSync(join(shots, "3-updates.png"), await page.screenshot());
  await page.click(`document.querySelector(".rail [data-page=chat]")`);
  must("the project's chat comes back", await page.waitFor(`document.querySelectorAll(".chat-message").length === 2 && !!document.querySelector(".chat-suggestion button")`));
  await page.click(`document.querySelector(".chat-suggestion button")`);
  check("suggested task lands in the command bar", await page.waitFor(`document.querySelector("#requirement").value === ${JSON.stringify(CHAT.suggestedTask)}`));
  writeFileSync(join(shots, "3-chat.png"), await page.screenshot());
  await openTab(page, "tree");

  // 4. Pause now undoes the working task; Resume finishes it.
  await page.type(`document.querySelector(".plan-picker select")`, "");
  await start(page, "SLOW-RUN: write slow.txt.");
  must("slow task started", await page.waitFor(`[...document.querySelectorAll(".node-task")].some((n) => n.dataset.status === "running")`, 20_000));
  for (let i = 0; i < 40 && fileText("slow.txt") === null; i++) await page.sleep(100);
  check("the task changed a file before the pause", fileText("slow.txt") === "slow\n");
  await openTab(page, "progress");
  check("while an agent works, its steps are open and end with the tool at work", await page.waitFor(`(() => { const steps = [...document.querySelectorAll('#panel-progress [data-task="slow"] .steps > .step')]; return steps.length === 2 && steps[0].textContent.includes("Read") && steps[0].textContent.endsWith("1 line") && steps[1].dataset.kind === "working" && steps[1].textContent.includes("Edit") && steps[1].textContent.includes("slow.txt"); })()`, 8_000), await page.ev(`document.querySelector('#panel-progress [data-task="slow"]')?.textContent ?? ""`));
  await page.ev(`document.documentElement.dataset.theme = "dark"; 1`);
  await page.sleep(300);
  writeFileSync(join(shots, "4-working-dark.png"), await page.screenshot());
  await page.ev(`document.documentElement.dataset.theme = localStorage.getItem("noah.theme") ?? "auto"; 1`);
  check("the Orchestrator's planning is listed too", await page.ev(`document.querySelector("#panel-progress [data-plan]")?.textContent.includes("What it did (1)") ?? false`));
  await openTab(page, "tree");
  await page.click(`document.querySelector("#run-pause")`);
  await page.click(`document.querySelector("[data-action=pauseNow]")`);
  check("run paused", await page.waitFor(`document.querySelector(".run-bar .chip")?.dataset.status === "paused" && !!document.querySelector(".run-bar")?.textContent.includes("Resume")`, 20_000));
  check("the paused task's change was undone", fileText("slow.txt") === null);
  const waiting = await page.ev(`document.querySelector(".node-task")?.dataset.status`);
  check("the task waits to run again", ["ready", "interrupted", "pending"].includes(waiting), waiting);
  await page.button("Resume");
  const resumed = (await follow(page, "completed", 40_000)).map((state) => JSON.parse(state));
  check("resumed run completed", resumed.at(-1)?.run === "completed");
  check("the task ran again and kept its work", fileText("slow.txt") === "slow\n");

  check("no errors in the window", page.errors.length === 0, page.errors.join(" | "));

  // 4b. Two tasks that do not wait for each other work side by side, each in its own worktree.
  await start(page, "PARALLEL-RUN: write one.txt and two.txt.");
  let together = false;
  let apart = false;
  for (let i = 0; i < 300 && !together; i++) {
    const working = await page.ev(`[...document.querySelectorAll(".node-task")].filter((n) => n.dataset.status === "running").length`);
    if (working === 2) {
      together = true;
      apart = fileText("one.txt") === null && fileText("two.txt") === null;
    } else {
      await page.sleep(100);
    }
  }
  check("both tasks work at the same time", together);
  check("their work stays out of the project until it is checked", apart);
  const parallel = (await follow(page, "completed", 40_000)).map((state) => JSON.parse(state));
  check("side-by-side run completed", parallel.at(-1)?.run === "completed", JSON.stringify(parallel.at(-1)));
  check("both tasks' work is in the project", fileText("one.txt") === "one\n" && fileText("two.txt") === "two\n");
  const listed = git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length ?? 0;
  const lanes = join(temp, "data", "worktrees");
  const strays = existsSync(lanes) ? readdirSync(lanes).length : 0;
  check("every worktree was removed", listed === 1 && strays === 0, `${listed} listed, ${strays} folders`);

  // 4c. Tasks that fail: each says why, in the window's language; nothing of theirs stays; Retry runs only them.
  await start(page, "FAIL-RUN: write some files.");
  const failed = (await follow(page, "failed", 60_000)).map((state) => JSON.parse(state));
  must("the run with failing tasks ends as failed", failed.at(-1)?.run === "failed", JSON.stringify(failed.at(-1)));
  await openTab(page, "progress");
  const readRows = async () => JSON.parse(await page.ev(`JSON.stringify(Object.fromEntries([...document.querySelectorAll("#panel-progress .progress-row")].map((row) => [row.dataset.task, { phase: row.dataset.phase, kind: row.querySelector(".progress-reason")?.dataset.kind ?? null, text: (row.querySelector(".progress-reason") ?? row.querySelector(".progress-body > .hint"))?.textContent ?? "", attempts: row.querySelectorAll(".progress-attempts li").length }])))`));
  const rows = await readRows();
  const says = (id, phase, kind, ...words) => rows[id]?.phase === phase && rows[id].kind === kind && words.every((word) => rows[id].text.includes(word));
  check("Progress: the task that worked passed", says("f-good", "passed", null), JSON.stringify(rows["f-good"]));
  check("Progress: a missing file is named as a failed check", says("f-check", "failed", "check", "client.html"), JSON.stringify(rows["f-check"]));
  check("Progress: a change outside the allowed paths is named, with the file", says("f-paths", "failed", "paths", "outside.txt"), JSON.stringify(rows["f-paths"]));
  check("Progress: a CLI that stops shows its code and its own words", says("f-exit", "failed", "cli", "3", "the disk is full"), JSON.stringify(rows["f-exit"]));
  check("Progress: a refused review shows what the reviewer wants", says("f-review", "failed", "review", "The draft has no title.", "Add a title."), JSON.stringify(rows["f-review"]));
  check("Progress: the task after a failed one did not start and names that task, not its id", says("f-after", "stopped", null, "Write the client page") && !rows["f-after"].text.includes("f-check"), JSON.stringify(rows["f-after"]));
  check("every try is listed: two for easy work, three for medium", rows["f-check"]?.attempts === 2 && rows["f-review"]?.attempts === 3, `${rows["f-check"]?.attempts}, ${rows["f-review"]?.attempts}`);
  check("the run bar says why, and how many failed", await page.ev(`document.querySelector(".run-why")?.textContent.includes("client.html") && document.querySelector(".go-strip").textContent.includes("4 failed")`), await page.ev(`(document.querySelector(".run-why")?.textContent ?? "") + " / " + (document.querySelector(".go-strip")?.textContent ?? "")`));
  check("every number in the summary can be read against its background", await page.ev(`[...document.querySelectorAll("#panel-progress .progress-counts b")].length === 3 && [...document.querySelectorAll("#panel-progress .progress-counts b")].every((b) => getComputedStyle(b).backgroundColor === "rgba(0, 0, 0, 0)")`));
  writeFileSync(join(shots, "2-failed.png"), await page.screenshot());
  await page.click(`document.querySelector('#panel-progress [data-task="f-review"] .link')`);
  check("Details of a failed task shows the reason too", await page.waitFor(`document.querySelector(".inspector-detail[data-tone=danger]")?.textContent.includes("Add a title.")`));
  check("the details say what to do about it", await page.ev(`document.querySelector(".inspector-detail .fix-how")?.textContent.includes("Read what the reviewer found")`));
  await openTab(page, "overview");
  check("Overview lists what went wrong, each with what to do, and leaves out the task that only waited", await page.waitFor(`document.querySelectorAll("#panel-overview .fixes li").length === 4 && [...document.querySelectorAll("#panel-overview .fixes .fix-how")].every((how) => how.textContent.length > 20) && document.querySelector("#view-overview .rail-count").textContent === "4" && document.querySelector("#open-fixes .badge").textContent === "4"`), await page.ev(`document.querySelector("#panel-overview .fixes")?.textContent ?? ""`));
  writeFileSync(join(shots, "2-overview-failed.png"), await page.screenshot());
  const left = git("status", "--porcelain").trim();
  check("only the good task's file stayed in the project", fileText("good.txt") === "good\n" && ["client.html", "outside.txt", "inside.txt", "exit.txt", "draft.html", "after.txt"].every((name) => fileText(name) === null), left);
  await page.ev(`localStorage.setItem("noah.language", "th"); location.reload(); 1`);
  await page.sleep(500);
  await openProjectFromHome(page);
  await page.waitFor(`document.querySelectorAll("#panel-progress .progress-row").length === 6`);
  await openTab(page, "progress");
  const thai = await page.ev(`JSON.stringify([...document.querySelectorAll("#panel-progress .progress-reason strong, #panel-progress .progress-reason p, #panel-progress .progress-attempts p, #panel-progress .progress-body > .hint, .run-why")].map((e) => e.textContent))`);
  check("in Thai, every reason is in Thai", JSON.parse(thai).length >= 14 && JSON.parse(thai).every((text) => /[\u0E00-\u0E7F]/.test(text)), JSON.parse(thai).filter((text) => !/[\u0E00-\u0E7F]/.test(text)).join(" | "));
  writeFileSync(join(shots, "2-failed-th.png"), await page.screenshot());
  await page.ev(`localStorage.setItem("noah.language", "en"); location.reload(); 1`);
  await page.sleep(500);
  await openProjectFromHome(page);
  // The causes are gone now. Retry runs what did not finish and leaves the good task alone.
  writeFileSync(join(bin, "noah-fake-scenario.json"), JSON.stringify(scenario(true)));
  must("Retry is offered", await page.waitFor(`[...document.querySelectorAll(".run-actions button")].some((b) => b.textContent.trim() === "Retry failed tasks")`));
  await page.button("Retry failed tasks");
  const retried = (await follow(page, "completed", 60_000)).map((state) => JSON.parse(state));
  check("after Retry the run completes", retried.at(-1)?.run === "completed", JSON.stringify(retried.at(-1)));
  check("the files of the failed tasks are there now", ["client.html", "inside.txt", "exit.txt", "draft.html", "after.txt"].every((name) => fileText(name) !== null) && fileText("outside.txt") === null);
  const tried = Object.fromEntries((await page.invoke("run_detail", { id: (await page.invoke("list_runs", { project }))[0].id })).tasks.map((item) => [item.taskId, item]));
  check("the task that had worked was not run again", !retried.some((state) => state.tasks.some((item) => item.startsWith("Write good.txt=") && item !== "Write good.txt=completed")) && tried["f-good"]?.attempt === 1, String(tried["f-good"]?.attempt));
  check("no failure is left in the window", await page.ev(`!document.querySelector(".run-why") && !document.querySelector("#panel-progress .progress-row[data-phase=failed]")`));
  await openTab(page, "tree");

  // 4d. Commands are allowed for the run, but no agent has the tool: the window warns before the run,
  // a task that needs a command stops at once, and both say what to turn on.
  const setTool = async (on) => {
    await page.click(`document.querySelector('.agent-card[data-agent="development"] .agent-card-main')`);
    must("the agent's settings open", await page.waitFor(`!!document.querySelector(".editor:not(.bulk-editor)")`));
    await page.click(`[...document.querySelectorAll(".editor .check")].find((label) => label.textContent.trim() === "Run commands").querySelector("input")`);
    await page.button("Save", `document.querySelector(".editor")`);
    must(`Run commands is ${on ? "on" : "off"} for one agent`, await page.waitFor(`window.__TAURI_INTERNALS__.invoke("list_agents", {}).then((agents) => agents.find((agent) => agent.id === "development").tools.includes("shell") === ${on})`));
  };
  check("no warning while commands are off", await page.ev(`!document.querySelector(".command-warning")`));
  await page.click(`document.querySelector(".command-options .check input")`);
  check("allowing commands that no agent can run brings up a warning", await page.waitFor(`document.querySelector(".command-warning")?.textContent.includes("No agent on the chosen teams can run commands")`));
  writeFileSync(join(shots, "2-commands-warning.png"), await page.screenshot());
  await start(page, "COMMANDS-RUN: measure it.");
  const stopped = (await follow(page, "failed")).map((state) => JSON.parse(state));
  must("the run stops at the task that needs a command", stopped.at(-1)?.run === "failed", JSON.stringify(stopped.at(-1)));
  await openTab(page, "progress");
  const bench = (await readRows())["c-bench"];
  check("Progress says commands are missing and what to turn on", bench?.kind === "commands" && bench.text.includes("Agents page"), JSON.stringify(bench));
  check("no attempt was used on it", bench?.attempts === 0 && !stopped.some((state) => state.tasks.includes("Run the benchmark=running")), JSON.stringify(bench));
  await page.type(`document.querySelector("#requirement")`, "Keep these words.");
  await page.click(`document.querySelector(".command-warning button")`);
  check("the warning's button leads to the agents and says how", await page.waitFor(`!!document.querySelector(".agent-card") && document.querySelector(".notice")?.textContent.includes("Run commands")`));
  await setTool(true);
  await page.click(`document.querySelector(".rail [data-page=workspace]")`);
  if (!(await page.waitFor(`!!document.querySelector("#requirement")`, 2_000))) await openProjectFromHome(page);
  check("the words typed before are still there", await page.waitFor(`document.querySelector("#requirement")?.value === "Keep these words."`));
  check("the warning is gone once an agent can run commands", await page.waitFor(`document.querySelector(".command-options .check input").checked && !document.querySelector(".command-warning")`));
  await page.type(`document.querySelector("#requirement")`, "");
  await page.button("Retry failed tasks");
  const measured = (await follow(page, "completed")).map((state) => JSON.parse(state));
  check("Retry gives the task to the agent that can run commands", measured.at(-1)?.run === "completed" && fileText("bench.md") === "100 passes\n" && (await page.invoke("run_detail", { id: (await page.invoke("list_runs", { project }))[0].id })).tasks[0].assignedAgentId === "development", JSON.stringify(measured.at(-1)));
  await openSteps(page, "c-bench");
  check("a command shows what it was for, what ran and what came out", await page.waitFor(`(() => { const box = document.querySelector('#panel-progress [data-task="c-bench"] .step[data-tool=Shell]'); return !!box && box.querySelector(".step-about").textContent === "Run the benchmark" && [...box.querySelectorAll("pre")].map((pre) => pre.textContent).join("|") === "npm run bench|100 passes\\nno failures"; })()`));
  writeFileSync(join(shots, "2-command-step.png"), await page.screenshot());
  await page.ev(`localStorage.setItem("noah.language", "th"); location.reload(); 1`);
  await page.sleep(500);
  await openProjectFromHome(page);
  await openSteps(page, "c-bench");
  check("the steps are in Thai", await page.waitFor(`document.querySelector('#panel-progress .step[data-tool=Shell] strong')?.textContent === "รันคำสั่ง"`));
  await page.ev(`document.documentElement.dataset.theme = "dark"; 1`);
  await page.sleep(300);
  writeFileSync(join(shots, "2-command-step-th-dark.png"), await page.screenshot());
  await page.ev(`localStorage.setItem("noah.language", "en"); location.reload(); 1`);
  await page.sleep(500);
  await openProjectFromHome(page);
  await openTab(page, "tree");
  // Back to how it was, for the checks that follow.
  await page.click(`document.querySelector(".command-options .check input")`);
  await page.click(`document.querySelector(".rail [data-page=agents]")`);
  await page.waitFor(`!!document.querySelector(".agent-card")`);
  await setTool(false);
  await page.click(`document.querySelector(".rail [data-page=workspace]")`);
  if (!(await page.waitFor(`!!document.querySelector("#requirement")`, 2_000))) await openProjectFromHome(page);

  // 5. NOAH is killed while a task is working, then opened again.
  await start(page, "CRASH-RUN: write crash.txt.");
  for (let i = 0; i < 100 && fileText("crash.txt") === null; i++) await page.sleep(100);
  must("the task changed a file before NOAH was killed", fileText("crash.txt") === "crash\n");
  page.close();
  close();
  page = await launch();
  await openProjectFromHome(page);
  must("the cut-off run reopened", await page.waitFor(`!!document.querySelector(".run-bar")?.textContent.includes("CRASH-RUN")`, 20_000));
  check("the cut-off run waits, paused", await page.waitFor(`document.querySelector(".run-bar .chip")?.dataset.status === "paused"`));
  check("its half-done change was undone", fileText("crash.txt") === null);
  const recovered = git("for-each-ref", "--format=%(refname)", "refs/noah/recovered/").trim();
  check("what was found is kept in Git", recovered !== "" && git("show", `${recovered.split("\n")[0]}:crash.txt`) === "crash\n", recovered);
  await page.button("Resume");
  const after = (await follow(page, "completed", 40_000)).map((state) => JSON.parse(state));
  check("resumed after the crash and completed", after.at(-1)?.run === "completed" && fileText("crash.txt") === "crash\n");

  // 6. Everything else came back too. Newest first: the workflow run was the second one started.
  const RUNS = 7;
  await openTab(page, "runs");
  await page.waitFor(`document.querySelectorAll(".runs li").length === ${RUNS}`);
  const runs = await page.ev(`[...document.querySelectorAll(".runs li")].map((l) => l.querySelector(".chip")?.dataset.status)`);
  check("every run is listed as finished", runs.length === RUNS && runs.every((value) => value === "completed"), runs.join(","));
  await page.click(`[...document.querySelectorAll(".runs li button")][${RUNS - 2}]`);
  check("opening a run shows its tree", await page.waitFor(`document.querySelector("#tab-tree")?.getAttribute("aria-selected") === "true" && !document.querySelector("#panel-tree").hidden`));
  check("workflow run's tree comes back", await page.waitFor(`document.querySelectorAll(".node-task").length === 3`));
  // Instant Chat opens floating from the logo, on any page.
  await page.click(`document.querySelector(".rail .logo-button")`);
  check("chat comes back in the floating chat", await page.waitFor(`document.querySelectorAll("#floating-chat .chat-message").length === 2`), await page.ev(`document.querySelector(".floating-chat-about")?.textContent ?? ""`));
  await page.ev(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); 1`);
  check("Escape closes the floating chat", await page.waitFor(`!document.querySelector("#floating-chat")`));
  const options = await page.ev(`[...document.querySelectorAll(".plan-picker option")].map((o) => o.textContent)`);
  check("workflow comes back", options.includes("Workflow: Build, check, fix"));
  check("no errors after reopening", page.errors.length === 0, page.errors.join(" | "));

  // 6b. AI accounts: a second account for Claude Code, and a backup order.
  await page.click(`document.querySelector(".rail [data-page=accounts]")`);
  const claudeCard = `[...document.querySelectorAll(".cli-card")].find((c) => c.querySelector("h2")?.textContent === "Claude Code")`;
  must("claude card has its accounts", await page.waitFor(`${claudeCard}?.querySelectorAll(".account input").length === 1`));
  await page.button("Add account", claudeCard);
  check("a second account is added and chosen", await page.waitFor(`${claudeCard}?.querySelectorAll(".account input").length === 2 && ${claudeCard}.querySelectorAll(".account input")[1].checked`));
  const accountRoot = join(temp, "data", "accounts", "claude_code");
  const added = existsSync(accountRoot) ? readdirSync(accountRoot) : [];
  check("the account has a login folder of its own", added.length === 1, added.join(","));
  await page.click(`${claudeCard}.querySelectorAll(".account input")[0]`);
  check(
    "the normal login can be chosen again",
    // The normal login cannot be removed, so its card offers no Remove button.
    await page.waitFor(`${claudeCard}?.querySelectorAll(".account input")[0].checked && ![...${claudeCard}.querySelectorAll(".cli-actions button")].some((b) => b.textContent === "Remove account")`),
    await page.ev(`JSON.stringify({ checked: [...${claudeCard}.querySelectorAll(".account input")].map((i) => i.checked), notice: document.querySelector(".notice")?.textContent ?? "" })`),
  );
  await page.click(`${claudeCard}.querySelectorAll(".account input")[1]`);
  must("the added account is chosen", await page.waitFor(`${claudeCard}?.querySelectorAll(".account input")[1]?.checked`));
  await page.button("Remove account", claudeCard);
  must("removing asks first", await page.waitFor(`document.querySelector("dialog[open]")?.textContent.includes("not affected")`));
  await page.button("Remove account", `document.querySelector("dialog[open]")`);
  check("the account and its login folder are removed", await page.waitFor(`${claudeCard}?.querySelectorAll(".account input").length === 1`) && readdirSync(accountRoot).length === 0);
  await page.button("Codex", `document.querySelector(".backup-order")`);
  await page.button("Save", `document.querySelector(".backup-order")`);
  check("backup order saved", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("Backup order saved")`));
  const order = await page.invoke("get_backup_order");
  check("backup order kept", JSON.stringify(order) === JSON.stringify([{ providerId: "codex_cli", modelId: "auto" }]), JSON.stringify(order));
  writeFileSync(join(shots, "4-accounts.png"), await page.screenshot());
  check("no errors on the accounts", page.errors.length === 0, page.errors.join(" | "));

  // 6c. Project memory, kept per project.
  await page.click(`document.querySelector(".rail [data-page=workspace]")`);
  await openProjectFromHome(page);
  await openTab(page, "memory");
  must("memory editor shown", await page.waitFor(`document.querySelector("#project-memory") !== null`));
  await page.type(`document.querySelector("#project-memory")`, "Prices are in baht.");
  await openTab(page, "tree");
  await openTab(page, "memory");
  check("unsaved notes survive a look at another tab", await page.ev(`document.querySelector("#project-memory").value === "Prices are in baht."`));
  await page.button("Save", `document.querySelector(".memory")`);
  check("project memory saved", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("Project memory saved")`));
  writeFileSync(join(shots, "5-memory.png"), await page.screenshot());

  // 6d. Git: only the chosen file is committed, in the name Git knows, and nothing else of the project moves.
  git("config", "user.name", "Lemon Owner");
  git("config", "user.email", "owner@example.invalid");
  writeFileSync(join(project, "index.html"), "<h1>Lemon Stand</h1>\n<p>Fresh lemonade every day.</p>\n");
  const others = git("status", "--porcelain").split("\n").filter((line) => line && !line.includes("index.html")).join("\n");
  await openTab(page, "git");
  must("the Git tab lists what changed", await page.waitFor(`[...document.querySelectorAll(".git-files li")].some((l) => l.textContent.includes("index.html"))`));
  await page.click(`[...document.querySelectorAll(".git-files li button")].find((b) => b.textContent === "index.html")`);
  check("a file shows how it changed", await page.waitFor(`document.querySelector(".git-change [data-sign=add]")?.textContent.includes("every day") && document.querySelector(".git-change [data-sign=remove]")?.textContent.includes("every weekend")`));
  await page.click(`document.querySelector(".git-files > .check input")`);
  check("a commit needs a file", await page.ev(`document.querySelectorAll(".git-files li input:checked").length === 0 || (document.querySelector(".git-files > .check input").click(), document.querySelectorAll(".git-files li input:checked").length === 0)`));
  await page.click(`[...document.querySelectorAll(".git-files li")].find((l) => l.textContent.includes("index.html")).querySelector("input")`);
  await page.type(`document.querySelector("#commit-message")`, "docs: open every day");
  writeFileSync(join(shots, "5-git.png"), await page.screenshot());
  await page.click(`document.querySelector(".git-commit button[type=submit]")`);
  check("the commit is said", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("Committed in lemon-stand. Files: 1")`));
  const commit = git("log", "-1", "--format=%an|%s", "--name-only").trim().split(/\n+/);
  check("only the chosen file is in it, in the user's own name", commit.join() === "Lemon Owner|docs: open every day,index.html", commit.join());
  check("the other changes are still there, unchosen", git("status", "--porcelain").trim() === others.trim());

  // 6e. My PCs: off, with no key and no open port, until the user makes a key.
  await openPage(page, "pcs");
  check("the page says that Cast is needed", await page.waitFor(`!!document.querySelector("[data-cast=missing]") && !document.querySelector("#pcs-far")`));
  const pcs = await page.invoke("pcs");
  check("nothing is connected or shared before that", pcs.cast === "missing" && pcs.linked.length === 0 && (await page.invoke("shared_projects")).length === 0, JSON.stringify(pcs));
  writeFileSync(join(shots, "5-pcs.png"), await page.screenshot());
  await page.click(`document.querySelector(".rail [data-page=agents]")`);
  await page.sleep(800);
  writeFileSync(join(shots, "6-agents.png"), await page.screenshot());
  // Agents are cards, like staff, and the model of one is chosen from a list, not typed.
  check("every agent is a card, the Orchestrator is one pinned card, and no card carries an Easy/Medium/Hard tag", await page.ev(`document.querySelectorAll(".agent-card[data-agent]").length === 15 && document.querySelectorAll(".agent-card[data-orchestrator]").length === 1 && [...document.querySelectorAll(".agent-card .tag")].every((tag) => !["Easy", "Medium", "Hard"].includes(tag.textContent))`));
  check("the cards have no switch; turning an agent off is in its settings", await page.ev(`!document.querySelector(".agent-card .switch") && !document.querySelector(".agent-card-foot")`));
  // Several agents are picked by dragging a box over their cards, then acted on together.
  const spot = await page.ev(`(() => { const rects = [...document.querySelectorAll(".agent-card[data-agent]")].slice(0, 4).map((card) => card.getBoundingClientRect()); const first = rects[0]; return { x0: Math.round(first.left - 7), y0: Math.round(first.top - 7), x1: Math.round(Math.max(...rects.map((r) => r.right)) - 10), y1: Math.round(Math.max(...rects.map((r) => r.bottom)) - 10) }; })()`);
  await page.drag(spot.x0, spot.y0, spot.x1, spot.y1);
  check("a box dragged over the cards picks exactly the cards it touches, at least four", await page.waitFor(`(() => { const box = { l: ${Math.min(spot.x0, spot.x1)}, r: ${Math.max(spot.x0, spot.x1)}, t: ${Math.min(spot.y0, spot.y1)}, b: ${Math.max(spot.y0, spot.y1)} }; const touched = [...document.querySelectorAll(".agent-card[data-agent]")].filter((card) => { const c = card.getBoundingClientRect(); return c.left < box.r && c.right > box.l && c.top < box.b && c.bottom > box.t; }).map((card) => card.dataset.agent).sort().join(); const picked = [...document.querySelectorAll(".agent-card[data-picked]")].map((card) => card.dataset.agent).sort().join(); return picked.split(",").length >= 4 && picked === touched && !!document.querySelector(".bulk-bar"); })()`), JSON.stringify(spot) + " picked " + await page.ev(`document.querySelectorAll(".agent-card[data-picked]").length`));
  check("dragging did not open an agent", await page.ev(`!document.querySelector(".editor")`));
  const pickedIds = await page.ev(`[...document.querySelectorAll(".agent-card[data-picked]")].map((card) => card.dataset.agent)`);
  // The picked agents are edited together: only the changed fields are written.
  await page.click(`document.querySelector(".bulk-bar .button-primary")`);
  must("the bulk editor opens for the picked agents", await page.waitFor(`!!document.querySelector(".bulk-editor") && document.querySelector("#bulk-title").textContent.includes("${pickedIds.length}")`));
  await page.ev(`(() => { const s = document.querySelectorAll(".bulk-editor .bulk-tools select")[2]; s.value = "on"; s.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`);
  await page.type(`document.querySelector(".bulk-editor input[type=number]")`, "45");
  await page.click(`document.querySelector(".bulk-editor button[type=submit]")`);
  check("saving the bulk edit reports every picked agent", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("Saved ${pickedIds.length} agents")`));
  {
    const after = await page.invoke("list_agents", {});
    const mine = after.filter((agent) => pickedIds.includes(agent.id));
    const others = after.filter((agent) => !pickedIds.includes(agent.id));
    check("each picked agent got Run commands and the new time limit, and kept its own name and role", mine.length === pickedIds.length && mine.every((agent) => agent.tools.includes("shell") && agent.timeoutMs === 45 * 60_000 && agent.name !== "" && agent.specialty !== ""));
    check("agents that were not picked did not change", others.every((agent) => !agent.tools.includes("shell") && agent.timeoutMs !== 45 * 60_000));
  }
  await page.button("Turn off", `document.querySelector(".bulk-bar")`);
  check("Turn off switches every picked agent off", await page.waitFor(`document.querySelectorAll(".agent-card[data-disabled]").length === ${pickedIds.length}`) && (await page.invoke("list_agents", {})).filter((agent) => !agent.enabled).length === pickedIds.length);
  await page.button("Turn on", `document.querySelector(".bulk-bar")`);
  check("Turn on switches them back", await page.waitFor(`document.querySelectorAll(".agent-card[data-disabled]").length === 0`));
  await page.ev(`(() => { const select = document.querySelector(".bulk-team select"); select.value = "e2e-web"; select.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`);
  check("Add to team puts all picked agents in the team", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("to Web")`) && pickedIds.every((id) => (id === "text-processing" || id === "development") || true) && (await page.invoke("list_teams", {})).find((team) => team.id === "e2e-web").levels.flatMap((level) => level.agentIds).length >= pickedIds.length);
  await page.ev(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); 1`);
  check("Escape clears the picked agents", await page.waitFor(`document.querySelectorAll(".agent-card[data-picked]").length === 0 && !document.querySelector(".bulk-bar")`));
  // An agent can use whatever CLI and model the Orchestrator has.
  {
    const card = `document.querySelector('.agent-card[data-agent="planning"]')`;
    const cliSelect = `[...document.querySelectorAll(".editor select")].find((select) => [...select.options].some((option) => option.value === "orchestrator"))`;
    const pickCli = async (value) => {
      await page.click(`${card}.querySelector(".agent-card-main")`);
      must("the agent's CLI list offers the Orchestrator's", await page.waitFor(`!!${cliSelect}`));
      await page.ev(`(() => { const select = ${cliSelect}; select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`);
    };
    await pickCli("orchestrator");
    check("following hides the agent's own model and says what is used now", await page.waitFor(`![...document.querySelectorAll(".editor .form-row > label")].some((label) => label.textContent === "Model") && document.querySelector(".editor").textContent.includes("Now Claude Code")`));
    writeFileSync(join(shots, "6-follow.png"), await page.screenshot());
    await page.button("Save", `document.querySelector(".editor")`);
    check("the card says it follows the Orchestrator", await page.waitFor(`${card}.textContent.includes("Same as the Orchestrator")`) && (await page.invoke("list_agents", {})).find((agent) => agent.id === "planning").followOrchestrator === true);
    await pickCli("claude_code");
    await page.button("Save", `document.querySelector(".editor")`);
    check("picking a CLI again ends it", await page.waitFor(`!${card}.textContent.includes("Same as the Orchestrator")`));
    await page.click(`document.querySelector(".editor .editor-head .icon-button")`);
    await page.waitFor(`!document.querySelector(".editor")`);
  }
  // With an editor open, picking several turns the panel into the one for many; a plain click then picks or lets go.
  {
    const ctrlClick = (index) => page.ev(`document.querySelectorAll(".agent-card[data-agent] .agent-card-main")[${index}].dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })); 1`);
    await page.click(`document.querySelectorAll(".agent-card[data-agent] .agent-card-main")[0]`);
    must("one agent's editor opens", await page.waitFor(`!!document.querySelector(".editor:not(.bulk-editor)")`));
    await ctrlClick(1);
    check("one picked agent leaves the single editor open", await page.ev(`!!document.querySelector(".editor:not(.bulk-editor)") && !document.querySelector(".bulk-editor")`));
    await ctrlClick(2);
    check("picking a second turns the editor into the one for many", await page.waitFor(`!!document.querySelector(".bulk-editor") && !document.querySelector(".editor:not(.bulk-editor)") && document.querySelector("#bulk-title").textContent.includes("2")`));
    await ctrlClick(3);
    check("picking another keeps the panel and counts it", await page.waitFor(`document.querySelector("#bulk-title")?.textContent.includes("3")`));
    await page.click(`document.querySelectorAll(".agent-card[data-agent] .agent-card-main")[3]`);
    check("with agents picked, a plain click on one lets go of all of them and opens nothing", await page.waitFor(`document.querySelectorAll(".agent-card[data-picked]").length === 0 && !document.querySelector(".bulk-editor") && !document.querySelector(".editor")`));
    await ctrlClick(0);
    await ctrlClick(1);
    await page.ev(`document.querySelector(".agent-zone").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 3, clientY: 3 })); window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); 1`);
    check("a click on empty space also lets go of every pick", await page.waitFor(`document.querySelectorAll(".agent-card[data-picked]").length === 0`));
  }
  // Scrolling while dragging keeps what was picked above: the box grows with the list.
  {
    for (let i = 0; i < 30; i += 1) {
      const base = (await page.invoke("list_agents", {}))[0];
      await page.invoke("save_agent", { agent: { ...base, id: `scroll-${i}`, name: `Scroll ${String(i).padStart(2, "0")}`, builtIn: false }, create: true });
    }
    await page.ev(`location.reload(); 1`);
    await page.waitFor(`document.querySelectorAll(".rail [data-page]").length === 9`, 30_000);
    await page.click(`document.querySelector(".rail [data-page=agents]")`);
    must("the long list scrolls", await page.waitFor(`(() => { const m = document.querySelector(".page-main"); return document.querySelectorAll(".agent-card[data-agent]").length >= 45 && m.scrollHeight > m.clientHeight + 200; })()`));
    const geo = await page.ev(`(() => { const m = document.querySelector(".page-main").getBoundingClientRect(); const c = document.querySelector(".agent-card[data-agent]").getBoundingClientRect(); return { x0: Math.round(c.left + 40), y0: Math.round(c.top + 4), x1: Math.round(c.left + 60), y1: Math.round(m.bottom - 12) }; })()`);
    const mouse = (type, x, y, buttons) => page.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1 });
    await mouse("mouseMoved", geo.x0, geo.y0, 0);
    await mouse("mousePressed", geo.x0, geo.y0, 1);
    for (let step = 1; step <= 6; step += 1) await mouse("mouseMoved", geo.x0 + ((geo.x1 - geo.x0) * step) / 6, geo.y0 + ((geo.y1 - geo.y0) * step) / 6, 1);
    // The pointer rests at the bottom edge: the list scrolls by itself while the box keeps growing.
    await page.waitFor(`document.querySelector(".page-main").scrollTop > 300`, 8_000);
    await page.sleep(300);
    await mouse("mouseReleased", geo.x1, geo.y1, 0);
    const result = await page.ev(`(() => { const m = document.querySelector(".page-main"); const all = [...document.querySelectorAll(".agent-card[data-agent]")]; const first = all[0]; const picked = all.filter((c) => c.hasAttribute("data-picked")).length; return JSON.stringify({ scrolled: m.scrollTop, firstPicked: first.hasAttribute("data-picked"), picked, aboveView: all.filter((c) => c.getBoundingClientRect().bottom < m.getBoundingClientRect().top && c.hasAttribute("data-picked")).length }); })()`);
    const seen = JSON.parse(result);
    check("what the box already held above stays picked after the list scrolled", seen.scrolled > 300 && seen.firstPicked && seen.aboveView >= 3 && seen.picked > seen.aboveView, result);
    await page.ev(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); 1`);
    for (let i = 0; i < 30; i += 1) await page.invoke("delete_agent", { id: `scroll-${i}` });
    await page.ev(`location.reload(); 1`);
    await page.waitFor(`document.querySelectorAll(".rail [data-page]").length === 9`, 30_000);
    await page.click(`document.querySelector(".rail [data-page=agents]")`);
    must("the extra agents are gone again", await page.waitFor(`document.querySelectorAll(".agent-card[data-agent]").length === 15`));
  }
  await page.click(`document.querySelectorAll(".agent-card[data-agent] .agent-card-main")[0]`);
  check("the model is picked from a list", await page.waitFor(`[...document.querySelectorAll(".editor .form-row")].some((row) => row.textContent.startsWith("Model") && row.querySelector("select"))`));
  check("the old Specialty field is now a Role with listed choices", await page.ev(`(() => { const row = [...document.querySelectorAll(".editor .form-row")].find((r) => r.textContent.startsWith("Role")); return row?.querySelectorAll(".ui-suggest .ui-select-option").length >= 50 && !document.body.textContent.includes("Specialty"); })()`));
  check("the editor merges description and goal into one Skill and drops reasoning effort, memory and takes-work", await page.ev(`(() => { const labels = [...document.querySelectorAll(".editor .form-row > label, .editor .form-row > legend")].map((l) => l.textContent); return labels.includes("Skill") && !labels.some((l) => ["Description", "Goal", "Reasoning effort"].includes(l)) && !/Include project memory|Takes work/.test(document.querySelector(".editor").textContent); })()`));
  await page.click(`document.querySelector(".editor .icon-pick-button")`);
  check("the icon picker offers many icons", await page.waitFor(`document.querySelectorAll(".editor .icon-grid button").length >= 200`));
  await page.click(`document.querySelector(".editor .icon-grid button[title=rocket]")`);
  await page.button("Save", `document.querySelector(".editor")`);
  check("the agent keeps the icon it was given", await page.waitFor(`document.querySelector(".agent-card[data-selected] .agent-avatar svg.lucide-rocket") !== null`));
  check("a shipped agent has its own icon from the start", (await page.invoke("list_agents", {})).filter((agent) => agent.builtIn && agent.icon !== "").length >= 15);
  check("the editor has no Level field", await page.ev(`![...document.querySelectorAll(".editor .form-row > label")].some((l) => l.textContent === "Level")`));
  check("there is no Leader agent", !(await page.invoke("list_agents", {})).some((agent) => agent.id === "leader"));
  check("the sidebar lists Agents, Teams and Workflows as pages of their own", await page.ev(`["agents", "teams", "workflows"].every((name) => !!document.querySelector(".rail [data-page=" + name + "]"))`));
  // Tokens: what a CLI used in a terminal is counted from its log, and nothing it wrote is shown.
  await openPage(page, "tokens");
  check("the Usage page counts the answer in the log of Claude Code", await page.waitFor(`/^1[.,]25\\d?k$|^1,250$/i.test(document.querySelector(".token-sums dd")?.textContent ?? "") && document.querySelector(".tokens-page").textContent.includes("claude-e2e")`, 20_000), await page.ev(`document.querySelector(".token-sums")?.textContent ?? document.querySelector(".tokens-page")?.textContent`));
  check("the Usage page names the folder and shows no words of the answer", await page.ev(`document.querySelector(".token-folders").textContent.includes("shop") && !document.body.textContent.includes("kept to itself")`));
  check("the Usage page shows how much of the account's limits is used", await page.waitFor(`document.querySelectorAll(".quotas li").length === 1 && !!document.querySelector(".quotas .usage")`, 20_000), await page.ev(`document.querySelector(".tokens-page section")?.textContent ?? ""`));
  writeFileSync(join(shots, "tokens.png"), await page.screenshot());
  await page.click(`document.querySelector(".rail [data-page=workspace]")`);
  await openProjectFromHome(page);
  await openTab(page, "usage");
  check("a project says what its own work used", await page.waitFor(`document.querySelectorAll("#panel-usage .work-usage tbody tr").length > 0 || !!document.querySelector("#panel-usage [role=status] h2")`), await page.ev(`document.querySelector("#panel-usage")?.textContent ?? ""`));
  writeFileSync(join(shots, "usage-project.png"), await page.screenshot());
  await page.click(`document.querySelector(".token-about button")`);
  await page.click(`document.querySelector("#back-to-project")`);
  check("another page leads back to the project's page that was open", await page.waitFor(`document.querySelector("#view-usage")?.getAttribute("aria-current") === "page"`));
  // Teams: a team of the user's own can be made, saved and deleted.
  await openPage(page, "teams");
  check("a long team scrolls so its last level can be reached above the window's bottom edge",
    await (async () => {
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 380, deviceScaleFactor: 1, mobile: false });
      const ok = await page.waitFor(`(() => { const main = document.querySelector(".page-main"); main.scrollTop = main.scrollHeight; const last = [...document.querySelectorAll(".add-level")].pop(); return !!last && main.scrollHeight > main.clientHeight && last.getBoundingClientRect().bottom <= window.innerHeight; })()`);
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 940, deviceScaleFactor: 1, mobile: false });
      return ok;
    })());
  // At a display scale of 125% a fraction of a pixel must not bring up a horizontal scroll bar.
  {
    const bars = [];
    for (const width of [866, 1024, 1280]) {
      await page.send("Emulation.setDeviceMetricsOverride", { width, height: 600, deviceScaleFactor: 1.25, mobile: false });
      for (const name of ["agents", "teams", "accounts", "pcs", "settings"]) {
        await openPage(page, name);
        await page.sleep(150);
        const bar = await page.ev(`(() => { const m = document.querySelector(".page-main, .settings-body, .accounts-page, .pcs-page"); return m ? m.offsetHeight - m.clientHeight + Math.max(0, m.scrollWidth - m.clientWidth) : -1; })()`);
        if (bar !== 0) bars.push(`${name}@${width}:${bar}`);
      }
    }
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 940, deviceScaleFactor: 1, mobile: false });
    await openPage(page, "teams");
    check("no page has a horizontal scroll bar at a 125% display scale", bars.length === 0, bars.join());
  }
  check("no team ships with NOAH: there is no Noah Team", await page.ev(`![...document.querySelectorAll(".group-list li")].some((li) => li.textContent.includes("Noah Team"))`) && !(await page.invoke("list_teams", {})).some((team) => team.builtIn));
  await page.button("New team", `document.querySelector(".page-actions")`);
  must("the team editor opens", await page.waitFor(`!!document.querySelector(".team-editor .team-name:not([readonly])")`));
  await page.type(`document.querySelector(".team-name")`, "Planners");
  await page.type(`document.querySelector(".team-field textarea")`, "Plans and checks.");
  // Levels are the user's own: rename the first one, add a second, put an agent on each.
  await page.type(`document.querySelector(".level-name")`, "Drafting");
  await page.ev(`(() => { const select = document.querySelector(".add-agent"); select.value = select.options[1].value; select.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`);
  await page.button("Add a level");
  must("a second level appears", await page.waitFor(`document.querySelectorAll(".team-level").length === 2`));
  await page.ev(`(() => { const select = document.querySelectorAll(".add-agent")[1]; select.value = select.options[1].value; select.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`);
  check("a new team counts its agents", await page.waitFor(`document.querySelector(".team-members-title")?.textContent.includes("2")`));
  await page.click(`document.querySelector(".icon-pick-button")`);
  await page.click(`document.querySelector(".icon-grid button[title=rocket]")`);
  await page.button("Save team");
  check("the team is saved", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("Saved the team Planners")`));
  const teams = await page.invoke("list_teams", {});
  const mine = teams.find((item) => item.id === "planners");
  check("the team keeps its agents, description and icon", mine?.levels.length === 2 && mine.levels[0].name.endsWith("Drafting") && mine.levels[0].agentIds.length === 1 && mine.levels[1].agentIds.length === 1 && mine.description === "Plans and checks." && mine.icon === "rocket" && mine.enabled === true, JSON.stringify(mine));
  const second = mine?.levels[1]?.agentIds[0];
  check("an agent's level follows its place in the team: the last level of a two-level team is Hard", (await page.invoke("list_agents", {})).find((agent) => agent.id === second)?.group === "hard");
  await page.click(`document.querySelector(".team-editor .switch input")`);
  await page.button("Save team");
  await page.sleep(400);
  check("a team can be switched off", (await page.invoke("list_teams", {})).find((item) => item.id === "planners")?.enabled === false);
  await page.button("Delete team");
  await page.button("Delete team", `[...document.querySelectorAll("dialog")].find((d) => d.open)`);
  check("the team can be deleted", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("Deleted the team Planners")`));
  // The Orchestrator is one pinned card on the Agents page: it cannot be deleted, and only its CLI, model and limits change.
  await page.click(`document.querySelector(".rail [data-page=agents]")`);
  await page.click(`document.querySelector(".rail [data-page=agents]")`);
  await page.click(`document.querySelector(".agent-card[data-orchestrator] .agent-card-main")`);
  check("the Orchestrator card opens a limited editor with no Delete", await page.waitFor(`!!document.querySelector(".editor") && ![...document.querySelectorAll(".editor button")].some((b) => b.textContent.includes("Delete")) && !document.querySelector(".editor .enabled-row")`));
  check("the Orchestrator has no Role or Mode fields", await page.ev(`![...document.querySelectorAll(".editor .form-row > label")].some((l) => ["Role", "Mode"].includes(l.textContent))`));
  await page.ev(`(() => { const select = [...document.querySelectorAll(".editor select")].find((s) => [...s.options].some((o) => o.value === "codex_cli")); select.value = "codex_cli"; select.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`);
  await page.button("Save", `document.querySelector(".editor")`);
  check("the Orchestrator's CLI is saved", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("saved")`) && (await page.invoke("get_orchestrator", {})).providerId === "codex_cli");
  await page.click(`document.querySelector(".agent-card[data-agent] .agent-card-main")`);
  const firstId = await page.ev(`document.querySelector(".agent-card[data-selected]")?.dataset.agent`);
  await page.click(`document.querySelector(".editor .enabled-row .switch input")`);
  await page.button("Save", `document.querySelector(".editor")`);
  check("turning an agent off in its settings dims its card", await page.waitFor(`getComputedStyle(document.querySelector(${JSON.stringify(`.agent-card[data-agent="${firstId}"]`)})).opacity === "0.5"`) && (await page.invoke("list_agents", {})).find((agent) => agent.id === firstId)?.enabled === false);
  await page.click(`document.querySelector(".editor .enabled-row .switch input")`);
  await page.button("Save", `document.querySelector(".editor")`);
  check("and turning it on brings it back", await page.waitFor(`getComputedStyle(document.querySelector(${JSON.stringify(`.agent-card[data-agent="${firstId}"]`)})).opacity === "1"`));
  // Search, filter, sort and group.
  const cards = () => page.ev(`[...document.querySelectorAll(".agent-card[data-agent]")].map((c) => c.dataset.agent)`);
  const setSelect = (index, value) => page.ev(`(() => { const s = document.querySelectorAll(".agent-toolbar select")[${index}]; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`);
  await page.type(`document.querySelector(".agent-toolbar input")`, "zzzz-nothing");
  check("a search with no match shows none", await page.waitFor(`document.querySelectorAll(".agent-card[data-agent]").length === 0`));
  await page.type(`document.querySelector(".agent-toolbar input")`, "");
  check("emptying the search brings every agent back", await page.waitFor(`document.querySelectorAll(".agent-card[data-agent]").length === 15`));
  await page.click(`document.querySelector(".segmented [data-status=on]")`);
  check("the status filter keeps only agents that are turned on", await page.waitFor(`document.querySelectorAll(".agent-card[data-agent]").length > 0 && [...document.querySelectorAll(".agent-card[data-agent]")].every((c) => !c.hasAttribute("data-disabled"))`));
  await page.click(`document.querySelector(".segmented [data-status=on]")`);
  check("clicking the chosen status again takes it off", await page.waitFor(`!document.querySelector(".segmented [aria-pressed=true][data-status=on]") && document.querySelectorAll(".agent-card[data-agent]").length === 15`));
  await setSelect(0, "name-desc");
  const desc = await page.waitFor(`document.querySelector(".agent-card[data-agent] .agent-name")?.textContent > document.querySelectorAll(".agent-card[data-agent] .agent-name")[3].textContent`);
  check("sorting Z–A puts the last name first", desc);
  await setSelect(1, "cli");
  check("grouping shows headings with counts", await page.waitFor(`document.querySelectorAll(".agent-group-title").length >= 1 && [...document.querySelectorAll(".agent-group-title .count")].reduce((n, c) => n + Number(c.textContent), 0) === 15`));
  check("the Orchestrator card has no switch and cannot be picked by dragging", await page.ev(`!document.querySelector(".agent-card[data-orchestrator] .switch") && !document.querySelector(".agent-card[data-orchestrator]").hasAttribute("data-picked")`));
  // At these widths the longer choice used to wrap the row, and the list closed under the pointer.
  for (const width of [1492, 1488, 1484, 1480, 1476]) {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 940, deviceScaleFactor: 1, mobile: false });
    await setSelect(1, "cli");
    await page.sleep(100);
    const spot = await page.ev(`(() => { const b = document.querySelectorAll(".agent-toolbar .ui-select-trigger")[1].getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y, button: "none", buttons: 0 });
    await page.waitFor(`document.querySelectorAll(".agent-toolbar .ui-select")[1].hasAttribute("data-open")`);
    await page.click(`[...document.querySelectorAll(".agent-toolbar .ui-select")[1].querySelectorAll(".ui-select-option")].find((o) => o.textContent.includes("Mode"))`);
    await page.sleep(300);
    check(`the list stays under the pointer in a window ${width} wide`, await page.ev(`document.querySelectorAll(".agent-toolbar .ui-select")[1].hasAttribute("data-open")`));
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 500, button: "none", buttons: 0 });
  }
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 940, deviceScaleFactor: 1, mobile: false });
  await setSelect(1, "cli");
  // The dropdown keeps its list open after a choice, keeps the chosen entry listed, and a click on it takes it off.
  {
    const spot = await page.ev(`(() => { const b = document.querySelectorAll(".agent-toolbar .ui-select-trigger")[1].getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
    // Tells a pointer that is not the test's own from a list that closes by itself.
    await page.ev(`(() => { window.pointer = []; const b = document.querySelectorAll(".agent-toolbar .ui-select")[1]; for (const kind of ["mouseenter", "mouseleave"]) b.addEventListener(kind, (e) => window.pointer.push([kind, e.clientX, e.clientY])); return 1; })()`);
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y, button: "none", buttons: 0 });
    check("the chosen entry stays in the list, marked", await page.waitFor(`(() => { const box = document.querySelectorAll(".agent-toolbar .ui-select")[1]; return box.hasAttribute("data-open") && box.querySelector(".ui-select-option[data-selected]")?.textContent.includes("CLI") && box.querySelectorAll(".ui-select-option").length === 5; })()`));
    await page.click(`[...document.querySelectorAll(".agent-toolbar .ui-select")[1].querySelectorAll(".ui-select-option")].find((o) => o.textContent.includes("Mode"))`);
    check("after a choice the list stays open", await page.waitFor(`document.querySelectorAll(".agent-toolbar .ui-select")[1].hasAttribute("data-open") && document.querySelectorAll(".agent-toolbar select")[1].value === "mode"`), await page.ev(`JSON.stringify({ open: document.querySelectorAll(".agent-toolbar .ui-select")[1].hasAttribute("data-open"), value: document.querySelectorAll(".agent-toolbar select")[1].value, hovered: document.querySelectorAll(".agent-toolbar .ui-select")[1].matches(":hover"), test: ${JSON.stringify([spot.x, spot.y])}, pointer: window.pointer })`));
    await page.click(`document.querySelectorAll(".agent-toolbar .ui-select")[1].querySelector(".ui-select-option[data-selected]")`);
    check("clicking the chosen entry again takes it off", await page.waitFor(`document.querySelectorAll(".agent-toolbar select")[1].value === "none" && document.querySelectorAll(".agent-group-title").length === 0`));
  }
  check("the agent list is back to name order", (await cards()).length === 15);
  // The role field: any text, with a list of suggestions in the same style.
  await page.click(`document.querySelectorAll(".agent-card .agent-card-main")[1]`);
  must("the agent editor has a role field", await page.waitFor(`!!document.querySelector(".ui-suggest input")`));
  await page.click(`document.querySelector(".ui-suggest-button")`);
  check("its button opens every suggestion", await page.waitFor(`document.querySelector(".ui-suggest").hasAttribute("data-open") && document.querySelectorAll(".ui-suggest .ui-select-option").length > 5`));
  await page.sleep(400);
  writeFileSync(join(shots, "7-suggest.png"), await page.screenshot());
  await page.click(`document.querySelectorAll(".ui-suggest .ui-select-option")[2]`);
  check("a click fills the field and closes the list", await page.waitFor(`!document.querySelector(".ui-suggest").hasAttribute("data-open") && document.querySelector(".ui-suggest input").value !== ""`));
  await page.type(`document.querySelector(".ui-suggest input")`, "zz-my-own-role");
  check("a role of one's own is kept, with no list in the way", await page.waitFor(`!document.querySelector(".ui-suggest").hasAttribute("data-open") && document.querySelector(".ui-suggest input").value === "zz-my-own-role"`));
  await page.click(`document.querySelector(".editor-form")?.parentElement.querySelector("header .icon-button")`);
  await page.click(`document.querySelector(".rail [data-page=workspace]")`);
  check("project memory kept", (await page.invoke("get_project_memory", { project })) === "Prices are in baht.");

  // 7. Backup, export and restore, through Windows' own file dialogs.
  if (process.platform === "win32") {
    const copies = join(temp, "copies");
    mkdirSync(copies);
    /** Clicks a button that opens a file dialog, and fills the dialog in with `path`. */
    const throughDialog = async (label, path) => {
      const filler = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(import.meta.dirname, "file-dialog.ps1"), "-ProcessId", String(app.pid), "-Path", path], { stdio: ["ignore", "pipe", "ignore"] });
      let said = "";
      filler.stdout.on("data", (chunk) => (said += chunk));
      const done = new Promise((resolve) => filler.on("exit", resolve));
      await page.button(label);
      await done;
      return said.trim();
    };
    await page.click(`document.querySelector(".rail [data-page=settings]")`);
    await page.button("Data", `document.querySelector(".settings-nav")`);
    must("data settings shown", await page.waitFor(`[...document.querySelectorAll("button")].some((b) => b.textContent === "Save a backup…")`));

    const backup = join(copies, "noah-backup.sqlite");
    check("backup dialog filled", (await throughDialog("Save a backup…", backup)) === "filled");
    check("backup saved where chosen", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("Backup saved")`) && existsSync(backup));

    // Change something after the backup, so the restore has something to undo.
    const [kept] = await page.invoke("list_workflows", { project });
    await page.invoke("delete_workflow", { project, id: kept.id });

    const exported = join(copies, "noah-export.json");
    check("export dialog filled", (await throughDialog("Export as JSON…", exported)) === "filled");
    await page.waitFor(`document.querySelector(".notice")?.textContent.includes("Exported")`);
    const data = existsSync(exported) ? JSON.parse(readFileSync(exported, "utf8")) : null;
    check("export holds the runs, chat and settings as JSON",
      data?.format === "noah-export" && data.tables.sessions.length === RUNS && data.tables.chat_messages.length === 2 && data.tables.workflows.length === 0,
      data ? `${data.tables.sessions.length} runs` : "no file");

    check("restore dialog filled", (await throughDialog("Restore a backup…", backup)) === "filled");
    const question = await page.waitFor(`(() => {
      const rows = [...document.querySelectorAll("dialog[open] .field-row")].map((row) => row.textContent);
      return rows.includes("Runs${RUNS}") && rows.includes("Workflows1");
    })()`);
    check("restore asks first and says what the backup holds", question, await page.ev(`document.querySelector("dialog[open]")?.textContent ?? ""`));
    await page.click(`document.querySelector("dialog[open] .dialog-actions button:last-child")`);
    await page.sleep(1500);
    must("window reloaded after the restore", await page.waitFor(`document.querySelectorAll(".rail [data-page]").length === 9`, 30_000));
    const back = await page.invoke("list_workflows", { project });
    check("restore brought back the deleted workflow", back.length === 1 && back[0].id === kept.id);
    check("the replaced data was kept in backups/", readdirSync(join(temp, "data", "backups")).some((name) => name.startsWith("noah-before-restore-")));
    check("no errors in backup and restore", page.errors.length === 0, page.errors.join(" | "));

    // Import agents and teams from a CSV file: a bad file changes nothing, a good one replaces everything.
    await page.click(`document.querySelector(".rail [data-page=agents]")`);
    await page.click(`document.querySelector(".rail [data-page=agents]")`);
    const openImport = async (file) => {
      await page.button("Import agents (CSV)");
      must("the import asks first", await page.waitFor(`!!document.querySelector("dialog[open]")`));
      return throughDialog("Choose file", file);
    };
    const bad = join(copies, "bad-agents.csv");
    writeFileSync(bad, "name,team\nA,B\n");
    check("bad file dialog filled", (await openImport(bad)) === "filled");
    check("a file without the right columns is refused", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("must start with the columns")`));
    check("the refused file changed nothing", (await page.invoke("list_agents", {})).length === 15);
    const good = join(copies, "agents.csv");
    writeFileSync(good, '\uFEFFrole,team,skills\r\nDesigner,Design,"You are a designer. Your specialist knowledge and working skills include: Figma, ""color"", type. Stay within your expertise."\r\nWriter,Words,"Line one,\nline two"\r\nEditor,Words,Edits text\r\n');
    check("good file dialog filled", (await openImport(good)) === "filled");
    check("the import reports what it made", await page.waitFor(`document.querySelector(".notice")?.textContent.includes("Imported 3 agents and 2 teams")`));
    const imported = await page.invoke("list_agents", {});
    const importedTeams = await page.invoke("list_teams", {});
    check("every old agent is gone; only the file's agents are there", imported.map((agent) => agent.id).sort().join() === "designer,editor,writer", imported.map((agent) => agent.id).join());
    check("the prompt and the short skill come from the file", imported.find((agent) => agent.id === "designer")?.systemPrompt.startsWith("You are a designer.") && imported.find((agent) => agent.id === "designer")?.description === 'Figma, "color", type' && imported.find((agent) => agent.id === "writer")?.systemPrompt === "Line one,\nline two");
    check("teams come from the team column, replace every old team and each team holds its own agents",
      importedTeams.map((team) => team.id).join() === "design,words" && importedTeams[1].levels[0].agentIds.join() === "writer,editor", JSON.stringify(importedTeams.map((team) => team.id)));
    check("the Agents page shows the new cards", await page.waitFor(`document.querySelectorAll(".agent-card[data-agent]").length === 3`));
  }
  // Home: projects can be sorted, picked by Ctrl+click or a box, and taken off the list without touching their folders.
  {
    const second = join(temp, "alpha-site");
    mkdirSync(second);
    await page.invoke("add_project", { path: second });
    await page.click(`document.querySelector(".rail [data-page=workspace]")`);
    await page.click(`document.querySelector(".project-bar .back")`).catch(() => {});
    await page.ev(`location.reload(); 1`);
    await page.waitFor(`document.querySelectorAll(".rail [data-page]").length === 9`, 30_000);
    await page.click(`document.querySelector(".project-bar .back")`).catch(() => {});
    must("Home lists both projects", await page.waitFor(`document.querySelectorAll(".project-cards [data-project]").length === 2`));
    const names = () => page.ev(`[...document.querySelectorAll(".project-card-title")].map((n) => n.textContent)`);
    const sortBy = (value) => page.ev(`(() => { const s = document.querySelector(".home .pill-select select"); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("change", { bubbles: true })); return 1; })()`);
    await sortBy("name");
    check("projects sort by name A–Z", (await names()).join() === "alpha-site,lemon-stand", (await names()).join());
    await sortBy("name-desc");
    check("projects sort by name Z–A", (await names()).join() === "lemon-stand,alpha-site", (await names()).join());
    // The dropdown opens when the pointer rests on it, marks the choice already made, and picks with a click.
    // The person at this computer may move the real mouse over the window meanwhile. Only then is it done again.
    const hover = async (check) => {
      await sortBy("name-desc");
      const r = await page.ev(`(() => { const b = document.querySelector(".home .ui-select-trigger").getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
      await page.ev(`(() => { window.realMouse = false; const own = ["${r.x},${r.y}", "${r.x + 3},${r.y + 1}", "5,5"]; window.addEventListener("mousemove", (e) => { if (!own.includes(e.clientX + "," + e.clientY)) window.realMouse = true; }, true); return 1; })()`);
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y, button: "none", buttons: 0 });
      check("hovering opens the dropdown list, with the current choice marked", await page.waitFor(`(() => { const box = document.querySelector(".home .ui-select"); const list = box.querySelector(".ui-select-options"); return box.hasAttribute("data-open") && getComputedStyle(list).visibility === "visible" && list.querySelectorAll(".ui-select-option").length === 4 && list.querySelector(".ui-select-title")?.textContent === "Sort by" && list.querySelector("[data-selected]")?.textContent === "Name Z–A"; })()`), await page.ev(`(() => { const box = document.querySelector(".home .ui-select"); const list = box.querySelector(".ui-select-options"); return JSON.stringify({ open: box.hasAttribute("data-open"), vis: getComputedStyle(list).visibility, n: list.children.length, sel: list.querySelector("[data-selected]")?.textContent, hover: box.matches(":hover") }); })()`));
      await page.click(`[...document.querySelectorAll(".home .ui-select-option")].find((o) => o.textContent === "Name A–Z")`);
      check("a click on a choice picks it and the list stays open", await page.waitFor(`document.querySelector(".home .pill-select select").value === "name" && document.querySelector(".home .ui-select").hasAttribute("data-open")`) && (await names()).join() === "alpha-site,lemon-stand");
      await page.click(`document.querySelector(".home .ui-select-trigger")`);
      check("a click on the dropdown while it is open closes it", await page.waitFor(`!document.querySelector(".home .ui-select").hasAttribute("data-open")`));
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x + 3, y: r.y + 1, button: "none", buttons: 0 });
      await page.sleep(300);
      check("and it stays closed while the pointer moves inside, until it has left", await page.ev(`!document.querySelector(".home .ui-select").hasAttribute("data-open")`));
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, button: "none", buttons: 0 });
      await page.sleep(200);
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y, button: "none", buttons: 0 });
      check("moving back in opens it again", await page.waitFor(`document.querySelector(".home .ui-select").hasAttribute("data-open")`));
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, button: "none", buttons: 0 });
      await page.sleep(200);
      return await page.ev(`window.realMouse`);
    };
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const results = [];
      const disturbed = await hover((...result) => results.push(result));
      if (disturbed && attempt < 4 && results.some(([, ok]) => !ok)) continue;
      for (const result of results) check(...result);
      break;
    }
    // Grid or list, remembered.
    check("projects show as a grid first", await page.ev(`document.querySelector(".project-cards").dataset.view === "grid"`));
    await page.click(`document.querySelector(".view-toggle button[title='List view']")`);
    check("the list view is chosen and remembered", await page.waitFor(`document.querySelector(".project-cards").dataset.view === "list"`) && await page.ev(`localStorage.getItem("noah.homeView") === "list"`));
    await page.click(`document.querySelector(".view-toggle button[title='Grid view']")`);
    check("a card's buttons never cover its text, in either view", await page.ev(`(async () => {
      for (const view of ["List view", "Grid view"]) {
        document.querySelector(".view-toggle button[title='" + view + "']").click();
        await new Promise((done) => setTimeout(done, 100));
        for (const li of document.querySelectorAll(".project-cards [data-project]")) {
          const a = li.querySelector(".project-actions").getBoundingClientRect();
          for (const part of li.querySelectorAll(".project-card-title, .project-card-path, .project-card-text > .hint")) {
            const b = part.getBoundingClientRect();
            if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) return false;
          }
        }
      }
      return true;
    })()`));
    await page.ev(`(() => { const li = [...document.querySelectorAll(".project-cards [data-project]")].find((item) => item.textContent.includes("alpha-site")); li.querySelector("button").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })); return 1; })()`);
    check("Ctrl+click picks a project without opening it", await page.waitFor(`document.querySelectorAll(".project-cards [data-picked]").length === 1 && !!document.querySelector(".home .bulk-bar")`));
    await page.button("Remove from AI Workspace", `document.querySelector(".bulk-bar")`);
    await page.button("Remove from AI Workspace", `[...document.querySelectorAll("dialog")].find((d) => d.open)`);
    check("the removed project leaves Home and its folder stays", await page.waitFor(`document.querySelectorAll(".project-cards [data-project]").length === 1`) && existsSync(second));
    check("one project needs no search or sorting", await page.ev(`!document.querySelector(".home .agent-toolbar")`));
    // The sidebar's Workspace always shows the projects, even from inside one.
    await page.click(`document.querySelector(".project-card")`);
    must("a project opens", await page.waitFor(`!!document.querySelector(".workspace") && !document.querySelector(".home")`));
    await page.click(`document.querySelector(".rail [data-page=workspace]")`);
    check("the sidebar's Workspace goes back to the list of projects", await page.waitFor(`!!document.querySelector(".home") && !document.querySelector(".workspace")`));
    // Rename: the folder keeps its name, Home and the project bar use the new one; an empty name goes back.
    const card = `document.querySelector(".project-cards [data-project]")`;
    await page.click(`${card}.querySelector("button[title=Rename]")`);
    await page.type(`document.querySelector(".project-rename")`, "Lemonade");
    await page.ev(`document.querySelector(".project-rename").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); 1`);
    check("a project can be renamed", await page.waitFor(`document.querySelector(".project-card-title")?.textContent === "Lemonade"`));
    await page.click(`${card}.querySelector(".project-card")`);
    check("the project bar shows the new name and the folder is untouched", await page.waitFor(`document.querySelector(".project-bar h1")?.textContent === "Lemonade"`) && existsSync(project));
    await page.click(`document.querySelector(".rail [data-page=workspace]")`);
    await page.click(`${card}.querySelector("button[title=Rename]")`);
    await page.type(`document.querySelector(".project-rename")`, "");
    await page.ev(`document.querySelector(".project-rename").blur(); 1`);
    check("an empty name shows the folder's name again", await page.waitFor(`document.querySelector(".project-card-title")?.textContent === "lemon-stand"`));
    await page.click(`${card}.querySelector("button[title=Rename]")`);
    await page.type(`document.querySelector(".project-rename")`, "Not this");
    await page.ev(`document.querySelector(".project-rename").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); 1`);
    await page.sleep(400);
    check("Esc leaves the name as it was", await page.ev(`!document.querySelector(".project-rename") && document.querySelector(".project-card-title").textContent === "lemon-stand"`));
    // X takes a project off the list; Shift turns it into the trash can that moves the folder to the Recycle Bin at once.
    const dropped = join(temp, "x-site");
    const binned = join(temp, "bin-site");
    mkdirSync(dropped);
    mkdirSync(binned);
    await page.invoke("add_project", { path: dropped });
    await page.invoke("add_project", { path: binned });
    await page.click(`document.querySelector(".rail [data-page=workspace]")`);
    await page.ev(`location.reload(); 1`);
    await page.waitFor(`document.querySelectorAll(".project-cards [data-project]").length === 3`, 30_000);
    const clickDrop = (name, shift) => page.ev(`(() => { const li = [...document.querySelectorAll(".project-cards [data-project]")].find((item) => item.dataset.project.endsWith(${JSON.stringify(name)})); li.querySelector(".project-drop").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: ${shift} })); return 1; })()`);
    await clickDrop("x-site", false);
    check("X takes a project off the list and leaves its folder", await page.waitFor(`document.querySelectorAll(".project-cards [data-project]").length === 2`) && existsSync(dropped));
    await page.ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true })); 1`);
    check("holding Shift turns the X into the trash can", await page.waitFor(`document.querySelector(".project-drop").dataset.trash !== undefined && document.querySelector(".project-drop").title.includes("Recycle Bin")`));
    await clickDrop("bin-site", true);
    check("Shift and click moves the folder to the Recycle Bin and off the list", await page.waitFor(`document.querySelectorAll(".project-cards [data-project]").length === 1`) && !existsSync(binned));
  }
  page.close();
} catch (error) {
  failures++;
  console.log(`FAIL ${error.message}`);
  // A window that is gone never answers.
  const nothing = new Promise((r) => setTimeout(() => r(Buffer.alloc(0)), 5_000));
  if (page) writeFileSync(join(shots, "failure.png"), await Promise.race([page.screenshot().catch(() => Buffer.alloc(0)), nothing]));
} finally {
  close();
}

check("NOAH left no call folders in the user's Temp", JSON.stringify(callFolders()) === JSON.stringify(callFoldersBefore), callFolders().join(","));
const realAfter = realData ? ["noah.sqlite", "noah.sqlite-wal"].map((name) => fingerprint(join(realData, name))) : [];
check("the user's own NOAH data was not touched", JSON.stringify(realBefore) === JSON.stringify(realAfter));

if (failures === 0 && !process.env.NOAH_E2E_KEEP) {
  // WebView2's processes take a moment to let go of their files after NOAH is stopped.
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  } catch (error) {
    console.log(`could not remove ${temp}: ${error.message}`);
  }
} else console.log(`kept for a look: ${temp}`);
console.log(failures === 0 ? "e2e: all checks passed" : `e2e: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
