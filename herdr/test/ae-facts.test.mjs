// RFC 0055 delivery 3: the ae/2 facts am writes (aeFacts.mjs): the envelope, the ids, the
// repository name as the meter normalizes it, and the 0700/0600 day files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AE2, ENDED_HOW, appendFact, checkKeyPath, factId, factsDir, factsPath, gateCheck, gateCheckKey, gateResult,
  leaseClaimed, leaseReleased, leaseRenewed, monitorBlocked, monitorOverridden, normalizeRemote, repoFromRemotes, repoOf, signalText, taskBound, taskIssue,
  workerEnded, workerRestartAt, workerStarted,
} from "../mods/am-sidebar/aeFacts.mjs";

const ROW = { event: "start", kind: "worker", terminal: "t9", botId: "b-aaaaaaaaaa", task: "gh-42", branch: "fix/gh-42-x",
  agent: "codex", model: "gpt-5.5", template: null, role: "dev", core: "core0001", created_ms: 1_700_000_000_000,
  project: "/p", worktree: "/p/.claude/worktrees/fix-gh-42-x", session: "s-1", at: "2023-11-14T22:13:20.000Z" };
const LAUNCH = { core: "core0001", terminal: "t9", created_ms: 1_700_000_000_000 };
const TS = Date.UTC(2026, 11, 11, 23, 59, 59, 999);

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "ae-facts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the three facts carry ae/1's envelope with schema ae/2, the launch key and work.task, and only the RFC's data fields", () => {
  const started = workerStarted({ row: ROW, repo: "github.com/acme/app", ts: TS });
  const id = factId("worker.started", LAUNCH);
  assert.deepEqual(started, {
    schema: AE2, id, type: "worker.started", ts: TS, launch: LAUNCH,
    actor: { bot: "b-aaaaaaaaaa", role: "dev", harness: "codex", machine: "core0001" },
    work: { repo: "github.com/acme/app", branch: "fix/gh-42-x", task: "gh-42" },
    trust: "am", data: { agent: "codex", model: "gpt-5.5", template: null }, idempotency_key: id,
  });
  assert.deepEqual(Object.keys(started), ["schema", "id", "type", "ts", "launch", "actor", "work", "trust", "data", "idempotency_key"]);
  const bound = taskBound({ row: ROW, repo: null, ts: TS, queuedMs: TS - 5 });
  assert.equal(bound.type, "task.bound");
  assert.deepEqual(bound.data, { issue: 42, queued_ms: TS - 5, role: "dev" });
  assert.equal(bound.work.repo, null);
  const ended = workerEnded({ row: ROW, repo: null, ts: TS, how: "done", exitCode: null, signal: 9, threshold: null });
  assert.deepEqual(ended.data, { how: "done", exit_code: null, signal: "9", restart_threshold: null });
  assert.deepEqual(workerEnded({ row: ROW, ts: TS, how: "blocked", exitCode: 0, signal: null, threshold: 120_000 }).data,
    { how: "blocked", exit_code: 0, signal: null, restart_threshold: false });
  assert.throws(() => workerEnded({ row: ROW, ts: TS, how: "killed", threshold: null }), /unknown how/);
  assert.deepEqual(ENDED_HOW, ["done", "blocked", "replaced", "finished", "fenced"]);
  // Nothing of the row that is a path, a session or a project leaks into a fact.
  const text = JSON.stringify([started, bound, ended]);
  for (const leak of ["/p", "s-1", "worktrees", "2023-11-14"]) assert.ok(!text.includes(leak), leak);
});

test("a fact's id is its type and launch key: the same on a retry, another for another type or launch", () => {
  const a = workerStarted({ row: ROW, ts: TS });
  const again = workerStarted({ row: { ...ROW, model: "other" }, ts: TS + 1000 });
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.equal(again.id, a.id);
  assert.notEqual(taskBound({ row: ROW, ts: TS }).id, a.id);
  for (const change of [{ core: "core0002" }, { terminal: "t10" }, { created_ms: ROW.created_ms + 1 }]) {
    assert.notEqual(workerStarted({ row: { ...ROW, ...change }, ts: TS }).id, a.id, JSON.stringify(change));
  }
  // A launch with no full key gets no fact.
  for (const missing of [{ core: null }, { terminal: "" }, { created_ms: null }]) {
    assert.equal(workerStarted({ row: { ...ROW, ...missing }, ts: TS }), null, JSON.stringify(missing));
  }
});

test("task.bound's issue is a forge issue's number, null for a Genie task", () => {
  assert.deepEqual(["gh-1415", "gl-231", "gn-42", "gh-", "gh-1x", "fix-12", "12", null].map(taskIssue),
    [1415, 231, null, null, null, null, null, null]);
});

test("a signal is a number or a short name as a string, else null; a worker's threshold is its bot's own restartAt", () => {
  assert.deepEqual([9, "SIGTERM", "a b", "", null, 1.5].map(signalText), ["9", "SIGTERM", null, null, null, null]);
  assert.equal(workerRestartAt({ restartAt: 180_000 }), 180_000);
  assert.equal(workerRestartAt({ kind: "main" }), null);
  assert.equal(workerRestartAt({ restartAt: 0 }), null);
  assert.equal(workerRestartAt(null), null);
});

test("the repository is host/owner/repo as the meter names it, never a credential or a local path", async () => {
  assert.equal(normalizeRemote("https://someone:ghp_FAKESECRET123@forge.example.com/Acme/App.git?token=FAKE#frag"), "forge.example.com/Acme/App");
  assert.equal(normalizeRemote("https://oauth2:FAKE@gitlab.example.com:8443/group/sub/app"), "gitlab.example.com/group/sub/app");
  assert.equal(normalizeRemote("ssh://git@Example.COM:2222/acme/app.git"), "example.com/acme/app");
  assert.equal(normalizeRemote("git@forge.example.com:acme/app.git"), "forge.example.com/acme/app");
  assert.equal(normalizeRemote("deploy:FAKE@host.example:acme/app"), "host.example/acme/app");
  for (const local of ["/srv/git/app.git", "../app", "file:///srv/git/app.git", "", "https://host.example/"]) {
    assert.equal(normalizeRemote(local), null, local);
  }
  const remotes = "remote.fork.url /srv/fork.git\nremote.up.url git@forge.example.com:up/app.git\nremote.origin.url https://forge.example.com/acme/app\n";
  assert.equal(repoFromRemotes(remotes), "forge.example.com/acme/app");
  assert.equal(repoFromRemotes("remote.fork.url /srv/fork.git\nremote.up.url git@forge.example.com:up/app.git\n"), "forge.example.com/up/app");
  assert.equal(repoFromRemotes(""), null);
  assert.equal(await repoOf("/p", async () => remotes), "forge.example.com/acme/app");
  assert.equal(await repoOf("/p", async () => null), null);
  assert.equal(await repoOf("/p", async () => { throw new Error("no git"); }), null);
  assert.equal(await repoOf("relative", async () => remotes), null);
});

test("facts go one line each to the UTC day's file, the folder 0700 and the file 0600, narrowed when wider", (t) => {
  const app = home(t);
  const f = workerStarted({ row: ROW, ts: TS });
  assert.equal(factsPath(app, TS), join(app, "automagik-herdr/facts/ae2-2026-12-11.jsonl"));
  assert.equal(appendFact(app, f), null);
  assert.equal(appendFact(app, taskBound({ row: ROW, ts: TS + 1, queuedMs: TS })), null);
  assert.equal(appendFact(app, workerEnded({ row: ROW, ts: TS + 1, how: "done", threshold: null })), null);
  assert.deepEqual(readdirSync(factsDir(app)).sort(), ["ae2-2026-12-11.jsonl", "ae2-2026-12-12.jsonl"]);
  const day = readFileSync(factsPath(app, TS), "utf8");
  assert.deepEqual(day.split("\n"), [JSON.stringify(f), ""]);
  assert.equal(statSync(factsDir(app)).mode & 0o777, 0o700);
  assert.equal(statSync(factsPath(app, TS)).mode & 0o777, 0o600);
  chmodSync(factsDir(app), 0o755);
  chmodSync(factsPath(app, TS), 0o664);
  assert.equal(appendFact(app, f), null);
  assert.equal(statSync(factsDir(app)).mode & 0o777, 0o700);
  assert.equal(statSync(factsPath(app, TS)).mode & 0o777, 0o600);
  assert.equal(readFileSync(factsPath(app, TS), "utf8").split("\n").length, 3);
});

test("a fact is never written through a symlink, and a launch with no key writes nothing", (t) => {
  const app = home(t);
  assert.equal(appendFact(app, null), "it has no launch key");
  const elsewhere = join(app, "elsewhere");
  mkdirSync(elsewhere);
  mkdirSync(join(app, "automagik-herdr"));
  symlinkSync(elsewhere, factsDir(app));
  assert.match(appendFact(app, workerStarted({ row: ROW, ts: TS })), /isn't a folder/);
  assert.deepEqual(readdirSync(elsewhere), []);
  unlinkSync(factsDir(app));
  mkdirSync(factsDir(app), { mode: 0o700 });
  const target = join(elsewhere, "target");
  writeFileSync(target, "");
  symlinkSync(target, factsPath(app, TS));
  assert.ok(appendFact(app, workerStarted({ row: ROW, ts: TS })));
  assert.equal(readFileSync(target, "utf8"), "");
});

test("fact ids retain delivery 3 identity and accept extra identity parts", () => {
  const type = "worker.started";
  const oldId = createHash("sha256").update("ae/2\x1fworker.started\x1fcore0001\x1ft9\x1f1700000000000\x1f")
    .digest("hex").slice(0, 32);
  assert.equal(factId(type, LAUNCH), oldId);
  const extended = factId(type, LAUNCH, "extra");
  assert.notEqual(extended, oldId);
  assert.equal(factId(type, LAUNCH, "extra"), extended);
});

const GATE = { row: ROW, repo: null, ts: TS, pass: true, check: "a".repeat(32), head: "b".repeat(40), durationMs: 95000 };
const MONITOR = { row: ROW, ts: TS, seq: 0, source: "hc_proxy", ruleId: "method", ruleClass: "allow_list" };

test("gate.result has agent trust, its own identity and integer counts", () => {
  const f = gateResult(GATE);
  assert.deepEqual(Object.keys(f), ["schema", "id", "type", "ts", "launch", "actor", "work", "trust", "data", "idempotency_key"]);
  assert.equal(f.type, "gate.result");
  assert.equal(f.trust, "agent");
  assert.deepEqual(Object.keys(f.data), ["pass", "check", "head", "duration_ms", "tests"]);
  assert.deepEqual(f.data, { pass: true, check: GATE.check, head: GATE.head, duration_ms: 95000, tests: null });
  assert.notEqual(gateResult({ ...GATE, ts: TS + 1 }).id, f.id);
  assert.notEqual(gateResult({ ...GATE, check: "c".repeat(32) }).id, f.id);
  for (const n of [-1, 1.5]) {
    assert.throws(() => gateResult({ ...GATE, durationMs: n }), /invalid durationMs/);
    assert.throws(() => gateResult({ ...GATE, tests: n }), /invalid tests/);
  }
});

test("gate checks use a stable private key and keep command words out of digests and errors", (t) => {
  const app = home(t);
  const otherApp = home(t);
  const key = gateCheckKey(app);
  const keyPath = checkKeyPath(app);
  const keyInfo = statSync(keyPath);
  assert.equal(keyInfo.mode & 0o777, 0o600);
  const keyText = readFileSync(keyPath, "utf8");
  assert.ok(/^[0-9a-f]{64}\n$/.test(keyText), "the key file holds 32 hex-encoded bytes");
  assert.ok(key.equals(gateCheckKey(app)), "the same app home reuses its key");
  assert.equal(statSync(keyPath).ino, keyInfo.ino);

  const words = ["private-command", "private-argument"];
  const check = gateCheck(key, words);
  assert.match(check, /^[0-9a-f]{32}$/);
  assert.equal(gateCheck(key, words), check);
  assert.notEqual(gateCheck(key, ["other-command"]), check);
  const otherKey = gateCheckKey(otherApp);
  assert.notEqual(gateCheck(otherKey, words), check);
  assert.notEqual(gateCheck(key, ["a b"]), gateCheck(key, ["a", "b"]));
  for (const word of words) assert.ok(!check.includes(word));
  assert.ok(!check.includes(keyText.trim()));

  const rejectsKey = (reason) => assert.throws(() => gateCheckKey(app), (err) => {
    assert.match(err.message, reason);
    for (const word of words) assert.ok(!err.message.includes(word));
    assert.ok(!err.message.includes(keyText.trim()));
    return true;
  });
  chmodSync(keyPath, 0o640);
  rejectsKey(/accessible by group or others/);
  assert.equal(statSync(keyPath).mode & 0o777, 0o640);
  assert.ok(readFileSync(keyPath, "utf8") === keyText, "the group-readable key is untouched");
  chmodSync(keyPath, 0o600);
  const malformed = "invalid key";
  writeFileSync(keyPath, malformed);
  rejectsKey(/malformed/);
  assert.equal(readFileSync(keyPath, "utf8"), malformed);

  unlinkSync(keyPath);
  symlinkSync(checkKeyPath(otherApp), keyPath);
  try {
    rejectsKey(/must not be a symlink/);
    assert.equal(readlinkSync(keyPath), checkKeyPath(otherApp));
    assert.ok(otherKey.equals(gateCheckKey(otherApp)), "the symlink target is untouched");
  } finally {
    unlinkSync(keyPath);
  }
  assert.deepEqual(readdirSync(dirname(keyPath)), []);
  assert.deepEqual(readdirSync(dirname(checkKeyPath(otherApp))), ["gate-check.key"]);
});

test("monitor facts carry a closed rule and a sequence in their identity", () => {
  const f = monitorBlocked(MONITOR);
  assert.equal(f.type, "monitor.blocked");
  assert.equal(f.trust, "am");
  assert.equal(f.work.repo, null);
  assert.deepEqual(f.data, { source: "hc_proxy", rule_id: "method", class: "allow_list", by: "hc_proxy", step: null });
  assert.notEqual(monitorBlocked({ ...MONITOR, seq: 1 }).id, f.id);
  assert.notEqual(monitorBlocked({ ...MONITOR, ts: TS + 1 }).id, f.id);
  const override = monitorOverridden({ ...MONITOR, by: "lead", step: "doc.set" });
  assert.equal(override.type, "monitor.overridden");
  assert.equal(override.trust, "am");
  assert.equal(override.data.by, "lead");
  assert.equal(override.data.step, "doc.set");
});

const LEASE = { row: ROW, repo: "github.com/acme/app", ts: TS, epoch: 2, expiresMs: TS + 2000,
  claimedMs: TS - 100, turn: 4, reason: "done", resume: false };

test("lease facts identify retries, later renewals and a resume", () => {
  const claimed = leaseClaimed(LEASE);
  assert.deepEqual(claimed.data, { epoch: 2, expires_ms: TS + 2000, resume: false, fenced: null });
  const resumed = leaseClaimed({ ...LEASE, claimedMs: TS, resume: true });
  assert.equal(resumed.data.fenced, null);
  assert.equal(resumed.data.resume, true);
  assert.notEqual(resumed.id, claimed.id);
  assert.notEqual(leaseRenewed(LEASE).id, leaseRenewed({ ...LEASE, ts: TS + 1 }).id);
  for (const build of [leaseClaimed, leaseRenewed, leaseReleased]) {
    const f = build(LEASE);
    assert.equal(build({ ...LEASE }).id, f.id);
    assert.equal(f.idempotency_key, f.id);
    assert.equal(f.trust, "am");
    assert.equal(f.work.task, ROW.task);
    assert.deepEqual(f.launch, LAUNCH);
    for (const task of [undefined, ""]) assert.equal(build({ ...LEASE, row: { ...ROW, task } }), null);
    assert.throws(() => build({ ...LEASE, epoch: -1 }), /invalid integer/);
    assert.throws(() => build({ ...LEASE, ts: -1 }), /invalid integer/);
  }
  assert.throws(() => leaseReleased({ ...LEASE, reason: "unknown" }), /unknown reason/);
});

test("the new facts have the data keys in the ae/2 examples", () => {
  for (const [name, f] of [
    ["gate-result", gateResult(GATE)],
    ["monitor-blocked", monitorBlocked(MONITOR)],
    ["monitor-overridden", monitorOverridden({ ...MONITOR, by: "lead" })],
    ["lease-claimed", leaseClaimed(LEASE)],
    ["lease-claimed-resume", leaseClaimed({ ...LEASE, resume: true })],
    ["lease-renewed", leaseRenewed(LEASE)],
    ["lease-released", leaseReleased(LEASE)],
  ]) {
    const file = new URL("../../meter/schema/ae/v2/examples/" + name + ".json", import.meta.url);
    const keys = Object.keys(JSON.parse(readFileSync(file, "utf8")).data);
    if (name === "monitor-overridden") keys.push("step");
    assert.deepEqual(Object.keys(f.data), keys, name);
  }
});
