import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DOC_NAME } from "../mods/am-sidebar/docGet.mjs";
import {
  LEASE_MS, PENDING_MS, RETIRE_MS, appendShadow, bindDecision, claimDecision, derivedState, firstLease, indexShape, indexWith,
  indexWithout, leaseName, leaseShape, passDecision, readShadow, releaseDecision, releaseReason, screenDigest, shadowPath,
  startFailedDecision,
} from "../mods/am-sidebar/leases.mjs";
import { scratchRoot } from "./scratch-project.mjs";

const repo = "forge.example.com/acme/repo";
const task = "gh-42";
const branch = "work/gh-42";
const now = RETIRE_MS * 2;
const first = firstLease({ repo, task, branch });
const claim = { claim: "claim", core: "core", bot: "b-aaaaaaaaaa", branch, queuedMs: now - 20, now };
const pending = claimDecision(first, claim).write;
const launch = { claim: claim.claim, core: claim.core, terminal: "t9", createdMs: now + 5, turn: 1 };
const held = bindDecision(pending, launch);
const release = (reason, ms = now) => releaseDecision(held, { ...launch, reason, now: ms });
const pane = (status = { state: "idle" }, turn = 1, createdMs = launch.createdMs) => ({
  state: "live", get: { created_ms: createdMs, status, turn },
});
const rateScreen = "Rate limit reached\nYou have reached your usage limit.\nTry again later.\n❯ 1. Wait until it resets\n  2. Upgrade your plan\n";

test("names are stable, fit the core limit and distinguish repositories and tasks", () => {
  const name = leaseName(repo, task);
  assert.equal(name.length, 32);
  assert.match(name, DOC_NAME);
  assert.match(name, /^am-lease-[0-9a-f]{23}$/);
  assert.equal(name, leaseName(repo, task));
  assert.notEqual(name, leaseName(repo + "2", task));
  assert.notEqual(name, leaseName(repo, "gh-43"));
  assert.equal(first.issue, 42);
  assert.deepEqual(leaseShape(first, repo, task), { ok: true });
  assert.deepEqual(leaseShape(first, repo, "gh-43"), { ok: false, why: "other_task" });
  assert.deepEqual(leaseShape({ ...first, v: 2 }, repo, task), { ok: false, why: "unreadable" });
});

test("an index rewrite bumps the version even for the same entry, and removal leaves its input intact", () => {
  const name = leaseName(repo, task);
  const empty = indexShape(null).index;
  assert.deepEqual(empty, { v: 1, leases: {} });
  assert.deepEqual(indexShape({ v: 1, leases: [] }), { ok: false });
  const withLease = indexWith(empty, name, repo, task);
  assert.deepEqual(withLease.leases[name], { repo, task });
  const rewrite = indexWith(withLease, name, repo, task);
  assert.notEqual(rewrite, withLease);
  assert.deepEqual(rewrite, withLease);
  assert.deepEqual(indexWithout(withLease, name), empty);
  assert.equal(indexWithout(empty, name), undefined);
  assert.ok(Object.hasOwn(withLease.leases, name));
});

test("claim decisions preserve live and fencing leases and log only bound, unconfirmed takeovers", () => {
  const initial = claimDecision(first, claim);
  assert.deepEqual(initial, { write: pending, wouldFence: false, oldHolder: null });
  assert.equal(pending.epoch, 1);
  assert.equal(pending.expires_ms, now + LEASE_MS);
  assert.equal(pending.holder.terminal, null);
  assert.equal(pending.holder.created_ms, null);
  for (const value of [held, pending, { ...held, state: "fencing" }]) {
    assert.deepEqual(claimDecision(value, claim), { refuse: true, state: value.state, holder: value.holder, epoch: 1 });
  }
  for (const value of [null, { ...first, state: "retired" }]) assert.deepEqual(claimDecision(value, claim), { abort: "conflict" });
  for (const value of [{ ...held, expires_ms: now }, release("done")]) {
    for (const holderEnded of [true, false, null]) {
      const d = claimDecision(value, { ...claim, holderEnded });
      assert.equal(d.write.epoch, 2);
      assert.equal(d.write.state, "held");
      assert.equal(d.wouldFence, holderEnded !== true);
      assert.equal(d.oldHolder, holderEnded === true ? null : held.holder);
    }
  }
  assert.equal(claimDecision({ ...pending, expires_ms: now }, claim).wouldFence, false);
});

test("bind, start failure and release affect only the matching claim or launch", () => {
  assert.deepEqual(held.holder, { ...pending.holder, terminal: "t9", created_ms: now + 5, turn: 1 });
  assert.equal(bindDecision(pending, { ...launch, turn: -1 }).holder.turn, 0);
  assert.equal(bindDecision(pending, { ...launch, core: "other" }), undefined);
  assert.equal(bindDecision(held, launch), undefined);
  assert.equal(startFailedDecision(pending, { claim: "other", now }), undefined);
  assert.equal(startFailedDecision(held, { claim: claim.claim, now }), undefined);
  assert.deepEqual(startFailedDecision(pending, { claim: claim.claim, now }).released, { reason: "ended", ms: now });
  assert.equal(releaseDecision(held, { ...launch, createdMs: now, reason: "done", now }), undefined);
  assert.deepEqual(release("done").released, { reason: "done", ms: now });
  assert.deepEqual(derivedState(held, now), { state: "held", expires_in_ms: LEASE_MS });
  assert.deepEqual(derivedState(held, now + LEASE_MS), { state: "expired", expires_in_ms: 0 });
  assert.deepEqual(derivedState(release("done"), now), { state: "released", expires_in_ms: null });
});

test("release reasons prefer rate limit, reported auth, blocked, then restart threshold", () => {
  const auth = { status: { state: "blocked", kind: "auth" } };
  const blocked = { status: { state: "blocked", kind: "permission" } };
  const working = { status: { state: "working" } };
  assert.equal(releaseReason({ get: auth, screen: rateScreen, overThreshold: true }), "rate_limited");
  assert.equal(releaseReason({ get: auth, screen: "Do you want to proceed?", overThreshold: true }), "sign_in");
  assert.equal(releaseReason({ get: blocked, overThreshold: true }), "blocked");
  assert.equal(releaseReason({ screen: "Are you sure?\n[y/n]", overThreshold: true }), "blocked");
  assert.equal(releaseReason({ get: working, screen: rateScreen, overThreshold: true }), "restart_threshold");
  assert.equal(releaseReason({ screen: "Sign in to continue" }), null);
});

test("the pass renews active launches, leaves idle launches alone and releases ended launches", () => {
  const at = now + 3000;
  const decide = (value, hc) => passDecision(value, { hc, now: at });
  for (const hc of [pane({ state: "working" }), pane({ state: "idle" }, 2)]) {
    const d = decide(held, hc);
    assert.equal(d.action, "renew");
    assert.equal(d.turn, hc.get.turn);
    assert.equal(d.write.expires_ms, at + LEASE_MS);
    assert.equal(d.write.epoch, held.epoch);
  }
  assert.deepEqual(decide(held, pane()), { action: "unchanged" });
  assert.deepEqual(decide(held, { state: "unknown" }), { action: "unknown" });
  for (const hc of [{ state: "gone" }, { state: "finished" }, pane(null, 1, now)]) {
    const d = decide(held, hc);
    assert.equal(d.action, "release");
    assert.equal(d.fact, true);
    assert.deepEqual(d.write.released, { reason: "ended", ms: at });
  }
  assert.deepEqual(passDecision(pending, { now: now + PENDING_MS }), { action: "unchanged" });
  const lapsed = passDecision(pending, { now: now + PENDING_MS + 1 });
  assert.equal(lapsed.action, "release");
  assert.equal(lapsed.reason, "ended");
  assert.equal(lapsed.fact, false);
});

test("the pass resumes eligible leases in the same epoch and retires only with an ended holder", () => {
  const at = now + LEASE_MS;
  const hc = pane({ state: "working" }, 2);
  for (const value of [held, ...["rate_limited", "blocked", "sign_in", "restart_threshold"].map((why) => release(why))]) {
    const d = passDecision(value, { hc, now: at });
    assert.equal(d.action, "resume");
    assert.equal(d.write.claimed_ms, at);
    assert.equal(d.write.epoch, held.epoch);
    assert.equal(d.write.released, null);
  }
  for (const reason of ["done", "ended", "by_lead", "fence_failed"]) {
    assert.deepEqual(passDecision(release(reason), { hc, now: at }), { action: "unchanged" });
  }
  const old = release("done", now - RETIRE_MS);
  assert.deepEqual(passDecision(old, { hc, now }), { action: "unchanged" });
  assert.deepEqual(passDecision(old, { hc: { state: "unknown" }, now }), { action: "unknown" });
  assert.equal(passDecision(old, { hc: { state: "gone" }, now }).write.state, "retired");
  assert.equal(passDecision({ ...old, holder: null }, { now }).write.state, "retired");
  assert.deepEqual(passDecision({ ...held, state: "fencing" }, { hc, now }), { action: "fencing" });
  assert.deepEqual(passDecision({ ...old, state: "retired" }, { now }), { action: "remove_index" });
});

test("screen changes renew only when the harness never reported status or a turn", () => {
  const noTurn = { ...held, holder: { ...held.holder, turn: 0 } };
  assert.equal(passDecision(noTurn, { hc: pane(null, 0), screenChanged: true, now }).action, "renew");
  assert.equal(passDecision(noTurn, { hc: pane(null, 0), screenChanged: false, now }).action, "unchanged");
  assert.equal(passDecision(noTurn, { hc: pane({ state: "idle" }, 0), screenChanged: true, now }).action, "unchanged");
  assert.equal(passDecision(held, { hc: pane(null, 0), screenChanged: true, now }).action, "unchanged");
  assert.match(screenDigest("salt", "screen"), /^[0-9a-f]{16}$/);
  assert.equal(screenDigest("salt", "screen"), screenDigest("salt", "screen"));
  assert.notEqual(screenDigest("salt", "screen"), screenDigest("salt", "other"));
  assert.notEqual(screenDigest("salt", "screen"), screenDigest("another salt", "screen"));
});

test("the shadow log is private, rejects symlinks and reads at most its last MiB", (t) => {
  const home = scratchRoot(t, "lease-shadow-");
  const path = shadowPath(home);
  const old = { v: 1, at: 1, kind: "would_refuse", repo, task };
  const recent = { ...old, at: 9 };
  assert.deepEqual(readShadow(home), []);
  assert.equal(appendShadow(home, old), null);
  assert.equal(appendShadow(home, recent), null);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.deepEqual(readShadow(home, 2), [recent]);
  chmodSync(path, 0o644);
  assert.equal(appendShadow(home, recent), null);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  writeFileSync(path, `${JSON.stringify(old)}\n${" ".repeat(1024 * 1024)}junk\n${JSON.stringify(recent)}\n`);
  assert.deepEqual(readShadow(home), [recent]);
  const another = join(home, "another");
  const linked = shadowPath(another);
  mkdirSync(dirname(linked), { recursive: true });
  symlinkSync(path, linked);
  const content = readFileSync(path, "utf8");
  assert.ok(appendShadow(another, old));
  assert.deepEqual(readShadow(another), []);
  assert.equal(readFileSync(path, "utf8"), content);
});
