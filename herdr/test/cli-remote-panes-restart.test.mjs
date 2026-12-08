// automagik-herdr's pane commands on a linked machine (automagik#206 part b; see cli-remote-panes.test.mjs):
// attach, restart, detach and restart --tree, the agent's PATH there (#425), the sidebar's deadline (#444),
// the macOS keychain check (#1033), restart --expect-pane and chosen-home workers (#1208).
// CI only: starts socket servers.
import { runClock } from "./hc-run-clock.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachPath, closingRow, foldAttach, heldIn } from "../mods/am-sidebar/attach.js";
import { loginsPath } from "../mods/am-sidebar/logins.js";
import { DEADLINE_CALL_MS, DEADLINE_MARGIN_MS, DEADLINE_PLACE_MS } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { menuError } from "../mods/am-sidebar/menuCopy.js";
import { readJsonLines } from "./log-lines.mjs";
import { scratchProject } from "./scratch-project.mjs";
import {
  CLI, FAKE_HC, CORE, ATLAS, KEEP, exe, scene, atlasPane, keysSent, packAt, vmApp, writeLaunchPlan, writeLinkedLogin,
  loginAssignments, briefedIn, agyScene, agySeatFile, seedCallerLedger, linkedBytes, noLaunchOrKill, chosenArgv,
} from "./cli-remote-panes-helpers.mjs";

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
