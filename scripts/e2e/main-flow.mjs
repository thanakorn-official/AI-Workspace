// The end-to-end test of AI Workspace: the built program, driven through its window, with a fake Claude Code.
//
// Everything happens in a temporary folder: the program's data (NOAH_DATA_DIR), the window's storage, a
// home folder for the CLIs whose Claude Code is the fake CLI (NOAH_CLI_HOME), and a small Git
// project. No real CLI runs, no quota is used, and the user's own data is checked to be
// untouched at the end.
//
// Run: pnpm tauri build --no-bundle, then pnpm e2e (the fake CLI is built by the script).
// Keep the temporary folder for a look afterwards: NOAH_E2E_KEEP=1 pnpm e2e

import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { built, EXE } from "./built.mjs";
import { $, $$, connect, openPage, openPanel, pickItem, READY, toasts, told, YES } from "./cdp.mjs";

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
if (!existsSync(APP)) throw new Error(`Build AI Workspace first (pnpm tauri build --no-bundle): ${APP} is missing`);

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

// ----- the window

let app = null;
let page = null;

/** Draws the page anew, as the next start would. */
async function reload() {
  await page.ev(`window.beforeReload = true; location.reload(); 1`);
  if (!(await page.waitFor(`!window.beforeReload && ${READY}`, 30_000))) throw new Error("the window does not come back after a reload");
}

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
  page = await connect(PORT);
  await page.size(1500, 940);
  must("window opened", await page.waitFor(READY, 30_000));
  if (await page.ev(`localStorage.getItem("noah.language") !== "en"`)) {
    // The checks read English labels; the first start would otherwise follow the system language.
    await page.ev(`localStorage.setItem("noah.language", "en"); localStorage.setItem("noah.theme", "light"); 1`);
    await reload();
  }
  // No team ships with AI Workspace. Runs work with the teams the user picks, so one team holds every agent.
  if (!(await page.invoke("list_teams", {})).some((team) => team.id === "e2e-crew")) {
    const agents = await page.invoke("list_agents", {});
    await page.invoke("save_team", { team: { id: "e2e-crew", name: "E2E crew", description: "Every agent, for the tests.", icon: "users", enabled: true, levels: [{ name: "All agents", agentIds: agents.map((agent) => agent.id) }], builtIn: false } });
    await reload();
  }
}
function close() {
  if (!app) return;
  // Stops only the window started here, with its WebView2 children.
  if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
  else app.kill();
  app = null;
}

const shots = join(temp, "shots");
mkdirSync(shots);
const shot = async (name) => writeFileSync(join(shots, `${name}.png`), await page.screenshot());
const fileText = (name) => (existsSync(join(project, name)) ? readFileSync(join(project, name), "utf8") : null);
const quote = (value) => JSON.stringify(value);
const there = (selector) => `!!${$(selector)}`;

const projectRow = (name) => `${$$(".projects > li")}.find((item) => item.dataset.id.endsWith(${quote(name)}))`;
/** Home lists the projects; opens lemon-stand from there. */
async function openProject() {
  must("Home lists the project", await page.waitFor(`!!${projectRow("lemon-stand")}`));
  await page.click(`${projectRow("lemon-stand")}.querySelector(".project-open")`);
  must("project opened", await page.waitFor(`${$("#project-switch span")}?.textContent === "lemon-stand"`));
}
async function goHome() {
  if (await page.ev(there("#all-projects"))) await page.click($("#all-projects"));
  else await openPage(page, "workspace");
  must("the list of projects is shown", await page.waitFor(there(".projects")));
}
/** From a page outside the project that is still open. */
async function backToProject() {
  await page.click($("#back-to-project"));
  must("back in the project", await page.waitFor(there("#project-switch")));
}
async function inLanguage(language) {
  await page.ev(`localStorage.setItem("noah.language", ${quote(language)}); 1`);
  await reload();
  await openProject();
}

const TASKS = '#panel-tree .node[data-kind="task"]';
const inTree = (title) => `${$$(TASKS)}.find((node) => node.querySelector(".node-title").textContent === ${quote(title)}).querySelector(".node-main")`;
const theSide = (selector) => $(`.ui-side ${selector}`);
const sideIs = (title) => page.waitFor(`${theSide("h2")}?.textContent === ${quote(title)}`);

/** Opens the steps of a finished task among the tasks, once the run has been read. */
async function openSteps(task) {
  const steps = `${$$(`#panel-tasks [data-task="${task}"] summary`)}.at(-1)`;
  await openPanel(page, "tasks");
  must(`the steps of ${task} can be opened`, await page.waitFor(`!!${steps}`));
  await page.click(steps);
}

/** What each task says for itself on the page with all of them. */
const readTasks = async () => JSON.parse(await page.ev(`JSON.stringify(Object.fromEntries(${$$("#panel-tasks .task[data-task]")}.map((row) => [row.dataset.task, { phase: row.dataset.phase, kind: row.querySelector(".task-reason")?.dataset.kind ?? null, text: (row.querySelector(".task-reason") ?? row.querySelector(".task-says"))?.textContent ?? "", attempts: row.querySelectorAll(".attempts li").length }])))`));

/** The options of the next run, open while `work` is done. */
async function withOptions(work) {
  await page.click($("#run-options"));
  must("the options open", await page.waitFor(there(".run-options")));
  await work();
  await page.key("Escape");
  must("Escape closes the options", await page.waitFor(`!${there(".run-options")}`));
}
/** What is not as usual stands under the box. Its X makes it so again. */
const unusual = (words) => `${$$(".unusual li")}.find((line) => line.textContent.includes(${quote(words)}))`;

/** The questions before the first run: filled in already, asked once, one thing at a time. */
async function answerSetup() {
  must("the first run asks about the project", await page.waitFor(there("dialog[open] #setup-form")));
  const at = () => page.ev(`${$("dialog[open] .setup-steps [aria-current=step]")}.id + ":" + ${$$("#setup-form [name]:not([type=checkbox])")}.map((field) => field.name).join()`);
  const seen = [await at()];
  check("the setup goes on until the work is done", await page.ev(`${$("#setup-form .ui-switch input")}.checked`));
  await page.type($("#setup-form [name=about]"), "A site for a lemonade stand.");
  await shot("0-setup");
  await page.click($("#setup-next"));
  seen.push(await at());
  check("the setup starts with the signed-in account", await page.waitFor(`${$("#setup-form [name=manager]")}.value === "claude_code/default" && ${$$("#setup-helpers input:checked")}.length === 1`, 20_000));
  await page.click($("#setup-next"));
  seen.push(await at());
  check("the setup asks one thing at a time: what, who, how far", seen.join(" ") === "setup-step-goal:about,done-when setup-step-who:manager,model setup-step-scope:keep-out" && !(await page.ev(there("#setup-next"))), seen.join(" "));
  check("the setup is asked once", await page.ev(`${$("#setup-form .ui-switch input")}.checked`));
  await page.type($("#setup-form [name=keep-out]"), "private/**");
  await page.click($("#setup-save"));
}

/** Starts a run from the box under the page and waits until the window shows it. */
async function start(requirement) {
  const before = (await page.invoke("list_runs", { project })).length;
  await page.type($("#requirement"), requirement);
  await page.click($("#run-start"));
  if ((await page.invoke("project_setup", { project })).setup === null) await answerSetup();
  must(`run started: ${requirement}`, await page.waitFor(`window.__TAURI_INTERNALS__.invoke("list_runs", { project: ${quote(project)} }).then((runs) => runs.length === ${before + 1})`, 20_000));
  must("window follows the new run", await page.waitFor(`${$("#run h2")}?.title === ${quote(requirement)}`));
}

/** Follows the open run in the window until it reaches `end`; returns every distinct state of its tree. */
async function follow(end, ms = 60_000) {
  const states = [];
  let last = "";
  for (const stop = Date.now() + ms; Date.now() < stop; ) {
    const now = await page.ev(`JSON.stringify({
      run: ${$("#run .status")}?.dataset.status ?? null,
      tasks: ${$$(TASKS)}.map((node) => node.querySelector(".node-title").textContent + "=" + node.dataset.status),
    })`);
    if (now !== last) states.push(JSON.parse(now));
    last = now;
    if (states.at(-1).run === end && !(await page.ev(there("#run-pause")))) return states;
    await page.sleep(200);
  }
  return states;
}
const runIs = (status, ms) => page.waitFor(`${$("#run .status")}?.dataset.status === ${quote(status)}`, ms);
const newestRun = async () => page.invoke("run_detail", { id: (await page.invoke("list_runs", { project }))[0].id });

// ----- the flow

try {
  await launch();

  // The CLI that was found must be the fake one, or nothing else runs.
  const status = await page.invoke("provider_status");
  const claude = status.find((item) => item.provider === "claude_code");
  must("AI Workspace uses the fake Claude Code", inside(claude?.install?.path, home), claude?.install?.path);
  const found = status.filter((item) => item.install).map((item) => item.install.path);
  must("no CLI from this machine is in reach", found.every((path) => inside(path, temp)), found.join(", "));
  const steps = `${$$(".start ol > li[data-state]")}.map((step) => step.dataset.state).join()`;
  check("starts empty: no project, no runs", await page.waitFor(`${there(".start")} && !${there(".projects")}`));
  check("the start finds the signed-in account and points at step 2, the folder", await page.waitFor(`${steps} === "done,now,later" && ${$$(".start [data-kind=primary]")}.map((button) => button.id).join() === "start-folder" && ${$("#start-task")}.disabled`, 20_000));
  await shot("0-start");

  // The folder picker is the system's dialog; the test adds the folder the way it would.
  await page.invoke("add_project", { path: project });
  await page.invoke("save_team", { team: { id: "e2e-web", name: "Web", description: "Writes pages.", icon: "globe", enabled: true, levels: [{ name: "Pages", agentIds: ["text-processing", "development"] }], builtIn: false } });
  await page.ev(`localStorage.setItem("noah.project", ${quote(project)}); 1`);
  await reload();
  check("the window opens on Home", await page.waitFor(there(".projects")));
  check("with a folder there, step 3 is next", await page.waitFor(`${steps} === "done,done,now"`, 20_000));
  await openProject();
  check("before the first run the box for the task takes the middle, and the options wait", await page.waitFor(`(() => { const shown = (selector) => (document.querySelector(selector)?.getClientRects().length ?? 0) > 0; return shown("#first-question") && shown("#requirement") && !shown(".panels") && !shown("#run") && !shown(".run-options"); })()`));
  const example = $(".first-examples button");
  await page.click(example);
  check("an example fills the box", await page.waitFor(`${$("#requirement")}.value === ${example}.textContent`));
  await shot("0-first");
  await withOptions(async () => {
    const team = (id) => $(`#run-teams input[name="${id}"]`);
    check("every agent may take work until a team is chosen", await page.ev(`${team("*")}.checked`));
    await page.click(team("*"));
    check("a run cannot start before a team is chosen", await page.waitFor(`${$("#run-start")}.disabled && !!${unusual("Choose at least one team")}`));
    await page.click(team("e2e-web"));
  });
  check("the chosen team stands under the box", await page.waitFor(`${unusual("Only these teams: ")}?.textContent === "Only these teams: Web" && !${$("#run-start")}.disabled`));
  await page.type($("#requirement"), "");
  await goHome();
  check("Home shows when the project was opened", await page.waitFor(`${$(".projects time")}?.textContent.includes("Opened")`));
  await openProject();

  // 1. An Orchestrator run: the tree follows it live, the details explain it, Undo reverses it.
  await start("Add a menu page and style it.");
  const seen = await follow("completed");
  check("run completed", seen.at(-1)?.run === "completed", JSON.stringify(seen.at(-1)));
  check("tree showed planning, then each task working, then done",
    seen.some((state) => state.run === "planning") &&
      seen.some((state) => state.tasks.includes("Write the menu page=running")) &&
      seen.some((state) => state.tasks.includes("Style the menu=running") || state.tasks.includes("Style the menu=reviewing")) &&
      seen.at(-1)?.tasks.every((item) => item.endsWith("=completed")),
    `${seen.length} states`);
  const lanes = await page.ev(`${$$("#panel-tree .node[data-kind=team] .node-title")}.map((name) => name.textContent).join()`);
  check("the tree has one lane, the team the Orchestrator named; the made-up team became the team that holds the agent", lanes === "Web", lanes);
  check("the team's box leads to its agents", await page.ev(`${$$("#panel-tree .node[data-kind=agent]")}.length >= 2`));
  check("files written by the run", fileText("menu.html") === "<h1>Menu</h1>\n" && fileText("style.css") === "body { color: #333; }\n");
  await page.click(inTree("Style the menu"));
  must("a task in the tree opens its details", await sideIs("Style the menu"));
  check("the details stand beside the tree, which keeps its room", await page.waitFor(`(() => { const tree = ${$("#panel-tree")}.getBoundingClientRect(); const side = ${$(".ui-side")}.getBoundingClientRect(); return tree.width > 600 && side.width > 300 && side.left >= tree.right - 1; })()`));
  check("the points the reviewer let through are ticked", await page.ev(`${$$(".points li")}.length > 0 && ${$$(".points li")}.every((point) => point.dataset.met === "true")`));
  check("a finished task is at the end of its way", await page.ev(`${$$(".stages li")}.map((step) => step.dataset.state).join() === "done,done,done,done"`));
  const sections = await page.ev(`${$$(".ui-side :is(.ui-section h2, summary)")}.map((name) => name.firstChild.textContent)`);
  check("the details show input, output and history", ["What to do", "Result", "History"].every((name) => sections.includes(name)), sections.join("/"));
  const history = await page.ev(`${$(".ui-side .lately")}?.textContent ?? ""`);
  check("history includes the review", history.includes("In review"), history.slice(0, 200));
  const live = await page.ev(`${$("#live-output")}?.textContent ?? ""`);
  check("live output reads as text, not raw JSON", live !== "" && !live.includes('{"'), live.slice(0, 200));
  check("the tree marks the task whose details are open", await page.ev(`${$(`${TASKS} .node-main[aria-pressed=true]`)}?.textContent.includes("Style the menu")`));
  await shot("1-run");
  await openPanel(page, "list");
  check("the list shows the same tasks with who does them, and the same one marked", await page.waitFor(`${$$("#panel-list tbody tr")}.length === 2 && ${$("#panel-list tr[data-selected]")}?.textContent.includes("Style the menu")`));
  await page.key("Escape");
  check("Escape closes the details", await page.waitFor(`!${there(".ui-side")} && !${there("#panel-list tr[data-selected]")}`));
  await page.key("k", { ctrl: true });
  must("Ctrl+K opens the finder", await page.waitFor(there("dialog.ui-finder[open]")));
  await page.type($(".ui-finder-box input"), "write menu");
  await page.waitFor(`${$$(".ui-finder [role=option]")}.length === 1`);
  await page.key("Enter");
  check("the finder opens a task by a few letters of its name", (await sideIs("Write the menu page")) && (await page.ev(`!${there("dialog[open]")}`)));
  await page.click($(".ui-side-head .ui-close"));
  await openPanel(page, "overview");
  check("Overview says that nothing waits for the user", await page.waitFor(`!${there("#panel-overview .fixes")} && ${$("#panel-overview .standing p")}?.textContent === "2 of 2 tasks done"`));
  await shot("1-overview");

  // The tasks list what the agent did, step by step, and never what was in the files it read.
  await openSteps("t-menu");
  const did = await page.ev(`${$$('#panel-tasks [data-task="t-menu"] .steps > li')}.map((line) => line.textContent.trim())`);
  check("each step the agent took is there, in order", did.length === 4 && did[1].includes("I will look at the home page first.") && did[2].includes("Read") && did[2].includes("index.html") && did[2].includes("2 lines") && did[3].includes("Write") && did[3].includes("+<h1>Menu</h1>"), JSON.stringify(did));
  check("what was in a file the agent read is kept nowhere", !JSON.stringify(await newestRun()).includes("PRIVATE LINE"));
  await shot("1-steps");
  await openPanel(page, "tree");

  // What the project is stays in its setup, and what the agents learned in the shared notes.
  const setup = (await page.invoke("project_setup", { project })).setup;
  check("the answers are kept for the project", setup?.about === "A site for a lemonade stand." && setup.keepOut.join() === "private/**" && setup.untilDone && !setup.askEveryTime, JSON.stringify(setup));
  check("the box for the next task is under the tree", await page.ev(`${$("#task-box")}.getBoundingClientRect().top >= ${$(".panels")}.getBoundingClientRect().bottom - 1 && ${$("#task-box")}.getBoundingClientRect().bottom <= window.innerHeight`));
  check("the project's menu names its pages, with the tasks counted", await page.ev(`${$$(".ui-nav [data-to]")}.map((item) => item.dataset.to).join() === "overview,workflow,tasks,history,files,programs,knowledge,usage,agents,accounts,settings" && ${$(".ui-nav [data-to=tasks] small")}.textContent === "2/2"`));
  check("the run went through plan, do and check", await page.ev(`${$$("#run-flow .run-steps > span")}.map((step) => step.dataset.state).join() === "done,done,done" && ${$("#run-flow b")}.title === "2 of 2 done"`));
  await page.click($("#see-files"));
  check("a finished run leads to the files it changed", await page.waitFor(`${$("#panel-files")}?.hidden === false && ${$(".ui-nav [data-to=files]")}.getAttribute("aria-current") === "page" && ${$$("#git-files li")}.map((file) => file.dataset.file).join() === "menu.html,style.css"`));
  await openPanel(page, "notes");
  check("a note an agent left is there for the others", await page.waitFor(`${$("#shared-notes .note")}?.textContent.includes("Pages are plain HTML without a build step.") && ${$("#shared-notes .note")}.textContent.includes("Write the menu page")`));
  await shot("1-notes");
  await openPanel(page, "tree");

  await page.click($("#run-undo"));
  must("undoing asks first", await page.waitFor(`!!${YES}`));
  await page.click(YES);
  for (let i = 0; i < 60 && fileText("menu.html") !== null; i++) await page.sleep(150);
  const leftover = git("status", "--porcelain").trim();
  check("Undo puts the project back", fileText("menu.html") === null && fileText("style.css") === null && leftover === "", leftover);
  check("and says so", await told(page, "Files put back"), await toasts(page));

  // 2. A workflow drawn in the editor: build, review that asks for changes, fix.
  const side = async (index) => {
    await page.click(`${$$(".toolbar .ui-choice input")}[${index}]`);
    await page.waitFor(`${$$(".toolbar .ui-choice input")}[${index}].checked`);
  };
  await openPage(page, "agents");
  await side(2);
  await page.click($("#new-workflow"));
  must("the workflow editor opens", await page.waitFor(`${$$(".node[data-step]")}.length === 7`));
  const instruct = async (index, words) => {
    await page.click(`${$$(".node[data-step]")}[${index}].querySelector(".node-main")`);
    must(`step ${index + 1} opens beside the drawing`, await page.waitFor(`${$$(".node[data-step]")}[${index}].hasAttribute("data-selected") && ${there(".ui-side textarea[name=instruction]")}`));
    await page.type(theSide("textarea[name=instruction]"), words);
  };
  await instruct(1, "E2E-BUILD Write about.html.");
  await instruct(2, "E2E-STRICT-REVIEW Check the about page has a heading.");
  await instruct(5, "E2E-FIX Apply the review.");
  await page.key("Escape");
  await pickItem(page, $("#workflow-menu"), "rename");
  must("the workflow can be named", await page.waitFor(there("#rename-workflow input[name=name]")));
  await page.type($("#rename-workflow input[name=name]"), "Build, check, fix");
  await page.key("Enter");
  check("workflow can run, and is not saved yet", await page.waitFor(`${$("#workflow-state")}.textContent === "Ready to runNot saved"`), await page.ev(`${$("#workflow-state")}.textContent`));
  await shot("2-editor");
  await page.click($("#save-workflow"));
  check("workflow saved", (await told(page, "Build, check, fix saved")) && (await page.waitFor(`${$("#workflow-state")}.textContent === "Ready to run"`)), await toasts(page));
  const workflows = await page.invoke("list_workflows", { project });
  must("workflow stored", workflows.length === 1 && workflows[0].name === "Build, check, fix");

  await backToProject();
  await withOptions(() => page.type($(".run-options select[name=plan]"), workflows[0].id));
  await start("Write an about page.");
  const flow = await follow("completed");
  check("workflow run completed through the fix route", flow.at(-1)?.tasks.join() === "Build=completed,Review=completed,Apply the review=completed", JSON.stringify(flow.at(-1)?.tasks));
  check("fix step's work is in the project", fileText("about.html") === "<h1>About</h1>\n");
  const root = await page.ev(`${$("#panel-tree .node[data-kind=orchestrator] .node-title")}?.textContent ?? ""`);
  check("a workflow run's top box is the workflow, not the Orchestrator", root === "Build, check, fix", root);
  await page.click(`${unusual("Workflow: Build, check, fix")}.querySelector("button")`);
  check("its X gives the next run back to the Orchestrator", await page.waitFor(`!${unusual("Workflow: ")}`));
  await page.click(inTree("Review"));
  must("the review's details open", await sideIs("Review"));
  const verdict = await page.ev(`${$(".ui-side")}.textContent`);
  check("the details show the review's verdict and findings", verdict.includes("Needs changes") && verdict.includes("No heading."));
  check("the details name the step a task waits for, not its id", verdict.includes("Build") && !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(verdict));
  await openPanel(page, "activity");
  const activity = await page.ev(`${$$("#panel-activity .activity li")}.map((line) => line.textContent).join(" | ")`);
  check("activity names steps, not ids", activity.includes("Review: Done") && !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(activity), activity.slice(-300));
  await openPanel(page, "tasks");
  check("every task is under its own state, and counted", await page.waitFor(`${$$("#panel-tasks .task[data-phase=passed]")}.length === 3 && !${there("#panel-tasks .task[data-phase=failed]")} && ${$("#panel-tasks .phases [data-phase=passed] b")}?.textContent === "3" && ${$("#run-flow b")}.title === "3 of 3 done"`));
  const first = $("#panel-tasks .task-line button");
  await page.click(first);
  check("a task picked among the tasks opens its details", await sideIs(await page.ev(`${first}.textContent`)));
  await openPanel(page, "tree");
  await shot("2-workflow");

  // 3. Questions about the project: the answer appears while it is written; a suggested task goes to the box.
  await openPage(page, "chat");
  must("the page for questions opens", await page.waitFor(there("#chat-text")));
  check("the project is picked beside the title, and whether files may be read in the box", await page.ev(`${there(".ui-page-head select[name=project]")} && ${there(".chat-box .ui-switch input")}`));
  check("the box stays at the bottom of the page", await page.ev(`(() => { const box = ${$(".chat-box")}.getBoundingClientRect(); const page = ${$(".ui-main")}.getBoundingClientRect(); return box.bottom <= page.bottom && page.bottom - box.bottom < 40; })()`));
  await page.type($("#chat-text"), "When does the stand open?");
  await page.ev(`${$("#chat-text")}.focus(); 1`);
  await page.key("Enter", { shift: true });
  await page.sleep(300);
  check("Shift+Enter makes a new line and does not send", await page.ev(`${$$(".chat-list li")}.length === 0`));
  // The page itself notes every text the answer shows: looking now and then from here can miss the
  // half-written ones, which stay for less than a second.
  await page.ev(`(() => {
    window.written = [];
    window.gaps = 0;
    window.watch = new MutationObserver(() => {
      const text = ${$(".chat-list li[data-writing] .ui-prose")}?.textContent;
      if (text && window.written.at(-1) !== text) window.written.push(text);
      if (${there(".chat-list li")} && !${there(".chat-list li[data-role=assistant]")}) window.gaps++;
    });
    window.watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    return 1;
  })()`);
  await page.key("Enter");
  check("Enter sends the question", await page.waitFor(there(".chat-list li[data-role=user]"), 10_000));
  check("answer finished", await page.waitFor(`${$$(".chat-list li")}.length === 2 && !${there(".chat-list li[data-writing]")}`, 15_000));
  const written = await page.ev(`(window.watch.disconnect(), window.written)`);
  check("answer streams while written", written.some((words) => words.startsWith("The stand") && words !== CHAT.reply && CHAT.reply.startsWith(words)), JSON.stringify(written));
  const reply = await page.ev(`${$$(".chat-list li[data-role=assistant] .ui-prose")}.at(-1)?.textContent.trim()`);
  check("full answer shown", reply === CHAT.reply, reply);
  check("the answer is never gone between being written and being saved", (await page.ev(`window.gaps`)) === 0);
  // Each CLI keeps its own model. Questions about no project are for the Chat program.
  const [chatCli, chatModel] = [$("#chat select[name=cli]"), $("#chat select[name=model]")];
  check("one list holds the three CLIs", await page.ev(`[...${chatCli}.options].map((option) => option.value).join() === "claude_code,codex_cli,antigravity"`));
  await page.waitFor(`${chatModel}.options.length > 1`);
  await page.type(chatModel, "haiku");
  await page.type(chatCli, "codex_cli");
  check("another CLI starts with its own model", await page.waitFor(`${chatModel}.value === "auto"`));
  await page.type(chatCli, "claude_code");
  check("the first one still has the model picked for it", await page.waitFor(`${chatModel}.value === "haiku"`));
  await page.type(chatModel, "auto");
  await page.button("Open Chat", $(".ui-page-head"));
  for (let i = 0; i < 50 && !existsSync(chatRecord); i++) await page.sleep(100);
  check("Open Chat starts the Chat program", existsSync(chatRecord) && (await toasts(page)) === "", await toasts(page));
  await shot("3-ask");
  // AI accounts: the CLI's usage. Settings: updates.
  await openPage(page, "accounts");
  check("the CLI's percentages show without a click", await page.waitFor(`${$$(".cli[data-provider=claude_code] .ui-meters b")}.map((used) => used.textContent).join() === "45%,12%"`, 20_000));
  await shot("3-usage");
  await openPage(page, "settings");
  check("Settings shows the installed version", await page.waitFor(`${$(".ui-main")}.textContent.includes(${quote(`AI Workspace ${VERSION}`)})`));
  const auto = `${$$(".ui-main .ui-switch")}.find((line) => line.textContent.includes("Update AI Workspace automatically")).querySelector("input")`;
  check("updates are automatic at first", (await page.invoke("auto_update")) === true && (await page.ev(`${auto}.checked`)));
  await page.click(auto);
  await page.sleep(300);
  check("turning them off is kept", (await page.invoke("auto_update")) === false);
  await shot("3-settings");
  await openPage(page, "chat");
  must("the project's questions come back", await page.waitFor(`${$$(".chat-list li")}.length === 2 && ${there(".suggestion button")}`));
  await page.click($(".suggestion button"));
  check("suggested task lands in the box", await page.waitFor(`${$("#requirement")}?.value === ${quote(CHAT.suggestedTask)}`));
  await shot("3-suggested");
  await openPanel(page, "tree");

  // 4. Pause now undoes the working task; Resume finishes it.
  await start("SLOW-RUN: write slow.txt.");
  must("slow task started", await page.waitFor(there(`${TASKS}[data-status=running]`), 20_000));
  for (let i = 0; i < 40 && fileText("slow.txt") === null; i++) await page.sleep(100);
  check("the task changed a file before the pause", fileText("slow.txt") === "slow\n");
  await openPanel(page, "tasks");
  check("while an agent works, its steps are open and end with the tool at work", await page.waitFor(`(() => { const [read, now, ...more] = ${$$('#panel-tasks [data-task="slow"] .steps > li:not([data-kind=mark])')}; return more.length === 0 && read.textContent.includes("Read") && read.textContent.includes("1 line") && now.dataset.kind === "working" && now.textContent.includes("Edit") && now.textContent.includes("slow.txt"); })()`, 8_000), await page.ev(`${$('#panel-tasks [data-task="slow"]')}?.textContent ?? ""`));
  await page.ev(`document.documentElement.dataset.theme = "dark"; 1`);
  await page.sleep(300);
  await shot("4-working-dark");
  await page.ev(`document.documentElement.dataset.theme = "light"; 1`);
  check("the Orchestrator's planning is listed too", await page.ev(`${$("#panel-tasks [data-plan]")}?.textContent.includes("What it did (1)") ?? false`));
  await openPanel(page, "tree");
  await pickItem(page, $("#run-pause"), "pauseNow");
  check("run paused", (await runIs("paused", 20_000)) && (await page.waitFor(there("#run-resume"))));
  check("the paused task's change was undone", fileText("slow.txt") === null);
  const waiting = await page.ev(`${$(TASKS)}?.dataset.status`);
  check("the task waits to run again", ["ready", "interrupted", "pending"].includes(waiting), waiting);
  await page.click($("#run-resume"));
  check("resumed run completed", (await follow("completed", 40_000)).at(-1)?.run === "completed");
  check("the task ran again and kept its work", fileText("slow.txt") === "slow\n");

  check("no errors in the window", page.errors.length === 0, page.errors.join(" | "));

  // 4b. Two tasks that do not wait for each other work side by side, each in its own worktree.
  await start("PARALLEL-RUN: write one.txt and two.txt.");
  let together = false;
  let apart = false;
  for (let i = 0; i < 300 && !together; i++) {
    together = (await page.ev(`${$$(`${TASKS}[data-status=running]`)}.length`)) === 2;
    if (together) apart = fileText("one.txt") === null && fileText("two.txt") === null;
    else await page.sleep(100);
  }
  check("both tasks work at the same time", together);
  check("their work stays out of the project until it is checked", apart);
  const parallel = await follow("completed", 40_000);
  check("side-by-side run completed", parallel.at(-1)?.run === "completed", JSON.stringify(parallel.at(-1)));
  check("both tasks' work is in the project", fileText("one.txt") === "one\n" && fileText("two.txt") === "two\n");
  const listed = git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length ?? 0;
  const worktrees = join(temp, "data", "worktrees");
  const strays = existsSync(worktrees) ? readdirSync(worktrees).length : 0;
  check("every worktree was removed", listed === 1 && strays === 0, `${listed} listed, ${strays} folders`);

  // 4c. Tasks that fail: each says why, in the window's language; nothing of theirs stays; Retry runs only them.
  await start("FAIL-RUN: write some files.");
  const failed = await follow("failed", 60_000);
  must("the run with failing tasks ends as failed", failed.at(-1)?.run === "failed", JSON.stringify(failed.at(-1)));
  check("over the tree stands why, and how many failed", await page.waitFor(`${$("#run-why")}?.textContent.includes("client.html") && ${$("#run-flow")}.textContent.includes("4 failed")`), await page.ev(`(${$("#run-why")}?.textContent ?? "") + " / " + (${$("#run-flow")}?.textContent ?? "")`));
  await openPanel(page, "tasks");
  const rows = await readTasks();
  const says = (id, phase, kind, ...words) => rows[id]?.phase === phase && rows[id].kind === kind && words.every((word) => rows[id].text.includes(word));
  check("Tasks: the one that worked passed", says("f-good", "passed", null), JSON.stringify(rows["f-good"]));
  check("Tasks: a missing file is named as a failed check", says("f-check", "failed", "check", "client.html"), JSON.stringify(rows["f-check"]));
  check("Tasks: a change outside the allowed paths is named, with the file", says("f-paths", "failed", "paths", "outside.txt"), JSON.stringify(rows["f-paths"]));
  check("Tasks: a CLI that stops shows its code and its own words", says("f-exit", "failed", "cli", "3", "the disk is full"), JSON.stringify(rows["f-exit"]));
  check("Tasks: a refused review shows what the reviewer wants", says("f-review", "failed", "review", "The draft has no title.", "Add a title."), JSON.stringify(rows["f-review"]));
  check("Tasks: the one after a failed one did not start and names that task, not its id", says("f-after", "stopped", null, "Write the client page") && !rows["f-after"].text.includes("f-check"), JSON.stringify(rows["f-after"]));
  check("every try is listed: two for easy work, three for medium", rows["f-check"]?.attempts === 2 && rows["f-review"]?.attempts === 3, `${rows["f-check"]?.attempts}, ${rows["f-review"]?.attempts}`);
  await shot("2-failed");
  await page.click($('#panel-tasks [data-task="f-review"] .task-line button'));
  check("the details of a failed task show the reason too, and what to do about it", await page.waitFor(`${theSide(".ui-note[data-tone=danger]")}?.textContent.includes("Add a title.") && ${theSide(".fix-how")}.textContent.includes("Read what the reviewer found")`));
  await openPanel(page, "overview");
  check("Overview lists what went wrong, each with what to do, and leaves out the task that only waited", await page.waitFor(`${$$("#panel-overview .fixes > li")}.length === 4 && ${$$("#panel-overview .fixes > li")}.every((fix) => /What to do: .{20}/.test(fix.textContent)) && ${$(".ui-nav [data-to=overview] .ui-count")}.textContent === "4"`), await page.ev(`${$("#panel-overview .fixes")}?.textContent ?? ""`));
  await shot("2-overview-failed");
  const left = git("status", "--porcelain").trim();
  check("only the good task's file stayed in the project", fileText("good.txt") === "good\n" && ["client.html", "outside.txt", "inside.txt", "exit.txt", "draft.html", "after.txt"].every((name) => fileText(name) === null), left);
  await inLanguage("th");
  await openPanel(page, "tree");
  await page.waitFor(there("#run-why"));
  await openPanel(page, "tasks");
  await page.waitFor(`${$$("#panel-tasks .task[data-task]")}.length === 6`);
  const thai = await page.ev(`${$$("#panel-tasks :is(.task-reason b, .task-reason p, .attempts p, .task-says)")}.map((line) => line.textContent)`);
  check("in Thai, every reason is in Thai", thai.length >= 14 && thai.every((words) => /[\u0E00-\u0E7F]/.test(words)), thai.filter((words) => !/[\u0E00-\u0E7F]/.test(words)).join(" | ") || String(thai.length));
  await shot("2-failed-th");
  await inLanguage("en");
  // The causes are gone now. Retry runs what did not finish and leaves the good task alone.
  writeFileSync(join(bin, "noah-fake-scenario.json"), JSON.stringify(scenario(true)));
  must("Retry is offered", await page.waitFor(`${$("#run-retry")}?.textContent === "Retry failed tasks"`));
  await page.click($("#run-retry"));
  const retried = await follow("completed", 60_000);
  check("after Retry the run completes", retried.at(-1)?.run === "completed", JSON.stringify(retried.at(-1)));
  check("the files of the failed tasks are there now", ["client.html", "inside.txt", "exit.txt", "draft.html", "after.txt"].every((name) => fileText(name) !== null) && fileText("outside.txt") === null);
  const tried = Object.fromEntries((await newestRun()).tasks.map((item) => [item.taskId, item]));
  check("the task that had worked was not run again", !retried.some((state) => state.tasks.some((item) => item.startsWith("Write good.txt=") && item !== "Write good.txt=completed")) && tried["f-good"]?.attempt === 1, String(tried["f-good"]?.attempt));
  check("no failure is left in the window", await page.ev(`!${there("#run-why")} && !${there("#panel-tasks .task[data-phase=failed]")} && !${there(".ui-nav [data-to=overview] .ui-count")}`));

  // 4d. Commands are allowed for the run, but no agent has the tool: the window warns before the run,
  // a task that needs a command stops at once, and both say what to turn on.
  const agentRow = (id) => $(`.agents li[data-id="${id}"]`);
  const openAgent = async (id) => {
    await page.click(`${agentRow(id)}.querySelector(".agent")`);
    must(`the settings of ${id} open`, await page.waitFor(`${agentRow(id)}.hasAttribute("data-open") && ${there(".ui-side #save-agent")}`));
  };
  const saveAgent = async () => {
    await page.click($("#save-agent"));
    must("the agent is saved, and its settings close", await page.waitFor(`!${there(".ui-side")}`));
  };
  const agent = async (id) => (await page.invoke("list_agents", {})).find((one) => one.id === id);
  const setTool = async (on) => {
    await openAgent("development");
    await page.click(theSide("input[name=shell]"));
    await saveAgent();
    must(`Run commands is ${on ? "on" : "off"} for one agent`, (await agent("development")).tools.includes("shell") === on);
  };
  check("no warning while commands are off", await page.ev(`!${there("#commands-idle")}`));
  await withOptions(() => page.click($(".run-options .ui-switch input")));
  check("allowing commands that no agent can run brings up a warning", await page.waitFor(`${$("#commands-idle")}?.textContent.includes("No agent on the chosen teams can run commands") && !!${unusual("Let agents run commands")}`));
  await shot("2-commands-warning");
  await start("COMMANDS-RUN: measure it.");
  const stopped = await follow("failed");
  must("the run stops at the task that needs a command", stopped.at(-1)?.run === "failed", JSON.stringify(stopped.at(-1)));
  await openPanel(page, "tasks");
  const bench = (await readTasks())["c-bench"];
  check("the task says that commands are missing and where to turn them on", bench?.kind === "commands" && bench.text.includes("in AI team"), JSON.stringify(bench));
  check("no attempt was used on it", bench?.attempts === 0 && !stopped.some((state) => state.tasks.includes("Run the benchmark=running")), JSON.stringify(bench));
  await page.type($("#requirement"), "Keep these words.");
  await page.click($("#commands-idle button"));
  check("the warning's button leads to the agents and says how", await page.waitFor(`${there("#allow-commands")} && ${$(".ui-note")}.textContent.includes("tick “Run commands”")`));
  await setTool(true);
  await backToProject();
  check("the words typed before are still there", await page.waitFor(`${$("#requirement")}?.value === "Keep these words."`));
  check("the warning is gone once an agent can run commands", await page.waitFor(`!!${unusual("Let agents run commands")} && !${there("#commands-idle")}`));
  await page.type($("#requirement"), "");
  await page.click($("#run-retry"));
  const measured = await follow("completed");
  check("Retry gives the task to the agent that can run commands", measured.at(-1)?.run === "completed" && fileText("bench.md") === "100 passes\n" && (await newestRun()).tasks[0].assignedAgentId === "development", JSON.stringify(measured.at(-1)));
  await openSteps("c-bench");
  const command = $('#panel-tasks [data-task="c-bench"] .steps [data-tool=Shell]');
  check("a command shows what it was for, what ran and what came out", await page.waitFor(`${command}?.querySelector(".step-about").textContent === "Run the benchmark" && [...${command}.querySelectorAll("pre")].map((box) => box.textContent).join("|") === "npm run bench|100 passes\\nno failures"`));
  await shot("2-command-step");
  // Back to how it was, for the checks that follow.
  await page.click(`${unusual("Let agents run commands")}.querySelector("button")`);
  check("its X turns commands off for the next run", await page.waitFor(`!${unusual("Let agents run commands")}`));
  await inLanguage("th");
  await openSteps("c-bench");
  check("the steps are in Thai", await page.waitFor(`${command}?.querySelector("strong").textContent === "รันคำสั่ง"`));
  await shot("2-command-step-th");
  await inLanguage("en");
  await openPanel(page, "tree");
  await openPage(page, "agents");
  await setTool(false);
  await backToProject();

  // 5. The program is killed while a task is working, then opened again.
  await start("CRASH-RUN: write crash.txt.");
  for (let i = 0; i < 100 && fileText("crash.txt") === null; i++) await page.sleep(100);
  must("the task changed a file before the program was killed", fileText("crash.txt") === "crash\n");
  page.close();
  close();
  await launch();
  await openProject();
  must("the cut-off run reopened", await page.waitFor(`${$("#run h2")}?.title.includes("CRASH-RUN")`, 20_000));
  check("the cut-off run waits, paused", await runIs("paused"));
  check("its half-done change was undone", fileText("crash.txt") === null);
  const recovered = git("for-each-ref", "--format=%(refname)", "refs/noah/recovered/").trim();
  check("what was found is kept in Git", recovered !== "" && git("show", `${recovered.split("\n")[0]}:crash.txt`) === "crash\n", recovered);
  await page.click($("#run-resume"));
  check("resumed after the crash and completed", (await follow("completed", 40_000)).at(-1)?.run === "completed" && fileText("crash.txt") === "crash\n");

  // 6. Everything else came back too. Newest first: the workflow run was the second one started.
  const RUNS = 7;
  await openPanel(page, "runs");
  await page.waitFor(`${$$("#panel-runs .runs li")}.length === ${RUNS}`);
  const runs = await page.ev(`${$$("#panel-runs .runs .status")}.map((state) => state.dataset.status)`);
  check("every run is listed as finished", runs.length === RUNS && runs.every((value) => value === "completed"), runs.join());
  await page.click(`${$$("#panel-runs .runs li button")}[${RUNS - 2}]`);
  check("opening a run shows its tree", await page.waitFor(`${$("#panel-tree")}?.hidden === false && ${$("#run h2")}.title === "Write an about page." && ${$$(TASKS)}.length === 3`));
  await page.click($("#ask-ai"));
  check("the questions come back beside the project", await page.waitFor(`${$$(".ui-side .chat-list li")}.length === 2`));
  await page.key("Escape");
  check("Escape closes them", await page.waitFor(`!${there(".ui-side")}`));
  await withOptions(async () => check("workflow comes back", await page.ev(`[...${$(".run-options select[name=plan]")}.options].some((option) => option.textContent === "Workflow: Build, check, fix")`)));
  check("no errors after reopening", page.errors.length === 0, page.errors.join(" | "));

  // 6b. AI accounts: a second account for Claude Code, and a backup order.
  await openPage(page, "accounts");
  const card = $(".cli[data-provider=claude_code]");
  const accounts = `[...(${card}?.querySelectorAll(".accounts input") ?? [])]`;
  const more = `${card}.querySelector("footer [popovertarget]")`;
  must("an account that is alone needs no list", await page.waitFor(`!!${card} && ${accounts}.length === 0`, 20_000));
  await page.button("Add an account", card);
  check("a second account is added and chosen", await page.waitFor(`${accounts}.length === 2 && ${accounts}[1].checked`));
  const accountRoot = join(temp, "data", "accounts", "claude_code");
  const added = existsSync(accountRoot) ? readdirSync(accountRoot) : [];
  check("the account has a login folder of its own", added.length === 1, added.join());
  await page.click(`${accounts}[0]`);
  must("the normal login can be chosen again", await page.waitFor(`${accounts}[0]?.checked`), await toasts(page));
  await page.click(more);
  check("the normal login cannot be removed", await page.waitFor(`${there(".ui-popover[data-open] [data-item=sign-in]")} && !${there(".ui-popover[data-open] [data-item=remove]")}`));
  await page.key("Escape");
  await page.click(`${accounts}[1]`);
  must("the added account is chosen", await page.waitFor(`${accounts}[1]?.checked`));
  await pickItem(page, more, "remove");
  must("removing asks first", await page.waitFor(`${$("dialog[open]")}?.textContent.includes("Nothing happens to the account itself")`));
  await page.click(YES);
  check("the account and its login folder are removed", (await page.waitFor(`!!${card} && ${accounts}.length === 0`)) && readdirSync(accountRoot).length === 0);
  await page.button("Add Codex");
  const order = `${$$("#backup-order li")}.length`;
  check("a CLI that stands in is kept at once", await page.waitFor(`${order} === 1 && window.__TAURI_INTERNALS__.invoke("get_backup_order").then((kept) => JSON.stringify(kept) === ${quote(JSON.stringify([{ providerId: "codex_cli", modelId: "auto" }]))})`), JSON.stringify(await page.invoke("get_backup_order")));
  await shot("4-accounts");
  check("no errors on the accounts", page.errors.length === 0, page.errors.join(" | "));

  // 6c. Project memory, kept per project.
  await backToProject();
  await openPanel(page, "memory");
  must("memory editor shown", await page.waitFor(there("#project-memory")));
  await page.type($("#project-memory"), "Prices are in baht.");
  await openPanel(page, "tree");
  await openPanel(page, "memory");
  check("unsaved notes survive a look at another page", await page.ev(`${$("#project-memory")}.value === "Prices are in baht."`));
  await page.click($(".memory [type=submit]"));
  check("project memory saved", await told(page, "Project memory saved"), await toasts(page));
  await shot("5-memory");

  // 6d. Git: only the chosen file is committed, in the name Git knows, and nothing else of the project moves.
  git("config", "user.name", "Lemon Owner");
  git("config", "user.email", "owner@example.invalid");
  writeFileSync(join(project, "index.html"), "<h1>Lemon Stand</h1>\n<p>Fresh lemonade every day.</p>\n");
  const untouched = git("status", "--porcelain").split("\n").filter((line) => line && !line.includes("index.html")).join("\n");
  await openPanel(page, "files");
  const file = $('#git-files li[data-file="index.html"]');
  must("the page lists what changed", await page.waitFor(`!!${file}`));
  await page.click(`${file}.querySelector("button")`);
  check("a file shows how it changed", await page.waitFor(`${$("#git-change [data-sign=add]")}?.textContent.includes("every day") && ${$("#git-change [data-sign=remove]")}?.textContent.includes("every weekend")`));
  await page.type($("#commit-message"), "docs: open every day");
  const commitButton = $("#git-commit [type=submit]");
  check("every file is chosen at first", await page.ev(`!${commitButton}.disabled && ${$("#git-all")}.checked`));
  await page.click($("#git-all"));
  check("a commit needs a file", await page.waitFor(`${commitButton}.disabled && ${$$("#git-files input:checked")}.length === 0`));
  await page.click(`${file}.querySelector("input")`);
  await page.waitFor(`!${commitButton}.disabled`);
  await shot("5-git");
  await page.click(commitButton);
  check("the commit is said", await told(page, "Committed in lemon-stand. Files: 1"), await toasts(page));
  const commit = git("log", "-1", "--format=%an|%s", "--name-only").trim().split(/\n+/);
  check("only the chosen file is in it, in the user's own name", commit.join() === "Lemon Owner|docs: open every day,index.html", commit.join());
  check("the other changes are still there, unchosen", git("status", "--porcelain").trim() === untouched.trim());

  // 6e. My PCs: nothing is connected or shared until Cast connects them.
  await openPage(page, "pcs");
  check("the page says that Cast is needed", await page.waitFor(`${there("#pcs[data-cast=missing]")} && !${there("#pcs-mine")}`));
  const pcs = await page.invoke("pcs");
  check("nothing is connected or shared before that", pcs.cast === "missing" && pcs.linked.length === 0 && (await page.invoke("shared_projects")).length === 0, JSON.stringify(pcs));
  await shot("5-pcs");

  // 6f. The agents: rows like a list of staff, one opened beside it, several picked and changed together.
  const agents = $$(".agents li[data-id]");
  const chosen = `${$$(".agents li[data-chosen]")}.map((row) => row.dataset.id)`;
  const bar = $(".ui-several");
  await openPage(page, "agents");
  check("the page of the AI team has three sides, and every agent under the Orchestrator", await page.waitFor(`${$$(".toolbar .ui-choice input")}.length === 3 && ${agents}.length === 15 && ${there("#open-lead")}`));
  check("no agent is called easy, medium or hard", await page.ev(`${agents}.every((row) => !/\\b(Easy|Medium|Hard)\\b/.test(row.textContent))`));
  await shot("6-agents");
  const spot = await page.ev(`(() => { const rows = ${agents}.slice(0, 4).map((row) => row.getBoundingClientRect()); return { x0: rows[0].left + 40, y0: rows[0].top + 4, x1: rows[0].right - 60, y1: rows[3].bottom - 10 }; })()`);
  const picked = await page.ev(`${agents}.slice(0, 4).map((row) => row.dataset.id)`);
  await page.drag(spot.x0, spot.y0, spot.x1, spot.y1);
  check("a box dragged over the rows picks exactly those it touches", await page.waitFor(`${chosen}.join() === ${quote(picked.join())} && !!${bar}`), await page.ev(`${chosen}.join()`));
  check("dragging did not open an agent", await page.ev(`!${there(".ui-side")}`));
  // The picked agents are edited together: only the changed fields are written.
  await page.click($("#edit-chosen"));
  must("one editor opens for all that are picked", await page.waitFor(`${theSide("h2")}?.textContent.includes("${picked.length}")`));
  await page.type(theSide("select[name=shell]"), "on");
  await page.type(theSide("input[name=minutes]"), "45");
  await page.click($("#save-chosen"));
  check("saving reports every picked agent", await told(page, `Saved ${picked.length} agents`), await toasts(page));
  {
    const now = await page.invoke("list_agents", {});
    const mine = now.filter((one) => picked.includes(one.id));
    check("each picked agent got Run commands and the new time limit, and kept its own name and role", mine.length === picked.length && mine.every((one) => one.tools.includes("shell") && one.timeoutMs === 45 * 60_000 && one.name !== "" && one.specialty !== ""));
    check("agents that were not picked did not change", now.filter((one) => !picked.includes(one.id)).every((one) => !one.tools.includes("shell") && one.timeoutMs !== 45 * 60_000));
  }
  const off = `${$$(".agents li[data-id][data-off]")}.length`;
  await page.waitFor(`!!${bar}`);
  await page.button("Switch off", bar);
  check("Switch off switches every picked agent off", (await page.waitFor(`${off} === ${picked.length}`)) && (await page.invoke("list_agents", {})).filter((one) => !one.enabled).length === picked.length);
  await page.button("Switch on", bar);
  check("Switch on switches them back", await page.waitFor(`${off} === 0`));
  await pickItem(page, $("#add-to-team"), "e2e-web");
  const webTeam = async () => (await page.invoke("list_teams", {})).find((team) => team.id === "e2e-web").levels.flatMap((level) => level.agentIds);
  check("Add to team puts all picked agents in the team", (await told(page, "to Web")) && picked.every((id, _, all) => all.length === 4 && id !== "") && (await webTeam()).filter((id) => picked.includes(id)).length === picked.length, await toasts(page));
  await page.key("Escape");
  check("Escape lets go of the picked agents", await page.waitFor(`${chosen}.length === 0 && !${bar}`));
  const press = (id, ctrlKey = false) => page.ev(`${agentRow(id)}.querySelector(".agent").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: ${ctrlKey} })); 1`);
  await press(picked[0], true);
  check("Ctrl+click picks an agent and does not open it", await page.waitFor(`${chosen}.join() === ${quote(picked[0])} && !${there(".ui-side")}`));
  await press(picked[1]);
  check("with one picked, a click on another picks that too", await page.waitFor(`${chosen}.length === 2 && !${there(".ui-side")}`));
  {
    const edge = await page.ev(`(() => { const box = ${$(".ui-main")}.getBoundingClientRect(); return [box.left + 8, box.top + 500]; })()`);
    await page.drag(...edge, ...edge);
    check("a click on empty ground lets go of them all", await page.waitFor(`${chosen}.length === 0`));
  }
  // An agent can use whatever CLI and model the Orchestrator has.
  await openAgent("planning");
  await page.type(theSide("select[name=cli]"), "orchestrator");
  check("following hides the agent's own model and says what is used now", await page.waitFor(`!${there(".ui-side select[name=model]")} && ${$(".ui-side")}.textContent.includes("Now Claude Code")`));
  await shot("6-follow");
  await saveAgent();
  check("the row says that it follows the Orchestrator", (await page.waitFor(`${agentRow("planning")}.textContent.includes("Same as the Orchestrator")`)) && (await agent("planning")).followOrchestrator === true);
  await openAgent("planning");
  await page.type(theSide("select[name=cli]"), "claude_code");
  await saveAgent();
  check("picking a CLI again ends it", await page.waitFor(`!${agentRow("planning")}.textContent.includes("Same as the Orchestrator")`));
  // What was typed is not lost without a word.
  const role = theSide("input[name=role]");
  await openAgent("planning");
  check("a role is picked from a list or typed", await page.ev(`${role}.list.options.length >= 50`));
  await page.type(role, "zz-my-own-role");
  await page.key("Escape");
  must("leaving what is not saved asks first", await page.waitFor(`!!${YES}`));
  await page.key("Escape");
  check("Escape there goes back to what was typed", (await page.waitFor(`!${there("dialog[open]")}`)) && (await page.ev(`${role}.value === "zz-my-own-role"`)));
  await saveAgent();
  check("a role of one's own is kept", (await agent("planning")).specialty === "zz-my-own-role");
  await openAgent("planning");
  await page.type(role, "Not this");
  await page.key("Escape");
  await page.waitFor(`!!${YES}`);
  await page.click(YES);
  check("leaving without saving changes nothing", (await page.waitFor(`!${there(".ui-side")}`)) && (await agent("planning")).specialty === "zz-my-own-role");
  await openAgent("development");
  check("the settings of an agent name what it can do once, and drop effort, memory and levels", await page.ev(`(() => { const names = ${$$(".ui-side :is(label, legend)")}.map((name) => name.textContent); return ${there(".ui-side textarea[name=skill]")} && ${there(".ui-side select[name=model]")} && !names.some((name) => ["Specialty", "Description", "Goal", "Reasoning effort", "Level"].includes(name)); })()`));
  await page.click(theSide(".named [popovertarget]"));
  check("many icons are there to pick from", await page.waitFor(`${$$(".icons button")}.length >= 200`));
  const rocket = await page.ev(`${$(".icons button[title=rocket] path")}.getAttribute("d")`);
  await page.click($(".icons button[title=rocket]"));
  await saveAgent();
  check("the agent keeps the icon it was given", await page.waitFor(`[...${agentRow("development")}.querySelectorAll("svg path")].some((path) => path.getAttribute("d") === ${JSON.stringify(rocket)})`));
  check("a shipped agent has its own icon from the start", (await page.invoke("list_agents", {})).filter((one) => one.builtIn && one.icon !== "").length >= 15);
  check("there is no Leader agent", (await agent("leader")) === undefined);
  await page.click(`${agentRow("development")}.querySelector(".ui-switch input")`);
  check("the switch in its row takes an agent off work", (await page.waitFor(`${agentRow("development")}.hasAttribute("data-off")`)) && (await agent("development")).enabled === false);
  await page.click(`${agentRow("development")}.querySelector(".ui-switch input")`);
  check("and brings it back", (await page.waitFor(`!${agentRow("development")}.hasAttribute("data-off")`)) && (await agent("development")).enabled === true);
  // Search, filter, sort and group.
  const search = $(".toolbar input[type=search]");
  await page.type(search, "zzzz-nothing");
  check("a search with no match says so", await page.waitFor(`${agents}.length === 0 && ${there(".ui-empty")}`));
  await page.type(search, "");
  check("emptying the search brings every agent back", await page.waitFor(`${agents}.length === 15`));
  await page.click($("#agents-more"));
  must("the view can be changed", await page.waitFor(there(".run-options select[name=sort]")));
  await page.type($(".run-options select[name=sort]"), "name-desc");
  check("sorting Z–A puts the last name first", await page.waitFor(`(() => { const names = ${$$(".agents li[data-id] .agent-who b")}.map((name) => name.textContent); return names.length === 15 && names.every((name, at) => at === 0 || names[at - 1].localeCompare(name) >= 0); })()`));
  await page.type($(".run-options select[name=group]"), "cli");
  check("grouping shows headings with counts", await page.waitFor(`${$$(".ui-section h2 small")}.reduce((sum, count) => sum + Number(count.textContent), 0) === 15`));
  await page.click(`${$$(".run-options .ui-choice:first-child input")}[2]`);
  check("the filter for those switched off finds none, and counts what is not as usual", await page.waitFor(`${agents}.length === 0 && ${$("#agents-more .ui-count")}?.textContent === "3"`));
  await page.button("Back to the usual", $(".run-options"));
  check("one press puts the view back", await page.waitFor(`${agents}.length === 15 && !${there("#agents-more .ui-count")}`));
  await page.key("Escape");
  // The Orchestrator is over the list: it cannot be deleted, switched off or picked, and only its CLI, model and limits change.
  check("the Orchestrator has no switch and cannot be picked", await page.ev(`!${there("[data-lead] .ui-switch")} && !${there("[data-lead] .ui-pick")}`));
  await page.click($("#open-lead"));
  check("its settings have no Delete, no role and no switch", await page.waitFor(`${there(".ui-side #save-agent")} && !${there("#delete-agent")} && !${role} && !${there(".ui-side .ui-switch")}`));
  await page.type(theSide("select[name=cli]"), "codex_cli");
  await saveAgent();
  check("the Orchestrator's CLI is saved", (await page.invoke("get_orchestrator", {})).providerId === "codex_cli");
  // Scrolling while dragging keeps what was picked above: the box grows with the list.
  {
    const [base] = await page.invoke("list_agents", {});
    for (let i = 0; i < 30; i += 1) await page.invoke("save_agent", { agent: { ...base, id: `scroll-${i}`, name: `Scroll ${String(i).padStart(2, "0")}`, builtIn: false }, create: true });
    await reload();
    await openPage(page, "agents");
    const main = $(".ui-main");
    must("the long list scrolls", await page.waitFor(`${agents}.length >= 45 && ${main}.scrollHeight > ${main}.clientHeight + 200`));
    const from = await page.ev(`(() => { const row = ${agents}[0].getBoundingClientRect(); return [row.left + 40, row.top + 4, row.left + 300, ${main}.getBoundingClientRect().bottom - 12]; })()`);
    // The pointer rests at the bottom edge: the list scrolls by itself while the box keeps growing.
    await page.drag(...from, async () => {
      await page.waitFor(`${main}.scrollTop > 300`, 8_000);
      await page.sleep(300);
    });
    const held = await page.ev(`(() => { const rows = ${agents}; const top = ${main}.getBoundingClientRect().top; const on = (row) => row.hasAttribute("data-chosen"); return { scrolled: ${main}.scrollTop, first: on(rows[0]), picked: rows.filter(on).length, above: rows.filter((row) => on(row) && row.getBoundingClientRect().bottom < top).length }; })()`);
    check("what the box already held above stays picked after the list scrolled", held.scrolled > 300 && held.first && held.above >= 3 && held.picked > held.above, JSON.stringify(held));
    await page.key("Escape");
    for (let i = 0; i < 30; i += 1) await page.invoke("delete_agent", { id: `scroll-${i}` });
    await reload();
    await openPage(page, "agents");
    must("the extra agents are gone again", await page.waitFor(`${agents}.length === 15`));
  }

  // 6g. Usage: what a CLI used in a terminal is counted from its log, and nothing it wrote is shown.
  await openPage(page, "tokens");
  check("the Usage page counts the answer in the log of Claude Code", await page.waitFor(`/^1[.,]25\\d?k$|^1,250$/i.test(${$(".ui-main > .ui-page > .ui-stats dd")}?.textContent ?? "") && ${$(".ui-main")}.textContent.includes("claude-e2e")`, 20_000), await page.ev(`${$(".ui-stats")}?.textContent ?? ${$(".ui-main")}.textContent`));
  check("the Usage page names the folder and shows no words of the answer", await page.ev(`${$$(".ui-main th span")}.some((name) => name.textContent === "shop") && !document.body.textContent.includes("kept to itself")`));
  check("the Usage page shows how much of the account's limits is used", await page.waitFor(`${$$(".quotas > li")}.length === 1 && ${there(".quotas .limits")}`, 20_000));
  await shot("6-usage");
  await goHome();
  await openProject();
  await openPanel(page, "usage");
  check("a project says what its own work used", await page.waitFor(`${there("#panel-usage .work-usage tbody tr")} || ${there("#panel-usage .ui-empty")}`));
  await shot("6-usage-project");
  await page.button("Usage of every CLI");
  await page.waitFor(there("#back-to-project"));
  await backToProject();
  check("another page leads back to the project's page that was open", await page.waitFor(`${$(".ui-nav [data-to=usage]")}.getAttribute("aria-current") === "page"`));

  // 6h. Teams: one of the user's own can be made, saved, switched off and deleted.
  await openPage(page, "agents");
  await side(1);
  const teamRow = (id) => $(`.agents li[data-team="${id}"]`);
  check("no team ships with AI Workspace", !(await page.invoke("list_teams", {})).some((team) => team.builtIn));
  // At a display scale of 125% a fraction of a pixel must not cut anything off.
  {
    const wide = [];
    const look = async (name, width) => {
      await page.sleep(150);
      const over = await page.ev(`Math.max(${$(".ui-main")}.scrollWidth - ${$(".ui-main")}.clientWidth, document.documentElement.scrollWidth - window.innerWidth)`);
      if (over > 0) wide.push(`${name}@${width}:${over}`);
    };
    for (const width of [700, 866, 1024, 1280]) {
      await page.size(width, 600, 1.25);
      for (const [index, name] of ["agents", "teams", "workflows"].entries()) {
        await openPage(page, "agents");
        await side(index);
        await look(name, width);
      }
      for (const name of ["accounts", "tokens", "pcs", "settings", "workspace"]) {
        await openPage(page, name);
        await look(name, width);
      }
    }
    check("no page is wider than its window at a 125% display scale", wide.length === 0, wide.join());
    await openPage(page, "agents");
    await side(1);
    await page.size(1500, 480);
    await page.click(`${teamRow("e2e-crew")}.querySelector(".agent")`);
    await page.waitFor(`${$$(".ui-side .members li")}.length === 15`);
    check("the end of a long team can be reached in a low window", await page.ev(`(() => { const add = ${$$(".ui-side .levels > button")}.at(-1); add.scrollIntoView({ block: "nearest" }); const box = add.getBoundingClientRect(); return box.top >= 0 && box.bottom <= ${theSide(".ui-side-foot")}.getBoundingClientRect().top + 1; })()`));
    await page.key("Escape");
    await page.size(1500, 940);
  }
  await page.click($("#new-team"));
  must("the team editor opens", await page.waitFor(there(".ui-side #save-team")));
  await page.type(theSide("input[name=name]"), "Planners");
  await page.type(theSide("textarea[name=description]"), "Plans and checks.");
  // Levels are the user's own: rename the first one, add a second, put an agent on each.
  await page.type(theSide("input[name=level-0]"), "Drafting");
  const addAgent = async (level) => {
    await page.click(`${$$(".ui-side .level")}[${level}].querySelector("[popovertarget]")`);
    await page.waitFor(there(".add-agents .picks input"));
    await page.click($(".add-agents .picks input"));
    await page.key("Escape");
    must(`an agent is on level ${level + 1}`, await page.waitFor(`!${there(".add-agents")} && ${$$(".ui-side .level")}[${level}].querySelectorAll(".members li").length === 1`));
  };
  await addAgent(0);
  await page.button("Add a level", $(".ui-side"));
  must("a second level appears", await page.waitFor(`${$$(".ui-side .level")}.length === 2`));
  await addAgent(1);
  check("a new team counts its agents", await page.ev(`${theSide("h3")}.textContent === "Agents: 2"`));
  await page.click(theSide(".named [popovertarget]"));
  await page.waitFor(there(".icons button[title=rocket]"));
  await page.click($(".icons button[title=rocket]"));
  await shot("6-team");
  await page.click($("#save-team"));
  check("the team is saved", (await told(page, "Planners saved")) && (await page.waitFor(`!!${teamRow("planners")} && !${there(".ui-side")}`)), await toasts(page));
  const planners = async () => (await page.invoke("list_teams", {})).find((team) => team.id === "planners");
  const kept = await planners();
  check("the team keeps its agents, description and icon", kept?.levels.length === 2 && kept.levels[0].name === "Drafting" && kept.levels.every((level) => level.agentIds.length === 1) && kept.description === "Plans and checks." && kept.icon === "rocket" && kept.enabled === true, JSON.stringify(kept));
  check("an agent's level follows its place in the team: the last level of a two-level team is Hard", (await agent(kept?.levels[1]?.agentIds[0]))?.group === "hard");
  await page.click(`${teamRow("planners")}.querySelector(".ui-switch input")`);
  check("a team can be switched off", (await page.waitFor(`${teamRow("planners")}.hasAttribute("data-off")`)) && (await planners()).enabled === false);
  await page.click(`${teamRow("planners")}.querySelector(".agent")`);
  await page.waitFor(there("#delete-team"));
  await page.click($("#delete-team"));
  await page.waitFor(`!!${YES}`);
  await page.click(YES);
  check("the team can be deleted", (await told(page, "Planners deleted")) && (await planners()) === undefined, await toasts(page));
  check("project memory kept", (await page.invoke("get_project_memory", { project })) === "Prices are in baht.");
  check("no errors on the AI team's page", page.errors.length === 0, page.errors.join(" | "));

  // 7. Backup, export and restore, through Windows' own file dialogs.
  if (process.platform === "win32") {
    const copies = join(temp, "copies");
    mkdirSync(copies);
    /** Clicks a button that opens a file dialog, and fills the dialog in with `path`. */
    const throughDialog = async (button, path) => {
      const filler = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(import.meta.dirname, "file-dialog.ps1"), "-ProcessId", String(app.pid), "-Path", path], { stdio: ["ignore", "pipe", "ignore"] });
      let answer = "";
      filler.stdout.on("data", (chunk) => (answer += chunk));
      const done = new Promise((resolve) => filler.on("exit", resolve));
      await page.click(button);
      await done;
      return answer.trim();
    };
    await openPage(page, "settings");
    must("the data can be backed up", await page.waitFor(there("#data-backup")));
    const backup = join(copies, "noah-backup.sqlite");
    check("backup dialog filled", (await throughDialog($("#data-backup"), backup)) === "filled");
    check("backup saved where chosen", (await told(page, "Backup saved")) && existsSync(backup), await toasts(page));

    // Change something after the backup, so the restore has something to undo.
    const [mine] = await page.invoke("list_workflows", { project });
    await page.invoke("delete_workflow", { project, id: mine.id });

    const exported = join(copies, "noah-export.json");
    check("export dialog filled", (await throughDialog($("#data-export"), exported)) === "filled");
    check("export says where it is", await told(page, "Exported: "), await toasts(page));
    const data = existsSync(exported) ? JSON.parse(readFileSync(exported, "utf8")) : null;
    check("export holds the runs, chat and settings as JSON",
      data?.format === "noah-export" && data.tables.sessions.length === RUNS && data.tables.chat_messages.length === 2 && data.tables.workflows.length === 0,
      data ? `${data.tables.sessions.length} runs` : "no file");

    check("restore dialog filled", (await throughDialog($("#data-restore"), backup)) === "filled");
    const facts = `${$$("dialog[open] .facts > div")}.map((fact) => fact.textContent)`;
    check("restore asks first and says what the backup holds", await page.waitFor(`${facts}.includes("Runs${RUNS}") && ${facts}.includes("Workflows1")`), await page.ev(`${facts}.join(" | ")`));
    await page.ev(`window.beforeReload = true; 1`);
    await page.click(YES);
    must("window reloaded after the restore", await page.waitFor(`!window.beforeReload && ${READY}`, 30_000));
    const back = await page.invoke("list_workflows", { project });
    check("restore brought back the deleted workflow", back.length === 1 && back[0].id === mine.id);
    check("the replaced data was kept in backups/", readdirSync(join(temp, "data", "backups")).some((name) => name.startsWith("noah-before-restore-")));
    check("no errors in backup and restore", page.errors.length === 0, page.errors.join(" | "));

    // Import agents and teams from a CSV file: a bad file changes nothing, a good one replaces everything.
    await openPage(page, "agents");
    const importFrom = async (path) => {
      await pickItem(page, $("#agents-menu"), "import");
      must("the import asks first", await page.waitFor(`!!${YES}`));
      return throughDialog(YES, path);
    };
    const bad = join(copies, "bad-agents.csv");
    writeFileSync(bad, "name,team\nA,B\n");
    check("bad file dialog filled", (await importFrom(bad)) === "filled");
    check("a file without the right columns is refused", await told(page, "must start with the columns"), await toasts(page));
    check("the refused file changed nothing", (await page.invoke("list_agents", {})).length === 15);
    const good = join(copies, "agents.csv");
    writeFileSync(good, '\uFEFFrole,team,skills\r\nDesigner,Design,"You are a designer. Your specialist knowledge and working skills include: Figma, ""color"", type. Stay within your expertise."\r\nWriter,Words,"Line one,\nline two"\r\nEditor,Words,Edits text\r\n');
    check("good file dialog filled", (await importFrom(good)) === "filled");
    check("the import reports what it made", await told(page, "Imported 3 agents and 2 teams"), await toasts(page));
    const imported = await page.invoke("list_agents", {});
    const importedTeams = await page.invoke("list_teams", {});
    check("every old agent is gone; only the file's agents are there", imported.map((one) => one.id).sort().join() === "designer,editor,writer", imported.map((one) => one.id).join());
    const designer = imported.find((one) => one.id === "designer");
    check("the prompt and the short skill come from the file", designer?.systemPrompt.startsWith("You are a designer.") && designer.description === 'Figma, "color", type' && imported.find((one) => one.id === "writer")?.systemPrompt === "Line one,\nline two");
    check("teams come from the team column, replace every old team and each team holds its own agents",
      importedTeams.map((team) => team.id).join() === "design,words" && importedTeams[1].levels[0].agentIds.join() === "writer,editor", JSON.stringify(importedTeams.map((team) => team.id)));
    check("the page shows the new agents", await page.waitFor(`${agents}.length === 3`));
  }

  // 8. Home: projects can be sorted, picked by Ctrl+click or a box, and taken off the list without touching their folders.
  {
    const projects = $$(".projects > li");
    const names = `${$$(".project-open > span:last-child > b")}.map((name) => name.textContent).join()`;
    const second = join(temp, "alpha-site");
    mkdirSync(second);
    await page.invoke("add_project", { path: second });
    await reload();
    must("Home lists both projects", await page.waitFor(`${projects}.length === 2`));
    await page.type($(".toolbar select[name=sort]"), "name");
    check("projects sort by name A–Z", await page.waitFor(`${names} === "alpha-site,lemon-stand"`), await page.ev(names));
    await page.type($(".toolbar select[name=sort]"), "name-desc");
    check("projects sort by name Z–A", await page.waitFor(`${names} === "lemon-stand,alpha-site"`), await page.ev(names));
    // Grid or list, remembered.
    const views = $$(".toolbar .ui-actions button");
    const view = (name) => page.waitFor(`${$(".projects")}.dataset.view === ${quote(name)} && ${views}.map((button) => button.getAttribute("aria-pressed")).join() === ${quote(name === "grid" ? "true,false" : "false,true")}`);
    check("projects show as a grid first", await view("grid"));
    await page.click(`${views}[1]`);
    check("the list view is chosen and remembered", (await view("list")) && (await page.ev(`localStorage.getItem("noah.homeView") === "list"`)));
    const clear = `${projects}.every((item) => { const at = item.querySelector("[data-own-click] [popovertarget]").getBoundingClientRect(); return [...item.querySelectorAll(".project-open > span:last-child > *")].every((part) => { const box = part.getBoundingClientRect(); return at.left >= box.right || at.right <= box.left || at.top >= box.bottom || at.bottom <= box.top; }); })`;
    const inList = await page.ev(clear);
    await page.click(`${views}[0]`);
    await view("grid");
    check("a project's button never covers its text, in either view", inList && (await page.ev(clear)));
    const pick = () => page.ev(`${projectRow("alpha-site")}.querySelector(".project-open").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })); 1`);
    await pick();
    check("Ctrl+click picks a project without opening it", await page.waitFor(`${$$(".projects [data-chosen]")}.length === 1 && ${there(".ui-several")}`));
    await page.click($("#remove-picked"));
    check("a project taken off the list leaves Home and its folder stays", (await page.waitFor(`${projects}.length === 1`)) && existsSync(second) && (await told(page, "Took alpha-site off the list")), await toasts(page));
    check("one project needs no search or sorting", await page.ev(`!${there(".toolbar")}`));
    await page.click($(".ui-toast-do"));
    check("Undo puts it back", await page.waitFor(`${projects}.length === 2`));
    await pick();
    await page.click($("#remove-picked"));
    must("only one project is left", await page.waitFor(`${projects}.length === 1`));
    await openProject();
    await page.click($("#all-projects"));
    check("the menu of a project leads back to all of them", await page.waitFor(`${there(".projects")} && !${there("#project-switch")}`));
    // Rename: the folder keeps its name, Home and the project's menu use the new one; an empty name goes back.
    const menu = (name) => `${projectRow(name)}.querySelector("[data-own-click] [popovertarget]")`;
    const rename = async (name, key) => {
      await pickItem(page, menu("lemon-stand"), "rename");
      const field = $("#rename-project input[name=name]");
      await page.waitFor(`!!${field}`);
      await page.type(field, name);
      await page.key(key);
      await page.waitFor(`!${there("dialog[open]")}`);
    };
    await rename("Lemonade", "Enter");
    check("a project can be renamed", await page.waitFor(`${names} === "Lemonade"`));
    await page.click(`${projectRow("lemon-stand")}.querySelector(".project-open")`);
    check("its menu shows the new name and the folder is untouched", (await page.waitFor(`${$("#project-switch span")}?.textContent === "Lemonade"`)) && existsSync(project));
    await page.click($("#all-projects"));
    await page.waitFor(there(".projects"));
    await rename("", "Enter");
    check("an empty name shows the folder's name again", await page.waitFor(`${names} === "lemon-stand"`));
    await rename("Not this", "Escape");
    await page.sleep(300);
    check("Escape leaves the name as it was", (await page.ev(names)) === "lemon-stand");
    // From a project's own menu: off the list, or to the Recycle Bin, which asks first.
    const dropped = join(temp, "x-site");
    const binned = join(temp, "bin-site");
    for (const path of [dropped, binned]) {
      mkdirSync(path);
      await page.invoke("add_project", { path });
    }
    await reload();
    await page.waitFor(`${projects}.length === 3`);
    await pickItem(page, menu("x-site"), "remove");
    check("a project's menu takes it off the list and leaves its folder", (await page.waitFor(`${projects}.length === 2`)) && existsSync(dropped));
    await pickItem(page, menu("bin-site"), "trash");
    must("the Recycle Bin asks first", await page.waitFor(`!!${YES}`));
    check("nothing is moved before the answer", existsSync(binned));
    await page.click(YES);
    check("the folder goes to the Recycle Bin and off the list", (await page.waitFor(`${projects}.length === 1`)) && !existsSync(binned) && (await told(page, "Moved bin-site to the Recycle Bin")), await toasts(page));
    check("no errors on Home", page.errors.length === 0, page.errors.join(" | "));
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
