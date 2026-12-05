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

/** Remove one row from a parsed roster's source text, preserving the surviving rows' bytes. */
export function botDeletionText(text, index, count) {
  if (!Number.isInteger(index) || count < 2 || index < 0 || index >= count) return null;
  let depth = 0;
  let delimiters = null;
  for (const { 0: token, index: offset } of text.matchAll(/"(?:[^"\\]|\\.)*"|[[\]{},:]/gs)) {
    if (depth === 1 && token.startsWith('"') && JSON.parse(token) === "bots") {
      const value = /^\s*:\s*\[/.exec(text.slice(offset + token.length));
      if (value) {
        if (delimiters !== null) return null;
        delimiters = [offset + token.length + value[0].length - 1];
      }
    }
    if (depth === 2 && delimiters && delimiters.length <= count && (token === "," || token === "]")) {
      delimiters.push(offset);
    }
    if (token === "[" || token === "{") depth += 1;
    if (token === "]" || token === "}") depth -= 1;
  }
  if (delimiters?.length !== count + 1) return null;
  const [before, after] = [delimiters[index], delimiters[index + 1]];
  if (index < count - 1) return text.slice(0, before + 1) + text.slice(after + 1);
  const end = before + 1 + text.slice(before + 1, after).trimEnd().length;
  return text.slice(0, before) + text.slice(end);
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
const stoppedByCommand = (r) => r.event === "detach" && r.reason === "finished";
const START_PAIR_MS = 1000;
const timeBetween = (a, b) => Math.abs(Date.parse(a.at) - Date.parse(b.at));

function restartBindings(attach) {
  const bindings = new Set();
  for (const [i, move] of attach.entries()) {
    if (!movedByRestart(move)) continue;
    // A restart writes the detach and new binding together. Adoption writes them in reverse.
    const adjacent = [attach[i + 1], attach[i - 1]].filter((row) => row?.event === "attach" && row.by === "start"
      && row.bot === move.bot && row.core === move.core && row.project === move.project && !bindings.has(row)
      && (row.terminal !== move.terminal || row.created_ms !== move.created_ms) && timeBetween(row, move) <= START_PAIR_MS);
    adjacent.sort((a, b) => timeBetween(a, move) - timeBetween(b, move));
    if (adjacent.length) bindings.add(adjacent[0]);
  }
  return bindings;
}

function matchingSeat(binding, starts, paired, restarted) {
  let match = null, closest = Infinity;
  for (const seat of starts) {
    if (paired.has(seat) || seat.botId !== binding.bot || seat.terminal !== binding.terminal) continue;
    if (seat.core && binding.core && seat.core !== binding.core) continue;
    if (seat.created_ms != null && seat.created_ms !== binding.created_ms) continue;
    const distance = timeBetween(binding, seat);
    // Some restarts wait for helpers after writing the binding. The pane generation
    // still identifies the seat when its row comes later.
    const sameGeneration = restarted && seat.core === binding.core && seat.created_ms != null;
    if (distance < closest && (distance <= START_PAIR_MS || sameGeneration)) {
      match = seat;
      closest = distance;
    }
  }
  return match;
}

function menuAttachLabel(row) {
  if (movedByRestart(row)) return "Restarted";
  if (row.event === "end" || stoppedByCommand(row)) return "Stopped";
  if (row.event === "detach") return "Pane unlinked";
  return row.by === "start" ? "Started" : "Pane linked";
}

function cliAttachLabel(row) {
  if (stoppedByCommand(row)) return `stopped in ${row.terminal}`;
  const action = row.event === "attach" ? "attached to" : row.event === "detach" ? "detached from" : "ended in";
  return joined(`${action} ${row.terminal}`, row.by && `by ${row.by}`, row.reason);
}

/**
 * The history as lines to show, newest first: { timeline: [{ at, text }], workers: [text],
 * transcript }. Attach, detach, end and start rows share the timeline.
 */
export function historyLines(h, { forMenu = false } = {}) {
  const attach = h?.attach ?? [];
  const starts = h?.starts ?? [];
  const paired = new Set();
  const restartedSeats = new Set();
  const moves = forMenu ? restartBindings(attach) : new Set();
  const displayed = forMenu ? attach.filter((r) => {
    if (r.event !== "attach" || r.by !== "start") return true;
    const restarted = moves.has(r);
    const seat = matchingSeat(r, starts, paired, restarted);
    if (seat) {
      paired.add(seat);
      if (restarted) restartedSeats.add(seat);
    }
    return !restarted && !seat;
  }) : attach;
  const events = [
    ...displayed.map((r) => ({ at: stamp(r.at), text: forMenu ? menuAttachLabel(r) : cliAttachLabel(r) })),
    ...starts.filter((r) => !restartedSeats.has(r))
      .map((r) => ({ at: stamp(r.at), text: forMenu ? joined("Started", r.model) : joined(`started in ${r.terminal}`, r.agent, r.model) })),
    ...(h?.sessions ?? []).map((r) => ({ at: stamp(r.at), text: forMenu ? "Session" : `session ${String(r.session ?? "?").slice(0, 8)} in ${r.terminal}` })),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const workers = [...(h?.workers ?? [])].reverse().map((r) => forMenu
    ? `${when(r.at)} ${r.branch || r.task || "Worker started"}`
    : joined(`${when(r.at)} ${r.branch || r.task || r.terminal}`, r.role, r.template || r.agent, r.terminal));
  return { timeline: events.map((e) => ({ at: e.at, text: `${when(e.at)} ${e.text}` })), workers, transcript: h?.transcript ?? null };
}

/**
 * Menu items in display order. A label-only pane counts as running. Stop needs a pane pin.
 * Fresh restart and unlink use the live binding when available. `pane` is the eligible focused agent pane.
 */
export function menuItems({ planned = false, live = null, focus = live, pane = null, offline = false, paired = false,
  queued = false, canStop = false } = {}) {
  if (offline) return ["inspect"];
  const running = Boolean(live || focus);
  return [
    ...(planned ? [] : [
      ...(focus ? ["focus"] : []),
      running ? "restart" : "start",
      ...(live && !paired ? ["restart-fresh"] : []),
      ...(!paired ? ["restart-on"] : []),
      ...(!running && pane ? ["attach"] : []),
      ...(running && queued ? ["cancel-restart"] : []),
      ...(live && canStop ? ["stop"] : []),
    ]),
    "configure", "inspect",
    ...(!planned && live ? ["detach"] : []),
    "delete",
  ];
}
