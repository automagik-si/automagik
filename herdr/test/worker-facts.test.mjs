// RFC 0055 delivery 3: in a test home, `am worker --task` writes task.bound and worker.started,
// and `am worker done` writes worker.ended, each once, with the workers ledger's launch key, to
// <app home>/automagik-herdr/facts/ae2-<YYYY-MM-DD>.jsonl (folder 0700, file 0600).
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkKeyPath, factsPath } from "../mods/am-sidebar/aeFacts.mjs";
import { endRow, ledgerPath } from "../mods/am-sidebar/workers.js";
import { shortSocketDir } from "./scratch-project.mjs";
import { ID, doneScene, git, readFacts, scene, startOneShotTransportServer, team } from "./worker-test-helpers.mjs";

const launchOf = (row) => ({ core: row.core, terminal: row.terminal, created_ms: row.created_ms });
const dayOf = (ts) => `ae2-${new Date(ts).toISOString().slice(0, 10)}.jsonl`;

function assertPrivate(app) {
  const dir = join(app, "automagik-herdr", "facts");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  for (const { file } of readFacts(app)) assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600, file);
}

test("am worker --task and am worker done each write their ae/2 facts once, with the ledger's launch key", (t) => {
  const s = doneScene(t, { branch: "fix/gh-42-report", task: "gh-42" });
  const start = s.ledger().find((row) => row.event === "start" && row.terminal === s.terminal);
  assert.ok(Number.isSafeInteger(start.created_ms) && start.core, JSON.stringify(start));
  const launch = launchOf(start);
  const begun = readFacts(s.app);
  assert.deepEqual(begun.map((f) => f.type), ["worker.started", "task.bound"]);
  const actor = { bot: ID.dev, role: "dev", harness: "codex", machine: start.core };
  const work = { repo: null, branch: "fix/gh-42-report", task: "gh-42" };
  for (const f of begun) {
    assert.equal(f.schema, "ae/2");
    assert.equal(f.trust, "am");
    assert.equal(f.idempotency_key, f.id);
    assert.match(f.id, /^[0-9a-f]{32}$/);
    assert.equal(f.file, dayOf(f.ts));
    assert.deepEqual(f.launch, launch);
    assert.deepEqual(f.actor, actor);
    assert.deepEqual(f.work, work);
  }
  const [started, bound] = begun;
  assert.deepEqual(started.data, { agent: "codex", model: "gpt-5.5", template: null });
  assert.deepEqual(Object.keys(bound.data), ["issue", "queued_ms", "role"]);
  assert.equal(bound.data.issue, 42);
  assert.equal(bound.data.role, "dev");
  assert.ok(Number.isSafeInteger(bound.data.queued_ms) && bound.data.queued_ms <= bound.ts, JSON.stringify(bound));
  assertPrivate(s.app);

  const done = s.done();
  assert.equal(done.code, 0, done.err);
  assert.equal(s.pane(), undefined);
  const facts = readFacts(s.app);
  assert.deepEqual(facts.map((f) => f.type), ["worker.started", "task.bound", "worker.ended"]);
  const ended = facts[2];
  assert.deepEqual(ended.launch, launch);
  assert.deepEqual(ended.actor, actor);
  assert.deepEqual(ended.work, work);
  assert.equal(ended.file, dayOf(ended.ts));
  assert.deepEqual(Object.keys(ended.data), ["how", "exit_code", "signal", "restart_threshold"]);
  assert.equal(ended.data.how, "done");
  // Dev pins no restartAt, so the launch had no threshold.
  assert.equal(ended.data.restart_threshold, null);
  assert.equal(new Set(facts.map((f) => f.id)).size, 3);
  assertPrivate(s.app);
});

test("am worker done --state blocked: how blocked, and restart_threshold false under the bot's own restartAt", (t) => {
  const file = team();
  file.bots[2] = { ...file.bots[2], restartAt: 150_000 };
  const s = doneScene(t, { file });
  // No --task: the worker writes worker.started alone.
  assert.deepEqual(readFacts(s.app).map((f) => f.type), ["worker.started"]);
  const done = s.done(undefined, { state: "blocked" });
  assert.equal(done.code, 0, done.err);
  const ended = readFacts(s.app).filter((f) => f.type === "worker.ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].data.how, "blocked");
  assert.equal(ended[0].data.restart_threshold, false);
  assert.equal(ended[0].work.task, null);
});

test("a worker's facts name its repository as host/owner/repo, without the remote's credentials", (t) => {
  const s = scene(t);
  git(s.project, "remote", "add", "origin", "https://someone:FAKESECRET@forge.example.com:443/Acme/proj.git");
  const r = s.cli(["worker", "go", "--branch", "fix/gn-7-x", "--task", "gn-7", "--json"]);
  assert.equal(r.code, 0, r.err);
  const facts = readFacts(s.app);
  assert.deepEqual(facts.map((f) => f.type), ["worker.started", "task.bound", "lease.claimed"]);
  for (const f of facts) assert.equal(f.work.repo, "forge.example.com/Acme/proj");
  assert.equal(facts[1].data.issue, null);
  assert.ok(!JSON.stringify(facts).includes("FAKESECRET"));
  assert.ok(!JSON.stringify(facts).includes(s.project));
});

test("am gate record writes the worker's gate result using a keyed digest", (t) => {
  const s = doneScene(t, { branch: "fix/gh-42-gate", task: "gh-42" });
  const fromWorker = { from: s.terminal, cwd: s.worktree };
  const head = git(s.worktree, "rev-parse", "HEAD").trim();
  const words = ["node", "--test", "x"];
  const first = s.cli(["gate", "record", "--pass", "--duration-ms", "95000", "--tests", "120", "--json", "--", ...words], fromWorker);
  assert.equal(first.code, 0, first.err);
  const begun = readFacts(s.app);
  assert.deepEqual(begun.map((f) => f.type), ["worker.started", "task.bound", "gate.result"]);
  const [started, , passed] = begun;
  assert.equal(passed.trust, "agent");
  assert.deepEqual(passed.launch, started.launch);
  assert.deepEqual(passed.actor, started.actor);
  assert.deepEqual(passed.work, started.work);
  const check = passed.data.check;
  assert.match(check, /^[0-9a-f]{32}$/);
  assert.deepEqual(passed.data, { pass: true, check, head, duration_ms: 95000, tests: 120 });
  assert.deepEqual(first.json(), { recorded: true, id: passed.id, ts: passed.ts, ...passed.data });
  assert.equal(statSync(checkKeyPath(s.app)).mode & 0o777, 0o600);

  const second = s.cli(["gate", "record", "--fail", "--duration-ms", "12", "--", ...words], fromWorker);
  assert.equal(second.code, 0, second.err);
  assert.equal(second.out, `gate.result recorded: fail, head ${head.slice(0, 12)}, 12 ms.\n`);
  const facts = readFacts(s.app);
  assert.deepEqual(facts.map((f) => f.type), ["worker.started", "task.bound", "gate.result", "gate.result"]);
  const failed = facts.at(-1);
  assert.notEqual(failed.id, passed.id);
  assert.deepEqual(failed.data, { pass: false, check, head, duration_ms: 12, tests: null });
  const recorded = [passed.ts, failed.ts].map((ts) => readFileSync(factsPath(s.app, ts), "utf8")).join("");
  for (const word of ["node", "--test"]) {
    assert.ok(!recorded.includes(word), "fact lines omit gate command words");
    assert.ok(!(first.out + first.err + second.out + second.err).includes(word), "CLI output omits gate command words");
  }
});

test("am gate record refuses invalid invocations and panes without adding a fact", async (t) => {
  const s = doneScene(t);
  const fromWorker = { from: s.terminal, cwd: s.worktree };
  const begun = readFacts(s.app);
  const command = ["gate", "record"];
  const words = ["--", "gatetool", "--secret-word", "x"];
  const valid = [...command, "--pass", "--duration-ms", "1", ...words];
  const refused = (result, code, reason) => {
    assert.equal(result.code, code, result.err);
    assert.match(result.err, reason);
    for (const word of ["gatetool", "--secret-word"]) assert.ok(!(result.err + result.out).includes(word));
    assert.deepEqual(readFacts(s.app), begun);
  };
  refused(s.cli(valid, { ...fromWorker, from: null }), 1, /HC_TERMINAL_ID isn't set/);
  refused(s.cli(valid, { ...fromWorker, from: "t1" }), 1, /No worker launch for this pane/);

  const dir = shortSocketDir(t, "hw-");
  const socket = join(dir, "proxy.sock");
  const proxy = await startOneShotTransportServer(t, socket, null, { proxyStatus: { v: 1 } });
  const proxied = await s.dispatch(valid, { ...fromWorker, env: {
    HC_SOCKET: socket, HC_TERMINAL_SOCKET: socket, AUTOMAGIK_HERDR_TEST_ROOTS: `${s.env.AUTOMAGIK_HERDR_TEST_ROOTS}:${dir}`,
  } });
  refused(proxied, 1, /per-pane hc proxy, which gives no core id/);
  assert.equal(proxy.calls("proxy.status"), 1);
  assert.equal(proxy.calls("server.status"), 0);

  const start = s.ledger().find((row) => row.event === "start" && row.terminal === s.terminal);
  appendFileSync(ledgerPath(s.app), JSON.stringify(endRow({
    kind: "worker", terminal: start.terminal, core: start.core, createdMs: start.created_ms, reason: "finished",
  })) + "\n");
  refused(s.cli(valid, fromWorker), 1, /No worker launch for this pane/);

  for (const args of [
    [...command, "--pass", "--fail", "--duration-ms", "1", ...words],
    [...command, "--duration-ms", "1", ...words],
    [...command, "--pass", ...words],
    [...command, "--pass", "--duration-ms", "1", "--"],
    [...command, "--pass", "--duration-ms", "1", "--head", "abc", ...words],
    [...command, "--pass", "--duration-ms", "1", "--check", ...words],
  ]) refused(s.cli(args, fromWorker), 2, /Usage: am gate record/);
  refused(s.cli(["ls", "--fail"], fromWorker), 2, /go with am gate record only/);
});
