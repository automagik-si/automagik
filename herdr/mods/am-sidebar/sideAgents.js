// What the sidebar knows about the agents under each space, from one render's snapshot. Pure: no
// Herdr import. sideAgentRow.js draws the rows.
//
// Modified from herdr-powertools' spaces-sidebar/agents.js and agent-row.js
// (https://github.com/stefanoginella/herdr-powertools, commit 9211d29), Copyright 2026
// Stefano Ginella, Apache-2.0. See NOTICE in this folder.

export const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
const higher = (a, b) => ((RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a);

// A sub-agent without a pane isn't in agents(): its raw word, error counting as blocked. It is never
// done: it reports to its parent, and the parent's done is the news. A kept one is in agents() too
// and keeps its own status.
export const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  return k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status;
};

// The agents with a blocked helper, however deep. Follow live parent links up from each blocked one,
// stopping at an ancestor already visited; the order of terminals can vary.
function blockedParents(all, listed) {
  const parents = new Map(), blocked = new Set();
  for (const k of all) {
    if (k.state !== "live" || !k.parent) continue;
    parents.set(k.address, k.parent);
    if (kidStatus(k, listed) === "blocked") blocked.add(k.parent);
  }
  // Set iteration visits the ancestors added here too, each at most once.
  for (const address of blocked) {
    const parent = parents.get(address);
    if (parent) blocked.add(parent);
  }
  return blocked;
}

/**
 * Per space id: { count, status }, how many agents it has and the most urgent state among them. An
 * idle agent marked unread counts as done; a blocked helper makes its agent's space blocked without
 * adding to the count.
 */
export function activityOf(agents, all, unread = {}) {
  const blocked = blockedParents(all, new Map(agents.map((a) => [a.address, a.status])));
  const out = new Map();
  for (const a of agents) {
    const own = out.get(a.space) ?? { count: 0, status: "idle" };
    const status = blocked.has(a.address) ? "blocked" : a.status === "idle" && unread[a.address] ? "done" : a.status;
    out.set(a.space, { count: own.count + 1, status: higher(own.status, status) });
  }
  return out;
}

/** The more urgent of two states. */
export const urgent = higher;

/**
 * The listed agents that another drawn row already shows as its helper: one whose live parent, or
 * that one's parent, has a row (`drawn(address)`). `byAddress`: terminal address -> its row.
 */
export function nestedIn(agents, byAddress, drawn) {
  const out = new Set();
  for (const a of agents) {
    const seen = new Set([a.address]);
    for (let at = byAddress.get(a.address)?.parent; at && !seen.has(at); at = byAddress.get(at)?.parent) {
      if (byAddress.get(at)?.state !== "live") break;
      if (drawn(at)) { out.add(a.address); break; }
      seen.add(at);
    }
  }
  return out;
}

/**
 * The address whose row is marked as the open one: a terminal shown in place of another, else the
 * open terminal when it has a row (`own`), else the agent Herdr names, if it is in the open tab or in
 * no pane. With no agent in the open pane Herdr names another one, in any tab: that is not open. With
 * an agent block in the layout (`block`) the agent it names is on screen whatever tab is open.
 */
export function openRow(focused, panes, { block = false, own = () => false } = {}) {
  if (!focused) return null;
  const { shown, terminal, agent, tab } = focused;
  if (shown) return shown;
  if (block && agent) return agent;
  if (terminal && own(terminal)) return terminal;
  const pane = agent ? panes.find((p) => p.terminal === agent) : null;
  return agent && (!pane || !tab || pane.tab === tab) ? agent : null;
}

/** Pinned rows first, each part in its own order. */
export const pinnedFirst = (rows, pinned) => [...rows.filter(pinned), ...rows.filter((r) => !pinned(r))];

/** An agent's helpers' fold: as the person chose, else as the layout says; one that needs you shows. */
export function helpersFold(address, statuses, choices, folded = false) {
  const forced = statuses.includes("blocked");
  return { forced, count: statuses.length, folded: statuses.length > 0 && !forced && Boolean(choices[address] ?? folded),
    top: statuses.reduce(higher, null) };
}

/** "<1m", "12m", "3h", "2d": how long since a row changed. */
export function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}
