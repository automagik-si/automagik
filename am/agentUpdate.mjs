// `am agent update`: runs one agent's own update command and says what it did by the program's
// version, read before and after. An exit code of 0 is never an update by itself: a package
// manager's install can exit 0 and change nothing. Programs are run through `io`, on this
// computer or a linked machine, so tests never run a real update. Apache-2.0.

import { UPDATES } from "./rowMenu.js";

/** An update downloads a program: minutes, and still inside Herdr's 10-minute limit for the sidebar. */
export const UPDATE_MS = 8 * 60_000;
export const VERSION_MS = 20_000;
const VERSION = /\bv?(\d+\.\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?)\b/;

const plain = (text) => String(text ?? "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "\n");
/** The version a `--version` answer names, or null. */
export const versionOf = (text) => VERSION.exec(plain(text))?.[1] ?? null;

/** The last line with something on it, cut to fit a toast; "" for none. */
export function lastLine(text) {
  const line = plain(text).split("\n").map((l) => l.trim()).filter((l) => /[\p{L}\p{N}]/u.test(l)).at(-1) ?? "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * Updates agent `key`: { ok, state, agent, name, before, after, last }. `state`:
 * "changed" (both versions read, and they differ), "same" (the update ran and the version didn't
 * change; `last` is the tool's own last line), "failed" (it exited with an error) or
 * "unconfirmed" (it timed out, a version couldn't be read, or it failed with a new version there). `ok` is true only for the first two. An agent with no update command is { ok: false,
 * refused: "no-update" }. `io.run(argv, { timeout })`: { code, stdout, stderr, timedOut }.
 * `check`: only read the version.
 */
export async function updateAgent(key, io, { check = false } = {}) {
  if (!Object.hasOwn(UPDATES, key ?? "")) return { ok: false, refused: "no-update", agent: key ?? null };
  const { name, command } = UPDATES[key];
  const version = async () => {
    try {
      const r = await io.run([command[0], "--version"], { timeout: VERSION_MS });
      return r.code === 0 && !r.timedOut ? versionOf(r.stdout) ?? versionOf(r.stderr) : null;
    } catch { return null; }
  };
  const before = await version();
  if (check) return { ok: true, check: true, agent: key, name, before };
  const answer = { agent: key, name, before, after: null, last: "" };
  let r;
  try { r = await io.run([...command], { timeout: UPDATE_MS }); } catch (e) { r = { code: 127, stdout: "", stderr: String(e?.message ?? e) }; }
  // The version is read again whatever the exit said: a failed or cut update may still have changed it.
  answer.after = await version();
  if (r.timedOut) return { ok: false, state: "unconfirmed", ...answer };
  if (r.code !== 0 && before && answer.after && before !== answer.after) return { ok: false, state: "unconfirmed", ...answer };
  if (r.code !== 0) return { ok: false, state: "failed", ...answer, last: lastLine(r.stderr) || lastLine(r.stdout) };
  if (!before || !answer.after) return { ok: false, state: "unconfirmed", ...answer };
  if (before !== answer.after) return { ok: true, state: "changed", ...answer };
  return { ok: true, state: "same", ...answer, last: lastLine(r.stdout) || lastLine(r.stderr) };
}
