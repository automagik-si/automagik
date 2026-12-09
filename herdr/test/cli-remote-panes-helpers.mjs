// Shared helpers and scratch scenes for the linked-machine pane command suites (cli-remote-panes*.test.mjs):
// fake-hc's linked machine "vm" (a scratch home; its terminals are "vm/tN"), with the Atlas and Hedge bots.
// Every scene is its own scratch root (scratchRoot), so the suites share no folder, file or socket.
import { inProcessCommand } from "./in-process-command.mjs";
import { startFakeCore } from "./fake-core.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { attachPath, readAttach } from "../mods/am-sidebar/attach.js";
import { CLAUDE_PERSON_SETTINGS } from "../mods/am-sidebar/models.js";
import { approveProject } from "../mods/am-sidebar/approved.js";
import { emptyPlan, PLAN_FILE, planText } from "../mods/am-sidebar/accountsPlanRecord.js";
import { loginsPath } from "../mods/am-sidebar/logins.js";
import { main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { readJsonLines } from "./log-lines.mjs";
import { scratchProject, scratchRoot } from "./scratch-project.mjs";
import { chosenHomeWords } from "../mods/am-sidebar/agentHome.js";
import { envWords } from "../mods/am-sidebar/logins.js";

export const CLI = new URL("../mods/am-sidebar/bin/automagik-herdr.mjs", import.meta.url).pathname;

export const FAKE_HC = new URL("./fake-hc.mjs", import.meta.url).pathname;
const FAKE_APP = new URL("./fake-herdr-app.mjs", import.meta.url).pathname;
const FAKE_PGREP = new URL("./fake-pgrep.mjs", import.meta.url).pathname;
export const CORE = "core-of-vm";
export const ATLAS = "b-atlasaaaaa", HEDGE = "b-hedgeaaaaa";
export const KEEP = ["sh", "-c", "\"$@\"; exec \"${SHELL:-sh}\" -i", "sh", "hermes", "--tui"];
export const exe = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); };

/** The warning a start on a machine with no `hc kill` shim prints (#955). */
const NO_KILL_SHIM = /^\S.* runs on vm without the hc kill shim \(#955\): /;

export function scene(t, { terminals = [], tui = true, caller = false, accounts = false, isGit = true } = {}) {
  const root = scratchRoot(t, "hb-panes-");
  const bin = join(root, "bin"), home = join(root, "home"), app = join(root, "app"), vm = join(root, "vm"), vmBin = join(root, "vm-bin");
  for (const d of [bin, home, app, vm, vmBin]) mkdirSync(d, { recursive: true });
  exe(join(bin, "hc"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  // Never the real window: a herdr-app that fails, first on PATH.
  exe(join(bin, "herdr-app"), "#!/bin/sh\necho \"no window in tests\" >&2\nexit 1\n");
  // On vm: hermes and claude are installed (what `command -v` finds there), and uname is Linux.
  exe(join(vmBin, "hermes"), "#!/bin/sh\nexit 0\n");
  exe(join(vmBin, "claude"), "#!/bin/sh\nexit 0\n");
  exe(join(vmBin, "uname"), "#!/bin/sh\necho Linux\n");
  // A shell's children there (pgrep -P through hc exec): never the host's processes.
  exe(join(vmBin, "pgrep"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_PGREP}" "$@"\n`);
  // The owner's override, as programs.json holds it: Atlas runs the TUI.
  if (tui) writeFileSync(join(app, "programs.json"), JSON.stringify({ programs: { hermes: { run: ["hermes", "--tui"] } } }));
  const look = { character: "star", colour: "blue" };
  const project = scratchProject(vm, "atlas", {
    isGit,
    bots: { version: 1, categories: [], bots: [
      { id: ATLAS, name: "Atlas", kind: "main", look, role: "incident agent", instructions: "", agent: "hermes" },
      { id: HEDGE, name: "Hedge", kind: "member", look, role: "r", instructions: "", agent: "claude" },
    ] },
  });
  const statePath = join(root, "hc.json"), logPath = join(root, "hc.log");
  const scratchAccounts = (dir, appHome) => ({
    HERDR_APP_HOME: appHome, AM_HOME: join(dir, "am"), CODEX_HOME: join(dir, "codex"),
    CLAUDE_CONFIG_DIR: join(dir, "claude-2"), HERDR_APP_BIN: "/bin/false",
    XDG_STATE_HOME: join(dir, "state"), AUTOMAGIK_HERDR_TEST_ROOTS: root,
    AUTOMAGIK_HERDR_CORE_SOCKET: join(dir, "no-core.sock"),
  });
  const holding = accounts ? { env: scratchAccounts(vm, join(vm, ".config/herdr-app")) } : {};
  writeFileSync(statePath, JSON.stringify({ next: 100, noStatus: ["hermes"], terminals: terminals.map((x) => ({ cwd: project, ...x })),
    machines: [{ name: "vm", id: CORE, state: "connected", uname: "Linux x86_64", home: vm, path: vmBin, ...holding }] }));
  writeFileSync(logPath, "");
  const appState = join(root, "herdr-app.json"), appLog = join(root, "herdr-app.log");
  const env = { ...process.env, XDG_DATA_HOME: "", PATH: `${bin}:${process.env.PATH}`, HOME: home, HERDR_APP_HOME: app, HC_FAKE_STATE: statePath, HC_FAKE_LOG: logPath,
    HERDR_APP_FAKE_STATE: appState, HERDR_APP_FAKE_LOG: appLog,
    AUTOMAGIK_HERDR_RESTART_STABLE_MS: "300", AUTOMAGIK_HERDR_RESTART_WAIT_MS: "4000", AUTOMAGIK_HERDR_TAB_WAIT_MS: "300",
    GIT_CEILING_DIRECTORIES: root, ...(accounts ? scratchAccounts(home, app) : {}) };
  if (caller) {
    const state = JSON.parse(readFileSync(statePath));
    state.terminals.push({ address: "t1", state: "live", created_ms: 1, cwd: home, labels: {},
      foreground: { argv: ["codex", "--no-daemon"] }, status: { state: "working", app: "codex" } });
    writeFileSync(statePath, JSON.stringify(state));
  }
  const core = startFakeCore(t, { ...env, AUTOMAGIK_HERDR_TEST_ROOTS: root });
  Object.assign(env, { ...core.env });
  Object.assign(env, { HC_SOCKET: "", HC_SESSION: "" });
  // Ordinary linked launches have no requesting HC parent. Dedicated caller tests
  // include a real fixture terminal, rather than inheriting the test runner's identity.
  env.HC_TERMINAL_ID = caller ? "t1" : "";
  if (caller) Object.assign(env, { HC_SOCKET: core.env.AUTOMAGIK_HERDR_CORE_SOCKET, HC_FAKE_TWO_CORE: "1" });
  const cli = (args, more = {}) => {
    core.control({ ...env, ...more });
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { ...env, ...more }, encoding: "utf8" });
    return cliResult(r.status, r.stdout, r.stderr);
  };
  const dispatch = async (args) => {
    core.control(env);
    const { code, stdout, stderr } = await inProcessCommand(() => main(args), { cwd: root, env });
    return cliResult(code, stdout, stderr);
  };
  function cliResult(code, out, err) {
    // #955: vm in this scene has no automagik-herdr on its pane PATH, so a start of any agent but
    // dsh-tui adds the "no hc kill shim there" warning. json() leaves that one line out, so each
    // test still counts the warnings it is about; raw() is the answer as printed (the shim's own tests).
    const raw = () => JSON.parse(out);
    const json = () => {
      const out = raw();
      return Array.isArray(out?.warnings) ? { ...out, warnings: out.warnings.filter((w) => !NO_KILL_SHIM.test(w)) } : out;
    };
    return { code, out, err, json, raw };
  }
  const on = ["--machine", "vm", "--project", project];
  const calls = () => readJsonLines(logPath);
  const hcState = () => JSON.parse(readFileSync(statePath, "utf8"));
  const setState = (fn) => { const s = hcState(); fn(s); writeFileSync(statePath, JSON.stringify(s)); };
  const rows = () => (existsSync(attachPath(app)) ? readAttach(readFileSync(attachPath(app), "utf8")).rows : []);
  // A window that shows `spaces` (herdr-app ls); any other herdr-app call fails.
  const windowShows = (spaces) => {
    writeFileSync(join(root, "window.json"), JSON.stringify({ spaces }));
    exe(join(bin, "herdr-app"), `#!/bin/sh\n[ "$1" = ls ] && exec cat "${join(root, "window.json")}"\nexit 1\n`);
  };
  // fake-herdr-app.mjs as the window, from `state` (its space.new, tab.close and `place`).
  const fakeWindow = (state) => {
    writeFileSync(appState, JSON.stringify(state));
    writeFileSync(appLog, "");
    exe(join(bin, "herdr-app"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_APP}" "$@"\n`);
  };
  const appCalls = () => readJsonLines(appLog);
  const windowNow = () => JSON.parse(readFileSync(appState, "utf8"));
  const approve = () => approveProject({ project,
    env: { HOME: vm, XDG_DATA_HOME: "" }, approvedBy: "tester" });
  return { root, project, app, home, env, cli, dispatch, on, calls, hcState, setState, rows,
    windowShows, fakeWindow, appCalls, windowNow, approve, core };
}

// The Atlas pane as lab/t8 is: live, under the keep wrapper, no status reported.
export const atlasPane = (extra = {}) => ({ address: "vm/t8", name: null, state: "live", created_ms: 1700000000008, parent: null, labels: {},
  foreground: { argv: KEEP, name: "sh" }, status: null, ...extra });
export const keysSent = (calls) => calls.filter((c) => ["send", "keys", "interrupt"].includes(c[0]));

// #1558: a Claude launch's person-feature settings are pinned by person-features.test.mjs; the
// words compared here are the rest of the launch (never another --settings, such as agy's file).
const withoutPerson = (words) => {
  const i = words.indexOf("--settings");
  return i < 0 || words[i + 1] !== CLAUDE_PERSON_SETTINGS ? words : [...words.slice(0, i), ...words.slice(i + 2)];
};
export const agentPart = (argv) => withoutPerson(argv[0] === "/usr/bin/env" ? argv.slice(argv.findIndex((w, i) => i > 0 && !/^[A-Z_]+=/.test(w))) : argv);
/** The pack's briefing entry and script in an app home on vm, as an install there puts them. */
export const packAt = (dir) => {
  for (const f of ["automagik-herdr/briefing.mjs", "mods/am-sidebar/briefing.mjs"]) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), "// stand-in\n");
  }
  const runner = join(dir, "mods/am-sidebar/bin/run.sh");
  mkdirSync(dirname(runner), { recursive: true });
  // A managed-login scene may already have installed its Accounts launcher.
  if (!existsSync(runner)) exe(runner, "#!/bin/sh\nexit 0\n");
};
export const vmApp = (s) => join(s.root, "vm/.config/herdr-app");
export function writeLaunchPlan(s, core = CORE) {
  const at = "2026-11-20T00:00:00.000Z";
  const plan = emptyPlan(at);
  plan.rev = 1;
  plan.names[core] = "vm";
  plan.claude.members[core] = { home: vmApp(s), since: at };
  writeFileSync(join(s.app, PLAN_FILE), planText(plan), { mode: 0o600 });
}
export function writeLinkedLogin(s, { use = "2", dir = join(s.root, "vm/claude-2"), app = vmApp(s) } = {}) {
  mkdirSync(dir, { recursive: true });
  packAt(app);
  writeFileSync(loginsPath(app), JSON.stringify({ use, logins: [{ id: use === "default" ? "2" : use, dir }] }), { mode: 0o600 });
  return dir;
}

export const loginAssignments = (words) => words.filter((w) => /^CLAUDE_CONFIG_DIR(?:=|$)/.test(w));
export const briefedIn = (dir) => (existsSync(join(dir, "automagik-herdr/briefings")) ? readdirSync(join(dir, "automagik-herdr/briefings")) : []);
export const hookOf = (s) => JSON.parse(readFileSync(join(s.project, ".claude/settings.local.json"), "utf8")).hooks.UserPromptSubmit[0].hooks[0].command;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function launchClock(s, marker, before, after) {
  const clock = join(s.root, "launch-clock.mjs");
  writeFileSync(clock, `import { existsSync } from "node:fs";
if (process.argv[1] === ${JSON.stringify(CLI)}) {
  const deadline = Number(process.env.AUTOMAGIK_HERDR_DEADLINE);
  Date.now = () => deadline - (existsSync(${JSON.stringify(marker)}) ? ${after} : ${before});
}
`);
  return { AUTOMAGIK_HERDR_DEADLINE: String(Date.now() + 30_000),
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${clock}`].filter(Boolean).join(" ") };
}

/** Atlas on Antigravity, with the agent installed on vm and a linked project roster. */
export function agyScene(t, { appHome = true } = {}) {
  const s = scene(t);
  exe(join(s.root, "vm-bin", "agy"), "#!/bin/sh\nexit 0\n");
  const path = join(s.project, ".herdr", "bots.json");
  const file = JSON.parse(readFileSync(path, "utf8"));
  file.bots.find((b) => b.id === ATLAS).agent = "antigravity";
  file.bots.find((b) => b.id === ATLAS).agyPermissions = { allow: ["command(npm publish)"], deny: [] };
  writeFileSync(path, JSON.stringify(file));
  if (appHome) mkdirSync(vmApp(s), { recursive: true });
  return s;
}

/** The 0600 permission file a linked Antigravity seat reads, under vm's own app home. */
export const agySeatFile = (s) => join(vmApp(s), "automagik-herdr", "agy-settings", `${ATLAS}-seat.json`);

/** An automagik-herdr on vm's pane PATH with the shim beside it, as an install there has. */
export function shimOnVm(s) {
  const pack = join(s.root, "vm-shim-pack");
  for (const d of ["bin", "hc-kill"]) mkdirSync(join(pack, d), { recursive: true });
  exe(join(pack, "bin", "automagik-herdr"), "#!/bin/sh\nexit 0\n");
  exe(join(pack, "hc-kill", "hc"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(pack, "hcGuard.mjs"), "// remote guard\n");
  symlinkSync(join(pack, "bin", "automagik-herdr"), join(s.root, "vm-bin", "automagik-herdr"));
  return join(pack, "hc-kill");
}

export function seedCallerLedger(s, rows = []) {
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(attachPath(s.app), rows.map((row) => JSON.stringify(row) + "\n").join(""), { mode: 0o600 });
}
export function linkedRow(s, extra = {}) {
  return { v: 1, event: "attach", bot: ATLAS, project: s.project, terminal: "t8", core: CORE,
    created_ms: 1700000000008, machine: "vm", at: "2026-11-18T00:00:00.000Z", by: "attach", ...extra };
}

export function nativeRestart(t, { status = null, label = ATLAS, confirmed = true, caller = "absent" } = {}) {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: label }, status })] });
  s.env.HC_FAKE_TWO_CORE = "1";
  const app = vmApp(s), bin = join(s.root, "vm-bin");
  seedCallerLedger({ app }, confirmed ? [linkedRow(s, { machine: null })] : []);
  if (caller === "empty") seedCallerLedger(s);
  if (caller === "bound") seedCallerLedger(s, [linkedRow(s)]);
  writeFileSync(join(app, "programs.json"), JSON.stringify({ programs: { hermes: { run: ["hermes", "--tui"] } } }));
  exe(join(bin, "hc"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  exe(join(bin, "herdr-app"), "#!/bin/sh\nexit 1\n");
  const holdingCli = new URL("./fake-holding-cli.mjs", import.meta.url).pathname;
  exe(join(bin, "automagik-herdr"), `#!/bin/sh\nexec "${process.execPath}" "${holdingCli}" "$@"\n`);
  s.setState((state) => { state.machines[0].env = { HOLDING_CLI: CLI, HOLDING_APP: app }; });
  return { ...s, targetLedger: attachPath(app), targetRows: () => readAttach(readFileSync(attachPath(app), "utf8")).rows };
}

export function linkedBytes(s) {
  return [attachPath(s.app), join(s.project, ".herdr/bots.json")].map((p) => existsSync(p) ? readFileSync(p, "utf8") : null);
}
export function noLaunchOrKill(s, from = 0) {
  assert.deepEqual(s.calls().slice(from).filter((c) => ["run", "kill", "send", "keys", "label"].includes(c[0])), []);
}

const CHOSEN_LAUNCH = "0f0e0d0c-0b0a-4908-8706-050403020100";
export const chosenArgv = (agent = "claude", home = "/srv/am-scene/homes/b") => ["/usr/bin/env", ...envWords(["PATH=/bin"], chosenHomeWords(agent, home, CHOSEN_LAUNCH)), agent];
