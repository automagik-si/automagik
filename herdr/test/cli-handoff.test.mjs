// automagik-herdr CLI tests: context-threshold handoff restart and watchers (#1556).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { linkSync, unlinkSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { attachPath as attachFile, foldAttach as foldRows } from "../mods/am-sidebar/attach.js";
import { readJsonLines } from "./log-lines.mjs";
import { scratchProject } from "./scratch-project.mjs";
import {
  plain, CLI, RUNTIME, ID, exe, scene, bot, team, term, agentWords, SID, attachOf, restartScene, at, fresh, runs, treeScene, managedTree, seat, seatTranscript, assistantUsage, attachSeat, waitUntil, handoffFile, writeWhole, startRecordedWatcher, deliveredHandoff, rateDialog, setScreen, queueFileOf, openItems, savedRateQueue, watcherRuns, saveRateState,
} from "./cli-test-helpers.mjs";

const selfHandoffFile = (s, botId) => handoffFile(s, botId).replace(/\.md$/, ".self.md");

function selfRestartScene(t, { attached = true, ...options } = {}) {
  const s = restartScene(t, { status: "working", ...options });
  if (attached) attachSeat(s, "Genie", "t5");
  s.env.HC_FAKE_CUTOFF_STATUS = { core: { id: "fakecore0000", name: "fake" }, pid: process.ppid };
  const state = s.hcState();
  state.terminals[0].pid = process.pid;
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const file = join(s.project, "handoff.md");
  writeFileSync(file, "# Delivery\nNext: review the result.\n");
  const cli = (source = file, args = [], env = {}) => s.cli(
    ["restart", "--self", "--handoff", source, ...args], { env: { HC_TERMINAL_ID: "t5", ...env } });
  return { ...s, file, self: cli };
}

function selfRestartIdle(s) {
  const state = s.hcState();
  state.terminals[0].status.state = "idle";
  state.terminals[0].screen = "❯ ";
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
}

test("restart --self queues once and sends the latest private handoff as a single prefixed argument", async (t) => {
  const s = selfRestartScene(t);
  const r = s.self();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  assert.equal(r.out, "Genie: restart queued for t5. The pane is replaced when idle.\n");
  const file = selfHandoffFile(s, ID.main);
  assert.deepEqual(readFileSync(file), readFileSync(s.file));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const [queued] = savedRateQueue(s);
  assert.deepEqual([queued.terminal, queued.reason, queued.options.fresh, queued.options.tree],
    ["t5", "self", true, false]);
  const [run] = watcherRuns(s);
  assert.ok(run.includes("--no-parent"));
  assert.ok(run.includes("--bg"));
  assert.equal(run.some((arg) => arg === "HC_TERMINAL_ID=t5"), false);
  assert.deepEqual(s.calls().filter((c) => ["run", "send", "kill"].includes(c[0])), [run]);
  assert.match(s.cli(["restart", "--queued"]).out, /Genie .*queued on t5 \(self\)/);

  const watcher = startRecordedWatcher(s, run, { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "15" });
  const exited = new Promise((resolve, reject) => {
    watcher.once("exit", resolve);
    watcher.once("error", reject);
  });
  t.after(() => watcher.kill());
  await waitUntil("the watcher waiting on t5", () => at(s.calls(), "wait", "t5") >= 0);
  const latest = "! First line\n/second line\n--third line\n";
  const temp = join(s.root, "updated.md");
  writeFileSync(temp, latest);
  const again = s.self(temp);
  assert.equal(again.code, 0, again.err);
  assert.equal(readFileSync(file, "utf8"), latest);
  const seats = savedRateQueue(s).map((row) => [row.id, row.watcher]);
  assert.deepEqual(seats, [[queued.id, queued.watcher]]);
  assert.deepEqual(watcherRuns(s), [run]);

  selfRestartIdle(s);
  assert.equal(await exited, 0);
  const calls = s.calls();
  const replacement = calls.find((c) => c[0] === "run" && !c.includes("--run-queued"));
  assert.ok(replacement, "the watcher started a replacement");
  assert.equal(agentWords(replacement).includes("--resume"), false);
  assert.equal(agentWords(replacement).includes("--continue"), false);
  assert.ok(agentWords(replacement).includes("--session-id"));
  assert.equal(agentWords(replacement).includes(SID), false);
  assert.equal(replacement[replacement.indexOf("--cwd") + 1], s.project);
  for (const label of ["herdr.space=sp9", "herdr.tab=tb3", "squad=core", `bot=${ID.main}`]) {
    assert.ok(replacement.includes(label), label);
  }
  const pane = s.hcState().terminals.find((p) => p.labels?.bot === ID.main);
  assert.notEqual(pane.address, "t5");
  assert.ok(calls.indexOf(replacement) < at(calls, "kill", "t5"));
  assert.deepEqual(calls.filter((c) => c[0] === "send"), [["send", pane.address, "--", deliveredHandoff(latest)]]);
  assert.deepEqual(s.hcState().sent, [{ to: pane.address, text: deliveredHandoff(latest) }]);
  assert.deepEqual(savedRateQueue(s), []);
});

test("restart --self can queue an idle attached bot and be canceled by the usual command", (t) => {
  const s = selfRestartScene(t, { status: "idle" });
  const r = s.self();
  assert.equal(r.code, 0, r.err);
  const [queued] = savedRateQueue(s);
  assert.match(s.cli(["restart", "--cancel", "Genie"]).out, /canceled queued restart for t5/);
  assert.deepEqual(savedRateQueue(s), []);
  assert.deepEqual(s.calls().filter((c) => c[0] === "kill").map((c) => c[1]), [queued.watcher]);
  assert.equal(s.hcState().terminals.find((p) => p.address === "t5").state, "live");
});

test("restart --self gives one-line refusals and never writes or queues invalid handoffs", (t) => {
  const s = selfRestartScene(t);
  const temp = join(s.root, "temp");
  mkdirSync(temp);
  const outside = join(s.root, "outside.md");
  writeFileSync(outside, "outside");
  const stale = join(s.project, "stale.md");
  writeFileSync(stale, "stale");
  const earlier = new Date(Date.now() - 16 * 60_000);
  utimesSync(stale, earlier, earlier);
  const large = join(s.project, "large.md");
  writeFileSync(large, Buffer.alloc(64 * 1024 + 1, "a"));
  const empty = join(s.project, "empty.md");
  writeFileSync(empty, "");
  const blank = join(s.project, "blank.md");
  writeFileSync(blank, " \n");
  const wrongExtension = join(s.project, "handoff.txt");
  writeFileSync(wrongExtension, "text");
  const folder = join(s.project, "folder.md");
  mkdirSync(folder);
  const symlink = join(s.project, "link.md");
  symlinkSync(s.file, symlink);
  const dangling = join(s.project, "dangling.md");
  symlinkSync(join(s.project, "missing.md"), dangling);
  const directoryLink = join(s.project, "linked");
  symlinkSync(s.project, directoryLink);
  try {
    const linked = s.self(join(directoryLink, "handoff.md"));
    assert.equal(linked.code, 1, linked.err);
    assert.match(linked.err, /uses a link/);
  } finally {
    unlinkSync(directoryLink);
  }
  const hardlink = join(s.project, "hard.md");
  linkSync(outside, hardlink);
  const before = s.calls().length;
  for (const [path, why] of [[outside, /outside the allowed roots/],
    [stale, /older than 15 minutes/], [large, /exceeds 64 KiB/], [empty, /is empty/],
    [blank, /is empty/], [wrongExtension, /must be a .md file/], [folder, /must be a regular file/],
    [symlink, /uses a link/], [dangling, /uses a link/],
    [hardlink, /uses a link/], [join(s.project, "missing.md"), /is missing/]]) {
    const r = s.self(path, [], { TMPDIR: temp });
    assert.equal(r.code, 1, r.err);
    assert.equal(r.out, "");
    assert.equal(r.err.trim().split("\n").length, 1);
    assert.match(r.err, why);
  }
  for (const flag of ["--force", "--tree", "--due", "--queued"]) {
    const r = s.self(s.file, [flag]);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /takes no --/);
  }
  assert.match(s.cli(["restart", "--self"]).err, /needs --handoff FILE/);
  assert.match(s.self(s.file, ["Captain"]).err, /takes no bot name/);
  assert.equal(existsSync(selfHandoffFile(s, ID.main)), false);
  const writes = s.calls().slice(before).filter((c) => ["run", "send", "kill"].includes(c[0]));
  assert.deepEqual(writes, []);
});

// Alter only fstat's result, so a path-only owner check still sees the file's real owner.
function foreignHandoffOwner(s, file) {
  const hook = join(s.root, "foreign-owner.mjs");
  const { ino, dev } = statSync(file);
  writeFileSync(hook, `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const fstat = fs.fstatSync;
    fs.fstatSync = (...args) => {
      const info = fstat(...args);
      if (info.ino === ${ino} && info.dev === ${dev}) info.uid += 1;
      return info;
    };
    syncBuiltinESMExports();
  `);
  return { NODE_OPTIONS: `--import=${hook}` };
}

test("restart --self checks ownership on the open file and rejects group or world writes", (t) => {
  const s = selfRestartScene(t);
  const foreign = s.self(s.file, [], foreignHandoffOwner(s, s.file));
  assert.equal(foreign.code, 1, foreign.err);
  assert.match(foreign.err, /must be owned by the calling user/);
  for (const mode of [0o620, 0o602]) {
    chmodSync(s.file, mode);
    const writable = s.self();
    assert.equal(writable.code, 1, writable.err);
    assert.match(writable.err, /must not be group or world writable/);
  }
  assert.equal(existsSync(selfHandoffFile(s, ID.main)), false);
  assert.deepEqual(watcherRuns(s), []);
});

test("restart --self refuses a pane reporting PID 1 before looking up the core's PID", (t) => {
  const s = selfRestartScene(t);
  const state = s.hcState();
  state.terminals[0].pid = 1;
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const log = join(s.root, "rpc.log");
  const r = s.self(s.file, [], { HC_FAKE_RPC_LOG: log });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /inside a pane bound to a bot/);
  assert.equal(readJsonLines(log).filter((call) => call.method === "server.status").length, 1);
  assert.deepEqual(watcherRuns(s), []);
});

test("restart --self refuses the core PID and a pane PID above the core", (t) => {
  const s = selfRestartScene(t);
  const coreChild = spawn(RUNTIME, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => coreChild.kill());
  for (const pid of [process.pid, coreChild.pid]) {
    s.env.HC_FAKE_CUTOFF_STATUS.pid = pid;
    const r = s.self();
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /inside a pane bound to a bot/);
  }
  assert.deepEqual(watcherRuns(s), []);
});

test("restart --self refuses a labelled pane with no attach ledger binding", (t) => {
  const s = selfRestartScene(t, { attached: false });
  for (const r of [s.self(), s.cli(["restart", "--self", "--handoff", s.file])]) {
    assert.equal(r.code, 1, r.err);
    assert.equal(r.err, "am: restart --self needs to run inside a pane bound to a bot.\n");
  }
  assert.deepEqual(watcherRuns(s), []);
});

test("restart --self refuses another bot's pane even with its terminal ID", (t) => {
  const s = selfRestartScene(t);
  const other = spawn(RUNTIME, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => other.kill());
  const state = s.hcState();
  state.terminals.push({ ...term("t6", { bot: ID.cap, cwd: s.project }), pid: other.pid });
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  attachSeat(s, "Captain", "t6");
  const r = s.self(s.file, [], { HC_TERMINAL_ID: "t6" });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /inside a pane bound to a bot/);
  assert.deepEqual(watcherRuns(s), []);
  assert.equal(existsSync(selfHandoffFile(s, ID.cap)), false);
});

test("restart --self lists live helpers and workers, including outliving descendants", (t) => {
  const s = selfRestartScene(t, { extra: [
    { ...term("t6", { parent: "t5" }), die_with_parent: false },
    { ...term("t7", { parent: "t6" }), labels: { "worker.of": ID.main } },
    term("t8", { parent: "t5", state: "finished" }),
  ] });
  const r = s.self();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /live helpers or workers: t6, t7\./);
  assert.doesNotMatch(r.err, /t8/);
  assert.equal(existsSync(selfHandoffFile(s, ID.main)), false);
  assert.deepEqual(watcherRuns(s), []);
});

test("restart --self refuses a live worker labelled for the bot whose parent is an earlier pane", (t) => {
  const s = selfRestartScene(t, { extra: [
    { ...term("t6", { parent: "t3" }), labels: { "worker.of": ID.main } },
    { ...term("t7", { parent: "t3", state: "finished" }), labels: { "worker.of": ID.main } },
    { ...term("t8", { parent: "t3" }), labels: { "worker.of": ID.cap } },
  ] });
  const r = s.self();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /live helpers or workers: t6\./);
  assert.deepEqual(watcherRuns(s), []);
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === "t6").state = "finished";
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const finished = s.self();
  assert.equal(finished.code, 0, finished.err);
});

test("restart --self tells a proxied pane to ask for an outside restart", (t) => {
  const s = selfRestartScene(t);
  const state = s.hcState();
  state.proxyTerminal = "t5";
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.self(s.file, [], { HC_SOCKET: s.env.AUTOMAGIK_HERDR_CORE_SOCKET });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /A proxied dsh-tui pane cannot restart itself/);
  assert.match(r.err, /Ask the project owner to run am restart <bot> --fresh from outside this pane/);
  assert.deepEqual(watcherRuns(s), []);
  assert.equal(existsSync(selfHandoffFile(s, ID.main)), false);
});

test("restart --self S1 explains how to proceed when the host core PID is invisible", (t) => {
  const s = selfRestartScene(t);
  s.env.HC_FAKE_CUTOFF_STATUS.pid = 2 ** 30;
  const r = s.self();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /Run am restart --self from an unsandboxed shell, or ask the owner/);
  assert.deepEqual(watcherRuns(s), []);
  assert.equal(existsSync(queueFileOf(s)), false);
  assert.equal(existsSync(dirname(selfHandoffFile(s, ID.main))), false);
});

test("restart --self S2 leaves outliving member seats and another checkout's workers alone", async (t) => {
  const s = selfRestartScene(t);
  const other = scratchProject(s.root, "other", { isGit: true, commit: true });
  const state = s.hcState();
  state.terminals.push(
    { ...term("t6", { bot: ID.cap, cwd: s.project, parent: "t5" }), die_with_parent: false },
    { ...term("t7", { cwd: s.project, parent: "t6" }), die_with_parent: true },
    { ...term("t8", { cwd: other, parent: "t3" }), labels: { "worker.of": ID.main } },
  );
  saveRateState(s, state);
  attachSeat(s, "Captain", "t6");
  const r = s.self();
  assert.equal(r.code, 0, r.err);
  const [entry] = savedRateQueue(s);
  selfRestartIdle(s);
  const fired = await s.cliAsync(["restart", "--run-queued", entry.id, "--json"]);
  assert.equal(fired.code, 0, fired.err);
  assert.ok(at(s.calls(), "kill", "t5") >= 0);
  for (const terminal of ["t6", "t7", "t8"]) {
    assert.equal(s.hcState().terminals.find(pane => pane.address === terminal).state, "live");
  }
});

test("restart --self watcher revalidates the private handoff's ownership, mode, size, links and root", async (t) => {
  for (const [kind, why] of [["owner", /owned by the calling user/], ["mode", /group or world writable/],
    ["size", /exceeds 64 KiB/], ["link", /uses a link/], ["directory link", /uses a link/],
    ["root", /outside the allowed roots/]]) {
    await t.test(kind, async (t) => {
      const s = selfRestartScene(t);
      const r = s.self();
      assert.equal(r.code, 0, r.err);
      selfRestartIdle(s);
      const [entry] = savedRateQueue(s);
      const file = entry.handoffFile;
      let env = {};
      const dir = dirname(file);
      if (kind === "owner") env = foreignHandoffOwner(s, file);
      if (kind === "mode") chmodSync(file, 0o620);
      if (kind === "size") writeFileSync(file, Buffer.alloc(64 * 1024 + 1, "a"));
      if (kind === "link") linkSync(file, join(s.project, "copy.md"));
      if (kind === "directory link") {
        renameSync(dir, `${dir}-moved`);
        symlinkSync(`${dir}-moved`, dir);
      }
      if (kind === "root") writeWhole(queueFileOf(s), JSON.stringify([{ ...entry, handoffFile: s.file }]));
      let failed;
      try { failed = await s.cliAsync(["restart", "--run-queued", entry.id], { env }); }
      finally { if (kind === "directory link") unlinkSync(dir); }
      assert.equal(failed.code, 1, failed.err);
      assert.match(failed.err, why);
      assert.match(handoffRecord(s).why, why);
      assert.equal(at(s.calls(), "kill", "t5"), -1);
      assert.deepEqual(s.calls().filter((c) => c[0] === "run"), watcherRuns(s));
      assert.deepEqual(savedRateQueue(s), []);
    });
  }
});

test("restart --self keeps the old pane and records a failed replacement", async (t) => {
  const s = selfRestartScene(t);
  const r = s.self();
  assert.equal(r.code, 0, r.err);
  const [queued] = savedRateQueue(s);
  selfRestartIdle(s);
  const state = s.hcState();
  state.runAs = "exit";
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const failed = await s.cliAsync(["restart", "--run-queued", queued.id]);
  assert.equal(failed.code, 1, failed.err);
  assert.match(failed.err, /t5 still runs Genie, untouched/);
  assert.equal(at(s.calls(), "kill", "t5"), -1);
  assert.deepEqual(savedRateQueue(s), []);
  assert.match(s.cli(["restart", "--queued"]).out, /Genie .*handoff restart refused/);
  assert.equal(handoffRecord(s).handoff, selfHandoffFile(s, ID.main));
});

test("restart --self keeps the old pane when another helper appears after queuing", async (t) => {
  const s = selfRestartScene(t);
  const r = s.self();
  assert.equal(r.code, 0, r.err);
  const [queued] = savedRateQueue(s);
  selfRestartIdle(s);
  const state = s.hcState();
  state.terminals.push({ ...term("t7", { parent: "t5" }), die_with_parent: false });
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const before = s.calls().length;
  const failed = await s.cliAsync(["restart", "--run-queued", queued.id], { env: {
    AUTOMAGIK_HERDR_QUEUE_HELPER_WAIT_MS: "50", AUTOMAGIK_HERDR_QUEUE_POLL_MS: "15",
  } });
  assert.equal(failed.code, 1, failed.err);
  assert.match(handoffRecord(s).why, /live helpers or workers: t7/);
  assert.deepEqual(savedRateQueue(s), []);
  assert.deepEqual(s.calls().filter((c) => c[0] === "run"), watcherRuns(s));
  assert.equal(at(s.calls(), "kill", "t5"), -1);
  assert.equal(at(s.calls().slice(before), "machine", "ls"), -1, "the watcher never began planning the restart");
});

const lateHelper = () => ({ ...term("t7", { parent: "t6" }), die_with_parent: false });

test("restart --self checks for a helper again under the queue lock", (t) => {
  const s = selfRestartScene(t, { extra: [term("t6", { parent: "t5", state: "finished" })] });
  const state = s.hcState();
  state.addAfterLs = { nth: 1, allOnly: true, terminal: lateHelper() };
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.self();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /live helpers or workers: t7/);
  assert.deepEqual(watcherRuns(s), []);
});

for (const [nth, stage] of [[1, "planning a restart"], [2, "claiming the row"], [3, "moving the attach ledger"]]) {
  test(`restart --self checks again before ${stage}`, async (t) => {
    const s = selfRestartScene(t, { extra: [term("t6", { parent: "t5", state: "finished" })] });
    const r = s.self();
    assert.equal(r.code, 0, r.err);
    const [queued] = savedRateQueue(s);
    selfRestartIdle(s);
    const state = s.hcState();
    state.addAfterLs = { nth, allOnly: true, terminal: lateHelper() };
    writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
    const before = s.calls().length;
    const failed = await s.cliAsync(["restart", "--run-queued", queued.id], { env: {
      AUTOMAGIK_HERDR_QUEUE_HELPER_WAIT_MS: "50", AUTOMAGIK_HERDR_QUEUE_POLL_MS: "15",
    } });
    assert.equal(failed.code, 1, failed.err);
    assert.match(handoffRecord(s).why, /live helpers or workers: t7/);
    assert.deepEqual(savedRateQueue(s), []);
    const calls = s.calls().slice(before);
    assert.equal(at(calls, "kill", "t5"), -1);
    if (nth < 3) assert.equal(at(calls, "run"), -1);
    if (nth === 1) {
      assert.ok(at(calls, "machine", "ls") >= 0, "the watcher began a restart attempt");
      assert.equal(at(calls, "ls", "--json"), -1, "the attempt stopped before planning the launch");
    }
    if (nth === 3) {
      assert.ok(at(calls, "run") >= 0);
      assert.ok(at(calls, "kill", "t101") > at(calls, "run"));
      const held = foldRows(attachOf(s)).byBot.get(ID.main);
      assert.equal(held.terminal, "t5");
    }
  });
}

test("restart --self supplies a handoff to an existing due watcher", async (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const due = s.cli(["restart", "--due", "--json"]);
  assert.equal(due.code, 0, due.err);
  assert.equal(due.json().queued.length, 1);
  const [original] = savedRateQueue(s);
  assert.equal(s.self().code, 0);
  const [queued] = savedRateQueue(s);
  assert.deepEqual([queued.id, queued.watcher], [original.id, original.watcher]);
  assert.equal(watcherRuns(s).length, 1);
  selfRestartIdle(s);
  const result = await s.cliAsync(["restart", "--run-queued", queued.id, "--json"]);
  assert.equal(result.code, 0, result.err);
  const terminal = JSON.parse(result.out).terminal;
  assert.deepEqual(s.hcState().sent, [{ to: terminal, text: deliveredHandoff(readFileSync(s.file, "utf8")) }]);
});

test("restart --self keeps a converted due row when the replacement watcher fails to start", (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  assert.equal(s.cli(["restart", "--due", "--json"]).json().queued.length, 1);
  const [original] = savedRateQueue(s);
  const state = s.hcState();
  state.terminals = state.terminals.filter((pane) => pane.address !== original.watcher);
  state.runAs = "exit";
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.self();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /The queued restart was kept/);
  const [retained] = savedRateQueue(s);
  assert.deepEqual([retained.id, retained.reason, retained.watcher], [original.id, "self", null]);
  assert.deepEqual(readFileSync(retained.handoffFile), readFileSync(s.file));

  const recovered = s.hcState();
  delete recovered.runAs;
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(recovered));
  assert.equal(s.cli(["restart", "--due", "--json"]).code, 0);
  const [retried] = savedRateQueue(s);
  assert.equal(retried.id, original.id);
  assert.ok(retried.watcher);
});

test("restart --self S3 isolates its first message from a late acknowledged due reply", async (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  assert.equal(s.cli(["restart", "--due", "--json"]).json().queued.length, 1);
  const [original] = savedRateQueue(s);
  selfRestartIdle(s);
  const [run] = watcherRuns(s);
  const watcher = startRecordedWatcher(s, run);
  const exited = new Promise((resolve, reject) => {
    watcher.once("exit", resolve);
    watcher.once("error", reject);
  });
  t.after(() => watcher.kill());
  await waitUntil("the due request to be acknowledged", () => savedRateQueue(s)[0]?.handoffAsk);
  const state = s.hcState();
  state.terminals[0].status.state = "working";
  saveRateState(s, state);
  const self = s.self();
  assert.equal(self.code, 0, self.err);
  const [queued] = savedRateQueue(s);
  assert.equal(queued.watcher, original.watcher);
  writeFileSync(original.handoffFile, "Late due reply.\n");
  selfRestartIdle(s);
  assert.equal(await exited, 0);
  const sent = s.hcState().sent;
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, deliveredHandoff(readFileSync(s.file, "utf8")));
  assert.equal(queued.handoffFile, selfHandoffFile(s, ID.main));
});

test("restart --self R1 uses its private file when converting a legacy due watcher", async (t) => {
  const s = selfRestartScene(t);
  const legacy = { id: "legacy-self", botId: ID.main, botName: "Genie", project: s.project,
    terminal: "t5", created_ms: 1, reason: "due", options: { handoff: true, fresh: true, tree: true },
    watcher: "t88", at: new Date(Date.now() - 1000).toISOString() };
  writeWhole(queueFileOf(s), JSON.stringify([legacy]));
  const state = s.hcState();
  state.terminals.push({ address: "t88", state: "live", created_ms: 88,
    labels: { "herdr.queued-restart": ID.main },
    argv: [RUNTIME, CLI, "restart", ID.main, "--project", s.project, "--run-queued", legacy.id] });
  saveRateState(s, state);
  const older = join(s.app, "automagik-herdr/handoff", `${ID.main}.md`);
  mkdirSync(dirname(older), { recursive: true });
  writeFileSync(older, "Earlier conversation.\n");
  const queued = s.self();
  assert.equal(queued.code, 0, queued.err);
  const [entry] = savedRateQueue(s);
  assert.notEqual(entry.id, legacy.id);
  assert.equal(entry.handoffFile, selfHandoffFile(s, ID.main));
  assert.equal(entry.handoffAsk, undefined);
  selfRestartIdle(s);
  const fired = await s.cliAsync(["restart", "--run-queued", entry.id, "--json"]);
  assert.equal(fired.code, 0, fired.err);
  const { terminal } = JSON.parse(fired.out);
  assert.deepEqual(s.hcState().sent, [
    { to: terminal, text: deliveredHandoff(readFileSync(s.file, "utf8")) },
  ]);
});

test("restart --self T2 refuses a due watcher started before self-handoff support", (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  assert.equal(s.cli(["restart", "--due", "--json"]).json().queued.length, 1);
  const [legacy] = savedRateQueue(s);
  // The pre-self-handoff launcher already recorded an invocation and a named watcher.
  assert.ok(legacy.invocation && legacy.watcher);
  delete legacy.watcherSupportsSelfHandoff;
  writeWhole(queueFileOf(s), JSON.stringify([legacy]));
  const before = s.calls().length;

  const result = s.self();
  assert.equal(result.code, 1, result.err);
  assert.match(result.err, /Retry --self after that restart finishes\./);
  assert.deepEqual(savedRateQueue(s), [legacy]);
  assert.equal(existsSync(selfHandoffFile(s, ID.main)), false);
  assert.deepEqual(s.calls().slice(before).filter(c => ["run", "kill", "send"].includes(c[0])), []);
});

test("restart --self U3 refuses registration while a foreground due pass awaits a reply", async (t) => {
  const s = selfRestartScene(t, { status: "idle" });
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const running = s.cliAsync(["restart", "--due", "--json"], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10",
  } });
  await waitUntil("the foreground handoff request", () => s.hcState().sent?.some(row => row.to === "t5"));
  let self;
  try {
    assert.ok(existsSync(join(s.app, "automagik-herdr/restart-due.lock")));
    self = s.self();
    assert.equal(self.code, 1, self.out || self.err);
    assert.match(self.err, /restart --due.*Retry --self/);
    assert.equal(existsSync(selfHandoffFile(s, ID.main)), false);
    assert.deepEqual(watcherRuns(s), []);
  } finally {
    writeFileSync(handoffFile(s, ID.main), "Foreground handoff.\n");
    await running;
  }
  const result = await running;
  assert.equal(result.code, 0, result.err);
  assert.equal(JSON.parse(result.out).restarted.length, 1);
});

for (const dueUsesProjectHome of [true, false]) {
  const direction = dueUsesProjectHome ? "P2A project-home pass" : "P2B default-home pass";
  test(`restart --self F-J2 refuses registration during the ${direction} for a recovered seat`, async (t) => {
    const s = selfRestartScene(t, { attached: false, status: "idle",
      paneArgv: ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR", "claude"] });
    const projectHome = join(s.project, ".herdr/app-home");
    const owner = { ...s, app: projectHome };
    const dueHome = dueUsesProjectHome ? projectHome : "";
    const selfHome = dueUsesProjectHome ? "" : projectHome;
    if (selfHome) {
      const state = s.hcState();
      state.terminals[0].argv.splice(3, 0, `HERDR_APP_HOME=${selfHome}`);
      saveRateState(s, state);
    }
    mkdirSync(join(projectHome, "mods/am-sidebar"), { recursive: true });
    writeFileSync(join(projectHome, "mods/am-sidebar/briefing.mjs"), "// stand-in\n");
    const attached = s.cli(["attach", "Genie", "t5"], { env: { HERDR_APP_HOME: projectHome } });
    assert.equal(attached.code, 0, attached.err);
    assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
    seatTranscript(s, SID, [assistantUsage(5000)]);

    const args = ["restart", "--due", "--json"];
    const { child, result } = s.startCli(args, { env: {
      HERDR_APP_HOME: dueHome, AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "30000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10",
    } });
    const asked = () => s.hcState().sent?.some(row => row.to === "t5");
    try {
      await waitUntil("the project home's foreground handoff request", asked);
      const dueApp = dueHome || join(s.home, ".config/herdr-app");
      assert.ok(existsSync(join(dueApp, "automagik-herdr/restart-due.lock")));
      const self = s.self(s.file, [], { HERDR_APP_HOME: selfHome });
      assert.equal(self.code, 1, self.out || self.err);
      assert.match(self.err, /restart --due.*Retry --self/);
      assert.equal(existsSync(selfHandoffFile(owner, ID.main)), false);
      assert.deepEqual(watcherRuns(s), []);

      const competing = s.cli(args, { env: {
        HERDR_APP_HOME: selfHome, AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "100", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10",
      } });
      assert.equal(competing.code, 0, competing.err);
      assert.match(competing.json().notes.join(" "), /another restart --due pass is already running/);
      assert.deepEqual(s.hcState().sent.map(row => row.to), ["t5"]);
    } finally {
      if (asked()) writeFileSync(handoffFile(owner, ID.main), "Foreground handoff.\n");
      else child.kill("SIGTERM");
      await result;
    }
    const finished = await result;
    assert.equal(finished.code, 0, finished.err);
    assert.equal(JSON.parse(finished.out).restarted.length, 1);
  });
}

test("restart --self R2 rejects non-whitespace controls on both reads", async (t) => {
  for (const [name, control] of [["NUL", "\0"], ["BEL", "\x07"]]) {
    for (const stage of ["source", "watcher"]) {
      await t.test(`${stage} ${name}`, async (t) => {
        const s = selfRestartScene(t);
        let entry;
        if (stage === "watcher") {
          assert.equal(s.self().code, 0);
          [entry] = savedRateQueue(s);
          selfRestartIdle(s);
        }
        writeFileSync(entry?.handoffFile ?? s.file, `# Handoff\nKeep${control} this.\n`);
        const result = entry ? await s.cliAsync(["restart", "--run-queued", entry.id]) : s.self();
        assert.equal(at(s.calls(), "kill", "t5"), -1, "the old pane must stay live");
        assert.equal(result.code, 1, result.err);
        assert.match(result.err, /non-whitespace control/);
        assert.deepEqual(s.calls().filter(c => c[0] === "run"), watcherRuns(s));
        if (entry) {
          assert.deepEqual(savedRateQueue(s), []);
          assert.match(handoffRecord(s).why, /non-whitespace control/);
        } else {
          assert.equal(existsSync(queueFileOf(s)), false);
        }
      });
    }
  }
});

test("restart --self R3 records interrupted delivery with the replacement identity", async (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.self().code, 0);
  const [queued] = savedRateQueue(s);
  selfRestartIdle(s);
  const release = join(s.root, "release-replacement-wait");
  saveRateState(s, { ...s.hcState(), pauseWaitReply: { terminal: "t101", release } });
  const [run] = watcherRuns(s);
  const watcher = startRecordedWatcher(s, run);
  const exited = new Promise((resolve, reject) => {
    watcher.once("exit", (_code, signal) => resolve(signal));
    watcher.once("error", reject);
  });
  let pending;
  try {
    await waitUntil("the watcher waiting on the replacement", () => existsSync(`${release}.ready`));
    [pending] = savedRateQueue(s);
    assert.ok(at(s.calls(), "kill", "t5") >= 0);
  } finally {
    watcher.kill("SIGKILL");
    assert.equal(await exited, "SIGKILL");
    writeFileSync(release, "");
  }
  const state = s.hcState();
  const replacement = state.terminals.find(p => p.address === "t101");
  saveRateState(s, { ...state, terminals: state.terminals.filter(p => p.address !== queued.watcher) });
  const sweep = s.cli(["restart", "--queued", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().queued, []);
  const failure = sweep.json().handoff_failures?.[0];
  assert.ok(failure, "the interrupted delivery must leave a failure record");
  assert.deepEqual([failure.kind, failure.terminal, failure.handoff],
    ["send", replacement.address, queued.handoffFile]);
  assert.match(failure.why, /interrupt/i);
  assert.deepEqual(pending.replacement,
    { terminal: replacement.address, created_ms: replacement.created_ms, delivery: "pending" });
  assert.deepEqual(s.hcState().sent ?? [], []);
});

test("restart --queued R4 drops a self restart whose watcher address was reused", (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.self().code, 0);
  const [queued] = savedRateQueue(s);
  const state = s.hcState();
  state.terminals.find(p => p.address === queued.watcher).created_ms += 1;
  saveRateState(s, state);
  const sweep = s.cli(["restart", "--queued", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().queued, []);
  assert.equal(sweep.json().handoff_failures[0].kind, "dropped");
  assert.equal(at(s.calls(), "kill", queued.watcher), -1);
});

test("restart --queued S4 reconciles a spawn interrupted before its reply", async (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.self().code, 0);
  const [queued] = savedRateQueue(s);
  selfRestartIdle(s);
  const release = join(s.root, "release-replacement-run");
  saveRateState(s, { ...s.hcState(), pauseRunReply: release });
  const [run] = watcherRuns(s);
  const watcher = startRecordedWatcher(s, run);
  const exited = new Promise((resolve, reject) => {
    watcher.once("exit", (_code, signal) => resolve(signal));
    watcher.once("error", reject);
  });
  let pending, replacement;
  try {
    await waitUntil("the unreplied replacement", () => existsSync(`${release}.ready`));
    replacement = s.hcState().terminals.find(pane => pane.address === "t101");
    assert.ok(replacement);
    [pending] = savedRateQueue(s);
    assert.equal(pending.replacement, undefined);
  } finally {
    watcher.kill("SIGKILL");
    assert.equal(await exited, "SIGKILL");
    writeFileSync(release, "");
  }
  const state = s.hcState();
  saveRateState(s, { ...state, terminals: state.terminals.filter(pane => pane.address !== queued.watcher) });
  const sweep = s.cli(["restart", "--queued", "--json"], { env: { AUTOMAGIK_HERDR_LOCK_STALE_MS: "100" } });
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().queued, []);
  const [failure] = sweep.json().handoff_failures;
  assert.deepEqual([failure.terminal, failure.handoff], [replacement.address, queued.handoffFile]);
  assert.ok(pending.launch.id && replacement.labels["herdr.restart-launch"] === pending.launch.id);
  assert.equal(s.hcState().terminals.some(pane => pane.address === replacement.address && pane.state === "live"), false);
  assert.equal(s.hcState().terminals.find(pane => pane.address === "t5").state, "live");
  assert.equal(foldRows(attachOf(s)).byBot.get(ID.main).terminal, "t5");
  assert.deepEqual(s.hcState().sent ?? [], []);
});

test("restart --queued T1 ends a recorded replacement left unattached by its watcher", (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.self().code, 0);
  const [queued] = savedRateQueue(s);
  const state = s.hcState();
  const replacement = term("t101", { bot: ID.main, cwd: s.project, created: 101 });
  const id = "interrupted-restart";
  replacement.labels["herdr.restart-launch"] = id;
  state.terminals = state.terminals.filter(pane => pane.address !== queued.watcher);
  state.terminals.push(replacement);
  state.failKill = replacement.address;
  saveRateState(s, state);
  // The watcher wrote both records before it died, leaving t5 attached.
  queued.launch = { id, at: Date.now(), delivery: "pending" };
  queued.replacement = { terminal: replacement.address, created_ms: replacement.created_ms, delivery: "pending" };
  writeWhole(queueFileOf(s), JSON.stringify([queued]));

  const retry = s.cli(["restart", "--queued", "--json"]);
  assert.equal(retry.code, 0, retry.err);
  assert.ok(at(s.calls(), "kill", replacement.address) >= 0, "the sweep must try to end the unattached pane");
  assert.deepEqual(savedRateQueue(s), [queued]);

  const ready = s.hcState();
  delete ready.failKill;
  saveRateState(s, ready);
  const sweep = s.cli(["restart", "--queued", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().queued, []);
  assert.deepEqual(savedRateQueue(s), []);
  const [failure] = sweep.json().handoff_failures;
  assert.deepEqual([failure.kind, failure.terminal], ["dropped", replacement.address]);
  assert.equal(s.hcState().terminals.some(pane => pane.address === replacement.address && pane.state === "live"), false);
  assert.equal(s.hcState().terminals.find(pane => pane.address === "t5").state, "live");
  assert.equal(foldRows(attachOf(s)).byBot.get(ID.main).terminal, "t5");
  assert.deepEqual(s.hcState().sent ?? [], []);
});

test("restart --queued U1 retires the predecessor after its watcher dies just after attachment moves", async (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.self().code, 0);
  const [queued] = savedRateQueue(s);
  selfRestartIdle(s);
  const release = join(s.root, "release-get");
  const ledger = attachFile(s.app);
  saveRateState(s, { ...s.hcState(), pauseGetAfterAttach: { release, ledger, terminal: "t5", replacement: "t101" } });
  const [run] = watcherRuns(s);
  const watcher = startRecordedWatcher(s, run);
  const exited = new Promise((resolve, reject) => {
    watcher.once("exit", (_code, signal) => resolve(signal));
    watcher.once("error", reject);
  });
  try {
    await waitUntil("the first get of the old pane after attachment moved", () => existsSync(`${release}.ready`));
    assert.equal(foldRows(attachOf(s)).byBot.get(ID.main).terminal, "t101");
    assert.ok(s.hcState().terminals.find(pane => pane.address === "t5" && pane.state === "live"));
  } finally {
    watcher.kill("SIGKILL");
    writeFileSync(release, "");
    assert.equal(await exited, "SIGKILL");
  }
  const state = s.hcState();
  state.terminals = state.terminals.filter(pane => pane.address !== queued.watcher);
  state.failKill = "t5";
  state.lockProbe = { path: `${ledger}.lock`, terminal: "t5" };
  saveRateState(s, state);
  const sweep = () => s.cli(["restart", "--queued", "--json"], { env: { AUTOMAGIK_HERDR_LOCK_STALE_MS: "100" } });
  const retry = sweep();
  assert.equal(retry.code, 0, retry.err);
  assert.equal(retry.json().queued[0]?.id, queued.id, "a failed retirement must keep the recovery claim");
  assert.ok(s.hcState().lockProbe.seen.some(check => check.call === "kill" && check.held));

  const ready = s.hcState();
  delete ready.failKill;
  saveRateState(s, ready);
  const done = sweep();
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(done.json().queued, []);
  assert.equal(done.json().handoff_failures[0].terminal, "t101");
  assert.deepEqual(s.hcState().terminals.filter(pane => pane.state === "live").map(pane => pane.address), ["t101"]);
  assert.equal(foldRows(attachOf(s)).byBot.get(ID.main).terminal, "t101");
  assert.deepEqual(s.hcState().sent ?? [], []);
});

test("restart --queued F-J1 preserves a rate-limit-held self handoff without a watcher", (t) => {
  const s = selfRestartScene(t, { status: "idle", runAs: "exit" });
  setScreen(s, "t5", rateDialog());
  const held = s.self();
  assert.equal(held.code, 1, held.err);
  assert.match(held.err, /The queued restart was kept/);
  const [entry] = savedRateQueue(s);
  assert.equal(entry.selfHandoff, true);
  assert.equal(entry.watcher, null);
  assert.equal(entry.watcherStartedAt, undefined);
  const [attention] = openItems(s);
  assert.ok(attention);
  assert.equal(entry.episode, attention.id);

  const sweep = s.cli(["restart", "--queued", "--json"], { env: { AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "1" } });
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().queued.map(row => row.id), [entry.id]);
  assert.deepEqual(savedRateQueue(s), [entry]);
  assert.deepEqual(sweep.json().handoff_failures ?? [], []);
  assert.deepEqual(openItems(s), [attention]);
  assert.equal(at(s.calls(), "kill", "t5"), -1);
});

for (const started of [true, false]) {
  test(`restart --queued U2 ${started ? "finds" : "drops"} the watcher after Ctrl-C interrupts registration`, async (t) => {
    const s = selfRestartScene(t);
    const release = join(s.root, "release-watcher-reply");
    saveRateState(s, { ...s.hcState(), pauseRunReply: release, ...(started ? {} : { runAs: "exit" }) });
    const { child, result } = s.startCli(["restart", "--self", "--handoff", s.file], {
      env: { HC_TERMINAL_ID: "t5" },
    });
    let pending, watcher, interrupted;
    try {
      await waitUntil("the watcher reply barrier or CLI exit", () => existsSync(`${release}.ready`) || child.exitCode !== null);
      assert.ok(existsSync(`${release}.ready`), "the watcher reply must wait for release");
      assert.equal(child.exitCode, null);
      watcher = s.hcState().terminals.find(pane => pane.labels?.["herdr.queued-restart"] === ID.main);
      assert.ok(watcher);
      [pending] = savedRateQueue(s);
      assert.equal(pending.watcher, null);
      assert.ok(pending.invocation);
    } finally {
      child.kill("SIGINT");
      // Wait for SIGINT to take effect before allowing the fake to reply.
      interrupted = await result;
      writeFileSync(release, "");
    }
    assert.equal(interrupted.signal, "SIGINT", interrupted.err);
    const sweep = (timeout) => s.cli(["restart", "--queued", "--json"], { env: {
      AUTOMAGIK_HERDR_LOCK_STALE_MS: "100",
      ...(timeout ? { AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: timeout } : {}),
    } });
    const first = sweep();
    assert.equal(first.code, 0, first.err);
    if (started) {
      assert.equal(first.json().queued[0]?.watcher, watcher.address);
      assert.equal(savedRateQueue(s)[0].watcherCreatedMs, watcher.created_ms);
    } else {
      assert.equal(first.json().queued[0]?.id, pending.id, "keep a launch that can still reply");
      const expired = sweep("1");
      assert.equal(expired.code, 0, expired.err);
      assert.deepEqual(expired.json().queued, []);
      assert.equal(expired.json().handoff_failures[0].kind, "dropped");
      assert.equal(expired.json().handoff_failures[0].handoff, pending.handoffFile);
    }
    assert.equal(watcherRuns(s).length, 1);
    assert.equal(s.hcState().terminals.find(pane => pane.address === "t5").state, "live");
  });
}

test("restart --self S5 requires an affirmative wait status before delivering", async (t) => {
  const s = selfRestartScene(t);
  assert.equal(s.self().code, 0);
  const [entry] = savedRateQueue(s);
  selfRestartIdle(s);
  saveRateState(s, { ...s.hcState(), waitReply: {
    terminal: "t101", ended: false, reason: "unknown", status: "working",
  } });
  const fired = await s.cliAsync(["restart", "--run-queued", entry.id, "--json"]);
  assert.equal(fired.code, 1, fired.err);
  assert.match(JSON.parse(fired.out).warning, /readiness was not confirmed/);
  assert.deepEqual(s.hcState().sent ?? [], []);
  assert.equal(handoffRecord(s).kind, "send");
});

test("restart --self R5 refuses delivery after a failed wait or replacement address reuse", async (t) => {
  for (const [name, patch, why] of [
    ["wait error", { fail: ["wait"] }, /wait/],
    ["wait timeout", { waitReply: { terminal: "t101", ended: false, reason: "timeout", status: "working" } }, /wait.*timeout/],
    ["empty wait reply", { waitReply: {} }, /readiness was not confirmed/],
    ["reused replacement", { afterKill: { terminal: "t101", patch: { created_ms: 2 } } }, /identify/],
  ]) {
    await t.test(name, async (t) => {
      const s = selfRestartScene(t);
      assert.equal(s.self().code, 0);
      const [entry] = savedRateQueue(s);
      selfRestartIdle(s);
      saveRateState(s, { ...s.hcState(), ...patch });
      const fired = await s.cliAsync(["restart", "--run-queued", entry.id, "--json"]);
      assert.deepEqual(s.hcState().sent ?? [], [], "nothing may type into the replacement");
      assert.equal(fired.code, 1, fired.err);
      assert.match(JSON.parse(fired.out).warning, why);
      assert.equal(handoffRecord(s).kind, "send");
      assert.deepEqual(savedRateQueue(s), []);
    });
  }
});

test("restart --self R6 gives unproxied DSH its briefing and handoff in one launch prompt", async (t) => {
  const s = selfRestartScene(t, { paneArgv: ["dsh-tui"] });
  const roster = s.bots();
  roster.bots[0].agent = "dsh-tui";
  s.seed(roster);
  exe(join(s.root, "bin/dsh-tui"), "#!/bin/sh\nexit 0\n");
  const queued = s.self();
  assert.equal(queued.code, 0, queued.err);
  const [entry] = savedRateQueue(s);
  selfRestartIdle(s);
  const fired = await s.cliAsync(["restart", "--run-queued", entry.id, "--json"]);
  assert.equal(fired.code, 0, fired.err);
  const run = s.calls().find(c => c[0] === "run" && !c.includes("--run-queued"));
  assert.ok(!run.some(word => word.endsWith("/hcPane.mjs")), "the replacement is unproxied");
  const [program, separator, prompt, ...rest] = agentWords(run);
  assert.deepEqual([program, separator, rest], ["dsh-tui", "--", []]);
  assert.match(prompt, /^Genie - <herdr-bot>/);
  assert.ok(prompt.endsWith(deliveredHandoff(readFileSync(s.file, "utf8"))));
  assert.deepEqual(s.hcState().sent ?? [], []);
  assert.equal(at(s.calls(), "wait", JSON.parse(fired.out).terminal), -1);
  assert.deepEqual(savedRateQueue(s), []);
});

test("restart --queued records a lost self watcher after reboot and tells the new main pane", (t) => {
  const s = selfRestartScene(t);
  const r = s.self();
  assert.equal(r.code, 0, r.err);
  const [queued] = savedRateQueue(s);
  const state = s.hcState();
  state.terminals = [term("t9", { bot: ID.main, cwd: s.project, created: 9 })];
  writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
  attachSeat(s, "Genie", "t9");

  const sweep = s.cli(["restart", "--queued", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().queued, []);
  const [failure] = sweep.json().handoff_failures;
  assert.deepEqual([failure.kind, failure.terminal, failure.handoff], ["dropped", "t5", queued.handoffFile]);
  assert.deepEqual(failure.notified, { sent: "t9", unsent: null });
  assert.deepEqual(s.hcState().sent, [{ to: "t9", text: failure.report }]);
  assert.deepEqual(savedRateQueue(s), []);
  assert.equal(s.cli(["restart", "--queued"]).code, 0);
  assert.equal(s.hcState().sent.length, 1);
});

test("#1556 ls and show report context_tokens from the newest assistant message", (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  seatTranscript(s, SID, [
    assistantUsage(100, 900, 50),
    assistantUsage(1000, 4000, 500),
    "not a transcript line",
  ]);
  const main = s.cli(["ls", "--json"]).json().projects[0].bots.find((b) => b.id === ID.main);
  assert.equal(main.context_tokens, 5500);
  assert.equal(main.restartAt, 250_000, "a main bot's default threshold is reported");
  assert.equal(main.pinnedRestartAt, null);
  const show = s.cli(["show", "Genie", "--json"]).json();
  assert.equal(show.context_tokens, 5500);
  assert.match(s.cli(["show", "Genie"]).out, /context +5500 tokens/);
  assert.match(s.cli(["show", "Genie"]).out, /restartAt +250000 tokens \(default\)/);
  // A member with no threshold reports none and no context (it is not a running Claude seat).
  const captain = s.cli(["show", "Captain", "--json"]).json();
  assert.equal(captain.restartAt, null);
  assert.equal(captain.context_tokens, null);
});

test("#1556 edit --restart-at sets a seat's threshold and --no-restart-at clears it", (t) => {
  const s = scene(t);
  s.seed(team());
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000", "--json"]).code, 0);
  assert.equal(s.bots().bots[0].restartAt, 1000);
  assert.equal(s.cli(["show", "Genie", "--json"]).json().restartAt, 1000);
  assert.equal(s.cli(["edit", "Genie", "--no-restart-at"]).code, 0);
  // #2541: on a main bot --no-restart-at clears its own, as before: it takes its default and
  // stores no noRestartAt.
  assert.deepEqual([s.bots().bots[0].restartAt, s.bots().bots[0].noRestartAt], [undefined, undefined]);
  assert.equal(s.cli(["show", "Genie", "--json"]).json().restartAt, 250_000);
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "default"]).code, 0);
  assert.equal(s.bots().bots[0].restartAt, undefined);
  assert.equal(s.cli(["edit", "Dev", "--restart-at", "500"]).code, 0, "a member may take a threshold");
  assert.equal(s.bots().bots[2].restartAt, 500);
  for (const bad of ["0", "-5", "1.5", "1e3"]) {
    const flag = bad.startsWith("-") ? `--restart-at=${bad}` : "--restart-at";
    const r = bad.startsWith("-") ? s.cli(["edit", "Genie", flag]) : s.cli(["edit", "Genie", flag, bad]);
    assert.equal(r.code, 2, bad);
    assert.match(r.err, /restart-at is a positive whole number/, bad);
  }
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000", "--no-restart-at"]).code, 2);
});

// ---- #2541: a member's default threshold by its model ----

test("#2541 show --json reports a member's threshold by its model and where it comes from", (t) => {
  const s = scene(t);
  s.seed(team());
  const shown = (name) => {
    const r = s.cli(["show", name, "--json"]);
    assert.equal(r.code, 0, r.err);
    const j = r.json();
    return [j.restartAt, j.restartAtSource, j.pinnedRestartAt];
  };
  assert.deepEqual(shown("Genie"), [250_000, "default", null], "a main bot's default stays");
  assert.deepEqual(shown("Dev"), [null, null, null], "a member on no model has none");
  const rows = [["claude-opus-5-5", 160_000], ["claude-sonnet-5-5", 210_000]];
  for (const [model, tokens] of rows) {
    assert.equal(s.cli(["edit", "Dev", "--model", model]).code, 0, model);
    assert.deepEqual(shown("Dev"), [tokens, "model", null], model);
  }
  assert.match(s.cli(["show", "Dev"]).out, /restartAt +210000 tokens \(default for claude-sonnet-5-5\)/);
  assert.equal(s.cli(["edit", "Genie", "--model", "claude-opus-5-5"]).code, 0);
  assert.deepEqual(shown("Genie"), [250_000, "default", null], "a main bot keeps 250000 on any model");
  // Its own threshold wins, --no-restart-at gives none, --restart-at default goes back.
  assert.equal(s.cli(["edit", "Dev", "--restart-at", "90000"]).code, 0);
  assert.deepEqual(shown("Dev"), [90_000, "pinned", 90_000]);
  assert.match(s.cli(["show", "Dev"]).out, /restartAt +90000 tokens\n/);
  assert.equal(s.cli(["edit", "Dev", "--no-restart-at"]).code, 0);
  // Stored as noRestartAt, never restartAt: false (an older am refuses that for the whole roster).
  assert.deepEqual([s.bots().bots[2].restartAt, s.bots().bots[2].noRestartAt], [undefined, true]);
  assert.deepEqual(shown("Dev"), [null, "pinned", false]);
  assert.match(s.cli(["show", "Dev"]).out, /restartAt +- \(none: --no-restart-at\)/);
  assert.equal(s.cli(["edit", "Dev", "--restart-at", "default"]).code, 0);
  assert.deepEqual([s.bots().bots[2].restartAt, s.bots().bots[2].noRestartAt], [undefined, undefined]);
  assert.deepEqual(shown("Dev"), [210_000, "model", null]);
  // Any other model: none, as before.
  assert.equal(s.cli(["edit", "Dev", "--model", "claude-haiku-5-5"]).code, 0);
  assert.deepEqual(shown("Dev"), [null, null, null]);
  const ls = s.cli(["ls", "--json"]).json().projects[0].bots.find((b) => b.id === ID.dev);
  assert.deepEqual([ls.restartAt, ls.restartAtSource], [null, null]);
});

test("#2541 am main drops a promoted member's --no-restart-at; demoted, it takes its model's default", (t) => {
  const s = scene(t);
  s.seed(team());
  const stored = (id) => {
    const b = s.bots().bots.find((row) => row.id === id);
    return [b.kind, b.restartAt, b.noRestartAt];
  };
  const shown = (name) => {
    const j = s.cli(["show", name, "--json"]).json();
    return [j.restartAt, j.restartAtSource, j.pinnedRestartAt];
  };
  assert.equal(s.cli(["edit", "Dev", "--model", "claude-sonnet-5-5"]).code, 0);
  assert.equal(s.cli(["edit", "Dev", "--no-restart-at"]).code, 0);
  assert.deepEqual(stored(ID.dev), ["member", undefined, true]);
  let r = s.cli(["main", "Dev"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(stored(ID.dev), ["main", undefined, undefined], "the promoted main bot holds no noRestartAt");
  assert.deepEqual(shown("Dev"), [250_000, "default", null]);
  r = s.cli(["main", "Genie"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(stored(ID.dev), ["member", undefined, undefined], "no stale opt-out comes back");
  assert.deepEqual(shown("Dev"), [210_000, "model", null], "demoted, it takes its model's default");
});

test("#2541 restart --due takes a member's threshold from the model its pane runs; --no-restart-at opts out", (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "999999999"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(10)]);
  const state = s.hcState();
  const sid = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  state.terminals.push({ ...term("t6", { bot: ID.cap, cwd: s.project, argv: ["claude", "--model", "claude-opus-5-5"] }),
    labels: { bot: ID.cap, "agent.session": sid } });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  attachSeat(s, "Captain", "t6");
  const due = () => {
    const dry = s.cli(["restart", "--due", "--dry-run", "--json"]);
    assert.equal(dry.code, 0, dry.err);
    return dry.json().due.map((r) => [r.name, r.context_tokens, r.restart_at]);
  };
  seatTranscript(s, sid, [assistantUsage(150_000)]);
  assert.deepEqual(due(), [], "under claude-opus-5-5's 160000");
  seatTranscript(s, sid, [assistantUsage(170_000)]);
  assert.deepEqual(due(), [["Captain", 170_000, 160_000]], "the pane's model, with no pin of its own");
  const show = s.cli(["show", "Captain", "--json"]).json();
  assert.deepEqual([show.model, show.restartAt, show.restartAtSource], ["claude-opus-5-5", 160_000, "model"]);
  assert.equal(s.cli(["edit", "Captain", "--no-restart-at"]).code, 0);
  assert.deepEqual(due(), [], "its own --no-restart-at wins");
  assert.equal(s.cli(["edit", "Captain", "--restart-at", "100000"]).code, 0);
  assert.deepEqual(due(), [["Captain", 170_000, 100_000]], "its own --restart-at wins");
});

test("#1556 restart --due --dry-run names only the seats over their threshold and touches nothing", (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(1200)]);
  // Captain runs too, with plenty of context and no threshold of its own: not due.
  const state = s.hcState();
  state.terminals.push({ ...term("t6", { bot: ID.cap, cwd: s.project }), labels: { bot: ID.cap, "agent.session": "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d" } });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  attachSeat(s, "Captain", "t6");
  seatTranscript(s, "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", [assistantUsage(900_000)]);
  const before = s.calls().length;
  const dry = s.cli(["restart", "--due", "--dry-run", "--json"]);
  assert.equal(dry.code, 0, dry.err);
  assert.deepEqual(dry.json().due.map((r) => [r.name, r.context_tokens, r.restart_at]), [["Genie", 1200, 1000]]);
  // Only reads (hc get/ls/server): nothing is sent, started, ended or relabelled.
  const changed = s.calls().slice(before).filter((c) => ["send", "run", "kill", "keys", "label", "put", "rm"].includes(c[0]));
  assert.deepEqual(changed, [], "the dry run touches no pane");
  assert.equal(existsSync(handoffFile(s, ID.main)), false, "no handoff directory is created");
  const text = s.cli(["restart", "--due", "--dry-run"]);
  assert.match(text.out, /Genie/);
  assert.doesNotMatch(text.out, /Captain/);
});

test("#1556 restart --due asks an idle seat for its handoff and restarts it fresh from the file", async (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const running = s.cliAsync(["restart", "--due", "--json"], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10" } });
  await waitUntil("the handoff request", () => s.calls().some((c) => c[0] === "send" && c[1] === "t5"));
  const asked = s.calls().find((c) => c[0] === "send" && c[1] === "t5")[2];
  assert.match(asked, /Write your handoff to .*automagik-herdr\/handoff\/[a-f0-9]{64}\/b-aaaaaaaaaa\.md/);
  assert.match(asked, /what is in flight, what waits on whom/);
  assert.match(asked, /end your turn/);
  const path = handoffFile(s, ID.main);
  writeFileSync(path, "In flight: the wave C change.\nWaits on: Reviewer.\nNext: 1. gate 2. commit 3. report.\n");
  const r = await running;
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).restarted[0].name, "Genie");
  const calls = s.calls();
  const replacement = calls.find((c) => c[0] === "run" && !c.includes("--run-queued"));
  assert.ok(replacement, "the seat was restarted");
  const words = plain(agentWords(replacement));
  assert.equal(words.some((w) => ["--resume", "--continue"].includes(w)), false, "a fresh conversation, not a resume");
  assert.ok(replacement.includes("--label") || replacement.includes(`bot=${ID.main}`));
  assert.equal(at(calls, "kill", "t5") > calls.indexOf(replacement), true, "the old pane ended only after the new one");
  // The new conversation's first message is the handoff file.
  const first = calls.filter((c) => c[0] === "send" && c[1] === "t100");
  assert.equal(first.length, 1);
  assert.match(first[0].at(-1), /In flight: the wave C change/);
  assert.equal(existsSync(path), true, "the handoff file is kept");
});

test("#1556 a seat that never writes its handoff is still running and the pass reports it", async (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const r = s.cli(["restart", "--due"], { env: { AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "120", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10" } });
  assert.equal(r.code, 1);
  assert.match(r.out, /Genie: not restarted: .*didn't write .*b-aaaaaaaaaa\.md/);
  assert.match(r.err, /Genie: not restarted/);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t5").state, "live", "the seat kept running");
  assert.equal(s.calls().some((c) => c[0] === "run" || c[0] === "kill"), false, "nothing was started or ended");
});

test("#1556 a handoff that can't be written refuses before asking: no message, no restart", (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(join(s.app, "automagik-herdr", "handoff"), "not a folder");
  const r = s.cli(["restart", "--due"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /not restarted: .*can't be written/);
  assert.equal(s.calls().some((c) => c[0] === "send"), false, "the seat was never asked");
  assert.equal(s.hcState().terminals.find((x) => x.address === "t5").state, "live");
});

test("#1556 a due seat with a helper restarts with its helper under the new pane, from the handoff", async (t) => {
  const { s } = treeScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const running = s.cliAsync(["restart", "--due", "--json"], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10" } });
  await waitUntil("the handoff request", () => s.calls().some((c) => c[0] === "send" && c[1] === "t5"));
  writeFileSync(handoffFile(s, ID.main), "Helper handoff: fix-213 is in flight.\nNext: 1. merge 2. test 3. report.\n");
  const r = await running;
  assert.equal(r.code, 0, r.err);
  const calls = s.calls();
  assert.ok(calls.some((c) => c[0] === "run" && c.includes("fix-213-dev")), "the worker ran again");
  assert.ok(calls.some((c) => c[0] === "run" && c.includes("rev-1")), "the template helper ran again");
  const replacement = s.hcState().terminals.find((x) => x.address !== "t5" && x.state === "live" && x.labels?.bot === ID.main);
  assert.ok(replacement, "the bot's new pane runs");
  assert.ok(calls.some((c) => c[0] === "send" && c[1] === replacement.address && /Helper handoff/.test(c.at(-1))),
    "the handoff is the new conversation's first message");
  assert.equal(s.hcState().terminals.some((x) => x.address === "t5"), false);
});

test("#1509 restart --due checks every helper before replacing a queued watcher", (t) => {
  const { s, env, codex } = managedTree(t, ["codex"], "working");
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const previous = s.cli(["restart", "Genie", "--tree", "--json"], { env });
  assert.equal(previous.code, 0, previous.err);
  assert.equal(previous.json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const before = readFileSync(file, "utf8");
  writeFileSync(join(dirname(codex.dir), "paused"), "");
  const at = s.calls().length;
  const due = s.cli(["restart", "--due", "--json"], { env });
  assert.match(due.json().failed[0].error, /\(login-paused\)/);
  assert.deepEqual(due.json().queued, []);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(s.calls().slice(at).filter((c) => ["run", "kill", "send"].includes(c[0])), []);
});

for (const paused of ["seat", "helper"]) {
  test(`#1509 restart --due refuses a paused ${paused} before asking for a handoff`, (t) => {
    const { s, env, claude, codex } = managedTree(t);
    attachSeat(s, "Genie", "t5");
    assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
    seatTranscript(s, SID, [assistantUsage(5000)]);
    const dir = paused === "seat" ? claude.dir : codex.dir;
    writeFileSync(join(dirname(dir), "paused"), "");

    const due = s.cli(["restart", "--due", "--json"], { env: {
      ...env, AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "120", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10",
    } });
    assert.equal(due.code, 1, due.err);
    assert.match(due.json().failed[0].error, /\(login-paused\)/);
    assert.deepEqual(due.json().queued, []);
    assert.deepEqual(s.calls().filter((c) => ["send", "run", "kill"].includes(c[0])), []);
    assert.equal(existsSync(join(s.app, "automagik-herdr/login-sequence")), false);
  });
}

test("#1509 a due watcher rechecks logins before asking for a handoff", (t) => {
  const { s, env, codex } = managedTree(t, ["codex"], "working");
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const due = s.cli(["restart", "--due", "--json"], { env });
  assert.equal(due.code, 0, due.err);
  assert.equal(due.json().queued.length, 1);
  const [entry] = JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8"));
  writeFileSync(join(dirname(codex.dir), "paused"), "");
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === "t5").status.state = "idle";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const before = s.calls().length;
  const watcher = s.cli(["restart", ID.main, "--run-queued", entry.id], { env: {
    ...env, AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "120", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10",
  } });
  assert.equal(watcher.code, 2, watcher.err);
  assert.match(watcher.err, /\(login-paused\)/);
  assert.equal(s.calls().slice(before).some((c) => c[0] === "send" && c[2]?.includes("Write your handoff to")), false);
  assert.equal(s.hcState().terminals.find((pane) => pane.address === "t5").state, "live");
});

test("#1556 a working seat is queued with a handoff and restarts from it at its next idle", async (t) => {
  const s = restartScene(t, { status: "working" });
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const due = s.cli(["restart", "--due", "--json"]);
  assert.equal(due.code, 0, due.err);
  assert.equal(due.json().restarted.length, 0);
  assert.equal(due.json().queued[0].name, "Genie");
  const queued = s.cli(["restart", "--queued", "--json"]).json().queued;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].reason, "due");
  assert.equal(queued[0].options.handoff, true);
  assert.equal(queued[0].options.fresh, true);
  assert.equal(queued[0].options.tree, true);
  const entry = JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8"))[0];
  const state = s.hcState();
  state.idleOnWait = "t5";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const watcher = s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10", AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" } });
  await waitUntil("the watcher's handoff request", () => s.calls().some((c) => c[0] === "send" && c[1] === "t5"));
  const path = handoffFile(s, ID.main);
  writeFileSync(path, "Queued handoff: the reviewer waits.\nNext: 1. read 2. test 3. report.\n");
  const w = await watcher;
  assert.equal(w.code, 0, `${w.err}${w.out}`);
  const calls = s.calls();
  assert.ok(calls.some((c) => c[0] === "run" && !c.includes("--run-queued")), "the replacement started");
  const replacement = s.hcState().terminals.find((x) => x.address !== "t5" && x.state === "live" && x.labels?.bot === ID.main);
  assert.ok(replacement, "the replacement runs as the bot");
  assert.ok(calls.some((c) => c[0] === "send" && c[1] === replacement.address && /Queued handoff/.test(c.at(-1))),
    "the handoff is the new conversation's first message");
  assert.deepEqual(JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8")), []);
});

test("#1556 a queued seat that never writes its handoff is left running and the watcher reports it", async (t) => {
  const s = restartScene(t, { status: "working" });
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  assert.equal(s.cli(["restart", "--due", "--json"]).json().queued.length, 1);
  const entry = JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8"))[0];
  const state = s.hcState();
  state.idleOnWait = "t5";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const w = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "120", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10", AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" } });
  assert.equal(w.code, 1);
  assert.match(w.err, /didn't write .*b-aaaaaaaaaa\.md/);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t5").state, "live");
  assert.equal(s.calls().some((c) => c[0] === "kill" || (c[0] === "run" && !c.includes("--run-queued"))), false,
    "the seat was not restarted (its queue watcher's own run is the only run)");
  assert.deepEqual(JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8")), []);
});

test("#1556 a detached watcher's handoff timeout is recorded and the lead is told", async (t) => {
  const capSession = "5e4f4a3b-8c2d-4e6f-9a8b-7c6d5e4f3a2b";
  const s = restartScene(t);
  const captain = term("t6", { bot: ID.cap, cwd: s.project, status: "working" });
  captain.labels = { ...captain.labels, "agent.session": capSession };
  const initial = s.hcState();
  initial.terminals.push(captain);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(initial));
  attachSeat(s, "Genie", "t5");
  attachSeat(s, "Captain", "t6");
  assert.equal(s.cli(["edit", "Captain", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, capSession, [assistantUsage(5000)]);
  const due = s.cli(["restart", "--due", "--json"]);
  assert.equal(due.code, 0, due.err);
  assert.equal(due.json().queued.length, 1, due.out);
  // The fake hc does not spawn the watcher: take the launch the queue recorded and start it
  // detached, as hc would, so the ask -> timeout path runs end to end.
  const run = s.calls().find((c) => c[0] === "run" && c.includes("--run-queued"));
  assert.ok(run, "the pass started a detached watcher");
  const state = s.hcState();
  state.idleOnWait = "t6";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  startRecordedWatcher(s, run, { AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "120", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10",
    AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" });
  const record = join(s.app, "automagik-herdr/handoff-failures.json");
  const queue = join(s.app, "automagik-herdr/queued-restarts.json");
  await waitUntil("the detached watcher's failure record", () => existsSync(record)
    && JSON.parse(readFileSync(queue, "utf8")).length === 0, 20_000);
  const failure = JSON.parse(readFileSync(record, "utf8")).failures[0];
  assert.equal(failure.botId, ID.cap);
  assert.equal(failure.botName, "Captain");
  assert.equal(failure.kind, "timeout");
  assert.match(failure.why, /didn't write .*b-.*\.md/);
  assert.equal(failure.handoff, handoffFile(s, ID.cap));
  assert.equal(failure.notified?.sent, "t5", "the project's main bot was told");
  assert.ok(s.hcState().sent.some((m) => m.to === "t5" && /Captain.*handoff restart failed/.test(m.text)),
    JSON.stringify(s.hcState().sent));
  // The existing reader shows it after the watcher's --rm pane is gone.
  const listed = s.cli(["restart", "--queued"]);
  assert.match(listed.out, /Captain.*handoff restart timeout/);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t6").state, "live", "the seat kept running");
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "nothing restarted it");
  assert.equal(s.calls().some((c) => c[0] === "kill"), false, "nothing was ended");
});

/** Captain (t6) over its handoff threshold, Genie (the main bot) live in t5. */
function captainDueScene(t, { status = "working" } = {}) {
  const capSession = "5e4f4a3b-8c2d-4e6f-9a8b-7c6d5e4f3a2b";
  const s = restartScene(t);
  const captain = term("t6", { bot: ID.cap, cwd: s.project, status });
  captain.labels = { ...captain.labels, "agent.session": capSession };
  const initial = s.hcState();
  initial.terminals.push(captain);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(initial));
  attachSeat(s, "Genie", "t5");
  attachSeat(s, "Captain", "t6");
  assert.equal(s.cli(["edit", "Captain", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, capSession, [assistantUsage(5000)]);
  return s;
}

/** Queues Captain's handoff restart through --due and returns the queue entry. */
function queueCaptainDue(s) {
  const due = s.cli(["restart", "--due", "--json"]);
  assert.equal(due.code, 0, due.err);
  assert.equal(due.json().queued.length, 1, due.out);
  return JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8"))[0];
}

const handoffRecord = (s) => JSON.parse(readFileSync(join(s.app, "automagik-herdr/handoff-failures.json"), "utf8")).failures[0];

/** Waits for a detached watcher to give up, then returns the record. On a silent drop the
 * failure names both missing signals (the row and the main-bot message) instead of a bare timeout. */
async function waitForDroppedHandoff(s) {
  const record = join(s.app, "automagik-herdr/handoff-failures.json");
  const queue = join(s.app, "automagik-herdr/queued-restarts.json");
  try {
    await waitUntil("the dropped handoff's record", () => existsSync(record)
      && JSON.parse(readFileSync(queue, "utf8")).length === 0, 20_000);
  } catch (e) {
    const told = s.hcState().sent?.some((m) => m.to === "t5" && /handoff restart failed/.test(m.text));
    assert.fail(`${e.message}; record written: ${existsSync(record)}; lead told: ${Boolean(told)}`);
  }
  return record;
}

test("#1556 a queued handoff whose pane is gone before the restart is recorded and the lead is told", async (t) => {
  const s = captainDueScene(t);
  const entry = queueCaptainDue(s);
  const run = s.calls().find((c) => c[0] === "run" && c.includes("--run-queued"));
  assert.ok(run, "the pass started a detached watcher");
  // The agent exits before the watcher ever sees it idle: hc no longer knows the terminal.
  const state = s.hcState();
  state.terminals = state.terminals.filter((x) => x.address !== "t6");
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  startRecordedWatcher(s, run, { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" });
  const record = await waitForDroppedHandoff(s);
  assert.equal(statSync(record).mode & 0o777, 0o600, "the record stays 0600");
  const failure = handoffRecord(s);
  const why = "Captain: its pane t6 is gone before the queued handoff restart, so it was dropped and not restarted.";
  const { at, ...row } = failure;
  assert.ok(Number.isFinite(Date.parse(at)), at);
  assert.deepEqual(row, { kind: "dropped", botId: ID.cap, botName: "Captain", project: s.project,
    terminal: "t6", handoff: handoffFile(s, ID.cap), why,
    report: "Captain: a handoff restart failed (dropped): its pane t6 is gone before the queued handoff restart, so it was dropped and not restarted.",
    notified: { sent: "t5", unsent: null } });
  assert.ok(s.hcState().sent.some((m) => m.to === "t5" && /Captain.*handoff restart failed \(dropped\).*pane t6 is gone/.test(m.text)),
    JSON.stringify(s.hcState().sent));
  // The existing reader answers after the watcher's --rm pane is gone.
  assert.match(s.cli(["restart", "--queued"]).out, /Captain \(b-bbbbbbbbbb\): handoff restart dropped at .*: Captain: its pane t6 is gone/);
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "nothing was restarted");
  assert.equal(s.calls().some((c) => c[0] === "kill"), false, "nothing was ended");
});

test("#1556 a queued handoff whose pane was reused before the restart is recorded and the lead is told", async (t) => {
  const s = captainDueScene(t);
  const entry = queueCaptainDue(s);
  const run = s.calls().find((c) => c[0] === "run" && c.includes("--run-queued"));
  assert.ok(run, "the pass started a detached watcher");
  // Another pane now answers t6: the same address, a different created_ms.
  const state = s.hcState();
  state.terminals.find((x) => x.address === "t6").created_ms = entry.created_ms + 1;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  startRecordedWatcher(s, run, { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" });
  const record = await waitForDroppedHandoff(s);
  const failure = handoffRecord(s);
  const why = `Captain: its pane t6 was reused (created_ms ${entry.created_ms} -> ${entry.created_ms + 1}) before the queued handoff restart, so it was dropped and not restarted.`;
  const { at, ...row } = failure;
  assert.ok(Number.isFinite(Date.parse(at)), at);
  assert.deepEqual(row, { kind: "dropped", botId: ID.cap, botName: "Captain", project: s.project,
    terminal: "t6", handoff: handoffFile(s, ID.cap), why,
    report: `Captain: a handoff restart failed (dropped): its pane t6 was reused (created_ms ${entry.created_ms} -> ${entry.created_ms + 1}) before the queued handoff restart, so it was dropped and not restarted.`,
    notified: { sent: "t5", unsent: null } });
  assert.ok(s.hcState().sent.some((m) => m.to === "t5" && /Captain.*handoff restart failed \(dropped\).*reused/.test(m.text)),
    JSON.stringify(s.hcState().sent));
  assert.match(s.cli(["restart", "--queued"]).out, /handoff restart dropped at .*: Captain: its pane t6 was reused/);
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "nothing was restarted");
});

test("#1556 the direct pass records a pane that ends before the ask", (t) => {
  const s = captainDueScene(t, { status: "idle" });
  // The pass measures the seat live, then hc answers finished at paneNow (the pane's next look).
  const state = s.hcState();
  state.terminals.find((x) => x.address === "t6").exitAfterGets = 1;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["restart", "--due", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().failed, [], "a seat already gone is not a pass failure");
  const failure = handoffRecord(s);
  assert.match(r.err, /Captain: not running in t6 any more; nothing was asked or restarted/);
  assert.equal(s.calls().some((c) => c[0] === "send" && c[1] === "t6"), false, "the seat was never asked");
  assert.equal(s.calls().some((c) => c[0] === "run" || c[0] === "kill"), false, "nothing was started or ended");
  const why = "not running in t6 any more; nothing was asked or restarted.";
  const { at, ...row } = failure;
  assert.ok(Number.isFinite(Date.parse(at)), at);
  assert.deepEqual(row, { kind: "dropped", botId: ID.cap, botName: "Captain", project: s.project,
    terminal: "t6", handoff: handoffFile(s, ID.cap), why,
    report: "Captain: a handoff restart failed (dropped): not running in t6 any more; nothing was asked or restarted.",
    notified: null }, "a foreground pass reports to the person, not the lead");
});

test("#1556 the direct pass records a pane that ends after the handoff", (t) => {
  const s = captainDueScene(t, { status: "idle" });
  const path = handoffFile(s, ID.cap);
  const state = s.hcState();
  // The seat writes the handoff, takes another turn, and ends as the continuation is queued.
  state.onSendWrite = { terminal: "t6", path, text: "Racing handoff: the pane ends after the ask.\n" };
  state.onRead = { terminal: "t6", afterSend: true, nth: 1, status: "working" };
  state.finishOnQueueRun = "t6";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["restart", "--due", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().failed, [], "a seat already gone is not a pass failure");
  const failure = handoffRecord(s);
  assert.match(r.err, /Captain: its pane ended \(finished\) after the handoff was written/);
  const why = "its pane ended (finished) after the handoff was written, so it was not queued for a handoff restart.";
  const { at, ...row } = failure;
  assert.ok(Number.isFinite(Date.parse(at)), at);
  assert.deepEqual(row, { kind: "dropped", botId: ID.cap, botName: "Captain", project: s.project,
    terminal: "t6", handoff: path, why,
    report: "Captain: a handoff restart failed (dropped): its pane ended (finished) after the handoff was written, so it was not queued for a handoff restart.",
    notified: null });
  assert.equal(readFileSync(path, "utf8"), "Racing handoff: the pane ends after the ask.\n", "the handoff is kept for a person");
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "nothing was restarted");
});

test("#1556 a failed first-message send is a recorded warning, not a failed restart", async (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const state = s.hcState();
  state.failSend = ["t100"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const running = s.cliAsync(["restart", "--due", "--json"], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10" } });
  await waitUntil("the handoff request", () => s.calls().some((c) => c[0] === "send" && c[1] === "t5"));
  writeFileSync(handoffFile(s, ID.main), "Send-failure handoff: the file stays for a person.\n");
  const r = await running;
  assert.equal(r.code, 0, "the restart itself succeeded");
  const restarted = JSON.parse(r.out).restarted[0];
  assert.match(restarted.warning, /wasn't sent to t100/);
  const failure = JSON.parse(readFileSync(join(s.app, "automagik-herdr/handoff-failures.json"), "utf8")).failures[0];
  assert.equal(failure.botId, ID.main);
  assert.equal(failure.kind, "send");
  assert.match(failure.why, /wasn't sent to t100/);
  const listed = s.cli(["restart", "--queued"]);
  assert.match(listed.out, /Genie.*handoff restart send/);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t100").state, "live", "the new conversation runs");
});

// #1556 repair: a handoff row that is not an object, or has no usable botName, is skipped with
// its reason in both outputs; the next failure is still written after it. Before this, reading
// `failures: [null]` threw on the reader and the writer swallowed the same throw, so the newest
// failure was lost.
const handoffFailuresPath = (s) => join(s.app, "automagik-herdr/handoff-failures.json");

const seedHandoffFailures = (s, failures) => {
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(handoffFailuresPath(s), `${JSON.stringify({ version: 1, failures })}\n`, { mode: 0o600 });
};

const malformedRows = [
  ["a null row", null, "not an object (null)"],
  ["a string row", "not a row", "not an object (string)"],
  ["a number row", 42, "not an object (number)"],
  ["an array row", [{ botName: "Captain" }], "not an object (array)"],
  ["a row with no botName", { kind: "send", why: "no name" }, "no usable botName"],
  ["a nested botName", { botName: { name: "Captain" }, kind: "send", why: "nested" }, "no usable botName"],
];

for (const [label, row, reason] of malformedRows) {
  test(`#1556 restart --queued skips ${label} in the handoff record`, (t) => {
    const s = scene(t);
    seedHandoffFailures(s, [row]);
    const text = s.cli(["restart", "--queued"]);
    assert.equal(text.code, 0, text.err);
    assert.equal(text.out, `Skipped handoff failure row 1: ${reason}.\n`);
    assert.doesNotMatch(text.err, /Cannot read properties/);
    const json = s.cli(["restart", "--queued", "--json"]);
    assert.equal(json.code, 0, json.err);
    assert.deepEqual(json.json(), { queued: [], handoff_failures_skipped: [{ row: 1, reason }] });
  });
}

test("#1556 a handoff row with a botName but no why or kind prints placeholders", (t) => {
  const s = scene(t);
  seedHandoffFailures(s, [
    { at: "2026-11-19T00:00:00.000Z", botName: "Captain", botId: ID.cap, kind: "send" },
    { at: "2026-11-19T00:01:00.000Z", botName: "Genie", botId: ID.main, why: "its pane went" },
    { at: "2026-11-19T00:02:00.000Z", botName: "Dev", botId: ID.dev, kind: "dropped", why: { detail: "nested" } },
  ]);
  const text = s.cli(["restart", "--queued"]);
  assert.equal(text.code, 0, text.err);
  assert.equal(text.out,
    `Captain (${ID.cap}): handoff restart send at 2026-11-19T00:00:00.000Z: (no reason recorded).\n`
    + `Genie (${ID.main}): handoff restart unknown at 2026-11-19T00:01:00.000Z: its pane went.\n`
    + `Dev (${ID.dev}): handoff restart dropped at 2026-11-19T00:02:00.000Z: (no reason recorded).\n`);
  const json = s.cli(["restart", "--queued", "--json"]);
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(json.json().handoff_failures, [
    { at: "2026-11-19T00:00:00.000Z", kind: "send", botId: ID.cap, botName: "Captain", project: null,
      terminal: null, handoff: null, why: "(no reason recorded)", report: null, notified: null },
    { at: "2026-11-19T00:01:00.000Z", kind: "unknown", botId: ID.main, botName: "Genie", project: null,
      terminal: null, handoff: null, why: "its pane went", report: null, notified: null },
    { at: "2026-11-19T00:02:00.000Z", kind: "dropped", botId: ID.dev, botName: "Dev", project: null,
      terminal: null, handoff: null, why: "(no reason recorded)", report: null, notified: null },
  ]);
  assert.equal(json.json().handoff_failures_skipped, undefined);
});

test("#1556 the next failure is written after a handoff record of malformed rows", (t) => {
  for (const [label, row] of malformedRows) {
    const s = captainDueScene(t, { status: "idle" });
    seedHandoffFailures(s, [row]);
    const state = s.hcState();
    // The seat ends at the pass's next look: its dropped row is the write under test.
    state.terminals.find((x) => x.address === "t6").exitAfterGets = 1;
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const r = s.cli(["restart", "--due", "--json"]);
    assert.equal(r.code, 0, `${label}: ${r.err}`);
    assert.equal(statSync(handoffFailuresPath(s)).mode & 0o777, 0o600, `${label}: the record stays 0600`);
    const failures = JSON.parse(readFileSync(handoffFailuresPath(s), "utf8")).failures;
    assert.equal(failures.length, 1, `${label}: ${JSON.stringify(failures)}`);
    assert.equal(failures[0].botId, ID.cap, `${label}: the new row is the newest`);
    assert.equal(failures[0].kind, "dropped", label);
    const listed = s.cli(["restart", "--queued", "--json"]);
    assert.equal(listed.code, 0, listed.err);
    assert.deepEqual(listed.json().handoff_failures.map((f) => f.botId), [ID.cap], label);
    assert.equal(listed.json().handoff_failures_skipped, undefined, label);
  }
});

test("#1556 restart --due --dry-run does not say a seat would be asked when its handoff home is a file", (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(1200)]);
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(join(s.app, "automagik-herdr", "handoff"), "not a folder");
  const dry = s.cli(["restart", "--due", "--dry-run", "--json"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.json().due[0].refused, /is not a folder/);
  const text = s.cli(["restart", "--due", "--dry-run"]);
  assert.doesNotMatch(text.out, /would be asked/);
  assert.match(text.out, /would be refused/);
  assert.equal(readFileSync(join(s.app, "automagik-herdr", "handoff"), "utf8"), "not a folder", "the dry run touched nothing");
});

test("#1556 a handoff file left by an earlier pass is emptied before the ask: only the new text is sent", async (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const path = handoffFile(s, ID.main);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "STALE: an earlier pass's handoff.\n");
  const running = s.cliAsync(["restart", "--due", "--json"], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10" } });
  await waitUntil("the handoff request", () => s.calls().some((c) => c[0] === "send" && c[1] === "t5"));
  // The seat appends its answer, as an agent that keeps notes in the same file does.
  writeFileSync(path, `${readFileSync(path, "utf8")}NEW: this pass's handoff.\n`);
  const r = await running;
  assert.equal(r.code, 0, r.err);
  const first = s.calls().filter((c) => c[0] === "send" && c[1] === "t100");
  assert.equal(first.length, 1);
  assert.match(first[0].at(-1), /NEW: this pass's handoff/);
  assert.doesNotMatch(first[0].at(-1), /STALE/, "the earlier pass's bytes are never sent");
});

test("#1556 a queued handoff is emptied before the watcher's ask too", async (t) => {
  const s = restartScene(t, { status: "working" });
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const path = handoffFile(s, ID.main);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "STALE: an earlier pass's handoff.\n");
  assert.equal(s.cli(["restart", "--due", "--json"]).json().queued.length, 1);
  const entry = JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8"))[0];
  const state = s.hcState();
  state.idleOnWait = "t5";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const watcher = s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10", AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" } });
  await waitUntil("the watcher's handoff request", () => s.calls().some((c) => c[0] === "send" && c[1] === "t5"));
  writeFileSync(path, `${readFileSync(path, "utf8")}NEW: the queued pass's handoff.\n`);
  const w = await watcher;
  assert.equal(w.code, 0, `${w.err}${w.out}`);
  const replacement = s.hcState().terminals.find((x) => x.address !== "t5" && x.state === "live" && x.labels?.bot === ID.main);
  assert.ok(replacement, "the replacement runs as the bot");
  const first = s.calls().filter((c) => c[0] === "send" && c[1] === replacement.address);
  assert.equal(first.length, 1);
  assert.match(first[0].at(-1), /NEW: the queued pass's handoff/);
  assert.doesNotMatch(first[0].at(-1), /STALE/, "the earlier pass's bytes are never sent");
});

test("#1556 a second --due pass leaves an already queued handoff and its watcher alone", (t) => {
  const s = restartScene(t, { status: "working" });
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const first = s.cli(["restart", "--due", "--json"]);
  assert.equal(first.code, 0, first.err);
  const watcher = first.json().queued[0].watcher;
  assert.equal(s.hcState().terminals.find((x) => x.address === watcher).state, "live");
  const second = s.cli(["restart", "--due", "--json"]);
  assert.equal(second.code, 0, second.err);
  assert.equal(second.json().queued.length, 0, "the second pass queued no replacement");
  assert.match(second.out, /Genie: already queued for a handoff restart/);
  assert.equal(s.hcState().terminals.find((x) => x.address === watcher).state, "live", "the first watcher is still live");
  const entries = JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8"));
  assert.equal(entries.length, 1, "the queue still holds one entry");
  assert.equal(entries[0].watcher, watcher);
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 1, "no second watcher was started");
});

test("#1556 two --due passes cannot interleave: the second says a pass is already running", async (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const running = s.cliAsync(["restart", "--due", "--json"], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10", AUTOMAGIK_HERDR_LOCK_STALE_MS: "60000" } });
  await waitUntil("the handoff request", () => s.calls().some((c) => c[0] === "send" && c[1] === "t5"));
  // A stale limit far past this test: the first pass's lock must not look dead under load.
  const second = s.cli(["restart", "--due", "--json"], { env: { AUTOMAGIK_HERDR_LOCK_STALE_MS: "60000" } });
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /another restart --due pass is already running/);
  assert.deepEqual(second.json().restarted, []);
  assert.equal(s.calls().filter((c) => c[0] === "send" && c[1] === "t5").length, 1, "the second pass asked no one");
  writeFileSync(handoffFile(s, ID.main), "Overlap handoff: only the first pass restarts it.\n");
  const r = await running;
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).restarted.length, 1);
  assert.equal(s.calls().filter((c) => c[0] === "run" && !c.includes("--run-queued")).length, 1, "one replacement");
});

test("#1556 --due refuses to restart a pane other than the one it measured", async (t) => {
  const s = restartScene(t);
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
  const running = s.cliAsync(["restart", "--due", "--json"], { env: {
    AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "10" } });
  // Wait for the send's saved state, not its log line: the fake hc logs a call first and saves
  // its state last, so a state written between the two would be lost under the send's save
  // (the pass then restarted t5, which this test refuses).
  await waitUntil("the handoff request", () => (s.hcState().sent ?? []).some((m) => m.to === "t5"));
  // The seat is attached elsewhere while the pass waits for the handoff: t9 is its live seat
  // now, and t5 is no longer labelled for it. The pass polls every 10 ms, so each file is
  // replaced whole: a half-written hc.json read as no terminal at all ended t5 "unknown".
  const rows = attachOf(s);
  const state = s.hcState();
  delete state.terminals.find((x) => x.address === "t5").labels.bot;
  state.terminals.push({ address: "t9", name: "t9", cwd: s.project, state: "live", created_ms: 77,
    labels: { bot: ID.main }, foreground: { argv: ["claude"], cwd: s.project }, status: { app: "claude-code", state: "idle" } });
  writeWhole(join(s.root, "hc.json"), JSON.stringify(state));
  const moved = { ...rows.find((x) => x.terminal === "t5"), terminal: "t9", created_ms: 77, by: "attach", at: new Date().toISOString() };
  writeWhole(attachFile(s.app), [...rows, moved].map((x) => `${JSON.stringify(x)}\n`).join(""), { mode: 0o600 });
  writeWhole(handoffFile(s, ID.main), "Moved handoff: nothing may restart from this.\n");
  const r = await running;
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.out).failed[0].error, /the pane this pass measured \(t5\) is no longer its live seat/);
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "nothing was started");
  assert.equal(s.calls().some((c) => c[0] === "kill"), false, "nothing was ended");
  assert.equal(s.hcState().terminals.find((x) => x.address === "t9").state, "live");
  assert.equal(s.hcState().terminals.find((x) => x.address === "t5").state, "live");
});
