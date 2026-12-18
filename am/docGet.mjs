// `am doc get` only reads herdr-core documents. docRead, docSet and docUpdate are for am's
// own lease documents. Each call sends one JSON-RPC request through its own hc connect process.
// Apache-2.0.
import { spawn } from "node:child_process";

/** The names `doc get` accepts, but . and .. (herdr-core's own rule is narrower; it refuses the rest). */
export const DOC_NAME = /^[A-Za-z0-9._-]{1,128}$/;
export const DOC_TIMEOUT_MS = 10_000;

/** A failure: `code` 3 when the doc is not there, else 1. */
export class DocError extends Error {
  constructor(message, code = 1, kind = null) { super(message); this.code = code; this.kind = kind; }
}

function call(method, params, name, { machine, hc = "hc", timeoutMs = DOC_TIMEOUT_MS, env = process.env } = {}) {
  if (typeof name !== "string" || !DOC_NAME.test(name) || name === "." || name === "..") {
    return Promise.reject(new DocError(`"${name ?? ""}" is not a doc name: use 1-128 of A-Z a-z 0-9 . _ -, not . or ..`));
  }
  const request = { jsonrpc: "2.0", id: 1, method, params };
  return new Promise((resolve, reject) => {
    let settled = false, out = "", err = "";
    const child = spawn(hc, ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
    // Settles once; the child is ended either way (stdin's end asks it to go; a kill makes sure).
    const settle = (fail, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) {
        const grace = setTimeout(() => child.kill("SIGKILL"), 1000);
        grace.unref();
        if (fail?.timedOut) child.kill("SIGTERM");
        child.once("exit", () => clearTimeout(grace));
      }
      if (fail) reject(fail); else resolve(value);
    };
    const timer = setTimeout(() => {
      const e = new DocError(`hc connect gave no answer for doc ${name} in ${Math.round(timeoutMs / 1000)} s.`, 1, "timeout");
      e.timedOut = true;
      settle(e);
    }, timeoutMs);
    child.on("error", (e) => settle(e?.code === "ENOENT"
      ? new DocError("hc (herdr-core) is not on PATH.", 1, "no_hc")
      : new DocError(`hc connect could not start: ${e?.message ?? e}`, 1, "no_hc")));
    child.stdin.on("error", () => { /* hc went away: its exit says why */ });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      let at;
      while ((at = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, at).trim();
        out = out.slice(at + 1);
        if (line) answer(line);
      }
    });
    child.on("close", (code) => {
      if (out.trim()) answer(out.trim());
      const why = err.trim().split("\n").pop() || `exit ${code}`;
      settle(new DocError(`hc connect ended without an answer for doc ${name}: ${why}`));
    });
    function answer(line) {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      // Anything that isn't the answer to this request (a notification) is not ours.
      if (msg?.id !== request.id) return;
      if (msg.error) {
        const kind = typeof msg.error.data?.kind === "string"
          ? msg.error.data.kind
          : (typeof msg.error.message === "string" ? msg.error.message : "error");
        return settle(new DocError(
          `hc: ${method} ${name}${machine === undefined ? "" : ` on ${machine}`} failed (${kind}): ${msg.error.message}`,
          1, kind,
        ));
      }
      settle(null, msg.result);
    }
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

const docParams = (name, machine) => machine === undefined ? { name } : { name, on: machine };

/**
 * The doc `name` holds (on `machine`, herdr-core's `on`, when given): its value. Throws a
 * DocError: 3 when it was never written or was deleted (herdr-core answers value null), 1 for a
 * bad name (. and .. too), hc missing or failing, an error answer, or no answer within `timeoutMs` (hc connect
 * is then ended). `hc` is the program's path.
 */
export async function docGet(name, opts = {}) {
  const { machine } = opts;
  const result = await call("doc.get", docParams(name, machine), name, opts);
  if (!result || typeof result !== "object" || !("value" in result)) {
    throw new DocError(`hc: doc.get ${name} answered no value.`);
  }
  if (result.value === null) {
    throw new DocError(`No doc ${name}${machine === undefined ? "" : ` on ${machine}`}.`, 3);
  }
  return result.value;
}

const isVersion = (version) => Number.isSafeInteger(version) && version >= 0;

export async function docRead(name, opts = {}) {
  const result = await call("doc.get", docParams(name, opts.machine), name, opts);
  if (!result || typeof result !== "object" || !isVersion(result.version)) {
    throw new DocError(`hc: doc.get ${name} answered no integer version.`, 1, "unreadable");
  }
  return { value: "value" in result ? result.value : null, version: result.version };
}

export async function docSet(name, value, version, opts = {}) {
  if (!isVersion(version)) throw new DocError(`hc: doc.set ${name} needs a nonnegative integer version.`);
  const params = { name, value, version, ...(opts.machine === undefined ? {} : { on: opts.machine }) };
  const result = await call("doc.set", params, name, opts);
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new DocError(`hc: doc.set ${name} answered no result object.`, 1, "unreadable");
  }
  if (!("version" in result)) return { version: null };
  if (!isVersion(result.version)) {
    throw new DocError(`hc: doc.set ${name} answered no integer version.`, 1, "unreadable");
  }
  return { version: result.version };
}

export async function docUpdate(name, decide, { tries = 5, deadlineMs = null, ...opts } = {}) {
  const callOpts = () => {
    if (deadlineMs === null) return opts;
    const left = deadlineMs - Date.now();
    if (left <= 0) throw new DocError(`hc connect gave no answer for doc ${name} in 0 s.`, 1, "timeout");
    return { ...opts, timeoutMs: Math.min(opts.timeoutMs ?? DOC_TIMEOUT_MS, left) };
  };
  let last;
  for (let i = 0; i < tries; i += 1) {
    const { value, version } = await docRead(name, callOpts());
    const next = await decide(value, version);
    if (next === undefined) return { written: false, value, version };
    try {
      const { version: v } = await docSet(name, next, version, callOpts());
      return { written: true, value: next, version: v };
    } catch (e) {
      if (!(e instanceof DocError) || e.kind !== "conflict") throw e;
      last = e;
    }
  }
  throw last;
}
