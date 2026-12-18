// Remote Control on a Claude Code bot's seat: a bot whose record has `remoteControl: true`
// starts its seat with Claude Code's `--remote-control <bot name>` on every launch the pack
// builds for the seat; its workers and their tree helpers never take it. Pure: no herdr, home
// or window.
import { test } from "node:test";
import assert from "node:assert/strict";

import { AGENTS, launchRun, remoteControlArgs, remoteControlFrom, remoteControlProblem, remoteControlStatus, remoteHandoverDue } from "../mods/am-sidebar/models.js";
import { applyBotEdit, checkBots, parseBots } from "../mods/am-sidebar/model.js";
import { helperPlan, restartPlan } from "../mods/am-sidebar/restart.js";
import { workerPlan } from "../mods/am-sidebar/workers.js";

const ID = "b-aaaaaaaaaa";
const bot = (extra = {}) => ({ id: ID, name: "Genie", kind: "main", agent: "claude", ...extra });
const remoteOf = (argv) => {
  const i = argv.indexOf("--remote-control");
  return i < 0 ? null : argv[i + 1];
};

test("remote control: only a Claude bot with remoteControl true starts with it, named after the bot", () => {
  assert.deepEqual(remoteControlArgs("claude", bot({ remoteControl: true })), ["--remote-control", "Genie"]);
  assert.deepEqual(remoteControlArgs("claude", bot()), [], "off is the default");
  assert.deepEqual(remoteControlArgs("claude", bot({ remoteControl: false })), []);
  assert.deepEqual(remoteControlArgs("claude", bot({ remoteControl: "yes" })), [], "only the boolean true turns it on");
  assert.deepEqual(remoteControlArgs("codex", bot({ agent: "codex", remoteControl: true })), []);
  // A run that already names its own --remote-control (a programs.json override) keeps it.
  assert.deepEqual(remoteControlArgs("claude", bot({ remoteControl: true }), ["claude", "--remote-control", "mine"]), []);
  assert.deepEqual(remoteControlArgs("claude", bot({ remoteControl: true }), ["claude", "--remote-control=mine"]), []);
  // launchRun carries it on a Claude seat, and leaves another agent's launch alone.
  assert.equal(remoteOf(launchRun("claude", AGENTS.claude.run, bot({ remoteControl: true }))), "Genie");
  assert.equal(remoteOf(launchRun("claude", AGENTS.claude.run, bot())), null);
});

test("remote control: only Claude Code takes it, and only as a boolean", () => {
  assert.equal(remoteControlProblem("claude", true), null);
  assert.equal(remoteControlProblem("claude", false), null);
  assert.equal(remoteControlProblem("codex", false), null, "off says nothing about the agent");
  assert.match(remoteControlProblem("codex", true), /Remote Control is Claude Code's \(--remote-control\); this bot runs Codex/);
  assert.match(remoteControlProblem(null, true), /no coding agent/);
  assert.match(remoteControlProblem("claude", "on"), /"on" is not a boolean/);
});

test("remote control: start, restart and resume carry it; a worker and its tree helper never do", () => {
  const record = bot({ remoteControl: true });
  const start = launchRun("claude", AGENTS.claude.run, record);
  assert.equal(remoteOf(start), "Genie");
  // A restart: the caller hands restartPlan launchRun's words, fresh or resumed.
  assert.equal(remoteOf(restartPlan({ bot: record, run: start, fresh: true }).argv), "Genie");
  assert.equal(remoteOf(restartPlan({ bot: record, run: start }).argv), "Genie");
  // A worker is not the seat.
  const worker = workerPlan(record, {});
  assert.equal(worker.error, undefined);
  assert.equal(remoteOf(worker.argv), null, worker.argv.join(" "));
  const helper = helperPlan({ get: { address: "t7", cwd: "/w", state: "live", argv: ["claude"],
    foreground: { argv: ["claude"], cwd: "/w" } }, worker: { agent: "claude", worktree: "/w" }, agents: AGENTS, bot: record });
  assert.equal(helper.error, undefined);
  assert.equal(remoteOf(helper.argv), null, helper.argv.join(" "));
});

test("remote control: what a live pane runs is read from its command line", () => {
  assert.equal(remoteControlFrom(["/usr/bin/env", "PATH=/x", "claude", "--remote-control", "Genie"]), "Genie");
  assert.equal(remoteControlFrom(["claude", "--remote-control=Genie"]), "Genie");
  assert.equal(remoteControlFrom(["claude", "--remote-control", "--resume", "x"]), "", "the flag with no name");
  assert.equal(remoteControlFrom(["claude", "--remote-control"]), "");
  assert.equal(remoteControlFrom(["claude", "--", "--remote-control", "Genie"]), null, "after -- it is prompt text");
  assert.equal(remoteControlFrom(["claude"]), null);
});

test("remote control: a hand-written bad value is dropped on read and refused by check; an edit to another agent clears it", () => {
  const file = (extra) => JSON.stringify({ version: 1, categories: [], bots: [{ id: ID, name: "Genie", kind: "main", agent: "codex", role: "", instructions: "x", ...extra }] });
  const codex = parseBots(file({ remoteControl: true }));
  assert.equal(codex.file.bots[0].remoteControl, undefined);
  assert.ok(codex.warnings.some((w) => /Remote Control is Claude Code's.*Codex; ignored/.test(w)), codex.warnings.join("\n"));
  const text = parseBots(file({ agent: "claude", remoteControl: "on" }));
  assert.equal(text.file.bots[0].remoteControl, undefined);
  assert.ok(text.warnings.some((w) => /remoteControl "on" is not a boolean; ignored/.test(w)), text.warnings.join("\n"));
  assert.equal(parseBots(file({ agent: "claude", remoteControl: true })).file.bots[0].remoteControl, true);
  const checked = checkBots(JSON.parse(file({ remoteControl: true })));
  assert.ok(checked.some((e) => /Remote Control is Claude Code's/.test(e)), JSON.stringify(checked));
  // The form's write-back keeps a stored one it doesn't edit, and drops it on another agent.
  const raw = JSON.parse(file({ agent: "claude", remoteControl: true }));
  const stored = raw.bots[0];
  const kept = applyBotEdit(raw, { id: ID, name: "Genie", kind: "main", agent: "claude", role: "", instructions: "x" }).bots[0];
  assert.equal(kept.remoteControl, true, "a front end with no Remote Control field keeps it");
  const off = applyBotEdit(raw, { ...stored, remoteControl: false }).bots[0];
  assert.equal(off.remoteControl, undefined, "off is the default, so it is not stored");
  const moved = applyBotEdit(raw, { ...stored, agent: "codex" }).bots[0];
  assert.equal(moved.remoteControl, undefined, "another agent has no Remote Control");
});

test("remote control: the last status line on a pane's screen says whether it still holds the session", () => {
  const active = "  /remote-control is active · Continue here, on your phone, or at https://claude.ai/code/session_x";
  const tookOver = "∷ Remote Control disconnected — another connection took over this session — this device is standing down (code 4090)";
  const archived = "∷ Remote Control disconnected — this session was ended or archived from another device or app (code 4090)";
  assert.equal(remoteControlStatus(`${active}\n❯ `), "active");
  assert.equal(remoteControlStatus(`${active}\n${tookOver}\n❯ `), "released");
  assert.equal(remoteControlStatus(`${tookOver}\n${archived}\n❯ `), "released");
  // A resumed conversation shows its older stand-downs first; the last line is what holds now.
  assert.equal(remoteControlStatus(`${tookOver}\n${archived}\n${active}\n❯ `), "active");
  assert.equal(remoteControlStatus("❯ "), null);
  assert.equal(remoteControlStatus(null), null);
});

test("remote control: a restart waits for a handover only when the new launch resumes the session with it and the old pane runs it", () => {
  const argv = ["claude", "--remote-control", "Genie", "--resume", "x"];
  const old = ["claude", "--remote-control", "Genie"];
  assert.equal(remoteHandoverDue({ agent: "claude", mode: "resume", argv, oldArgvs: [old] }), true);
  assert.equal(remoteHandoverDue({ agent: "claude", mode: "resume", argv, oldArgvs: [["claude"]], oldScreen: "  /remote-control is active\n❯ " }), true,
    "one turned on with /remote-control shows it on its screen");
  assert.equal(remoteHandoverDue({ agent: "claude", mode: "resume", argv, oldArgvs: [["claude"], null], oldScreen: "❯ " }), false,
    "an old pane without Remote Control hands nothing over");
  assert.equal(remoteHandoverDue({ agent: "claude", mode: "fresh", argv, oldArgvs: [old] }), false, "a new conversation is another session");
  assert.equal(remoteHandoverDue({ agent: "claude", mode: "resume", argv: ["claude", "--resume", "x"], oldArgvs: [old] }), false,
    "a launch without Remote Control takes nothing over");
  assert.equal(remoteHandoverDue({ agent: "codex", mode: "resume", argv, oldArgvs: [old] }), false);
});
