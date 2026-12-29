// Restart, Update, Close and Stop from an agent row's menu. A popup's code stops when the popup
// closes, so the menu only leaves a request in shared state and the shown sidebar takes it, runs
// it and says the result in one toast. This file holds the requests' rules, the calls they make
// and every text a result may show: chosen by code or by a fact read back, never by matching a
// message. Pure: Herdr's calls come in as `io`, so `node --test` runs all of it.
// Apache-2.0.

import { agentInForeground, bareShellInForeground, shellIdle } from "./launchArgs.js";
import { agentKeyOfArgv } from "./models.js";
import { pendingDialog, rateLimitDialog } from "./dialog.js";
import { doomedHelpers, isPaneIdle, restartArgs } from "./restart.js";
import { UPDATES, askable, machineOf, questionText } from "./rowMenu.js";

/** Shared: the requests waiting for a sidebar, by id. */
export const REQUESTS_KEY = "am.pane.requests";
/** Shared: what runs now, by runKey: { id, what, terminal, at, beat }. */
export const RUNNING_KEY = "am.pane.running";
/** A request older than this was left by a menu whose window went away: never run. */
export const FRESH_MS = 10_000;
/** A request nobody took after this long is withdrawn, and its menu says so. */
export const UNCLAIMED_MS = 3_000;
/** A closed terminal must have left the live list within this. */
export const GONE_MS = 10_000;
/** A run renews its entry this often; one not renewed for BEAT_STALE_MS died with its sidebar. */
export const BEAT_MS = 5_000;
export const BEAT_STALE_MS = 20_000;

export const NOBODY = "Nothing was done. The Automagik sidebar is not on screen.";
export const CHANGED = "This terminal changed since you opened the menu. Nothing was done.";
const TITLES = { restart: "Restart", update: "Update", close: "Close", stop: "Stop bot", open: "Open in VS Code", reveal: "Show folder" };

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

// ---- requests ----

/** The pin of a terminal: CORE/TERMINAL/CREATED_MS, its id bare; null when a part is unknown. */
export function pinOf({ core, terminal, created_ms } = {}) {
  const id = typeof terminal === "string" ? terminal.split("/").at(-1) : "";
  return typeof core === "string" && core && id && Number.isSafeInteger(created_ms) ? `${core}/${id}/${created_ms}` : null;
}

/** Whether `get` (hc get) is still the terminal `pin` names, in the same generation. */
export function samePin(pin, get) {
  const parts = String(pin ?? "").split("/");
  const [core, id, created] = parts;
  return parts.length === 3 && Boolean(core) && Boolean(id) && /^\d+$/.test(created) && typeof get?.address === "string"
    && get.address.split("/").at(-1) === id && get.created_ms === Number(created);
}

/** One at a time: an Update per machine and agent, anything else per terminal. */
export const runKey = (r) => (r.what === "update" ? `update:${r.machine ?? ""}:${r.agent}` : `terminal:${r.terminal}`);

/** The shared requests with `request` added. */
export const post = (all, request) => ({ ...obj(all), [request.id]: request });
/** The shared requests without `id`. */
export function without(all, id) {
  const rest = { ...obj(all) };
  delete rest[id];
  return rest;
}

/** The runs still alive: a run whose sidebar was reloaded or closed stops renewing its entry. */
export const alive = (running, now) => Object.fromEntries(Object.entries(obj(running))
  .filter(([, r]) => typeof r?.beat === "number" && now - r.beat < BEAT_STALE_MS));

/**
 * What a sidebar takes now: { taken, busy, rest }. Every waiting request leaves the shared list
 * at once, so no other sidebar sees it; one older than FRESH_MS is dropped, and one for a
 * terminal (or an agent's update) something already works on goes to `busy`.
 */
export function take(all, running, now) {
  const taken = [], busy = [];
  const held = new Set(Object.keys(alive(running, now)));
  for (const r of Object.values(obj(all))) {
    if (!r?.id || !Object.hasOwn(TITLES, r.what) || typeof r.at !== "number" || now - r.at >= FRESH_MS || r.at - now > FRESH_MS) continue;
    if (held.has(runKey(r))) { busy.push(r); continue; }
    held.add(runKey(r));
    taken.push(r);
  }
  return { taken, busy, rest: {} };
}

/**
 * How a sent request stands for the menu that sent it: "taken", "waiting", or "nobody" once
 * UNCLAIMED_MS passed. On "nobody" the menu withdraws it (`without`), so nothing runs it later.
 */
export function claimOf(all, request, now) {
  if (!Object.hasOwn(obj(all), request.id)) return "taken";
  return now - request.at >= UNCLAIMED_MS ? "nobody" : "waiting";
}

/** What a row shows in place of its status while something runs on it, or null. */
export function runningText(running, terminal, now) {
  const mine = Object.values(alive(running, now)).find((r) => r.terminal === terminal);
  return mine ? { restart: "Restarting…", update: "Updating…", close: "Closing…", stop: "Stopping…" }[mine.what] ?? null : null;
}

// ---- what a terminal is doing ----

const words = (v) => (v === "error" ? "blocked" : v);
const base = (p) => String(p ?? "").split("/").pop().replace(/^-/, "");

/**
 * What ending this terminal now would cost: { reasons, helpers, program }. `get`: its hc get;
 * `children`: the process ids under its shell, null when they couldn't be read; `below`: hc get
 * answers (or terminals() rows) of the terminals it started; `screen`: its last lines, when read;
 * `pinned`: only Close asks about a pin. Anything that can't be told counts as busy.
 */
export function paneFacts(get, { children = null, below = [], screen = null, pinned = false } = {}) {
  const reasons = [];
  let program = null;
  const state = words(get?.status?.state ?? (typeof get?.status === "string" ? get.status : null));
  const agent = agentKeyOfArgv(get?.foreground?.argv) !== null || (Boolean(state) && !bareShellInForeground(get));
  if (state === "blocked" || (agent && (pendingDialog(screen) || rateLimitDialog(screen)))) reasons.push("blocked");
  else if (agent) {
    if (!isPaneIdle({ ...get, status: { state } }, screen)) reasons.push(state === "working" ? "working" : "status-unknown");
  } else if (agentInForeground(get)) {
    program = base(get.foreground.argv[0]) || get.foreground.name || null;
    reasons.push("shell-has-children");
  } else if (!shellIdle(get, children)) {
    // A shell at its prompt whose processes couldn't be read is not known to be idle.
    reasons.push(Array.isArray(children) && children.length ? "shell-has-children" : "status-unknown");
  }
  if (pinned) reasons.push("pinned");
  const helpers = doomedHelpers(below).length;
  if (helpers) reasons.push("helpers");
  return { reasons, helpers, program };
}

// ---- the calls ----

/** The machine a request runs on: its own word, which its address must agree with. */
export function machineFor(r) {
  const named = machineOf(r.terminal);
  return r.machine && named && r.machine !== named ? { conflict: true } : { machine: r.machine ?? named };
}

const onMachine = (machine) => (machine ? ["--machine", machine] : []);

/** `am pane restart`'s arguments for a request (`check`: only ask whether it can go). */
export const paneRestartArgs = (r, { check = false } = {}) => ["pane", "restart", r.terminal, "--expect-pane", r.pin,
  ...onMachine(machineFor(r).machine), ...(check ? ["--check"] : []), ...(r.force ? ["--force"] : []), ...(r.fresh ? ["--fresh"] : [])];

/** `am restart`'s for a bot: refused while it is busy unless told to wait (`queue`) or not to (`force`). */
export const botRestartArgs = (r) => [...restartArgs({ botId: r.bot, projectKey: r.project, machine: r.machine ?? null,
  idleOnly: !r.force && !r.queue, force: Boolean(r.force), fresh: Boolean(r.fresh) }), ...(r.pin ? ["--expect-pane", r.pin] : [])];

export const updateArgs = (r) => ["agent", "update", r.agent, ...onMachine(r.machine)];

export const stopArgs = (r) => ["stop", r.bot, "--project", r.project, ...onMachine(r.machine), "--expect-pane", r.pin,
  ...(r.force ? ["--force"] : []), ...(r.helpers ? ["--confirm-helpers", "--expect-helpers", String(r.helpers)] : [])];

// ---- the results ----

const show = (terminal) => ({ name: "am-sidebar.show", args: { terminal } });
const ask = (r, step = r.what === "update" ? "restart" : r.what) => ({ name: "am-sidebar.row-menu", args: { terminal: r.terminal, step } });
// While names are hidden a request carries `hidden`, and `shown`: its machine's made-up name. Messages say
// that one and leave out free text (a command's own words can hold any name); what runs keeps the real one.
const machineSaid = (r) => r.shown ?? r.machine ?? machineOf(r.terminal);
/** A pane's address as a message says it. `own`: a bare one is on the request's machine. */
const paneSaid = (r, address, own = false) => {
  const machine = machineOf(address) ? r.shown ?? machineOf(address) : own ? machineSaid(r) : null;
  return `${machine ? `${machine}/` : ""}${address.slice(address.lastIndexOf("/") + 1)}`;
};
const toast = (r, body, level, action) => ({ title: `${TITLES[r.what]}: ${r.name}`, body, level, timeout: 15_000, ...(action ? { action } : {}) });
const unsure = { restart: "restart", update: "update", close: "close", stop: "stop" };

/** No proof either way: said as that, with the terminal one click away. */
export const unconfirmed = (r) => toast(r, r.what === "update" ? "Could not confirm the update."
  : `Could not confirm the ${unsure[r.what]}. Check ${r.name}.`, "warning", r.terminal ? show(r.terminal) : null);

/** The reasons an answer gives: every one it lists, else its one code. */
const reasonsOf = (out) => (Array.isArray(out?.reasons) && out.reasons.length ? out.reasons : out?.refused ? [out.refused] : [])
  .map((code) => (["session-unknown", "fresh-required"].includes(code) ? "no-session" : code)); // `am restart`'s words for it
/** The facts of an answer the menu can ask about, or null. */
export function askOf(out) {
  const reasons = reasonsOf(out);
  return askable(reasons) ? { reasons, helpers: Number.isSafeInteger(out.helpers) ? out.helpers : 0,
    program: typeof out.program === "string" ? out.program : null } : null;
}

/** The text of a refusal code (never of a message), or null for one with no text of its own. */
export function refusalText(code, r) {
  const machine = machineSaid(r);
  switch (code) {
    case "pane-changed":
    case "binding":
      return CHANGED;
    case "no-command": return "Automagik does not know how this was started, so it cannot restart it.";
    case "machine-offline": return `${machine ?? "Its machine"} is offline.`;
    case "old-automagik": return `Automagik on ${machine ?? "its machine"} is too old. Update it first.`;
    case "no-automagik": return `Automagik is not installed on ${machine ?? "its machine"}.`;
    case "start-failed": return "The new one did not start. The old one is still running.";
    case "chosen-home": return "It runs on a separate login, so it cannot be restarted here. Nothing was done.";
    case "bot-pane": return "This terminal belongs to a bot. Restart it from the bot's row.";
    case "own-pane": return "This terminal is running the restart itself. Nothing was done.";
    case "caller": return "A bot's own terminal cannot restart another one. Nothing was done.";
    case "no-update": return "Automagik knows no update command for this agent.";
    case "old-herdr": return "This Herdr stops long actions after 30 seconds. Update Herdr first. Nothing was done.";
    default: return null;
  }
}

const machineName = (out, r) => r.shown ?? out.machine ?? r.machine ?? machineOf(r.terminal) ?? "its machine";
/** The pane an answer names in its own field, with its machine; `none` when it names none. */
function paneName(out, r, none = "the pane") {
  if (typeof out.terminal !== "string" || !out.terminal) return none;
  return `pane ${paneSaid(r, out.terminal, true)}`;
}
const unreachable = (out, r) => `Herdr couldn't reach ${machineName(out, r)}. Check the connection and try again.`;
const launchFolder = (out, r) => `Herdr couldn't confirm where ${paneName(out, r)} was started. Check the pane before trying again.`;

/**
 * What `am restart` and `am stop` refuse a bot with, by code: a text, or one made of the answer's
 * own fields. Each is true wherever the CLI gives that code. A code left out (one of a newer CLI,
 * "replacement", "stop-failed", "usage") says nothing sure: it is only "could not confirm".
 */
export const BOT_REFUSALS = Object.freeze({
  restart: Object.freeze({
    "app-home": "Herdr can't tell which app home or pane is this bot's. Check its panes and their links before restarting.",
    attached: (out, r) => `This bot is already linked to ${paneName(out, r, "a pane")}. Check that pane before trying again.`,
    attachment: (out, r) => `Herdr couldn't confirm that ${paneName(out, r)} is linked to this bot. Check its link before trying again.`,
    "attachment-unconfirmed": "This bot is running in a pane this sidebar hasn't linked. Check the pane, then link it before restarting.",
    "chosen-home": "A worker in this pane or under it uses a separate login. Let the worker finish before restarting the bot.",
    duplicate: "More than one live pane is marked as this bot. Inspect those panes before restarting the bot.",
    "launch-folder-unverified": launchFolder,
    "linked-return-route": "A bot on another machine can't be restarted from inside a terminal. Nothing was done.",
    login: (out, r) => `This restart can't confirm or keep the Claude login ${paneName(out, r)} was started with. Open Herdr with the app home that uses that login and restart the bot there.`,
    "machine-unreachable": unreachable,
    "model-unavailable": "The saved model is unavailable. Choose a different model or use the default in Edit bot.",
    "opus-via-antigravity": "Antigravity can't run Claude Opus here. Choose a different agent or model in Edit bot.",
    "start-deadline": "Herdr ran out of time before it could start the bot. Start it from a terminal.",
    "target-ledger-mismatch": "The bot's link on its machine couldn't be confirmed. Check the pane on that machine before restarting.",
  }),
  stop: Object.freeze({
    "app-home": "This bot is linked in two app homes. Check both before stopping it.",
    "chosen-home": "A worker in this pane or under it uses a separate login. Let the worker finish before stopping the bot.",
    "detach-failed": "Couldn't clear the bot's link. Check its pane before trying again.",
    "helpers-unverified": "Couldn't verify the bot's helpers. Check the panes before trying again.",
    "kill-failed": "Couldn't stop the bot's pane. Check it before trying again.",
    "launch-folder-unverified": launchFolder,
    "ledger-disagreement": "The two machines disagree about the pane's link. Check it on both machines before stopping.",
    "machine-unreachable": unreachable,
    "own-pane": "Stop the bot from a pane that will stay open.",
    "pane-owner": "This pane or one of its helpers may belong to another bot. Check the panes before stopping.",
    "roster-changed": "The bot list changed. Reopen the bot's menu to try again.",
    "runtime-missing": "Install Node 22.7 or later or Bun on the bot's machine, then try again.",
    "shell-children-unverified": "Couldn't check the shell's child processes. Check its pane before stopping.",
    "unbound-pane": "Another pane carries this bot's name but isn't linked to it. Stop that pane in its own terminal.",
  }),
});
const STOPPED_LINKED = "The pane stopped, but its link couldn't be cleared. Check the bot's pane before trying again.";

/** The text of a bot's refusal: its own by code, else the one every row shares, else null. */
export function botRefusalText(what, out, r) {
  const own = Object.hasOwn(BOT_REFUSALS[what], out?.refused) ? BOT_REFUSALS[what][out.refused] : null;
  return typeof own === "function" ? own(out, r) : own ?? refusalText(out?.refused, r);
}

/** The one toast for a restart's answer ({ code, out }), of a pane or of a bot. */
export function restartToast(r, { code, out } = {}) {
  if (code === 0 && r.bot && out?.queued) return toast(r, `${r.name} will restart when it is idle.`, "info");
  const terminal = typeof out?.terminal === "string" ? out.terminal : null;
  // A pane's answer says the old one is gone; a bot's names the pane it replaced.
  const proven = r.bot ? code === 0 && terminal && !out.error : code === 0 && out?.ok === true && terminal && out.gone === true;
  if (proven) {
    const machine = r.machine ?? null;
    const address = machine && !terminal.includes("/") ? `${machine}/${terminal}` : terminal;
    const notes = [out.mode === "fresh" && !r.bot && r.agent ? "It started a new conversation." : null,
      out.place === "space" ? "It opened in a new tab." : out.place === "none" ? "It has no tab." : null,
      ...(!Array.isArray(out.warnings) ? [] : r.hidden && out.warnings.length ? ["There is a warning. Show names and look at the terminal."] : out.warnings)].filter(Boolean);
    return toast(r, [`${r.name} restarted. It is now ${paneSaid(r, address)}.`, ...notes].join("\n"), out.warnings?.length ? "warning" : "success", show(address));
  }
  if (out?.refused === "old-still-running" && terminal) {
    return toast(r, `${r.name} restarted in ${paneSaid(r, terminal, Boolean(r.shown))}, but the old one, ${paneSaid(r, r.terminal)}, is still running.`, "warning", show(r.terminal));
  }
  const facts = askOf(out);
  // A bot's lost conversation is only known here, so its button is the answer: a new one.
  if (facts) {
    return toast(r, `${questionText("restart", facts)}\nNothing was done.`, "warning",
      r.bot && facts.reasons.includes("no-session") ? ask(r, "fresh") : ask(r));
  }
  const text = r.bot ? botRefusalText("restart", out, r) : refusalText(out?.refused, r);
  if (text) return toast(r, `${text}${out.left ? `\nCheck ${paneSaid(r, String(out.left))}: it may have been left running.` : ""}`, "warning");
  return unconfirmed(r);
}

/** Whether an update's answer proves a new version: both were read, and they differ. */
export const versionChanged = (out) => Boolean(out?.before && out?.after) && out.before !== out.after && out.state === "changed";

/** Update's answer as { text, level }: an update is said only on a version read back as new. */
export function updateText(name, out) {
  if (versionChanged(out)) return { text: `${name} ${out.before} → ${out.after}. Restart agents to use it.`, level: "success" };
  if (out?.state === "failed") return { text: `${name} was not updated:${out.last ? ` ${out.last}` : " it gave no reason."}`, level: "error" };
  if (out?.state === "same" && out.after && out.before === out.after) {
    return { text: `${name} is still ${out.after}.${out.last ? ` ${out.last}` : ""}`, level: "info" };
  }
  return { text: "Could not confirm the update.", level: "warning" };
}

export function updateToast(r, { out } = {}) {
  const refused = out?.refused ? refusalText(out.refused, r) : null;
  if (refused) return toast(r, refused, "warning");
  const quiet = r.hidden && out?.last ? { ...out, last: out.state === "failed" ? "show names to read why." : null } : out;
  const { text, level } = updateText(UPDATES[r.agent]?.name ?? r.agent, quiet);
  return { ...toast(r, text, level), title: `Update ${UPDATES[r.agent]?.name ?? r.agent}${r.machine ? ` on ${r.shown ?? r.machine}` : ""}` };
}

/** Automagik's own update as a menu's last row reads it, from the state the sidebar shares. */
export function automagikRow(state) {
  const s = obj(state);
  if (s.busy?.what === "apply") return { label: "Updating Automagik…", disabled: true };
  if (s.kind === "update" && s.update?.version && s.update.version !== s.current) {
    return s.applyError ? { label: "Automagik update failed", hint: "Details" } : { label: `Update Automagik to ${s.update.version}` };
  }
  if (s.kind === "retry" || s.kind === "restore-failed") return { label: "Automagik update failed", hint: "Details" };
  return { label: s.current ? `Automagik ${s.current}` : "Automagik", hint: "Check" };
}

/** Said once Automagik was updated to `to`, and only when the state itself reports it: else null. */
export function automagikDone(state, to) {
  const s = obj(state);
  return s.kind === "current" && !s.busy && !s.applyError && Boolean(to) && s.current === to ? `Automagik is now ${to}.` : null;
}

// ---- running a request ----

/** `hc get` of a terminal: { state: "live", get } | { state: "gone" } | { state: "unknown" }. */
async function readPane(terminal, io) {
  let r;
  try { r = await io.hc(["get", terminal, "--json"]); } catch { return { state: "unknown" }; }
  let out = null;
  try { out = JSON.parse(r.code === 0 ? r.stdout : r.stderr); } catch { /* not JSON: unknown below */ }
  if (r.code === 0) return out?.address ? { state: out.state === "finished" ? "gone" : "live", get: out } : { state: "unknown" };
  return r.code === 3 && out?.error?.kind === "not_found" ? { state: "gone" } : { state: "unknown" };
}

/**
 * A terminal and what closing it now would cost: readPane's answer with `facts`. `io.children(pid,
 * machine)`: the process ids under its shell, or null; `io.below(terminal)`: the live terminals
 * it started; `io.screen(terminal)`: an agent's last lines, or null.
 */
export async function readFacts(r, io) {
  const pane = await readPane(r.terminal, io);
  if (pane.state !== "live") return pane;
  const { get } = pane;
  const shell = bareShellInForeground(get);
  const [children, screen] = await Promise.all([shell ? io.children(get.pid, machineFor(r).machine) : null, shell ? null : io.screen(r.terminal)]);
  return { ...pane, facts: paneFacts(get, { children, screen, below: io.below(r.terminal), pinned: Boolean(r.pinned) }) };
}

async function closePane(r, io) {
  const pane = await readFacts({ ...r, pinned: false }, io);
  if (pane.state === "gone") return toast(r, `${r.name} is already closed.`, "info");
  if (pane.state === "unknown") return unconfirmed(r);
  if (!samePin(r.pin, pane.get)) return toast(r, CHANGED, "warning");
  // It became busy, or started more helpers, after the menu looked: asked again, nothing ended.
  const { facts } = pane;
  if ((!r.force && facts.reasons.length) || (r.force && facts.helpers > (r.helpers ?? 0))) {
    return toast(r, `${questionText("close", facts)}\nNothing was done.`, "warning", ask(r));
  }
  let ended;
  try { ended = await io.hc(["kill", r.terminal, "--json"]); } catch { return unconfirmed(r); }
  const until = io.now() + GONE_MS;
  for (;;) {
    const after = await readPane(r.terminal, io);
    if (after.state === "gone" || (after.state === "live" && !samePin(r.pin, after.get))) return toast(r, `${r.name} is closed.`, "success");
    if (ended.code !== 0 || io.now() >= until) return unconfirmed(r);
    await io.sleep(250);
  }
}

async function restart(r, io) {
  if (!r.bot) return restartToast(r, await io.cli(paneRestartArgs(r)));
  // `am restart` checks the bot's own binding; the generation is checked here as well.
  if (r.terminal) {
    const pane = await readPane(r.terminal, io);
    if (pane.state === "gone" || (pane.state === "live" && !samePin(r.pin, pane.get))) return toast(r, CHANGED, "warning");
    if (pane.state === "unknown") return unconfirmed(r);
  }
  return restartToast(r, await io.cli(botRestartArgs(r)));
}

async function stop(r, io) {
  const { code, out } = await io.cli(stopArgs(r));
  if (code === 0 && out?.id === r.bot && (out.stopped === true || out.running === false)) {
    return toast(r, out.stopped ? `Stopped ${r.name}.` : `${r.name} isn't running.`, "info");
  }
  const facts = askOf(out);
  const text = botRefusalText("stop", out, r);
  // The pane did stop, so "nothing was done" would be false. "stop-failed" is `am stop`'s word for no code.
  if (out?.paneAction === "stopped" && (facts || text || out.refused === "stop-failed")) return toast(r, STOPPED_LINKED, "warning");
  if (facts) return toast(r, `${questionText("stop", facts)}\nNothing was done.`, "warning", ask(r));
  return text ? toast(r, text, "warning") : unconfirmed(r);
}

/**
 * Update, and with `then` restart the agent it was asked from: only after a version read back as
 * new, and only while that agent is idle; else the toast offers the restart.
 */
async function update(r, io) {
  const answer = await io.cli(updateArgs(r));
  const said = updateToast(r, answer);
  if (!r.then || !versionChanged(answer.out)) return said;
  const again = { ...r, what: "restart", agent: r.agent, force: false, fresh: false, queue: false };
  const restarted = await restart(again, io);
  if (restarted.level === "success") return { ...restarted, title: said.title, body: `${said.body}\n${restarted.body}` };
  return { ...said, level: "warning", body: `${said.body}\n${r.name} was not restarted: ${restarted.body}`, action: ask(r) };
}

async function openFolder(r, io) {
  try {
    const { code, stderr } = await io.exec(...io.opener(r.what, r.folder));
    return code === 0 ? null : toast(r, (!r.hidden && String(stderr ?? "").trim()) || "The folder did not open.", "error");
  } catch (e) { return toast(r, r.hidden ? "The folder did not open." : String(e?.message ?? e), "error"); }
}

/**
 * Runs one taken request; resolves with its toast (null: nothing to say). `io`: { hc, cli, exec,
 * children, below, screen, opener, sleep, now, offline(machine) }. `io.cli(args)` is `am <args>
 * --json` as { code, out }. Nothing is ever run here for a row of another machine.
 */
export async function runRequest(r, io) {
  try {
    const { conflict, machine } = machineFor(r);
    if (conflict) return toast(r, CHANGED, "warning");
    if (machine && io.offline(machine)) return toast(r, refusalText("machine-offline", { machine, shown: r.shown }), "warning");
    if (["open", "reveal"].includes(r.what)) return machine ? null : await openFolder(r, io);
    if (r.what !== "update" && !r.pin) return unconfirmed(r);
    return await { restart, update, close: closePane, stop }[r.what]({ ...r, machine }, io);
  } catch (e) {
    io.log?.(e);
    return unconfirmed(r);
  }
}

/**
 * The shown sidebar's side: takes what menus left in shared state, runs it and says each result
 * once. `host`: { get(key), set(key, value), notify, spawn(fn), changed(), io }.
 */
export class PaneRunner {
  constructor(host) {
    this.host = host;
    this.mine = new Map(); // runKey -> its entry in RUNNING_KEY
  }

  /** Says a result. Names hidden since the menu asked: it was worded with the real ones, so `plain` instead. */
  say(r, toast, plain = "It ended, and names were hidden meanwhile. Look at the terminal, or show names and try again.") {
    const { get, notify } = this.host;
    notify(r.hidden || get("names.hidden") !== true ? toast
      : { ...toast, title: TITLES[r.what], body: plain });
  }

  /** One look, on the sidebar's timer. */
  tick() {
    const { get, set, io } = this.host;
    const now = io.now();
    if ([...this.mine.values()].some((e) => now - e.beat >= BEAT_MS)) {
      for (const e of this.mine.values()) e.beat = now;
      this.publish(now);
    }
    const waiting = get(REQUESTS_KEY);
    if (!Object.keys(obj(waiting)).length) return;
    const { taken, busy, rest } = take(waiting, get(RUNNING_KEY), now);
    set(REQUESTS_KEY, rest);
    for (const r of busy) {
      const body = r.what === "update" ? "An update is already running. Nothing was done." : "Another action is still running on it. Nothing was done.";
      this.say(r, toast(r, body, "info"), body);
    }
    for (const r of taken) this.start(r, now);
  }

  publish(now) {
    const { get, set } = this.host;
    set(RUNNING_KEY, { ...alive(get(RUNNING_KEY), now), ...Object.fromEntries([...this.mine].map(([k, e]) => [k, { ...e }])) });
  }

  start(r, now) {
    const { get, set, spawn, changed, io } = this.host;
    const key = runKey(r);
    this.mine.set(key, { id: r.id, what: r.what, terminal: r.terminal, at: now, beat: now });
    this.publish(now);
    changed();
    spawn(async () => {
      const said = await runRequest(r, io);
      this.mine.delete(key);
      const left = alive(get(RUNNING_KEY), io.now());
      delete left[key];
      set(RUNNING_KEY, left);
      if (said) this.say(r, said);
      changed();
    });
  }
}
