import { runClock } from "./hc-run-clock.mjs";
// CI only: starts socket servers.
import { inProcessCommand } from "./in-process-command.mjs";
import { startFakeCore } from "./fake-core.mjs";
// automagik-herdr's pane commands on a linked machine (automagik#206 part b): start, attach,
// detach, restart and whois with --machine, against fake-hc's linked machine "vm" (a scratch
// home; its terminals are "vm/tN"). Shaped on the Atlas bot on lab: a Hermes pane under hc's
// keep wrapper, reporting no status. The ledger rows keep the bare terminal, `machine` and that
// machine's core id (bots.attach-ledger@1); whois keeps its shape (bots.whois-json@1). No call
// ever sends a pane keys. The real hc and window are never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { attachLine, attachPath, attachRow, closingRow, foldAttach, heldIn, readAttach } from "../mods/am-sidebar/attach.js";
import { GUARD_DIR, KILL_GUARD_DIR } from "../mods/am-sidebar/workers.js";
import { AGY_FIXED_DENY, CLAUDE_PERSON_SETTINGS, briefingFileOf } from "../mods/am-sidebar/models.js";
import { amPartHookCommand, botOfBriefingFile, briefingFilePath, WORKER_LINE } from "../mods/am-sidebar/briefingText.mjs";
import { approveProject, recordFileOf } from "../mods/am-sidebar/approved.js";
import { emptyPlan, PLAN_FILE, planText } from "../mods/am-sidebar/accountsPlanRecord.js";
import { WRITE_SINCE } from "../mods/am-sidebar/accountsFleet.js";
import { loginsPath } from "../mods/am-sidebar/logins.js";
import { DEADLINE_CALL_MS, DEADLINE_MARGIN_MS, DEADLINE_PLACE_MS, main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { menuError } from "../mods/am-sidebar/menuCopy.js";
import { readJsonLines } from "./log-lines.mjs";
import { scratchProject, scratchRoot } from "./scratch-project.mjs";
import { HOST_PROGRAMS, pathWithout } from "./system-path.mjs";
import { chosenHomeWords } from "../mods/am-sidebar/agentHome.js";
import { envWords } from "../mods/am-sidebar/logins.js";
import { signedRelease } from "../../am/test/signed-release.mjs";

const CLI = new URL("../mods/am-sidebar/bin/automagik-herdr.mjs", import.meta.url).pathname;
const ACCOUNTS_WRITE = new URL("../mods/am-sidebar/accountsWrite.js", import.meta.url).href;
const FAKE_HC = new URL("./fake-hc.mjs", import.meta.url).pathname;
const FAKE_APP = new URL("./fake-herdr-app.mjs", import.meta.url).pathname;
const FAKE_PGREP = new URL("./fake-pgrep.mjs", import.meta.url).pathname;
const CORE = "core-of-vm";
const ATLAS = "b-atlasaaaaa", HEDGE = "b-hedgeaaaaa";
const KEEP = ["sh", "-c", "\"$@\"; exec \"${SHELL:-sh}\" -i", "sh", "hermes", "--tui"];
const exe = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); };

/** The warning a start on a machine with no `hc kill` shim prints (#955). */
const NO_KILL_SHIM = /^\S.* runs on vm without the hc kill shim \(#955\): /;

function scene(t, { terminals = [], tui = true, caller = false, accounts = false, isGit = true } = {}) {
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
const atlasPane = (extra = {}) => ({ address: "vm/t8", name: null, state: "live", created_ms: 1700000000008, parent: null, labels: {},
  foreground: { argv: KEEP, name: "sh" }, status: null, ...extra });
const keysSent = (calls) => calls.filter((c) => ["send", "keys", "interrupt"].includes(c[0]));

test("linked Linux starts require approval, then refuse approved on even with working off", (t) => {
  const s = scene(t);
  const path = join(s.project, ".herdr", "bots.json");
  const file = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(file.bots[0], { agent: "dsh-tui", hcProxy: true });
  writeFileSync(path, JSON.stringify(file));
  const unapproved = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.match(unapproved.err, /run am proxy approve first/);
  s.approve();
  file.bots[0].hcProxy = false;
  writeFileSync(path, JSON.stringify(file));
  for (const verb of ["start", "restart"]) {
    const r = s.cli([verb, "Atlas", ...s.on, "--json"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /hc proxy: start this opted-in bot on its own computer/);
  }
  assert.equal(s.calls().some((call) => call[0] === "run"), false);
});

test("L4: linked non-Linux starts and restarts ignore hcProxy on", (t) => {
  const s = scene(t);
  const path = join(s.project, ".herdr/bots.json");
  const file = JSON.parse(readFileSync(path));
  Object.assign(file.bots[0], { agent: "dsh-tui", hcProxy: true });
  writeFileSync(path, JSON.stringify(file));
  exe(join(s.root, "vm-bin", "dsh-tui"), "#!/bin/sh\nexit 0\n");
  s.setState((state) => { state.machines[0].uname = "Darwin arm64"; });
  for (const verb of ["start", "restart"]) {
    const result = s.cli([verb, "Atlas", ...s.on, "--force", "--json"]);
    assert.equal(result.code, 0, result.err);
  }
  assert.equal(s.calls().some((call) => call.some((word) => word.endsWith("/hcPane.mjs"))), false);
});

test("linked record path is pinned to recordFileOf for a fixture alias and custom data home", (t) => {
  const s = scene(t);
  const file = JSON.parse(readFileSync(join(s.project, ".herdr/bots.json")));
  Object.assign(file.bots[0], { agent: "dsh-tui", hcProxy: true });
  writeFileSync(join(s.project, ".herdr/bots.json"), JSON.stringify(file));
  const alias = join(s.root, "project alias");
  symlinkSync(s.project, alias);
  const env = { XDG_DATA_HOME: join(s.root, "custom data home") };
  approveProject({ project: s.project, env, approvedBy: "tester" });
  const result = s.cli(["start", "Atlas", "--machine", "vm", "--project", alias], env);
  assert.match(result.err, /linked Linux launches cannot verify the proxy execution path/);
  const expected = recordFileOf(alias, env);
  const reads = s.calls().filter((call) => call[0] === "file" && call[1] === "read"
    && call.at(-1).includes("/approved/"));
  assert.equal(reads.length, 1);
  assert.equal(reads[0].at(-1), expected);
});

test("the same invalid record warns off to plain linked argv and refuses working on", (t) => {
  for (const verb of ["start", "restart"]) {
    const s = scene(t);
    const filePath = join(s.project, ".herdr/bots.json");
    const file = JSON.parse(readFileSync(filePath));
    Object.assign(file.bots[0], { agent: "dsh-tui", hcProxy: false });
    writeFileSync(filePath, JSON.stringify(file));
    exe(join(s.root, "vm-bin/dsh-tui"), "#!/bin/sh\nexit 0\n");
    const initialState = readFileSync(join(s.root, "hc.json"));
    const args = [verb, "Atlas", ...s.on, "--force", "--json"];
    const baseline = s.cli(args);
    assert.equal(baseline.code, 0, baseline.err);
    const plain = s.calls().filter((call) => call[0] === "run").at(-1);
    const reset = () => {
      writeFileSync(join(s.root, "hc.json"), initialState);
      rmSync(attachPath(s.app), { force: true });
    };
    reset();
    file.bots[0].hcProxy = true;
    writeFileSync(filePath, JSON.stringify(file));
    const { path, record } = s.approve();
    file.bots[0].hcProxy = false;
    writeFileSync(filePath, JSON.stringify(file));
    const corrupt = JSON.stringify({ ...record, sha256: "invalid" });
    writeFileSync(path, corrupt);
    const off = s.cli(args);
    assert.equal(off.code, 0, off.err);
    assert.deepEqual(s.calls().filter((call) => call[0] === "run").at(-1), plain);
    assert.equal((off.err.match(/WARNING hc proxy:/g) ?? []).length, 1);
    assert.ok(off.err.includes(path));
    assert.match(off.err, /does not match its sha256.*starting plain.*am proxy approve/);
    assert.doesNotMatch(off.out, /^WARNING hc proxy:/m);
    reset();
    file.bots[0].hcProxy = true;
    writeFileSync(filePath, JSON.stringify(file));
    const before = s.calls().filter((call) => call[0] === "run").length;
    const on = s.cli(args);
    assert.notEqual(on.code, 0);
    assert.match(on.err, /does not match its sha256.*am proxy approve first/);
    assert.equal(s.calls().filter((call) => call[0] === "run").length, before);
    assert.equal(readFileSync(path, "utf8"), corrupt);
  }
});

test("linked uname failure warns off to a plain start and refuses working on", (t) => {
  const s = scene(t);
  const path = join(s.project, ".herdr/bots.json");
  const file = JSON.parse(readFileSync(path));
  Object.assign(file.bots[0], { agent: "dsh-tui", hcProxy: false });
  writeFileSync(path, JSON.stringify(file));
  exe(join(s.root, "vm-bin/dsh-tui"), "#!/bin/sh\nexit 0\n");
  s.setState((state) => { state.execUnanswered = ["uname"]; });
  const off = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(off.code, 0, off.err);
  assert.match(off.err, /WARNING hc proxy: cannot check the target platform:.*starting plain/);
  assert.match(off.err, /am proxy approve/);
  const run = s.calls().find((call) => call[0] === "run");
  assert.ok(run.includes("dsh-tui"));
  assert.equal(run.some((word) => word.endsWith("/hcPane.mjs")), false);
  file.bots[0].hcProxy = true;
  writeFileSync(path, JSON.stringify(file));
  const on = s.cli(["restart", "Atlas", ...s.on, "--force", "--json"]);
  assert.notEqual(on.code, 0);
  assert.match(on.err, /cannot check the target platform:.*proxy approve first/);
  assert.equal(s.calls().filter((call) => call[0] === "run").length, 1);
});

test("start --machine: hc run --on there with the Mac's agent table (programs.json's hermes --tui); the row keeps tN, machine and its core", (t) => {
  const s = scene(t);
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.equal(out.terminal, "t100");
  assert.equal(out.machine, "vm");
  assert.deepEqual(out.argv, ["hermes", "--tui"], "the override, read on this computer, builds the command there");
  const run = s.calls().find((c) => c[0] === "run");
  assert.deepEqual(run.slice(0, 3), ["run", "--on", "vm"]);
  assert.ok(run.includes(`bot=${ATLAS}`) && run.includes(s.project));
  // Never the calling terminal as its hc parent (hc run's default), which it would end with.
  assert.ok(run.includes("--no-parent") && !run.includes("--parent"));
  const pane = s.hcState().terminals.find((x) => x.address === "vm/t100");
  assert.deepEqual([pane.parent, pane.die_with_parent], [null, false], "run from t1, still no parent: it never ends with t1");
  const [row] = s.rows();
  assert.deepEqual([row.event, row.terminal, row.machine, row.core, row.by], ["attach", "t100", "vm", CORE, "start"]);
  // A second start: already running, by its address.
  assert.match(s.cli(["start", "Atlas", ...s.on]).out, /Atlas is already running in vm\/t100/);
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 1);
  // ls: its status from the pane there.
  const ls = s.cli(["ls", ...s.on, "--json"]).json().projects[0].bots.find((b) => b.id === ATLAS);
  assert.deepEqual([ls.terminal, ls.machine, ls.status], ["t100", "vm", "running"]);
  assert.deepEqual(keysSent(s.calls()), []);
});

test("start --machine lands in that machine's space on the project, in a tab of its own: never the space's selected tab", (t) => {
  const s = scene(t);
  s.windowShows([{ id: "sp-vm", folder: s.project, machine: "vm", active: true,
    tabs: [{ id: "tb-a", active: false }, { id: "tb-b", active: true }] }]);
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().space, r.json().tab], ["sp-vm", null]);
  const run = s.calls().find((c) => c[0] === "run");
  assert.ok(run.includes("herdr.space=sp-vm"), run.join(" "));
  assert.equal(run.some((a) => a.startsWith("herdr.tab=")), false, run.join(" "));
});

test("start --machine in a space it opened closes that space's shell tab only while it is the fresh bare idle shell", (t) => {
  // No space on the project there: space.new on vm makes one, its shell (vm/t-sh1, printed bare)
  // the one tab's one terminal; Herdr shows the bot (vm/t100) in a tab of its own.
  const s = scene(t);
  s.fakeWindow({ spaces: [], place: true });
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().space, r.json().tab], ["sp-new1", null]);
  // Never `confirmed`: Herdr asks the person only before closing a space's last tab.
  assert.deepEqual(s.appCalls().filter((c) => c[0] === "do").map((c) => [c[1], JSON.parse(c[2])]),
    [["space.new", { name: "atlas", folder: s.project, machine: "vm" }], ["tab.close", { id: "tb-new1" }]]);
  assert.deepEqual(s.windowNow().spaces.map((x) => [x.id, x.tabs.map((tb) => tb.id)]), [["sp-new1", ["tb-vm/t100"]]]);
  // Its shell was asked of hc there, and its children of that machine (pgrep -P through hc exec).
  assert.ok(s.calls().some((c) => c[0] === "get" && c[1] === "vm/t-sh1"), JSON.stringify(s.calls()));
  assert.ok(s.calls().some((c) => c[0] === "exec" && c.includes("vm") && c.slice(-3).join(" ") === "pgrep -P 9001"));
  // Kept: vim in front of the shell, a job left running at its prompt, its children unknown.
  for (const extra of [{ shellBusy: true }, { shellJob: true }, { shellUnknown: true }, { shellPgrepError: true },
    { shellPgrepKilled: true }]) {
    const k = scene(t);
    k.fakeWindow({ spaces: [], place: true, ...extra });
    const kr = k.cli(["start", "Atlas", ...k.on]);
    assert.equal(kr.code, 0, kr.err);
    assert.deepEqual(k.appCalls().filter((c) => c[0] === "do").map((c) => c[1]), ["space.new"], JSON.stringify(extra));
    assert.deepEqual(k.windowNow().spaces[0].tabs.map((tb) => tb.id), ["tb-new1", "tb-vm/t100"], JSON.stringify(extra));
  }
  // A bot Herdr doesn't show in time: the shell's tab is the space's only one, kept.
  const n = scene(t);
  n.fakeWindow({ spaces: [] });
  assert.equal(n.cli(["start", "Atlas", ...n.on]).code, 0);
  assert.deepEqual(n.appCalls().filter((c) => c[0] === "do").map((c) => c[1]), ["space.new"]);
  assert.deepEqual(n.windowNow().spaces[0].tabs.map((tb) => tb.id), ["tb-new1"]);
  // A space of vm open on the project already is never this start's: nothing is closed there.
  const o = scene(t);
  o.fakeWindow({ place: true, spaces: [{ id: "sp-vm", name: "atlas", folder: o.project, machine: "vm", active: true,
    tabs: [{ id: "tb-a", name: "1", active: true, terminals: [{ terminal: "vm/t-sh9", pane: "p9" }] }] }] });
  assert.equal(o.cli(["start", "Atlas", ...o.on]).code, 0);
  assert.deepEqual(o.appCalls().filter((c) => c[0] === "do"), []);
  // (No spare to close, so the window isn't read again: the fake never adds the bot's tab.)
  assert.deepEqual(o.windowNow().spaces[0].tabs.map((tb) => tb.id), ["tb-a"]);
});

test("start --machine: an agent not installed there is refused before anything runs; without the override, plain hermes", (t) => {
  const s = scene(t, { tui: false });
  const plain = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(plain.code, 0, plain.err);
  assert.deepEqual(plain.json().argv, ["hermes"]);
  s.setState((st) => { st.machines[0].path = null; });
  const r = s.cli(["start", "Hedge", ...s.on]);
  assert.equal(r.code, 1);
  assert.match(r.err, /isn't installed on vm/);
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 1);
});

// ---- the briefing there (#582): written on that machine, in its app home, through hc ----

/** The words hc run starts there: after `--`, the `/usr/bin/env` words, then the agent's. */
const startedWith = (s) => { const run = s.calls().find((c) => c[0] === "run"); return run.slice(run.indexOf("--") + 1); };
// #1558: a Claude launch's person-feature settings are pinned by person-features.test.mjs; the
// words compared here are the rest of the launch (never another --settings, such as agy's file).
const withoutPerson = (words) => {
  const i = words.indexOf("--settings");
  return i < 0 || words[i + 1] !== CLAUDE_PERSON_SETTINGS ? words : [...words.slice(0, i), ...words.slice(i + 2)];
};
const agentPart = (argv) => withoutPerson(argv[0] === "/usr/bin/env" ? argv.slice(argv.findIndex((w, i) => i > 0 && !/^[A-Z_]+=/.test(w))) : argv);
/** The pack's briefing entry and script in an app home on vm, as an install there puts them. */
const packAt = (dir) => {
  for (const f of ["automagik-herdr/briefing.mjs", "mods/am-sidebar/briefing.mjs"]) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), "// stand-in\n");
  }
  const runner = join(dir, "mods/am-sidebar/bin/run.sh");
  mkdirSync(dirname(runner), { recursive: true });
  // A managed-login scene may already have installed its Accounts launcher.
  if (!existsSync(runner)) exe(runner, "#!/bin/sh\nexit 0\n");
};
const vmApp = (s) => join(s.root, "vm/.config/herdr-app");
function writeLaunchPlan(s, core = CORE) {
  const at = "2026-11-20T00:00:00.000Z";
  const plan = emptyPlan(at);
  plan.rev = 1;
  plan.names[core] = "vm";
  plan.claude.members[core] = { home: vmApp(s), since: at };
  writeFileSync(join(s.app, PLAN_FILE), planText(plan), { mode: 0o600 });
}
function writeLinkedLogin(s, { use = "2", dir = join(s.root, "vm/claude-2"), app = vmApp(s) } = {}) {
  mkdirSync(dir, { recursive: true });
  packAt(app);
  writeFileSync(loginsPath(app), JSON.stringify({ use, logins: [{ id: use === "default" ? "2" : use, dir }] }), { mode: 0o600 });
  return dir;
}
function shipLaunchReader(s) {
  const sidebar = join(vmApp(s), "mods/am-sidebar");
  mkdirSync(join(sidebar, "bin"), { recursive: true });
  for (const file of ["accountsHere.js", "accountsWrite.js", "bin/automagik-herdr.mjs"]) writeFileSync(join(sidebar, file), "");
  writeFileSync(join(sidebar, "VERSION"), `${WRITE_SINCE}\n`);
  exe(join(sidebar, "bin/run.sh"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  writeFileSync(join(sidebar, "bin/accounts.mjs"), `import { setLoginRun } from ${JSON.stringify(new URL("../mods/am-sidebar/bin/automagik-herdr.mjs", import.meta.url).href)};
import { setLoginOp } from ${JSON.stringify(ACCOUNTS_WRITE)};
const [verb, launch, , home, , core, project] = process.argv.slice(2);
if (verb !== "set-login" || launch !== "--launch-login") process.exit(2);
const { op } = setLoginOp({ "launch-login": true, "expect-home": home, "expect-core": core, "project-home": Boolean(project) });
const answer = await setLoginRun(op, { coreHere: () => process.env.FAKE_LAUNCH_CORE ?? ${JSON.stringify(CORE)} });
console.log(JSON.stringify(answer));
process.exitCode = answer.error ? 1 : 0;
`);
}
const loginAssignments = (words) => words.filter((w) => /^CLAUDE_CONFIG_DIR(?:=|$)/.test(w));
const briefedIn = (dir) => (existsSync(join(dir, "automagik-herdr/briefings")) ? readdirSync(join(dir, "automagik-herdr/briefings")) : []);
const hookOf = (s) => JSON.parse(readFileSync(join(s.project, ".claude/settings.local.json"), "utf8")).hooks.UserPromptSubmit[0].hooks[0].command;

const modeOf = (path) => statSync(path).mode & 0o777;

test("start --machine of a Claude bot with no app home there: none is made; one warning, no briefing file or hook, started", (t) => {
  const s = scene(t);
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const warnings = r.json().warnings;
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0], new RegExp(`^Hedge runs on vm without its briefing in its system prompt or per turn: its app home there, `
    + `${vmApp(s)}, isn't a folder, and a start never makes one\\.`));
  assert.match(r.err, /Hedge runs on vm without its briefing/);
  assert.equal(r.json().hookWritten, false);
  // The shared-box rule: nothing under that machine's home, no hook in the project there.
  assert.equal(existsSync(join(s.root, "vm/.config")), false, "no app home made there");
  assert.equal(existsSync(join(s.project, ".claude")), false);
  assert.equal(existsSync(join(s.home, ".claude")), false);
  assert.deepEqual(withoutSession(agentPart(startedWith(s))), ["claude", "--permission-mode", "auto"], "started, without the briefing flag");
  assert.deepEqual(briefedIn(s.app), [], "never this computer's app home");
});

// RFC 0026 (e), T9's linked seat: the pane's agent.session label is the linked machine's own
// record of the seat's session, so its meter can tie the session to the seat's bot label there.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** An agent argv without `--session-id <id>` (the id Herdr chose, different every run). */
const withoutSession = (argv) => { const i = argv.indexOf("--session-id"); return i < 0 ? argv : [...argv.slice(0, i), ...argv.slice(i + 2)]; };
/** The hc run call's labels, as { key: value }. */
const runLabels = (run) => Object.fromEntries(run.flatMap((w, i) => (run[i - 1] === "--label" ? [[w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]] : [])));

test("start --machine of a Claude bot: it runs on a session id Herdr chose (--session-id), set as its agent.session label there, as a local start", (t) => {
  const s = scene(t);
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = s.calls().find((c) => c[0] === "run");
  const words = agentPart(startedWith(s));
  assert.deepEqual(words.slice(0, 4), ["claude", "--permission-mode", "auto", "--session-id"]);
  const id = words[4];
  assert.match(id, UUID, "a random UUID, as Claude Code's --session-id takes");
  assert.equal(words.length, 5);
  // The same id is the pane's label on vm, beside the seat's bot label: both are in the one hc run --on.
  assert.deepEqual(run.slice(0, 3), ["run", "--on", "vm"]);
  const labels = runLabels(run);
  assert.equal(labels["agent.session"], id);
  assert.equal(labels.bot, HEDGE);
  const pane = s.hcState().terminals.find((x) => x.address === "vm/t100");
  assert.equal(pane.labels["agent.session"], id);
  assert.equal(pane.labels.bot, HEDGE);
  // Output never shows a session id (RFC 0021): the argv's value and the label are masked, stderr too.
  const out = r.json();
  assert.deepEqual(out.argv, ["claude", "--settings", CLAUDE_PERSON_SETTINGS, "--permission-mode", "auto", "--session-id", "***"]);
  assert.equal(out.labels["agent.session"], "***");
  assert.equal(`${r.out}${r.err}`.includes(id), false);
  // The attach row is the starting machine's and names no session.
  const [row] = s.rows();
  assert.deepEqual([row.event, row.terminal, row.machine, row.core, row.by], ["attach", "t100", "vm", CORE, "start"]);
  assert.equal(JSON.stringify(s.rows()).includes(id), false);
  // Every start chooses its own.
  const s2 = scene(t);
  assert.equal(s2.cli(["start", "Hedge", ...s2.on]).code, 0);
  assert.notEqual(agentPart(startedWith(s2))[2], id);
});

test("start --machine: an agent Herdr chooses no id for gets none, and a Claude command that picks its own session keeps it", (t) => {
  const s = scene(t);
  assert.equal(s.cli(["start", "Atlas", ...s.on]).code, 0);
  const run = s.calls().find((c) => c[0] === "run");
  assert.equal(run.includes("--session-id"), false);
  assert.equal("agent.session" in runLabels(run), false);
  // programs.json's claude row resumes a session of the person's: no --session-id beside it, no label.
  const own = scene(t);
  writeFileSync(join(own.app, "programs.json"), JSON.stringify({ programs: { claude: { run: ["claude", "--continue"] } } }));
  assert.equal(own.cli(["start", "Hedge", ...own.on]).code, 0);
  const ownRun = own.calls().find((c) => c[0] === "run");
  assert.deepEqual(agentPart(startedWith(own)), ["claude", "--continue", "--permission-mode", "auto"]);
  assert.equal("agent.session" in runLabels(ownRun), false);
});

test("restart --machine --fresh of a Claude bot: the new conversation runs on a new chosen id, the pane's new agent.session label; a resume keeps its own", (t) => {
  const s = scene(t);
  assert.equal(s.cli(["start", "Hedge", ...s.on]).code, 0);
  const first = agentPart(startedWith(s))[2];
  const lastRun = () => { const run = s.calls().filter((c) => c[0] === "run").at(-1); return { run, words: agentPart(run.slice(run.indexOf("--") + 1)) }; };
  const r = s.cli(["restart", "Hedge", ...s.on, "--fresh", "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  const fresh = lastRun();
  assert.deepEqual(fresh.words.slice(0, 4), ["claude", "--permission-mode", "auto", "--session-id"]);
  assert.match(fresh.words[4], UUID);
  assert.notEqual(fresh.words[4], first);
  assert.equal(fresh.words.length, 5);
  assert.equal(runLabels(fresh.run)["agent.session"], fresh.words[4], "the new pane's label is the new session, never the old one carried");
  assert.equal(s.hcState().terminals.find((x) => x.address === r.json().terminal || x.address === `vm/${r.json().terminal}`).labels["agent.session"], fresh.words[4]);
  assert.deepEqual(r.json().argv, ["claude", "--settings", CLAUDE_PERSON_SETTINGS, "--permission-mode", "auto", "--session-id", "***"]);
  assert.equal(`${r.out}${r.err}`.includes(fresh.words[4]), false);
  // A resume keeps its session: --resume <that id>, no --session-id, the label carried.
  const again = s.cli(["restart", "Hedge", ...s.on, "--force", "--json"]);
  assert.equal(again.code, 0, again.err);
  const resumed = lastRun();
  assert.deepEqual(resumed.words, ["claude", "--permission-mode", "auto", "--resume", fresh.words[4]]);
  assert.equal(runLabels(resumed.run)["agent.session"], fresh.words[4]);
});

test("managed linked Claude start and plain restart follow the target's record at each seat", (t) => {
  const s = scene(t, { accounts: true });
  writeLaunchPlan(s);
  shipLaunchReader(s);
  const slot = writeLinkedLogin(s);
  const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  assert.deepEqual(loginAssignments(startedWith(s)), [`CLAUDE_CONFIG_DIR=${slot}`]);
  const nextSlot = writeLinkedLogin(s, { use: "3", dir: join(s.root, "vm/claude-3") });
  const restart = s.cli(["restart", "Hedge", ...s.on, "--force", "--json"]);
  assert.equal(restart.code, 0, restart.err);
  assert.deepEqual(loginAssignments(s.calls().filter(([verb]) => verb === "run").at(-1)), [`CLAUDE_CONFIG_DIR=${nextSlot}`]);
  assert.equal(s.calls().filter((c) => c[0] === "exec" && c.includes("--launch-login")).length, 2);
});

function launchClock(s, marker, before, after) {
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

test("#1635 an ordinary managed start with 26 seconds left resolves its slot before guard discovery", (t) => {
  const s = scene(t, { accounts: true });
  writeLaunchPlan(s);
  shipLaunchReader(s);
  const slot = writeLinkedLogin(s);
  const marker = join(s.root, "guard-probe-seen");
  s.setState((state) => { state.markExec = { contains: "command -v automagik-herdr 2>/dev/null", path: marker }; });
  const r = s.cli(["start", "Hedge", ...s.on, "--json"], launchClock(s, marker, 26_000, 24_000));
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(marker));
  assert.deepEqual(loginAssignments(startedWith(s)), [`CLAUDE_CONFIG_DIR=${slot}`]);
  assert.doesNotMatch(r.err, /time left.*managed/i);
});

// #1509 over RFC 0043 (#1914): under this computer's Bot login policy a managed machine's Claude
// start and plain restart are refused before any remote call (no --launch-login exec, no run); with
// the policy off the managed login above is untouched.
test("#1509 under the login policy a managed linked Claude start and restart refuse before any remote call", (t) => {
  const s = scene(t, { accounts: true });
  writeLaunchPlan(s);
  shipLaunchReader(s);
  writeLinkedLogin(s);
  const policy = { AUTOMAGIK_NATIVE_WORKER_LOGIN: "required" };
  for (const args of [["start", "Hedge", ...s.on, "--json"], ["restart", "Hedge", ...s.on, "--force", "--json"]]) {
    const before = s.calls().length;
    const r = s.cli(args, policy);
    assert.equal(r.code, 2, `${args[0]}: ${r.out}${r.err}`);
    assert.match(r.err, /\(linked-machine\)/);
    const after = s.calls().slice(before);
    assert.equal(after.some((c) => c[0] === "exec" && c.includes("--launch-login")), false, `${args[0]}: no managed login read`);
    assert.equal(after.some((c) => c[0] === "run"), false, `${args[0]}: nothing launched`);
  }
});

test("managed linked Claude start unsets an inherited slot when the target uses default", (t) => {
  const s = scene(t, { accounts: true });
  writeLaunchPlan(s);
  shipLaunchReader(s);
  writeLinkedLogin(s, { use: "default" });
  const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  assert.deepEqual(startedWith(s).slice(0, 3), ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR"]);
});

test("managed start and plain restart keep their old route when the resolver sees a transient rebound", (t) => {
  const s = scene(t, { accounts: true });
  writeLaunchPlan(s);
  shipLaunchReader(s);
  writeLinkedLogin(s);
  // Membership lists the approved core before and after, but the single resolution lands elsewhere.
  s.setState((state) => { state.machines[0].env.FAKE_LAUNCH_CORE = "core-two"; });
  for (const args of [["start", "Hedge", ...s.on, "--json"], ["restart", "Hedge", ...s.on, "--force", "--json"]]) {
    const result = s.cli(args);
    assert.equal(result.code, 0, result.err);
    const run = s.calls().filter(([verb]) => verb === "run").at(-1);
    assert.deepEqual(loginAssignments(run), []);
    assert.ok(result.json().warnings.some((line) => line.includes("machine binding couldn't be confirmed")));
  }
  assert.equal(s.calls().filter((c) => c[0] === "exec" && c.includes("--launch-login")).length, 2);
});

test("an absent plan, a corrupt plan and a plan for another core use the same linked argv", (t) => {
  let baseline;
  for (const kind of ["absent", "corrupt", "other"]) {
    const s = scene(t, { accounts: true });
    writeLinkedLogin(s);
    if (kind === "corrupt") writeFileSync(join(s.app, PLAN_FILE), "{", { mode: 0o600 });
    if (kind === "other") writeLaunchPlan(s, "core-two");
    const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
    assert.equal(r.code, 0, r.err);
    const argv = withoutSession(s.calls().find(([verb]) => verb === "run")).map((w) => w.replaceAll(s.root, "/scratch")
      .replace(/^agent\.session=.*$/, "agent.session=*").replace(/\/briefings\/[0-9a-f]{10}-/, "/briefings/*-"));
    baseline ??= argv;
    assert.deepEqual(argv, baseline, kind);
    assert.deepEqual(loginAssignments(argv), [], kind);
    assert.ok(!s.calls().some((c) => c[0] === "file" && c[1] === "read" && c.at(-1) === loginsPath(vmApp(s))), kind);
  }
});

test("an alternate app home keeps the linked Claude argv and gives one fixed warning", (t) => {
  const s = scene(t, { accounts: true });
  const other = join(s.root, "vm/other-app");
  writeLinkedLogin(s);
  writeLinkedLogin(s, { app: other });
  writeFileSync(join(s.project, ".herdr/pane-env"), `HERDR_APP_HOME=${other}\n`);
  const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  const oldRun = withoutSession(startedWith(s));
  s.setState((state) => { state.terminals = []; });
  writeLaunchPlan(s);
  const next = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(next.code, 0, next.err);
  const lastRun = s.calls().filter((c) => c[0] === "run").at(-1);
  assert.deepEqual(withoutSession(lastRun.slice(lastRun.indexOf("--") + 1)), oldRun);
  assert.deepEqual(next.json().warnings, ["Hedge's project on vm uses another app home: not managed, so it starts as before."]);
});

test("start --machine with a pane-env that is left out: no app home there is used, not even the default one", (t) => {
  const s = scene(t);
  packAt(vmApp(s));
  writeFileSync(join(s.project, ".herdr/pane-env"), "HERDR_APP_HOME=/srv/bots/herdr-app \n");
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const warnings = r.json().warnings;
  assert.equal(warnings.length, 2, warnings.join("\n"));
  assert.match(warnings[0], /pane-env on vm was left out \(line 1: HERDR_APP_HOME: "\/srv\/bots\/herdr-app " has a space at its start or end\)/);
  assert.match(warnings[1], /^Hedge runs on vm without its briefing in its system prompt or per turn: its \.herdr\/pane-env there was left out, so no app home there is used, not even the default one\./);
  assert.deepEqual(withoutSession(agentPart(startedWith(s))), ["claude", "--permission-mode", "auto"]);
  assert.equal(startedWith(s).some((w) => w.startsWith("HERDR_APP_HOME=")), false);
  assert.deepEqual(briefedIn(vmApp(s)), [], "the default app home there is left alone");
  assert.equal(existsSync(join(s.project, ".claude")), false);
});

test("linked worker scope: launch uses the linked project's git state and code setting", async (t) => {
  for (const mode of ["git", "non-git", "opt-out"]) {
    await t.test(mode, (t) => {
      const s = scene(t);
      packAt(vmApp(s));
      // A fake remote path whose local-disk folder has the opposite git state from vm's project,
      // so checking project.key on this computer's disk instead of vm's fails both git and non-git.
      const remoteProject = join(s.root, `remote-${mode}`);
      mkdirSync(remoteProject);
      if (mode === "non-git") {
        rmSync(join(s.project, ".git"), { recursive: true });
        execFileSync("git", ["init", "-q", remoteProject]);
      }
      s.setState((st) => { st.machines[0].paths = { [remoteProject]: s.project }; });
      const on = ["--machine", "vm", "--project", remoteProject];
      if (mode === "opt-out") {
        const edited = s.cli(["edit", "Hedge", "--code", "false", ...on]);
        assert.equal(edited.code, 0, edited.err);
      }
      const r = s.cli(["start", "Hedge", ...on, "--json"]);
      assert.equal(r.code, 0, r.err);
      const words = agentPart(startedWith(s));
      const text = readFileSync(words[words.indexOf("--append-system-prompt-file") + 1], "utf8");
      assert.equal(text.includes(WORKER_LINE), mode === "git", mode);
      if (mode !== "git") assert.doesNotMatch(text, /\bam workers?\b/);
    });
  }
});

test("am worker leaves the report command out of a linked worker's brief", (t) => {
  const s = scene(t);
  exe(join(s.root, "bin", "claude"), "#!/bin/sh\nexit 0\n");
  packAt(vmApp(s));
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t",
    "commit", "-qm", "initial", "--allow-empty"], { cwd: s.project });
  const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  const from = `vm/${start.json().terminal}`;
  const result = s.cli(["worker", "linked task", "--branch", "fix/report", "--agent", "claude",
    "--json"], { HC_TERMINAL_ID: from });
  assert.equal(result.code, 0, result.err);
  const launch = s.calls().find((args) =>
    args[0] === "run" && args[args.indexOf("--parent") + 1] === from);
  assert.match(launch?.at(-1) ?? "", /Before you report done: commit or discard/);
  assert.doesNotMatch(launch.at(-1), /am worker done/);
});

test("start --machine of a Claude bot: the briefing file and the per-turn hook in that project, both pointing at vm's app home", (t) => {
  const s = scene(t);
  packAt(vmApp(s));
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().warnings, []);
  assert.equal(r.json().hookWritten, true);
  const words = agentPart(startedWith(s));
  assert.deepEqual(words.slice(0, 2), ["claude", "--append-system-prompt-file"]);
  assert.ok(words[2].startsWith(`${vmApp(s)}/automagik-herdr/briefings/`) && existsSync(words[2]), words[2]);
  // The hook runs the stable entry of vm's app home, written there through hc file ops.
  assert.match(hookOf(s), new RegExp(`${vmApp(s)}/automagik-herdr/briefing\\.mjs`));
  assert.match(readFileSync(join(s.project, ".git/info/exclude"), "utf8"), /\*\*\/\.claude\/settings\.local\.json/);
  assert.ok(s.calls().some((c) => c[0] === "file" && c[1] === "edit" && c.at(-1) === join(s.project, ".git/info/exclude")));
  // Nothing on this computer: its app home, home and the CLI's own folder stay as they were.
  assert.deepEqual(briefedIn(s.app), []);
  assert.equal(existsSync(join(s.home, ".claude")), false);
  assert.equal(existsSync(join(s.root, ".claude")), false);
  assert.equal(modeOf(words[2]).toString(8), "600");
  // A second start there (after the first pane ends) finds the hook in place: written once. Its
  // briefing file, changed and opened up since, is rewritten through hc file edit and made 0600 again.
  assert.equal(s.cli(["detach", "Hedge", ...s.on]).code, 0);
  writeFileSync(words[2], "<herdr-bot>\nan older briefing\n");
  chmodSync(words[2], 0o664);
  const again = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(again.json().warnings, []);
  assert.equal(again.json().hookWritten, false);
  assert.equal(JSON.parse(readFileSync(join(s.project, ".claude/settings.local.json"), "utf8")).hooks.UserPromptSubmit.length, 1);
  assert.match(readFileSync(words[2], "utf8"), /You are Hedge/);
  assert.equal(modeOf(words[2]).toString(8), "600");
  assert.ok(s.calls().some((c) => c[0] === "file" && c[1] === "edit" && c.at(-1) === words[2]));
});

test("start --machine of a Claude bot: the hook merges into that project's settings.local.json there, keeping what is in it", (t) => {
  const s = scene(t);
  packAt(vmApp(s));
  const theirs = { permissions: { allow: ["Bash(ls:*)"] }, hooks: {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo their own prompt hook" }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo their own tool hook" }] }],
  } };
  mkdirSync(join(s.project, ".claude"));
  writeFileSync(join(s.project, ".claude/settings.local.json"), `${JSON.stringify(theirs, null, 2)}\n`);
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().hookWritten, true);
  const now = JSON.parse(readFileSync(join(s.project, ".claude/settings.local.json"), "utf8"));
  assert.deepEqual(now.permissions, theirs.permissions);
  assert.deepEqual(now.hooks.PreToolUse, theirs.hooks.PreToolUse);
  assert.deepEqual(now.hooks.UserPromptSubmit[0], theirs.hooks.UserPromptSubmit[0], "their prompt hook first, as it was");
  assert.equal(now.hooks.UserPromptSubmit.length, 2);
  assert.match(now.hooks.UserPromptSubmit[1].hooks[0].command, new RegExp(`${vmApp(s)}/automagik-herdr/briefing\\.mjs`));
  // Edited in place there (hc file edit on the text read), never replaced from a local path.
  assert.ok(s.calls().some((c) => c[0] === "file" && c[1] === "edit" && c.at(-1) === join(s.project, ".claude/settings.local.json")));
});

test("start --machine of an omp bot: the briefing as its --append-system-prompt text; no file and no hook there", (t) => {
  const s = scene(t);
  packAt(vmApp(s));
  const file = join(s.project, ".herdr/bots.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(/"agent": "claude"/, '"agent": "omp"'));
  exe(join(s.root, "vm-bin", "omp"), "#!/bin/sh\nexit 0\n");
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().warnings, []);
  const words = agentPart(startedWith(s));
  assert.equal(words[0], "omp");
  assert.match(words[1], /^--append-system-prompt=<herdr-bot>\n[^]*You are Hedge/);
  assert.equal(words.filter((w) => w.includes("<herdr-bot>")).length, 1);
  assert.deepEqual(briefedIn(vmApp(s)), []);
  assert.equal(existsSync(join(s.project, ".claude")), false);
});

test("start --machine with a pane-env there: PATH_PREPEND first (its node runs the agent) and HERDR_APP_HOME in the env words and the briefing", (t) => {
  const s = scene(t);
  const own = join(s.root, "vm/srv/bots-app"), node = join(s.root, "vm/opt/node-22/bin");
  packAt(own);
  // claude there is a node script whose node only the prepended folder has.
  exe(join(s.root, "vm-bin", "claude"), "#!/usr/bin/env fakenode\n");
  mkdirSync(node, { recursive: true });
  exe(join(node, "fakenode"), "#!/bin/sh\necho agent ran\n");
  const refused = s.cli(["start", "Hedge", ...s.on]);
  assert.equal(refused.code, 1, "without the pane-env, no node there: refused");
  assert.match(refused.err, /runs under fakenode, which isn't on the PATH a pane on vm gets/);
  writeFileSync(join(s.project, ".herdr/pane-env"), `PATH_PREPEND=${node}\nHERDR_APP_HOME=${own}/\n`);
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().warnings, []);
  const argv = startedWith(s);
  assert.equal(argv[0], "/usr/bin/env");
  assert.ok(argv[1].startsWith(`PATH=${node}:`), argv[1]);
  assert.ok(argv[1].includes(join(s.root, "vm-bin")), "what hc's own PATH reached stays reachable");
  assert.equal(argv[2], `HERDR_APP_HOME=${own}`);
  assert.deepEqual(argv.slice(3, 5), ["claude", "--append-system-prompt-file"]);
  assert.ok(argv[5].startsWith(`${own}/automagik-herdr/briefings/`) && existsSync(argv[5]), argv[5]);
  assert.match(hookOf(s), new RegExp(`${own}/automagik-herdr/briefing\\.mjs`));
  assert.deepEqual(briefedIn(vmApp(s)), [], "the default app home there is left alone");
  const ran = spawnSync(argv[0], argv.slice(1), { env: {}, encoding: "utf8" });
  assert.equal(ran.stdout, "agent ran\n", "the pane runs the agent under the chosen node");
});

test("start --machine with a pane-env that has another key or a relative path: one warning, started as without it", (t) => {
  for (const [text, why] of [["PATH_PREPEND=/opt/node-22/bin\nNODE_OPTIONS=--require=/tmp/x.js\n", /line 2: NODE_OPTIONS isn't a key pane-env takes/],
    ["PATH_PREPEND=opt/node-22/bin\n", /line 1: PATH_PREPEND: "opt\/node-22\/bin" isn't an absolute folder/],
    ["HERDR_APP_HOME=srv/app\n", /HERDR_APP_HOME: "srv\/app" isn't an absolute folder/]]) {
    const s = scene(t);
    writeFileSync(join(s.project, ".herdr/pane-env"), text);
    const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
    assert.equal(r.code, 0, r.err);
    const warnings = r.json().warnings;
    assert.equal(warnings.length, 1, warnings.join("\n"));
    assert.match(warnings[0], new RegExp(`^${s.project}/\\.herdr/pane-env on vm was left out \\(`));
    assert.match(warnings[0], why);
    assert.match(warnings[0], /the pane starts as it would without it\.$/);
    const argv = startedWith(s);
    assert.deepEqual([argv[0], argv.slice(2)], ["/usr/bin/env", ["hermes", "--tui"]], argv.join(" "));
    assert.equal(argv[1].includes("/opt/node-22/bin"), false);
  }
});

// ---- the Antigravity permission list there (#823): written on that machine, through hc ----

/** Atlas on Antigravity, with the agent installed on vm and a linked project roster. */
function agyScene(t, { appHome = true } = {}) {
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
const agySeatFile = (s) => join(vmApp(s), "automagik-herdr", "agy-settings", `${ATLAS}-seat.json`);
const LOCAL_AGY_DIR = (s) => join(s.app, "automagik-herdr", "agy-settings");

test("#2413 linked launches check the target's Antigravity default", (t) => {
  const s = agyScene(t);
  const setDefault = (home, model) => {
    const settings = join(home, ".gemini/antigravity-cli");
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "settings.json"), JSON.stringify({ model }));
  };
  setDefault(join(s.root, "vm"), "Claude Opus 5.5 (High)");
  for (const verb of ["start", "restart"]) {
    const r = s.cli([verb, "Atlas", ...s.on, "--json"]);
    assert.equal(r.code, 1, verb);
    assert.equal(r.json().refused, "opus-via-antigravity");
  }
  writeFileSync(join(s.app, "programs.json"), JSON.stringify({ programs: {
    antigravity: { run: ["agy-unavailable", "--model", "claude-sonnet-5-5-high"] },
  } }));
  const fallback = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(fallback.code, 1, fallback.err);
  assert.equal(fallback.json().refused, "opus-via-antigravity");
  const roster = join(s.project, ".herdr/bots.json");
  const before = readFileSync(roster);
  const edit = () => s.cli(["edit", "Atlas", "--role", "New role", "--start", ...s.on, "--json"]);
  const refused = edit();
  assert.equal(refused.code, 1, refused.err);
  assert.equal(refused.json().refused, "opus-via-antigravity");
  assert.deepEqual(readFileSync(roster), before, "a refused edit leaves the target roster byte-identical");
  assert.equal(refused.json().saved, undefined);
  noLaunchOrKill(s);
  assert.equal(existsSync(agySeatFile(s)), false);
  setDefault(s.home, "Claude Opus 5.5 (High)");
  setDefault(join(s.root, "vm"), "Claude Sonnet 5.5 (High)");
  const r = edit();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().saved, true);
  assert.equal(JSON.parse(readFileSync(roster, "utf8")).bots.find((b) => b.id === ATLAS).role, "New role");
  assert.ok(s.calls().some(([verb]) => verb === "run"));
});

test("start --machine of an Antigravity bot: the permissions and workspace briefing are private on the target", (t) => {
  const s = agyScene(t);
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const file = agySeatFile(s);
  const [, addDir, dir] = r.json().argv;
  assert.equal(addDir, "--add-dir");
  assert.ok(dir.startsWith(join(vmApp(s), "automagik-herdr/agy-briefings/")));
  const rule = join(dir, "AGENTS.md");
  assert.match(readFileSync(rule, "utf8"), /You are Atlas, this project's main bot/);
  assert.equal(modeOf(rule).toString(8), "600");
  const expected = ["agy", "--add-dir", dir, "--settings", file, "--dangerously-skip-permissions", "--mode", "auto"];
  assert.deepEqual(r.json().argv, expected, "the command names the files there");
  assert.deepEqual(agentPart(startedWith(s)), expected);
  // Written on vm, in vm's app home, through hc: 0600 in a 0700 folder.
  assert.ok(existsSync(file), file);
  assert.equal(modeOf(file).toString(8), "600");
  assert.equal(modeOf(join(vmApp(s), "automagik-herdr/agy-settings")).toString(8), "700");
  const data = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(data.permissions.allow.includes(`write_file(${s.project})`), "the project on vm");
  assert.ok(data.permissions.allow.includes("command(npm publish)"), "the roster's addition");
  for (const rule of AGY_FIXED_DENY) assert.ok(data.permissions.deny.includes(rule), rule);
  assert.deepEqual(data.trustedWorkspaces, [s.project, dir], "the linked project and its briefing folder");
  // Never this computer's app home: no file, no path in the argv.
  assert.equal(existsSync(LOCAL_AGY_DIR(s)), false, "never written here");
  assert.equal(r.json().argv.includes(file), true);
  assert.equal(r.json().argv.some((w) => w.startsWith(s.app)), false);
  // Restart --machine writes the same file there again and names it, resumed.
  const again = s.cli(["restart", "Atlas", ...s.on, "--force", "--json"]);
  assert.equal(again.code, 0, again.err);
  const run = s.calls().filter((c) => c[0] === "run")[1];
  const words = agentPart(run.slice(run.indexOf("--") + 1));
  assert.deepEqual(words, [...expected, "--continue"]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).trustedWorkspaces, [s.project, dir]);
  assert.equal(modeOf(file).toString(8), "600");
  assert.equal(existsSync(LOCAL_AGY_DIR(s)), false, "still here nothing");
});

test("Antigravity #2314: a linked start writes the briefing through hc on the target disk", (t) => {
  const s = agyScene(t);
  const linkedBriefings = join(vmApp(s), "automagik-herdr/agy-briefings");
  const disk = join(s.root, "vm-disk");
  // Only the fake target's hc can map this path to its own disk.
  s.setState((state) => { state.machines[0].paths = { [linkedBriefings]: disk }; });

  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const words = r.json().argv;
  assert.equal(words[1], "--add-dir");
  const dir = words[2];
  assert.ok(dir.startsWith(`${linkedBriefings}/`));
  assert.match(readFileSync(join(disk, dir.slice(linkedBriefings.length + 1), "AGENTS.md"), "utf8"), /You are Atlas/);
  assert.equal(existsSync(linkedBriefings), false, "the target's logical path has no briefing on the controller");
});

test("start and restart --machine of an Antigravity bot with no app home there: one clear refusal, nothing started, nothing written here", (t) => {
  const s = agyScene(t, { appHome: false });
  const line = new RegExp(`^Atlas runs on vm without its Antigravity permission list: its app home there, `
    + `${vmApp(s)}, isn't a folder, and a start never makes one\\. Install Automagik Herdr on vm, or set `
    + `HERDR_APP_HOME in the project's \\.herdr/pane-env there to an app home that is there\\. Nothing was started\\.$`);
  for (const args of [["start", "Atlas", ...s.on], ["restart", "Atlas", ...s.on, "--force"]]) {
    const r = s.cli(args);
    assert.equal(r.code, 1, args.join(" "));
    const said = r.err.split("\n").filter((x) => x.includes("Antigravity permission list"));
    assert.equal(said.length, 1, r.err);
    assert.match(said[0].replace(/^am: /, ""), line);
    assert.ok(r.err.includes(`am machines install --machine vm --project ${s.project} --app-home`), r.err);
  }
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 0, "nothing started");
  assert.equal(existsSync(join(s.root, "vm/.config")), false, "no app home made there");
  assert.equal(existsSync(LOCAL_AGY_DIR(s)), false, "never this computer's app home");
});

test("attach --machine vm/t8 as it is: labels only, the row's terminal is t8; whois keeps its shape, no '/' in it", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  const r = s.cli(["attach", "Atlas", "vm/t8", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().terminal, r.json().machine], ["t8", "vm"]);
  const [row] = s.rows();
  assert.deepEqual([row.terminal, row.machine, row.core, row.by, row.created_ms], ["t8", "vm", CORE, "attach", 1700000000008]);
  assert.ok(s.calls().some((c) => c[0] === "label" && c[1] === "vm/t8" && c.includes(`bot=${ATLAS}`)));
  // The bare id with --machine names the same pane.
  assert.match(s.cli(["attach", "Atlas", "t8", ...s.on]).out, /Atlas is already vm\/t8/);
  seedCallerLedger({ app: vmApp(s) }, [{ ...row, machine: null }]);
  for (const args of [["whois", "vm/t8", "--json"], ["whois", "t8", "--machine", "vm", "--json"], ["whois", "--bot", ATLAS, "--machine", "vm", "--json"]]) {
    const w = s.cli(args);
    assert.equal(w.code, 0, w.err);
    const out = w.json();
    assert.deepEqual(Object.keys(out).sort(), ["bot", "core", "created_ms", "project", "since", "terminal"], "bots.whois-json@1's keys");
    assert.deepEqual([out.terminal, out.core, out.bot], ["t8", CORE, ATLAS]);
    assert.ok(!Object.entries(out).some(([k, v]) => k !== "project" && typeof v === "string" && v.includes("/")), "no machine address in whois");
  }
  // Its status: the agent under the keep wrapper is in front, though it reports none.
  const ls = s.cli(["ls", ...s.on, "--json"]).json().projects[0].bots.find((b) => b.id === ATLAS);
  assert.deepEqual([ls.terminal, ls.status], ["t8", "running"]);
  assert.deepEqual(keysSent(s.calls()), []);
});

test("attach: a machine's terminal with another project, or this computer's, is refused", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  assert.match(s.cli(["attach", "Atlas", "other/t8", ...s.on]).err, /other\/t8 is on other/);
  const here = s.cli(["attach", "Atlas", "vm/t8"]);
  assert.equal(here.code, 2);
  assert.match(here.err, /vm\/t8 is on vm; name the bot's project there/);
});

test("restart --machine of a pane that reports no status: refused in plain words; --force starts hermes --tui --continue, then ends the old one", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const refused = s.cli(["restart", "Atlas", ...s.on, "--json"]);
  assert.equal(refused.code, 1);
  assert.equal(JSON.parse(refused.out || "{}").refused, "status-unknown");
  assert.match(refused.err, /vm\/t8 doesn't tell hc whether Atlas's agent is busy or waiting for an approval/);
  assert.match(refused.err, /pass --force to restart anyway \(it sends the pane no keys/);
  assert.equal(s.calls().filter((c) => c[0] === "run" || c[0] === "kill").length, 0);
  const r = s.cli(["restart", "Atlas", ...s.on, "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual([out.terminal, out.machine, out.replaced, out.mode], ["t100", "vm", "t8", "resume"]);
  assert.deepEqual(out.argv, ["hermes", "--tui", "--continue"], "Hermes' own resume of the folder's latest conversation");
  const run = s.calls().find((c) => c[0] === "run");
  assert.ok(run.includes("--cwd") && run[run.indexOf("--cwd") + 1] === s.project);
  // The old pane ends only after the new one: run, then kill of vm/t8.
  const order = s.calls().map((c) => `${c[0]} ${c[1] ?? ""}`).filter((x) => /^(run|kill) /.test(x));
  assert.deepEqual(order.map((x) => x.split(" ")[0]), ["run", "kill"]);
  assert.ok(order[1].endsWith("vm/t8"));
  const rows = s.rows();
  assert.deepEqual(rows.slice(-2).map((x) => [x.event, x.terminal, x.machine, x.reason ?? null]), [["detach", "t8", "vm", "moved"], ["attach", "t100", "vm", null]]);
  assert.deepEqual(keysSent(s.calls()), [], "never a key to the pane, so never an approval answered");
});

test("restart --machine names a pane's stale flags without their values (#597 review F2/F4)", (t) => {
  const stale = ["/usr/bin/env", "PATH=/old", "hermes", "--tui", "--proxy=http://user:token@proxy.example:8080"];
  const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" }, argv: stale })] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const r = s.cli(["restart", "Atlas", ...s.on, "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /Atlas: its pane's command differs from its source now \(drops --proxy=\*\*\*\): restarting from the source/);
  assert.equal(r.err.includes("proxy.example"), false, "the value is masked");
  assert.equal(r.err.includes("user:token"), false, "the URL's userinfo is masked");
  const run = s.calls().find((c) => c[0] === "run");
  assert.ok(run.includes("--proxy=http://user:token@proxy.example:8080") === false, "the source's command, never the pane's flag");
});

test("linked --tree runs the real local tree restart on the holding machine and moves the controller attachment", (t) => {
  const helper = atlasPane({ address: "vm/t9", created_ms: 1700000000009, parent: "vm/t8", die_with_parent: true,
    argv: ["claude"], foreground: { argv: ["claude"], name: "claude" }, status: { state: "idle" },
    labels: { "agent.session": "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa" } });
  const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" } }), helper] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const bin = join(s.root, "vm-bin"), app = join(s.root, "holding-app");
  mkdirSync(app);
  exe(join(bin, "hc"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  exe(join(bin, "herdr-app"), "#!/bin/sh\nexit 1\n");
  const holdingCli = new URL("./fake-holding-cli.mjs", import.meta.url).pathname;
  exe(join(bin, "automagik-herdr"), `#!/bin/sh\nexec "${process.execPath}" "${holdingCli}" "$@"\n`);
  s.setState((state) => { state.machines[0].env = { HOLDING_CLI: CLI, HOLDING_APP: app }; });
  const r = s.cli(["restart", "Atlas", ...s.on, "--tree", "--force", "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  const result = r.json();
  assert.equal(result.machine, "vm");
  assert.equal(result.replaced, "t8");
  const panes = s.hcState().terminals;
  assert.equal(panes.some((p) => p.address === "vm/t8"), false);
  assert.equal(panes.some((p) => p.address === "vm/t9"), false);
  const replacements = panes.filter((p) => p.state === "live");
  assert.equal(replacements.length, 2);
  const child = replacements.find((p) => p.parent === `vm/${result.terminal}` && p.die_with_parent);
  assert.ok(child);
  assert.ok(child.argv.includes("aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"), "the helper resumes its conversation");
  const who = s.cli(["whois", `vm/${result.terminal}`, "--json"]);
  assert.equal(who.code, 0, who.err);
  assert.equal(who.json().bot, ATLAS);
  assert.equal(s.rows().at(-1).terminal, result.terminal);
  assert.equal(s.rows().at(-1).core, CORE);
  const call = s.calls().find((c) => c[0] === "exec" && c.includes("--tree"));
  assert.ok(call.includes("540"));
  assert.equal(call.includes("--machine"), false, "the target CLI must execute its local tree route");
  assert.deepEqual(keysSent(s.calls()), []);
});

test("linked --tree delegates the local tree restart with a Claude plan present and moves the controller attachment", (t) => {
  const helper = atlasPane({ address: "vm/t9", created_ms: 1700000000009, parent: "vm/t8", die_with_parent: true,
    argv: ["claude"], foreground: { argv: ["claude"], name: "claude" }, status: { state: "idle" },
    labels: { "agent.session": "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa" } });
  const s = scene(t, { accounts: true, terminals: [atlasPane({ status: { state: "idle", app: "hermes" } }), helper] });
  writeLaunchPlan(s);
  const slot = writeLinkedLogin(s);
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const bin = join(s.root, "vm-bin"), app = vmApp(s);
  exe(join(bin, "hc"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  exe(join(bin, "herdr-app"), "#!/bin/sh\nexit 1\n");
  const holdingCli = new URL("./fake-holding-cli.mjs", import.meta.url).pathname;
  exe(join(bin, "automagik-herdr"), `#!/bin/sh\nexec "${process.execPath}" "${holdingCli}" "$@"\n`);
  s.setState((state) => {
    Object.assign(state.machines[0].env, { HOLDING_CLI: CLI, HOLDING_APP: app });
    state.failRm = "t9";
  });
  const r = s.cli(["restart", "Atlas", ...s.on, "--tree", "--force", "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  const result = r.json();
  assert.equal(result.machine, "vm");
  assert.equal(result.replaced, "t8");
  const panes = s.hcState().terminals;
  assert.equal(panes.some((p) => p.address === "vm/t8"), false);
  assert.equal(panes.find((p) => p.address === "vm/t9").state, "finished");
  assert.deepEqual(result.warnings.filter((line) => line.includes("hc rm")), ["vm/t9 was left listed. Run hc rm vm/t9"]);
  assert.deepEqual(r.err.split("\n").filter((line) => line.includes("hc rm")),
    ["am: vm/t9 was left listed. Run hc rm vm/t9"]);
  const replacements = panes.filter((p) => p.state === "live");
  assert.equal(replacements.length, 2);
  const child = replacements.find((p) => p.parent === `vm/${result.terminal}` && p.die_with_parent);
  assert.ok(child);
  assert.ok(child.argv.includes("aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"), "the helper resumes its conversation");
  assert.deepEqual(loginAssignments(child.argv), [`CLAUDE_CONFIG_DIR=${slot}`]);
  const who = s.cli(["whois", `vm/${result.terminal}`, "--json"]);
  assert.equal(who.code, 0, who.err);
  assert.equal(who.json().bot, ATLAS);
  assert.equal(s.rows().at(-1).terminal, result.terminal);
  assert.equal(s.rows().at(-1).core, CORE);
  const call = s.calls().find((c) => c[0] === "exec" && c.includes("--tree"));
  assert.ok(call.includes("540"));
  assert.equal(call.includes("--machine"), false, "the target CLI must execute its local tree route");
  assert.deepEqual(call.slice(call.indexOf("sh", call.indexOf("--") + 2) + 1),
    ["", "", "t8", ATLAS, s.project, "restart", ATLAS, "--project", s.project, "--tree", "--json", "--force", "--fresh"]);
  assert.ok(!s.calls().some((c) => c[0] === "file" && c[1] === "read" && c.at(-1) === loginsPath(app)));
  assert.deepEqual(keysSent(s.calls()), []);
});

test("linked --tree without an installed CLI fails without ending the lead or its helpers", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const r = s.cli(["restart", "Atlas", ...s.on, "--tree", "--force", "--json"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Automagik is missing on vm; install it there and retry/);
  assert.equal(s.hcState().terminals[0].state, "live");
  assert.equal(s.calls().filter((c) => c[0] === "run" || c[0] === "kill").length, 0);
});

for (const state of ["idle", "working"]) test(`linked restart with helpers offers both actions when the lead is ${state}`, (t) => {
  const helper = atlasPane({ address: "vm/t9", created_ms: 1700000000009, parent: "vm/t8", die_with_parent: true,
    labels: { "worker.of": ATLAS }, status: { state: "working", app: "claude" } });
  const s = scene(t, { terminals: [atlasPane({ status: { state, app: "hermes" } }), helper] });
  exe(join(s.root, "vm-bin/node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  const ledgerDir = join(s.project, ".herdr/app-home/automagik-herdr");
  mkdirSync(ledgerDir, { recursive: true });
  const ledger = join(ledgerDir, "workers.jsonl");
  writeFileSync(ledger, JSON.stringify({ event: "start", kind: "worker", terminal: "t9", core: CORE,
    created_ms: helper.created_ms, worktree: s.project }) + "\n", { mode: 0o600 });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const r = s.cli(["restart", "Atlas", ...s.on, "--fresh", "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().refused, "helpers");
  assert.match(r.json().error, /Restart with its helpers/);
  assert.match(r.json().error, /End helpers and restart/);
  assert.equal(s.calls().filter((c) => c[0] === "run" || c[0] === "kill").length, 0);
  const ok = s.cli(["restart", "Atlas", ...s.on, "--fresh", "--force", "--json"]);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(s.hcState().terminals.some((p) => p.address === "vm/t9"), false, ok.err);
  const end = readJsonLines(ledger).find((row) => row.event === "end");
  assert.deepEqual([end?.terminal, end?.core, end?.created_ms, end?.hc_reason],
    ["t9", CORE, helper.created_ms, "killed"]);
});

test("restart --machine: --continue is refused while another bot's same agent runs in that folder there", (t) => {
  const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" } }), atlasPane({ address: "vm/t9", created_ms: 9 })] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  assert.equal(s.cli(["attach", "Hedge", "vm/t9", ...s.on]).code, 0);
  // No session id: refused unless --force; with --force, refused while another pane shares the folder.
  const missing = s.cli(["restart", "Atlas", ...s.on, "--json"]);
  assert.match(missing.err, /carries no session id/);
  assert.equal(JSON.parse(missing.out || "{}").refused, "session-unknown");
  const r = s.cli(["restart", "Atlas", ...s.on, "--force"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Hedge \(vm\/t9\) also runs Hermes/);
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 0);
});

test("detach --machine: the detach row and the labels off the pane there", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const r = s.cli(["detach", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().detached, r.json().machine], [["t8"], "vm"]);
  assert.deepEqual(s.rows().at(-1).event, "detach");
  assert.ok(s.calls().some((c) => c[0] === "label" && c[1] === "vm/t8" && c.includes("bot=")));
});

test("a machine away: its rows stay as saved (unknown), never ended; start and whois there are refused, not guessed", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  seedCallerLedger({ app: vmApp(s) }, [{ ...s.rows()[0], machine: null }]);
  s.setState((st) => { st.machines[0].state = "disconnected"; });
  const ls = s.cli(["ls", ...s.on, "--json"]);
  assert.equal(ls.code, 1, "the file there can't be read either");
  assert.match(ls.err, /vm/);
  // This computer has no Atlas pane; vm's can't be asked while it is away.
  assert.equal(s.cli(["whois", "--bot", ATLAS, "--json"]).json().terminal, null);
  assert.match(s.cli(["whois", "--bot", ATLAS, "--machine", "vm"]).err, /vm isn't connected/);
  assert.match(s.cli(["whois", "vm/t8"]).err, /vm isn't connected/);
  assert.equal(s.rows().filter((r) => r.event === "end").length, 0, "never ended while away");
  s.setState((st) => { st.machines[0].state = "connected"; });
  assert.equal(s.cli(["whois", "--bot", ATLAS, "--machine", "vm", "--json"]).json().terminal, "t8", "back: as it was");
});

// A project's checkouts on two machines share their bots' ids: Atlas is also bound on this computer (t4).
const localAtlas = (s) => {
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(attachPath(s.app), `${JSON.stringify({ v: 1, event: "attach", bot: ATLAS, project: "/Users/me/atlas", terminal: "t4", core: "fakecore0000",
    created_ms: 4, machine: null, at: "2026-11-01T00:00:00.000Z", by: "attach" })}\n`, { mode: 0o600 });
};
const localPane = { address: "t4", name: "atlas-here", state: "live", created_ms: 4, parent: null, labels: { bot: ATLAS },
  foreground: { argv: ["hermes"], cwd: "/Users/me/atlas" }, status: { state: "idle", app: "hermes" } };
const touched = (calls, t) => calls.filter((c) => ["kill", "label", "send", "keys", "interrupt"].includes(c[0]) && c[1] === t);

test("a same-id bot on this computer is never touched by --machine: start, restart and detach act on that machine's only", (t) => {
  const s = scene(t, { terminals: [atlasPane(), localPane] });
  localAtlas(s);
  const start = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  assert.equal(start.json().terminal, "t100", "started there, not 'already running in t4'");
  const restart = s.cli(["restart", "Atlas", ...s.on, "--force", "--fresh", "--json"]);
  assert.equal(restart.code, 0, restart.err);
  assert.equal(restart.json().replaced, "t100");
  assert.ok(s.calls().some((c) => c[0] === "kill" && c[1] === "vm/t100"));
  const detach = s.cli(["detach", "Atlas", ...s.on, "--json"]);
  assert.equal(detach.code, 0, detach.err);
  assert.deepEqual([detach.json().detached, detach.json().machine], [["t101"], "vm"]);
  assert.deepEqual(touched(s.calls(), "t4"), [], "t4 never killed, relabelled or sent anything");
  assert.equal(s.cli(["whois", "--bot", ATLAS, "--json"]).json().terminal, "t4", "this computer's Atlas still plays t4");
});

test("restart --machine: an old pane whose id is another terminal by the kill is left alone, and says so", (t) => {
  const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" }, labels: {} })] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  s.setState((st) => { const p = st.terminals.find((x) => x.address === "vm/t8"); p.reuseAfterGets = 3; p.reuseCreated = 77; });
  const r = s.cli(["restart", "Atlas", ...s.on, "--fresh"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /vm\/t8 is another terminal now \(its created_ms changed\), so it wasn't ended/);
  assert.deepEqual(s.calls().filter((c) => c[0] === "kill"), []);
});

test("start --machine: hc run that answers no address has its pane ended by name, never left beside the bot's", (t) => {
  const s = scene(t);
  s.setState((st) => { st.runNoAddress = true; });
  const r = s.cli(["start", "Atlas", ...s.on]);
  assert.equal(r.code, 1);
  assert.match(r.err, /gave no terminal address .*the pane it started \(vm\/t100, named atlas\) was ended/);
  assert.ok(s.calls().some((c) => c[0] === "kill" && c[1] === "vm/t100"));
  assert.deepEqual(s.rows(), []);
});

test("restart --machine resumes by id when the pane carries a session (--resume <id>); a label it can't use still meets the shared-folder refusal", (t) => {
  const pane = (extra) => atlasPane({ status: { state: "idle", app: "hermes" }, ...extra });
  const s = scene(t, { terminals: [pane({ labels: { "agent.session": "atlas-sess-1" } }), pane({ address: "vm/t9", created_ms: 9 })] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  assert.equal(s.cli(["attach", "Hedge", "vm/t9", ...s.on]).code, 0);
  const r = s.cli(["restart", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  // RFC 0021: --json masks the session id; what hc ran resumes it by id.
  assert.deepEqual(r.json().argv, ["hermes", "--tui", "--resume", "***"], "its own conversation, by id, though Hedge shares the folder");
  assert.equal(r.json().session, "***");
  assert.equal(r.out.includes("atlas-sess-1"), false);
  const now = s.hcState().terminals.find((x) => x.address === "vm/t100");
  assert.equal(now.labels["agent.session"], "atlas-sess-1", "carried, so the next restart resumes it too");
  // A label that can't be an id ("-x"): no --resume, so still refused while Hedge shares the folder, even with --force.
  const s2 = scene(t, { terminals: [pane({ labels: { "agent.session": "-x" } }), pane({ address: "vm/t9", created_ms: 9 })] });
  assert.equal(s2.cli(["attach", "Atlas", "vm/t8", ...s2.on]).code, 0);
  assert.equal(s2.cli(["attach", "Hedge", "vm/t9", ...s2.on]).code, 0);
  const forced = s2.cli(["restart", "Atlas", ...s2.on, "--force"]);
  assert.equal(forced.code, 1);
  assert.match(forced.err, /Hedge \(vm\/t9\) also runs Hermes/);
  assert.equal(s2.calls().filter((c) => c[0] === "run").length, 0);
});

test("restart --machine #413: codex can't resume a thread whose model provider is gone: one new pane there on a new thread, the old id in the note", (t) => {
  const thread = "0f3c2a4e-1b2d-4c5e-9f60-718293a4b5c6";
  const gone = "Error: model provider example-proxy is no longer configured (modelProviderNotConfigured)";
  const s = scene(t, { terminals: [{ address: "vm/t9", name: null, state: "live", created_ms: 1700000000009, parent: null,
    labels: { "agent.session": thread }, foreground: { argv: ["codex", "resume", thread], name: "codex" }, status: { state: "idle", app: "codex" } }] });
  const file = join(s.project, ".herdr/bots.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(/"agent": "claude"/, '"agent": "codex"'));
  writeFileSync(join(s.root, "vm-bin", "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.equal(s.cli(["attach", "Hedge", "vm/t9", ...s.on]).code, 0);
  s.setState((st) => { st.runQueue = [{ runAs: "exit", screen: `${gone}\n$ ` }]; });
  const r = s.cli(["restart", "Hedge", ...s.on, "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  const runs = s.calls().filter((c) => c[0] === "run");
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0].slice(-2), ["resume", thread], "it tried the thread first");
  assert.ok(!runs[1].includes("resume"), "then a new thread");
  const out = r.json();
  assert.deepEqual([out.mode, out.terminal, out.replaced], ["fresh", "t101", "t9"]);
  assert.equal(out.note, `codex can't resume its thread (***) (vm/t100 said "${gone}"), so it starts on a new one`);
  assert.ok(out.warnings.some((w) => w.includes("its thread (***)")));
  assert.equal(`${r.out}${r.err}`.includes(thread), false, "the thread's id is never printed (RFC 0021)");
  assert.equal(s.hcState().terminals.find((x) => x.address === "vm/t101").labels["agent.session"], undefined);
  assert.ok(s.calls().some((c) => c[0] === "kill" && c[1] === "vm/t9"), "the old pane ends once the new one is up");
});

test("restart --machine #413: Codex's second seat uses a new thread, with no Claude words from a managed machine", (t) => {
  const thread = "0f3c2a4e-1b2d-4c5e-9f60-718293a4b5c6";
  const gone = "Error: model provider example-proxy is no longer configured (modelProviderNotConfigured)";
  const s = scene(t, { accounts: true, terminals: [{ address: "vm/t9", name: null, state: "live", created_ms: 1700000000009, parent: null,
    labels: { "agent.session": thread }, foreground: { argv: ["codex", "resume", thread], name: "codex" }, status: { state: "idle", app: "codex" } }] });
  writeLaunchPlan(s);
  writeLinkedLogin(s);
  const file = join(s.project, ".herdr/bots.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(/"agent": "claude"/, '"agent": "codex"'));
  writeFileSync(join(s.root, "vm-bin", "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.equal(s.cli(["attach", "Hedge", "vm/t9", ...s.on]).code, 0);
  s.setState((st) => { st.runQueue = [{ runAs: "exit", screen: `${gone}\n$ ` }]; });
  const r = s.cli(["restart", "Hedge", ...s.on, "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  const runs = s.calls().filter((c) => c[0] === "run");
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0].slice(-2), ["resume", thread], "it tried the thread first");
  assert.ok(!runs[1].includes("resume"), "then a new thread");
  assert.deepEqual(loginAssignments(runs.flat()), []);
  assert.ok(!s.calls().some((c) => c[0] === "file" && c[1] === "read" && c.at(-1) === loginsPath(vmApp(s))));
  const out = r.json();
  assert.deepEqual([out.mode, out.terminal, out.replaced], ["fresh", "t101", "t9"]);
  assert.equal(out.note, `codex can't resume its thread (***) (vm/t100 said "${gone}"), so it starts on a new one`);
  assert.ok(out.warnings.some((w) => w.includes("its thread (***)")));
  assert.equal(`${r.out}${r.err}`.includes(thread), false, "the thread's id is never printed (RFC 0021)");
  assert.equal(s.hcState().terminals.find((x) => x.address === "vm/t101").labels["agent.session"], undefined);
  assert.ok(s.calls().some((c) => c[0] === "kill" && c[1] === "vm/t9"), "the old pane ends once the new one is up");
});

test("restart --machine of a dsh-tui bot (#598): -c only after a finished turn there; turn 0 or no counter, a new conversation", (t) => {
  const restartAt = (turn, force, labels = {}) => {
    const s = scene(t, { terminals: [{ address: "vm/t9", name: null, state: "live", created_ms: 1700000000009, parent: null, labels,
      ...(turn === undefined ? {} : { turn }), foreground: { argv: ["dsh-tui", "--", "<herdr-bot>\nold"], name: "dsh-tui" },
      status: { state: "idle", app: "dsh-tui" } }] });
    const file = join(s.project, ".herdr/bots.json");
    writeFileSync(file, readFileSync(file, "utf8").replace(/"agent": "claude"/, '"agent": "dsh-tui"'));
    exe(join(s.root, "vm-bin", "dsh-tui"), "#!/bin/sh\nexit 0\n");
    assert.equal(s.cli(["attach", "Hedge", "vm/t9", ...s.on]).code, 0);
    const r = s.cli(["restart", "Hedge", ...s.on, ...(force ? ["--force"] : []), "--json"]);
    assert.equal(r.code, 0, r.err);
    const run = s.calls().filter((c) => c[0] === "run").at(-1);
    return { out: r.json(), err: r.err, words: run.slice(run.indexOf("dsh-tui")) };
  };
  // A finished turn: the id-less -c, which a machine still takes only with --force (continueRefusal).
  for (const turn of [1, 2]) {
    const done = restartAt(turn, true);
    assert.deepEqual(done.words.slice(0, 3), ["dsh-tui", "-c", "--"], `turn ${turn}: ${done.words.join(" ")}`);
  }
  // A known session id resumes by it even at turn 0: the turn guard is for the id-less -c only.
  const SID = "0f3c2a4e-1b2d-4c5e-9f60-718293a4b5c6";
  const byId = restartAt(0, false, { "agent.session": SID });
  assert.deepEqual(byId.words.slice(0, 4), ["dsh-tui", "--resume", SID, "--"], byId.words.join(" "));
  assert.equal(byId.out.note, null);
  for (const turn of [0, undefined]) {
    const fresh = restartAt(turn, false);
    assert.deepEqual(fresh.words.slice(0, 2), ["dsh-tui", "--"], `turn ${turn}: ${fresh.words.join(" ")}`);
    assert.match(fresh.words[2], /^Hedge - <herdr-bot>\n/);
    assert.equal(fresh.out.note, "dsh-TUI has no finished turn in vm/t9 to continue");
    assert.match(fresh.err, /Hedge starts on a new conversation: dsh-TUI has no finished turn in vm\/t9 to continue\./);
    // The sidebar shows --json's warnings only: why it didn't resume is there too (#600 review F3).
    assert.ok(fresh.out.warnings.includes("Hedge starts on a new conversation: dsh-TUI has no finished turn in vm/t9 to continue."), fresh.out.warnings.join("\n"));
  }
});

// ---- the agent's PATH there (#425): herdr-core as a service never read ~/.profile ----

/** What the pane was started with: the argv after hc run's `--`. */
const launched = (s) => { const run = s.calls().find((c) => c[0] === "run"); return run.slice(run.indexOf("--") + 1); };
/** Runs that argv with nothing in its environment, as a pane there would: proof the launch works. */
const pane = (argv) => spawnSync(argv[0], argv.slice(1), { env: {}, encoding: "utf8" });
const execs = (s) => s.calls().filter((c) => c[0] === "exec");
const SAYS = "#!/bin/sh\necho agent ran\n";

/** An agent only the login shell reaches, under an interpreter only it reaches too (codex under node). */
function loginOnly(s, { noise } = {}) {
  rmSync(join(s.root, "vm-bin/hermes"));
  const dir = join(s.root, "vm/.nvm-like/bin");
  mkdirSync(dir, { recursive: true });
  exe(join(dir, "hermes"), "#!/usr/bin/env fakenode\n");
  exe(join(dir, "fakenode"), SAYS);
  s.setState((st) => { st.machines[0].login = { path: `${dir}:/usr/bin:/bin`, noise }; });
  return dir;
}

test("start --machine: an agent only the login shell finds passes the check and the pane gets that PATH, so it really runs", (t) => {
  const s = scene(t);
  const dir = loginOnly(s);
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().warnings, []);
  assert.deepEqual(r.json().argv, ["hermes", "--tui"], "the agent's own words, never rewritten");
  const argv = launched(s);
  assert.equal(argv[0], "/usr/bin/env");
  assert.ok(argv[1].startsWith(`PATH=${dir}:`), argv[1]);
  assert.deepEqual(argv.slice(2), ["hermes", "--tui"]);
  assert.ok(argv[1].includes(join(s.root, "vm-bin")), "what hc's own PATH reached stays reachable");
  assert.equal(pane(argv).stdout, "agent ran\n");
  // Bounded, and only ever on the machine: the login shell's call and the check both.
  for (const c of execs(s).slice(-3)) assert.deepEqual([c[c.indexOf("--timeout") + 1], c[c.indexOf("--on") + 1]], ["10", "vm"]);
});

test("restart --machine: the same check and the same PATH, and the old pane ends only after", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const dir = loginOnly(s);
  const r = s.cli(["restart", "Atlas", ...s.on, "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().argv, ["hermes", "--tui", "--continue"]);
  const argv = launched(s);
  assert.ok(argv[1].startsWith(`PATH=${dir}:`), argv[1]);
  assert.deepEqual(argv.slice(2), ["hermes", "--tui", "--continue"]);
  assert.equal(pane(argv).stdout, "agent ran\n");
  assert.deepEqual(s.calls().map((c) => c[0]).filter((c) => c === "run" || c === "kill"), ["run", "kill"]);
});

test("restart --machine: an agent really missing there is refused and the old pane is left running", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  rmSync(join(s.root, "vm-bin/hermes"));
  const r = s.cli(["restart", "Atlas", ...s.on, "--force"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Hermes[^\n]* \(hermes\) isn't installed on vm/);
  assert.deepEqual(s.calls().filter((c) => c[0] === "run" || c[0] === "kill"), []);
});

test("start --machine: a broken login shell falls back to the user bin folders, for the check and the pane, and says so", (t) => {
  const s = scene(t);
  rmSync(join(s.root, "vm-bin/hermes"));
  mkdirSync(join(s.root, "vm/.local/bin"), { recursive: true });
  exe(join(s.root, "vm/.local/bin/hermes"), SAYS);
  s.setState((st) => { st.machines[0].login = { exit: "1" }; });
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.json().warnings.join(), /vm's login shell gave no PATH, so Hermes starts with the PATH hc runs programs with there/);
  assert.equal(pane(launched(s)).stdout, "agent ran\n");
});

test("start --machine: a login shell that never answers is ended at the bound; ~/.bun/bin still finds the agent", (t) => {
  const s = scene(t);
  rmSync(join(s.root, "vm-bin/hermes"));
  mkdirSync(join(s.root, "vm/.bun/bin"), { recursive: true });
  exe(join(s.root, "vm/.bun/bin/hermes"), SAYS);
  s.setState((st) => { st.execTimedOut = ["-lc"]; });
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.json().warnings.join(), /vm's login shell didn't answer within 10 s/);
  assert.equal(pane(launched(s)).stdout, "agent ran\n");
});

test("start --machine: a stalled login shell over a slow link gets the warning and the fallback, never \"can't be reached\"", (t) => {
  const s = scene(t);
  rmSync(join(s.root, "vm-bin/hermes"));
  mkdirSync(join(s.root, "vm/.bun/bin"), { recursive: true });
  exe(join(s.root, "vm/.bun/bin/hermes"), SAYS);
  // hc's own 10 s plus 6 s of link: past the 15 s a plain hc call gets, inside the 20 s this one does.
  s.setState((st) => { st.execTimedOut = ["-lc"]; });
  const marker = join(s.root, "login-replied");
  const r = s.cli(["start", "Atlas", ...s.on, "--json"], runClock(marker, 16_000, { args: ["exec"], word: '"$s" -lc' }));
  assert.equal(readFileSync(marker, "utf8"), "20000");
  assert.equal(r.code, 0, r.err);
  assert.match(r.json().warnings.join(), /vm's login shell didn't answer within 10 s/);
  assert.equal(pane(launched(s)).stdout, "agent ran\n");
});

test("start --machine: really missing keeps the refusal, whether or not the login shell answered, and nothing runs", (t) => {
  const s = scene(t);
  rmSync(join(s.root, "vm-bin/hermes"));
  const r = s.cli(["start", "Atlas", ...s.on]);
  assert.equal(r.code, 1);
  assert.match(r.err, /\(hermes\) isn't installed on vm, or isn't on the PATH hc runs programs with there, its login shell's PATH, ~\/\.local\/bin or ~\/\.bun\/bin\./);
  s.setState((st) => { st.execTimedOut = ["-lc"]; });
  const slow = s.cli(["start", "Atlas", ...s.on]);
  assert.equal(slow.code, 1);
  assert.match(slow.err, /isn't installed on vm.*\(vm's login shell didn't answer within 10 s\)\./);
  assert.deepEqual(s.calls().filter((c) => c[0] === "run"), []);
});

test("start --machine: a profile that prints to stdout is only text: its lines are never run, and never reach the PATH", (t) => {
  const s = scene(t);
  const canary = join(s.root, "ran-profile-output");
  const dir = loginOnly(s, { noise: `Welcome to vm!\nPATH=/evil:/bin\n$(touch ${canary})\n\`touch ${canary}\`\ntouch ${canary}; am-path-0-from/evil\n` });
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().warnings, [], "the marker's line was found past the noise");
  const argv = launched(s);
  assert.ok(argv[1].startsWith(`PATH=${dir}:`), argv[1]);
  assert.ok(!argv[1].includes("evil") && !argv[1].includes("Welcome"), argv[1]);
  assert.equal(existsSync(canary), false);
});

test("start --machine: an agent whose interpreter a pane there couldn't find is refused, never a dead pane", (t) => {
  const s = scene(t);
  rmSync(join(s.root, "vm-bin/hermes"));
  exe(join(s.root, "vm-bin/hermes"), "#!/usr/bin/env no-such-runtime\n");
  const r = s.cli(["start", "Atlas", ...s.on]);
  assert.equal(r.code, 1);
  assert.match(r.err, /runs under no-such-runtime, which isn't on the PATH a pane on vm gets/);
  assert.deepEqual(s.calls().filter((c) => c[0] === "run"), []);
});

test("start --machine: a slow login shell's interpreter refusal says the shell was quiet, as the missing refusal does", (t) => {
  const s = scene(t);
  rmSync(join(s.root, "vm-bin/hermes"));
  exe(join(s.root, "vm-bin/hermes"), "#!/usr/bin/env no-such-runtime\n");
  s.setState((st) => { st.execTimedOut = ["-lc"]; });
  const r = s.cli(["start", "Atlas", ...s.on]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Put no-such-runtime on the PATH of vm's login shell \(vm's login shell didn't answer within 10 s\)\./);
  assert.deepEqual(s.calls().filter((c) => c[0] === "run"), []);
});

test("start --machine: a working machine keeps hc's copy of the agent and its interpreter, whatever the login shell's PATH shadows", (t) => {
  const s = scene(t);
  const login = join(s.root, "vm/login-bin");
  mkdirSync(login);
  exe(join(s.root, "vm-bin/hermes"), "#!/usr/bin/env fakenode\n");
  exe(join(s.root, "vm-bin/fakenode"), SAYS);
  exe(join(login, "hermes"), "#!/usr/bin/env no-such-runtime\n");
  exe(join(login, "fakenode"), "#!/bin/sh\nexit 1\n");
  s.setState((st) => { st.machines[0].login = { path: `${login}:/usr/bin:/bin` }; });
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch((r.json().warnings ?? []).join(), /login shell/);
  assert.equal(pane(launched(s)).stdout, "agent ran\n");
});

test("start --machine: a machine that stops answering is refused as unreachable, asked once, and nothing runs", (t) => {
  const s = scene(t);
  s.setState((st) => { st.execUnanswered = ["sh"]; });
  const r = s.cli(["start", "Atlas", ...s.on]);
  assert.equal(r.code, 1);
  assert.match(r.err, /vm can't be reached: vm stopped answering/);
  assert.doesNotMatch(r.err, /isn't installed/);
  assert.deepEqual(s.calls().filter((c) => c[0] === "run"), []);
  assert.equal(execs(s).filter((c) => c.includes("sh")).length, 1, "no second wait on a machine that is away");
});

for (const [command, program, name] of [["start", "sh", "Atlas"], ["stop", "test", "Hedge"], ["rm", "git", "Hedge"]]) {
  test(`#2300 ${command} codes an unreachable machine when ${program} gets no answer`, (t) => {
    const s = scene(t);
    s.setState((st) => { st.execUnanswered = [program]; });
    const r = s.cli([command, name, ...s.on, "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.err, "am: vm can't be reached: vm stopped answering\n");
    assert.ok(r.out, `${command} returns refusal detail`);
    assert.equal(r.json().error, r.err.trimEnd().slice(4));
    assert.equal(r.json().refused, "machine-unreachable", command);
    noLaunchOrKill(s);
  });
}

test("#2300 a linked Start past the deadline returns a refusal code and plain menu copy", (t) => {
  const s = scene(t);
  const r = s.cli(["start", "Atlas", ...s.on, "--json"], { AUTOMAGIK_HERDR_DEADLINE: "1" });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /^am: Only 0 s .*nothing was started\. Start it from a terminal: am start /);
  assert.ok(r.out, "the refusal has JSON detail");
  const { error, refused } = r.json();
  assert.equal(r.err, `am: ${error}\n`);
  assert.equal(refused, "start-deadline");
  assert.equal(menuError(error, "Start", refused), "Herdr ran out of time before it could start the bot. Start it from a terminal.");
  noLaunchOrKill(s);
});

test("start --machine under the sidebar's 30 s deadline (#444): too little left -> nothing started, the terminal command; enough -> started", (t) => {
  const s = scene(t);
  // The margin: hc run and at most two more calls at DEADLINE_CALL_MS each, 1 s for the row and the exit.
  assert.equal(DEADLINE_MARGIN_MS, 3 * DEADLINE_CALL_MS + 1000);
  const late = s.cli(["start", "Atlas", ...s.on], { AUTOMAGIK_HERDR_DEADLINE: String(Date.now() + 5000) });
  assert.equal(late.code, 1, late.err);
  assert.match(late.err, /Only \d s of this Herdr's 30 s limit for the sidebar's programs was left, and starting Atlas on vm needs 20 s to finish once its pane starts, so nothing was started\. /);
  assert.ok(late.err.trim().endsWith(`Start it from a terminal: am start ${ATLAS} --project ${s.project} --machine vm`), late.err);
  assert.equal((DEADLINE_MARGIN_MS + DEADLINE_PLACE_MS) / 1000, 20);
  assert.deepEqual(s.calls().filter((c) => c[0] === "run"), []);
  assert.deepEqual(s.rows(), []);
  // With the whole 30 s ahead the start goes on: hc run there, and its row.
  const r = s.cli(["start", "Atlas", ...s.on, "--json"], { AUTOMAGIK_HERDR_DEADLINE: String(Date.now() + 30_000) });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 1);
  assert.deepEqual(s.rows().map((x) => [x.event, x.terminal, x.machine]), [["attach", "t100", "vm"]]);
});

// ---- #612: this computer's programs.json override, and a linked machine that lacks it ----

/**
 * Hedge on dsh-tui there, with an override in this computer's programs.json: "skipped" (an
 * absolute run only this computer has), "there" (one both have) or null (no override). `shipped`:
 * vm has the shipped dsh-tui. `override` on the result is the override's first word.
 */
function dshTuiScene(t, { terminals = [], override = null, shipped = true, guard = true, pack: packName = "vm-pack" } = {}) {
  const s = scene(t, { terminals });
  const file = join(s.project, ".herdr/bots.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(/"agent": "claude"/, '"agent": "dsh-tui"'));
  if (shipped) exe(join(s.root, "vm-bin", "dsh-tui"), "#!/bin/sh\nexit 0\n");
  if (guard) {
    const pack = join(s.root, packName);
    mkdirSync(join(pack, "bin"), { recursive: true });
    mkdirSync(join(pack, "guard"), { recursive: true });
    exe(join(pack, "bin", "automagik-herdr"), "#!/bin/sh\nexit 0\n");
    exe(join(pack, "guard", "hc"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(pack, "hcGuard.mjs"), "// remote guard\n");
    symlinkSync(join(pack, "bin", "automagik-herdr"), join(s.root, "vm-bin", "automagik-herdr"));
    s.remoteGuard = join(pack, "guard");
  }
  if (override) {
    const path = override === "there" ? join(s.root, "vm-bin", "dsh-tui-custom") : join(s.root, "only-this-computer", "dsh-tui");
    if (override === "there") exe(path, "#!/bin/sh\nexit 0\n");
    s.override = path;
    writeFileSync(join(s.app, "programs.json"), JSON.stringify({ programs: { "dsh-tui": { run: [path, "--local"] } } }));
  }
  return s;
}

// ---- #955: the `hc kill` shim on a linked machine, for every agent but dsh-tui ----

/** An automagik-herdr on vm's pane PATH with the shim beside it, as an install there has. */
function shimOnVm(s) {
  const pack = join(s.root, "vm-shim-pack");
  for (const d of ["bin", "hc-kill"]) mkdirSync(join(pack, d), { recursive: true });
  exe(join(pack, "bin", "automagik-herdr"), "#!/bin/sh\nexit 0\n");
  exe(join(pack, "hc-kill", "hc"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(pack, "hcGuard.mjs"), "// remote guard\n");
  symlinkSync(join(pack, "bin", "automagik-herdr"), join(s.root, "vm-bin", "automagik-herdr"));
  return join(pack, "hc-kill");
}

test("start --machine (#955): a Claude bot gets that machine's hc kill shim first on its PATH, never this computer's, and no warning", (t) => {
  const s = scene(t);
  packAt(vmApp(s));
  const shim = shimOnVm(s);
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.raw().warnings, []);
  const argv = startedWith(s);
  const pathWord = argv.find((word) => word.startsWith("PATH="));
  assert.ok(pathWord.startsWith(`PATH=${shim}:`), pathWord);
  assert.equal(pathWord.includes(KILL_GUARD_DIR), false, "not this computer's shim folder");
});

test("start --machine (#955): a machine with no hc kill shim starts the bot without it and says so once", (t) => {
  const s = scene(t);
  packAt(vmApp(s));
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const said = r.raw().warnings;
  assert.equal(said.length, 1, said.join("\n"));
  assert.match(said[0], /^Hedge runs on vm without the hc kill shim \(#955\): no automagik-herdr with hc-kill\/hc and hcGuard\.mjs beside it was found on its pane PATH; nothing there stops its hc kill\.$/);
  const pathWord = startedWith(s).find((word) => word.startsWith("PATH="));
  assert.equal(pathWord.split(":").some((dir) => dir.endsWith("/hc-kill")), false, pathWord);
});

const shippedWarning = (w, s) => /^dsh-TUI starts on vm from its shipped run \(dsh-tui\), skipping the programs\.json override here \(/
  .test(w) && w.includes(s.override) && w.includes("which isn't installed there.");

test("start --machine #612: the override isn't there but the shipped run is: the shipped run starts, with one warning naming both", (t) => {
  const s = dshTuiScene(t, { override: "skipped" });
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual(out.argv.slice(0, 2), ["dsh-tui", "--"], "the shipped run, then dsh-tui's own briefing separator");
  assert.equal(out.argv.includes("--local"), false, "the skipped override's words are not run");
  assert.equal(out.warnings.length, 1, out.warnings.join("\n"));
  assert.ok(shippedWarning(out.warnings[0], s), out.warnings[0]);
  assert.ok(s.calls().find((c) => c[0] === "run").includes("dsh-tui"));
});

test("start --machine #612: both there: the override is used as it is, and no warning", (t) => {
  const s = dshTuiScene(t, { override: "there" });
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual(out.argv.slice(0, 2), [s.override, "--local"], "the override, its own words kept");
  assert.deepEqual(out.warnings, []);
  assert.ok(s.calls().find((c) => c[0] === "run").includes(s.override));
});

test("start --machine #612: neither there: refused, naming the override and the shipped run; nothing runs", (t) => {
  const s = dshTuiScene(t, { override: "skipped", shipped: false });
  const r = s.cli(["start", "Hedge", ...s.on]);
  assert.equal(r.code, 1);
  assert.match(r.err, /dsh-TUI \(.+only-this-computer\/dsh-tui\) isn't installed on vm/);
  assert.ok(r.err.includes(`its shipped run (dsh-tui) isn't either`), r.err);
  assert.deepEqual(s.calls().filter((c) => c[0] === "run"), []);
});

test("start --machine of a dsh-tui bot uses the guard on that machine and says so in the briefing", (t) => {
  const s = dshTuiScene(t);
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  const run = s.calls().find((c) => c[0] === "run");
  const pathWord = run[run.indexOf("--") + 2];
  assert.ok(pathWord.startsWith(`PATH=${s.remoteGuard}:`), pathWord);
  assert.equal(pathWord.startsWith(`PATH=${GUARD_DIR}:`), false, "not this computer's guard folder");
  assert.match(out.argv.join("\n"), /deny-by-default hc guard/);
  assert.deepEqual(out.warnings, []);
});

/** A dsh-tui start without the folder guard: no PATH guard, no paragraph, one #624 warning saying why. */
function noGuardStart(t, options, context) {
  const s = dshTuiScene(t, options);
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, `${context}: ${r.err}`);
  const out = r.json();
  const run = s.calls().find((c) => c[0] === "run");
  const pathWord = run[run.indexOf("--") + 2];
  assert.equal(pathWord.split(":").some((dir) => dir.endsWith("/guard")), false, pathWord);
  assert.doesNotMatch(out.argv.join("\n"), /deny-by-default hc guard/);
  const said = out.warnings.filter((w) => /#624/.test(w) && /guard/.test(w));
  assert.equal(said.length, 1, out.warnings.join("\n"));
  return said[0];
}

test("start --machine of a dsh-tui bot without a usable guard omits it and gives one #624 warning", (t) => {
  for (const [name, options, reason] of [
    ["missing", { guard: false }, /no automagik-herdr with guard\/hc and hcGuard\.mjs beside it was found/],
    ["space", { pack: "vm pack" }, /space or a colon/],
    ["colon", { pack: "vm:pack" }, /space or a colon/],
  ]) {
    const warning = noGuardStart(t, options, name);
    assert.match(warning, reason, name);
    assert.doesNotMatch(warning, /probe could not run/, name);
  }
});

test("start --machine of a dsh-tui bot: a failed guard probe is named as failed, not as a missing guard", (t) => {
  const s = dshTuiScene(t);
  s.setState((st) => { st.execTimedOut = ["automagik-herdr"]; st.machines[0].uname = "Darwin arm64"; });
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  const said = out.warnings.filter((w) => /#624/.test(w) && /guard/.test(w));
  assert.equal(said.length, 1, out.warnings.join("\n"));
  assert.match(said[0], /guard probe could not run there/);
  assert.doesNotMatch(said[0], /no automagik-herdr/);
});

test("restart --machine #612: an argv built from the table gets the same fallback, and one warning", (t) => {
  const pane = { address: "vm/t9", name: null, state: "live", created_ms: 1700000000009, parent: null, labels: {},
    turn: 1, foreground: { argv: ["dsh-tui", "--", "<herdr-bot>\nold"], name: "dsh-tui" }, status: { state: "idle", app: "dsh-tui" } };
  const s = dshTuiScene(t, { terminals: [pane], override: "skipped" });
  assert.equal(s.cli(["attach", "Hedge", "vm/t9", ...s.on]).code, 0);
  const r = s.cli(["restart", "Hedge", ...s.on, "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual(out.argv.slice(0, 2), ["dsh-tui", "-c"], "the shipped run with dsh-tui's own -c");
  assert.equal(out.argv.includes("--local"), false);
  assert.ok(out.warnings.some((w) => shippedWarning(w, s)), out.warnings.join("\n"));
  assert.ok(s.calls().some((c) => c[0] === "kill" && c[1] === "vm/t9"), "the old pane ends once the new one runs");
});

// ---- #1033: on macOS, a core with no login keychain access (security show-keychain-info fails) is refused before hc run, kill or file writes ----

test("start and restart --machine (#1033): on Darwin when security show-keychain-info fails, refused with the keychain/Aqua hint before hc run, kill or writing files; exit 0 succeeds", (t) => {
  const s = agyScene(t);
  packAt(vmApp(s));
  const vmBin = join(s.root, "vm-bin");
  const denied = "security: SecKeychainCopySettings <NULL>: User interaction is not allowed.";
  exe(join(vmBin, "uname"), "#!/bin/sh\necho Darwin\n");
  exe(join(vmBin, "security"), `#!/bin/sh\nif [ "$1" = show-keychain-info ]; then\n  echo "${denied}" >&2\n  exit 36\nfi\nexit 2\n`);
  s.setState((st) => {
    st.machines[0].uname = "Darwin arm64";
    st.terminals.push(atlasPane({ cwd: s.project, foreground: { argv: ["agy"], name: "agy" }, status: { state: "idle", app: "agy" } }));
  });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const beforeCalls = s.calls().length;

  for (const args of [
    ["start", "Hedge", ...s.on],
    ["restart", "Atlas", ...s.on, "--force"],
  ]) {
    const r = s.cli(args);
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.err, /herdr-core on vm has no access to the macOS login keychain: "security show-keychain-info" failed \(security: SecKeychainCopySettings <NULL>: User interaction is not allowed\.\)/);
    assert.match(r.err, /no Claude Code or gh login/);
    assert.match(r.err, /security show-keychain-info/);
    assert.match(r.err, /hc server status/);
  }

  // Also check `start --machine` of an Antigravity bot when not attached:
  assert.equal(s.cli(["detach", "Atlas", ...s.on]).code, 0);
  const startAgy = s.cli(["start", "Atlas", ...s.on]);
  assert.equal(startAgy.code, 1);
  assert.match(startAgy.err, /herdr-core on vm has no access to the macOS login keychain: "security show-keychain-info" failed/);
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);

  // Refused before running hc run, killing the old pane, or writing agySettings / briefing / hook files:
  const since = s.calls().slice(beforeCalls);
  assert.deepEqual(since.filter((c) => c[0] === "run" || c[0] === "kill"), []);
  assert.equal(s.hcState().terminals.find((x) => x.address === "vm/t8")?.state, "live", "vm/t8 is untouched");
  assert.equal(existsSync(agySeatFile(s)), false, "agySettings was not written before agentThere refused");
  assert.deepEqual(briefedIn(vmApp(s)), [], "no briefing file written");
  assert.equal(existsSync(join(s.project, ".claude")), false, "no hook written");

  // Once security show-keychain-info exits 0, start and restart both succeed:
  exe(join(vmBin, "security"), '#!/bin/sh\n[ "$1" = show-keychain-info ] && exit 0\nexit 2\n');
  const started = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(started.code, 0, started.err);
  assert.equal(started.json().terminal, "t100");
  assert.equal(briefedIn(vmApp(s)).length, 1);

  const restarted = s.cli(["restart", "Atlas", ...s.on, "--force", "--json"]);
  assert.equal(restarted.code, 0, restarted.err);
  assert.deepEqual([restarted.json().terminal, restarted.json().replaced], ["t101", "t8"]);
  assert.equal(existsSync(agySeatFile(s)), true);
  assert.ok(s.calls().some((c) => c[0] === "kill" && c[1] === "vm/t8"));
});

test("linked --tree requires the explicit immediate choice instead of leaving an unattended remote queue", (t) => {
  const s = scene(t, { terminals: [atlasPane({ status: { state: "working" } })] });
  const r = s.cli(["restart", "Atlas", ...s.on, "--tree", "--json"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /--tree --force/);
  assert.equal(s.calls().some((c) => c[0] === "run" || c[0] === "kill" || c.includes("--tree")), false);
});

for (const failure of ["timeout", "invalid-reply"]) test(`linked tree ${failure}: no automatic retry or controller kill`, (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  if (failure === "timeout") s.setState((state) => { state.execTimedOut = ["shift 5"]; });
  else exe(join(s.root, "vm-bin", "automagik-herdr"), `#!/bin/sh\nprintf '%s\\n' '{"terminal":"../other"}'\n`);
  const r = s.cli(["restart", "Atlas", ...s.on, "--tree", "--force", "--json"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /inspect its panes before retrying/);
  if (failure === "invalid-reply") assert.match(r.err, /returned an invalid pane/, "the shape check answers, not the later pane lookup");
  assert.equal(s.calls().filter((c) => c[0] === "exec" && c.includes("--tree")).length, 1);
  assert.equal(s.calls().some((c) => c[0] === "run" || c[0] === "kill"), false);
  assert.equal(s.rows().at(-1).terminal, "t8");
});

test("linked tree reply naming a live pane that is not the bot's replacement: not confirmed, no ledger move or kill", (t) => {
  const stranger = atlasPane({ address: "vm/t9", created_ms: 1700000000009 });
  const s = scene(t, { terminals: [atlasPane(), stranger] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  exe(join(s.root, "vm-bin", "automagik-herdr"), `#!/bin/sh\nprintf '%s\\n' '{"terminal":"t9"}'\n`);
  const r = s.cli(["restart", "Atlas", ...s.on, "--tree", "--force", "--json"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /its replacement pane could not be confirmed/);
  assert.equal(s.calls().some((c) => c[0] === "run" || c[0] === "kill"), false);
  assert.equal(s.rows().at(-1).terminal, "t8", "the controller attachment stays on the old pane");
});

// ---- #1173: a linked machine's model pins are checked against that machine, not this one ----

/** A Codex model cache in `home` (models.js reads `~/.codex/models_cache.json`). */
const seedCodexModels = (home, slugs) => {
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex/models_cache.json"), JSON.stringify({ models: slugs.map((slug) => ({ slug })) }));
};
/** Hedge stored as a Codex bot with `model` (null: no pin), on vm. */
const hedgeAsCodex = (s, model = null) => {
  const file = JSON.parse(readFileSync(join(s.project, ".herdr/bots.json"), "utf8"));
  const hedge = file.bots.find((b) => b.id === HEDGE);
  hedge.agent = "codex";
  if (model) hedge.model = model; else delete hedge.model;
  writeFileSync(join(s.project, ".herdr/bots.json"), JSON.stringify(file));
};
const codexRunWords = (s) => {
  const run = s.calls().filter((c) => c[0] === "run").at(-1);
  return agentPart(run.slice(run.indexOf("--") + 1));
};

test("#1173 linked Codex launches use pins from the target's cache", (t) => {
  for (const [name, running, pin, flags] of [
    ["start", false, "codex-target-only", []],
    ["restart with a stored pin", true, "codex-target-only", []],
    ["restart with a requested pin", true, undefined, ["--model", "codex-target-only"]],
    ["restart with an explicit agent and pin", true, undefined, ["--agent", "codex", "--model", "codex-target-only"]],
  ]) {
    const terminals = running ? [{ address: "vm/t9", name: null, state: "live", created_ms: 1700000000009, parent: null,
      labels: { bot: HEDGE }, foreground: { argv: ["codex"], name: "codex" }, status: { state: "idle", app: "codex" } }] : [];
    const s = scene(t, { terminals });
    seedCodexModels(s.home, ["codex-local-only"]);
    seedCodexModels(join(s.root, "vm"), ["codex-target-only"]);
    exe(join(s.root, "vm-bin", "codex"), "#!/bin/sh\nexit 0\n");
    hedgeAsCodex(s, pin);
    if (running) {
      const attached = s.cli(["attach", "Hedge", "vm/t9", ...s.on]);
      assert.equal(attached.code, 0, `${name}: ${attached.err}`);
    }
    const r = s.cli([running ? "restart" : "start", "Hedge", ...s.on, ...flags, ...(running ? ["--force"] : []), "--json"]);
    assert.equal(r.code, 0, `${name}: ${r.err}`);
    const words = codexRunWords(s);
    const at = words.indexOf("--model");
    assert.ok(at > 0, words.join(" "));
    assert.equal(words[at + 1], "codex-target-only", name);
  }
});

/** A Claude settings default in `home` (models.js reads `~/.claude/settings.json`). */
const seedClaudeModel = (home, model) => {
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ model }));
};
/** Hedge stored as a Claude bot with `model` (null: no pin), on vm. */
const hedgeAsClaude = (s, model = null) => {
  const file = JSON.parse(readFileSync(join(s.project, ".herdr/bots.json"), "utf8"));
  const hedge = file.bots.find((b) => b.id === HEDGE);
  hedge.agent = "claude";
  if (model) hedge.model = model; else delete hedge.model;
  writeFileSync(join(s.project, ".herdr/bots.json"), JSON.stringify(file));
};
const claudeRunWords = (s) => {
  const run = s.calls().filter((c) => c[0] === "run").at(-1);
  return agentPart(run.slice(run.indexOf("--") + 1));
};

test("#1173 linked Claude Start carries a stored pin with or without target settings", (t) => {
  for (const targetSettings of [true, false]) {
    const s = scene(t);
    seedClaudeModel(s.home, "claude-local-only");
    if (targetSettings) seedClaudeModel(join(s.root, "vm"), "claude-target-only");
    hedgeAsClaude(s, "claude-target-only");
    const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
    assert.equal(r.code, 0, `target settings: ${targetSettings}, exit ${r.code}: ${r.err}`);
    const words = claudeRunWords(s);
    const at = words.indexOf("--model");
    assert.ok(at > 0, words.join(" "));
    assert.equal(words[at + 1], "claude-target-only");
  }
});

test("#1173 restart --machine keeps a stored Claude pin only the target's settings name", (t) => {
  const s = scene(t, { terminals: [{ address: "vm/t9", name: null, state: "live",
    created_ms: 1700000000009, parent: null, labels: { bot: HEDGE },
    foreground: { argv: ["claude"], name: "claude" },
    status: { state: "idle", app: "claude" } }] });
  s.setState((st) => { st.terminals[0].foreground.cwd = s.project; });
  seedClaudeModel(s.home, "claude-local-only");
  seedClaudeModel(join(s.root, "vm"), "claude-target-only");
  hedgeAsClaude(s, "claude-target-only");
  const a = s.cli(["attach", "Hedge", "vm/t9", ...s.on]);
  assert.equal(a.code, 0, `${a.err}\n${a.out}`);
  const r = s.cli(["restart", "Hedge", ...s.on, "--force", "--json"]);
  assert.equal(r.code, 0, `exit ${r.code}: ${r.err}`);
  const words = claudeRunWords(s);
  const at = words.indexOf("--model");
  assert.ok(at > 0, words.join(" "));
  assert.equal(words[at + 1], "claude-target-only");
});

// #1634: the caller ledger is not the target's inventory. All observations below
// use the existing fake linked filesystem/HC transport, with no real machine calls.
function seedCallerLedger(s, rows = []) {
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(attachPath(s.app), rows.map((row) => JSON.stringify(row) + "\n").join(""), { mode: 0o600 });
}
function linkedRow(s, extra = {}) {
  return { v: 1, event: "attach", bot: ATLAS, project: s.project, terminal: "t8", core: CORE,
    created_ms: 1700000000008, machine: "vm", at: "2026-11-18T00:00:00.000Z", by: "attach", ...extra };
}

function nativeRestart(t, { status = null, label = ATLAS, confirmed = true, caller = "absent" } = {}) {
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

for (const [action, caller, status, flags, agent, mode] of [
  ["Restart", "absent", null, [], "hermes", "resume"],
  ["New conversation", "empty", { state: "done", app: "hermes" }, ["--fresh"], "hermes", "fresh"],
  ["Restart on another agent", "empty", { state: "done", app: "hermes" }, ["--agent", "claude"], "claude", "swap"],
]) test(`native linked bot: ${action} with an ${caller} caller ledger`, (t) => {
  const s = nativeRestart(t, { caller, status });
  const r = s.cli(["restart", ATLAS, ...s.on, ...flags, "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual([out.machine, out.replaced, out.agent, out.mode], ["vm", "t8", agent, mode]);
  assert.equal(s.hcState().terminals.some((p) => p.address === "vm/t8" && p.state === "live"), false);
  const target = heldIn(foldAttach(s.targetRows()), ATLAS);
  const mirror = heldIn(foldAttach(s.rows()), ATLAS, CORE);
  assert.deepEqual([target.terminal, target.created_ms], [out.terminal, mirror.created_ms]);
  assert.deepEqual([mirror.terminal, mirror.machine, mirror.by], [out.terminal, "vm", "import"]);
  if (caller === "absent") {
    unlinkSync(s.targetLedger);
    const retry = s.cli(["restart", ATLAS, ...s.on, "--force", "--fresh", "--json"]);
    assert.equal(retry.code, 1, retry.err);
    assert.equal(retry.json().refused, "target-ledger-mismatch");
    assert.equal(retry.json().terminal, `vm/${out.terminal}`);
    assert.equal(s.rows().at(-1).terminal, out.terminal);
  }
  noLaunchOrKill(s);
});

for (const conflict of ["bot attached elsewhere", "pane attached to another bot", "pinned pane attached to another bot"]) test(
  `Fable: a caller binding cannot override the target ledger (${conflict})`, (t) => {
  const s = nativeRestart(t, { confirmed: false, caller: "bound", status: { state: "idle", app: "hermes" } });
  const other = atlasPane({ address: "vm/t9", created_ms: 1700000000009, labels: { bot: HEDGE } });
  s.setState((state) => state.terminals.push(other));
  const row = linkedRow(s, conflict === "bot attached elsewhere"
    ? { terminal: "t9", created_ms: other.created_ms, machine: null } : { bot: HEDGE, machine: null });
  seedCallerLedger({ app: vmApp(s) }, [row]);
  const before = s.hcState().terminals;
  const shown = conflict.startsWith("pinned") ? ["--expect-pane", `${CORE}/t8/${linkedRow(s).created_ms}`] : [];
  const r = s.cli(["restart", ATLAS, ...s.on, ...shown, "--force", "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "target-ledger-mismatch");
  assert.equal(r.json().terminal, "vm/t8");
  assert.match(r.json().error, /inspect.*on vm/i);
  assert.deepEqual(s.targetRows(), [row]);
  assert.equal(s.rows().at(-1).terminal, "t8");
  assert.deepEqual(s.hcState().terminals, before);
  noLaunchOrKill(s);
});

test("Fable: a target ledger cannot confirm a caller row with an unknown writer", (t) => {
  const s = nativeRestart(t, { confirmed: false, status: { state: "idle", app: "hermes" } });
  seedCallerLedger(s, [linkedRow(s, { by: "unknown" })]);
  const before = s.hcState().terminals;
  const r = s.cli(["restart", ATLAS, ...s.on, "--force", "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "target-ledger-mismatch");
  assert.equal(r.json().terminal, "vm/t8");
  assert.deepEqual(s.hcState().terminals, before);
  noLaunchOrKill(s);
});

test("Fable: an imported binding without a target ledger asks to verify the attachment", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: ATLAS }, status: { state: "idle", app: "hermes" } })] });
  seedCallerLedger(s, [linkedRow(s, { by: "import" })]);
  const r = s.cli(["restart", ATLAS, ...s.on, "--force", "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "target-ledger-mismatch");
  assert.equal(r.json().terminal, "vm/t8");
  assert.doesNotMatch(r.json().error, /does not match the target ledger/i);
  assert.match(r.json().error, /inspect.*on vm/i);
  noLaunchOrKill(s);
});

for (const [waiting, status, screen] of [
  ["blocked status", "blocked"],
  ["an approval dialog at idle", "idle", "Are you sure?\n[y/n]"],
  ["a rate-limit dialog at idle", "idle", "❯ \n1 background task\nRate limit reached\nYour limit resets in 2 hours.\n❯ 1. Wait until it resets\n  2. Upgrade your plan"],
]) test(`Neon: caller-confirmed restart waits for ${waiting} unless forced`, (t) => {
  const old = atlasPane({ labels: { bot: ATLAS }, status: { state: status, app: "hermes" }, screen });
  const other = atlasPane({ address: "vm/t9", created_ms: 1700000000009, labels: { bot: HEDGE } });
  const s = scene(t, { terminals: [old, other] });
  seedCallerLedger(s, [linkedRow(s, { by: "start" })]);
  seedCallerLedger({ app: vmApp(s) });
  const before = s.hcState().terminals;
  const args = ["restart", ATLAS, ...s.on, "--fresh", "--json"];
  const refused = s.cli(args);
  assert.equal(refused.code, 1, refused.err);
  assert.equal(refused.json().refused, "working");
  assert.equal(refused.json().terminal, "vm/t8");
  assert.deepEqual(s.hcState().terminals, before);
  noLaunchOrKill(s);
  const forced = s.cli([...args, "--force"]);
  assert.equal(forced.code, 0, forced.err);
  assert.equal(forced.json().replaced, "t8");
  assert.deepEqual(s.hcState().terminals.filter((p) => p.state === "live").map((p) => p.address).sort(),
    [`vm/${forced.json().terminal}`, "vm/t9"].sort());
});

for (const [ledger, pin] of [["empty", false], ["unrelated", false], ["empty", true]]) test(
  `Fable: caller start then fresh restart with an ${ledger} target ledger${pin ? " and a pane pin" : ""}`, (t) => {
  const s = scene(t);
  const rows = ledger === "empty" ? [] : [linkedRow(s, { bot: HEDGE, terminal: "t77", machine: null })];
  seedCallerLedger({ app: vmApp(s) }, rows);
  const start = s.cli(["start", ATLAS, ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  const started = s.rows().at(-1);
  assert.equal(started.by, "start");
  const old = `vm/${started.terminal}`;
  s.setState((state) => { state.terminals.find((p) => p.address === old).status = { state: "idle", app: "hermes" }; });
  const shown = pin ? ["--expect-pane", `${CORE}/${started.terminal}/${started.created_ms}`] : [];
  const r = s.cli(["restart", ATLAS, ...s.on, ...shown, "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().machine, r.json().replaced, r.json().mode], ["vm", started.terminal, "fresh"]);
  assert.deepEqual(s.hcState().terminals.filter((p) => p.state === "live").map((p) => p.address), [`vm/${r.json().terminal}`]);
});

for (const stale of ["finished", "gone"]) test(`Fable A7b: caller restart ignores a target row whose pane is ${stale}`, (t) => {
  const ended = atlasPane({ address: "vm/t9", created_ms: 1700000000009, state: "finished", labels: { bot: ATLAS } });
  const s = scene(t, { terminals: stale === "finished" ? [ended] : [] });
  seedCallerLedger({ app: vmApp(s) }, [linkedRow(s, { terminal: "t9", created_ms: ended.created_ms, machine: null })]);
  const start = s.cli(["start", ATLAS, ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  const old = start.json().terminal;
  assert.equal(s.rows().at(-1).by, "start");
  s.setState((state) => { state.terminals.find((p) => p.address === `vm/${old}`).status = { state: "idle", app: "hermes" }; });
  const r = s.cli(["restart", ATLAS, ...s.on, "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().replaced, old);
  assert.deepEqual(s.hcState().terminals.filter((p) => p.state === "live").map((p) => p.address), [`vm/${r.json().terminal}`]);
});

test("Fable A7: caller restart works after a target-confirmed replacement has ended", (t) => {
  const s = nativeRestart(t, { status: { state: "idle", app: "hermes" } });
  const args = ["restart", ATLAS, ...s.on, "--fresh", "--json"];
  const native = s.cli(args);
  assert.equal(native.code, 0, native.err);
  const ended = native.json().terminal;
  assert.equal(s.targetRows().at(-1).terminal, ended);
  assert.equal(s.rows().at(-1).by, "import");
  s.setState((state) => { state.terminals.find((p) => p.address === `vm/${ended}`).state = "finished"; });
  const start = s.cli(["start", ATLAS, ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  const old = start.json().terminal;
  assert.notEqual(old, ended);
  assert.equal(s.rows().at(-1).by, "start");
  s.setState((state) => { state.terminals.find((p) => p.address === `vm/${old}`).status = { state: "idle", app: "hermes" }; });
  const r = s.cli(args);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().replaced, old);
  assert.deepEqual(s.hcState().terminals.filter((p) => p.state === "live").map((p) => p.address), [`vm/${r.json().terminal}`]);
});

test("Fable: caller-attached lead restarts with its helper when the target ledger exists", (t) => {
  const s = nativeRestart(t, { confirmed: false, status: { state: "idle", app: "hermes" } });
  const session = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  s.setState((state) => state.terminals.push(atlasPane({
    address: "vm/t9", created_ms: 1700000000009, parent: "vm/t8", die_with_parent: true, cwd: s.project,
    argv: ["claude"], foreground: { argv: ["claude"], name: "claude" }, status: { state: "idle" },
    labels: { "agent.session": session },
  })));
  const attach = s.cli(["attach", ATLAS, "vm/t8", ...s.on, "--json"]);
  assert.equal(attach.code, 0, attach.err);
  assert.deepEqual(s.targetRows(), []);
  const r = s.cli(["restart", ATLAS, ...s.on, "--tree", "--force", "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  const { terminal, replaced, machine } = r.json();
  assert.deepEqual([replaced, machine], ["t8", "vm"]);
  const live = s.hcState().terminals.filter((p) => p.state === "live");
  assert.equal(live.length, 2);
  assert.ok(live.every((p) => !["vm/t8", "vm/t9"].includes(p.address)));
  assert.ok(live.some((p) => p.parent === `vm/${terminal}` && p.die_with_parent && p.argv.includes(session)));
});

for (const ledger of ["absent", "present", "present with a stale row"]) test(`Fable: attachment remedy works with a target ledger ${ledger}`, (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: ATLAS }, status: { state: "idle", app: "hermes" } })] });
  if (ledger === "present") seedCallerLedger({ app: vmApp(s) });
  if (ledger === "present with a stale row") seedCallerLedger({ app: vmApp(s) }, [linkedRow(s, { terminal: "t9", machine: null })]);
  const args = ["restart", ATLAS, ...s.on, "--fresh", "--json"];
  const refused = s.cli(args);
  assert.equal(refused.code, 1, refused.err);
  assert.equal(refused.json().refused, "attachment-unconfirmed");
  assert.equal(refused.json().terminal, "vm/t8");
  noLaunchOrKill(s);
  const link = ["attach", ATLAS, refused.json().terminal, ...s.on];
  assert.ok(refused.json().error.includes(`am ${link.join(" ")}`));
  const attach = s.cli([...link, "--json"]);
  assert.equal(attach.code, 0, attach.err);
  const r = s.cli(args);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().machine, r.json().replaced], ["vm", "t8"]);
  assert.deepEqual(s.hcState().terminals.filter((p) => p.state === "live").map((p) => p.address), [`vm/${r.json().terminal}`]);
});

test("Fable: a failed target ledger pane lookup refuses caller restart", (t) => {
  const s = nativeRestart(t, { confirmed: false, caller: "bound", status: { state: "idle", app: "hermes" } });
  seedCallerLedger({ app: vmApp(s) }, [linkedRow(s, { terminal: "t9", machine: null })]);
  s.setState((state) => { state.failGet = ["vm/t9"]; });
  const r = s.cli(["restart", ATLAS, ...s.on, "--force", "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /Can't verify the attach ledger/);
  noLaunchOrKill(s);
});

test("native linked bot: the target ledger cannot authorize a pane playing another bot", (t) => {
  const s = nativeRestart(t, { label: HEDGE, caller: "bound" });
  const r = s.cli(["restart", ATLAS, ...s.on, "--force", "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /attachment|label|another bot/);
  assert.equal(s.targetRows().at(-1).terminal, "t8");
  assert.equal(s.rows().at(-1).terminal, "t8");
  noLaunchOrKill(s);
});

test("native linked bot: a working pane still waits", (t) => {
  const s = nativeRestart(t, { status: { state: "working", app: "hermes" } });
  const r = s.cli(["restart", ATLAS, ...s.on, "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "working", r.err);
  assert.equal(s.targetRows().at(-1).terminal, "t8");
  assert.deepEqual(s.rows(), []);
  noLaunchOrKill(s);
});

test("native linked bot: force cannot retire a chosen-home worker under its pane", (t) => {
  const s = nativeRestart(t, { status: { state: "done", app: "hermes" } });
  const argv = chosenArgv("codex");
  s.setState((state) => state.terminals.push({
    address: "vm/t9", parent: "vm/t8", die_with_parent: true, state: "live", created_ms: 9,
    cwd: s.project, labels: {}, argv, foreground: { argv }, status: { state: "idle", app: "codex" },
  }));
  const r = s.cli(["restart", ATLAS, ...s.on, "--force", "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "chosen-home", r.err);
  assert.deepEqual(s.hcState().terminals.filter((p) => p.state === "live").map((p) => p.address), ["vm/t8", "vm/t9"]);
  assert.equal(s.targetRows().at(-1).terminal, "t8");
  assert.deepEqual(s.rows(), []);
  noLaunchOrKill(s);
});

test("native linked bot: a new target attachment during readiness keeps the old pane alive", (t) => {
  const s = nativeRestart(t, { status: { state: "done", app: "hermes" } });
  const now = linkedRow(s, { bot: HEDGE, machine: null });
  s.setState((state) => { state.onRunWrite = { path: s.targetLedger, text: attachLine(now) }; });
  const r = s.cli(["restart", ATLAS, ...s.on, "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "binding");
  assert.deepEqual(s.targetRows(), [now]);
  assert.deepEqual(s.hcState().terminals.filter((p) => p.state === "live").map((p) => p.address), ["vm/t8"]);
  assert.deepEqual(s.rows(), []);
  noLaunchOrKill(s);
});

test("whois --machine reads the target ledger for a bot, terminal and --all", (t) => {
  const s = scene(t, { terminals: [atlasPane(), atlasPane({ address: "vm/t9", created_ms: 9 })] });
  const target = join(s.root, "vm", "selected-app-home");
  writeFileSync(join(s.project, ".herdr/pane-env"), `HERDR_APP_HOME=${target}\n`);
  const row = linkedRow(s, { machine: null });
  seedCallerLedger({ app: target }, [row]);
  seedCallerLedger({ app: vmApp(s) }, [linkedRow(s, { machine: null, terminal: "t9", created_ms: 9 })]);
  seedCallerLedger(s, [linkedRow(s, { bot: HEDGE, terminal: "t9", created_ms: 9 })]);
  const expected = { bot: ATLAS, terminal: "t8", core: CORE, project: s.project, created_ms: row.created_ms, since: row.at };
  for (const args of [["--bot", ATLAS], ["--bot", "Atlas"], ["t8"], ["vm/t8"]]) {
    const answer = s.cli(["whois", ...args, ...s.on, "--json"]);
    assert.equal(answer.code, 0, answer.err);
    assert.deepEqual(answer.json(), expected);
  }
  const all = s.cli(["whois", "--all", ...s.on, "--json"]);
  assert.equal(all.code, 0, all.err);
  assert.deepEqual(all.json(), { core: CORE, bindings: [{ ...expected, machine: "vm", address: "vm/t8", state: "live" }] });
  assert.equal(s.cli(["whois", "--all", "--machine", "vm", "--json"]).json().bindings[0].terminal, "t9");
  assert.ok(s.calls().some((c) => c[0] === "file" && c[1] === "read" && c.includes("--on") && c.at(-1) === attachPath(target)));
  assert.equal(s.cli(["whois", "other/t8", ...s.on]).code, 2);
});

test("linked --read-only displays open target and caller attachments without writing either ledger", (t) => {
  const s = scene(t);
  const target = vmApp(s);
  seedCallerLedger({ app: target }, [linkedRow(s, { machine: null })]);
  seedCallerLedger(s, [linkedRow(s, { bot: HEDGE, terminal: "t9", created_ms: 9 })]);
  const files = [attachPath(s.app), attachPath(target)];
  const before = files.map((file) => readFileSync(file));
  const cases = [
    [["show", "Atlas"], (out) => out],
    [["show", "Hedge"], (out) => out, "t9"],
    [["whois", "--bot", ATLAS], (out) => out],
    [["whois", "vm/t8"], (out) => out],
    [["whois", "--all"], (out) => out.bindings[0]],
    [["ls"], (out) => out.projects[0].bots.find((b) => b.id === ATLAS)],
  ];
  for (const [args, pick, expected = "t8"] of cases) {
    const r = s.cli([...args, ...s.on, "--read-only", "--json"]);
    assert.equal(r.code, 0, r.err);
    const { terminal, looksEnded } = pick(r.json());
    assert.deepEqual({ terminal, looksEnded }, { terminal: expected, looksEnded: true });
    assert.deepEqual(files.map((file) => readFileSync(file)), before);
  }
  const addressed = s.cli(["whois", "vm/t9", "--read-only", "--json"]);
  assert.equal(addressed.code, 0, addressed.err);
  assert.equal(addressed.json().looksEnded, true);
  assert.deepEqual(files.map((file) => readFileSync(file)), before);
  assert.equal(s.cli(["show", "Atlas", ...s.on, "--json"]).json().terminal, null);
  assert.deepEqual(files.map((file) => readFileSync(file)), before);
});

test("linked --read-only refuses when there is no ledger to inspect", (t) => {
  const s = scene(t);
  for (const args of [["show", "Atlas"], ["whois", "--bot", ATLAS], ["ls"]]) {
    const r = s.cli([...args, ...s.on, "--read-only", "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "ledger-import-required");
    assert.equal(existsSync(attachPath(s.app)), false);
    assert.equal(existsSync(attachPath(vmApp(s))), false);
  }
});

test("rm --machine refuses a live binding in the target ledger until detach", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  const path = join(s.project, ".herdr/bots.json");
  const before = readFileSync(path, "utf8");
  const row = linkedRow(s, { bot: HEDGE, machine: null });
  const app = join(s.root, "vm", "selected app home");
  writeFileSync(join(s.project, ".herdr/pane-env"), `HERDR_APP_HOME=${app}\n`);
  seedCallerLedger({ app }, [row]);
  const refused = s.cli(["rm", HEDGE, ...s.on]);
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /still attached to vm\/t8.*--stop.*--detach/);
  assert.equal(readFileSync(path, "utf8"), before);
  seedCallerLedger({ app }, [row, closingRow(row, "detach", "detach")]);
  const removed = s.cli(["rm", HEDGE, ...s.on, "--json"]);
  assert.equal(removed.code, 0, removed.err);
  assert.equal(removed.json().removed, HEDGE);
});

test("rm --machine relabels the target captain after its last member is removed", (t) => {
  const labels = { bot: HEDGE, role: "captain" };
  const s = scene(t, { terminals: [atlasPane({ labels }), atlasPane({ address: "t8", labels })] });
  const path = join(s.project, ".herdr/bots.json");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const member = "b-memberaaaa";
  raw.bots.push({ ...raw.bots[1], id: member, name: "Member", lead: HEDGE });
  writeFileSync(path, JSON.stringify(raw));
  seedCallerLedger({ app: vmApp(s) }, [linkedRow(s, { bot: HEDGE, machine: null })]);
  const removed = s.cli(["rm", member, ...s.on]);
  assert.equal(removed.code, 0, removed.err);
  assert.deepEqual(s.calls().filter((c) => c[0] === "label"), [["label", "vm/t8", "role="]]);
  assert.deepEqual(s.hcState().terminals.map((p) => p.labels.role), [undefined, "captain"]);
});

test("whois and rm --machine fail closed on an unreadable ledger or unverifiable binding", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  const path = join(s.project, ".herdr/bots.json");
  const before = readFileSync(path, "utf8");
  const commands = [["whois", "--bot", HEDGE], ["whois", "t8"], ["whois", "--all"], ["rm", HEDGE]];
  const refuse = (pattern) => {
    for (const command of commands) {
      const r = s.cli([...command, ...s.on]);
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, pattern);
      assert.equal(r.out, "");
    }
    assert.equal(readFileSync(path, "utf8"), before);
  };
  for (const command of commands.slice(0, -1)) {
    const r = s.cli([...command, ...s.on]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.out, "");
    assert.match(r.err, /Can't read the attach ledger on vm: .* is missing/);
  }
  seedCallerLedger({ app: vmApp(s) }, [linkedRow(s, { bot: HEDGE, machine: null })]);
  const ledger = attachPath(vmApp(s));
  chmodSync(ledger, 0o622);
  refuse(/Can't read the attach ledger on vm: .*group- or world-writable/);
  chmodSync(ledger, 0o600);
  s.setState((st) => { st.failGet = ["vm/t8"]; });
  refuse(/hc get vm\/t8 failed/);
  s.setState((st) => { st.failGet = []; st.terminals[0].created_ms += 1; st.terminals[0].labels = {}; });
  const unbound = s.cli(["whois", "--bot", HEDGE, ...s.on, "--json"]);
  assert.equal(unbound.json().terminal, null, "a reused pane id does not hold the bot");
  assert.equal(s.cli(["rm", HEDGE, ...s.on]).code, 0, "a stale binding does not block removal");
});

test("#2207 linked whois and rm check the project app home and refuse two live panes", (t) => {
  const s = scene(t, { terminals: [atlasPane(), atlasPane({ address: "vm/t9", created_ms: 9 })] });
  const app = join(s.project, ".herdr/app-home");
  const defaults = vmApp(s);
  const path = join(s.project, ".herdr/bots.json");
  const before = readFileSync(path, "utf8");
  const row = linkedRow(s, { bot: HEDGE, machine: null });
  seedCallerLedger({ app }, [row]);
  writeFileSync(join(s.project, ".herdr/pane-env"), `PATH_PREPEND=${join(s.root, "bin")}\n`);
  for (const args of [["--bot", HEDGE], ["--bot", "Hedge"], ["t8"]]) {
    const r = s.cli(["whois", ...args, ...s.on, "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().bot, HEDGE);
    assert.equal(r.json().terminal, "t8");
  }
  assert.deepEqual(s.cli(["whois", "--all", ...s.on, "--json"]).json().bindings.map((b) => b.terminal), ["t8"]);
  const rm = () => s.cli(["rm", HEDGE, ...s.on]);
  const refused = rm();
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /still attached to vm\/t8/);
  assert.match(refused.err, /--stop.*--detach/);

  seedCallerLedger({ app: defaults }, [row]);
  const samePane = s.cli(["whois", "--all", ...s.on, "--json"]);
  assert.equal(samePane.code, 0, samePane.err);
  assert.deepEqual(samePane.json().bindings.map((b) => b.terminal), ["t8"]);
  const defaultRefused = rm();
  assert.equal(defaultRefused.code, 1, defaultRefused.err);
  assert.match(defaultRefused.err, /--stop.*--detach/);
  seedCallerLedger({ app: defaults }, [{ ...row, terminal: "t9", created_ms: 9 }]);
  for (const args of [["--bot", HEDGE], ["t9"], ["--all"]]) {
    const twin = s.cli(["whois", ...args, ...s.on]);
    assert.equal(twin.code, 1, twin.err);
    assert.match(twin.err, /bindings in two app homes/);
    assert.ok(twin.err.includes(attachPath(app)) && twin.err.includes(attachPath(defaults)));
  }
  assert.match(rm().err, /bindings in two app homes/);
  chmodSync(attachPath(app), 0o622);
  assert.match(s.cli(["whois", "--bot", HEDGE, ...s.on]).err, /group- or world-writable/);
  assert.match(rm().err, /group- or world-writable/);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("#2207 linked rm refreshes the ledger and preserves a rebound pane's labels", (t) => {
  for (const change of ["both", "ledger", "label"]) {
    const labels = { bot: HEDGE, role: "captain" };
    const s = scene(t, { terminals: [atlasPane({ labels })] });
    const path = join(s.project, ".herdr/bots.json");
    const raw = JSON.parse(readFileSync(path, "utf8"));
    const member = "b-memberaaaa";
    raw.bots.push({ ...raw.bots[1], id: member, name: "Member", lead: HEDGE });
    writeFileSync(path, JSON.stringify(raw));
    const row = linkedRow(s, { bot: HEDGE, machine: null });
    const app = vmApp(s);
    seedCallerLedger({ app }, [row]);
    const rebound = { bot: ATLAS, role: "captain" };
    const rows = change === "label" ? [row] : [row, closingRow(row, "detach", "detach"), { ...row, bot: ATLAS }];
    s.setState((st) => {
      st.onFileEdit = { path, ledger: attachPath(app), terminal: "vm/t8",
        text: rows.map(attachLine).join(""), ...(change === "ledger" ? {} : { labels: rebound }) };
    });
    const removed = s.cli(["rm", member, ...s.on]);
    assert.equal(removed.code, 0, removed.err);
    assert.ok(!JSON.parse(readFileSync(path, "utf8")).bots.some((b) => b.id === member));
    assert.deepEqual(s.hcState().terminals[0].labels, change === "ledger" ? labels : rebound, change);
    assert.deepEqual(s.calls().filter(([verb]) => verb === "label"), []);
  }
});

test("#2207 linked ledger verifies file type and mode before transferring any bytes", (t) => {
  const s = scene(t);
  const ledger = attachPath(vmApp(s));
  const read = () => {
    const from = s.calls().length;
    const r = s.cli(["whois", "--all", ...s.on]);
    assert.equal(r.code, 1, r.err);
    assert.ok(!s.calls().slice(from).some(([verb, op, ...args]) => verb === "file" && op === "read"
      && args.at(-1) === ledger), "refuse the ledger before hc file read");
    return r.err;
  };
  const target = join(s.root, "target");
  writeFileSync(target, "", { mode: 0o600 });
  mkdirSync(dirname(ledger), { recursive: true });
  symlinkSync(target, ledger);
  assert.match(read(), /regular file/);
  rmSync(target);
  assert.match(read(), /regular file/, "a dangling symlink is still an unsafe entry");
  unlinkSync(ledger);
  execFileSync("mkfifo", [ledger]);
  assert.match(read(), /regular file/);
  unlinkSync(ledger);
  writeFileSync(ledger, "", { mode: 0o600 });
  chmodSync(ledger, 0o622);
  assert.match(read(), /group- or world-writable/);
  rmSync(ledger);
  assert.match(read(), / is missing/);
});

test("#2207 linked whois on a disconnected machine says nothing to answer", (t) => {
  const s = scene(t);
  s.setState((st) => { st.machines[0].state = "disconnected"; });
  for (const args of [["--all", "--machine", "vm"], ["--bot", HEDGE, ...s.on],
    ["--bot", "Hedge", ...s.on], ["t8", ...s.on]]) {
    const r = s.cli(["whois", ...args]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /isn't connected; nothing to answer\./);
  }
});

function linkedBytes(s) {
  return [attachPath(s.app), join(s.project, ".herdr/bots.json")].map((p) => existsSync(p) ? readFileSync(p, "utf8") : null);
}
function noLaunchOrKill(s, from = 0) {
  assert.deepEqual(s.calls().slice(from).filter((c) => ["run", "kill", "send", "keys", "label"].includes(c[0])), []);
}

for (const ledger of ["absent", "empty", "unrelated"]) test(`#1634 target-only working pane across ${ledger} caller ledger is read-only and prevents start/restart`, (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: ATLAS }, status: { state: "working", app: "hermes" } })] });
  if (ledger !== "absent") seedCallerLedger(s, ledger === "empty" ? [] : [linkedRow(s, { bot: HEDGE, terminal: "t77" })]);
  const before = linkedBytes(s);
  for (const args of [["ls"], ["show", "Atlas"]]) {
    const r = s.cli([...args, ...s.on, "--json"]);
    assert.equal(r.code, 0, r.err);
    const b = args[0] === "ls" ? r.json().projects[0].bots[0] : r.json();
    assert.equal(b.status, "working");
    assert.equal(b.terminal, "t8");
  }
  const start = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  assert.equal(start.json().running, "t8");
  for (const flags of [[], ["--force", "--fresh"], ["--tree", "--force"]]) {
    const r = s.cli(["restart", "Atlas", ...s.on, ...flags, "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /without a confirmed caller attachment.*am attach/);
    assert.equal(JSON.parse(r.out || "{}").refused, "attachment-unconfirmed");
    assert.equal(r.json().terminal, "vm/t8");
  }
  assert.deepEqual(linkedBytes(s), before);
  noLaunchOrKill(s);
  assert.equal(s.calls().some((c) => c[0] === "exec" && c.includes("--tree")), false);
});

test("#1634 linked model/effort/tier describe argv, stopped pins or unknown, never caller config", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: ATLAS }, status: { state: "working", app: "codex" },
    foreground: { argv: ["codex", "--model", "target-B", "-c", 'model_reasoning_effort="high"', "-c", 'service_tier="priority"'] } })] });
  seedCallerLedger(s);
  const file = join(s.project, ".herdr/bots.json"), roster = JSON.parse(readFileSync(file));
  Object.assign(roster.bots[0], { agent: "codex", model: "stale-C", effort: "low", tier: "standard" });
  writeFileSync(file, JSON.stringify(roster));
  mkdirSync(join(s.home, ".codex"));
  writeFileSync(join(s.home, ".codex/config.toml"), 'model="caller-A"\nmodel_reasoning_effort="ultra"\nservice_tier="priority"\n[profiles.caller]\nmodel="caller-profile"\nmodel_reasoning_effort="max"\n');
  const before = linkedBytes(s);
  for (const phase of ["explicit", "no-model", "unknown", "stopped-pinned", "stopped-unpinned"]) {
    s.setState((state) => {
      state.failGet = phase === "unknown" ? ["vm/t8"] : [];
      state.terminals[0].state = phase.startsWith("stopped") ? "finished" : "live";
      if (phase !== "explicit") state.terminals[0].foreground.argv = ["codex", "--profile", "caller"];
    });
    if (phase === "stopped-unpinned") {
      for (const field of ["model", "effort", "tier"]) delete roster.bots[0][field];
      writeFileSync(file, JSON.stringify(roster));
    }
    for (const args of [["ls"], ["show", "Atlas"]]) {
      const r = s.cli([...args, ...s.on, "--json"]);
      assert.equal(r.code, 0, r.err);
      const b = args[0] === "ls" ? r.json().projects[0].bots[0] : r.json();
      assert.equal(b.status, phase === "unknown" ? "unknown" : phase.startsWith("stopped") ? "not running" : "working");
      assert.deepEqual([b.model, b.modelSource], phase === "explicit" ? ["target-B", "detected"] : phase === "stopped-pinned" ? ["stale-C", "pinned"] : [null, null]);
      assert.deepEqual([b.effort, b.effortSource, b.tier, b.tierSource], phase === "explicit" ? ["high", "detected", "fast", "detected"]
        : phase === "stopped-pinned" ? ["low", "roster", "standard", "roster"] : [null, null, null, null]);
      const human = s.cli([...args, ...s.on]);
      assert.equal(human.code, 0, human.err);
      assert.doesNotMatch(human.out, /caller-A|caller-profile|ultra|\(global\)|\(profile\)/);
      if (phase === "explicit") assert.match(human.out, /target-B \(detected\)/);
      if (phase === "unknown") assert.match(human.out, /unknown/);
    }
  }
  assert.equal(linkedBytes(s)[0], before[0]);
  noLaunchOrKill(s);
});

test("#1634 scope uses target launch project, ignoring foreground cwd, clones and other cores", (t) => {
  const s = scene(t);
  seedCallerLedger(s);
  const bots = JSON.parse(readFileSync(join(s.project, ".herdr/bots.json")));
  execFileSync("git", ["init", "-q", s.project]);
  execFileSync("git", ["-C", s.project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]);
  const worktree = join(s.root, "target-worktree");
  execFileSync("git", ["-C", s.project, "worktree", "add", "--detach", worktree], { stdio: "pipe" });
  const clone = scratchProject(s.root, "other-project", { bots });
  s.setState((state) => {
    state.machines.push({ name: "other", id: "other-core", state: "connected" });
    state.terminals = [atlasPane({ cwd: worktree, labels: { bot: ATLAS }, foreground: { argv: KEEP, cwd: clone } }),
      atlasPane({ address: "vm/t9", created_ms: 9, cwd: clone, labels: { bot: ATLAS } }),
      atlasPane({ address: "other/t8", cwd: s.project, labels: { bot: ATLAS } }),
      atlasPane({ address: "t8", cwd: s.project, labels: { bot: ATLAS } })];
  });
  const start = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  assert.equal(start.json().running, "t8");
  assert.equal(s.cli(["show", "Atlas", ...s.on, "--json"]).json().duplicate, false);
  noLaunchOrKill(s);
});

for (const failure of ["no-cwd", "gone-cwd", "no-roster", "malformed-ls", "malformed-get", "null-get", "get-unavailable", "false-not-found", "duplicate", "no-core", "ambiguous-core", "reused-core", "reused-id"]) {
  test(`#1634 ${failure}: unknown target and refusal leave ledger, roster and pane untouched`, async (t) => {
    const s = scene(t, { terminals: [atlasPane({ labels: { bot: ATLAS } })] });
    seedCallerLedger(s, failure.startsWith("reused") ? [linkedRow(s)] : []);
    s.setState((state) => {
      const pane = state.terminals[0];
      if (failure === "no-cwd") delete pane.cwd;
      if (failure === "gone-cwd") pane.cwd = join(s.root, "missing");
      if (failure === "no-roster") pane.cwd = s.home;
      if (failure === "malformed-ls") state.lsReply = {};
      if (failure === "malformed-get") state.badGet = ["vm/t8"];
      if (failure === "null-get") state.getReply = { "vm/t8": null };
      if (failure === "get-unavailable" || failure === "false-not-found") state.failGet = ["vm/t8"];
      if (failure === "false-not-found") state.failGetExit = 3;
      if (failure === "duplicate") state.terminals.push(atlasPane({ address: "vm/t9", cwd: s.project, created_ms: 9, labels: { bot: ATLAS } }));
      if (failure === "no-core") state.machines[0].id = "";
      if (failure === "ambiguous-core") state.machines.push({ ...state.machines[0], id: "another-core" });
      if (failure === "reused-core") state.machines[0].id = "new-core";
      if (failure === "reused-id") pane.created_ms = 77;
    });
    const before = linkedBytes(s);
    const show = await (failure === "malformed-get" ? s.cli : s.dispatch)(["show", "Atlas", ...s.on, "--json"]);
    assert.equal(show.code, 0, show.err);
    assert.equal(show.json().status, "unknown");
    if (failure === "duplicate") assert.equal(show.json().duplicate, true);
    for (const args of [["start"], ["restart", "--force", "--fresh"], ["restart", "--tree", "--force"]]) {
      const run = args[0] === "start" || failure === "malformed-get" ? s.cli : s.dispatch;
      const r = await run([args[0], "Atlas", ...args.slice(1), ...s.on, "--json"]);
      assert.equal(r.code, 1, `${failure}: ${r.out} ${r.err}`);
    }
    assert.deepEqual(linkedBytes(s), before);
    assert.equal(s.hcState().terminals[0].state, "live");
    noLaunchOrKill(s);
  });
}

test("#1634 confirmed unlabeled attachment is observed; actual not_found is stopped without sweeping", (t) => {
  const s = scene(t, { terminals: [atlasPane()] });
  seedCallerLedger(s, [linkedRow(s)]);
  const before = linkedBytes(s);
  assert.equal(s.cli(["show", "Atlas", ...s.on, "--json"]).json().terminal, "t8");
  s.setState((state) => { state.terminals = []; });
  const r = s.cli(["show", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().status, "not running");
  assert.deepEqual(linkedBytes(s), before);
  noLaunchOrKill(s);
});

for (const nth of [1, 3]) test(`#1634 target pane appearing after list ${nth} prevents a duplicate launch`, (t) => {
  const s = scene(t);
  seedCallerLedger(s);
  const before = linkedBytes(s);
  s.setState((state) => { state.addAfterLs = { nth, terminal: atlasPane({ cwd: s.project, labels: { bot: ATLAS } }) }; });
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.json().running, /t8$/);
  assert.deepEqual(linkedBytes(s), before);
  noLaunchOrKill(s);
  // The late check may follow legitimate briefing/window preparation; it is not
  // a claim that preparation is rolled back or independent hosts are atomic.
});

for (const tree of [false, true]) test(`#1634 ${tree ? "tree" : "direct"} restart rechecks reused identity before replacement`, (t) => {
  const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" } })] });
  seedCallerLedger(s, [linkedRow(s)]);
  s.setState((state) => { Object.assign(state.terminals[0], { reuseAfterGets: 1, reuseCreated: 77 }); });
  const before = linkedBytes(s);
  const r = s.cli(["restart", "Atlas", ...s.on, "--fresh", "--force", ...(tree ? ["--tree"] : []), "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /created_ms changed/);
  assert.deepEqual(linkedBytes(s), before);
  noLaunchOrKill(s);
  assert.equal(s.calls().some((c) => c[0] === "exec" && c.includes("--tree")), false);
});

test("#1634 a nested target roster owns its subfolder; its same-id pane is not the parent's", (t) => {
  const s = scene(t);
  seedCallerLedger(s);
  const bots = JSON.parse(readFileSync(join(s.project, ".herdr/bots.json")));
  const nested = scratchProject(s.project, "nested", { bots });
  const subdir = join(nested, "src");
  mkdirSync(subdir);
  s.setState((state) => { state.terminals = [atlasPane({ cwd: subdir, labels: { bot: ATLAS } })]; });
  const nestedShow = s.cli(["show", "Atlas", "--machine", "vm", "--project", nested, "--json"]);
  assert.equal(nestedShow.code, 0, nestedShow.err);
  assert.equal(nestedShow.json().terminal, "t8");
  const parentShow = s.cli(["show", "Atlas", ...s.on, "--json"]);
  assert.equal(parentShow.code, 0, parentShow.err);
  assert.equal(parentShow.json().status, "not running");
  assert.equal(parentShow.json().terminal, null);
  noLaunchOrKill(s);
});

test("#1634 a second target label appearing during restart preparation refuses before run or kill", (t) => {
  const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" }, labels: { bot: ATLAS } })] });
  seedCallerLedger(s, [linkedRow(s)]);
  const before = linkedBytes(s);
  s.setState((state) => { state.addAfterLs = { nth: 3, terminal: atlasPane({ address: "vm/t9", created_ms: 9, cwd: s.project, labels: { bot: ATLAS } }) }; });
  const r = s.cli(["restart", "Atlas", ...s.on, "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /duplicate live labels/);
  assert.deepEqual(linkedBytes(s), before);
  assert.equal(s.hcState().terminals[0].state, "live");
  noLaunchOrKill(s);
});

// #1635 snapshots all caller/target configuration trees and the fake window,
// distinguishing read-only transport probes from settings/hooks/delegated execution.
function linkedFiles(s) {
  const out = {};
  const visit = (path) => {
    // The existing CLI records refused commands in its diagnostic log. That is
    // not a settings/roster/attachment mutation or a launch preparation step.
    if (path === join(s.app, "automagik-herdr/actions.log")) return;
    if (!existsSync(path)) return;
    if (statSync(path).isDirectory()) {
      out[path] = "directory";
      for (const name of readdirSync(path).sort()) visit(join(path, name));
    } else out[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
  };
  for (const path of [s.app, s.home, join(s.root, "vm"), join(s.root, "herdr-app.json")]) visit(path);
  return out;
}
function noLinkedPreparation(s, from = 0) {
  const calls = s.calls().slice(from);
  noLaunchOrKill(s, from);
  assert.deepEqual(calls.filter((c) => c[0] === "file" && c[1] !== "read"), []);
  // Project identity needs only test/git. No shell script, environment preparation,
  // delegated CLI, settings/hook writer, window creation or interaction is permitted.
  assert.deepEqual(calls.filter((c) => c[0] === "exec" && !["test", "git"].includes(c[c.indexOf("--") + 1])), []);
  assert.deepEqual(s.appCalls(), []);
}

for (const attached of [false, true]) test(`#1635 caller-context linked launches refuse before mutation (${attached ? "confirmed pane" : "stopped"})`, (t) => {
  const s = scene(t, { caller: true, terminals: attached ? [atlasPane({ labels: { bot: ATLAS }, status: { state: "idle", app: "hermes" } })] : [] });
  seedCallerLedger(s, attached ? [linkedRow(s)] : []);
  s.fakeWindow({ spaces: [] });
  const before = linkedFiles(s);
  const cases = [
    ["restart", "Atlas"],
    ["restart", "Atlas", "--force", "--fresh"],
    ["restart", "Atlas", "--agent", "claude", "--save"],
    ["restart", "Atlas", "--agent", "antigravity", "--model", "uncached-model", "--save", "--force"],
    ["restart", "Atlas", "--tree", "--force"],
    ["restart", "Atlas", "--tree", "--force", "--fresh", "--fresh-shared", "--agent", "codex", "--model", "unvalidated-model", "--save"],
    ...(!attached ? [["start", "Atlas"], ["start", "Atlas", "--force", "--fresh"]] : []),
  ];
  for (const args of cases) {
    const r = s.cli([...args, ...s.on, "--json"]);
    assert.equal(r.code, 1, `${args.join(" ")}: ${r.out} ${r.err}`);
    assert.match(r.err, /cannot verify a return route/);
    assert.match(r.err, /origin HC terminal.*hc run --bg --on vm/);
    assert.match(r.err, /real.*parent.*first-task.*report instructions/);
    assert.match(r.err, /returned vm\/tN/);
    assert.doesNotMatch(r.err, /--no-parent|hc send t1(?:\s|$)/);
    assert.equal(r.json().refused, "linked-return-route");
  }
  assert.deepEqual(linkedFiles(s), before);
  noLinkedPreparation(s);
  if (attached) assert.equal(s.hcState().terminals.find((p) => p.address === "vm/t8").state, "live");
});

test("#1635 caller-context start may report the verified existing target without launching or adopting", (t) => {
  const s = scene(t, { caller: true, terminals: [atlasPane({ labels: { bot: ATLAS }, status: { state: "working", app: "hermes" } })] });
  seedCallerLedger(s);
  s.fakeWindow({ spaces: [] });
  const before = linkedFiles(s);
  const r = s.cli(["start", "Atlas", ...s.on, "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), { id: ATLAS, running: "t8", machine: "vm", parent: null });
  assert.deepEqual(linkedFiles(s), before);
  noLinkedPreparation(s);
});

for (const state of ["unknown", "duplicate"]) test(`#1635 caller-context start does not turn ${state} target state into an already-running success`, (t) => {
  const s = scene(t, { caller: true, terminals: [atlasPane({ labels: { bot: ATLAS } })] });
  seedCallerLedger(s);
  s.fakeWindow({ spaces: [] });
  s.setState((data) => {
    if (state === "unknown") data.failGet = [`${CORE}/t8`];
    else data.terminals.push(atlasPane({ address: "vm/t9", created_ms: 9, cwd: s.project, labels: { bot: ATLAS } }));
  });
  const before = linkedFiles(s);
  const r = s.cli(["start", "Atlas", ...s.on, "--force", "--json"]);
  assert.equal(r.code, 1, r.err);
  // Transport CliErrors have stderr only; structured refusals also emit JSON.
  if (r.out.trim()) assert.equal(r.json().running, undefined);
  assert.match(r.err, state === "unknown" ? /hc get core-of-vm\/t8 failed/ : /duplicate live labels/);
  assert.deepEqual(linkedFiles(s), before);
  noLinkedPreparation(s);
});

test("#1635 no-caller member start and restart remain ordinary non-orchestrated launches", (t) => {
  const s = scene(t, { caller: false });
  seedCallerLedger(s);
  const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  const restart = s.cli(["restart", "Hedge", ...s.on, "--fresh", "--force", "--json"]);
  assert.equal(restart.code, 0, restart.err);
  assert.equal(restart.json().replaced, start.json().terminal);
  const runs = s.calls().filter((c) => c[0] === "run");
  assert.equal(runs.length, 2);
  assert.ok(runs.every((c) => c.includes("--on") && c.includes("--no-parent")));
  assert.deepEqual(keysSent(s.calls()), []);
  // Compatibility only: this does not prove a cross-origin return/report route.
});

const LEAD_CORE = "a123456789abcdef0123456789abcdef";
const RETURN_TO = `${LEAD_CORE}/t1`;

function returnRoute(t, { appHome = true, backingHc = true } = {}) {
  const s = scene(t, { caller: true, isGit: false });
  const socket = s.env.AUTOMAGIK_HERDR_CORE_SOCKET;
  Object.assign(s.env, { HC_SOCKET: socket, HC_TERMINAL_SOCKET: socket, HC_FAKE_LINK_RPC: "1", HC_FAKE_TWO_CORE: "1" });
  s.core.control(s.env);
  const vm = join(s.root, "vm"), bin = join(s.root, "vm-bin");
  const remoteState = join(s.root, "remote-hc.json"), remoteLog = join(s.root, "remote-hc.log");
  const remoteRpcLog = join(s.root, "remote-rpc.log");
  writeFileSync(remoteLog, "");
  const osBin = join(s.root, "vm-os-bin");
  mkdirSync(osBin);
  for (const name of ["sh", "test", "git", "dirname", "readlink", "mkdir", "rm", "rmdir", "cat", "env", "printenv", "head", "ls", "id", "stat", "chmod"]) {
    const tool = [`/usr/bin/${name}`, `/bin/${name}`].find(existsSync);
    assert.ok(tool, name);
    symlinkSync(tool, join(osBin, name));
  }
  symlinkSync(process.execPath, join(osBin, "node"));
  const execPath = `${bin}:${osBin}`;
  const remoteCore = startFakeCore(t, { HC_FAKE_DIRECT_RPC: "1", HC_FAKE_STATE: remoteState,
    HC_FAKE_RPC_LOG: remoteRpcLog, AUTOMAGIK_HERDR_TEST_ROOTS: s.root });
  const remoteSocket = remoteCore.env.AUTOMAGIK_HERDR_CORE_SOCKET;
  const remoteEnv = { ...remoteCore.env, HOME: vm, HC_FAKE_STATE: remoteState, HC_FAKE_LOG: remoteLog,
    HC_TERMINAL_ID: "", HC_SOCKET: remoteSocket, HC_TERMINAL_SOCKET: "", HC_FAKE_TWO_CORE: "1",
    HC_FAKE_SOCKET_STATES: JSON.stringify({ [remoteSocket]: remoteState }) };
  const remote = () => JSON.parse(readFileSync(remoteState, "utf8"));
  const setRemote = (edit) => { const state = remote(); edit(state); writeFileSync(remoteState, JSON.stringify(state)); };
  writeFileSync(remoteState, JSON.stringify({ core: { id: CORE, name: "target" }, next: 100, machines: [],
    peers: [{ id: LEAD_CORE, name: "origin", callsMe: "vm", state: s.env.HC_FAKE_STATE }],
    terminals: [{ address: "t1", name: "Atlas", labels: { bot: ATLAS }, state: "live", cwd: s.project, created_ms: 1 }] }));
  s.setState((state) => {
    state.core = { id: LEAD_CORE, name: "origin" };
    state.terminals.push({ address: "t7", state: "live", created_ms: 7, labels: {} });
    Object.assign(state.machines[0], { remoteState, peerName: "origin", env: remoteEnv, execPath, login: { path: execPath } });
  });
  if (appHome) packAt(vmApp(s));
  const shim = shimOnVm(s);
  const guard = new URL("../mods/am-sidebar/hcGuard.mjs", import.meta.url).href;
  exe(join(shim, "hc"), `#!${process.execPath}\nimport(${JSON.stringify(guard)}).then(async ({runKillGuard}) => { process.exitCode = await runKillGuard(process.argv.slice(2)); });\n`);
  if (backingHc) exe(join(bin, "hc"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  seedCallerLedger(s);
  return { ...s, remote, setRemote, remoteState, remoteEnv, remoteLog, remoteRpcLog, execPath, bin, shim };
}

function executeInPane(s, pane, argv = pane.argv) {
  const [program, ...args] = argv;
  return spawnSync(program, args, { cwd: pane.cwd, env: { ...s.env, ...s.remoteEnv, HC_TERMINAL_ID: pane.address }, encoding: "utf8" });
}

for (const loseReply of [false, true]) test(`#1635 the Claude launch file sends one result to the granting lead ${loseReply ? "even when the reply is lost" : "with the lead's display name taken"}`, (t) => {
  const s = returnRoute(t);
  const other = join(s.root, "unrelated-hc.json");
  writeFileSync(other, JSON.stringify({ terminals: [{ address: "t1", state: "live" }] }));
  seedCallerLedger({ app: vmApp(s) });
  // Use Claude's last effective file option and extract the recipient exclusively from that file.
  exe(join(s.bin, "claude"), `#!${process.execPath}
const {readFileSync} = require("node:fs");
const {spawnSync} = require("node:child_process");
const args = process.argv.slice(2);
const path = args[args.lastIndexOf("--append-system-prompt-file") + 1];
const text = readFileSync(path, "utf8");
const address = /You were started from hc terminal \\x60([^\\x60]+)\\x60/.exec(text)[1];
const r = spawnSync("hc", ["send", address, "result from the remote Claude fixture"], {stdio: "inherit"});
process.exitCode = r.status ?? 1;
`);
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().parent, RETURN_TO);
  const run = s.calls().find((c) => c[0] === "run");
  assert.deepEqual(run.slice(0, 3), ["run", "--on", CORE]);
  const directed = s.calls().filter((call) => ["file", "exec", "run"].includes(call[0]));
  assert.ok(directed.some((call) => call[0] === "file" && call.at(-1) === join(s.project, ".herdr/bots.json")));
  assert.ok(directed.every((call) => call[call.indexOf("--on") + 1] === CORE));
  assert.deepEqual(readJsonLines(s.remoteLog), [["--version"]]);
  assert.equal(readJsonLines(s.remoteRpcLog).filter(({ method }) => method === "terminal.list").length, 1);
  assert.ok(run.includes("--outlive-parent") && !run.includes("--no-parent") && !run.includes("--parent"));
  const pane = s.remote().terminals.find((p) => p.address === r.json().terminal);
  assert.equal(pane.parent, "origin/t1");
  assert.equal(pane.die_with_parent, false);
  const panePath = pane.argv.find((w) => w.startsWith("PATH="));
  assert.ok(panePath.startsWith(`PATH=${s.shim}:`));
  const file = briefingFileOf(pane.argv);
  assert.equal(botOfBriefingFile(file), HEDGE);
  const text = readFileSync(file, "utf8");
  assert.match(text, /Your lead: Atlas/);
  assert.ok(text.includes(`hc send ${RETURN_TO} "<result or blocker>"`));
  assert.match(text, /outcome is unclear.*confirmed it did not arrive/);
  s.setRemote((state) => { state.machines = [{ name: "origin", id: "unrelated", state: "connected", remoteState: other }]; });
  const ungranted = executeInPane(s, pane, ["/usr/bin/env", panePath, "hc", "send", `${LEAD_CORE}/t7`, "denied"]);
  assert.notEqual(ungranted.status, 0);
  assert.match(ungranted.stderr, /"kind":"denied"/);
  if (loseReply) s.setRemote((state) => { state.loseSendReply = true; });
  const sent = executeInPane(s, pane);
  assert.equal(sent.status, loseReply ? 1 : 0, sent.stderr);
  if (loseReply) assert.match(sent.stderr, /reply lost after dispatch/);
  assert.deepEqual(s.hcState().sent, [{ to: "t1", from: `vm/${pane.address}`, text: "result from the remote Claude fixture" }]);
  assert.equal(s.remote().sent, undefined, "the roster lead on B did not receive the task result");
  assert.equal(JSON.parse(readFileSync(other, "utf8")).sent, undefined);
});

test("#1635 caller checks and run use the pinned socket despite a live t1 on the fallback core", (t) => {
  const s = returnRoute(t);
  const right = s.env.HC_FAKE_STATE;
  const wrong = join(s.root, "wrong-origin.json");
  const fallback = s.hcState();
  fallback.core = { id: "wrong-origin", name: "other" };
  fallback.terminals[0].name = "fallback-lead";
  writeFileSync(wrong, JSON.stringify(fallback));
  const other = startFakeCore(t, { HC_FAKE_DIRECT_RPC: "1", HC_FAKE_STATE: wrong, AUTOMAGIK_HERDR_TEST_ROOTS: s.root });
  const socket = s.env.HC_SOCKET;
  const otherSocket = other.env.AUTOMAGIK_HERDR_CORE_SOCKET;
  const transportLog = join(s.root, "transport.jsonl");
  const map = JSON.stringify({ [socket]: right, [otherSocket]: wrong });
  const rpcLog = join(s.root, "origin-rpc.jsonl");
  const env = { HC_FAKE_STATE: wrong, HC_FAKE_SOCKET_STATES: map, HC_FAKE_ENV_LOG: transportLog, HC_FAKE_RPC_LOG: rpcLog };
  const wrongGet = spawnSync(process.execPath, [FAKE_HC, "get", "t1", "--json"], {
    env: { ...s.env, ...env, HC_SOCKET: otherSocket, HC_FAKE_STATE: right }, encoding: "utf8",
  });
  assert.equal(wrongGet.status, 0, wrongGet.stderr);
  assert.equal(JSON.parse(wrongGet.stdout).name, "fallback-lead");
  const start = s.cli(["start", "Hedge", ...s.on, "--json"], env);
  assert.equal(start.code, 0, start.err);
  assert.equal(start.json().parent, RETURN_TO);
  const checked = readJsonLines(rpcLog).filter(({ method, params }) => method === "terminal.get" && params.terminal === "t1");
  assert.deepEqual(checked.map((row) => row.socket), [socket, socket, socket]);
  const runs = readJsonLines(transportLog).filter(({ argv }) => argv[0] === "run");
  assert.deepEqual(runs.map(({ HC_SOCKET }) => HC_SOCKET), [socket]);
  assert.deepEqual(s.hcState().terminals[0].grants, [CORE]);
  assert.equal(JSON.parse(readFileSync(wrong, "utf8")).terminals[0].grants, undefined);
});

test("#1635 ordinary linked Claude launch keeps its parentless argv, briefing and stdout", (t) => {
  const s = returnRoute(t);
  const result = s.cli(["start", "Hedge", ...s.on], { HC_TERMINAL_ID: "" });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out, "vm/t100\n");
  assert.doesNotMatch(result.err, /has hc parent/);
  const run = s.calls().find((c) => c[0] === "run");
  assert.deepEqual(run.slice(0, 3), ["run", "--on", "vm"]);
  assert.equal(run.some((word) => word.startsWith("am.launch=")), false);
  assert.ok(run.includes("--no-parent") && !run.includes("--outlive-parent"));
  const pane = s.remote().terminals.at(-1);
  assert.equal(pane.parent, null);
  assert.doesNotMatch(readFileSync(briefingFileOf(pane.argv), "utf8"), /You were started from hc terminal/);
});

test("#1635 parented human confirmation keeps stdout and creates a first ledger on success", (t) => {
  const s = returnRoute(t);
  rmSync(attachPath(s.app));
  const result = s.cli(["start", "Hedge", ...s.on]);
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out, "vm/t100\n");
  assert.ok(result.err.includes(`vm/t100 has hc parent ${RETURN_TO}`));
  assert.deepEqual(s.rows().map(({ event, terminal, core }) => [event, terminal, core]), [["attach", "t100", CORE]]);
});

function routeRefusalCheck(s, why) {
  const before = linkedFiles(s);
  const remoteBefore = s.remote();
  const from = s.calls().length;
  return (r) => {
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "linked-return-route");
    assert.match(r.err, why);
    assert.match(r.err, /hc run --bg --on vm.*report instructions/);
    assert.deepEqual(linkedFiles(s), before);
    assert.deepEqual(s.remote(), remoteBefore);
    noLaunchOrKill(s, from);
  };
}

function assertRouteRefused(s, args, why, env = {}) {
  const check = routeRefusalCheck(s, why);
  check(s.cli([...args, "--json"], env));
}

test("#1635 invalid, stale, finished and cross-socket callers do not prepare a launch", (t) => {
  const s = returnRoute(t);
  const start = ["start", "Hedge", ...s.on];
  assertRouteRefused(s, start, /bare terminal ID/, { HC_TERMINAL_ID: "ppid:123" });
  assertRouteRefused(s, start, /not live/, { HC_TERMINAL_ID: "t3" });
  s.setState((state) => { state.terminals[1].state = "finished"; });
  assertRouteRefused(s, start, /not live/, { HC_TERMINAL_ID: "t7" });
  const statePath = join(s.root, "other-local-core.json");
  writeFileSync(statePath, JSON.stringify({ core: { id: "wrong-core" }, terminals: [{ address: "t1", state: "live" }] }));
  const other = startFakeCore(t, { ...s.env, HC_FAKE_STATE: statePath, AUTOMAGIK_HERDR_TEST_ROOTS: s.root });
  for (const variable of ["HC_TERMINAL_SOCKET", "AUTOMAGIK_HERDR_CORE_SOCKET"]) {
    assertRouteRefused(s, start, /must agree with hc's socket/, { [variable]: other.env.AUTOMAGIK_HERDR_CORE_SOCKET });
  }
  const unused = join(s.root, "unused-origin.sock");
  assertRouteRefused(s, start, /pinned hc socket gave no usable core ID/,
    { HC_SOCKET: unused, HC_TERMINAL_SOCKET: unused, AUTOMAGIK_HERDR_CORE_SOCKET: unused });
  assert.equal(existsSync(unused), false);
  assert.deepEqual(s.calls(), [], "no hc client call, including remote project resolution");
});

for (const binding of ["boundTerminal", "proxyTerminal"]) test(`#1635 ${binding} rejects a live caller on someone else's endpoint`, (t) => {
  const s = returnRoute(t);
  s.setState((state) => { state[binding] = "t7"; });
  assertRouteRefused(s, ["start", "Hedge", ...s.on], /endpoint belongs to a different terminal/);
  assert.deepEqual(s.calls(), []);
});

test("#1635 linked queue forms leave the local queue and watcher untouched", (t) => {
  const s = returnRoute(t);
  const queue = join(s.app, "automagik-herdr/queued-restarts.json");
  writeFileSync(queue, JSON.stringify([{ id: "q1", botId: HEDGE, botName: "Hedge", terminal: "t9", watcher: "t7", project: s.project }]));
  const from = s.calls().length;
  for (const args of [["--queued"], ["Hedge", "--cancel"], ["Hedge", "--run-queued", "q1"]]) {
    assertRouteRefused(s, ["restart", ...args, ...s.on], /Linked restarts/);
  }
  assert.deepEqual(s.calls().slice(from), [], "linked queue forms never reach hc");
  const local = s.cli(["restart", "Hedge", "--project", s.project, "--run-queued", "q1"], { HC_TERMINAL_ID: "t7" });
  assert.equal(local.code, 0, local.err);
  assert.deepEqual(JSON.parse(readFileSync(queue, "utf8")), [], "the local watcher consumed its stale entry");
});

test("#1635 holder placement refuses before delegation or reservation and still permits local selection", (t) => {
  const s = returnRoute(t);
  writeFileSync(join(s.app, "automagik-herdr/holders.json"), JSON.stringify({ holders: ["vm"] }));
  assertRouteRefused(s, ["start", "Hedge", ...s.on], /requested machine is a holder/);
  s.setRemote((state) => state.terminals.push({ ...atlasPane({ cwd: s.project, labels: { bot: HEDGE } }), address: "t8" }));
  seedCallerLedger(s, [linkedRow(s, { bot: HEDGE })]);
  const existing = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(existing.code, 0, existing.err);
  assert.deepEqual(existing.json(), { id: HEDGE, running: "t8", machine: "vm", parent: null });
  assertRouteRefused(s, ["restart", "Hedge", "--project", s.project, "--force"], /Linked restarts/);
  s.setRemote((state) => state.terminals.pop());
  const localAtlas = attachRow({ event: "attach", bot: ATLAS, project: s.project, terminal: "t1", core: LEAD_CORE, created_ms: 1, by: "start" });
  seedCallerLedger(s, [localAtlas]);
  assertRouteRefused(s, ["start", "Hedge", "--project", s.project], /selected seat is on a holder/);
  seedCallerLedger(s);
  exe(join(s.root, "bin", "claude"), "#!/bin/sh\nexit 0\n");
  const local = s.cli(["start", "Hedge", "--project", s.project]);
  assert.equal(local.code, 0, local.err);
  assert.ok(s.calls().some((c) => c[0] === "run" && !c.includes("--on")));
});

test("#1635 agent settings that cannot consume the launch route are refused and preserved", async (t) => {
  const s = returnRoute(t);
  const start = ["start", "Hedge", ...s.on];
  const realFlags = new Set(["--continue", "--from-pr", "--append-system-prompt-file", "--help", "mcp", "--"]);
  const programs = join(s.app, "programs.json");
  for (const [args, reason] of [
    [["--continue"], /fresh conversation/], [["-c"], /fresh conversation/],
    [["--resume"], /fresh conversation/], [["-r", "old"], /fresh conversation/], [["--resume=old"], /fresh conversation/],
    [["--from-pr", "42"], /fresh conversation/], [["--from-pr=42"], /fresh conversation/],
    [["--teleport"], /fresh conversation/], [["--teleport=old"], /fresh conversation/],
    [["--fork-session"], /fresh conversation/],
    [["--session-id=4a14e4ec-60ee-45b2-98f8-43e5febc3642"], /fresh conversation/],
    [["--append-system-prompt-file", "/owner.md"], /owner prompt-file/], [["--system-prompt-file=/owner.md"], /owner prompt-file/],
    [["--help"], /must start interactively/], [["-h"], /must start interactively/],
    [["--version"], /must start interactively/], [["-v"], /must start interactively/],
    [["--print"], /must start interactively/], [["-p"], /must start interactively/],
    [["--init-only"], /must start interactively/],
    [["mcp", "list"], /must start interactively/], [["--", "a prompt"], /must start interactively/],
  ]) {
    writeFileSync(programs, JSON.stringify({ programs: { claude: { run: ["claude", ...args] } } }));
    const check = routeRefusalCheck(s, reason);
    const run = realFlags.has(args[0]) ? s.cli : s.dispatch;
    check(await run([...start, "--json"]));
  }
  const missing = join(s.root, "missing/claude");
  writeFileSync(programs, JSON.stringify({ programs: { claude: { run: [missing, "--continue"] } } }));
  const from = s.calls().length;
  assertRouteRefused(s, start, /fresh conversation/);
  assert.ok(s.calls().slice(from).every((call) => !call.includes(missing)), "the override was refused before looking for it");
  writeFileSync(programs, JSON.stringify({ programs: { claude: { run: [missing, "--disallowedTools=Write"] } } }));
  const before = linkedFiles(s);
  const refused = s.cli(start);
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /missing\/claude.*isn't installed/);
  assert.doesNotMatch(refused.err, /shipped run/);
  assert.deepEqual(linkedFiles(s), before);
  noLaunchOrKill(s);
  const path = join(s.project, ".herdr/bots.json");
  const file = JSON.parse(readFileSync(path, "utf8"));
  for (const agent of ["codex", "dsh-tui"]) {
    file.bots[1].agent = agent;
    writeFileSync(path, JSON.stringify(file));
    assertRouteRefused(s, start, /needs a fresh Claude Code conversation/);
  }
});

test("#1635 pane PATH must run hc --version and reach the target core without autostart", async (t) => {
  for (const [name, opts, why, versions = []] of [
    ["no app home", { appHome: false }, /app home there/],
    ["briefing directory is a file", {}, /briefing folder.*not writable/],
    ["shim has no backing hc", { backingHc: false }, /pane's hc.*could not verify/],
    ["hc has a missing interpreter", {}, /pane's hc.*could not verify/],
    ["wrong target core", {}, /pane's hc.*could not verify/, [["--version"]]],
    ["pane socket has no core", {}, /pane's hc.*could not verify/, [["--version"]]],
  ]) await t.test(name, (t) => {
    const s = returnRoute(t, opts);
    if (name === "briefing directory is a file") writeFileSync(join(vmApp(s), "automagik-herdr/briefings"), "occupied");
    if (name === "hc has a missing interpreter") exe(join(s.bin, "hc"), `#!${join(s.root, "missing-interpreter")}\n`);
    if (name === "wrong target core") s.setRemote((state) => { state.core.id = "unexpected"; });
    if (name === "pane socket has no core") s.setState((state) => { state.machines[0].env.HC_SOCKET = join(s.root, "unused.sock"); });
    assertRouteRefused(s, ["start", "Hedge", ...s.on], why);
    assert.deepEqual(readJsonLines(s.remoteLog), versions);
    const probe = s.calls().find((call) => call[0] === "exec" && call.some((word) => word.includes("hc --version")));
    if (!["no app home", "briefing directory is a file"].includes(name)) {
      assert.ok(probe);
      assert.equal(probe[probe.indexOf("--") + 5], `${s.shim}:${s.execPath}`);
      assert.equal(existsSync(join(s.root, "unused.sock")), false);
    }
  });
});

test("#1635 an ambiguous target name or core ID in A's machine list refuses before dispatch", (t) => {
  const s = returnRoute(t);
  const start = ["start", "Hedge", ...s.on];
  for (const alias of [{ id: "vm" }, { name: CORE }, { name: LEAD_CORE }, { id: LEAD_CORE }]) {
    s.setState((state) => { state.machines[1] = { name: "other", id: "other-id", state: "connected", ...alias }; });
    assertRouteRefused(s, start, /target core identity is ambiguous/);
    assert.equal(s.hcState().terminals[0].grants, undefined);
  }
});

test("#1635 both pane names taken refuses before writing a launch file", (t) => {
  const s = returnRoute(t);
  s.setRemote((state) => state.terminals.push(
    { address: "t2", name: "hedge", state: "live" },
    { address: "t3", name: `hedge-${HEDGE.slice(-4)}`, state: "live" },
  ));
  assertRouteRefused(s, ["start", "Hedge", ...s.on], /No unique pane name/);
});

test("#1635 a target machine name or ID that captures the route refuses before preparation", (t) => {
  const s = returnRoute(t);
  const other = join(s.root, "capturing-hc.json");
  writeFileSync(other, JSON.stringify({ terminals: [{ address: "t1", state: "live" }] }));
  for (const machine of [{ name: LEAD_CORE, id: "another-core" }, { name: "alternate", id: LEAD_CORE }]) {
    s.setRemote((state) => { state.machines = [{ ...machine, state: "connected", remoteState: other }]; });
    assertRouteRefused(s, ["start", "Hedge", ...s.on], /captures the return address/);
    assert.equal(JSON.parse(readFileSync(other, "utf8")).sent, undefined);
  }
});

test("#1635 B's own name takes precedence over machines and peers and blocks the return route", (t) => {
  const s = returnRoute(t);
  s.setRemote((state) => {
    state.core.name = LEAD_CORE;
    state.machines = [{ name: LEAD_CORE, id: "away", state: "unreachable" }];
  });
  const collides = executeInPane(s, { cwd: s.project, address: "t2" },
    ["/usr/bin/env", `PATH=${s.execPath}`, "hc", "send", RETURN_TO, "stays on B"]);
  assert.equal(collides.status, 0, collides.stderr);
  assert.deepEqual(s.remote().sent, [{ to: "t1", text: "stays on B" }]);
  assert.equal(s.hcState().sent, undefined);
  s.setRemote((state) => { state.machines = []; });
  assertRouteRefused(s, ["start", "Hedge", ...s.on], /core or machine name or ID.*captures/);
  s.setRemote((state) => { state.core = { id: LEAD_CORE, name: "target" }; });
  s.setState((state) => { state.machines[0].id = LEAD_CORE; });
  assertRouteRefused(s, ["start", "Hedge", ...s.on], /captures the return address/);
});

for (const bot of [HEDGE, ATLAS]) test(`#1635 a finished ${bot === HEDGE ? "same-bot seat" : "other bot's seat"} leaves the local holder free`, (t) => {
  const s = returnRoute(t);
  exe(join(s.root, "bin", "claude"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(s.app, "automagik-herdr/holders.json"), JSON.stringify({ holders: ["vm"] }));
  s.setState((state) => state.terminals.push({ address: "t8", cwd: s.project, created_ms: 8, state: "finished", labels: { bot } }));
  seedCallerLedger(s, [attachRow({ event: "attach", bot, project: s.project, terminal: "t8", core: LEAD_CORE, created_ms: 8, by: "start" })]);
  const args = ["start", "Hedge", "--project", s.project, "--json", ...(bot === HEDGE ? ["--holder", "local"] : [])];
  const r = s.cli(args);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.deepEqual(s.rows().map(({ event, terminal }) => [event, terminal]), [["attach", "t8"], ["end", "t8"], ["attach", "t100"]]);
  assert.ok(s.calls().some((c) => c[0] === "run" && !c.includes("--on")));
});

test("#1635 a local caller start and restart repair a stale CLI link, while a linked attempt preserves it", (t) => {
  const s = returnRoute(t);
  exe(join(s.root, "bin", "claude"), "#!/bin/sh\nexit 0\n");
  const pack = join(s.app, "mods/am-sidebar/bin");
  const bin = join(s.home, ".local/bin");
  for (const dir of [pack, bin]) mkdirSync(dir, { recursive: true });
  const wrapper = join(pack, "automagik-herdr"), old = `${wrapper}.mjs`;
  writeFileSync(wrapper, "");
  writeFileSync(old, "");
  const link = join(bin, "automagik-herdr");
  symlinkSync(old, link);
  assertRouteRefused(s, ["restart", "Hedge", ...s.on], /Linked restarts/);
  assert.equal(readlinkSync(link), old);
  for (const verb of ["start", "restart"]) {
    const r = s.cli([verb, "Hedge", "--project", s.project, "--json", ...(verb === "restart" ? ["--force"] : [])]);
    assert.equal(r.code, 0, r.err);
    assert.equal(readlinkSync(link), wrapper);
    rmSync(link);
    symlinkSync(old, link);
  }
});

// These rows also run in sandboxes without Unix pipes/sockets for child output.
function cliFileOutput(root, args, env) {
  const stdout = join(root, "child-stdout"), stderr = join(root, "child-stderr");
  const out = openSync(stdout, "w"), err = openSync(stderr, "w");
  try {
    const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: ["ignore", out, err] });
    if (result.error) throw result.error;
    return { status: result.status, stdout: readFileSync(stdout, "utf8"), stderr: readFileSync(stderr, "utf8") };
  } finally {
    closeSync(out);
    closeSync(err);
    rmSync(stdout);
    rmSync(stderr);
  }
}

test("#1635 a malicious machine name never appears in a suggested command and the refusal explains the grant", (t) => {
  const root = scratchRoot(t, "am-1635-name-");
  const name = "vm; $(touch should-not-exist)";
  const r = cliFileOutput(root, [CLI, "restart", "Hedge", "--machine", name, "--project", root, "--force", "--json"],
    { ...process.env, HOME: root, HERDR_APP_HOME: root, AUTOMAGIK_HERDR_TEST_ROOTS: root, HC_TERMINAL_ID: "t1" });
  assert.equal(r.status, 1, r.stderr);
  assert.doesNotMatch(r.stderr, /should-not-exist|\$\(/);
  assert.match(r.stderr, /hc run --bg --on M with/);
  assert.match(r.stderr, /whole target core.*outlives the lead.*notes queue.*sends can fail/);
  assert.match(r.stderr, /inbound peer.*later alias change.*cannot see the target's inbound peers/);
  assert.equal(JSON.parse(r.stdout).refused, "linked-return-route");
  assert.deepEqual(readdirSync(root), []);
});

for (const nth of [0, 1, 3]) test(`#1635 existing pane reports its observed parent at candidate check ${nth}`, (t) => {
  const s = returnRoute(t);
  const pane = atlasPane({ labels: { bot: HEDGE }, parent: nth === 1 ? null : "another-peer/t9", cwd: s.project });
  if (nth === 0) s.setRemote((state) => state.terminals.push({ ...pane, address: "t8" }));
  else s.setState((state) => { state.addAfterLs = { nth, terminal: pane }; });
  if (nth === 3) s.fakeWindow({ spaces: [], place: true });
  const before = linkedFiles(s);
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.json().running, /t8$/);
  assert.equal(r.json().parent, pane.parent);
  const after = linkedFiles(s);
  if (nth === 3) {
    const briefings = join(vmApp(s), "automagik-herdr/briefings");
    const claude = join(s.project, ".claude");
    const settings = join(claude, "settings.local.json");
    assert.deepEqual(readdirSync(briefings), [], "the launch file and UUID directory were removed");
    const installed = JSON.parse(readFileSync(settings, "utf8"));
    assert.ok(hookOf(s).includes(join(vmApp(s), "automagik-herdr/briefing.mjs")));
    assert.equal(installed.hooks.UserPromptSubmit.length, 1);
    assert.deepEqual(s.appCalls().filter(([op]) => op === "do").map(([, command]) => command), ["space.new", "space.close"]);
    assert.deepEqual(s.windowNow().spaces, []);
    assert.equal(s.remote().terminals.find((p) => p.address === "t-sh1").state, "finished");
    assert.equal(s.remote().terminals.find((p) => p.address === "t8").state, "live");
    const window = join(s.root, "herdr-app.json");
    delete before[window];
    delete after[window];
    assert.deepEqual(Object.keys(after).filter((path) => !(path in before)).sort(), [briefings, claude, settings].sort());
    for (const path of [briefings, claude, settings]) delete after[path];
  }
  assert.deepEqual(after, before);
  noLaunchOrKill(s);
});

function parentedBriefings(s) {
  const dir = join(vmApp(s), "automagik-herdr/briefings");
  return briefedIn(vmApp(s)).filter((name) => UUID.test(name.slice(name.lastIndexOf(".") + 1))).sort().flatMap((name) => {
    const launch = join(dir, name);
    const files = readdirSync(launch).filter((file) => file !== ".pending");
    return files.length ? files.map((file) => join(launch, file)) : [launch];
  });
}

function cliInBackground(s, args, env = {}) {
  return new Promise((done) => execFile(process.execPath, [CLI, ...args], { cwd: s.root, env: { ...s.env, ...env } },
    (error, out, err) => done({ code: error?.code ?? 0, out, err })));
}

async function waitForMarker(path) {
  const until = Date.now() + 10_000;
  while (!existsSync(path) && Date.now() < until) await delay(20);
  assert.ok(existsSync(path), `fixture did not reach ${path}`);
}

function replacementMachine(s) {
  const remoteState = join(s.root, "replacement-hc.json");
  writeFileSync(remoteState, JSON.stringify({ core: { id: "core-of-replacement", name: "replacement" },
    next: 101, terminals: [{ address: "t100", name: "unrelated", cwd: s.project, labels: {}, created_ms: 100, state: "live" }] }));
  const replacement = { ...s.hcState().machines[0], id: "core-of-replacement", remoteState };
  return { replacement, read: () => JSON.parse(readFileSync(remoteState, "utf8")) };
}

test("#1635 caller context pins the target before reading the roster", async (t) => {
  const s = returnRoute(t);
  const switched = replacementMachine(s);
  const pause = join(s.root, "release-roster-read");
  const action = cliInBackground(s, ["start", "Hedge", ...s.on], { HC_FAKE_PAUSE_ROSTER: pause });
  try {
    await waitForMarker(`${pause}.ready`);
    const read = s.calls().find((call) => call[0] === "file" && call.at(-1) === join(s.project, ".herdr/bots.json"));
    assert.deepEqual(read.slice(0, 5), ["file", "read", "--json", "--on", CORE]);
    s.setState((state) => {
      state.machines[0].name = "previous";
      state.machines.push(switched.replacement);
    });
  } finally { writeFileSync(pause, ""); }
  const r = await action;
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /target core changed before launch/);
  noLaunchOrKill(s);
  assert.equal(s.hcState().terminals[0].grants, undefined);
  assert.deepEqual(s.rows(), []);
});

for (const kind of ["ordinary target", "parented target", "parented origin"]) test(`#1635 rebinding the ${kind} core during remote preparation prevents run`, async (t) => {
  const s = returnRoute(t);
  const switched = replacementMachine(s);
  if (kind === "parented origin") rmSync(attachPath(s.app));
  const pause = join(s.root, "continue-hook");
  const action = cliInBackground(s, ["start", "Hedge", ...s.on], {
    HC_FAKE_PAUSE_HOOK: pause, HC_TERMINAL_ID: kind === "ordinary target" ? "" : "t1",
  });
  try {
    await waitForMarker(`${pause}.ready`);
    if (kind !== "ordinary target") assert.equal(parentedBriefings(s).length, 1);
    s.setState((state) => {
      if (kind === "parented origin") state.core.id = "replacement-origin";
      else {
        state.machines[0].name = "previous";
        state.machines.push(switched.replacement);
      }
    });
  } finally { writeFileSync(pause, ""); }
  const r = await action;
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /core changed before launch/);
  noLaunchOrKill(s);
  assert.deepEqual(parentedBriefings(s), []);
  assert.deepEqual(s.rows(), []);
  if (kind === "parented origin") assert.equal(existsSync(attachPath(s.app)), false);
});

test("#1635 a lead that ends during remote preparation prevents dispatch", async (t) => {
  const s = returnRoute(t);
  const pause = join(s.root, "finish-lead");
  const action = cliInBackground(s, ["start", "Hedge", ...s.on], { HC_FAKE_PAUSE_HOOK: pause });
  try {
    await waitForMarker(`${pause}.ready`);
    assert.equal(parentedBriefings(s).length, 1);
    s.setState((state) => { state.terminals.find((pane) => pane.address === "t1").state = "finished"; });
  } finally { writeFileSync(pause, ""); }
  const r = await action;
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /requesting terminal is not live on the pinned hc socket/);
  noLaunchOrKill(s);
  assert.deepEqual(parentedBriefings(s), []);
  assert.deepEqual(s.rows(), []);
});

test("#1635 a lead removed after the final pre-run read triggers confirmed cleanup", (t) => {
  const s = returnRoute(t);
  s.setState((state) => { state.removeRunLead = true; });
  const r = s.cli(["start", "Hedge", ...s.on]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /the lead terminal ended during the start; no return route; nothing left running/);
  assert.equal(s.hcState().terminals.some((p) => p.address === "t1"), false);
  assert.equal(s.remote().terminals.some((p) => p.labels?.bot === HEDGE), false);
  assert.deepEqual(s.calls().filter(([op]) => op === "kill"), [["kill", `${CORE}/t100`, "--json"]]);
  assert.deepEqual(parentedBriefings(s), []);
  assert.deepEqual(s.rows(), []);
});

for (const parented of [false, true]) test(`#1635 a local attach completes while the ${parented ? "parented" : "ordinary"} start waits on a remote hook read`, async (t) => {
  const s = returnRoute(t);
  s.setState((state) => state.terminals.push({ address: "t8", cwd: s.project, created_ms: 8, state: "live", labels: {},
    foreground: { argv: ["hermes"], cwd: s.project } }));
  const pause = join(s.root, "release-hook");
  const action = cliInBackground(s, ["start", "Hedge", ...s.on], {
    HC_FAKE_PAUSE_HOOK: pause, HC_TERMINAL_ID: parented ? "t1" : "",
  });
  try {
    await waitForMarker(`${pause}.ready`);
    const attached = s.cli(["attach", "Atlas", "t8", "--project", s.project, "--json"], { HC_TERMINAL_ID: "" });
    assert.equal(attached.code, 0, attached.err);
    assert.ok(s.rows().some((row) => row.bot === ATLAS && row.terminal === "t8"));
    assert.equal(s.calls().some((call) => call[0] === "run"), false, "the start was still waiting for its hook");
  } finally { writeFileSync(pause, ""); }
  const r = await action;
  assert.equal(r.code, 0, r.err);
});

for (const failGet of [false, true]) test(`#1635 rebinding after run leaves an unrelated t100 alone when get ${failGet ? "fails" : "answers"}`, (t) => {
  const s = returnRoute(t);
  const switched = replacementMachine(s);
  s.setState((state) => { state.runRebind = { standby: "previous", replacement: switched.replacement, failGet }; });
  const r = s.cli(["start", "Hedge", ...s.on]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, failGet ? /vm\/t100: .*cleanup is unconfirmed/ : /vm\/t100: .*nothing left running/);
  assert.equal(switched.read().terminals[0].state, "live");
  assert.ok(s.calls().some(([verb, at]) => verb === "get" && at === `${CORE}/t100`));
  assert.deepEqual(s.calls().filter(([verb]) => verb === "kill"), failGet ? [] : [["kill", `${CORE}/t100`, "--json"]]);
  const pane = s.remote().terminals.find((p) => p.address === "t100");
  assert.equal(pane?.state, failGet ? "live" : undefined);
  assert.deepEqual(s.rows(), []);
  assert.deepEqual(parentedBriefings(s), failGet ? [briefingFileOf(pane.argv)] : []);
});

test("#1635 an origin core change after run cleans up the verified pane and its briefing", (t) => {
  const s = returnRoute(t);
  s.setState((state) => { state.runOriginId = "replacement-origin"; });
  const r = s.cli(["start", "Hedge", ...s.on]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /vm\/t100: no return route was confirmed; nothing left running/);
  assert.equal(s.remote().terminals.some((p) => p.address === "t100"), false);
  assert.deepEqual(parentedBriefings(s), []);
  assert.deepEqual(s.rows(), []);
});

test("#1635 an ordinary timed-out run leaves a concurrent parented winner and its briefing in place", async (t) => {
  const s = returnRoute(t);
  const competitor = join(s.root, "ordinary-controller");
  seedCallerLedger({ app: competitor });
  const pause = join(s.root, "ordinary-run");
  const action = cliInBackground(s, ["start", "Hedge", ...s.on], {
    HERDR_APP_HOME: competitor, HC_TERMINAL_ID: "", HC_FAKE_PAUSE_RUN: pause,
    ...runClock(join(s.root, "loser-timeout"), 5100, { timeout: true, beforeRun: true }),
    AUTOMAGIK_HERDR_DEADLINE: String(Date.now() + 30_000),
  });
  try {
    await waitForMarker(`${pause}.ready`);
    const winner = s.cli(["start", "Hedge", ...s.on]);
    assert.equal(winner.code, 0, winner.err);
    writeFileSync(pause, "");
    const loser = await action;
    assert.equal(loser.code, 1, loser.err);
    assert.match(loser.err, /didn't answer within 5 s; vm\/t100: cleanup is unconfirmed/);
    const pane = s.remote().terminals.at(-1);
    assert.equal(pane.state, "live");
    assert.deepEqual(parentedBriefings(s), [briefingFileOf(pane.argv)]);
    assert.equal(s.calls().some(([verb]) => verb === "kill"), false);
  } finally { writeFileSync(pause, ""); await action; }
});

for (const failure of ["write reply lost", "deadline after briefing"]) test(`#1635 ${failure} leaves no launch directory or first controller ledger`, (t) => {
  const s = returnRoute(t);
  rmSync(attachPath(s.app));
  const env = {};
  if (failure === "write reply lost") {
    s.setState((state) => { state.loseExecAnswerContaining = "set -C"; });
  } else {
    const marker = join(s.root, "briefing-write-seen");
    s.setState((state) => { state.markExec = { contains: "set -C", path: marker }; });
    Object.assign(env, launchClock(s, marker, 26_000, 19_000));
  }
  const r = s.cli(["start", "Hedge", ...s.on], env);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, failure === "write reply lost" ? /launch briefing could not be written/ : /30 s limit/);
  noLaunchOrKill(s);
  assert.deepEqual(parentedBriefings(s), []);
  assert.equal(existsSync(attachPath(s.app)), false);
});

test("#1635 a failed launch-file removal is reported on stderr", (t) => {
  const s = returnRoute(t);
  s.setState((state) => { state.loseExecAnswerContaining = "set -C"; state.execTimedOut = ["rmdir --"]; });
  const r = s.cli(["start", "Hedge", ...s.on]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /launch briefing could not be written/);
  assert.match(r.err, /Could not remove launch briefing.*core-of-vm/);
  noLaunchOrKill(s);
  assert.equal(parentedBriefings(s).length, 1);
});

test("#1635 one target listing prunes only older, inactive launch files for this bot", (t) => {
  const s = returnRoute(t);
  function older(n, bot = HEDGE) {
    const ordinary = briefingFilePath(vmApp(s), s.project, bot);
    const label = `10000000-0000-4000-8000-00000000000${n}`;
    const file = join(dirname(ordinary), `${CORE}.${label}`, ordinary.split("/").at(-1));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "previous briefing");
    return { label, file };
  }
  const ended = older(1), absent = older(2), live = older(3), pending = older(4), other = older(5, ATLAS);
  writeFileSync(join(dirname(pending.file), ".pending"), "");
  s.setRemote((state) => state.terminals.push(
    { address: "t8", state: "finished", labels: { "am.launch": ended.label } },
    { address: "t9", state: "live", labels: { "am.launch": live.label } },
  ));
  const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(dirname(ended.file)), false);
  assert.equal(existsSync(dirname(absent.file)), false);
  for (const { file } of [live, pending, other]) assert.equal(readFileSync(file, "utf8"), "previous briefing");
  assert.equal(readJsonLines(s.remoteRpcLog).filter(({ method }) => method === "terminal.list").length, 1);
});

test("#1635 two target cores sharing an app home keep their own launch briefings", (t) => {
  const s = returnRoute(t);
  const start = ["start", "Hedge", ...s.on, "--json"];
  const a = s.cli(start);
  assert.equal(a.code, 0, a.err);
  const first = briefingFileOf(s.remote().terminals.at(-1).argv);
  const original = readFileSync(first, "utf8");
  const otherCore = "core-of-second";
  const otherState = join(s.root, "second-hc.json");
  const other = startFakeCore(t, { HC_FAKE_DIRECT_RPC: "1", HC_FAKE_STATE: otherState,
    AUTOMAGIK_HERDR_TEST_ROOTS: s.root });
  const socket = other.env.AUTOMAGIK_HERDR_CORE_SOCKET;
  const core = s.remote();
  writeFileSync(otherState, JSON.stringify({ ...core, core: { id: otherCore, name: "second" }, next: 100, terminals: [] }));
  s.setState((state) => {
    state.machines.push({ ...state.machines[0], name: "second", id: otherCore, remoteState: otherState,
      env: { ...s.remoteEnv, ...other.env, HC_FAKE_STATE: otherState, HC_SOCKET: socket,
        HC_FAKE_SOCKET_STATES: JSON.stringify({ [socket]: otherState }) } });
  });
  const b = s.cli(["start", "Hedge", "--machine", "second", "--project", s.project, "--json"]);
  assert.equal(b.code, 0, b.err);
  const second = briefingFileOf(JSON.parse(readFileSync(otherState, "utf8")).terminals.at(-1).argv);
  assert.deepEqual(parentedBriefings(s), [first, second].sort());
  assert.equal(readFileSync(first, "utf8"), original);
  assert.equal(s.remote().terminals.at(-1).state, "live");
});

test("#1635 invalid_params for an ID-shaped bot name removes the unlaunched briefing", (t) => {
  const s = returnRoute(t);
  const roster = join(s.project, ".herdr/bots.json");
  const file = JSON.parse(readFileSync(roster, "utf8"));
  file.bots[1].name = "T7";
  writeFileSync(roster, JSON.stringify(file));
  const r = s.cli(["start", HEDGE, ...s.on]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /pane name t7 is shaped like a terminal ID/);
  assert.deepEqual(s.calls().filter(([op]) => op === "run").map((call) => call[call.indexOf("--name") + 1]), ["t7"]);
  assert.equal(s.calls().some(([op]) => op === "kill"), false);
  assert.deepEqual(s.remote().terminals.map((p) => p.address), ["t1"]);
  assert.deepEqual(parentedBriefings(s), []);
  assert.deepEqual(s.rows(), []);
});

for (const winnerParented of [true, false]) test(`#1635 a competing launch cannot overwrite the ${winnerParented ? "parented" : "ordinary"} winner's briefing`, async (t) => {
  const s = returnRoute(t);
  const competitorHome = join(s.root, "other-controller");
  seedCallerLedger({ app: competitorHome });
  const pause = join(s.root, "resume-other-controller");
  const args = ["start", "Hedge", ...s.on, "--json"];
  const loser = cliInBackground(s, args, {
    HERDR_APP_HOME: competitorHome, HC_FAKE_PAUSE_BRIEFING: pause, HC_TERMINAL_ID: winnerParented ? "" : "t1",
  });
  let file, text, lost;
  try {
    await waitForMarker(`${pause}.ready`);
    assert.deepEqual(briefedIn(vmApp(s)), [], "the loser has not written its launch file");
    const won = s.cli(args, { HC_TERMINAL_ID: winnerParented ? "t1" : "" });
    assert.equal(won.code, 0, won.err);
    file = briefingFileOf(s.remote().terminals.at(-1).argv);
    text = readFileSync(file, "utf8");
    assert.equal(text.includes(RETURN_TO), winnerParented);
  } finally {
    writeFileSync(pause, "");
    lost = await loser;
  }
  assert.equal(lost.code, 0, lost.err);
  assert.equal(JSON.parse(lost.out).running, "vm/t100");
  assert.equal(readFileSync(file, "utf8"), text);
  assert.equal(s.remote().terminals.filter((p) => p.labels?.bot === HEDGE && p.state === "live").length, 1);
  assert.equal(s.calls().some((c) => c[0] === "kill"), false);
  assert.deepEqual(parentedBriefings(s), winnerParented ? [file] : []);
  const labels = s.calls().filter(([verb]) => verb === "run").map((call) => call.find((word) => word.startsWith("am.launch=")));
  assert.equal(labels.length, 1);
  assert.equal(Boolean(labels[0]), winnerParented);
});

test("#1635 wrong parent and lost replies report cleanup only when observed", async (t) => {
  for (const [name, flags, message, finished] of [
    ["parent mismatch", { dropRunParent: true }, /no return route was confirmed; nothing left running/, true],
    ["cleanup reply lost after kill", { dropRunParent: true, loseCleanupReply: true }, /nothing left running/, true],
    ["cleanup reply and verification lost", { dropRunParent: true, loseCleanupReply: true, loseCleanupGet: true }, /vm\/t100: .*cleanup is unconfirmed/, true],
    ["cleanup did not take", { dropRunParent: true, failKill: "vm/t100" }, /vm\/t100: .*cleanup is unconfirmed/, false],
    ["run reply lost after spawn", { loseRunReply: true }, /launch outcome unknown; nothing left running/, true],
  ]) await t.test(name, (t) => {
    const s = returnRoute(t);
    s.setState((state) => Object.assign(state, flags));
    const r = s.cli(["start", "Hedge", ...s.on, "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.out, "");
    assert.match(r.err, message);
    assert.doesNotMatch(r.err, /nothing was started/);
    assert.equal(r.err.includes("nothing left running"), finished && !flags.loseCleanupGet);
    const pane = s.remote().terminals.find((p) => p.address === "t100");
    assert.equal(pane?.state, finished ? (flags.loseCleanupReply ? "finished" : undefined) : "live");
    assert.deepEqual(s.rows(), []);
    assert.deepEqual(parentedBriefings(s), finished && !flags.loseCleanupGet ? [] : [briefingFileOf(pane.argv)]);
  });
});

// #206 (c): history --machine reads only the rows this computer wrote for that machine's core
// and the linked project. A machine's name may change, so the core id decides, never the name.
test("#206 history --machine shows this computer's rows for the linked core and project only", (t) => {
  const s = scene(t);
  const GONE = "b-goneaaaaaa";
  const at = (m) => `2026-11-18T00:${String(m).padStart(2, "0")}:00.000Z`;
  const local = { v: 1, event: "attach", bot: ATLAS, project: s.project, terminal: "t8", core: "core-of-this", created_ms: 1, at: at(1), by: "attach" };
  seedCallerLedger(s, [
    local,
    linkedRow(s, { terminal: "t21", at: at(2) }),
    linkedRow(s, { event: "detach", terminal: "t21", at: at(3), by: "detach" }),
    linkedRow(s, { terminal: "t22", project: join(s.root, "vm", "other"), at: at(4) }),
    linkedRow(s, { terminal: "t23", core: "core-of-another", at: at(5) }),
    linkedRow(s, { terminal: "t24", machine: "old-vm-name", at: at(6) }),
    linkedRow(s, { bot: GONE, terminal: "t25", at: at(7) }),
  ]);
  const before = linkedBytes(s);
  const from = s.calls().length;

  const json = s.cli(["history", "Atlas", ...s.on, "--json"]);
  assert.equal(json.code, 0, json.err);
  const out = json.json();
  assert.deepEqual([out.id, out.name, out.machine], [ATLAS, "Atlas", "vm"]);
  assert.deepEqual(out.attach.map((r) => [r.event, r.terminal]), [["attach", "t21"], ["detach", "t21"], ["attach", "t24"]]);
  // The rows pass as written (bots.attach-ledger@1): nothing added, nothing taken.
  assert.deepEqual(out.attach[0], linkedRow(s, { terminal: "t21", at: at(2) }));
  assert.deepEqual(out.attach[2], linkedRow(s, { terminal: "t24", machine: "old-vm-name", at: at(6) }));
  // The worker ledger is this computer's: nothing of it is shown for a linked machine.
  assert.deepEqual([out.starts, out.workers, out.sessions, out.transcript], [[], [], [], null]);

  const text = s.cli(["history", "Atlas", ...s.on]);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, new RegExp(`^Atlas \\(${ATLAS}\\) on vm$`, "m"));
  for (const seen of [/attached to t21/, /detached from t21/, /attached to t24/]) assert.match(text.out, seen);
  for (const other of ["t8", "t22", "t23", "t25"]) assert.doesNotMatch(text.out, new RegExp(`\\b${other}\\b`));

  // A removed bot, by its bare id, still answers from the rows.
  const gone = s.cli(["history", GONE, ...s.on, "--json"]);
  assert.equal(gone.code, 0, gone.err);
  assert.deepEqual([gone.json().id, gone.json().name, gone.json().machine], [GONE, null, "vm"]);
  assert.deepEqual(gone.json().attach.map((r) => r.terminal), ["t25"]);

  // Nothing recorded for that core and project: the empty state names the machine.
  const empty = s.cli(["history", "Hedge", ...s.on]);
  assert.equal(empty.code, 0, empty.err);
  assert.match(empty.out, /^Hedge \(b-hedgeaaaaa\) on vm$/m);
  assert.match(empty.out, /nothing recorded by this computer for vm/);

  // A read only: no ledger or bots file changed, no pane started, keyed or killed.
  assert.deepEqual(linkedBytes(s), before);
  noLaunchOrKill(s, from);
});

test("#206 history --machine refuses a machine that isn't linked, and a name the project doesn't define", (t) => {
  const s = scene(t);
  seedCallerLedger(s, [linkedRow(s)]);
  const unknown = s.cli(["history", "Atlas", "--machine", "nosuch", "--project", s.project, "--json"]);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.err, /nosuch can't be reached|isn't a linked machine/);
  assert.equal(unknown.out.trim(), "");
  // Only a bare id may name a removed bot; an unknown name is still an error.
  const name = s.cli(["history", "Nobody", ...s.on]);
  assert.notEqual(name.code, 0);
  assert.equal(name.out.trim(), "");
});

test("restart --machine --expect-pane: the shown binding restarts", (t) => {
  const pane = atlasPane({ status: { state: "idle", app: "hermes" } });
  const s = scene(t, { terminals: [pane] });
  assert.equal(s.cli(["attach", ATLAS, "vm/t8", ...s.on]).code, 0);
  const shown = `${CORE}/t8/${pane.created_ms}`;
  const r = s.cli(["restart", ATLAS, ...s.on, "--expect-pane", shown, "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().terminal, r.json().machine, r.json().replaced], ["t100", "vm", "t8"]);
  assert.equal(r.json().retired, "ended");
  assert.equal(s.hcState().terminals.some((p) => p.address === "vm/t8"), false);
});

for (const pinned of [true, false]) {
  test(pinned
    ? "restart --machine --expect-pane: the old pane is looked at and ended while the ledger lock is held"
    : "restart --machine without --expect-pane ends the old pane after the ledger is let go, as before", (t) => {
    const pane = atlasPane({ status: { state: "idle", app: "hermes" } });
    const s = scene(t, { terminals: [pane] });
    assert.equal(s.cli(["attach", ATLAS, "vm/t8", ...s.on]).code, 0);
    s.setState((state) => { state.lockProbe = { path: `${attachPath(s.app)}.lock`, terminal: "vm/t8" }; });
    const expect = pinned ? ["--expect-pane", `${CORE}/t8/${pane.created_ms}`] : [];
    const r = s.cli(["restart", ATLAS, ...s.on, ...expect, "--fresh", "--json"]);
    assert.equal(r.code, 0, r.err);
    if (!pinned) assert.equal(Object.hasOwn(r.json(), "retired"), false);
    const { terminals, lockProbe: { seen } } = s.hcState();
    assert.equal(terminals.some((p) => p.address === "vm/t8"), false);
    const kill = seen.findIndex(({ call }) => call === "kill");
    assert.deepEqual(seen[kill], { call: "kill", held: pinned });
    assert.deepEqual(seen.slice(0, kill).findLast(({ call }) => call === "get"), { call: "get", held: pinned });
  });
}

test("restart --machine rechecks the linked old pane before killing it", (t) => {
  const pane = atlasPane({ status: { state: "idle", app: "hermes" } });
  const s = scene(t, { terminals: [pane] });
  assert.equal(s.cli(["attach", ATLAS, "vm/t8", ...s.on]).code, 0);
  s.setState((state) => { state.failGetOnRun = ["vm/t8"]; });
  const r = s.cli(["restart", ATLAS, ...s.on, "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.equal(heldIn(foldAttach(s.rows()), ATLAS, CORE).terminal, "t100");
  const calls = s.calls();
  const replacement = calls.findLastIndex(([op, id]) => op === "get" && id === "vm/t100");
  assert.ok(replacement > calls.findIndex(([op]) => op === "run"));
  assert.ok(calls.slice(replacement + 1).some(([op, id]) => op === "get" && id === "vm/t8"));
  assert.ok(!calls.some(([op, id]) => op === "kill" && id === "vm/t8"));
  assert.equal(s.hcState().terminals.find((p) => p.address === "vm/t8").state, "live");
});

test("restart --machine leaves an old pane that finishes before the kill listed", (t) => {
  const pane = atlasPane({ status: { state: "idle", app: "hermes" } });
  const s = scene(t, { terminals: [pane] });
  assert.equal(s.cli(["attach", ATLAS, "vm/t8", ...s.on]).code, 0);
  s.setState((state) => { state.terminals[0].exitAfterGets = 3; });
  const r = s.cli(["restart", ATLAS, ...s.on, "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.ok(!s.calls().some(([op, id]) => op === "kill" && id === "vm/t8"));
  assert.equal(s.hcState().terminals.find((p) => p.address === "vm/t8")?.state, "finished");
});

test("restart --machine --expect-pane: a pane given to another bot while the replacement starts is refused and that pane is never ended", (t) => {
  const pane = atlasPane({ status: { state: "idle", app: "hermes" } });
  const s = scene(t, { terminals: [pane] });
  assert.equal(s.cli(["attach", ATLAS, "vm/t8", ...s.on]).code, 0);
  const rows = s.rows();
  const held = heldIn(foldAttach(rows), ATLAS, CORE);
  const other = "b-bbbbbbbbbb";
  s.setState((state) => {
    state.onRunWrite = { path: attachPath(s.app), text: [
      ...rows, closingRow(held, "detach", "detach"), { ...held, bot: other },
    ].map((row) => `${JSON.stringify(row)}\n`).join("") };
  });
  const shown = `${CORE}/t8/${pane.created_ms}`;
  const r = s.cli(["restart", ATLAS, ...s.on, "--expect-pane", shown, "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "binding");
  assert.equal(r.json().error, "Atlas's pane couldn't be confirmed as the one shown (vm/t8); nothing was restarted.");
  assert.deepEqual(s.calls().filter((call) => call[0] === "kill"), [["kill", "vm/t100", "--json"]]);
  assert.equal(s.hcState().terminals.find((p) => p.address === "vm/t8").state, "live");
  assert.equal(heldIn(foldAttach(s.rows()), other, CORE).terminal, "t8");
  assert.ok(s.rows().every((row) => row.terminal !== "t100"));
});

test("restart --machine --expect-pane: the shown pane attached to the same bot id in another project is refused and never ended", (t) => {
  const pane = atlasPane({ status: { state: "idle", app: "hermes" } });
  const s = scene(t, { terminals: [pane] });
  assert.equal(s.cli(["attach", ATLAS, "vm/t8", ...s.on]).code, 0);
  const other = scratchProject(join(s.project, ".."), "other", {
    isGit: false, bots: JSON.parse(readFileSync(join(s.project, ".herdr/bots.json"), "utf8")),
  });
  const rows = s.rows();
  const held = heldIn(foldAttach(rows), ATLAS, CORE);
  s.setState((state) => {
    state.onRunWrite = { path: attachPath(s.app), text: [
      ...rows, closingRow(held, "detach", "detach"), { ...held, project: other },
    ].map((row) => `${JSON.stringify(row)}\n`).join("") };
  });
  const shown = `${CORE}/t8/${pane.created_ms}`;
  const r = s.cli(["restart", ATLAS, ...s.on, "--expect-pane", shown, "--fresh", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "binding");
  assert.deepEqual(s.calls().filter((call) => call[0] === "kill"), [["kill", "vm/t100", "--json"]]);
  assert.equal(s.hcState().terminals.find((p) => p.address === "vm/t8").state, "live");
  const now = heldIn(foldAttach(s.rows()), ATLAS, CORE);
  assert.deepEqual([now.project, now.terminal], [other, "t8"]);
  assert.ok(s.rows().every((row) => row.terminal !== "t100"));
});

test("restart --machine --expect-pane: an old pane that can't be looked at or ended is reported unconfirmed, never as ended", async (t) => {
  for (const [step, failure] of [["lookup", { failGetOnRun: ["vm/t8"] }], ["kill", { failKill: "vm/t8" }],
    ["lookup-internal-exit-3", { failGetOnRun: ["vm/t8"], failGetExit: 3 }]]) {
    await t.test(step, (t) => {
      const pane = atlasPane({ status: { state: "idle", app: "hermes" } });
      const s = scene(t, { terminals: [pane] });
      assert.equal(s.cli(["attach", ATLAS, "vm/t8", ...s.on]).code, 0);
      s.setState((state) => { Object.assign(state, failure); });
      const shown = `${CORE}/t8/${pane.created_ms}`;
      const r = s.cli(["restart", ATLAS, ...s.on, "--expect-pane", shown, "--fresh", "--json"]);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.json().retired, "unconfirmed");
      assert.equal(heldIn(foldAttach(s.rows()), ATLAS, CORE).terminal, "t100");
      assert.equal(s.hcState().terminals.find((p) => p.address === "vm/t8").state, "live");
      if (step !== "kill") {
        assert.ok(!s.calls().some(([op, address]) => op === "kill" && address === "vm/t8"));
        assert.ok(r.json().warnings.some((w) => w.includes("check in Herdr that it is still")));
      }
    });
  }
});

// ---- #1208: a worker on a chosen agent home on the linked machine is read by its launch argv ----

const CHOSEN_LAUNCH = "0f0e0d0c-0b0a-4908-8706-050403020100";
const chosenArgv = (agent = "claude", home = "/srv/am-scene/homes/b") => ["/usr/bin/env", ...envWords(["PATH=/bin"], chosenHomeWords(agent, home, CHOSEN_LAUNCH)), agent];

test("#1208 linked attach refuses a chosen-home worker by its launch argv, before any row or label", (t) => {
  const s = scene(t, { terminals: [atlasPane({ address: "vm/t9", name: "w9", argv: chosenArgv(),
    foreground: { argv: chosenArgv(), cwd: undefined }, status: { state: "idle", app: "claude-code" } })] });
  const r = s.cli(["attach", "Hedge", "vm/t9", ...s.on]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /vm\/t9 is a worker on a chosen agent home; it can't be a Bot's seat/);
  assert.deepEqual(s.rows(), []);
  assert.equal(s.calls().some((c) => c[0] === "label"), false);
});

test("#1208 linked attach checks the remote project ledger against the linked core", (t) => {
  const s = scene(t, { terminals: [atlasPane({ address: "vm/t9", labels: {}, created_ms: 9, argv: undefined })] });
  const dir = join(s.project, ".herdr/app-home/automagik-herdr");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workers.jsonl"), `${JSON.stringify({ event: "start", kind: "worker", terminal: "t9", core: CORE,
    created_ms: 9, agentHome: "/homes/b" })}\n`, { mode: 0o600 });
  const r = s.cli(["attach", "Atlas", "vm/t9", ...s.on]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /vm\/t9 is a worker on a chosen agent home/);
  assert.deepEqual(s.rows(), []);
});

test("#1208 linked restart never replaces a binding whose pane is a chosen-home worker", (t) => {
  const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" } })] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  s.setState((st) => { st.terminals.find((x) => x.address === "vm/t8").argv = chosenArgv("codex"); });
  const r = s.cli(["restart", "Atlas", ...s.on, "--fresh", "--force"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /vm\/t8 is a worker on a chosen agent home; it can't be a Bot's seat/);
  assert.equal(s.calls().some((c) => c[0] === "run" || c[0] === "kill"), false);
});

test("#1208 linked start recovery uses argv when ls supplies it and keeps dev's call budget", (t) => {
  for (const [argv, chosen] of [[chosenArgv(), true], [["hermes", "--tui"], false], [undefined, false]]) {
    const s = scene(t);
    const reply = join(s.root, "ls-after-run.json");
    const rows = { terminals: [{ address: "vm/t100", name: "atlas", argv }] };
    s.setState((st) => { st.runNoAddress = true; st.onRunWrite = { path: reply, text: JSON.stringify(rows) }; });
    exe(join(s.root, "bin/hc"), `#!/bin/sh\nif [ "$1 $2" = "ls --json" ] && [ -f "${reply}" ]; then\n`
      + `  "${process.execPath}" "${FAKE_HC}" "$@" >/dev/null && exec cat "${reply}"\nfi\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
    const r = s.cli(["start", "Atlas", ...s.on]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, chosen ? /vm\/t100 is named atlas, but it is a worker on a chosen agent home, so it was left as it is/
      : /hc run on vm gave no terminal address \(\{\}\); the pane it started \(vm\/t100, named atlas\) was ended\./);
    const calls = s.calls();
    const ledgerRead = ["file", "read", "--json", "--on", "vm", join(s.project, ".herdr/app-home/automagik-herdr/workers.jsonl")];
    assert.deepEqual(calls.slice(calls.findIndex((c) => c[0] === "run") + 1),
      chosen ? [["ls", "--json"]] : [["ls", "--json"], ledgerRead, ["get", "vm/t100", "--json"],
        ["kill", "vm/t100", "--json"], ["get", "vm/t100", "--json"], ["rm", "vm/t100", "--json"]]);
    assert.deepEqual(s.rows(), []);
  }
});

test("#1208 an ordinary linked run timeout has enough time for dev's lookup and kill", (t) => {
  const s = scene(t);
  const marker = join(s.root, "run-started"), clock = join(s.root, "clock.mjs");
  s.setState((st) => { st.onRunWrite = { path: marker, text: "started" }; });
  // Once hc run has spawned the pane, the CLI consistently sees ten seconds left.
  writeFileSync(clock, `import { existsSync } from "node:fs";
const now = Date.now.bind(Date);
if (process.argv[1] === ${JSON.stringify(CLI)}) {
  Date.now = () => existsSync(${JSON.stringify(marker)}) ? Number(process.env.AUTOMAGIK_HERDR_DEADLINE) - 10_000 : now();
}
`);
  const timeout = runClock(join(s.root, "run-timeout"), 5100, { timeout: true });
  const r = s.cli(["start", "Atlas", ...s.on], { ...timeout, AUTOMAGIK_HERDR_DEADLINE: String(Date.now() + 30_000),
    NODE_OPTIONS: `${timeout.NODE_OPTIONS} --import=${clock}` });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /hc run on vm didn't answer within 5 s; the pane it started \(vm\/t100, named atlas\) was ended\./);
  const calls = s.calls();
  const ledgerRead = ["file", "read", "--json", "--on", "vm", join(s.project, ".herdr/app-home/automagik-herdr/workers.jsonl")];
  assert.deepEqual(calls.slice(calls.findIndex((c) => c[0] === "run") + 1), [["ls", "--json"], ledgerRead, ["get", "vm/t100", "--json"],
    ["kill", "vm/t100", "--json"], ["get", "vm/t100", "--json"], ["rm", "vm/t100", "--json"]]);
  assert.equal(s.hcState().terminals.some((p) => p.address === "vm/t100"), false);
  assert.deepEqual(s.rows(), []);
});

test("#1208 a normal linked seat reply to a reused address refuses before binding or cleanup", (t) => {
  for (const created_ms of [5, null]) {
    const s = scene(t);
    s.setState((st) => { st.getReply = { "vm/t100": { ...atlasPane({ address: "vm/t100", created_ms }),
      name: "chosen-worker", argv: chosenArgv("codex") } }; });
    const r = s.cli(["start", "Atlas", ...s.on]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /vm\/t100 is a worker on a chosen agent home; it can't be a Bot's seat/);
    assert.deepEqual(s.rows(), []);
    assert.equal(s.calls().some((c) => c[0] === "kill" || c[0] === "label"), false);
  }
});

test("#1208 linked restart ends an ordinary replacement without created_ms as on dev", (t) => {
  const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" } })] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const before = linkedBytes(s);
  s.setState((st) => { st.getReply = { "vm/t100": atlasPane({ address: "vm/t100", created_ms: null, argv: KEEP }) }; });
  const r = s.cli(["restart", "Atlas", ...s.on, "--fresh", "--force"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /vm\/t100 started, but hc get gave no created_ms, so it could have no attach row; it was ended\./);
  assert.deepEqual(linkedBytes(s), before);
  const calls = s.calls();
  assert.deepEqual(calls.slice(calls.findIndex(([verb]) => verb === "run") + 1), [["get", "vm/t100", "--json"],
    ["file", "read", "--json", "--on", "vm", join(s.project, ".herdr/app-home/automagik-herdr/workers.jsonl")],
    ["get", "vm/t100", "--json"], ["kill", "vm/t100", "--json"]]);
  assert.deepEqual(s.hcState().terminals.map((x) => [x.address, x.state]), [["vm/t8", "live"], ["vm/t100", "finished"]]);
});

test("#1208 linked restart leaves a chosen worker found during readiness alone", (t) => {
  const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" } })] });
  assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
  const before = linkedBytes(s);
  const chosen = join(s.root, "chosen-get.json");
  const first = join(s.root, "initial-get");
  writeFileSync(first, "");
  writeFileSync(chosen, JSON.stringify(atlasPane({ address: "vm/t100", cwd: s.project, created_ms: 100, argv: chosenArgv() })));
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1 $2" = "get vm/t100" ]; then
  if [ -f "${first}" ]; then rm -f "${first}"
  else
    "${process.execPath}" "${FAKE_HC}" "$@" >/dev/null || exit $?
    exec cat "${chosen}"
  fi
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.cli(["restart", "Atlas", ...s.on, "--fresh", "--force"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /vm\/t100 is a worker on a chosen agent home; it can't be a Bot's seat/);
  assert.deepEqual(linkedBytes(s), before);
  assert.deepEqual(s.calls().filter(([verb]) => verb === "kill"), []);
  assert.deepEqual(s.hcState().terminals.map((x) => [x.address, x.state]), [["vm/t8", "live"], ["vm/t100", "live"]]);
});

test("#1208 linked --force refuses a chosen descendant even if an intermediate get fails", (t) => {
  for (const failure of [null, { failGet: ["vm/t7"] }, { failGet: ["vm/t7"], failGetExit: 3 },
    { getReply: { "vm/t7": null } }, { getReply: { "vm/t7": {} } }]) {
    const intermediate = failure !== null;
    const child = { address: "vm/t9", name: "w9", state: "live", created_ms: 9, parent: intermediate ? "vm/t7" : "vm/t8", labels: {},
      die_with_parent: true, argv: chosenArgv("codex"), foreground: { argv: chosenArgv("codex") }, status: { state: "idle", app: "codex" } };
    const helper = { ...child, address: "vm/t7", name: "w7", parent: "vm/t8", argv: ["codex"] };
    const s = scene(t, { terminals: [atlasPane({ status: { state: "idle", app: "hermes" } }), child, ...(intermediate ? [helper] : [])] });
    assert.equal(s.cli(["attach", "Atlas", "vm/t8", ...s.on]).code, 0);
    if (failure) s.setState((st) => { Object.assign(st, failure); });
    const r = s.cli(["restart", "Atlas", ...s.on, "--fresh", "--force"]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /vm\/t9 is a worker on a chosen agent home that would end with its parent \(under vm\/t8\)/);
    assert.equal(s.calls().some((c) => c[0] === "run" || c[0] === "kill"), false);
  }
});

// The native proof (#206): CI's "am on a linked machine (native)" job sets this on a real Linux and
// macOS arm64 runner; elsewhere the native row is skipped.
const NATIVE = process.env.AM_LINKED_NATIVE === "1";
// A service's PATH (launchd's, a sparse systemd unit's): no node and no user folders on it.
const SPARSE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

// Install the real signed part into the fake target first, with no Herdr app home there. `native`:
// that target is this computer's own system (its uname, tools and a sparse service PATH, node
// found the way run.sh finds Homebrew's).
function amOnly(s, { native = false } = {}) {
  const home = join(s.root, "vm"), bin = join(home, ".local/bin");
  const store = join(home, ".automagik/parts/automagik.am");
  const lane = signedRelease(s.root);
  const version = "3.162.4";
  const { archive, dir } = lane.pack(version);
  lane.post(version, archive);
  const signed = join(lane.lane, `automagik-am-${version}.tgz`);
  writeFileSync(signed, readFileSync(archive));
  const runtime = join(s.root, "vm-runtime");
  if (native) {
    rmSync(join(s.root, "vm-bin", "uname"));
    s.setState((state) => { state.machines[0].uname = execFileSync("uname", ["-sm"], { encoding: "utf8" }).trim(); });
    mkdirSync(runtime);
    symlinkSync(process.execPath, join(runtime, "node"));
    // On a Mac a linked Start checks that machine's login keychain (#1033), which a desktop
    // session has and a runner's scratch home does not. That check is not this proof, and no test
    // runs the real tool (am-quota-keychain-guard.test.mjs): a stand-in answers as a desktop does.
    if (process.platform === "darwin") exe(join(s.root, "vm-bin", "security"), '#!/bin/sh\n[ "$1" = show-keychain-info ] && exit 0\nexit 2\n');
  }
  const env = { ...process.env, PATH: native ? `${join(s.root, "vm-bin")}:${SPARSE_PATH}` : `${join(s.root, "vm-bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home, HERDR_APP_HOME: vmApp(s), AM_HOME: "", AUTOMAGIK_HERDR_TEST_ROOTS: s.root,
    ...(native ? { AUTOMAGIK_HERDR_RUNTIME_DIRS: runtime } : {}) };
  const r = spawnSync(process.execPath, [join(dir, "bin/am.mjs"), "self", "install", "--signed", lane.lane, "--json"], {
    cwd: home, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(r.status, 0, r.stdout || r.stderr);
  assert.equal(existsSync(vmApp(s)), false);
  mkdirSync(dirname(vmApp(s)), { recursive: true });
  const app = s.cli(["machines", "install", ...s.on, "--app-home", "--json"]);
  assert.equal(app.code, 0, app.err);
  assert.equal(app.raw().state, "made");
  return { store, home, bin, env };
}

function runPrompt(s, far, path, terminal, session, pane) {
  const state = join(s.root, "target-hc.json"), log = join(s.root, "target-hc.log");
  const hook = JSON.parse(readFileSync(path, "utf8")).hooks.UserPromptSubmit[0].hooks[0].command;
  exe(join(far.bin, "hc"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  writeFileSync(state, JSON.stringify({ core: { id: CORE }, terminals: [{ ...pane, address: terminal }] }));
  const prompt = join(s.root, "prompt.json");
  writeFileSync(prompt, JSON.stringify({ session_id: session, prompt: "Continue." }));
  const fd = openSync(prompt, "r");
  try {
    return spawnSync("sh", ["-c", hook], { cwd: dirname(dirname(path)),
      env: { ...far.env, PATH: `${far.bin}:${far.env.PATH}`, HC_TERMINAL_ID: terminal, CLAUDE_PROJECT_DIR: s.project, HC_FAKE_STATE: state, HC_FAKE_LOG: log },
      encoding: "utf8", stdio: [fd, "pipe", "pipe"] });
  } finally { closeSync(fd); }
}

function amAloneStart(t, native) {
  const s = scene(t);
  const far = amOnly(s, { native });
  const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  assert.equal(start.raw().hookWritten, true);
  assert.equal(hookOf(s), amPartHookCommand(vmApp(s), far.store));
  assert.doesNotMatch(start.err, /pane PATH.*resolves am/);
  assert.equal(existsSync(join(vmApp(s), "automagik-herdr/briefing.mjs")), false);
  const pane = s.hcState().terminals.find((pane) => pane.address === "vm/t100");
  const argv = agentPart(startedWith(s));
  const briefing = argv[argv.indexOf("--append-system-prompt-file") + 1];
  assert.match(readFileSync(briefing, "utf8"), /You are Hedge/);
  const session = "resumed-hedge";
  const prompt = runPrompt(s, far, join(s.project, ".claude/settings.local.json"), "t100", session, {
    ...pane, foreground: { ...pane.foreground, argv: ["claude", "--resume", session, "--append-system-prompt-file", briefing] },
  });
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.match(prompt.stdout, /You are Hedge/);
}

test("linked Start on am alone writes the am hook and a resumed prompt gets the bot's briefing", (t) => amAloneStart(t, false));

test("native (#206): on this computer's own system, a linked Start on am alone gets the per-turn briefing from a sparse PATH",
  { skip: !NATIVE && "AM_LINKED_NATIVE=1 (CI's native job on Linux and macOS arm64)" }, (t) => {
  t.diagnostic(`native target: ${execFileSync("uname", ["-sm"], { encoding: "utf8" }).trim()}`);
  amAloneStart(t, true);
});

test("linked Start checks the effective pane PATH and names the installer when am is absent", async (t) => {
  await t.test("PATH_PREPEND shadows am", (t) => {
    const s = scene(t);
    amOnly(s);
    const prepend = join(s.root, "vm-bin");
    exe(join(prepend, "am"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(s.project, ".herdr/pane-env"), `PATH_PREPEND=${prepend}\n`);
    const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
    assert.equal(start.code, 0, start.err);
    assert.ok(start.raw().warnings.some((w) => w.includes(`resolves am to ${prepend}/am`)));
  });
  await t.test("no am or pack", (t) => {
    const s = scene(t);
    mkdirSync(vmApp(s), { recursive: true });
    const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
    assert.equal(start.code, 0, start.err);
    assert.equal(start.raw().hookWritten, false);
    assert.match(start.err, /am machines install --machine vm/);
  });
});

test("linked Attach writes in the session subfolder and keeps its binding when the hook cannot be written", async (t) => {
  for (const blocked of [false, true]) await t.test(blocked ? "hook write fails" : "hook written", (t) => {
    const s = scene(t);
    const far = amOnly(s);
    const folder = join(s.project, "session");
    mkdirSync(folder);
    if (blocked) writeFileSync(join(folder, ".claude"), "not a folder\n");
    s.setState((state) => state.terminals.push(atlasPane({ cwd: s.project, labels: {},
      foreground: { argv: ["claude", "--resume", "attached-hedge"], cwd: folder }, status: { app: "claude-code" } })));
    const attach = s.cli(["attach", "Hedge", "vm/t8", ...s.on, "--json"]);
    assert.equal(attach.code, 0, attach.err);
    assert.equal(attach.raw().hookWritten, !blocked);
    assert.equal(s.rows().at(-1).bot, HEDGE);
    assert.equal(s.hcState().terminals.find((p) => p.address === "vm/t8").labels.bot, HEDGE);
    assert.equal(existsSync(join(s.project, ".claude/settings.local.json")), false);
    if (blocked) assert.match(attach.err, /gets no briefing|couldn't create|can't read/);
    else {
      const settings = JSON.parse(readFileSync(join(folder, ".claude/settings.local.json"), "utf8"));
      assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].command, amPartHookCommand(vmApp(s), far.store));
      assert.match(attach.err, /restart the bot/);
    }
  });
});

test("linked Start with the pack but no stable entry warns without seeding one or using am", (t) => {
  const s = scene(t);
  amOnly(s);
  packAt(vmApp(s));
  const stable = join(vmApp(s), "automagik-herdr/briefing.mjs");
  rmSync(stable);
  const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  assert.equal(start.raw().hookWritten, false);
  assert.match(start.err, /pack is there, but .*briefing\.mjs is missing/);
  assert.equal(existsSync(stable), false);
  assert.equal(existsSync(join(s.project, ".claude/settings.local.json")), false);
});

test("round 1: a read-only pack app-home root keeps linked Start and Attach hooks", async (t) => {
  for (const verb of ["start", "attach"]) await t.test(verb, (t) => {
    const s = scene(t, { isGit: false });
    const app = vmApp(s);
    packAt(app);
    chmodSync(app, 0o555);
    if (verb === "attach") s.setState((state) => state.terminals.push(atlasPane({ cwd: s.project, labels: {},
      foreground: { argv: ["claude", "--resume", "attached-hedge"], cwd: s.project }, status: { app: "claude-code" } })));
    let result;
    try { result = s.cli([verb, "Hedge", ...(verb === "attach" ? ["vm/t8"] : []), ...s.on, "--json"]); }
    finally { chmodSync(app, 0o755); }
    assert.equal(result.code, 0, result.err);
    assert.equal(result.raw().hookWritten, true, result.err);
    assert.ok(hookOf(s).includes(join(app, "automagik-herdr/briefing.mjs")));
  });
});

test("round 1: a pack hook still warns when the pane PATH shadows installed am", (t) => {
  const s = scene(t, { isGit: false });
  amOnly(s);
  packAt(vmApp(s));
  const prepend = join(s.root, "vm-bin");
  exe(join(prepend, "am"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(s.project, ".herdr/pane-env"), `PATH_PREPEND=${prepend}\n`);
  const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  assert.equal(start.raw().hookWritten, true);
  assert.ok(start.raw().warnings.some((w) => w.includes(`resolves am to ${prepend}/am`)));
});

test("round 1: missing linked app home warnings give the project-scoped installer command", (t) => {
  const s = scene(t, { isGit: false });
  const start = s.cli(["start", "Hedge", ...s.on, "--json"]);
  assert.equal(start.code, 0, start.err);
  assert.equal(start.raw().hookWritten, false);
  const command = `am machines install --machine vm --project ${s.project} --app-home`;
  assert.ok(start.raw().warnings.some((w) => w.includes(command)), start.err);
  assert.equal(existsSync(vmApp(s)), false);
});

test("linked Start and Attach diagnose the target's own ledger by core, pane birth and mode", async (t) => {
  for (const mode of ["empty", "conflict", "reused", "unsafe", "attach conflict"]) await t.test(mode, (t) => {
    const s = scene(t);
    amOnly(s);
    const attach = mode === "attach conflict";
    const path = attachPath(vmApp(s));
    mkdirSync(dirname(path), { recursive: true });
    const birth = 1700001000000;
    s.setState((state) => {
      state.runCreatedMs = birth;
      if (attach) state.terminals.push(atlasPane({ cwd: s.project, created_ms: birth,
        foreground: { argv: ["claude"], cwd: s.project }, status: { app: "claude-code" } }));
    });
    const row = attachRow({ event: "attach", core: CORE, terminal: attach ? "t8" : "t100", created_ms: birth - Number(mode === "reused"),
      project: s.project, bot: ATLAS, by: "start" });
    writeFileSync(path, mode === "empty" ? "" : attachLine(row), { mode: 0o600 });
    if (mode === "unsafe") chmodSync(path, 0o662);
    const outcome = s.cli([...(attach ? ["attach", "Hedge", "vm/t8"] : ["start", "Hedge"]), ...s.on, "--json"]);
    assert.equal(outcome.code, 0, outcome.err);
    assert.equal(s.rows().at(-1).bot, HEDGE);
    const lines = outcome.raw().warnings.join("\n");
    if (mode === "unsafe") {
      assert.match(lines, /unsafe ledger/);
      assert.ok(!lines.includes(ATLAS));
    } else if (mode === "conflict" || attach) assert.ok(lines.includes(`to ${ATLAS}; the hook will use that bot`), lines);
    else {
      assert.match(lines, /has no live row for t100/);
      assert.ok(!lines.includes(ATLAS));
    }
  });
});

test("PR 3 a linked saved switch runs at the target and the next plain restart keeps its agent and model", (t) => {
  const s = nativeRestart(t, { status: { state: "idle", app: "hermes" } });
  seedClaudeModel(s.home, "caller-only-model");
  seedClaudeModel(join(s.root, "vm"), "target-only-model");
  const r = s.cli(["restart", ATLAS, ...s.on, "--agent", "claude", "--model", "target-only-model", "--save", "--idle-only", "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual([out.agent, out.model, out.saved, out.replaced], ["claude", "target-only-model", true, "t8"]);
  assert.equal(out.mode, "swap");
  assert.equal(out.session, null);
  assert.equal(s.targetRows().at(-1).terminal, out.terminal);
  assert.equal(s.rows().at(-1).by, "import");
  const file = join(s.project, ".herdr/bots.json");
  const bot = JSON.parse(readFileSync(file, "utf8")).bots.find((b) => b.id === ATLAS);
  assert.deepEqual([bot.agent, bot.model], ["claude", "target-only-model"]);
  s.setState((state) => { state.terminals.find((p) => p.address === `vm/${out.terminal}`).status = { state: "idle", app: "claude-code" }; });
  const later = s.cli(["restart", ATLAS, ...s.on, "--json"]);
  assert.equal(later.code, 0, later.err);
  assert.deepEqual([later.json().agent, later.json().model], ["claude", "target-only-model"]);
});

for (const native of [true, false]) {
  for (const [agent, app, program, flags, words, saved] of [
    ["claude", "claude-code", "claude", ["--model", "opus"], ["--resume", "--model", "opus"], { model: "opus" }],
    ["antigravity", "antigravity", "agy", ["--agy-mode", "plan"], ["--conversation", "--mode", "plan"], { agyMode: "plan" }],
  ]) {
    test(`2287 a linked saved ${agent} switch keeps its session (${native ? "target" : "caller"} attachment)`, (t) => {
      const s = nativeRestart(t, { status: { state: "idle", app }, confirmed: native, caller: native ? "absent" : "bound" });
      const session = "aabbccdd-1234-4abc-8abc-123456789abc";
      const path = join(s.project, ".herdr/bots.json");
      const roster = JSON.parse(readFileSync(path));
      roster.bots[0].agent = agent;
      writeFileSync(path, JSON.stringify(roster));
      if (agent === "antigravity") exe(join(s.root, "vm-bin", program), "#!/bin/sh\nexit 0\n");
      s.setState((state) => {
        const pane = state.terminals[0];
        pane.foreground = { argv: [program], cwd: s.project };
        pane.labels["agent.session"] = session;
      });
      const r = s.cli(["restart", ATLAS, ...s.on, "--agent", agent, ...flags, "--save", "--idle-only", "--json"]);
      assert.equal(r.code, 0, r.err);
      const out = r.json();
      assert.deepEqual([out.mode, out.session, out.saved], ["resume", "***", true]);
      const pane = s.hcState().terminals.find((p) => p.address === `vm/${out.terminal}`);
      assert.equal(pane.labels["agent.session"], session);
      const [resume, flag, value] = words;
      const argv = out.argv;
      assert.equal(argv[argv.indexOf(resume) + 1], "***");
      assert.equal(argv[argv.indexOf(flag) + 1], value);
      const bot = JSON.parse(readFileSync(path)).bots[0];
      for (const [field, value] of Object.entries(saved)) assert.equal(bot[field], value);
    });
  }
}

test("2287 a missing agent at the linked target is described as missing there", (t) => {
  const s = nativeRestart(t, { status: { state: "idle", app: "hermes" } });
  writeFileSync(join(vmApp(s), "programs.json"), JSON.stringify({ programs: { claude: { run: ["uninstalled-2287-fixture"] } } }));
  const r = s.cli(["restart", ATLAS, ...s.on, "--agent", "claude", "--save", "--idle-only", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /isn't installed on that machine/i);
  noLaunchOrKill(s);
});

for (const status of ["working", "blocked"]) {
  test(`PR 3 linked saved switch refuses a ${status} pane before changing the roster or either ledger`, (t) => {
    const s = nativeRestart(t, { status: { state: status, app: "hermes" } });
    const before = s.targetRows();
    const file = join(s.project, ".herdr/bots.json");
    const roster = readFileSync(file, "utf8");
    const r = s.cli(["restart", ATLAS, ...s.on, "--agent", "claude", "--save", "--idle-only", "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "working");
    assert.equal(readFileSync(file, "utf8"), roster);
    assert.deepEqual(s.targetRows(), before);
    assert.deepEqual(s.rows(), []);
    noLaunchOrKill(s);
  });
}

for (const start of [false, true]) {
  test(`PR 3 stopped linked edit ${start ? "saves and starts" : "saves"} a pin found only on that machine`, (t) => {
    const s = scene(t);
    seedCodexModels(s.home, ["caller-only"]);
    seedCodexModels(join(s.root, "vm"), ["target-only"]);
    exe(join(s.root, "vm-bin", "codex"), "#!/bin/sh\nexit 0\n");
    const r = s.cli(["edit", ATLAS, ...s.on, "--agent", "codex", "--model", "target-only", ...(start ? ["--start"] : []), "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().bot.model, "target-only");
    const runs = s.calls().filter(([cmd]) => cmd === "run");
    assert.equal(runs.length, start ? 1 : 0);
    if (start) assert.ok(codexRunWords(s).includes("target-only"));
  });
}

test("PR 3 models reads the linked project's Antigravity cache and its machine's default", (t) => {
  const s = scene(t);
  const farHome = join(s.root, "vm");
  const app = join(farHome, "project-app");
  writeFileSync(join(s.project, ".herdr/pane-env"), `HERDR_APP_HOME=${app}\n`);
  const settings = join(farHome, ".gemini", "antigravity-cli");
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, "settings.json"), JSON.stringify({ model: "target-default" }));
  for (const [home, id] of [[s.app, "caller-only"], [app, "target-only"]]) {
    const folder = join(home, "automagik-herdr");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "antigravity-models.json"), JSON.stringify({
      version: 1, source: "agy models", at: new Date().toISOString(), models: [{ id, label: id }],
    }));
  }
  const r = s.cli(["models", ...s.on, "--agent", "antigravity", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), { def: "target-default", models: ["target-only"], accepted: ["target-only"] });
  noLaunchOrKill(s);
});

test("am stop on a linked machine closes both ledgers and preserves the roster and wake", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE }, status: { state: "idle" } })] });
  const path = join(s.project, ".herdr/bots.json");
  const roster = JSON.parse(readFileSync(path, "utf8"));
  roster.bots.find((b) => b.id === HEDGE).wake = "daily@09:30";
  const before = JSON.stringify(roster, null, 2) + "\n";
  writeFileSync(path, before);
  const row = linkedRow(s, { bot: HEDGE });
  const target = attachPath(vmApp(s));
  seedCallerLedger(s, [row]);
  seedCallerLedger({ app: vmApp(s) }, [{ ...row, machine: null }]);
  exe(join(s.root, "vm-bin", "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  const scheduler = join(s.root, "scheduler.log");
  exe(join(s.root, "vm-bin", "herdr-automations"), `#!/bin/sh
printf '%s\\n' "$*" >> "${scheduler}"
exit 1
`);
  const r = s.cli(["stop", HEDGE, ...s.on, "--expect-pane", `${CORE}/t8/${row.created_ms}`, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), { id: HEDGE, project: s.project, machine: "vm", stopped: true, terminal: "vm/t8" });
  assert.equal(s.rows().at(-1).event, "detach");
  assert.equal(s.rows().at(-1).reason, "finished");
  assert.equal(readAttach(readFileSync(target, "utf8")).rows.at(-1).event, "detach");
  assert.equal(readAttach(readFileSync(target, "utf8")).rows.at(-1).reason, "finished");
  assert.deepEqual(s.calls().filter(([cmd]) => cmd === "kill").map(([, pane]) => pane), ["vm/t8"]);
  assert.ok(!s.hcState().terminals.some((p) => p.state === "live"));
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(existsSync(scheduler), false);
});

test("am stop checks a linked shell's children on the pinned core", (t) => {
  const pane = atlasPane({ labels: { bot: HEDGE }, pid: 9001, foreground: { pid: 9001, argv: ["-bash"] }, children: null });
  const s = scene(t, { terminals: [pane] });
  const row = linkedRow(s, { bot: HEDGE, by: "attach" });
  seedCallerLedger(s, [row]);
  const args = ["stop", HEDGE, ...s.on, "--expect-pane", `${CORE}/t8/${row.created_ms}`, "--json"];
  const env = { HC_FAKE_TWO_CORE: "1" };
  const refused = s.cli(args, env);
  assert.equal(refused.code, 1, refused.err);
  assert.equal(refused.json().refused, "shell-children-unverified");
  noLaunchOrKill(s);
  s.setState((state) => { state.terminals[0].children = []; });
  const stopped = s.cli(args, env);
  assert.equal(stopped.code, 0, stopped.err);
  assert.equal(stopped.json().stopped, true);
  const probes = s.calls().filter((c) => c[0] === "exec" && c.slice(-3).join(" ") === "pgrep -P 9001");
  assert.equal(probes.length, 3);
  assert.ok(probes.every((c) => c[c.indexOf("--on") + 1] === CORE));
});

test("am stop on a linked machine succeeds without a live attachment", (t) => {
  const s = scene(t);
  const r = s.cli(["stop", HEDGE, ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), { id: HEDGE, project: s.project, machine: "vm", stopped: false, running: false });
  noLaunchOrKill(s);
});

test("am stop reports a linked ledger change after stopping and can finish with the same pin", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE }, status: { state: "idle" } })] });
  const app = vmApp(s), path = attachPath(app);
  const row = linkedRow(s, { bot: HEDGE, machine: null });
  seedCallerLedger({ app }, [row]);
  exe(join(s.root, "vm-bin", "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  const snapshot = readFileSync(path, "utf8") + attachLine(linkedRow(s, { terminal: "t9", machine: null }));
  s.setState((state) => { state.onKillWrite = { terminal: "vm/t8", path, text: snapshot }; });
  const args = ["stop", HEDGE, ...s.on, "--expect-pane", `${CORE}/t8/${row.created_ms}`, "--json"];
  const r = s.cli(args);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "detach-failed");
  assert.equal(r.json().paneAction, "stopped");
  assert.equal(readFileSync(path, "utf8"), snapshot);
  const beforeRetry = s.calls().length;
  const retry = s.cli(args);
  assert.equal(retry.code, 0, retry.err);
  assert.equal(retry.json().running, false);
  noLaunchOrKill(s, beforeRetry);
  const rows = readAttach(readFileSync(path, "utf8")).rows;
  assert.equal(rows.at(-1).event, "detach");
  assert.equal(rows.at(-1).terminal, "t8");
  assert.equal(rows.at(-1).reason, "finished");
});

test("PR 4 linked rm removes a stopped bot with no target attach ledger", (t) => {
  const s = scene(t);
  const r = s.cli(["rm", HEDGE, ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().removed, HEDGE);
  assert.equal(existsSync(attachPath(vmApp(s))), false);
});

for (const mode of ["stop", "detach"]) {
  test(`PR 4 linked rm --${mode} closes both ledgers and removes only the target bot`, (t) => {
    const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE }, status: { state: "idle", app: "hermes" } })] });
    const row = linkedRow(s, { bot: HEDGE });
    exe(join(s.root, "vm-bin", "node"), `#!/bin/sh
exec "${process.execPath}" "$@"
`);
    seedCallerLedger(s, [row]);
    seedCallerLedger({ app: vmApp(s) }, [{ ...row, machine: null }]);
    const r = s.cli(["rm", HEDGE, ...s.on, `--${mode}`, "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().removed, HEDGE);
    assert.equal(s.rows().at(-1).event, "detach");
    const targetRows = readAttach(readFileSync(attachPath(vmApp(s)), "utf8")).rows;
    assert.equal(targetRows.at(-1).event, "detach");
    assert.deepEqual(s.calls().filter((c) => c[0] === "kill").map((c) => c[1]), mode === "stop" ? ["vm/t8"] : []);
    if (mode === "detach") assert.deepEqual(s.hcState().terminals[0].labels, {});
  });
}

test("PR 4 linked rm --stop never ends a pane rebound to another generation", (t) => {
  const s = scene(t, { terminals: [atlasPane({ created_ms: 99, labels: { bot: HEDGE } })] });
  const row = linkedRow(s, { bot: HEDGE });
  seedCallerLedger(s, [row]);
  seedCallerLedger({ app: vmApp(s) }, [{ ...row, machine: null }]);
  const r = s.cli(["rm", HEDGE, ...s.on, "--stop", "--force", "--expect-pane", `${CORE}/t8/${row.created_ms}`, "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "pane-changed");
  assert.equal(s.calls().some((c) => c[0] === "kill"), false);
  assert.equal(s.rows().at(-1).event, "attach");
});

test("rm refuses a linked label-only pane in all modes without changing either machine", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE } })] });
  const file = join(s.project, ".herdr/bots.json");
  const before = readFileSync(file, "utf8");
  for (const action of [[], ["--stop"], ["--detach"]]) {
    const r = s.cli(["rm", HEDGE, ...s.on, ...action, "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "unbound-pane");
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(existsSync(attachPath(vmApp(s))), false);
    assert.deepEqual(s.rows(), []);
    noLaunchOrKill(s);
  }
});

test("rm M3 ignores a caller binding for the linked machine's old core", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: {} })] });
  seedCallerLedger(s, [linkedRow(s, { bot: HEDGE, core: "oldcore00000" })]);
  const r = s.cli(["rm", HEDGE, ...s.on, "--stop", "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().removed, HEDGE);
  noLaunchOrKill(s);
});

function removeSystemRuntimes(s) {
  const bin = join(s.root, "vm-bin");
  const execPath = pathWithout([bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"], {
    names: [...HOST_PROGRAMS, "node", "bun"], root: s.root,
  });
  s.setState((state) => {
    state.machines[0].execPath = execPath;
    state.machines[0].env = { NVM_DIR: join(s.root, "vm", ".nvm") };
    state.machines[0].paths = Object.fromEntries(
      ["/opt/homebrew/bin", "/usr/local/bin"].map((dir) => [dir, join(s.root, "no-runtime")]),
    );
  });
}

for (const mode of ["stop", "detach"]) {
  test(`rm M4 refuses an unconfirmed linked import with --${mode}`, (t) => {
    const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE } })] });
    seedCallerLedger(s, [linkedRow(s, { bot: HEDGE, by: "import" })]);
    const r = s.cli(["rm", HEDGE, ...s.on, `--${mode}`, ...(mode === "stop" ? ["--force"] : []), "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "pane-changed");
    assert.equal(s.rows().at(-1).event, "attach");
    assert.deepEqual(s.hcState().terminals[0].labels, { bot: HEDGE });
    noLaunchOrKill(s);
  });
  test(`rm finds Node under nvm for linked --${mode}`, (t) => {
    const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE }, status: { state: "idle" } })] });
    const target = vmApp(s);
    seedCallerLedger({ app: target }, [linkedRow(s, { bot: HEDGE, machine: null })]);
    removeSystemRuntimes(s);
    const bin = join(s.root, "vm", ".nvm", "versions", "node", "v24.9.0", "bin");
    mkdirSync(bin, { recursive: true });
    exe(join(bin, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    const r = s.cli(["rm", HEDGE, ...s.on, `--${mode}`, "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().removed, HEDGE);
    assert.equal(readAttach(readFileSync(attachPath(target), "utf8")).rows.at(-1).event, "detach");
  });
}

test("rm gives a coded refusal when the linked ledger needs a runtime", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE } })] });
  seedCallerLedger({ app: vmApp(s) }, [linkedRow(s, { bot: HEDGE, machine: null })]);
  removeSystemRuntimes(s);
  const r = s.cli(["rm", HEDGE, ...s.on, "--detach", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "runtime-missing");
  noLaunchOrKill(s);
});

test("rm reports disagreement between the caller and target ledgers in every mode", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: {} })] });
  seedCallerLedger(s, [linkedRow(s, { bot: HEDGE })]);
  seedCallerLedger({ app: vmApp(s) }, [linkedRow(s, { bot: ATLAS, machine: null })]);
  for (const action of [[], ["--stop"], ["--detach"]]) {
    const r = s.cli(["rm", HEDGE, ...s.on, ...action, "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "ledger-disagreement");
    assert.match(r.err, /The two machines disagree about the pane/);
    assert.equal(s.rows().at(-1).event, "attach");
    noLaunchOrKill(s);
  }
});

test("rm waits for the target ledger lock to become free", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE } })] });
  const target = vmApp(s);
  const path = attachPath(target);
  const row = linkedRow(s, { bot: HEDGE, machine: null });
  seedCallerLedger({ app: target }, [row]);
  exe(join(s.root, "vm-bin", "node"), `#!/bin/sh
case "$2" in *'const ledgerLock'*)
  printf '%s\\n' holder > "$3.lock"
  ( /bin/sleep 0.75; /bin/rm "$3.lock" ) &
  ;;
esac
exec "${process.execPath}" "$@"
`);
  const r = s.cli(["rm", HEDGE, ...s.on, "--detach", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(readAttach(readFileSync(path, "utf8")).rows.at(-1).event, "detach");
  assert.equal(existsSync(`${path}.lock`), false);
});

test("rm reports a stopped pane and preserves a changed target ledger snapshot", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE } })] });
  const target = vmApp(s);
  const path = attachPath(target);
  const row = linkedRow(s, { bot: HEDGE, machine: null });
  seedCallerLedger({ app: target }, [row]);
  exe(join(s.root, "vm-bin", "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  const snapshot = readFileSync(path, "utf8") + JSON.stringify(linkedRow(s, { terminal: "t9", machine: null })) + "\n";
  s.setState((state) => { state.onKillWrite = { terminal: "vm/t8", path, text: snapshot }; });
  const r = s.cli(["rm", HEDGE, ...s.on, "--stop", "--force", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /The pane was stopped, but .*detach/);
  assert.equal(r.json().paneAction, "stopped");
  assert.equal(readFileSync(path, "utf8"), snapshot);
  assert.equal(s.cli(["rm", HEDGE, ...s.on, "--json"]).code, 0);
});

test("rm reports a detached and running pane when the linked roster write fails", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE } })] });
  const target = vmApp(s);
  seedCallerLedger({ app: target }, [linkedRow(s, { bot: HEDGE, machine: null })]);
  exe(join(s.root, "vm-bin", "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  const path = join(s.project, ".herdr/bots.json");
  const changed = readFileSync(path, "utf8").replace('"Hedge"', '"Hedge 2"');
  s.setState((state) => { state.editRace = changed; });
  const r = s.cli(["rm", HEDGE, ...s.on, "--detach", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /The pane was detached and still runs, but /);
  assert.equal(r.json().paneAction, "detached");
  assert.deepEqual(s.hcState().terminals[0].labels, {});
  assert.equal(readFileSync(path, "utf8"), changed);
  assert.equal(s.cli(["rm", HEDGE, ...s.on, "--json"]).code, 0);
});

test("#2300 Delete codes a second labelled pane whose launch folder is gone", (t) => {
  const s = scene(t, { terminals: [
    atlasPane({ labels: { bot: HEDGE } }),
    atlasPane({ address: "vm/t9", created_ms: 9, labels: { bot: HEDGE } }),
  ] });
  s.setState((st) => { st.terminals[1].cwd = join(s.project, "gone"); });
  seedCallerLedger({ app: vmApp(s) }, [linkedRow(s, { bot: HEDGE, machine: null })]);
  const file = join(s.project, ".herdr/bots.json");
  const before = readFileSync(file, "utf8");
  const r = s.cli(["rm", HEDGE, ...s.on, "--stop", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.err, "am: vm/t9's launch folder cannot be confirmed.\n");
  assert.equal(readFileSync(file, "utf8"), before);
  noLaunchOrKill(s);
  assert.ok(r.out, "the refusal has JSON detail");
  const { error, refused } = r.json();
  assert.equal(r.err, `am: ${error}\n`);
  assert.equal(refused, "launch-folder-unverified");
  assert.equal(menuError(error, "Delete", refused), "Herdr couldn't confirm where pane vm/t9 was started. Check the pane before trying again.");
});

test("rm scopes a linked pane label to its launch project, including subfolders", (t) => {
  const s = scene(t, { terminals: [atlasPane({ labels: { bot: HEDGE } })] });
  const dir = join(s.project, "nested");
  mkdirSync(dir);
  s.setState((state) => { state.terminals[0].cwd = dir; });
  const r = s.cli(["rm", HEDGE, ...s.on, "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "unbound-pane");
  const other = scratchProject(join(s.root, "vm"), "another-project", { isGit: true });
  mkdirSync(join(other, ".herdr"), { recursive: true });
  writeFileSync(join(other, ".herdr/bots.json"), readFileSync(join(s.project, ".herdr/bots.json")));
  s.setState((state) => { state.terminals[0].cwd = other; });
  const removed = s.cli(["rm", HEDGE, ...s.on, "--json"]);
  assert.equal(removed.code, 0, removed.err);
  assert.equal(removed.json().removed, HEDGE);
  assert.equal(s.hcState().terminals[0].state, "live");
  noLaunchOrKill(s);
});

test("rm checks a working helper of a linked bot before stopping", (t) => {
  const s = scene(t, { terminals: [
    atlasPane({ labels: { bot: HEDGE }, status: { state: "idle" } }),
    atlasPane({ address: "vm/t9", created_ms: 9, parent: "vm/t8", die_with_parent: true, status: { state: "working" } }),
  ] });
  seedCallerLedger(s, [linkedRow(s, { bot: HEDGE })]);
  const r = s.cli(["rm", HEDGE, ...s.on, "--stop", "--confirm-helpers", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "working");
  assert.equal(r.json().helper, "vm/t9");
  noLaunchOrKill(s);
});
