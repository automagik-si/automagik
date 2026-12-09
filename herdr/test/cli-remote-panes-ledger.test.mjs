// automagik-herdr's pane commands on a linked machine (automagik#206 part b; see cli-remote-panes.test.mjs):
// the caller's ledger against the target's (#1634), whois, history, am stop and rm with --machine.
// CI only: starts socket servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { attachLine, attachPath, closingRow, foldAttach, heldIn, readAttach } from "../mods/am-sidebar/attach.js";
import { menuError } from "../mods/am-sidebar/menuCopy.js";
import { scratchProject } from "./scratch-project.mjs";
import { HOST_PROGRAMS, pathWithout } from "./system-path.mjs";
import {
  CORE, ATLAS, HEDGE, KEEP, exe, scene, atlasPane, vmApp, seedCallerLedger, linkedRow, nativeRestart, linkedBytes,
  noLaunchOrKill, chosenArgv,
} from "./cli-remote-panes-helpers.mjs";

// #1634: the caller ledger is not the target's inventory. All observations below
// use the existing fake linked filesystem/HC transport, with no real machine calls.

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
