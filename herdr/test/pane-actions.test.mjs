// Restart, Update, Close and Stop as the sidebar runs them (paneActions.js): the shared
// requests, the calls each one makes and the one text it ends with. Every core and CLI answer
// is a stand-in; nothing here starts or ends a real terminal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as A from "../mods/am-sidebar/paneActions.js";
import { stateFrom } from "../mods/am-sidebar/updateCheck.js";

const PIN = "core1/t9/100";
const req = (more = {}) => ({ id: "r1", what: "restart", terminal: "t9", pin: PIN, machine: null, name: "fix-login", agent: "claude", at: 1000, ...more });
const live = (more = {}) => ({ address: "t9", created_ms: 100, state: "live", pid: 7, status: { state: "idle" }, foreground: { argv: ["claude"], pid: 7 }, ...more });

/** A stand-in io: `panes` answers hc get in turn (the last one stays), `cli` answers the CLI. */
function fakeIo({ panes = [live()], cli = { code: 0, out: null }, kill = { code: 0, stdout: "{}", stderr: "" }, below = [], offline = [], children = [], screen = null } = {}) {
  const calls = [];
  let now = 5000, at = 0;
  const answers = Array.isArray(cli) ? [...cli] : null;
  return { calls, io: {
    now: () => now, sleep: async (ms) => { now += ms; },
    hc: async (args) => {
      calls.push(["hc", ...args]);
      if (args[0] === "kill") return kill;
      const pane = panes[Math.min(at++, panes.length - 1)];
      if (pane === "away") return { code: 1, stdout: "", stderr: '{"error":{"kind":"unavailable"}}' };
      return pane ? { code: 0, stdout: JSON.stringify(pane), stderr: "" } : { code: 3, stdout: "", stderr: '{"error":{"kind":"not_found"}}' };
    },
    cli: async (args) => { calls.push(["am", ...args]); return answers ? answers.shift() : cli; },
    exec: async (...args) => { calls.push(["exec", ...args]); return { code: 0, stdout: "", stderr: "" }; },
    opener: (what, folder) => ["open", [what, folder]],
    children: async (pid, machine) => { calls.push(["children", pid, machine]); return children; },
    below: () => below, screen: async () => screen, offline: (m) => offline.includes(m), log() {},
  } };
}
const run = async (request, options) => { const { io, calls } = fakeIo(options); return { toast: await A.runRequest(request, io), calls }; };
const kills = (calls) => calls.filter((c) => c[0] === "hc" && c[1] === "kill");

test("pure: no herdr or gpui import, and nothing that reads a message is imported", () => {
  const text = readFileSync(new URL("../mods/am-sidebar/paneActions.js", import.meta.url), "utf8");
  assert.doesNotMatch(text, /from "(?:herdr|gpui|node:)/);
  assert.doesNotMatch(text, /\.test\((?:out|r|answer|result)\.(?:error|err|stderr|message|last)/);
  // menuCopy.js, actionError.js and restart.js's restartAnswer choose their text by matching the CLI's.
  const imports = new Map([...text.matchAll(/^import \{([^}]*)\} from "\.\/([^"]+)";$/gm)].map((m) => [m[2], m[1].split(",").map((n) => n.trim())]));
  assert.equal(imports.size, (text.match(/^import\b/gm) ?? []).length, "every import is read here");
  assert.doesNotMatch(text, /\bimport\s*\(/);
  for (const file of ["menuCopy.js", "actionError.js"]) assert.ok(!imports.has(file), file);
  for (const name of ["restartAnswer", "restartRefusal"]) assert.ok(!imports.get("restart.js").includes(name), name);
});

// ---- the shared requests ----

test("a request is taken once, within 10 seconds", () => {
  const all = A.post(null, req());
  const first = A.take(all, {}, 1250);
  assert.deepEqual(first.taken.map((r) => r.id), ["r1"]);
  assert.deepEqual(A.take(first.rest, {}, 1250).taken, [], "another sidebar finds nothing");
  assert.equal(A.take(all, {}, 1000 + A.FRESH_MS - 1).taken.length, 1);
  const old = A.take(all, {}, 1000 + A.FRESH_MS);
  assert.deepEqual([old.taken, old.busy, old.rest], [[], [], {}], "an old one is dropped, never run");
  assert.deepEqual(A.take({ x: req({ what: "rm" }), y: null, z: { id: "z" } }, {}, 1250).taken, [], "only what this file knows");
});

test("one action at a time per terminal, one Update per machine and agent", () => {
  const all = { a: req({ id: "a" }), b: req({ id: "b", what: "close" }), c: req({ id: "c", terminal: "t8" }) };
  const { taken, busy } = A.take(all, {}, 1100);
  assert.deepEqual([taken.map((r) => r.id), busy.map((r) => r.id)], [["a", "c"], ["b"]]);
  const running = { [A.runKey(req())]: { what: "restart", terminal: "t9", beat: 1000 } };
  assert.deepEqual(A.take({ a: all.a }, running, 1100).busy.map((r) => r.id), ["a"]);
  assert.deepEqual(A.take({ a: { ...all.a, at: 30_000 } }, running, 30_000).taken.map((r) => r.id), ["a"], "a run whose sidebar went away holds nothing");
  const up = (id, more) => req({ id, what: "update", ...more });
  const updates = A.take({ a: up("a"), b: up("b", { terminal: "t3" }), c: up("c", { agent: "codex", terminal: "t4" }), d: up("d", { machine: "lab", terminal: "lab/t1" }) }, {}, 1100);
  assert.deepEqual([updates.taken.map((r) => r.id), updates.busy.map((r) => r.id)], [["a", "c", "d"], ["b"]]);
});

test("nobody takes it for 3 seconds: the menu says so and withdraws it, so nothing runs it later", () => {
  const r = req(), all = A.post(null, r);
  assert.equal(A.claimOf(all, r, 1000 + A.UNCLAIMED_MS - 1), "waiting");
  assert.equal(A.claimOf(all, r, 1000 + A.UNCLAIMED_MS), "nobody");
  assert.equal(A.NOBODY, "Nothing was done. The Automagik sidebar is not on screen.");
  const after = A.without(all, r.id);
  assert.deepEqual(A.take(after, {}, 4100).taken, [], "a sidebar shown a second later has nothing to take");
  assert.equal(A.claimOf(A.take(all, {}, 1200).rest, r, 9000), "taken");
});

test("the row says what runs on it, and stops when the run's sidebar is gone", () => {
  const running = { x: { what: "restart", terminal: "t9", beat: 1000 }, y: { what: "update", terminal: "t8", beat: 1000 } };
  assert.equal(A.runningText(running, "t9", 1500), "Restarting…");
  assert.equal(A.runningText(running, "t8", 1500), "Updating…");
  assert.equal(A.runningText(running, "t7", 1500), null);
  assert.equal(A.runningText(running, "t9", 1000 + A.BEAT_STALE_MS), null);
});

// ---- N7: the machine ----

test("N7: an action on a remote row names its machine and never the bare local terminal", async () => {
  const lab = { terminal: "lab/t9", machine: "lab" };
  assert.deepEqual((await run(req(lab), { cli: { code: 1, out: null } })).calls, [["am", "pane", "restart", "lab/t9", "--expect-pane", PIN, "--machine", "lab"]]);
  assert.deepEqual((await run(req({ ...lab, machine: null }), { cli: { code: 1, out: null } })).calls[0].slice(-2), ["--machine", "lab"], "the address alone is enough");
  assert.deepEqual((await run(req({ ...lab, what: "update" }), {})).calls, [["am", "agent", "update", "claude", "--machine", "lab"]]);
  assert.deepEqual((await run(req({ ...lab, what: "stop", bot: "b-1", project: "/p" }), {})).calls,
    [["am", "stop", "b-1", "--project", "/p", "--machine", "lab", "--expect-pane", PIN]]);
  const closed = await run(req({ ...lab, what: "close" }), { panes: [live({ address: "lab/t9" }), null] });
  assert.deepEqual(closed.calls.filter((c) => c[0] === "hc").map((c) => c.slice(1)), [["get", "lab/t9", "--json"], ["kill", "lab/t9", "--json"], ["get", "lab/t9", "--json"]]);
  const bot = await run(req({ ...lab, bot: "b-1", project: "/p" }), { panes: [live({ address: "lab/t9" })], cli: { code: 0, out: { terminal: "t12", replaced: "t9" } } });
  assert.deepEqual(bot.calls.at(-1), ["am", "restart", "b-1", "--project", "/p", "--machine", "lab", "--idle-only", "--expect-pane", PIN]);
  assert.match(bot.toast.body, /It is now lab\/t12\./);
  for (const what of ["open", "reveal"]) assert.deepEqual((await run(req({ ...lab, what, folder: "/p" }), {})).calls, [], "a folder there is never opened here");
  const mixed = await run(req({ ...lab, machine: "other" }), {});
  assert.deepEqual([mixed.calls, mixed.toast.body], [[], A.CHANGED], "an address and a machine that disagree run nowhere");
});

test("a machine that is offline: nothing is run", async () => {
  for (const what of ["restart", "update", "close", "stop"]) {
    const { toast, calls } = await run(req({ what, terminal: "build-box/t9", machine: "build-box" }), { offline: ["build-box"] });
    assert.deepEqual([toast.body, calls], ["build-box is offline.", []], what);
  }
});

// ---- restart ----

const done = { ok: true, terminal: "t12", replaced: "t9", gone: true, place: "tab", mode: "resume", warnings: [] };
test("Restart: success only with the new address and the old terminal gone", async () => {
  const body = async (out, code = 0) => (await run(req(), { cli: { code, out } })).toast;
  const ok = await body(done);
  assert.deepEqual([ok.body, ok.level, ok.action], ["fix-login restarted. It is now t12.", "success", { name: "am-sidebar.show", args: { terminal: "t12" } }]);
  assert.match((await body({ ...done, place: "space" })).body, /It opened in a new tab\./);
  assert.match((await body({ ...done, place: "none" })).body, /It has no tab\./);
  assert.match((await body({ ...done, mode: "fresh" })).body, /It started a new conversation\./);
  for (const [out, code] of [[{ ...done, gone: undefined }, 0], [{ ...done, terminal: null }, 0], [done, 1], [{ ...done, ok: undefined }, 0], [null, 0], [null, 124], [undefined, 127]]) {
    const toast = await body(out, code);
    assert.equal(toast.body, "Could not confirm the restart. Check fix-login.", JSON.stringify([out, code]));
    assert.deepEqual([toast.level, toast.action], ["warning", { name: "am-sidebar.show", args: { terminal: "t9" } }]);
  }
  assert.match((await body({ ok: false, refused: "old-still-running", terminal: "t12", replaced: "t9" }, 1)).body, /restarted in t12, but the old one, t9, is still running\./);
});

test("every refusal code has its own text; an unknown one is only \"could not confirm\"", async () => {
  const body = async (refused, more = {}) => (await run(req(more), { cli: { code: 1, out: { ok: false, refused, error: "words that must not be read: is working, pass --force" } } })).toast.body;
  assert.equal(await body("pane-changed"), "This terminal changed since you opened the menu. Nothing was done.");
  assert.equal(await body("no-command"), "Automagik does not know how this was started, so it cannot restart it.");
  assert.equal(await body("start-failed"), "The new one did not start. The old one is still running.");
  assert.equal(await body("machine-offline", { terminal: "build-box/t9" }), "build-box is offline.");
  assert.equal(await body("old-automagik", { terminal: "build-box/t9" }), "Automagik on build-box is too old. Update it first.");
  assert.equal(await body("working"), "It is working. Restarting now cuts its turn.\nNothing was done.");
  assert.equal(await body("blocked"), "It is waiting for your answer. The question is lost.\nNothing was done.");
  assert.equal(await body("no-session"), "This agent cannot resume. Restart starts a new conversation.\nNothing was done.");
  for (const code of ["unanswered", "something-new", undefined]) assert.equal(await body(code), "Could not confirm the restart. Check fix-login.");
});

test("a refusal the menu can ask about reopens it at that question", async () => {
  const { toast } = await run(req(), { cli: { code: 1, out: { ok: false, refused: "shell-has-children", reasons: ["shell-has-children", "helpers"], program: "npm", helpers: 2 } } });
  assert.equal(toast.body, "npm is still running here. 2 helpers will end too.\nNothing was done.");
  assert.deepEqual(toast.action, { name: "am-sidebar.row-menu", args: { terminal: "t9", step: "restart" } });
});

test("a bot's restart: am restart with the pin, refused while busy unless told to wait or not to", async () => {
  const bot = { bot: "b-1", project: "/p" };
  const args = async (more) => (await run(req({ ...bot, ...more }), { cli: { code: 0, out: { terminal: "t12", replaced: "t9" } } })).calls.at(-1).slice(1);
  const words = ["restart", "b-1", "--project", "/p"];
  assert.deepEqual(await args({}), [...words, "--idle-only", "--expect-pane", PIN]);
  assert.deepEqual(await args({ queue: true }), [...words, "--expect-pane", PIN]);
  assert.deepEqual(await args({ force: true }), [...words, "--force", "--expect-pane", PIN]);
  assert.deepEqual(await args({ fresh: true }), [...words, "--idle-only", "--fresh", "--expect-pane", PIN]);
  const queued = await run(req({ ...bot, queue: true }), { cli: { code: 0, out: { queued: true, terminal: "t9" } } });
  assert.equal(queued.toast.body, "fix-login will restart when it is idle.");
  const reused = await run(req(bot), { panes: [live({ created_ms: 101 })] });
  assert.deepEqual([reused.toast.body, reused.calls.length], [A.CHANGED, 1], "another program on that address: am restart isn't called");
  assert.equal((await run(req(bot), { cli: { code: 1, out: { refused: "binding", error: "x" } } })).toast.body, A.CHANGED);
  const own = await run(req(bot), { cli: { code: 1, out: { refused: "login", error: "t9: its login differs." } } });
  assert.match(own.toast.body, /Claude login the pane was started with\./, "the code's own text");
  const uncoded = await run(req(bot), { cli: { code: 1, out: { error: "Something new." } } });
  assert.equal(uncoded.toast.body, "Could not confirm the restart. Check fix-login.", "no code: the CLI's words are neither read nor shown");
  // `am restart` names a lost conversation by its own code; the toast's button starts a new one.
  const lost = await run(req(bot), { cli: { code: 1, out: { refused: "session-unknown", error: "x" } } });
  assert.equal(lost.toast.body, "This agent cannot resume. Restart starts a new conversation.\nNothing was done.");
  assert.deepEqual(lost.toast.action.args, { terminal: "t9", step: "fresh" });
});

// ---- a bot's refusals ----

const botReq = (what, more = {}) => req({ what, bot: "b-1", project: "/p", name: "Reviewer", ...more });
/** Messages menuCopy.js would have matched, or shown: none may change a text or appear in one. */
const TRAPS = ["hc get t7 failed: offline", "Something unexpected. Run am restart --force", "vm can't be reached: vm stopped answering",
  "Reviewer has duplicate live labels in t7, t8; inspect those panes before restarting.", "t7: its launch gives no Claude login in the recovered app home."];

test("a bot's unknown refusal is only \"could not confirm\", whatever its message says", async () => {
  for (const what of ["restart", "stop"]) for (const refused of ["future-code", "toString", "stop-failed", "usage", undefined]) for (const error of [...TRAPS, undefined]) {
    const { toast } = await run(botReq(what), { cli: { code: 1, out: { refused, error } } });
    assert.deepEqual(toast, { title: `${what === "stop" ? "Stop bot" : "Restart"}: Reviewer`, body: `Could not confirm the ${what}. Check Reviewer.`,
      level: "warning", timeout: 15_000, action: { name: "am-sidebar.show", args: { terminal: "t9" } } }, `${what} ${refused}: ${error}`);
  }
  const pane = await run(req(), { cli: { code: 1, out: { ok: false, refused: "future-code", error: TRAPS[0] } } });
  assert.deepEqual([pane.toast.body, pane.toast.action.name], ["Could not confirm the restart. Check fix-login.", "am-sidebar.show"], "a plain agent too");
});

test("every code of a bot's Restart and Stop has one text, and its message is never read", async () => {
  for (const what of ["restart", "stop"]) for (const refused of [...Object.keys(A.BOT_REFUSALS[what]), "pane-changed", "binding", "working", "helpers", "future-code"]) {
    // A message that is read at all fails here, whatever is done with it.
    const out = Object.defineProperty({ refused }, "error", { enumerable: true, get() { throw new Error(`${what} ${refused}: read the message`); } });
    const { io } = fakeIo({ cli: { code: 1, out } });
    const logged = [];
    io.log = (e) => logged.push(e.message);
    const toast = await A.runRequest(botReq(what), io);
    assert.deepEqual(logged, []);
    if (Object.hasOwn(A.BOT_REFUSALS[what], refused)) assert.doesNotMatch(toast.body, /Could not confirm the|undefined|null|--/, `${what} ${refused}`);
    for (const error of TRAPS) assert.deepEqual((await run(botReq(what), { cli: { code: 1, out: { refused, error } } })).toast, toast, `${what} ${refused}: ${error}`);
  }
});

test("a bot's refusal names the pane and the machine only from the answer's own fields", async () => {
  const body = async (what, out, more) => (await run(botReq(what, more), { panes: [live({ address: more?.terminal ?? "t9" })], cli: { code: 1, out } })).toast.body;
  const lab = { terminal: "lab/t9", machine: "lab" };
  for (const what of ["restart", "stop"]) {
    assert.equal(await body(what, { refused: "machine-unreachable", error: TRAPS[2] }, lab), "Herdr couldn't reach lab. Check the connection and try again.");
    assert.equal(await body(what, { refused: "machine-unreachable", machine: "vm" }), "Herdr couldn't reach vm. Check the connection and try again.");
    assert.equal(await body(what, { refused: "machine-unreachable" }), "Herdr couldn't reach its machine. Check the connection and try again.");
    assert.equal(await body(what, { refused: "launch-folder-unverified", terminal: "t7" }, lab), "Herdr couldn't confirm where pane lab/t7 was started. Check the pane before trying again.");
    assert.equal(await body(what, { refused: "launch-folder-unverified" }), "Herdr couldn't confirm where the pane was started. Check the pane before trying again.");
  }
  assert.match(await body("restart", { refused: "login", terminal: "t7" }), /Claude login pane t7 was started with\./);
});

// ---- close ----

const close = (more) => req({ what: "close", ...more });
test("Close: an idle terminal ends, and is said closed only once it left the live list", async () => {
  const { toast, calls } = await run(close(), { panes: [live(), live(), live({ state: "finished" })] });
  assert.equal(kills(calls).length, 1);
  assert.deepEqual([toast.body, toast.level], ["fix-login is closed.", "success"]);
  const stuck = await run(close(), { panes: [live()] });
  assert.equal(stuck.toast.body, "Could not confirm the close. Check fix-login.");
  assert.equal((await run(close(), { panes: [live(), live()], kill: { code: 1, stdout: "", stderr: "" } })).toast.level, "warning");
  assert.equal((await run(close(), { panes: [null] })).toast.body, "fix-login is already closed.");
  assert.equal((await run(close(), { panes: ["away"] })).toast.body, "Could not confirm the close. Check fix-login.");
});

test("N5: Close on an address another program took ends nothing", async () => {
  for (const get of [live({ created_ms: 101 }), live({ created_ms: undefined }), live({ address: "t8" })]) {
    const { toast, calls } = await run(close({ force: true, helpers: 9 }), { panes: [get] });
    assert.deepEqual([kills(calls), toast.body], [[], A.CHANGED]);
  }
  assert.deepEqual(kills((await run(close({ pin: null, force: true }), {})).calls), [], "no pin, no close");
});

test("N4: Close never ends a working, blocked or unknown terminal, or one with helpers, unasked", async () => {
  const shell = { status: null, foreground: { argv: ["-zsh"], pid: 7 } };
  for (const [get, more, text] of [
    [live({ status: { state: "working" } }), {}, "It is working. Closing now cuts its turn."],
    [live({ status: { state: "blocked" } }), {}, "It is waiting for your answer. The question is lost."],
    [live({ status: { state: "unknown" } }), {}, "It may be working. Closing now cuts its turn."],
    [live({ status: null }), {}, "It may be working. Closing now cuts its turn."],
    [live(), { screen: "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel" }, "It is waiting for your answer. The question is lost."],
    [live({ status: null, foreground: { argv: ["/usr/bin/npm", "run", "dev"], pid: 8 } }), {}, "npm is still running here."],
    [live(shell), { children: ["31"] }, "A program is still running here."],
    [live(shell), { children: null }, "It may be working. Closing now cuts its turn."],
    [live(), { below: [{ address: "t10", state: "live" }] }, "1 helper will end too."],
  ]) {
    const { toast, calls } = await run(close(), { panes: [get], ...more });
    assert.deepEqual(kills(calls), [], text);
    assert.equal(toast.body, `${text}\nNothing was done.`);
    assert.equal(toast.action.args.step, "close");
  }
  assert.equal(kills((await run(close(), { panes: [live(shell), null], children: [] })).calls).length, 1, "an idle shell closes at once");
  assert.equal(kills((await run(close({ force: true }), { panes: [live({ status: { state: "working" } }), null] })).calls).length, 1, "asked and answered");
  const grew = await run(close({ force: true, helpers: 1 }), { below: [{ address: "t10", state: "live" }, { address: "t11", state: "live" }] });
  assert.deepEqual([kills(grew.calls), grew.toast.body], [[], "2 helpers will end too.\nNothing was done."], "more helpers than the question named");
});

// ---- stop ----

test("Stop bot: said only on the CLI's own proof", async () => {
  const stop = req({ what: "stop", bot: "b-1", project: "/p", name: "Reviewer", force: true, helpers: 2 });
  const { toast, calls } = await run(stop, { cli: { code: 0, out: { id: "b-1", stopped: true } } });
  assert.deepEqual(calls, [["am", "stop", "b-1", "--project", "/p", "--expect-pane", PIN, "--force", "--confirm-helpers", "--expect-helpers", "2"]]);
  assert.equal(toast.body, "Stopped Reviewer.");
  assert.equal((await run(stop, { cli: { code: 0, out: { id: "b-1", running: false } } })).toast.body, "Reviewer isn't running.");
  assert.equal((await run(stop, { cli: { code: 0, out: { id: "b-2", stopped: true } } })).toast.body, "Could not confirm the stop. Check Reviewer.");
  assert.equal((await run(stop, { cli: { code: 1, out: null } })).toast.body, "Could not confirm the stop. Check Reviewer.");
  const busy = await run(stop, { cli: { code: 1, out: { refused: "helpers", helpers: 3 } } });
  assert.deepEqual([busy.toast.body, busy.toast.action.args], ["3 helpers will end too.\nNothing was done.", { terminal: "t9", step: "stop" }]);
  assert.match((await run(stop, { cli: { code: 1, out: { refused: "detach-failed" } } })).toast.body, /link/);
});

// Moved from create.test.mjs with the menu's Stop: the refusals keep their plain copy by code.
test("Stop bot: each refusal's own copy, never its command", async () => {
  const stop = req({ what: "stop", bot: "b-1", project: "/p", name: "Reviewer" });
  for (const [out, text] of [
    [{ refused: "pane-changed", error: "The bot's pane changed. Check the bot and try again." }, A.CHANGED],
    [{ refused: "pane-owner", error: "The pane may belong to another bot. Nothing was changed." }, "This pane or one of its helpers may belong to another bot. Check the panes before stopping."],
    [{ refused: "unbound-pane", error: "The pane is running without an attachment record." }, "Another pane carries this bot's name but isn't linked to it. Stop that pane in its own terminal."],
    [{ refused: "detach-failed", paneAction: "stopped", error: "The pane was stopped, but its attachment couldn't be closed." }, "The pane stopped, but its link couldn't be cleared. Check the bot's pane before trying again."],
    [{ refused: "pane-changed", paneAction: "stopped", error: "The pane was stopped, but its attachment couldn't be confirmed closed." }, "The pane stopped, but its link couldn't be cleared. Check the bot's pane before trying again."],
    [{ refused: "stop-failed", paneAction: "stopped", error: "The pane was stopped, but its attachment couldn't be confirmed closed." }, "The pane stopped, but its link couldn't be cleared. Check the bot's pane before trying again."],
    [{ refused: "future-code", paneAction: "stopped", error: "The pane was stopped." }, "Could not confirm the stop. Check Reviewer."],
    [{ refused: "chosen-home", error: "t10 is a worker on a chosen agent home; it can't be a Bot's seat." }, "A worker in this pane or under it uses a separate login. Let the worker finish before stopping the bot."],
    [{ refused: "own-pane", error: "Run this from a pane that will stay open." }, "Stop the bot from a pane that will stay open."],
    [{ refused: "machine-unreachable", error: "vm can't be reached: vm stopped answering" }, "Herdr couldn't reach its machine. Check the connection and try again."],
    [{ refused: "working", error: "Reviewer is working. Wait for an idle pane or pass --force to stop it now." }, "It is working. Stopping now cuts its turn.\nNothing was done."],
  ]) {
    const { toast, calls } = await run(stop, { cli: { code: 1, out } });
    assert.deepEqual([toast.body, calls.length], [text, 1]);
    assert.doesNotMatch(toast.body, /--/);
  }
});

// ---- update ----

const changed = { ok: true, state: "changed", before: "2.4.1", after: "2.4.3", last: "" };
test("Update, then restart this one: only after a new version, and only while it is idle", async () => {
  const update = req({ what: "update", then: true });
  const ok = await run(update, { cli: [{ code: 0, out: changed }, { code: 0, out: done }] });
  assert.deepEqual(ok.calls.map((c) => c.slice(0, 3)), [["am", "agent", "update"], ["am", "pane", "restart"]]);
  assert.ok(!ok.calls[1].includes("--force") && !ok.calls[1].includes("--fresh"));
  assert.equal(ok.toast.body, "Claude Code 2.4.1 → 2.4.3. Restart agents to use it.\nfix-login restarted. It is now t12.");
  const busy = await run(update, { cli: [{ code: 0, out: changed }, { code: 1, out: { ok: false, refused: "working" } }] });
  assert.match(busy.toast.body, /^Claude Code 2\.4\.1 → 2\.4\.3\..*\nfix-login was not restarted: It is working\./);
  assert.deepEqual(busy.toast.action, { name: "am-sidebar.row-menu", args: { terminal: "t9", step: "restart" } });
  for (const out of [{ ...changed, state: "same", after: "2.4.1" }, { ...changed, state: "failed" }, { ...changed, after: null }, null]) {
    assert.equal((await run(update, { cli: { code: 0, out } })).calls.length, 1, "nothing new: nothing restarts");
  }
  assert.equal((await run(req({ what: "update" }), { cli: { code: 0, out: changed } })).calls.length, 1);
});

test("N3: Automagik's own update is said done only when its state reports that version as current", () => {
  const at = (s) => stateFrom({ current: "3.206.3", ...s });
  const newer = { update: { version: "3.206.4", page: "p" }, latest: "3.206.4" };
  for (const state of [at({ kind: "update", ...newer }), at({ kind: "retry", why: "offline" }), at({ kind: "current" }), at({ kind: "current", current: "3.206.4", busy: { what: "apply", since: 1, id: "a" } }),
    at({ kind: "update", current: "3.206.4", ...newer }), at({ kind: "retry", current: "3.206.4" }), at({}), null]) {
    assert.equal(A.automagikDone(state, "3.206.4"), null, JSON.stringify(state));
  }
  assert.equal(A.automagikDone(at({ kind: "current", current: "3.206.4" }), "3.206.4"), "Automagik is now 3.206.4.");
  assert.equal(A.automagikDone(at({ kind: "current" }), null), null);
  assert.deepEqual(A.automagikRow(at({ kind: "update", ...newer })), { label: "Update Automagik to 3.206.4" });
  assert.deepEqual(A.automagikRow(at({ kind: "retry" })), { label: "Automagik update failed", hint: "Details" });
  assert.deepEqual(A.automagikRow(at({ kind: "current" })), { label: "Automagik 3.206.3", hint: "Check" });
  assert.deepEqual(A.automagikRow(at({ kind: "update", ...newer, busy: { what: "apply", since: 1, id: "a" } })), { label: "Updating Automagik…", disabled: true });
});

test("a call that throws is \"could not confirm\", never a success and never a crash", async () => {
  const { io } = fakeIo();
  io.cli = async () => { throw new Error("Herdr stopped it"); };
  assert.equal((await A.runRequest(req(), io)).body, "Could not confirm the restart. Check fix-login.");
  assert.equal((await A.runRequest(req({ what: "update" }), io)).body, "Could not confirm the update.");
});

test("pins: made of what is known, matched whole", () => {
  assert.equal(A.pinOf({ core: "core1", terminal: "lab/t9", created_ms: 100 }), PIN);
  for (const missing of [{ core: null }, { terminal: null }, { created_ms: null }]) assert.equal(A.pinOf({ core: "core1", terminal: "t9", created_ms: 100, ...missing }), null);
  assert.ok(A.samePin(PIN, live()) && A.samePin(PIN, live({ address: "lab/t9" })));
  // Against the creation time the pin names, so only its shape can refuse it.
  for (const pin of [null, "", "t9/100", "/t9/100", "core1//100", "x/core1/t9/100"]) assert.equal(A.samePin(pin, live({ created_ms: 100 })), false, String(pin));
  for (const pin of ["core1/t9/", "core1/t9/x"]) assert.equal(A.samePin(pin, live({ created_ms: 0 })), false, pin);
});

test("while names are hidden a message says the made-up machine and no free text; what runs and its button keep the real one", async () => {
  const r = { what: "restart", name: "Fix login", terminal: "t12/t9", machine: "t12", agent: "claude", pin: "x", hidden: true, shown: "studio" };
  const ok = { ok: true, terminal: "t12", gone: true, warnings: ["/home/Zq/client was left"] };
  const done = A.restartToast(r, { code: 0, out: ok });
  assert.equal(done.body, "Fix login restarted. It is now studio/t12.\nThere is a warning. Show names and look at the terminal.");
  assert.deepEqual(done.action.args, { terminal: "t12/t12" });
  const plain = A.restartToast({ ...r, hidden: undefined, shown: undefined }, { code: 0, out: ok });
  assert.equal(plain.body, "Fix login restarted. It is now t12/t12.\n/home/Zq/client was left");
  assert.match(A.restartToast(r, { out: { refused: "old-still-running", terminal: "t13" } }).body, /in studio\/t13, but the old one, studio\/t9,/);
  assert.equal(A.restartToast(r, { code: 1, out: { refused: "machine-offline", left: "t12/t14" } }).body, "studio is offline.\nCheck studio/t14: it may have been left running.");
  assert.match(A.botRefusalText("restart", { refused: "attached", terminal: "t3" }, r), /pane studio\/t3\./);
  assert.match(A.botRefusalText("stop", { refused: "machine-unreachable", machine: "t12" }, r), /reach studio\./);
  const update = { ...r, what: "update" };
  assert.equal(A.updateToast(update, { out: { before: "1", after: "2", state: "changed" } }).title, "Update Claude Code on studio");
  assert.equal(A.updateToast(update, { out: { state: "failed", last: "/home/Zq/.local/bin/claude" } }).body, "Claude Code was not updated: show names to read why.");
  assert.equal(A.updateToast(update, { out: { state: "same", before: "2", after: "2", last: "/home/Zq" } }).body, "Claude Code is still 2.");
  assert.deepEqual(A.updateArgs(r), ["agent", "update", "claude", "--machine", "t12"]);
  const open = async (hidden) => {
    const { io } = fakeIo({});
    io.exec = async () => ({ code: 1, stderr: "/home/Zq/client is gone" });
    return (await A.runRequest({ ...r, terminal: "t9", machine: null, shown: undefined, what: "reveal", folder: "/home/Zq/client", hidden }, io)).body;
  };
  assert.deepEqual([await open(true), await open(undefined)], ["The folder did not open.", "/home/Zq/client is gone"]);
});
