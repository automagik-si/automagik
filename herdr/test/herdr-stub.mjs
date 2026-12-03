// A stand-in for Herdr's `herdr` module, enough for bots.js under `node --test`: exec and
// files on this machine (a "remote" machine runs here too), spaces and shared values set by
// the test, and a log of every exec and read with the machine it was sent to. Not Herdr
// itself: the in-app checks in the README still apply.
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";

export const state = {
  // offline: machines whose calls reject; hung: machines whose calls never answer.
  spaces: [], shared: new Map(), setSharedCalls: 0, offline: new Set(), hung: new Set(), calls: [],
  // Start and Attach: terminals() rows, hc's answers by command (hcAnswer), hc calls made, run() calls.
  terminals: [], focused: null, agents: [], hcCalls: [], runs: [], hcAnswer: () => ({ code: 0, stdout: "{}", stderr: "" }),
};

export const terminals = () => state.terminals;
export const focused = () => state.focused;
export const knownAgents = async ({ on } = {}) => {
  if (on && state.offline.has(on)) throw new Error("Connection failed");
  return state.agentsOn?.[on] ?? state.agents;
};
// state.runFault(name, args): an error to throw for that call (theme.js's app.theme), or nothing.
export function run(name, args) {
  state.runs.push([name, args]);
  const fault = state.runFault?.(name, args);
  if (fault) throw fault;
  return null;
}
// The theme list app.theme can use (theme.js), as Herdr's themes() answers it.
export const themes = () => state.themeList ?? [];
export async function hc(args) { state.hcCalls.push(args); return state.hcAnswer(args); }

// The briefing hook (launch.js afterBind): the app home it computes the script path from,
// and every notification posted.
state.appHome = "/nonexistent/herdr-app";
state.notes = [];
export const appHome = () => state.appHome;
export function notify(n) { state.notes.push(n); return `n${state.notes.length}`; }

export const spaces = () => state.spaces;
// panes() rows ({ pane, terminal, tab }), as the test sets them (launch.js's spare shell tab).
export const panes = () => state.panes ?? [];
export const home = () => homedir();
export const shared = (key) => state.shared.get(key);
export function setShared(key, value) { state.setSharedCalls += 1; state.shared.set(key, value); return null; }

// exec's `timeout` as Herdr takes it: each call's in state.execTimeouts ({ command, timeout }). A
// timeout that isn't a number is answered by state.timeoutProbe: "honours" (unset; a Herdr that
// takes a timeout refuses it before running anything), "ignores" (one that doesn't: it runs the
// program) or "unreadable" (any other failure). state.execFault(command, args): an error exec
// rejects with in place of running it (Herdr ending a program at its limit), or nothing.
export function exec(command, args = [], { cwd, on, timeout } = {}) {
  state.calls.push({ kind: "exec", command, args, cwd, on: on ?? null });
  if (timeout !== undefined) (state.execTimeouts ??= []).push({ command, timeout });
  const fault = state.execFault?.(command, args);
  if (fault) return Promise.reject(fault);
  if (timeout !== undefined && typeof timeout !== "number") {
    const probe = state.timeoutProbe ?? "honours";
    if (probe === "honours") return Promise.reject(new Error("timeout must be a positive number of milliseconds"));
    if (probe === "unreadable") return Promise.reject(new Error("exec failed"));
  }
  if (on && state.offline.has(on)) return Promise.reject(new Error(`${on} is unreachable`));
  if (on && state.hung.has(on)) return new Promise(() => {});
  const answer = state.execAnswer?.(command, args, on);
  if (answer) return Promise.resolve(answer);
  return new Promise((resolve, reject) => execFile(command, args, { cwd }, (err, stdout, stderr) => {
    if (err && typeof err.code !== "number") reject(err);
    // state.trimExec: Herdr returning stdout trimmed (#626); the rule must not need a v1
    // status line's leading space to read an unstaged deletion.
    else resolve({ code: err ? err.code : 0, stdout: state.trimExec ? stdout.trim() : stdout, stderr });
  }));
}

export async function readTextFile(path, { on } = {}) {
  state.calls.push({ kind: "read", path, on: on ?? null });
  if (on && state.offline.has(on)) throw new Error(`${on} is unreachable`);
  if (on && state.hung.has(on)) return new Promise(() => {});
  // state.readFault(path): an error to throw for a file that is there (Herdr's 1 MiB cap, a permission).
  const fault = state.readFault?.(path);
  if (fault) throw fault;
  try { return await readFile(path, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

export async function writeTextFile(path, text, expected) {
  state.calls.push({ kind: "write", path, expected });
  // A test can change the file between a caller's read and this write (a race).
  if (state.beforeWrite) await state.beforeWrite(path);
  let now = null;
  try { now = await readFile(path, "utf8"); } catch {}
  if (now !== expected) throw new Error("stale snapshot");
  await writeFile(path, text);
  return null;
}

export const watchFolder = () => new Promise(() => {});
