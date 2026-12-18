// CLI lease cases run against the worker scenes' scratch core and hc connect fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  INDEX_NAME, bindDecision, claimDecision, firstLease, indexWith, leaseName, leasePassLockPath, readShadow,
} from "../mods/am-sidebar/leases.mjs";
import { ID, doneScene, git, hcStateExtra, readFacts, scene } from "./worker-test-helpers.mjs";

const repo = "forge.example.com/acme/repo";
const task = "gh-42";
const name = leaseName(repo, task);
const addRemote = (s) => git(s.project, "remote", "add", "origin", `https://${repo}.git`);
const facts = (s) => readFacts(s.app).filter((fact) => fact.type.startsWith("lease."));
const shadow = (s) => readShadow(s.app);
const doc = (s, id = name) => s.hcState().docs?.[id];
const worker = (s, { id = task, suffix = "one", role = "dev" } = {}) => s.cli([
  "worker", "work on the task", "--branch", `fix/${id}-${suffix}`, "--task", id, "--role", role,
  ...(role === "dev" ? [] : ["--lead", ID.cap]), "--json",
]);
const pass = (s, options) => s.cli(["lease", "pass", "--json"], options);
function patchPane(s, address, patch) {
  const state = s.hcState();
  Object.assign(state.terminals.find((t) => t.address === address), patch);
  hcStateExtra(s, { terminals: state.terminals });
}

test("the writer gets a bound lease, a second live writer only logs a shadow refusal, and a review starts lease-free", (t) => {
  const s = scene(t);
  addRemote(s);
  const first = worker(s);
  assert.equal(first.code, 0, first.err);
  const bound = doc(s);
  const launch = s.ledger().find((row) => row.event === "start" && row.terminal === first.json().terminal);
  assert.equal(bound.value.epoch, 1);
  assert.equal(bound.value.state, "held");
  assert.deepEqual([bound.value.holder.terminal, bound.value.holder.created_ms], [launch.terminal, launch.created_ms]);
  assert.deepEqual(doc(s, INDEX_NAME).value.leases[name], { repo, task });
  assert.deepEqual(facts(s).map((f) => [f.type, f.data.resume, f.data.fenced]), [["lease.claimed", false, null]]);

  // Separate roles and worktrees satisfy the existing terminal-name and worktree guards.
  const second = worker(s, { suffix: "two", role: "fix" });
  assert.equal(second.code, 0, second.err);
  assert.deepEqual(Object.keys(second.json()).sort(), Object.keys(first.json()).sort());
  assert.doesNotMatch(second.err, /lease|would_refuse/i);
  assert.deepEqual(doc(s), bound);
  assert.equal(facts(s).length, 1);
  assert.deepEqual(shadow(s).map((entry) => [entry.kind, entry.holder_ended]), [["would_refuse", false]]);
  const shown = s.cli(["lease", "show", task]);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /1 would-be refusals/);
  const listed = s.cli(["lease", "show", "--json"]);
  assert.equal(listed.code, 0, listed.err);
  assert.equal(listed.json().shadow.would_refuse.length, 1);
  assert.deepEqual(listed.json().leases.map((row) => row.name), [name]);

  const review = worker(s, { id: "gh-43", role: "review" });
  assert.equal(review.code, 0, review.err);
  assert.equal(doc(s, leaseName(repo, "gh-43")), undefined);
  assert.equal(shadow(s).length, 1);
});

test("an expired live holder is logged as a would-be stop and is still running", (t) => {
  const s = scene(t);
  addRemote(s);
  const first = worker(s);
  assert.equal(first.code, 0, first.err);
  const state = s.hcState();
  state.docs[name].value.expires_ms = 1;
  hcStateExtra(s, { docs: state.docs });
  const second = worker(s, { suffix: "two", role: "fix" });
  assert.equal(second.code, 0, second.err);
  assert.equal(doc(s).value.epoch, 2);
  assert.deepEqual(shadow(s).map((entry) => [entry.kind, entry.holder.terminal]), [["would_fence", first.json().terminal]]);
  assert.equal(s.hcState().terminals.find((pane) => pane.address === first.json().terminal).state, "live");
  assert.equal(s.calls().filter(([verb]) => verb === "kill").length, 0);
});

// doneScene starts the worker before returning the checkout. Set the remote and give its
// already-running launch the same held document the claim and bind would have produced.
function doneLeaseScene(t) {
  const s = doneScene(t, { branch: `fix/${task}-report`, task });
  addRemote(s);
  const row = s.ledger().find((r) => r.event === "start" && r.terminal === s.terminal);
  const now = Date.now();
  const claim = { claim: "done-scene", core: row.core, bot: row.botId, queuedMs: now, now };
  const { write } = claimDecision(firstLease({ repo, task, branch: row.branch }), claim);
  const value = bindDecision(write, { ...claim, terminal: row.terminal, createdMs: row.created_ms });
  hcStateExtra(s, { docs: { [name]: { value, version: 3 }, [INDEX_NAME]: { value: indexWith(null, name, repo, task), version: 1 } } });
  return s;
}

for (const reason of ["done", "blocked"]) {
  test(`worker done releases its own launch as ${reason}`, (t) => {
    const s = doneLeaseScene(t);
    const done = s.done(undefined, { state: reason });
    assert.equal(done.code, 0, done.err);
    assert.equal(doc(s).value.state, "released");
    assert.equal(doc(s).value.released.reason, reason);
    assert.deepEqual(facts(s).map((f) => [f.type, f.data.reason]), [["lease.released", reason]]);
  });
}

test("lease pass releases finished and rate-limited launches, renews a rising turn and is idle on the next pass", (t) => {
  const s = scene(t);
  addRemote(s);
  const [ended, rising, limited] = ["gh-42", "gh-43", "gh-44"].map((id) => {
    const r = worker(s, { id });
    assert.equal(r.code, 0, r.err);
    return r.json().terminal;
  });
  s.finish(ended);
  patchPane(s, rising, { status: { state: "idle" }, turn: 2 });
  patchPane(s, limited, { status: { state: "idle" },
    screen: "Rate limit reached\nYou have reached your usage limit.\nTry again later.\n❯ 1. Wait until it resets\n  2. Upgrade your plan\n" });
  const result = pass(s);
  assert.equal(result.code, 0, result.err);
  const out = result.json();
  assert.equal(out.ran, true);
  assert.equal(out.leases, 3);
  assert.deepEqual(out.renewed.map((entry) => entry.task), ["gh-43"]);
  assert.deepEqual(out.released.map((entry) => [entry.task, entry.reason]), [["gh-42", "ended"], ["gh-44", "rate_limited"]]);
  assert.deepEqual(out.failed, []);
  const before = facts(s);
  assert.deepEqual(before.slice(3).map((f) => f.type), ["lease.released", "lease.renewed", "lease.released"]);
  const again = pass(s);
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(again.json().released, []);
  assert.deepEqual(again.json().renewed, []);
  assert.deepEqual(facts(s), before);

  hcStateExtra(s, { docs: { [INDEX_NAME]: { version: 2, value: { v: 2, leases: {} } } } });
  assert.equal(pass(s).code, 1);
  assert.equal(s.cli(["lease", "pass", "extra"]).code, 2);
});

test("lease pass exits successfully when the core is unavailable or another pass holds the lock", (t) => {
  const s = scene(t);
  const down = pass(s, { env: { HC_FAKE_CUTOFF_STATUS: { statusMode: "malformed" } } });
  assert.equal(down.code, 0, down.err);
  assert.deepEqual(down.json(), { ran: false, reason: "no_core" });
  const lock = leasePassLockPath(s.app);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, `${process.pid} fixture`);
  const locked = pass(s);
  assert.equal(locked.code, 0, locked.err);
  assert.deepEqual(locked.json(), { ran: false, reason: "locked" });
});

for (const [condition, why] of [["noDocSet", "refused"], ["connectHang", "timeout"]]) {
  test(`${condition} leaves worker start and done outputs alone and only logs the skipped step`, (t) => {
    const normal = scene(t);
    addRemote(normal);
    const expectedStart = worker(normal);
    assert.equal(expectedStart.code, 0, expectedStart.err);
    const s = scene(t);
    addRemote(s);
    hcStateExtra(s, { [condition]: true });
    const started = worker(s);
    assert.equal(started.code, expectedStart.code, started.err);
    assert.deepEqual(Object.keys(started.json()).sort(), Object.keys(expectedStart.json()).sort());
    assert.equal(started.err.replaceAll(s.root, "<scene>"), expectedStart.err.replaceAll(normal.root, "<scene>"));
    assert.deepEqual(facts(s), []);
    assert.deepEqual(shadow(s).map((entry) => [entry.kind, entry.step, entry.why]), [["skipped", "claim", why]]);

    const normalDone = doneLeaseScene(t);
    const expectedDone = normalDone.done();
    assert.equal(expectedDone.code, 0, expectedDone.err);
    const retiring = doneLeaseScene(t);
    hcStateExtra(retiring, { [condition]: true });
    const done = retiring.done();
    assert.equal(done.code, expectedDone.code, done.err);
    assert.deepEqual(Object.keys(done.json()).sort(), Object.keys(expectedDone.json()).sort());
    assert.equal(done.err.replaceAll(retiring.root, "<scene>"), expectedDone.err.replaceAll(normalDone.root, "<scene>"));
    assert.deepEqual(facts(retiring), []);
    assert.deepEqual(shadow(retiring).map((entry) => [entry.kind, entry.step, entry.why]), [["skipped", "release", why]]);
  });
}

test("without a normalizable remote the worker never calls hc connect and show exits 2", (t) => {
  const s = scene(t);
  const result = worker(s);
  assert.equal(result.code, 0, result.err);
  assert.equal(s.cli(["lease", "show", task]).code, 2);
  assert.ok(!s.calls().some(([verb]) => verb === "connect"));
  assert.deepEqual(facts(s), []);
  assert.deepEqual(shadow(s), []);
});

test("lease pass resumes a no-status pane released as blocked when its screen changes", (t) => {
  const s = scene(t);
  addRemote(s);
  const started = worker(s);
  assert.equal(started.code, 0, started.err);
  const terminal = started.json().terminal;
  patchPane(s, terminal, { status: null, turn: 0, screen: "Do you want to proceed?\n[y/n]\n" });
  const first = pass(s);
  assert.equal(first.code, 0, first.err);
  assert.deepEqual(first.json().released.map((entry) => [entry.task, entry.reason]), [[task, "blocked"]]);
  assert.equal(doc(s).value.state, "released");

  patchPane(s, terminal, { screen: "continuing work on the fix\n" });
  const second = pass(s);
  assert.equal(second.code, 0, second.err);
  assert.deepEqual(second.json().resumed.map((entry) => [entry.task, entry.terminal]), [[task, terminal]]);
  assert.equal(doc(s).value.state, "held");
  const resumes = facts(s).filter((fact) => fact.type === "lease.claimed" && fact.data.resume === true);
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].data.fenced, null);
});
