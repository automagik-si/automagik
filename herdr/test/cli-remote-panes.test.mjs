// automagik-herdr's pane commands on a linked machine (automagik#206 part b): start, attach,
// detach, restart and whois with --machine, against fake-hc's linked machine "vm" (a scratch
// home; its terminals are "vm/tN"). Shaped on the Atlas bot on lab: a Hermes pane under hc's
// keep wrapper, reporting no status. The ledger rows keep the bare terminal, `machine` and that
// machine's core id (bots.attach-ledger@1); whois keeps its shape (bots.whois-json@1). No call
// ever sends a pane keys. The real hc and window are never touched.
//
// This file holds the linked starts: approval, the launch, the briefing there, session ids, managed
// logins, Antigravity, the hc kill shim (#955), the dsh-tui override (#612) and am alone. The native
// row (#206) stays here: ci.yml's "am on a linked machine (native)" job runs it from this file by name.
// The other suites on the same scenes (cli-remote-panes-helpers.mjs): cli-remote-panes-restart,
// cli-remote-panes-ledger and cli-remote-panes-parented.
// CI only: starts socket servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { attachLine, attachPath, attachRow } from "../mods/am-sidebar/attach.js";
import { GUARD_DIR, KILL_GUARD_DIR } from "../mods/am-sidebar/workers.js";
import { AGY_FIXED_DENY, CLAUDE_PERSON_SETTINGS } from "../mods/am-sidebar/models.js";
import { amPartHookCommand, WORKER_LINE } from "../mods/am-sidebar/briefingText.mjs";
import { approveProject, recordFileOf } from "../mods/am-sidebar/approved.js";
import { PLAN_FILE } from "../mods/am-sidebar/accountsPlanRecord.js";
import { WRITE_SINCE } from "../mods/am-sidebar/accountsFleet.js";
import { loginsPath } from "../mods/am-sidebar/logins.js";
import { signedRelease } from "../../am/test/signed-release.mjs";
import {
  FAKE_HC, CORE, ATLAS, HEDGE, exe, scene, atlasPane, keysSent, agentPart, packAt, vmApp, writeLaunchPlan,
  writeLinkedLogin, loginAssignments, briefedIn, hookOf, UUID, launchClock, agyScene, agySeatFile, shimOnVm,
  noLaunchOrKill,
} from "./cli-remote-panes-helpers.mjs";

const ACCOUNTS_WRITE = new URL("../mods/am-sidebar/accountsWrite.js", import.meta.url).href;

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
  noLaunchOrKill(s);
  assert.equal(existsSync(agySeatFile(s)), false);
  setDefault(s.home, "Claude Opus 5.5 (High)");
  setDefault(join(s.root, "vm"), "Claude Sonnet 5.5 (High)");
  const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(s.calls().some(([verb]) => verb === "run"));
});

test("#2432 a refused linked edit --start writes nothing, and an allowed one saves and starts", (t) => {
  const s = agyScene(t);
  const setDefault = (home, model) => {
    const settings = join(home, ".gemini/antigravity-cli");
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "settings.json"), JSON.stringify({ model }));
  };
  setDefault(join(s.root, "vm"), "Claude Opus 5.5 (High)");
  writeFileSync(join(s.app, "programs.json"), JSON.stringify({ programs: {
    antigravity: { run: ["agy-unavailable", "--model", "claude-sonnet-5-5-high"] },
  } }));

  const roster = join(s.project, ".herdr/bots.json");
  const before = readFileSync(roster);
  const refused = s.cli(["edit", "Atlas", "--role", "New role", "--start", ...s.on, "--json"]);
  assert.equal(refused.code, 1, refused.err);
  assert.equal(refused.json().refused, "opus-via-antigravity");
  assert.equal(refused.json().saved, undefined);
  assert.deepEqual(readFileSync(roster), before);
  noLaunchOrKill(s);
  assert.equal(existsSync(agySeatFile(s)), false);

  setDefault(s.home, "Claude Opus 5.5 (High)");
  setDefault(join(s.root, "vm"), "Claude Sonnet 5.5 (High)");
  const allowed = s.cli(["edit", "Atlas", "--role", "New role", "--start", ...s.on, "--json"]);
  assert.equal(allowed.code, 0, allowed.err);
  assert.equal(allowed.json().saved, true);
  assert.equal(JSON.parse(readFileSync(roster, "utf8")).bots.find((b) => b.id === ATLAS).role, "New role");
  assert.equal(s.calls().filter(([verb]) => verb === "run").length, 1);

  setDefault(join(s.root, "vm"), "Claude Opus 5.5 (High)");
  const running = s.cli(["edit", "Atlas", "--role", "Third role", "--start", ...s.on, "--json"]);
  assert.equal(running.code, 0, running.err);
  assert.equal(running.json().saved, true);
  assert.equal(running.json().running, "t100");
  assert.equal(JSON.parse(readFileSync(roster, "utf8")).bots.find((b) => b.id === ATLAS).role, "Third role");
  assert.equal(s.calls().filter(([verb]) => verb === "run").length, 1);
});

test("#2451 a linked start reads the Antigravity default in the home its launch sets", (t) => {
  const sonnet = "Claude Sonnet 5.5 (High)";
  const opus = "Claude Opus 5.5 (High)";
  const setDefault = (home, model) => {
    const settings = join(home, ".gemini/antigravity-cli");
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "settings.json"), JSON.stringify({ model }));
  };
  for (const [vmModel, seatModel, code] of [[opus, sonnet, 0], [sonnet, opus, 1]]) {
    const s = agyScene(t);
    const vmSeat = join(s.root, "vm-seat");
    setDefault(join(s.root, "vm"), vmModel);
    setDefault(vmSeat, seatModel);
    const run = ["/usr/bin/env", `HOME=${vmSeat}`, "agy"];
    writeFileSync(join(s.app, "programs.json"), JSON.stringify({
      programs: { antigravity: { run } },
    }));

    const r = s.cli(["start", "Atlas", ...s.on, "--json"]);
    assert.equal(r.code, code, r.err);
    if (code === 0) {
      assert.deepEqual(agentPart(startedWith(s)).slice(0, run.length), run);
    } else {
      assert.equal(r.json().refused, "opus-via-antigravity");
      noLaunchOrKill(s);
      assert.equal(existsSync(agySeatFile(s)), false);
    }
  }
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
