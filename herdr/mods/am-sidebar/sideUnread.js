// Idle agents marked unread, kept in shared "agents.unread":
//
//   { address: { left } }   left: another pane has had the focus since the mark
//
// A marked idle agent is drawn as done. Herdr's own status doesn't change, so its tab bar and its
// sounds still treat it as idle. The sidebar on screen drops a mark once it has served (settled()).
//
// Modified from herdr-powertools' spaces-sidebar/unread.js and the settle step of
// mark-agents-unread/main.js (https://github.com/stefanoginella/herdr-powertools, commit 9211d29),
// Copyright 2026 Stefano Ginella, Apache-2.0. See NOTICE in this folder.

import { shared, setShared } from "herdr";

export const KEY = "agents.unread";
/** An agent gone this long, with its machine's list readable, loses its mark. */
export const GONE_MS = 10_000;

export function marks() {
  const m = shared(KEY);
  return m && typeof m === "object" && !Array.isArray(m) ? m : {};
}

export function unmark(address) {
  const { [address]: had, ...rest } = marks();
  if (had) setShared(KEY, rest);
}

/** Marks an idle agent, or takes its mark off. A working one says for itself when it ends. */
export function toggle(address, status) {
  if (marks()[address]) unmark(address);
  else if (status === "idle") setShared(KEY, { ...marks(), [address]: { left: false } });
}

/**
 * The marks less the ones that have served: the agent was opened again after the focus had been
 * elsewhere, it is no longer idle, or its terminal is gone. Pure.
 *
 * `all`: the marks; `agents`: agents() rows; `terminals`: terminals() rows (an agent can be unlisted
 * while its terminal lives, so only a dead or absent terminal counts as gone); `pane`: the focused
 * pane; `ready(machine)`: whether that machine's list can be read (null: this computer, always);
 * `missing`: address -> since when it has been gone, kept by the caller and changed here.
 * Returns { marks, changed, wakeAt }: `wakeAt` is when a gone mark falls due, or null.
 */
export function settled({ all, agents = [], terminals = [], pane = null, ready = () => true, missing = {}, now = 0 }) {
  const by = new Map(agents.map((a) => [a.address, a]));
  const live = new Set(terminals.filter((k) => k.state === "live").map((k) => k.address));
  const next = {};
  let changed = false, wakeAt = null;
  for (const address of Object.keys(missing)) if (!all[address]) delete missing[address];
  for (const [address, m] of Object.entries(all)) {
    const a = by.get(address);
    let keep = m && typeof m === "object" ? m : { left: false };
    if (a) {
      delete missing[address];
      if (a.status !== "idle" || (a.focused && keep.left)) keep = null;
      else if (!keep.left && !a.focused && pane && pane !== a.pane) keep = { left: true };
    } else if (live.has(address) || !ready(address.includes("/") ? address.split("/")[0] : null)) {
      // Only unlisted, or its machine is away: only time with the list readable counts.
      delete missing[address];
    } else {
      const due = (missing[address] ??= now) + GONE_MS;
      if (now >= due) { keep = null; delete missing[address]; } else wakeAt = Math.min(wakeAt ?? due, due);
    }
    if (keep !== m) changed = true;
    if (keep) next[address] = keep;
  }
  return { marks: next, changed, wakeAt };
}
