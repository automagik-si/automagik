// Local task lease transitions and the shadow log (RFC 0055). Apache-2.0.
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pendingDialog, rateLimitDialog } from "./dialog.js";
import { taskIssue } from "./aeFacts.mjs";

export const LEASE_MS = 30 * 60_000;
export const PASS_EVERY_MIN = 5;
export const PENDING_MS = 2 * 60_000;
export const RETIRE_MS = 7 * 24 * 60 * 60_000;
export const CAS_TRIES = 5;
export const LEASE_STEP_MS = 4_000;
export const DOC_CALL_MS = 2_000;
export const PASS_BUDGET_MS = 240_000;
export const INDEX_NAME = "am-lease-index";
export const SHADOW_FILE = "automagik-herdr/lease-shadow.jsonl";
export const PASS_FILE = "automagik-herdr/lease-pass.json";
export const PASS_LOCK_FILE = "automagik-herdr/lease-pass.lock";
export const RESUME_REASONS = Object.freeze(["rate_limited", "blocked", "sign_in", "restart_threshold"]);
export const SKIP_REASONS = Object.freeze(["no_hc", "timeout", "conflict", "refused", "unreadable", "other_task"]);

export function leaseName(repo, task) {
  return `am-lease-${createHash("sha256").update(`${repo}\n${task}`).digest("hex").slice(0, 23)}`;
}

const plain = (value) => value !== null && typeof value === "object"
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

export function indexShape(value) {
  if (value === null) return { ok: true, index: { v: 1, leases: {} } };
  return plain(value) && value.v === 1 && plain(value.leases) ? { ok: true, index: value } : { ok: false };
}

export function leaseShape(value, repo, task) {
  if (!plain(value) || value.v !== 1 || typeof value.repo !== "string" || typeof value.task !== "string"
      || !Number.isSafeInteger(value.epoch) || value.epoch < 0
      || !["held", "fencing", "released", "retired"].includes(value.state)) {
    return { ok: false, why: "unreadable" };
  }
  if (repo !== undefined && (value.repo !== repo || value.task !== task)) return { ok: false, why: "other_task" };
  return { ok: true };
}

export function firstLease({ repo, task, issue = taskIssue(task), branch = null }) {
  return {
    v: 1, repo, task, issue, branch, epoch: 0, state: "released", holder: null, claimer: null,
    queued_ms: null, claimed_ms: null, renewed_ms: null, expires_ms: null, released: null,
  };
}

export function derivedState(value, now) {
  if (value.state === "held") {
    const expiresInMs = Number.isSafeInteger(value.expires_ms) ? value.expires_ms - now : 0;
    return { state: expiresInMs <= 0 ? "expired" : "held", expires_in_ms: expiresInMs };
  }
  return { state: value.state, expires_in_ms: null };
}

export function indexWith(index, name, repo, task) {
  return { v: 1, leases: { ...(index?.leases ?? {}), [name]: { repo, task } } };
}

export function indexWithout(index, name) {
  if (!index?.leases || !Object.hasOwn(index.leases, name)) return undefined;
  const leases = { ...index.leases };
  delete leases[name];
  return { v: 1, leases };
}

export function claimDecision(value, { claim, core, bot, branch, issue, queuedMs, now, holderEnded }) {
  if (value?.state === "fencing" || (value?.state === "held" && value.expires_ms > now)) {
    return { refuse: true, state: value.state, holder: value.holder, epoch: value.epoch };
  }
  if (value?.state !== "released" && !(value?.state === "held" && value.expires_ms <= now)) {
    return { abort: "conflict" };
  }
  const wouldFence = Boolean(value.holder && value.holder.terminal !== null && holderEnded !== true);
  const next = {
    v: 1, repo: value.repo, task: value.task, issue: issue ?? value.issue ?? null, branch: branch ?? value.branch ?? null,
    epoch: value.epoch + 1, state: "held", holder: { claim, core, terminal: null, created_ms: null, bot, turn: 0 },
    claimer: null, queued_ms: queuedMs, claimed_ms: now, renewed_ms: now, expires_ms: now + LEASE_MS, released: null,
  };
  return { write: next, wouldFence, oldHolder: wouldFence ? value.holder : null };
}

export function bindDecision(value, { claim, core, terminal, createdMs, turn = 0 }) {
  if (value?.v === 1 && value.state === "held" && value.holder?.claim === claim
      && value.holder.terminal === null && value.holder.core === core) {
    return { ...value, holder: {
      ...value.holder, terminal, created_ms: createdMs, turn: Number.isSafeInteger(turn) && turn >= 0 ? turn : 0,
    } };
  }
}

const released = (value, reason, now) => ({ ...value, state: "released", released: { reason, ms: now } });

export function startFailedDecision(value, { claim, now }) {
  if (value?.v === 1 && value.state === "held" && value.holder?.claim === claim && value.holder.terminal === null) {
    return released(value, "ended", now);
  }
}

export function releaseDecision(value, { core, terminal, createdMs, reason, now }) {
  if (value?.v === 1 && value.state === "held" && value.holder?.core === core
      && value.holder.terminal === terminal && value.holder.created_ms === createdMs) {
    return released(value, reason, now);
  }
}

export function releaseReason({ get, screen, overThreshold }) {
  const st = get?.status;
  const working = st?.state === "working";
  if (!working && typeof screen === "string" && rateLimitDialog(screen)) return "rate_limited";
  if (st?.state === "blocked" && st?.kind === "auth") return "sign_in";
  if ((st?.state === "blocked" && st?.kind !== "auth")
      || (!working && typeof screen === "string" && pendingDialog(screen))) return "blocked";
  return overThreshold === true ? "restart_threshold" : null;
}

function activeTurn(value, get, screenChanged) {
  const st = get?.status;
  const hasStatus = Boolean(st && typeof st.state === "string");
  const turn = Number.isSafeInteger(get?.turn) && get.turn >= 0 ? get.turn : 0;
  const lastTurn = value.holder.turn ?? 0;
  const noStatus = !hasStatus && turn === 0 && lastTurn === 0;
  const active = st?.state === "working" || turn > lastTurn || (noStatus && screenChanged === true);
  return active ? Math.max(lastTurn, turn) : null;
}

function resume(value, turn, now) {
  return { action: "resume", fact: true, write: {
    ...value, state: "held", claimed_ms: now, renewed_ms: now, expires_ms: now + LEASE_MS,
    released: null, holder: { ...value.holder, turn },
  } };
}

export function passDecision(value, { hc, screen, screenChanged, overThreshold, now }) {
  if (value.state === "fencing") return { action: "fencing" };
  if (value.state === "retired") return { action: "remove_index" };
  if (value.state === "held" && value.holder?.terminal === null) {
    if (Number.isSafeInteger(value.claimed_ms) && now - value.claimed_ms > PENDING_MS) {
      return { action: "release", reason: "ended", fact: false, write: released(value, "ended", now) };
    }
    return { action: "unchanged" };
  }

  const unknown = !hc || hc.state === "unknown";
  const ended = !unknown && (hc.state === "gone" || hc.state === "finished"
    || hc.get?.created_ms !== value.holder?.created_ms);
  if (value.state === "held") {
    if (unknown) return { action: "unknown" };
    const reason = ended ? "ended" : releaseReason({ get: hc.get, screen, overThreshold });
    if (reason) return { action: "release", reason, fact: true, write: released(value, reason, now) };
    const turn = activeTurn(value, hc.get, screenChanged);
    if (turn === null) return { action: "unchanged" };
    if (Number.isSafeInteger(value.expires_ms) && value.expires_ms <= now) return resume(value, turn, now);
    return { action: "renew", turn, fact: true, write: {
      ...value, state: "held", renewed_ms: now, expires_ms: now + LEASE_MS, holder: { ...value.holder, turn },
    } };
  }
  if (value.state === "released") {
    if (value.holder?.terminal && RESUME_REASONS.includes(value.released?.reason)) {
      if (unknown) return { action: "unknown" };
      if (!ended && hc.state === "live" && !releaseReason({ get: hc.get, screen, overThreshold })) {
        const turn = activeTurn(value, hc.get, screenChanged);
        if (turn !== null) return resume(value, turn, now);
      }
    }
    if (Number.isSafeInteger(value.released?.ms) && now - value.released.ms >= RETIRE_MS) {
      if (value.holder === null || value.holder?.terminal === null || ended) {
        return { action: "retire", write: { ...value, state: "retired" } };
      }
      if (unknown) return { action: "unknown" };
    }
  }
  return { action: "unchanged" };
}

export function screenDigest(salt, text) {
  return createHash("sha256").update(String(salt)).update("\x1f").update(String(text)).digest("hex").slice(0, 16);
}

export const shadowPath = (appHome) => join(appHome, SHADOW_FILE);
export const leasePassPath = (appHome) => join(appHome, PASS_FILE);
export const leasePassLockPath = (appHome) => join(appHome, PASS_LOCK_FILE);

export function appendShadow(appHome, entry) {
  try {
    const path = shadowPath(appHome);
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory()) throw new Error(`${dir} isn't a folder`);
    if ((info.mode & 0o077) !== 0) chmodSync(dir, info.mode & 0o700);
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
      | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
    try {
      const file = fstatSync(fd);
      if (!file.isFile()) throw new Error(`${path} isn't a regular file`);
      if ((file.mode & 0o177) !== 0) fchmodSync(fd, file.mode & 0o600);
      const line = Buffer.from(`${JSON.stringify(entry)}\n`);
      if (writeSync(fd, line) < line.length) throw new Error("short write");
    } finally { closeSync(fd); }
  } catch (e) {
    return e?.message ?? String(e);
  }
  return null;
}

export function readShadow(appHome, sinceMs = 0) {
  try {
    const path = shadowPath(appHome);
    if (!lstatSync(dirname(path)).isDirectory()) return [];
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) return [];
      const start = Math.max(0, info.size - 1024 * 1024);
      const bytes = Buffer.alloc(info.size - start);
      let read = 0;
      while (read < bytes.length) {
        const n = readSync(fd, bytes, read, bytes.length - read, start + read);
        if (n === 0) break;
        read += n;
      }
      const text = bytes.subarray(0, read).toString("utf8");
      const lines = text.split("\n");
      if (start > 0) lines.shift();
      const entries = [];
      for (const line of lines) {
        try {
          const entry = JSON.parse(line);
          if (entry?.v === 1 && entry.at >= sinceMs) entries.push(entry);
        } catch { /* ignore a partial or invalid line */ }
      }
      return entries;
    } finally { closeSync(fd); }
  } catch {
    return [];
  }
}

export function schedulerEntry(everyMin = PASS_EVERY_MIN) {
  return `automations:
  - name: lease-pass
    cron: "*/${everyMin} * * * *"
    command:
      argv: ["am", "lease", "pass"]
    timeout_minutes: 4`;
}
