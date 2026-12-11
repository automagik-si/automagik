/**
 * ae/2 facts (RFC 0055 (a), (b)): small, immutable facts am writes while it runs a task, each
 * at the moment its event happens. This file writes three of them: `task.bound` and
 * `worker.started` from `am worker`, beside its start row, and `worker.ended` from
 * `am worker done`. The envelope and the field names are the RFC's contract (meter/schema/ae/v2):
 * nothing here adds a field it does not list.
 *
 * Each fact is one JSON line, one O_APPEND write, in
 * `<app home>/automagik-herdr/facts/ae2-<YYYY-MM-DD>.jsonl` (the UTC day of its `ts`), the same
 * app home the workers ledger row goes to; the folder 0700, each file 0600, as the ledger. No
 * fact holds a prompt, a screen, an error text, a session id, a path or a title.
 *
 * Only the CLI imports this file (Herdr's mod runtime never loads it), so it may use node:.
 * Apache-2.0.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, writeSync, chmodSync } from "node:fs";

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
 * A fact's id: a hash of its own identity (its type and its launch key), so an append retried
 * after a crash makes the same id and the meter counts it once. task.bound, worker.started and
 * worker.ended each happen once per launch.
 */
export function factId(type, launch) {
  const h = createHash("sha256");
  for (const part of [AE2, type, launch.core, launch.terminal, String(launch.created_ms)]) h.update(part).update("\x1f");
  return h.digest("hex").slice(0, 32);
}

/**
 * One ae/2 fact: ae/1's envelope with `schema` ae/2, `launch` (the ledger's launch key) and
 * `work.task`. `actor` and `work` come from the launch's start row, frozen at launch: `bot`,
 * `role`, `harness` (the row's agent), `machine` (the row's core, the id the meter keys a
 * machine by); `repo` (host/owner/repo, as the meter normalizes a remote), `branch`, `task`.
 * `trust` is `am`: am observed every fact written here itself.
 */
export function fact({ type, ts, row, repo, data }) {
  const launch = launchOf(row);
  if (!launch) return null;
  const id = factId(type, launch);
  return {
    schema: AE2, id, type, ts,
    launch,
    actor: { bot: orNull(row.botId), role: orNull(row.role), harness: orNull(row.agent), machine: launch.core },
    work: { repo: orNull(repo), branch: orNull(row.branch), task: orNull(row.task) },
    trust: "am", data, idempotency_key: id,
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
