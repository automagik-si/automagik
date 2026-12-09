// automagik-herdr CLI tests: approval grants (#628) and stop/rm pane guards.
import { startFakeCore } from "./fake-core.mjs";
import { runClock } from "./hc-run-clock.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { unlinkSync, appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { ledgerPath } from "../mods/am-sidebar/workers.js";
import { approveProject, recordFor, recordText } from "../mods/am-sidebar/approved.js";
import { sharedSendAllowed, teamOf } from "../mods/am-sidebar/hcGuard.mjs";
import { attachPath as attachFile, foldAttach as foldRows } from "../mods/am-sidebar/attach.js";
import { readJsonLines } from "./log-lines.mjs";
import {
  plain, agySettingsPath, CLI, FAKE_HC, ID, exe, scene, bot, team, term, runCall, agentWords, labelCalls, labelsIn, SID, attachOf, restartScene, at, shareScene, ownWords, fresh, seat, importScene, hcEdit, rowsOf_, codexHome, rateDialog, chosenPaneArgv, chosenWorker,
} from "./cli-test-helpers.mjs";

// #628 uses the regular scratch core. This shim observes the fresh get or label after a row
// reaches disk and lets a case change only the fake evidence at that point.
function observeGrant(s, { terminal, binding = terminal, reply, replace, core, pane, roleFailure } = {}) {
  const trace = join(s.root, "grant-trace.jsonl");
  const script = join(s.root, "observe-grant.mjs");
  writeFileSync(script, `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
    import { spawnSync } from "node:child_process";
    const { terminal, binding, reply, replace, core, pane, roleFailure } = ${JSON.stringify({ terminal, binding, reply, replace, core, pane, roleFailure })};
    const [verb, target, ...words] = process.argv.slice(2);
    const rows = (path) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\\n").filter(Boolean).map(JSON.parse) : [];
    const attached = rows(${JSON.stringify(attachFile(s.app))}).some((row) => row.event === "attach" && row.by !== "import" && row.terminal === binding);
    const seat = rows(${JSON.stringify(ledgerPath(s.app))}).some((row) => row.event === "start" && row.kind === "seat" && row.terminal === binding);
    const afterBinding = attached && verb === "get" && target === terminal;
    if (afterBinding && replace) writeFileSync(replace.path, replace.text);
    if (afterBinding && (core || pane)) {
      const path = process.env.HC_FAKE_STATE;
      const state = JSON.parse(readFileSync(path, "utf8"));
      if (core) state.core = { id: core };
      if (pane) Object.assign(state.terminals.find((row) => row.address === terminal), pane);
      writeFileSync(path, JSON.stringify(state));
    }
    if (verb === "label" && target === terminal && words.includes("role=reviewer")) {
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ attached, seat }) + "\\n");
      if (roleFailure) {
        const path = process.env.HC_FAKE_STATE;
        const state = JSON.parse(readFileSync(path, "utf8"));
        state.failLabel = terminal;
        state.failLabelReasons = { [terminal]: [roleFailure] };
        writeFileSync(path, JSON.stringify(state));
      }
    }
    const r = spawnSync(process.execPath, [${JSON.stringify(FAKE_HC)}, ...process.argv.slice(2)], { encoding: "utf8" });
    const answer = afterBinding && reply && r.status === 0 ? JSON.stringify({ ...JSON.parse(r.stdout), ...reply }) : r.stdout;
    process.stdout.write(answer ?? "");
    process.stderr.write(r.stderr ?? "");
    process.exitCode = r.status ?? 1;
  `);
  exe(join(s.root, "bin/hc"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  return () => existsSync(trace) ? readJsonLines(trace) : [];
}

function grantRoster(rank = "reviewer") {
  const file = team();
  file.bots.find((b) => b.id === ID.dev).rank = rank;
  return file;
}

function approveGrantFixture(s) {
  s.env.XDG_DATA_HOME = join(s.root, "data");
  return approveProject({ project: s.project, env: s.env, approvedAt: "2026-11-24T12:00:00.000Z", approvedBy: "fixture" });
}

const grantWrites = (s) => labelCalls(s.calls()).filter((call) => call.some((word) => ["role=reviewer", "role=fixer"].includes(word)));

const runHasGrant = (s) => runCall(s.calls()).some((word) => ["role=reviewer", "role=fixer"].includes(word));

const outsideCaller = bot("b-dddddddddd", "member", { name: "Other Team", rank: "dev" });

function assertNoNamedGrant(s, approved, terminal) {
  const caller = { bot: outsideCaller.id };
  assert.equal(teamOf(approved, caller, { projects: new Map() }).has(ID.dev), false);
  assert.equal(sharedSendAllowed(approved, caller, { bot: ID.dev }), true);
  assert.equal(sharedSendAllowed(approved, caller, labelsIn(s)[terminal]), false);
  assert.ok(labelCalls(s.calls()).every((call) => call[1] !== terminal || !call.includes(`bot=${ID.dev}`)));
}

function assertGrantWithheld(s, r) {
  assert.equal(r.code, 0, r.err);
  assert.equal(runHasGrant(s), false);
  assert.deepEqual(grantWrites(s), []);
  assert.equal(r.err.split("\n").filter((line) => line.includes("role=reviewer withheld:")).length, 1, r.err);
}

test("#628 r3 C1 start with no approved roster reports a withheld grant", (t) => {
  const s = scene(t);
  s.seed(grantRoster());
  assertGrantWithheld(s, s.cli(["start", "Dev"]));
});

test("#628 r3 C2 start grants after the attach and seat rows", (t) => {
  const s = scene(t);
  s.seed(grantRoster());
  approveGrantFixture(s);
  const trace = observeGrant(s, { terminal: "t100" });
  const r = s.cli(["start", "Dev"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(runHasGrant(s), false);
  assert.deepEqual(grantWrites(s), [["label", "t100", "role=reviewer"]]);
  assert.deepEqual(trace(), [{ attached: true, seat: true }]);
});

test("#628 r3 C3 start withholds a grant on stale pane identity", (t) => {
  for (const reply of [{ created_ms: 0 }, { state: "finished" }, { labels: { bot: ID.cap } }]) {
    const s = scene(t);
    s.seed(grantRoster());
    approveGrantFixture(s);
    observeGrant(s, { terminal: "t100", reply });
    assertGrantWithheld(s, s.cli(["start", "Dev"]));
  }
});

test("#628 r3 C4 start withholds a grant when approved and working ranks differ", (t) => {
  const s = scene(t);
  s.seed(grantRoster("tester"));
  approveGrantFixture(s);
  s.seed(grantRoster());
  assertGrantWithheld(s, s.cli(["start", "Dev"]));
});

test("#628 r3 C5 restart grants on the replacement after the binding move and seat row", (t) => {
  const s = scene(t);
  const old = term("t5", { bot: ID.dev, cwd: s.project });
  old.labels.role = "reviewer";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [old], next: 100 }));
  s.seed(grantRoster());
  approveGrantFixture(s);
  const trace = observeGrant(s, { terminal: "t100" });
  const r = s.cli(["restart", "Dev", "--fresh", "--force"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(runHasGrant(s), false);
  assert.deepEqual(grantWrites(s), [["label", "t100", "role=reviewer"]]);
  assert.deepEqual(trace(), [{ attached: true, seat: true }]);
  assert.equal(labelsIn(s).t5, undefined, "the old pane was removed");
});

test("#628 r3 C6 attach grants only after a verified row and agreement on the selected name", (t) => {
  for (const approval of ["agrees", "absent", "names-differ"]) {
    const s = scene(t, { terminals: [term("t8", { argv: ["codex"], app: "codex" })] });
    const roster = grantRoster();
    let approved = null;
    if (approval === "agrees") {
      s.seed(roster);
      approveGrantFixture(s);
    } else if (approval === "names-differ") {
      approved = grantRoster();
      approved.bots.find((b) => b.id === ID.dev).name = "Previous Dev";
      approved.bots.find((b) => b.id === ID.cap).name = "Dev";
      approved.bots.push(outsideCaller);
      s.seed(approved);
      approveGrantFixture(s);
    }
    s.seed(roster);
    const trace = observeGrant(s, { terminal: "t8" });
    const r = s.cli(["attach", "Dev", "t8"]);
    assert.equal(r.code, approved ? 1 : 0, r.err);
    assert.equal(foldRows(attachOf(s)).byBot.get(ID.dev)?.terminal, approved ? undefined : "t8");
    if (approved) assertNoNamedGrant(s, approved, "t8");
    assert.deepEqual(grantWrites(s), approval === "agrees" ? [["label", "t8", "role=reviewer"]] : []);
    assert.deepEqual(trace(), approval === "agrees" ? [{ attached: true, seat: false }] : []);
  }
});

test("#628 D628B-2 linked attach checks the target machine's approved names", (t) => {
  for (const approval of ["conflict", "agrees", "absent", "blocked"]) {
    const s = scene(t, { terminals: [term("vm/t8", { argv: ["codex"], app: "codex" })] });
    const working = grantRoster();
    s.seed(working);
    approveGrantFixture(s);
    const remote = { HOME: join(s.root, "vm"), XDG_DATA_HOME: join(s.root, "vm/data") };
    mkdirSync(remote.HOME);
    if (approval !== "absent") {
      const approved = structuredClone(working);
      if (approval === "conflict") approved.bots.find((b) => b.id === ID.dev).name = "Previous Dev";
      s.seed(approved);
      const { path } = approveProject({ project: s.project, env: remote, approvedBy: "fixture" });
      if (approval === "blocked") {
        renameSync(dirname(path), `${dirname(path)}-backup`);
        writeFileSync(dirname(path), "not a directory");
      }
      s.seed(working);
    }
    writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(),
      machines: [{ name: "vm", id: "remote-core", state: "connected", home: remote.HOME, env: remote }] }));
    const r = s.cli(["attach", "Dev", "vm/t8", "--machine", "vm", "--project", s.project, "--json"]);
    if (approval === "conflict" || approval === "blocked") {
      assert.equal(r.code, 1, r.err || r.out);
      assert.match(r.err, approval === "conflict" ? /approved and working rosters do not agree on "Dev"/
        : /cannot verify the approved roster/);
      assert.equal(existsSync(attachFile(s.app)), false);
      assert.deepEqual(labelCalls(s.calls()), []);
    } else {
      assert.equal(r.code, 0, r.err);
      assert.equal(r.json().terminal, "t8");
      assert.equal(labelsIn(s)["vm/t8"].bot, ID.dev);
    }
  }
});

test("#628 D628C-1 linked attach refuses an unknown approval location before either write", (t) => {
  const s = scene(t, { terminals: [term("vm/t8", { argv: ["codex"], app: "codex" })] });
  s.seed(grantRoster());
  // The fake uses no HOME when the machine has no home. Keep the old fallback path in scratch.
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(),
    machines: [{ name: "vm", id: "remote-core", state: "connected",
      paths: { "/.local/share": join(s.root, "missing-data") } }] }));
  const r = s.cli(["attach", "Dev", "vm/t8", "--machine", "vm", "--project", s.project, "--json"], {
    env: { XDG_DATA_HOME: undefined },
  });
  assert.equal(r.code, 1, r.err || r.out);
  assert.match(r.err, /cannot verify the approved roster: .*HOME or XDG_DATA_HOME is required/);
  assert.equal(existsSync(attachFile(s.app)), false);
  assert.deepEqual(labelCalls(s.calls()), []);
});

test("#628 D628B-3 an unreadable approval refuses attach before binding or labeling", (t) => {
  for (const damage of ["digest", "mode", "path"]) {
    const s = scene(t, { terminals: [term("t8", { argv: ["codex"], app: "codex" })] });
    s.seed(grantRoster());
    const { path, record } = approveGrantFixture(s);
    if (damage === "digest") writeFileSync(path, recordText({ ...record, sha256: "invalid" }));
    if (damage === "mode") chmodSync(path, 0o644);
    if (damage === "path") {
      renameSync(dirname(path), `${dirname(path)}-backup`);
      writeFileSync(dirname(path), "not a directory");
    }
    const r = s.cli(["attach", damage === "mode" ? ID.dev : "Dev", "t8", "--json"]);
    assert.equal(r.code, 1, r.err || r.out);
    assert.match(r.err, /cannot verify the approved roster/);
    assert.equal(existsSync(attachFile(s.app)), false);
    assert.deepEqual(labelCalls(s.calls()), []);
  }
});

test("#628 D628B-4 a late name disagreement reports the committed move and stops labels", (t) => {
  for (const json of [true, false]) {
    const s = scene(t, { terminals: [term("t8", { bot: ID.dev, argv: ["codex"], app: "codex" }),
      term("t9", { argv: ["codex"], app: "codex", created: 9 })] });
    s.seed(grantRoster());
    const { path, record } = approveGrantFixture(s);
    const changed = grantRoster();
    changed.bots.find((b) => b.id === ID.dev).name = "Previous Dev";
    observeGrant(s, { terminal: "t9", replace: { path, text: recordText(recordFor({ ...record, roster: JSON.stringify(changed) })) } });
    const r = s.cli(["attach", "Dev", "t9", "--move", ...(json ? ["--json"] : [])]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /approved and working rosters do not agree on "Dev"/);
    assert.ok(r.out.trim(), "the refusal prints the committed move and pending labels");
    if (json) {
      const result = r.json();
      assert.equal(result.partial, true);
      assert.deepEqual(result.movedFrom, ["t8"]);
      assert.deepEqual(result.pending, [{ terminal: "t9", words: [`bot=${ID.dev}`], action: "set-bot",
        reason: `The approved and working rosters do not agree on "Dev" for ${ID.dev}.`,
        core: "fakecore0000", created_ms: 9, bot: null }]);
    } else {
      assert.match(r.out, /saved in the ledger; labels pending: t9 \(set-bot, core fakecore0000, created_ms 9, bot=\) bot=b-cccccccccc/);
    }
    assert.equal(foldRows(attachOf(s)).byBot.get(ID.dev)?.terminal, "t9");
    assert.deepEqual(labelCalls(s.calls()), [["label", "t8", "bot="]]);
    assert.deepEqual(rowsOf_(s, "session"), []);
  }
});

const proxyRefusal = "hc-proxy: terminal.label: only the lead or the pack may change bot";

const proxyEnvelope = JSON.stringify({ error: { kind: "forbidden", message: proxyRefusal } });

function refuseGrantFixtureLabels(s, terminal, reason) {
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(),
    failLabel: terminal, failLabelReasons: { [terminal]: [reason, reason, reason] } }));
}

test("#628 r3 C7 attach and detach return partial results for proxy label refusals", (t) => {
  const s = scene(t, { terminals: [term("t8", { argv: ["codex"], app: "codex" })] });
  const file = team();
  delete file.bots.find((b) => b.id === ID.cap).category;
  s.seed(file);
  refuseGrantFixtureLabels(s, "t8", proxyEnvelope);
  const attached = s.cli(["attach", "Dev", "t8", "--json"]);
  assert.equal(attached.code, 1, attached.err);
  assert.equal(attached.json().partial, true);
  assert.deepEqual(attached.json().pending.map(({ terminal, words, reason, action }) => ({ terminal, words, reason, action })),
    [{ terminal: "t8", words: [`bot=${ID.dev}`], reason: proxyRefusal, action: "set-bot" }]);
  assert.equal(foldRows(attachOf(s)).byBot.get(ID.dev)?.terminal, "t8");

  const pane = term("t9", { bot: ID.dev });
  pane.labels.role = "reviewer";
  const d = scene(t, { terminals: [pane] });
  d.seed(file);
  refuseGrantFixtureLabels(d, "t9", proxyRefusal);
  const detached = d.cli(["detach", "Dev", "--json"]);
  assert.equal(detached.code, 1, detached.err);
  assert.equal(detached.json().partial, true);
  assert.deepEqual(detached.json().pending.map(({ terminal, words, reason, action }) => ({ terminal, words, reason, action })),
    [{ terminal: "t9", words: ["bot=", "role="], reason: proxyRefusal, action: "clear-seat-labels" }]);
  assert.equal(foldRows(attachOf(d)).byBot.has(ID.dev), false);
});

test("#628 r3 C8 a different core or returned address withholds only the grant", (t) => {
  for (const mutation of [{ core: "different-core" }, { reply: { address: "t999" } }]) {
    const s = scene(t);
    s.seed(grantRoster());
    approveGrantFixture(s);
    observeGrant(s, { terminal: "t100", ...mutation });
    assertGrantWithheld(s, s.cli(["start", "Dev"]));
  }
});

test("#628 r3 C9 approval digest and working rank are checked again after the binding", (t) => {
  for (const change of ["approval", "working"]) {
    const s = scene(t);
    const roster = grantRoster();
    s.seed(roster);
    const { path, record } = approveGrantFixture(s);
    roster.bots.find((b) => b.id === ID.dev).instructions = "Changed between checks";
    const replace = change === "approval" ? { path, text: recordText(recordFor({ ...record, roster: JSON.stringify(roster) })) }
      : { path: s.botsPath, text: JSON.stringify(grantRoster("tester")) };
    observeGrant(s, { terminal: "t100", replace });
    assertGrantWithheld(s, s.cli(["start", "Dev"]));
  }
});

test("#628 r3 C10 moves verify the old holder and preserve its grant", (t) => {
  for (const mutation of [null, { address: "t999" }, { created_ms: 0 }, { labels: { bot: ID.cap } }]) {
    const old = term("t8", { bot: ID.dev, argv: ["codex"], app: "codex" });
    old.labels.role = "reviewer";
    const s = scene(t, { terminals: [old, term("t9", { argv: ["codex"], app: "codex" })] });
    s.seed(team());
    observeGrant(s, { terminal: "t8", binding: "t9", reply: mutation });
    const r = s.cli(["attach", "Dev", "t9", "--move", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json().movedFrom, ["t8"]);
    assert.deepEqual(labelCalls(s.calls()).filter((call) => call[1] === "t8"), mutation ? [] : [["label", "t8", "bot="]]);
    assert.equal(labelsIn(s).t8.role, "reviewer");
  }

  const old = term("t8", { bot: ID.dev, argv: ["codex"], app: "codex" });
  old.labels.role = "reviewer";
  const moved = scene(t, { terminals: [old, term("t9", { argv: ["codex"], app: "codex" })] });
  moved.seed(team());
  observeGrant(moved, { terminal: "t8", binding: "t9", core: "different-core" });
  const r = moved.cli(["attach", "Dev", "t9", "--move", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().partial, true);
  assert.deepEqual(r.json().pending.map(({ terminal, words, action }) => [terminal, words, action]),
    [["t8", ["bot="], "clear-old-holder"], ["t9", [`bot=${ID.dev}`], "set-bot"]]);
  assert.ok(labelCalls(moved.calls()).every((call) => call[1] !== "t8" && call[1] !== "t9"));

  const refused = scene(t, { terminals: [old, term("t9", { argv: ["codex"], app: "codex" })] });
  refused.seed(team());
  writeFileSync(join(refused.root, "hc.json"), JSON.stringify({ ...refused.hcState(), failLabels: ["t8", "t9"],
    failLabelReasons: { t8: [proxyRefusal], t9: [proxyEnvelope] } }));
  const text = refused.cli(["attach", "Dev", "t9", "--move"]);
  assert.equal(text.code, 1, text.err);
  assert.match(text.out, /saved in the ledger; labels pending: t8 \(clear-old-holder,.*\) bot= \| t9 \(set-bot,.*\) bot=/);
  assert.match(text.out, /Verify each target's current core, address, creation time, bot and role/);
});

test("#628 D628-2 attach rereads the new holder before setting bot", (t) => {
  for (const reply of [{ address: "t999" }, { created_ms: 0 }, { state: "finished" }, { labels: { bot: ID.cap } }]) {
    const s = scene(t, { terminals: [term("t9", { argv: ["codex"], app: "codex" })] });
    s.seed(team());
    observeGrant(s, { terminal: "t9", reply });
    const r = s.cli(["attach", "Dev", "t9", "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().partial, true);
    assert.deepEqual(r.json().pending.map(({ terminal, words, action }) => [terminal, words, action]),
      [["t9", [`bot=${ID.dev}`], "set-bot"]]);
    assert.deepEqual(labelCalls(s.calls()), []);
  }
});

function discoverableCodexSession(s, terminal) {
  const codexHome = join(s.root, "codex-home");
  const day = join(codexHome, "sessions/2026/01/01");
  const timestamp = "2026-01-01T12:00:00.000Z";
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, `rollout-2026-01-01T12-00-00-${SID}.jsonl`),
    `${JSON.stringify({ type: "session_meta", payload: { id: SID, cwd: s.project, timestamp } })}\n`);
  s.env.CODEX_HOME = codexHome;
  const state = s.hcState();
  const pane = state.terminals.find((row) => row.address === terminal);
  Object.assign(pane, { cwd: s.project, created_ms: Date.parse(timestamp), argv: ["/usr/bin/env", `CODEX_HOME=${codexHome}`, "codex"] });
  pane.foreground.cwd = s.project;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
}

test("#628 C10 D628-3 a move skips session recording on the unverified old holder", (t) => {
  const s = scene(t, { terminals: [term("t8", { bot: ID.dev, argv: ["codex"], app: "codex" }),
    term("t9", { argv: ["codex"], app: "codex" })] });
  s.seed(team());
  discoverableCodexSession(s, "t8");
  observeGrant(s, { terminal: "t8", binding: "t9", reply: { labels: { bot: ID.cap } } });
  const r = s.cli(["attach", "Dev", "t9", "--move", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().movedFrom, ["t8"]);
  assert.deepEqual(labelCalls(s.calls()).filter((call) => call[1] === "t8"), []);
  assert.deepEqual(rowsOf_(s, "session").filter((row) => row.terminal === "t8"), []);
});

test("#628 D628-4 partial attach skips tidy and session recording in text and JSON", (t) => {
  for (const json of [false, true]) {
    const s = scene(t, { terminals: [term("t8", { bot: ID.dev, argv: ["codex"], app: "codex" })] });
    const file = grantRoster("tester");
    delete file.bots.find((b) => b.id === ID.cap).category;
    s.seed(file);
    discoverableCodexSession(s, "t8");
    refuseGrantFixtureLabels(s, "t8", proxyEnvelope);
    const r = s.cli(["attach", "Dev", "t8", ...(json ? ["--json"] : [])]);
    assert.equal(r.code, 1, r.err);
    if (json) {
      assert.equal(r.json().partial, true);
      assert.deepEqual(r.json().pending.map(({ terminal, words, action }) => [terminal, words, action]),
        [["t8", ["role=tester"], "update-seat-labels"]]);
    } else {
      assert.match(r.out, /saved in the ledger; labels pending: t8 \(update-seat-labels,.*\) role=tester/);
    }
    assert.deepEqual(labelCalls(s.calls()), [["label", "t8", "role=tester"]]);
    assert.deepEqual(rowsOf_(s, "session"), []);
  }
});

test("#628 D628-5 final role proxy refusal keeps the verified pending operation", (t) => {
  const reason = "hc-proxy: terminal.label: only the lead or the pack may set role=reviewer or role=fixer";
  const envelope = JSON.stringify({ error: { kind: "forbidden", message: reason } });
  for (const roleFailure of [envelope, "ordinary role write failure"]) {
    const s = scene(t, { terminals: [term("t8", { argv: ["codex"], app: "codex" })] });
    s.seed(grantRoster());
    approveGrantFixture(s);
    observeGrant(s, { terminal: "t8", roleFailure });
    const r = s.cli(["attach", "Dev", "t8", "--json"]);
    const partial = roleFailure === envelope;
    assert.equal(r.code, partial ? 1 : 0, r.err);
    assert.equal(r.json().partial, partial ? true : undefined);
    assert.deepEqual(r.json().pending, partial ? [{ terminal: "t8", words: ["role=reviewer"], reason,
      action: "set-role", core: "fakecore0000", created_ms: 1, bot: ID.dev }] : undefined);
    assert.match(r.err, partial ? /only the lead or the pack may set/ : /ordinary role write failure/);
    assert.equal(foldRows(attachOf(s)).byBot.get(ID.dev)?.terminal, "t8");
    assert.deepEqual(grantWrites(s), [["label", "t8", "role=reviewer"]]);
    assert.equal(labelsIn(s).t8.role, undefined);
  }
});

test("#628 r3 C11 import adds no grant even for an approved existing bot", (t) => {
  const file = { version: 1, categories: [], bots: [
    bot(ID.main, "main", { name: "Genie" }),
    bot(ID.cap, "member", { name: "web-cap", rank: "captain" }),
    bot(ID.dev, "member", { name: "web-review", lead: ID.cap, rank: "reviewer" }),
  ] };
  const s = importScene(t, [term("t1", { bot: ID.main }), seat("t7", "web-cap", "web", { labels: { role: "captain" } }),
    seat("t8", "web-review", "web"), seat("t9", "web-fix", "web")], file);
  approveGrantFixture(s);
  const fresh = s.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(fresh.code, 0, fresh.err);
  assert.deepEqual(fresh.json().attached.map(({ terminal, created }) => [terminal, created]), [["t7", false], ["t8", false], ["t9", true]]);
  assert.deepEqual(grantWrites(s), []);
  assert.equal(labelsIn(s).t8.bot, ID.dev);
  hcEdit(s, (_, paneAt) => { delete paneAt("t8").labels.bot; });
  const already = s.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(already.code, 0, already.err);
  assert.equal(already.json().seats.find((entry) => entry.terminal === "t8").action, "already");
  assert.equal(labelsIn(s).t8.bot, undefined);
  assert.deepEqual(grantWrites(s), []);

  const disagrees = importScene(t, [term("t1", { bot: ID.main }), seat("t7", "web-cap", "web", { labels: { role: "captain" } }),
    seat("t8", "web-review", "web")], file);
  const approved = structuredClone(file);
  approved.bots.find((b) => b.id === ID.dev).name = "Previous Reviewer";
  approved.bots.push({ ...outsideCaller, name: "web-review" });
  disagrees.seed(approved);
  approveGrantFixture(disagrees);
  disagrees.seed(file);
  const refused = disagrees.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(refused.code, 1, refused.err);
  assert.equal(refused.json().stopped.terminal, "t8");
  assert.equal(foldRows(attachOf(disagrees)).byBot.has(ID.dev), false);
  assertNoNamedGrant(disagrees, approved, "t8");
});

test("#628 D628B-1 import verifies a pane name even when it equals the bot id", (t) => {
  const approved = { version: 1, categories: [], bots: [
    bot(ID.main, "main", { name: "Genie" }),
    bot(ID.cap, "member", { name: "web-cap", rank: "captain" }),
    bot(ID.dev, "member", { name: "Previous Reviewer", lead: ID.cap, rank: "reviewer" }),
    outsideCaller,
  ] };
  const s = importScene(t, [term("t1", { bot: ID.main }),
    seat("t7", "web-cap", "web", { labels: { role: "captain" } }), seat("t8", ID.dev, "web")], approved);
  approveGrantFixture(s);
  const working = structuredClone(approved);
  working.bots.find((b) => b.id === ID.dev).name = ID.dev;
  s.seed(working);
  const r = s.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(r.code, 1, r.err || r.out);
  assert.equal(r.json().stopped.terminal, "t8");
  assert.equal(foldRows(attachOf(s)).byBot.has(ID.dev), false);
  assertNoNamedGrant(s, approved, "t8");
});

test("#628 r3 C12 import stops after the first partial attach", (t) => {
  const s = importScene(t);
  refuseGrantFixtureLabels(s, "t10", proxyEnvelope);
  const r = s.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().partial, true);
  assert.equal(r.json().stopped.terminal, "t10");
  assert.deepEqual(r.json().attached.map((entry) => entry.terminal), ["t10"]);
  assert.deepEqual(r.json().pending.map(({ terminal, action, reason }) => ({ terminal, action, reason })),
    [{ terminal: "t10", action: "set-bot", reason: proxyRefusal }]);
  assert.deepEqual(attachOf(s).filter((row) => row.by === "attach").map((row) => row.terminal), ["t10"]);
});

test("#628 r3 C13 a name recovered after timeout needs independent launch evidence", (t) => {
  const s = scene(t);
  const file = grantRoster();
  file.bots.find((b) => b.id === ID.dev).agent = "codex";
  s.seed(file);
  approveGrantFixture(s);
  const r = s.cli(["start", "Dev"], { env: {
    AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "1000",
    ...runClock(join(s.root, "run-timeout"), 5000, { timeout: true }),
  } });
  assertGrantWithheld(s, r);
  assert.match(r.err, /its start is recorded/);
  assert.equal(foldRows(attachOf(s)).byBot.get(ID.dev)?.terminal, "t100");
});

test("#628 r3 C14 a late edit and an approved attach preserve an opposite grant", (t) => {
  const s = scene(t);
  s.seed(team());
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(),
    onRunWrite: { path: s.botsPath, text: JSON.stringify(grantRoster("tester")) } }));
  // The late relabel sees a grant applied by the host while the start was in flight.
  const existing = { bot: ID.dev, role: "fixer", category: "eng" };
  observeGrant(s, { terminal: "t100", pane: { labels: existing } });
  const started = s.cli(["start", "Dev"]);
  assert.equal(started.code, 0, started.err);
  assert.equal(labelsIn(s).t100.role, "fixer");
  assert.ok(labelCalls(s.calls()).every((words) => !words.includes("role=tester")));

  const other = term("t8", { argv: ["codex"], app: "codex" });
  other.labels.role = "fixer";
  const d = scene(t, { terminals: [other] });
  d.seed(grantRoster());
  approveGrantFixture(d);
  const attached = d.cli(["attach", "Dev", "t8"]);
  assert.equal(attached.code, 0, attached.err);
  assert.equal(labelsIn(d).t8.role, "fixer");
  assert.deepEqual(grantWrites(d), []);
});

test("PR 3 a local saved switch starts on the selected model and stays selected on a plain restart", (t) => {
  const s = restartScene(t);
  mkdirSync(join(s.home, ".codex"), { recursive: true });
  writeFileSync(join(s.home, ".codex/models_cache.json"), JSON.stringify({ models: [{ slug: "switch-model" }] }));
  const r = s.cli(["restart", "Genie", "--agent", "codex", "--model", "switch-model", "--save", "--idle-only", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().agent, r.json().model, r.json().saved], ["codex", "switch-model", true]);
  assert.equal(s.bots().bots[0].agent, "codex");
  assert.equal(s.bots().bots[0].model, "switch-model");
  const state = s.hcState();
  state.terminals.find((p) => p.address === r.json().terminal).status = { state: "idle", app: "codex" };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const later = s.cli(["restart", "Genie", "--json"]);
  assert.equal(later.code, 0, later.err);
  assert.deepEqual([later.json().agent, later.json().model], ["codex", "switch-model"]);
});

for (const status of ["working", "blocked"]) {
  test(`PR 3 local saved switch refuses a ${status} pane without queuing or stopping it`, (t) => {
    const s = restartScene(t, { status });
    const before = readFileSync(s.botsPath, "utf8");
    const since = s.calls().length;
    const r = s.cli(["restart", "Genie", "--agent", "codex", "--save", "--idle-only", "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "working");
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
    assert.equal(s.calls().slice(since).some(([cmd]) => ["run", "kill", "rm"].includes(cmd)), false);
  });
}

test("PR 3 restart on the same agent can save Default by clearing its model pin", (t) => {
  const s = restartScene(t);
  const file = team();
  file.bots[0].model = "sonnet";
  s.seed(file);
  const r = s.cli(["restart", "Genie", "--agent", "claude", "--no-model", "--save", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().model, null);
  assert.equal(r.json().saved, true);
  assert.equal(s.bots().bots[0].model, undefined);
});

test("2287 a local saved model switch resumes the same session on the new model", (t) => {
  const s = restartScene(t);
  const r = s.cli(["restart", "Genie", "--agent", "claude", "--model", "opus", "--save", "--idle-only", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().mode, r.json().model, r.json().saved], ["resume", "opus", true]);
  assert.deepEqual(plain(agentWords(runCall(s.calls()))), ["claude", "--permission-mode", "auto", "--resume", SID, "--model", "opus"]);
  assert.equal(s.bots().bots[0].model, "opus");
});

test("2287 a local saved Antigravity mode switch resumes the same conversation", (t) => {
  const session = "aabbccdd-1234-4abc-8abc-123456789abc";
  const s = shareScene(t, "antigravity", { labels: [session], captain: null });
  const r = s.cli(["restart", "Genie", "--agent", "antigravity", "--no-model", "--agy-mode", "plan", "--save", "--idle-only", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().mode, r.json().saved], ["resume", true]);
  assert.deepEqual(ownWords(runCall(s.calls())), ["agy", "--settings", agySettingsPath(s, ID.main), "--dangerously-skip-permissions",
    "--mode", "plan", "--conversation", session]);
  assert.equal(s.bots().bots[0].agyMode, "plan");
});

test("PR 3 local edit can save and start a stopped bot", (t) => {
  const s = scene(t);
  s.seed(team());
  const r = s.cli(["edit", "Genie", "--agent", "codex", "--no-model", "--start", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().saved, true);
  assert.equal(r.json().terminal, "t100");
  assert.equal(s.bots().bots[0].agent, "codex");
  assert.equal(s.calls().filter(([cmd]) => cmd === "run").length, 1);
});

// PR 4: removal keeps the roster and attachment intact until the chosen action is safe.
function removalScene(t, { status = "idle", helpers = [], chosen = false, owner = ID.dev } = {}) {
  const s = scene(t);
  s.seed(team());
  const pane = term("t5", { bot: owner, cwd: s.project, status,
    argv: chosen ? chosenPaneArgv("claude") : ["claude"] });
  pane.argv = pane.foreground.argv;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [pane, ...helpers], next: 100 }));
  const ledger = attachFile(s.app);
  mkdirSync(dirname(ledger), { recursive: true });
  writeFileSync(ledger, JSON.stringify({ v: 1, event: "attach", bot: ID.dev, project: s.project,
    terminal: "t5", core: "fakecore0000", created_ms: 1, at: new Date().toISOString(), by: "attach" }) + "\n", { mode: 0o600 });
  return s;
}

const stopShell = { pid: 9001, foreground: { pid: 9001, argv: ["-bash"] }, status: null, children: [] };

for (const args of [["stop", "Dev"], ["rm", "Dev", "--stop"]]) {
  const removing = args[0] === "rm";
  for (const [name, pane, refused] of [
    ["an idle bare shell", stopShell, null],
    ["a shell with a background job and a stale idle status", { ...stopShell, children: [9002], status: { state: "idle" } }, "shell-has-children"],
    ["an editor in the foreground", { ...stopShell, foreground: { pid: 9002, argv: ["vim"] } }, "status-unknown"],
    ["an agent in the foreground without idle status", { ...stopShell, foreground: { pid: 9002, argv: ["claude"] } }, "status-unknown"],
    ["a shell whose children are unreadable", { ...stopShell, children: "exit1" }, "shell-children-unverified"],
    ["a replacement for the pinned shell", { ...stopShell, created_ms: 2 }, "pane-changed"],
  ]) {
    test(`am ${args.join(" ")} ${refused ? "refuses" : "accepts"} ${name}`, (t) => {
      const s = removalScene(t);
      changeRemovalScene(s, (state) => Object.assign(state.terminals[0], pane));
      const roster = readFileSync(s.botsPath, "utf8");
      const path = attachFile(s.app);
      const ledger = readFileSync(path, "utf8");
      const command = [...args, "--expect-pane", "fakecore0000/t5/1", "--json"];
      const r = s.cli(command);
      if (refused) {
        assert.equal(r.code, 1, r.err);
        assert.equal(r.json().refused, refused);
        assert.equal(at(s.calls(), "kill"), -1);
        assert.equal(readFileSync(s.botsPath, "utf8"), roster);
        assert.equal(readFileSync(path, "utf8"), ledger);
        if (refused === "pane-changed") return;
        const forced = s.cli([...command, "--force"]);
        assert.equal(forced.code, 0, forced.err);
      } else {
        assert.equal(r.code, 0, r.err);
      }
      assert.equal(s.calls().filter(([cmd]) => cmd === "kill").length, 1);
      assert.equal(attachOf(s).at(-1).event, "detach");
      if (removing) assert.equal(s.bots().bots.some((b) => b.id === ID.dev), false);
      else assert.equal(readFileSync(s.botsPath, "utf8"), roster);
    });
  }
}

test("am stop rechecks the shell for jobs just before killing", (t) => {
  const s = removalScene(t);
  changeRemovalScene(s, (state) => Object.assign(state.terminals[0], stopShell));
  exe(join(s.root, "bin", "pgrep"), `#!/bin/sh
if [ -e "\${HC_FAKE_STATE}.probed" ]; then
  printf '%s\\n' 9002
  exit 0
fi
: > "\${HC_FAKE_STATE}.probed"
exit 1
`);
  const r = s.cli(["stop", "Dev", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "shell-has-children");
  assert.equal(at(s.calls(), "kill"), -1);
});

const guardedRosterCommands = {
  rm: ["rm", "Dev", "--expect-no-pane", "--json"],
  edit: ["edit", "Dev", "--planned-wave", "2", "--expect-no-pane", "--json"],
};

function linkPaneGuardMachine(t, s, name, terminals, id = `core-${name}`) {
  const remoteState = join(s.root, `${name}.json`);
  const home = join(s.root, `${name}-home`);
  mkdirSync(home);
  writeFileSync(remoteState, JSON.stringify({ core: { name, id }, terminals }));
  const remote = startFakeCore(t, { ...s.env, HC_FAKE_STATE: remoteState, HC_FAKE_DIRECT_RPC: "1" });
  changeRemovalScene(s, (state) => {
    (state.machines ??= []).push({ name, id, state: "connected", remoteState, home,
      execPath: `${dirname(process.execPath)}:/usr/bin:/bin`, env: { HC_SOCKET: remote.env.AUTOMAGIK_HERDR_CORE_SOCKET,
        AUTOMAGIK_HERDR_TEST_ROOTS: remote.env.AUTOMAGIK_HERDR_TEST_ROOTS } });
  });
  return remoteState;
}

const localFixtureId = "de12ab349abc47de8fab0123456789cd";
const peerFixtureId = "93cf107b28404de8aea6f120da56b347";

function seedPaneGuardIdentity(home, id) {
  if (!id) return [];
  const uuid = id.replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5").toUpperCase();
  const files = [["etc/machine-id", `${id.toUpperCase()}\n`],
    ["usr/sbin/ioreg.stdout", `    |   "IOPlatformUUID" = "${uuid}"\n`]];
  return files.map(([name, data]) => {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    return path;
  });
}

function assertRosterSaved(s, command) {
  const saved = s.bots().bots.find((b) => b.id === ID.dev);
  if (command === "edit") assert.equal(saved.planned.wave, 2);
  else assert.equal(saved, undefined);
}

const ignoredPeerRows = (...panes) => panes.map(({ address, state, labels }) => ({
  terminal: `peer/${address}`, machine: "peer", state, labels,
}));

for (const [command, args] of Object.entries(guardedRosterCommands)) {
  const except = [...args, "--except-machine", "peer"];

  test(`am ${command} --except-machine reports the live and exited bot panes it ignores`, (t) => {
    const s = scene(t);
    s.seed(team());
    const live = term("t5", { bot: ID.dev, cwd: s.project });
    live.labels.extra = "fixture";
    const exited = term("t6", { bot: ID.dev, state: "finished" });
    const remote = linkPaneGuardMachine(t, s, "peer", [live, exited, term("t7", { bot: ID.cap })]);
    linkPaneGuardMachine(t, s, "peer-other", [term("t8", { bot: ID.cap })]);
    const remoteBefore = readFileSync(remote, "utf8");
    const before = readFileSync(s.botsPath, "utf8");
    const strict = s.cli(args);
    assert.equal(strict.code, 1, strict.err);
    assert.equal(strict.json().refused, "pane-live");
    assert.equal(strict.json().terminal, "peer/t5");
    assert.equal(Object.hasOwn(strict.json(), "ignoredPanes"), false);
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
    assert.equal(s.calls().some(([verb]) => verb === "machine"), false);

    const r = s.cli(except);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json().ignoredPanes, ignoredPeerRows(live, exited));
    assertRosterSaved(s, command);
    assert.equal(readFileSync(remote, "utf8"), remoteBefore);
  });

  test(`am ${command} --except-machine ignores a template bot seat`, (t) => {
    const s = scene(t);
    s.seed(team());
    const pane = term("t5", { bot: ID.dev });
    pane.labels["worker.template"] = "tpl";
    linkPaneGuardMachine(t, s, "peer", [pane]);
    const r = s.cli(except);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json().ignoredPanes, ignoredPeerRows(pane));
    assertRosterSaved(s, command);
  });

  for (const machine of [null, "peer-other"]) {
    for (const state of ["live", "finished"]) {
      test(`am ${command} --except-machine still refuses a ${state} bot pane on ${machine ?? "the local core"}`, (t) => {
        const pane = term("t5", { bot: ID.dev, state });
        const s = scene(t, { terminals: machine ? [] : [pane] });
        s.seed(team());
        linkPaneGuardMachine(t, s, "peer", [term("t5", { bot: ID.dev })]);
        if (machine) linkPaneGuardMachine(t, s, machine, [pane]);
        const before = readFileSync(s.botsPath, "utf8");
        const r = s.cli(except);
        assert.equal(r.code, 1, r.err);
        assert.equal(r.json().refused, state === "live" ? "pane-live" : "pane-exited");
        assert.equal(r.json().terminal, machine ? `${machine}/t5` : "t5");
        assert.equal(readFileSync(s.botsPath, "utf8"), before);
      });
    }
  }

  test(`am ${command} --except-machine still refuses live and exited worker panes on the named machine`, (t) => {
    const s = scene(t);
    s.seed(team());
    const before = readFileSync(s.botsPath, "utf8");
    const remote = linkPaneGuardMachine(t, s, "peer", []);
    const linked = JSON.parse(readFileSync(remote, "utf8"));
    for (const state of ["live", "finished"]) {
      linked.terminals = [term("t5", { bot: ID.dev }),
        { ...term("t6", { state }), labels: { "worker.of": ID.dev } }];
      writeFileSync(remote, JSON.stringify(linked));
      const r = s.cli(except);
      assert.equal(r.code, 1, r.err);
      assert.equal(r.json().refused, "worker-pane");
      assert.equal(r.json().terminal, "peer/t6");
      assert.equal(readFileSync(s.botsPath, "utf8"), before);
    }
  });

  for (const marks of [
    { "worker.of": ID.cap }, { "worker.role": "dev" }, { "task.lead": ID.cap },
    { "worker.template": "tpl", "worker.of": ID.cap }, { "worker.template": "tpl", "worker.role": "dev" },
  ]) {
    test(`am ${command} --except-machine refuses a bot pane marked with ${Object.keys(marks).join(" and ")}`, (t) => {
      const s = scene(t);
      s.seed(team());
      const pane = term("t5", { bot: ID.dev });
      Object.assign(pane.labels, marks);
      linkPaneGuardMachine(t, s, "peer", [pane]);
      const before = readFileSync(s.botsPath, "utf8");
      const r = s.cli(except);
      assert.equal(r.code, 1, r.err);
      assert.equal(r.json().refused, "worker-pane");
      assert.equal(r.json().terminal, "peer/t5");
      assert.equal(readFileSync(s.botsPath, "utf8"), before);
    });
  }

  test(`am ${command} --except-machine accepts a complete large linked inventory`, (t) => {
    const s = scene(t);
    s.seed(team());
    const pane = term("t5", { bot: ID.dev });
    pane.title = "x".repeat(80 * 1024);
    linkPaneGuardMachine(t, s, "peer", [pane]);
    const r = s.cli(except);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json().ignoredPanes, ignoredPeerRows(pane));
    assertRosterSaved(s, command);
  });

  for (const [onExcepted, damage, refused] of [
    [false, { paneListTimeoutFor: "bot" }, "hc-unavailable"],
    [false, { paneListReply: { terminals: [], partial: true } }, "pane-list-invalid"],
    [true, { paneListTimeoutFor: "worker.of" }, "hc-unavailable"],
  ]) {
    test(`am ${command} --except-machine refuses an incomplete direct inventory (${onExcepted ? "excepted worker scan" : refused})`, (t) => {
      const s = scene(t);
      s.seed(team());
      const peer = linkPaneGuardMachine(t, s, "peer", [term("t5", { bot: ID.dev })]);
      const remote = onExcepted ? peer : linkPaneGuardMachine(t, s, "peer-other", []);
      const linked = JSON.parse(readFileSync(remote, "utf8"));
      linked.terminals.push(onExcepted ? { ...term("t6"), labels: { "worker.of": ID.dev } } : term("t6", { bot: ID.dev }));
      writeFileSync(remote, JSON.stringify({ ...linked, ...damage }));
      changeRemovalScene(s, (state) => {
        state.machines.find((row) => row.remoteState === remote).omitPaneListFor =
          onExcepted ? `worker.of=${ID.dev}` : `bot=${ID.dev}`;
      });
      const before = readFileSync(s.botsPath, "utf8");
      const r = s.cli(except);
      assert.equal(r.code, 1, r.err);
      assert.equal(r.json().refused, refused);
      assert.equal(readFileSync(s.botsPath, "utf8"), before);
    });
  }

  test(`am ${command} --except-machine catches a handoff after reading the excepted pane`, (t) => {
    const s = scene(t);
    s.seed(team());
    linkPaneGuardMachine(t, s, "peer", [term("t5", { bot: ID.dev })]);
    const destination = linkPaneGuardMachine(t, s, "peer-other", []);
    changeRemovalScene(s, (state) => {
      state.moveAfterGet = { from: "peer/t5", to: "peer-other" };
      state.machines[1].omitPaneListFor = `bot=${ID.dev}`;
    });
    const before = readFileSync(s.botsPath, "utf8");
    const r = s.cli(except);
    assert.equal(JSON.parse(readFileSync(destination, "utf8")).terminals[0].labels.bot, ID.dev);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "pane-live");
    assert.equal(r.json().terminal, "peer-other/t5");
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  });

  for (const [name, refused, terminal] of [
    ["reports a late bot seat"],
    ["refuses a late worker seat", "worker-pane", "peer/t6"],
    ["refuses a second wave of late bot seats", "pane-list-invalid"],
    ["catches a late handoff omitted from the aggregate", "pane-live", "peer-other/t6"],
  ]) {
    test(`am ${command} --except-machine ${name}`, (t) => {
      const s = scene(t);
      s.seed(team());
      const first = term("t5", { bot: ID.dev });
      const late = term("t6", { bot: ID.dev });
      if (refused === "worker-pane") late.labels["worker.role"] = "dev";
      linkPaneGuardMachine(t, s, "peer", [first]);
      const destination = refused === "pane-live" && linkPaneGuardMachine(t, s, "peer-other", []);
      changeRemovalScene(s, (state) => {
        state.addAfterGet = { "peer/t5": late };
        if (refused === "pane-list-invalid") state.addAfterGet["peer/t6"] = term("t7", { bot: ID.dev });
        if (destination) {
          state.moveAfterGet = { from: "peer/t6", to: "peer-other" };
          state.machines[1].omitPaneListFor = `bot=${ID.dev}`;
        }
      });
      const before = readFileSync(s.botsPath, "utf8");
      const r = s.cli(except);
      assert.equal(r.code, refused ? 1 : 0, r.err);
      if (refused) {
        assert.equal(r.json().refused, refused);
        assert.equal(r.json().terminal, terminal);
        if (terminal === undefined) assert.match(r.json().error, /run the command again/i);
        if (destination) assert.deepEqual(JSON.parse(readFileSync(destination, "utf8")).terminals, [late]);
        assert.equal(readFileSync(s.botsPath, "utf8"), before);
      } else {
        assert.deepEqual(r.json().ignoredPanes, ignoredPeerRows(first, late));
        assertRosterSaved(s, command);
      }
    });
  }

  for (const [name, localId, peerId, cachedMatches, probedMatches, sameMachine] of [
    ["equal IDs with different names", localFixtureId, localFixtureId, false, false, true],
    ["no local ID and a cached-name match", null, peerFixtureId, true, false, true],
    ["no local ID and a probed-name match", null, peerFixtureId, false, true, true],
    ["no local ID and different names", null, peerFixtureId, false, false, false],
    ["no peer ID and a cached-name match", localFixtureId, null, true, false, true],
    ["no peer ID and a probed-name match", localFixtureId, null, false, true, true],
    ["no peer ID and different names", localFixtureId, null, false, false, false],
  ]) {
    test(`am ${command} --except-machine handles ${name}`, (t) => {
      const s = scene(t);
      s.seed(team());
      const pane = term("t5", { bot: ID.dev });
      const remote = linkPaneGuardMachine(t, s, "peer", [pane]);
      const linked = JSON.parse(readFileSync(remote, "utf8"));
      if (probedMatches) linked.core.name = "guard-local";
      writeFileSync(remote, JSON.stringify(linked));
      changeRemovalScene(s, (state) => {
        state.core = { id: "fakecore0000", name: "guard-local" };
        if (cachedMatches) state.machines[0].host = hostname();
      });
      seedPaneGuardIdentity(s.home, localId);
      seedPaneGuardIdentity(s.hcState().machines[0].home, peerId);
      const before = readFileSync(s.botsPath, "utf8");
      const r = s.cli(except);
      assert.equal(r.code, sameMachine ? 2 : 0, r.err);
      if (sameMachine) {
        assert.equal(r.json().refused, "usage");
        assert.equal(readFileSync(s.botsPath, "utf8"), before);
      } else {
        assert.deepEqual(r.json().ignoredPanes, ignoredPeerRows(pane));
        assertRosterSaved(s, command);
      }
    });
  }

  test(`am ${command} --except-machine accepts different IDs with both names matching and keeps IDs private`, async (t) => {
    const s = scene(t);
    s.seed(team());
    const ledger = attachFile(s.app);
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, "");
    const pane = term("t5", { bot: ID.dev });
    linkPaneGuardMachine(t, s, "peer", [pane]);
    linkPaneGuardMachine(t, s, "peer-other", []);
    changeRemovalScene(s, (state) => {
      state.core = { id: "fakecore0000", name: "peer" };
      state.machines[0].host = hostname();
    });
    const machines = s.hcState().machines;
    const seeded = new Set([...seedPaneGuardIdentity(s.home, localFixtureId),
      ...seedPaneGuardIdentity(machines[0].home, peerFixtureId)]);
    seedPaneGuardIdentity(machines[1].home, localFixtureId).forEach((path) => seeded.add(path));
    const digest = (id) => createHash("sha256").update(`automagik-pane-guard\0${id}`).digest("hex");
    const rawIds = [localFixtureId, peerFixtureId];
    const keys = rawIds.map(digest);
    const containsAny = (text, values) => values.some((value) => text.toLowerCase().replaceAll("-", "").includes(value));
    const privateReplies = new Map();
    const parse = JSON.parse;
    const parseSpy = t.mock.method(JSON, "parse", (input, ...args) => {
      const reply = parse(input, ...args);
      if (typeof input === "string" && reply?.core?.id && reply.panes && reply.workers) {
        privateReplies.set(reply.core.id, { reply, input });
      }
      return reply;
    });
    let r;
    try { r = await s.dispatch(except); }
    finally { parseSpy.mock.restore(); }
    assert.equal(r.code, 0, r.err);
    const peer = privateReplies.get("core-peer");
    assert.ok(peer, "missing decoded private reply from peer");
    assert.ok(peer.reply.machineKey === keys[1], "peer should return the domain-separated digest");
    const other = privateReplies.get("core-peer-other");
    assert.ok(other, "missing decoded private reply from the other peer");
    assert.equal(Object.hasOwn(other.reply, "machineKey"), false);
    for (const { input } of privateReplies.values()) {
      assert.ok(!containsAny(input, rawIds), "raw machine ID in private probe reply");
      assert.ok(!containsAny(input, [keys[0]]), "local machine key in private probe reply");
    }
    assert.deepEqual(r.json().ignoredPanes, ignoredPeerRows(pane));
    assertRosterSaved(s, command);
    assert.ok(!containsAny(r.out + r.err, [...rawIds, ...keys]), "machine identity in CLI output");
    assert.ok(s.calls().some(([verb]) => verb === "exec"), "missing probe argv log");
    assert.equal(readFileSync(ledger, "utf8"), "");
    const scratch = [s.root, dirname(s.env.AUTOMAGIK_HERDR_CORE_SOCKET),
      ...machines.map((m) => dirname(m.env.HC_SOCKET))];
    for (const root of scratch) {
      for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name);
        if (!entry.isFile() || seeded.has(path)) continue;
        assert.ok(!containsAny(readFileSync(path, "utf8"), [...rawIds, ...keys]), `machine identity persisted in ${path}`);
      }
    }
  });

  for (const [kind, host] of [["registered holder"], ["same-host core", hostname()], ["same-host core with a cached hostname", "old-hostname"]]) {
    test(`am ${command} --except-machine refuses a ${kind} as the exception`, (t) => {
      const s = scene(t);
      s.seed(team());
      linkPaneGuardMachine(t, s, "peer", [term("t5", { bot: ID.dev })]);
      if (!host) {
        mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
        writeFileSync(join(s.app, "automagik-herdr/holders.json"), JSON.stringify({ holders: ["peer"] }));
      } else {
        changeRemovalScene(s, (state) => {
          state.core = { id: "fakecore0000", name: "old-hostname" };
          state.machines[0].host = host;
        });
      }
      const before = readFileSync(s.botsPath, "utf8");
      const r = s.cli(except);
      assert.equal(r.code, 2, r.err);
      assert.equal(r.json().refused, "usage");
      assert.equal(readFileSync(s.botsPath, "utf8"), before);
    });
  }

  test(`am ${command} --except-machine returns a JSON refusal for unreadable holders`, (t) => {
    const s = scene(t);
    s.seed(team());
    linkPaneGuardMachine(t, s, "peer", [term("t5", { bot: ID.dev })]);
    mkdirSync(join(s.app, "automagik-herdr/holders.json"), { recursive: true });
    const before = readFileSync(s.botsPath, "utf8");
    const r = s.cli(except);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "machine-list-invalid");
    assert.match(r.json().error, /holders.*expected a regular file/i);
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  });

  test(`am ${command} --except-machine rejects invalid usage before writing`, (t) => {
    const s = scene(t);
    s.seed(team());
    linkPaneGuardMachine(t, s, "peer", []);
    linkPaneGuardMachine(t, s, "self-link", [], "fakecore0000");
    const before = readFileSync(s.botsPath, "utf8");
    for (const flags of [args.filter((arg) => arg !== "--expect-no-pane").concat("--except-machine", "peer"),
      [...except, "--except-machine", "peer"], ...["unknown", "fake", "self-link", ""].map((name) => [...args, "--except-machine", name])]) {
      const r = s.cli(flags);
      assert.equal(r.code, 2, r.err);
      assert.equal(r.json().refused, "usage");
      assert.equal(readFileSync(s.botsPath, "utf8"), before);
    }
  });

  test(`am ${command} --except-machine fails closed on unreadable core replies`, (t) => {
    const s = scene(t);
    s.seed(team());
    const remote = linkPaneGuardMachine(t, s, "peer", [term("t5", { bot: ID.dev })]);
    const original = s.hcState();
    const before = readFileSync(s.botsPath, "utf8");
    for (const [damage, refused] of [
      [{ machineListUnreadable: true }, "hc-unavailable"],
      [{ lsReply: { terminals: [], partial: true } }, "pane-list-invalid"],
      [{ failGet: ["peer/t5"] }, "hc-unavailable"],
      [{ getReply: { "peer/t5": term("peer/t5") } }, "pane-list-invalid"],
      [{ relinkOnList: { nth: 2, name: "peer", id: "new-core" } }, "machine-changed"],
    ]) {
      writeFileSync(join(s.root, "hc.log"), "");
      writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...original, ...damage }));
      const r = s.cli(except);
      assert.equal(r.code, 1, r.err);
      assert.equal(r.json().refused, refused);
      assert.equal(readFileSync(s.botsPath, "utf8"), before);
    }
    const linked = JSON.parse(readFileSync(remote, "utf8"));
    linked.core.id = "different-core";
    writeFileSync(remote, JSON.stringify(linked));
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(original));
    const r = s.cli(except);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "hc-unavailable");
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  });

  test(`am ${command} --except-machine still checks attachments and their lock`, (t) => {
    const s = removalScene(t);
    changeRemovalScene(s, (state) => { state.terminals = []; });
    linkPaneGuardMachine(t, s, "peer", [term("t5", { bot: ID.dev })]);
    const before = readFileSync(s.botsPath, "utf8");
    const ledger = attachFile(s.app);
    const attachment = readFileSync(ledger, "utf8");
    const attached = s.cli(except);
    assert.equal(attached.code, 1, attached.err);
    assert.equal(attached.json().refused, "attached");
    assert.equal(readFileSync(ledger, "utf8"), attachment);

    const lock = `${ledger}.lock`;
    const holder = `${process.pid} test-holder`;
    writeFileSync(lock, holder);
    const busy = s.cli(except, { env: { AUTOMAGIK_HERDR_LOCK_STALE_MS: "60000" } });
    assert.equal(busy.code, 1, busy.err);
    assert.equal(busy.json().refused, "ledger-busy");
    assert.equal(readFileSync(lock, "utf8"), holder);
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  });
}

for (const [command, args] of Object.entries(guardedRosterCommands)) {
  for (const [state, label, refused] of [
    ["live", "bot", "pane-live"], ["finished", "bot", "pane-exited"],
    ["live", "worker.of", "worker-pane"], ["finished", "worker.of", "worker-pane"],
  ]) {
    test(`am ${command} --expect-no-pane refuses a ${state} ${label} pane`, (t) => {
      const pane = { ...term("t5", { state }), labels: { [label]: ID.dev } };
      const s = scene(t, { terminals: [pane] });
      s.seed(team());
      const before = readFileSync(s.botsPath, "utf8");
      const r = s.cli(args);
      assert.equal(r.code, 1, r.err);
      assert.equal(r.json().refused, refused);
      assert.equal(r.json().terminal, "t5");
      assert.equal(readFileSync(s.botsPath, "utf8"), before);
      const calls = [["server", "status", "--json"], ["ls", "--all", "--label", `bot=${ID.dev}`, "--json"]];
      if (label === "worker.of") calls.push(["ls", "--all", "--label", `worker.of=${ID.dev}`, "--json"]);
      assert.deepEqual(s.calls(), calls);
    });
  }
}

test("am rm --expect-no-pane refuses an open attachment even when hc lists no panes", (t) => {
  const s = removalScene(t);
  changeRemovalScene(s, (state) => { state.terminals = []; });
  const roster = readFileSync(s.botsPath, "utf8");
  const ledger = attachFile(join(s.project, ".herdr/app-home"));
  mkdirSync(dirname(ledger), { recursive: true });
  renameSync(attachFile(s.app), ledger);
  const before = readFileSync(ledger, "utf8");
  for (const args of Object.values(guardedRosterCommands)) {
    const r = s.cli(args);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "attached");
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.equal(readFileSync(s.botsPath, "utf8"), roster);
  }
});

test("am rm --expect-no-pane checks the local pane-env app home's ledger", (t) => {
  const s = removalScene(t);
  changeRemovalScene(s, (state) => { state.terminals = []; });
  const home = join(s.root, "pane app home");
  const ledger = attachFile(home);
  mkdirSync(dirname(ledger), { recursive: true });
  renameSync(attachFile(s.app), ledger);
  writeFileSync(join(s.project, ".herdr/pane-env"), "HERDR_APP_HOME=" + home + "\n");
  const before = readFileSync(s.botsPath, "utf8");
  const attachment = readFileSync(ledger, "utf8");
  const r = s.cli(["rm", "Dev", "--expect-no-pane", "--json"], { env: { HERDR_APP_HOME: "" } });
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "attached");
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.equal(readFileSync(ledger, "utf8"), attachment);
});

test("am rm --expect-no-pane refuses a pane-env syntax error even when its app home holds an open attachment", (t) => {
  const s = removalScene(t);
  changeRemovalScene(s, (state) => { state.terminals = []; });
  const home = join(s.root, "pane app home");
  const ledger = attachFile(home);
  mkdirSync(dirname(ledger), { recursive: true });
  renameSync(attachFile(s.app), ledger);
  writeFileSync(join(s.project, ".herdr/pane-env"), `HERDR_APP_HOME=${home}\nnot a setting\n`);
  const before = readFileSync(s.botsPath);
  const r = s.cli(["rm", "Dev", "--expect-no-pane", "--json"], { env: { HERDR_APP_HOME: "" } });
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "ledger-unreadable");
  assert.match(r.err, /line 2:.*isn't KEY=value/);
  assert.deepEqual(readFileSync(s.botsPath), before);
});

for (const [name, prepare] of [
  ["a relative app home in pane-env", (path) => writeFileSync(path, "HERDR_APP_HOME=relative/home\n")],
  ["a dangling pane-env symlink", (path) => symlinkSync("missing", path)],
  ["a pane-env symlink to a regular file", (path) => {
    writeFileSync(`${path}.target`, "# valid settings\n");
    symlinkSync(`${path}.target`, path);
  }],
  ["a pane-env directory", (path) => mkdirSync(path)],
  ["invalid UTF-8 in a pane-env comment", (path) => writeFileSync(path, Buffer.from([0x23, 0xff, 0x0a]))],
  ["a pane-env file larger than 4096 bytes", (path) => writeFileSync(path, "#" + "é".repeat(2048))],
]) {
  test(`am rm --expect-no-pane refuses ${name}`, (t) => {
    const s = scene(t);
    s.seed(team());
    prepare(join(s.project, ".herdr/pane-env"));
    const before = readFileSync(s.botsPath);
    const r = s.cli(["rm", "Dev", "--expect-no-pane", "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "ledger-unreadable");
    assert.deepEqual(readFileSync(s.botsPath), before);
  });
}

test("am rm --expect-no-pane refuses ENOTDIR opening pane-env", (t) => {
  const s = scene(t);
  s.seed(team());
  const hook = join(s.root, "pane-env-enotdir.mjs");
  // Keep the roster reachable and make only the pane-env open encounter a non-directory parent.
  writeFileSync(hook, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const open = fs.openSync;
fs.openSync = (path, ...args) => open(
  path === ${JSON.stringify(join(s.project, ".herdr/pane-env"))} ? ${JSON.stringify(join(s.botsPath, "pane-env"))} : path,
  ...args);
syncBuiltinESMExports();
`);
  const before = readFileSync(s.botsPath);
  const r = s.cli(["rm", "Dev", "--expect-no-pane", "--json"], { env: { NODE_OPTIONS: `--import=${hook}` } });
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "ledger-unreadable");
  assert.match(r.err, /ENOTDIR/);
  assert.deepEqual(readFileSync(s.botsPath), before);
});

test("am rm --expect-no-pane refuses the only Main Bot even when it is the last bot", (t) => {
  const s = scene(t);
  const roster = team();
  for (const bots of [roster.bots, roster.bots.slice(0, 1)]) {
    s.seed({ ...roster, bots });
    const before = readFileSync(s.botsPath, "utf8");
    const r = s.cli(["rm", "Genie", "--expect-no-pane", "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "main");
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  }
});

test("am rm --expect-no-pane refuses failed and incomplete hc replies", (t) => {
  const s = scene(t);
  s.seed(team());
  const before = readFileSync(s.botsPath, "utf8");
  const args = ["rm", "Dev", "--expect-no-pane", "--json"];
  for (const reply of [{}, { terminals: [{ address: "t5" }] }, { terminals: [], partial: true }]) {
    changeRemovalScene(s, (state) => { state.lsReply = reply; });
    const r = s.cli(args);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "pane-list-invalid");
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  }
  exe(join(s.root, "bin", "hc"), "#!/bin/sh\nexit 1\n");
  const r = s.cli(args);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "hc-unavailable");
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
});

test("am rm --expect-no-pane refuses an hc ls failure after reaching the core", (t) => {
  const s = scene(t);
  s.seed(team());
  const hc = join(s.root, "bin", "hc");
  renameSync(hc, `${hc}-base`);
  exe(hc, '#!/bin/sh\nif [ "$1" = ls ]; then echo "pane list failed" >&2; exit 1; fi\nexec "$0-base" "$@"\n');
  const before = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["rm", "Dev", "--expect-no-pane", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "hc-unavailable");
  assert.match(r.err, /pane list failed/);
  assert.deepEqual(s.calls(), [["server", "status", "--json"]]);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
});

test("am rm --expect-no-pane refuses a held attach-ledger lock", (t) => {
  const s = scene(t);
  s.seed(team());
  const lock = `${attachFile(s.app)}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const holder = `${process.pid} test-holder`;
  writeFileSync(lock, holder);
  const before = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["rm", "Dev", "--expect-no-pane", "--json"], { env: { AUTOMAGIK_HERDR_LOCK_STALE_MS: "60000" } });
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "ledger-busy");
  assert.deepEqual(s.calls(), [["server", "status", "--json"]]);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.equal(readFileSync(lock, "utf8"), holder);
});

function checkPaneGuardLock(t, args) {
  const s = scene(t);
  s.seed(team());
  const lock = `${attachFile(s.app)}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const observed = join(s.root, "lock-at-ls");
  const hc = join(s.root, "bin", "hc");
  renameSync(hc, `${hc}-base`);
  exe(hc, `#!/bin/sh
if [ "$1" = ls ]; then
  if [ -e "${observed}" ]; then
    cmp "${lock}" "${observed}" || exit 1
  else
    cat "${lock}" > "${observed}" || exit 1
  fi
fi
exec "$0-base" "$@"
`);
  const hook = join(s.root, "assert-lock.mjs");
  // Observe the final rename in the CLI process, where polling from another process could miss it.
  writeFileSync(hook, `import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (source, destination) => {
  if (destination === ${JSON.stringify(s.botsPath)}) {
    const lock = ${JSON.stringify(lock)};
    assert.ok(fs.existsSync(lock), "attach-ledger lock missing at roster replacement");
    assert.equal(fs.readFileSync(lock, "utf8"), fs.readFileSync(${JSON.stringify(observed)}, "utf8"));
  }
  return rename(source, destination);
};
syncBuiltinESMExports();
`);
  const r = s.cli(args, { env: { NODE_OPTIONS: `--import=${hook}` } });
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(lock), false);
  return { s, result: r.json() };
}

test("am rm --expect-no-pane holds the same attach-ledger lock during both pane checks and the roster replacement", (t) => {
  const { s, result } = checkPaneGuardLock(t, guardedRosterCommands.rm);
  assert.equal(result.removed, ID.dev);
  assert.equal(s.bots().bots.some((b) => b.id === ID.dev), false);
});

test("am edit --expect-no-pane holds the same attach-ledger lock during both pane checks and the roster replacement", (t) => {
  const { s, result } = checkPaneGuardLock(t, guardedRosterCommands.edit);
  assert.equal(result.id, ID.dev);
  assert.equal(s.bots().bots.find((b) => b.id === ID.dev).planned.wave, 2);
});

test("am rm --expect-no-pane refuses an attach-ledger folder that appears during hc ls", (t) => {
  const s = scene(t);
  s.seed(team());
  const ledgerDir = dirname(attachFile(join(s.project, ".herdr/app-home")));
  const hc = join(s.root, "bin", "hc");
  renameSync(hc, `${hc}-base`);
  exe(hc, `#!/bin/sh
if [ "$1" = ls ]; then
  mkdir -p "${ledgerDir}" || exit 1
fi
exec "$0-base" "$@"
`);
  assert.equal(existsSync(ledgerDir), false);
  const before = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["rm", "Dev", "--expect-no-pane", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "ledger-changed");
  assert.equal(existsSync(ledgerDir), true);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
});

test("am rm --expect-no-pane refuses malformed and unreadable attach ledgers", (t) => {
  const s = scene(t);
  s.seed(team());
  const before = readFileSync(s.botsPath, "utf8");
  const path = attachFile(s.app);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{torn\n", { mode: 0o600 });
  const args = ["rm", "Dev", "--expect-no-pane", "--json"];
  const malformed = s.cli(args);
  assert.equal(malformed.code, 1, malformed.err);
  assert.equal(malformed.json().refused, "ledger-unreadable");
  assert.match(malformed.err, /invalid attachment row/);
  assert.equal(readFileSync(path, "utf8"), "{torn\n");
  unlinkSync(path);
  mkdirSync(path);
  const unreadable = s.cli(args);
  assert.equal(unreadable.code, 1, unreadable.err);
  assert.equal(unreadable.json().refused, "ledger-unreadable");
  assert.match(unreadable.err, /not a regular file/);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
});

test("am rm --expect-no-pane deletes only the selected row's bytes after the attachment closes", (t) => {
  const s = removalScene(t);
  changeRemovalScene(s, (state) => { state.terminals = []; });
  const [attach] = attachOf(s);
  const ledger = attachFile(s.app);
  appendFileSync(ledger, JSON.stringify({ ...attach, event: "detach" }) + "\n");
  const before = readFileSync(ledger, "utf8");
  const rows = s.bots().bots.map((row) => JSON.stringify(row).replace('"instructions":"i"', '"instructions" : "\\u0069 [},]"'));
  const roster = (entries) => `{"meta":{"bots":[1,2]},"version":1,"categories":[{"id":"eng","title":"Engineering"}],\r\n`
    + `"b\\u006fts": [\r\n\t${entries.join(",\r\n\t")}\r\n]}  \r\n`;
  writeFileSync(s.botsPath, roster(rows));
  for (const [name, id, entries] of [["Dev", ID.dev, [rows[0], rows[1], rows[3]]], ["Studio", ID.plan, rows.slice(0, 2)]]) {
    const r = s.cli(["rm", name, "--expect-no-pane", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().removed, id);
    assert.equal(readFileSync(s.botsPath, "utf8"), roster(entries));
    assert.equal(readFileSync(ledger, "utf8"), before);
  }
});

for (const args of [["rm", "Dev"], ["edit", "Dev", "--lead", "Genie"]]) {
  test(`#2357 guarded ${args[0]} leaves the former lead's open attachment alone during relabel`, (t) => {
    const s = scene(t);
    s.seed(team());
    const ledger = attachFile(s.app);
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, JSON.stringify({ v: 1, event: "attach", bot: ID.cap, project: s.project,
      terminal: "t7", core: "fakecore0000", created_ms: 1, at: new Date().toISOString(), by: "attach" }) + "\n", { mode: 0o600 });
    const before = readFileSync(ledger);

    const r = s.cli([...args, "--expect-no-pane", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.ok(s.calls().some(([verb, address]) => verb === "get" && address === "t7"));
    assert.deepEqual(labelCalls(s.calls()), []);
    assert.ok(readFileSync(ledger).equals(before), "relabel must leave the attach ledger byte-identical");

    const next = s.cli(["edit", "Captain", "--role", "updated", "--expect-no-pane", "--json"]);
    assert.equal(next.code, 1, next.err);
    assert.equal(next.json().refused, "attached");
  });
}

for (const args of [
  ["edit", "Dev", "--lead", "Genie"],
  ["rm", "Dev"],
  ["rm", "Dev", "--stop"],
  ["create", "--name", "New Dev", "--agent", "claude", "--lead", "Captain"],
  ["main", "Captain"],
]) {
  test(`#2390 am ${args.join(" ")} leaves open attachments alone during relabel`, (t) => {
    const s = scene(t);
    const file = team();
    if (args[0] === "create") file.bots = file.bots.filter((b) => b.id !== ID.dev);
    s.seed(file);
    const ledger = attachFile(s.app);
    mkdirSync(dirname(ledger), { recursive: true });
    const before = Buffer.from(JSON.stringify({ v: 1, event: "attach", bot: ID.cap, project: s.project,
      terminal: "t7", core: "fakecore0000", created_ms: 1, at: new Date().toISOString(), by: "attach" }) + "\n");
    writeFileSync(ledger, before, { mode: 0o600 });

    const r = s.cli([...args, "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.ok(s.calls().some(([verb, address]) => verb === "get" && address === "t7"));
    assert.deepEqual(labelCalls(s.calls()), [], "the missing pane cannot be relabelled");
    assert.deepEqual(readFileSync(ledger), before);

    const next = s.cli(["edit", "Captain", "--role", "updated", "--expect-no-pane", "--json"]);
    assert.equal(next.code, 1, next.err);
    assert.equal(next.json().refused, "attached");
  });
}

for (const [command, args] of Object.entries(guardedRosterCommands)) {
  test(`am ${command} --expect-no-pane refuses to overwrite a concurrent roster edit`, (t) => {
    const s = scene(t);
    s.seed(team());
    // hc answers the worker list after a concurrent edit to the roster.
    const hc = join(s.root, "bin", "hc");
    renameSync(hc, `${hc}-base`);
    exe(hc, '#!/bin/sh\ncase "$4" in worker.of=*) printf "\\n" >> .herdr/bots.json ;; esac\nexec "$0-base" "$@"\n');
    const before = readFileSync(s.botsPath, "utf8");
    const r = s.cli(args);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "roster-changed");
    assert.equal(readFileSync(s.botsPath, "utf8"), before + "\n");
  });
}

test("am rm --expect-no-pane can delete an extra Main Bot with missing ledgers", (t) => {
  const s = scene(t);
  const roster = team({ bots: team().bots.slice(0, 1) });
  s.seed({ ...roster, bots: [bot("b-ffffffffff", "main", { name: "Extra" }), ...roster.bots] });
  const r = s.cli(["rm", "Extra", "--expect-no-pane", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().removed, "b-ffffffffff");
  assert.deepEqual(s.bots(), JSON.parse(JSON.stringify(roster)));
  assert.equal(existsSync(join(s.project, ".herdr/app-home")), false);
});

test("am rm --expect-no-pane rejects pane actions, reassignment and linked edits", (t) => {
  const s = scene(t);
  s.seed(team());
  const before = readFileSync(s.botsPath, "utf8");
  const args = ["rm", "Dev", "--expect-no-pane", "--json"];
  for (const flag of ["--stop", "--detach", "--force", "--reassign-to-main"]) {
    const r = s.cli([...args, flag]);
    assert.equal(r.code, 2, r.err);
    assert.equal(r.json().refused, "usage");
  }
  const linked = s.cli([...args, "--machine", "linked"]);
  assert.equal(linked.code, 2, linked.err);
  assert.equal(linked.json().refused, "machine-unsupported");
  const lead = s.cli(["rm", "Captain", "--expect-no-pane", "--json"]);
  assert.equal(lead.code, 1, lead.err);
  assert.equal(lead.json().refused, "lead");
  assert.match(lead.err, /Give them another lead before removing this bot/);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.deepEqual(s.calls(), []);
  assert.match(s.cli(["--help"]).out, /rm <bot> --expect-no-pane/);
  assert.match(s.cli(["brief", "Genie"]).out, /am rm .* --expect-no-pane --json/);
});

test("am edit --expect-no-pane rejects pane actions and linked edits before touching the roster", (t) => {
  const s = scene(t);
  s.seed(team());
  const before = readFileSync(s.botsPath, "utf8");
  for (const flags of [["--start"], ["--stop"], ["--detach"], ["--machine", "linked"]]) {
    const r = s.cli([...guardedRosterCommands.edit, ...flags]);
    assert.equal(r.code, 2, r.err);
    assert.equal(r.json().refused, flags[0] === "--machine" ? "machine-unsupported" : "usage");
  }
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.deepEqual(s.calls(), []);
  assert.match(s.cli(["--help"]).out, /edit <bot>[\s\S]+\[--expect-no-pane\]/);
  assert.match(s.cli(["brief", "Genie"]).out, /am edit .* --expect-no-pane --json/);
});

test("am edit without the guard still saves while bot and worker panes are live", (t) => {
  const worker = { ...term("t6"), labels: { "worker.of": ID.dev } };
  const terminals = [term("t5", { bot: ID.dev }), worker];
  const s = scene(t, { terminals });
  s.seed(team());
  const r = s.cli(["edit", "Dev", "--planned-wave", "2", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(s.bots().bots.find((b) => b.id === ID.dev).planned.wave, 2);
  assert.deepEqual(s.hcState().terminals, terminals);
});

test("am stop ends a local attachment and preserves the roster and wake", (t) => {
  const s = removalScene(t);
  const roster = s.bots();
  roster.bots.find((b) => b.id === ID.dev).wake = "daily@09:30";
  s.seed(roster);
  const before = readFileSync(s.botsPath, "utf8");
  const scheduler = join(s.root, "scheduler.log");
  exe(join(s.root, "bin", "herdr-automations"), `#!/bin/sh
printf '%s\\n' "$*" >> "${scheduler}"
exit 1
`);
  const r = s.cli(["stop", "Dev", "--expect-pane", "fakecore0000/t5/1", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), { id: ID.dev, project: s.project, stopped: true, terminal: "t5" });
  assert.deepEqual(s.calls().filter(([cmd]) => cmd === "kill").map(([, pane]) => pane), ["t5"]);
  assert.ok(!s.hcState().terminals.some((p) => p.state === "live"));
  assert.equal(attachOf(s).at(-1).event, "detach");
  assert.equal(attachOf(s).at(-1).reason, "finished");
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.equal(existsSync(scheduler), false);
});

test("am history distinguishes a Stop from an Unlink", (t) => {
  const stopped = removalScene(t);
  const stop = stopped.cli(["stop", "Dev"]);
  assert.equal(stop.code, 0, stop.err);
  const unlinked = removalScene(t);
  const unlink = unlinked.cli(["detach", "Dev"]);
  assert.equal(unlink.code, 0, unlink.err);
  assert.ok(unlinked.hcState().terminals.some((p) => p.state === "live"));
  assert.match(unlinked.cli(["history", "Dev"]).out, / detached from t5 · by detach\n/);
  assert.match(stopped.cli(["history", "Dev"]).out, / stopped in t5\n/);
});

for (const [refused, options, flags] of [
  ["pane-changed", {}, ["--expect-pane", "fakecore0000/t5/99"]],
  ["pane-owner", { owner: ID.cap }, ["--force"]],
  ["working", { status: "working" }, []],
  ["blocked", { status: "blocked" }, []],
  ["status-unknown", { status: "unknown" }, []],
  ["chosen-home", { chosen: true }, ["--force", "--confirm-helpers"]],
  ["unbound-pane", {}, []],
]) {
  test(`am stop refuses ${refused} with its code and leaves the pane, ledger and roster alone`, (t) => {
    const s = removalScene(t, options);
    const roster = readFileSync(s.botsPath, "utf8");
    const path = attachFile(s.app);
    if (refused === "unbound-pane") unlinkSync(path);
    const before = existsSync(path) ? readFileSync(path, "utf8") : null;
    const r = s.cli(["stop", "Dev", ...flags, "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, refused);
    assert.equal(at(s.calls(), "kill"), -1);
    assert.equal(s.hcState().terminals[0].state, "live");
    assert.equal(existsSync(path) ? readFileSync(path, "utf8") : null, before);
    assert.equal(readFileSync(s.botsPath, "utf8"), roster);
    if (refused === "working") assert.equal(s.cli(["stop", "Dev", "--force"]).code, 0);
  });
}

test("am stop requires a matching helper count with explicit confirmation", (t) => {
  const s = removalScene(t, { helpers: [{ ...term("t7", { parent: "t5" }), die_with_parent: true }] });
  const roster = readFileSync(s.botsPath, "utf8");
  const args = ["stop", "Dev", "--force", "--json"];
  for (const flags of [[], ["--confirm-helpers", "--expect-helpers", "2"]]) {
    const r = s.cli([...args, ...flags]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "helpers");
    assert.equal(r.json().helpers, 1);
    assert.equal(at(s.calls(), "kill"), -1);
  }
  const confirmed = s.cli([...args, "--confirm-helpers", "--expect-helpers", "1"]);
  assert.equal(confirmed.code, 0, confirmed.err);
  assert.ok(!s.hcState().terminals.some((p) => p.state === "live"));
  assert.equal(readFileSync(s.botsPath, "utf8"), roster);
});

test("am stop re-reads the roster and refuses a change before killing", (t) => {
  const s = removalScene(t);
  changeRemovalScene(s, (state) => {
    state.onRead = { terminal: "t5", nth: 1, write: { path: s.botsPath, text: JSON.stringify(team()) + "\n\n" } };
  });
  const r = s.cli(["stop", "Dev", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "roster-changed");
  assert.equal(at(s.calls(), "kill"), -1);
  assert.equal(attachOf(s).at(-1).event, "attach");
});

test("am stop succeeds when the bot is not running, including after its pinned pane ends", (t) => {
  const s = scene(t);
  s.seed(team());
  const roster = readFileSync(s.botsPath, "utf8");
  const plain = s.cli(["stop", "Dev"]);
  assert.equal(plain.code, 0, plain.err);
  assert.equal(plain.out, "Dev isn't running.\n");
  const json = s.cli(["stop", "Dev", "--expect-pane", "fakecore0000/t5/1", "--json"]);
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(json.json(), { id: ID.dev, project: s.project, stopped: false, running: false });
  assert.equal(at(s.calls(), "kill"), -1);
  assert.equal(readFileSync(s.botsPath, "utf8"), roster);
});

test("am stop reports usage errors with a code", (t) => {
  const s = removalScene(t);
  for (const args of [[], ["Dev", "--detach"], ["Dev", "--unknown"], ["Dev", "--expect-pane", "t5"],
    ["Dev", "--expect-helpers", "1"], ["Dev", "--project", ""], ["Dev", "Captain"]]) {
    const r = s.cli(["stop", ...args, "--json"]);
    assert.equal(r.code, 2, r.err);
    assert.equal(r.json().refused, "usage");
  }
  assert.equal(at(s.calls(), "kill"), -1);
});

test("am parse errors treat stop as a command only in the command position", (t) => {
  const s = scene(t);
  const stop = s.cli(["--project", s.project, "stop", "Dev", "--unknown", "--json"]);
  assert.equal(stop.code, 2, stop.err);
  assert.equal(stop.json().refused, "usage");
  const rm = s.cli(["--project", "stop", "rm", "Dev", "--unknown", "--json"]);
  assert.equal(rm.code, 2, rm.err);
  assert.equal(rm.out, "");
  assert.match(rm.err, /^am: Unknown option '[^']+'[^\n]*\n\nam: Automagik Herdr's bots and updates/);
});

test("am help lists stop in the --machine header", (t) => {
  const s = scene(t);
  const help = s.cli(["--help"]);
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /--machine M --project <folder there> \.\.\.\n +[^\n]*\brm, stop, category, start,/);
});

test("am unsupported --machine hint lists stop", (t) => {
  const s = scene(t);
  const r = s.cli(["brief", "Dev", "--machine", "vm"]);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /--machine goes with [^\n]*\brm, stop, category, start,/);
});

test("am rm --stop writes the same closing row as dev", (t) => {
  const s = removalScene(t);
  const path = attachFile(s.app);
  const before = readFileSync(path, "utf8");
  const r = s.cli(["rm", "Dev", "--stop", "--json"]);
  assert.equal(r.code, 0, r.err);
  const { at } = attachOf(s).at(-1);
  assert.equal(readFileSync(path, "utf8"), before + JSON.stringify({ v: 1, event: "detach", bot: ID.dev,
    project: s.project, terminal: "t5", core: "fakecore0000", created_ms: 1, machine: null, at, by: "detach" }) + "\n");
});

for (const mode of ["stop", "detach"]) {
  test(`PR 4 local rm --${mode} closes the binding and removes the bot`, (t) => {
    const s = removalScene(t);
    const plain = s.cli(["rm", "Dev"]);
    assert.equal(plain.code, 1, plain.err);
    assert.match(plain.err, /--stop.*--detach/);
    const r = s.cli(["rm", "Dev", `--${mode}`, "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().removed, ID.dev);
    assert.equal(s.bots().bots.some((b) => b.id === ID.dev), false);
    assert.equal(attachOf(s).at(-1).event, "detach");
    assert.equal(s.calls().filter((c) => c[0] === "kill").length, mode === "stop" ? 1 : 0);
    if (mode === "detach") assert.deepEqual(s.hcState().terminals[0].labels, {});
  });
}

for (const status of ["working", "blocked"]) {
  test(`PR 4 local rm --stop refuses a ${status} pane until forced`, (t) => {
    const s = removalScene(t, { status });
    const before = s.bots();
    const r = s.cli(["rm", "Dev", "--stop", "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, status);
    assert.deepEqual(s.bots(), before);
    assert.equal(attachOf(s).at(-1).event, "attach");
    assert.equal(at(s.calls(), "kill"), -1);
    assert.equal(s.cli(["rm", "Dev", "--stop", "--force"]).code, 0);
    assert.ok(at(s.calls(), "kill", "t5") >= 0);
  });
}

for (const [kind, options, reason] of [
  ["a chosen-home worker", { chosen: true }, "chosen-home"],
  ["another bot's pane", { owner: ID.cap }, "pane-owner"],
  ["another bot's helper pane", { helpers: [{ ...term("t7", { bot: ID.cap, parent: "t5" }), die_with_parent: true }] }, "pane-owner"],
  ["a chosen-home descendant", { helpers: [chosenWorker("t7", { die: true })] }, "chosen-home"],
]) {
  test(`PR 4 local rm --stop never ends ${kind}`, (t) => {
    const s = removalScene(t, options);
    const r = s.cli(["rm", "Dev", "--stop", "--force", "--confirm-helpers", "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, reason);
    assert.equal(at(s.calls(), "kill"), -1);
    assert.ok(s.bots().bots.some((b) => b.id === ID.dev));
    assert.equal(attachOf(s).at(-1).event, "attach");
  });
}

test("PR 4 local rm --stop requires separate confirmation for helpers", (t) => {
  const helper = { ...term("t7", { parent: "t5" }), die_with_parent: true };
  const s = removalScene(t, { helpers: [helper] });
  const r = s.cli(["rm", "Dev", "--stop", "--force", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "helpers");
  assert.equal(r.json().helpers, 1);
  assert.equal(at(s.calls(), "kill"), -1);
  const changed = s.cli(["rm", "Dev", "--stop", "--confirm-helpers", "--expect-helpers", "2", "--json"]);
  assert.equal(changed.json().refused, "helpers");
  assert.equal(at(s.calls(), "kill"), -1);
  const confirmed = s.cli(["rm", "Dev", "--stop", "--confirm-helpers", "--expect-helpers", "1"]);
  assert.equal(confirmed.code, 0, confirmed.err);
  assert.ok(!s.hcState().terminals.some((p) => p.state === "live"));
});

test("PR 4 rm reassigns direct members to main in the same edit and keeps the main guard", (t) => {
  const s = scene(t);
  const before = JSON.parse(JSON.stringify(team()));
  before.bots.at(-1).lead = ID.dev;
  s.seed(before);
  const main = s.cli(["rm", "Genie", "--reassign-to-main", "--stop", "--json"]);
  assert.equal(main.code, 1, main.err);
  assert.equal(main.json().refused, "main");
  assert.deepEqual(s.bots(), before);
  const lead = s.cli(["rm", "Captain", "--json"]);
  assert.equal(lead.code, 1, lead.err);
  assert.equal(lead.json().refused, "lead");
  assert.deepEqual(s.bots(), before);
  const r = s.cli(["rm", "Captain", "--reassign-to-main", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.bots(), { ...before, bots: [before.bots[0], { ...before.bots[2], lead: ID.main }, before.bots[3]] });
});

test("rm refuses a local label-only pane in all modes before writing an attachment or roster", (t) => {
  const s = scene(t);
  s.seed(team());
  hcEdit(s, (panes) => { panes.push(term("t5", { bot: ID.dev, cwd: s.project })); });
  for (const action of [[], ["--stop"], ["--detach"]]) {
    const r = s.cli(["rm", "Dev", ...action, "--json"]);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "unbound-pane");
    assert.equal(existsSync(attachFile(s.app)), false);
    assert.deepEqual(s.bots(), JSON.parse(JSON.stringify(team())));
    assert.equal(at(s.calls(), "kill"), -1);
  }
});

for (const [kind, status, screen, refusal] of [
  ["working", "working", "", "working"],
  ["blocked", "blocked", "", "blocked"],
  ["approval", "idle", "Do you want to proceed?\n> 1. Yes\n2. No", "blocked"],
  ["rate limit", "idle", rateDialog(), "blocked"],
  ["unknown agent status", null, "", "status-unknown"],
]) {
  test(`rm checks a doomed grandchild with ${kind} before stopping`, (t) => {
    const helpers = [
      { ...term("t7", { parent: "t5" }), die_with_parent: true },
      { ...term("t8", { parent: "t7", status }), screen, die_with_parent: true },
    ];
    if (status === null) helpers[1].status = null;
    const s = removalScene(t, { helpers });
    const args = ["rm", "Dev", "--stop", "--confirm-helpers", "--expect-helpers", "2", "--json"];
    const r = s.cli(args);
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, refusal);
    assert.equal(r.json().helper, "t8");
    assert.equal(at(s.calls(), "kill"), -1);
    assert.equal(attachOf(s).at(-1).event, "attach");
    assert.deepEqual(s.bots(), JSON.parse(JSON.stringify(team())));
    assert.equal(s.cli([...args, "--force"]).code, 0);
  });
}

function changeRemovalScene(s, change) {
  const state = s.hcState();
  change(state);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
}

test("rm M1 refuses a pane whose status changed at the last screen read", (t) => {
  const s = removalScene(t);
  changeRemovalScene(s, (state) => { state.onRead = { terminal: "t5", nth: 1, status: "working" }; });
  const r = s.cli(["rm", "Dev", "--stop", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "pane-changed");
  assert.equal(at(s.calls(), "kill"), -1);
});

test("rm M2 refuses to stop its own pane with force and allows detach", (t) => {
  const s = removalScene(t);
  const opts = { env: { HC_TERMINAL_ID: "t5" } };
  const r = s.cli(["rm", "Dev", "--stop", "--force", "--json"], opts);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "own-pane");
  assert.equal(at(s.calls(), "kill"), -1);
  assert.equal(s.cli(["rm", "Dev", "--detach"], opts).code, 0);
});

test("rm M8 refuses a fresh binding for a replacement generation during confirmation", (t) => {
  const s = removalScene(t);
  const path = attachFile(s.app);
  const row = { ...attachOf(s)[0], created_ms: 99 };
  changeRemovalScene(s, (state) => {
    Object.assign(state.terminals[0], stopShell);
    state.onRead = { terminal: "t5", nth: 1, created_ms: 99, write: { path, text: JSON.stringify(row) + "\n" } };
  });
  const r = s.cli(["rm", "Dev", "--stop", "--expect-pane", "fakecore0000/t5/1", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.json().refused, "pane-changed");
  assert.equal(at(s.calls(), "kill"), -1);
  assert.equal(s.hcState().terminals[0].created_ms, 99);
  assert.deepEqual(s.bots(), JSON.parse(JSON.stringify(team())));
});

test("rm reports when the roster changes after a confirmed stop", (t) => {
  const s = removalScene(t);
  changeRemovalScene(s, (state) => {
    state.onKillWrite = { terminal: "t5", path: s.botsPath, text: JSON.stringify(team()) + "\n\n" };
  });
  const r = s.cli(["rm", "Dev", "--stop", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /The pane was stopped, but /);
  assert.equal(r.json().paneAction, "stopped");
  assert.equal(attachOf(s).at(-1).event, "detach");
  assert.deepEqual(s.bots(), JSON.parse(JSON.stringify(team())));
});
