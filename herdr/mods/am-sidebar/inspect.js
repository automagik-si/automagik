// A bot's right-click menu (create.js menuBody) and its History view, as plain data:
// which items the menu shows, and what the two ledgers say a bot did (`automagik-herdr
// history`). Pure: no `herdr`, no `node:` import, so the CLI, the form and the tests share
// it. It reads the ledgers' rows as they are and changes neither row shape. Apache-2.0.

import { descendantsOf, mainBotOf } from "./model.js";

/** Follow the stored roster for deletion, including entries the sidebar cannot display. */
export function botDeletePlan(file, raw, bot, project) {
  const others = raw.bots.filter((b) => b?.id !== bot.id);
  const direct = others.filter((b) => b?.lead === bot.id);
  const members = direct.filter((b) => b.kind === "member" && (!b.leadProject || b.leadProject === project));
  const main = mainBotOf(file);
  const canReassign = Boolean(main && members.length && members.length === direct.length);
  const indirect = canReassign ? [] : [...descendantsOf(file, bot.id, { project })]
    .map((id) => file.bots.find((b) => b.id === id)?.name ?? id);
  const leads = [...new Set([...direct.map((b) => b.name ?? b.id), ...indirect])];
  return { others, members, leads, main, canReassign };
}

/** How many rows of each kind the history keeps, newest last. */
export const HISTORY_LIMIT = 20;

const stamp = (at) => (typeof at === "string" ? at : "");
const latest = (rows, limit) => (limit > 0 ? rows.slice(-limit) : []);

/**
 * What a bot did, by the attach ledger's rows (attach.js readAttach) and the workers ledger's
 * (workers.js readLedger): `attach`, its attach/detach/end rows; `starts`, the seat start rows
 * (start and attach); `workers`, the worker start rows it asked for; `sessions`, the Claude
 * session rows of the terminals it played in, each while it played there by the rows' times;
 * `transcript`, the newest session's transcript path, or null. Each list keeps its last
 * `limit` rows, in file order. Session rows carry a terminal id and no core, so the match is
 * exact once a pane's detach or end row is written: a terminal id hc reused before the sweep
 * writes that end row can show the new pane's sessions here meanwhile.
 */
export function botHistory({ attachRows = [], ledgerRows = [], botId, limit = HISTORY_LIMIT }) {
  const attach = attachRows.filter((r) => r?.bot === botId);
  const seat = (r) => r?.event === "start" && r.kind === "seat";
  const starts = ledgerRows.filter((r) => seat(r) && r.botId === botId);
  const workers = ledgerRows.filter((r) => r?.event === "start" && r.kind === "worker" && r.botId === botId);
  // Who held each terminal from when: every bot's attach rows and seat starts, by time.
  const holds = [
    ...attachRows.filter((r) => r?.event === "attach").map((r) => ({ terminal: r.terminal, bot: r.bot, at: stamp(r.at) })),
    ...attachRows.filter((r) => r?.event === "detach" || r?.event === "end").map((r) => ({ terminal: r.terminal, bot: null, at: stamp(r.at) })),
    ...ledgerRows.filter(seat).map((r) => ({ terminal: r.terminal, bot: r.botId, at: stamp(r.at) })),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const holder = (terminal, at) => {
    let who = null;
    for (const h of holds) {
      if (h.at > at) break;
      if (h.terminal === terminal) who = h.bot;
    }
    return who;
  };
  const sessions = ledgerRows.filter((r) => r?.event === "session" && typeof r.terminal === "string"
    && holder(r.terminal, stamp(r.at)) === botId);
  const transcript = [...sessions].reverse().find((r) => typeof r.transcript === "string" && r.transcript)?.transcript ?? null;
  return { bot: botId, attach: latest(attach, limit), starts: latest(starts, limit), workers: latest(workers, limit),
    sessions: latest(sessions, limit), transcript };
}

const when = (at) => (typeof at === "string" && at.length >= 16 ? `${at.slice(0, 10)} ${at.slice(11, 16)}` : "?");
const joined = (...parts) => parts.filter(Boolean).join(" · ");
const movedByRestart = (r) => r?.event === "detach" && r.by === "start" && r.reason === "moved";

function menuAttachLabel(row) {
  if (movedByRestart(row)) return "Restarted";
  if (row.event === "end") return "Stopped";
  if (row.event === "detach") return "Pane unlinked";
  return row.by === "start" ? "Started" : "Pane linked";
}

/**
 * The history as lines to show, newest first: { timeline: [{ at, text }], workers: [text],
 * transcript }. Attach, detach, end and start rows share the timeline.
 */
export function historyLines(h, { forMenu = false } = {}) {
  const attach = h?.attach ?? [];
  const starts = h?.starts ?? [];
  const displayed = forMenu ? attach.filter((r, i) => {
    if (r.event !== "attach" || r.by !== "start") return true;
    // A restart writes the move and then the new binding. Show the move once.
    if (movedByRestart(attach[i - 1])) return false;
    return !starts.some((start) => start.at === r.at && start.terminal === r.terminal);
  }) : attach;
  const events = [
    ...displayed.map((r) => ({ at: stamp(r.at), text: forMenu ? menuAttachLabel(r) : joined(`${r.event === "attach" ? "attached to" : r.event === "detach" ? "detached from" : "ended in"} ${r.terminal}`,
      r.by && `by ${r.by}`, r.reason) })),
    ...starts.map((r) => ({ at: stamp(r.at), text: forMenu ? joined("Started", r.model) : joined(`started in ${r.terminal}`, r.agent, r.model) })),
    ...(h?.sessions ?? []).map((r) => ({ at: stamp(r.at), text: forMenu ? "Session" : `session ${String(r.session ?? "?").slice(0, 8)} in ${r.terminal}` })),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const workers = [...(h?.workers ?? [])].reverse().map((r) => forMenu
    ? `${when(r.at)} ${r.branch || r.task || "Worker started"}`
    : joined(`${when(r.at)} ${r.branch || r.task || r.terminal}`, r.role, r.template || r.agent, r.terminal));
  return { timeline: events.map((e) => ({ at: e.at, text: `${when(e.at)} ${e.text}` })), workers, transcript: h?.transcript ?? null };
}

/**
 * Menu items in display order. A label-only pane counts as running. Fresh restart and
 * unlink still require a confirmed binding. `pane` is the eligible focused agent pane.
 */
export function menuItems({ planned = false, live = null, focus = live, pane = null, offline = false, paired = false, queued = false } = {}) {
  if (offline) return ["inspect"];
  const running = Boolean(live || focus);
  return [
    ...(planned ? [] : [
      ...(focus ? ["focus"] : []),
      running ? "restart" : "start",
      ...(live && !paired ? ["restart-fresh"] : []),
      ...(!paired ? ["restart-on"] : []),
      ...(!running && pane ? ["attach"] : []),
    ]),
    ...(queued ? ["cancel-restart"] : []),
    "configure", "inspect",
    ...(!planned && live ? ["detach"] : []),
    "delete",
  ];
}
