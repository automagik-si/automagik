/**
 * ae/2 facts (RFC 0055 (a), (b)): small, immutable facts am writes while it runs a task, each
 * at the moment its event happens. This file writes `task.bound`, `worker.started`,
 * `worker.ended`, `gate.result`, `monitor.blocked`, `monitor.overridden`,
 * `lease.claimed`, `lease.renewed`, and `lease.released`.
 * The envelope and field names follow the RFC's contract (meter/schema/ae/v2).
 *
 * Each fact is one JSON line, one O_APPEND write, in
 * `<app home>/automagik-herdr/facts/ae2-<YYYY-MM-DD>.jsonl` (the UTC day of its `ts`), the same
 * app home the workers ledger row goes to; the folder 0700, each file 0600, as the ledger. No
 * fact holds a prompt, a screen, an error text, a session id, a path or a title.
 *
 * The CLI and the hc proxy import this file, so it may use node: modules.
 * Apache-2.0.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export const AE2 = "ae/2";
export const FACTS_DIR = "automagik-herdr/facts";
export const FACTS_DIR_MODE = 0o700;
export const FACT_MODE = 0o600;

/** `<app home>/automagik-herdr/facts`. */
export const factsDir = (appHome) => `${String(appHome).replace(/\/+$/, "")}/${FACTS_DIR}`;
/** The day file a fact at `ts` (ms, UTC) goes to. */
export const factsPath = (appHome, ts) => `${factsDir(appHome)}/ae2-${new Date(ts).toISOString().slice(0, 10)}.jsonl`;

const orNull = (x) => (x === undefined || x === "" ? null : x);
const ms = (x) => (Number.isSafeInteger(x) ? x : null);

/** A launch (RFC 0021's key, as the workers ledger has it), or null when a part is missing. */
export function launchOf({ core, terminal, created_ms: createdMs }) {
  return typeof core === "string" && core && typeof terminal === "string" && terminal && Number.isSafeInteger(createdMs)
    ? { core, terminal, created_ms: createdMs } : null;
}

/**
 * A fact's id: a hash of its type, launch key and any extra identity parts, so an append retried
 * after a crash makes the same id and the meter counts it once. task.bound, worker.started and
 * worker.ended each happen once per launch.
 */
export function factId(type, launch, ...identity) {
  const h = createHash("sha256");
  for (const part of [AE2, type, launch.core, launch.terminal, String(launch.created_ms), ...identity]) {
    h.update(part).update("\x1f");
  }
  return h.digest("hex").slice(0, 32);
}

/**
 * One ae/2 fact: ae/1's envelope with `schema` ae/2, `launch` (the ledger's launch key) and
 * `work.task`. `actor` and `work` come from the launch's start row, frozen at launch: `bot`,
 * `role`, `harness` (the row's agent), `machine` (the row's core, the id the meter keys a
 * machine by); `repo` (host/owner/repo, as the meter normalizes a remote), `branch`, `task`.
 * `trust` defaults to `am`. A `gate.result` has `agent` trust.
 */
export function fact({ type, ts, row, repo, data, trust = "am", identity = [] }) {
  const launch = launchOf(row);
  if (!launch) return null;
  const id = factId(type, launch, ...identity);
  return {
    schema: AE2, id, type, ts,
    launch,
    actor: { bot: orNull(row.botId), role: orNull(row.role), harness: orNull(row.agent), machine: launch.core },
    work: { repo: orNull(repo), branch: orNull(row.branch), task: orNull(row.task) },
    trust, data, idempotency_key: id,
  };
}

/** A task's issue number: N for a forge issue's short id (gh-N, gl-N), else null (a Genie task, gn-N, has none). */
export function taskIssue(taskId) {
  const m = /^g[hl]-([0-9]{1,15})$/.exec(String(taskId ?? ""));
  return m ? Number(m[1]) : null;
}

/** `task.bound`: `am worker --task`, once the worker's terminal exists. `queued_ms`: when am worker was asked for it. */
export const taskBound = ({ row, repo, ts, queuedMs }) => fact({ type: "task.bound", ts, row, repo,
  data: { issue: taskIssue(row.task), queued_ms: ms(queuedMs), role: orNull(row.role) } });

/** `worker.started`: `am worker`, beside its start row; agent, model and template as the row has them. */
export const workerStarted = ({ row, repo, ts }) => fact({ type: "worker.started", ts, row, repo,
  data: { agent: orNull(row.agent), model: orNull(row.model), template: orNull(row.template) } });

/** The ways a worker's launch ends in a `worker.ended` fact (RFC 0055 (a)). */
export const ENDED_HOW = ["done", "blocked", "replaced", "finished", "fenced"];

/** A signal as hc gives it (a number, or a short name), as a string the meter reads (hc.rs signal_of), else null. */
export function signalText(signal) {
  if (Number.isSafeInteger(signal)) return String(signal);
  return typeof signal === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(signal) ? signal : null;
}

/**
 * A worker's restart threshold (RFC 0055 open question 3): its bot's own `restartAt` when one is
 * set, else none. A worker takes no default: a main bot's 250 000 and a member's by-model ones
 * are for seats.
 */
export const workerRestartAt = (bot) => (Number.isSafeInteger(bot?.restartAt) && bot.restartAt > 0 ? bot.restartAt : null);

/**
 * `worker.ended`. `restart_threshold`: whether the launch ended at its restart threshold, null
 * when it had none (`threshold` null). An end am writes here is never the threshold's.
 */
export function workerEnded({ row, repo, ts, how, exitCode, signal, threshold }) {
  if (!ENDED_HOW.includes(how)) throw new Error(`worker.ended: unknown how ${how}`);
  return fact({ type: "worker.ended", ts, row, repo,
    data: { how, exit_code: ms(exitCode), signal: signalText(signal), restart_threshold: threshold === null ? null : false } });
}

export const CHECK_KEY_FILE = "automagik-herdr/gate-check.key";
/** `<app home>/automagik-herdr/gate-check.key`. */
export const checkKeyPath = (appHome) => `${String(appHome).replace(/\/+$/, "")}/${CHECK_KEY_FILE}`;

function readCheckKey(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    if (e?.code === "ELOOP") throw new Error(`${CHECK_KEY_FILE} must not be a symlink`);
    throw e;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`${CHECK_KEY_FILE} is not a regular file`);
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new Error(`${CHECK_KEY_FILE} is not owned by this user`);
    }
    if ((info.mode & 0o077) !== 0) throw new Error(`${CHECK_KEY_FILE} is accessible by group or others`);
    if (info.size > 128) throw new Error(`${CHECK_KEY_FILE} is malformed`);
    const buf = Buffer.alloc(128);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString("utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`${CHECK_KEY_FILE} is malformed`);
    return Buffer.from(text, "hex");
  } finally {
    closeSync(fd);
  }
}

/**
 * The app home's check key (32 random bytes, 0600), created atomically on first use.
 * Throws with the reason when an existing key is invalid or cannot be read/created; never
 * prints the key or replaces a bad file.
 */
export function gateCheckKey(appHome) {
  const path = checkKeyPath(appHome);
  const existing = readCheckKey(path);
  if (existing) return existing;
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: FACTS_DIR_MODE });
  const dirInfo = lstatSync(dir);
  if (!dirInfo.isDirectory()) throw new Error(`${dir} isn't a folder`);
  const key = randomBytes(32);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let createdTmp = false;
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), FACT_MODE);
    createdTmp = true;
    try {
      fchmodSync(fd, FACT_MODE);
      const body = Buffer.from(`${key.toString("hex")}\n`);
      if (writeSync(fd, body) < body.length) throw new Error("short write");
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, path);
      return key;
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
    }
  } finally {
    if (createdTmp) {
      try { unlinkSync(tmp); } catch { /* already gone */ }
    }
  }
  const winner = readCheckKey(path);
  if (!winner) throw new Error(`${CHECK_KEY_FILE} disappeared during creation`);
  return winner;
}

/** `check`: HMAC-SHA256 of the gate's command words under the key, cut to 128 bits (32 hex digits). */
export const gateCheck = (key, words) => createHmac("sha256", key)
  .update(`${AE2}\x1fgate.check\x1f${JSON.stringify(words)}`).digest("hex").slice(0, 32);

/** `gate.result` (`trust: agent`): what the worker says about its own gate run. */
export function gateResult({ row, repo, ts, pass, check, head, durationMs, tests }) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) {
    throw new Error(`gate.result: invalid durationMs ${durationMs}`);
  }
  const testCount = tests === null || tests === undefined ? null : tests;
  if (testCount !== null && (!Number.isSafeInteger(testCount) || testCount < 0)) {
    throw new Error(`gate.result: invalid tests ${tests}`);
  }
  return fact({
    type: "gate.result", ts, row, repo, trust: "agent", identity: [String(ts), check],
    data: { pass: pass === true, check, head, duration_ms: durationMs, tests: testCount },
  });
}

export const MONITOR_TYPES = Object.freeze(["monitor.blocked", "monitor.overridden"]);

function monitorFact({ type, row, ts, seq, source, ruleId, ruleClass, by, step }) {
  return fact({
    type, ts, row, repo: null, identity: [String(ts), String(seq)],
    data: { source, rule_id: ruleId, class: ruleClass, by, step: step ?? null },
  });
}

/** `monitor.blocked` (`trust: am`): a monitor refused a worker's step. */
export const monitorBlocked = (o) => monitorFact({ ...o, type: "monitor.blocked", by: o.source });

/** `monitor.overridden` (`trust: am`): a monitor saw a refused step let through (no call site yet: RFC 0055 (a)). */
export const monitorOverridden = (o) => monitorFact({ ...o, type: "monitor.overridden" });

/** The reasons a lease is released for (RFC 0055 (a)). */
export const RELEASE_REASONS = Object.freeze([
  "done", "blocked", "rate_limited", "sign_in", "restart_threshold", "ended", "by_lead", "fence_failed",
]);

const nonNegInt = (n, label) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${label}: invalid integer ${n}`);
  return n;
};
const hasTask = (row) => typeof row?.task === "string" && row.task.length > 0;

/** `lease.claimed` (`trust: am`): after the bind's or a resume's doc.set returned. `fenced` is null in shadow. */
export function leaseClaimed({ row, repo, ts, epoch, expiresMs, claimedMs, resume }) {
  nonNegInt(epoch, "lease.claimed epoch");
  nonNegInt(expiresMs, "lease.claimed expiresMs");
  nonNegInt(claimedMs, "lease.claimed claimedMs");
  nonNegInt(ts, "lease.claimed ts");
  if (!hasTask(row)) return null;
  return fact({
    type: "lease.claimed", ts, row, repo,
    identity: [String(epoch), String(claimedMs)],
    data: { epoch, expires_ms: expiresMs, resume: resume === true, fenced: null },
  });
}

/** `lease.renewed` (`trust: am`): the pass, after its doc.set returned. `ts` is the document's `renewed_ms`. */
export function leaseRenewed({ row, repo, ts, epoch, expiresMs, turn }) {
  nonNegInt(epoch, "lease.renewed epoch");
  nonNegInt(expiresMs, "lease.renewed expiresMs");
  nonNegInt(turn, "lease.renewed turn");
  nonNegInt(ts, "lease.renewed ts");
  if (!hasTask(row)) return null;
  return fact({
    type: "lease.renewed", ts, row, repo,
    identity: [String(epoch), String(turn), String(ts)],
    data: { epoch, expires_ms: expiresMs, turn },
  });
}

/** `lease.released` (`trust: am`): after its doc.set returned. `ts` is the document's `released.ms`. */
export function leaseReleased({ row, repo, ts, epoch, reason }) {
  if (!RELEASE_REASONS.includes(reason)) throw new Error(`lease.released: unknown reason ${reason}`);
  nonNegInt(epoch, "lease.released epoch");
  nonNegInt(ts, "lease.released ts");
  if (!hasTask(row)) return null;
  return fact({
    type: "lease.released", ts, row, repo,
    identity: [String(epoch), reason, String(ts)],
    data: { epoch, reason },
  });
}

// ---- the repository, as the meter names it (meter/usagemeter/src/repo.rs) ----

function stripPort(host) {
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end < 0 ? host : host.slice(1, end);
  }
  const colon = host.lastIndexOf(":");
  return colon >= 0 && /^[0-9]*$/.test(host.slice(colon + 1)) ? host.slice(0, colon) : host;
}

const utf8Bytes = (s) => Buffer.byteLength(s, "utf8");

/**
 * A git remote URL as `host/owner/repo` (repo.rs normalize_remote): userinfo, port, query and
 * fragment dropped, so no credential is kept. A local path or a `file://` remote gives null.
 */
export function normalizeRemote(remote) {
  const url = String(remote ?? "").trim();
  if (!url) return null;
  let host;
  let path;
  const pos = url.indexOf("://");
  if (pos >= 0) {
    if (url.slice(0, pos).toLowerCase() === "file") return null;
    const rest = url.slice(pos + 3).split(/[?#]/)[0];
    const slash = rest.indexOf("/");
    const authority = slash >= 0 ? rest.slice(0, slash) : rest;
    path = slash >= 0 ? rest.slice(slash + 1) : "";
    const at = authority.lastIndexOf("@");
    host = stripPort(at >= 0 ? authority.slice(at + 1) : authority);
  } else {
    // scp-like: [user@]host:owner/repo. A colon after a slash is a local path.
    if (url.startsWith("/") || url.startsWith(".")) return null;
    const slash = url.indexOf("/");
    const at = url.slice(0, slash >= 0 ? slash : url.length).lastIndexOf("@");
    const rest = at >= 0 ? url.slice(at + 1) : url;
    const colon = rest.indexOf(":");
    if (colon < 0 || rest.slice(0, colon).includes("/")) return null;
    path = rest.slice(colon + 1).split(/[?#]/)[0];
    host = rest.slice(0, colon);
  }
  host = host.replace(/^\[+/, "").replace(/\]+$/, "").toLowerCase();
  if (!host || /\s/.test(host)) return null;
  path = path.replace(/^\/+|\/+$/g, "");
  if (path.endsWith(".git")) path = path.slice(0, -4);
  const segments = path.split("/").filter((s) => s && s !== "." && s !== "..");
  if (!segments.length || segments.some((s) => /\s/.test(s))) return null;
  const out = `${host}/${segments.join("/")}`;
  return utf8Bytes(out) <= 512 ? out : null;
}

/** `git config --get-regexp` output: the origin remote's repository, else the first that normalizes (repo.rs resolve). */
export function repoFromRemotes(text) {
  let first = null;
  for (const line of String(text ?? "").split("\n")) {
    const space = line.indexOf(" ");
    if (space < 0) continue;
    const [key, url] = [line.slice(0, space), line.slice(space + 1)];
    if (key === "remote.origin.url") return normalizeRemote(url);
    first ??= normalizeRemote(url);
  }
  return first;
}

/** The repository `cwd` belongs to, by `runGit(args, cwd)` (its stdout, or null on failure), else null. */
export async function repoOf(cwd, runGit) {
  if (typeof cwd !== "string" || !cwd.startsWith("/")) return null;
  try {
    return repoFromRemotes(await runGit(["config", "--get-regexp", "^remote\\..*\\.url$"], cwd));
  } catch { return null; }
}

// ---- the append ----

/**
 * Appends one fact with a single O_APPEND write. The folder is made 0700 and narrowed to its
 * owner's bits when wider; the file is made 0600 and narrowed before every append (the meter
 * refuses a group- or world-writable one); neither is followed when it is a symlink. Returns
 * null, or why the fact wasn't written: a fact never stops the command that observed it.
 */
export function appendFact(appHome, f) {
  if (!f) return "it has no launch key";
  const dir = factsDir(appHome);
  try {
    mkdirSync(dir, { recursive: true, mode: FACTS_DIR_MODE });
    const info = lstatSync(dir);
    if (!info.isDirectory()) throw new Error(`${dir} isn't a folder`);
    if ((info.mode & 0o777 & ~FACTS_DIR_MODE) !== 0) chmodSync(dir, info.mode & FACTS_DIR_MODE);
    const fd = openSync(factsPath(appHome, f.ts), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), FACT_MODE);
    try {
      const mode = fstatSync(fd).mode & 0o777;
      if ((mode & ~FACT_MODE) !== 0) fchmodSync(fd, mode & FACT_MODE);
      const line = Buffer.from(`${JSON.stringify(f)}\n`);
      if (writeSync(fd, line) < line.length) throw new Error("short write");
    } finally { closeSync(fd); }
  } catch (e) {
    return e?.message ?? String(e);
  }
  return null;
}
