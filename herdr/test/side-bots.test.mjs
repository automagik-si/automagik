// The bots a project shows in the sidebar (sideBots.js) and the agents beside them (sideAgents.js),
// pure; then the drawn sidebar: stopped bots fold, a project without a space goes last, and every
// agent is drawn once. The agents' rows are after herdr-powertools' agents.test.mjs and
// agent-row.test.mjs (commit 9211d29, Copyright 2026 Stefano Ginella, Apache-2.0).
import { test } from "node:test";
import assert from "node:assert/strict";
import { botRows, linesOf, stoppedFold, stoppedText } from "../mods/am-sidebar/sideBots.js";
import { activityOf, duration, helpersFold, kidStatus, nestedIn, pinnedFirst, urgent } from "../mods/am-sidebar/sideAgents.js";
import { categoryFold, projectId } from "../mods/am-sidebar/rows.js";
import { parseBots } from "../mods/am-sidebar/model.js";
import { index, nodes, textOf } from "./gpui-stub.mjs";
import { load, setSnapshot, sidebar, state } from "./sidebar-tree.mjs";

const PROJECT = "/fixture/project";
const id = (n) => `b-fixture${n}aaa`.slice(0, 12);
const node = (n, { live = true, planned = false, members = [], category = null } = {}) => ({
  bot: { id: id(n), name: `Bot ${n}`, category, ...(planned ? { planned: { wave: 1 } } : {}) }, live: live ? { terminal: `t${n}` } : null,
  planned, status: live ? "idle" : null, members, helpers: [] });
const tree = (main, categories = [], uncategorised = []) => ({ key: PROJECT, machine: null, main, categories, uncategorised, warnings: [] });
const said = (rows) => rows.map((r) => (r.kind === "bot" ? `${r.node.bot.name}@${r.depth}` : r.kind === "category" ? `# ${r.title}` : r.text));

test("running bots are rows, every other one is behind one folded line that says how many", () => {
  const t = tree(node(1), [{ id: "c1", title: "Code", bots: [node(2), node(3, { live: false }), node(4, { live: false, planned: true })] }]);
  assert.deepEqual(said(botRows(t)), ["Bot 1@0", "Bot 2@0", "1 stopped bot · 1 planned"]);
  const open = new Map([[stoppedFold(t), true]]);
  assert.deepEqual(said(botRows(t, { open })), ["Bot 1@0", "Bot 2@0", "1 stopped bot · 1 planned", "Bot 3@0", "Bot 4@0"]);
  assert.equal(stoppedFold(t), `s:${projectId(t)}`);
});

test("the folded line's words", () => {
  assert.equal(stoppedText(1, 0), "1 stopped bot");
  assert.equal(stoppedText(3, 0), "3 stopped bots");
  assert.equal(stoppedText(0, 1), "1 planned bot");
  assert.equal(stoppedText(2, 4), "2 stopped bots · 4 planned");
});

test("a category heading is drawn only when two or more have a bot running, and folds", () => {
  const cats = (second) => [{ id: "c1", title: "Code", bots: [node(2)] }, { id: "c2", title: "Docs", bots: [node(3, { live: second })] }];
  assert.deepEqual(said(botRows(tree(node(1), cats(false)))), ["Bot 1@0", "Bot 2@0", "1 stopped bot"]);
  const t = tree(node(1), cats(true));
  assert.deepEqual(said(botRows(t)), ["Bot 1@0", "# Code", "Bot 2@0", "# Docs", "Bot 3@0"]);
  assert.deepEqual(said(botRows(t, { open: new Map([[categoryFold(t, "c1"), false]]) })), ["Bot 1@0", "# Code", "# Docs", "Bot 3@0"]);
});

test("a member nests under a running lead, and stands in for a stopped one", () => {
  assert.deepEqual(said(botRows(tree(node(1, { members: [node(2, { members: [node(3)] })] })))), ["Bot 1@0", "Bot 2@1", "Bot 3@2"]);
  assert.deepEqual(said(botRows(tree(node(1, { members: [node(2, { live: false, members: [node(3)] })] })))), ["Bot 1@0", "Bot 3@1", "1 stopped bot"]);
});

test("a bot whose agent is not seen in front yet, but holds a live terminal, stays with the running ones", () => {
  const t = tree(node(1, { live: false }));
  assert.deepEqual(said(botRows(t)), ["1 stopped bot"]);
  assert.deepEqual(said(botRows(t, { holds: () => true })), ["Bot 1@0"]);
  assert.deepEqual(botRows(null), []);
});

test("the tree lines before helpers", () => {
  assert.deepEqual(linesOf([0, 1, 1, 0]), [["├"], ["│", "├"], ["│", "└"], ["└"]]);
  assert.deepEqual(linesOf([0, 1, 2]), [["└"], ["", "└"], ["", "", "└"]]);
});

const agent = (address, space, more = {}) => ({ address, space, status: "idle", ...more });
const live = (address, parent, status) => ({ address, parent, state: "live", status });

test("a space speaks for its most urgent agent, an unread one counting as done", () => {
  const agents = [agent("t1", "a"), agent("t2", "a", { status: "working" }), agent("t3", "b")];
  const act = activityOf(agents, [], { t1: { left: false }, t2: {}, t3: { left: true } });
  assert.deepEqual([act.get("a"), act.get("b"), act.has("c")], [{ count: 2, status: "done" }, { count: 1, status: "done" }, false]);
  assert.equal(activityOf(agents, []).get("a").status, "working");
  assert.equal(urgent("done", "blocked"), "blocked");
  assert.equal(urgent("working", undefined), "working");
});

test("a blocked helper, however deep, raises its space without adding an agent; a dead one does not", () => {
  const agents = [agent("t1", "a", { status: "working" }), agent("host/t1", "host/b")];
  const act = activityOf(agents, [live("t3", "t2", "error"), live("t2", "t1", "working")]);
  assert.deepEqual([act.get("a"), act.get("host/b")], [{ count: 1, status: "blocked" }, { count: 1, status: "idle" }]);
  assert.equal(activityOf(agents, [{ ...live("t2", "t1", "blocked"), state: "exited" }, live("t3", "t2", "error")]).get("a").status, "working");
  // Parents that name each other end the walk.
  assert.equal(activityOf(agents, [live("x", "y", "blocked"), live("y", "x", "working")]).get("a").status, "working");
});

test("a kept helper is drawn in its parent's tree, not as an agent of its own", () => {
  const rows = [live("t2", "t1"), live("t3", "t2"), live("t5", "t4"), { ...live("t4", "t1"), state: "exited" }];
  const by = new Map([["t1", { address: "t1", state: "live" }], ...rows.map((r) => [r.address, r])]);
  const nested = nestedIn(["t1", "t2", "t3", "t5"].map((a) => agent(a, "a")), by, (x) => x === "t1");
  assert.deepEqual([...nested], ["t2", "t3"], "t5's parent has exited: it keeps a row of its own");
});

test("helper statuses, folds, pins and ages", () => {
  const listed = new Map([["t2", "done"]]);
  assert.equal(kidStatus({ address: "t2", status: "working" }, listed), "done");
  assert.equal(kidStatus({ address: "t3", status: "error" }, listed), "blocked");
  assert.equal(kidStatus({ address: "t3", status: "done" }, listed), "idle", "its parent's done is the news");
  assert.deepEqual(helpersFold("t1", ["working"], {}), { forced: false, count: 1, folded: false, top: "working" });
  assert.equal(helpersFold("t1", ["working"], {}, true).folded, true);
  assert.equal(helpersFold("t1", ["working"], { t1: false }, true).folded, false, "the person's choice wins");
  assert.equal(helpersFold("t1", [], { t1: true }).folded, false);
  assert.deepEqual(helpersFold("t1", ["idle", "blocked"], { t1: true }), { forced: true, count: 2, folded: false, top: "blocked" });
  assert.deepEqual(pinnedFirst([1, 2, 3, 4], (n) => n % 2 === 0), [2, 4, 1, 3]);
  assert.deepEqual([59e3, 12 * 60e3, 3 * 3600e3, 50 * 3600e3].map(duration), ["<1m", "12m", "3h", "2d"]);
});

// ---- the drawn sidebar ----

const Spaces = await load();
const claude = { key: "claude", name: "Claude Code", agent: true };
const file = (bots) => parseBots(JSON.stringify({ version: 1, categories: [], bots }));
const main = { id: id(1), kind: "main", name: "Bot 1", role: "", agent: "claude" };

function draw({ spaces, terminals = [], bots = [], shared = {} }) {
  const agents = terminals.filter((t) => t.space).map((t, i) => ({ address: t.address, pane: `p${i}`, tab: `${t.space}-tab`, space: t.space, program: claude, status: t.status }));
  const snap = { terminals: terminals.map((t) => ({ state: "live", labels: {}, program: claude, cwd: PROJECT, created_ms: 200, ...t })),
    panes: agents.map((a) => ({ pane: a.pane, terminal: a.address, tab: a.tab, program: claude, cwd: PROJECT, title: `✳ job ${a.address}` })), agents,
    spaces: spaces.map((s) => ({ name: s, folder: PROJECT, machine: null, active: true, status: "idle", id: s, tabs: [{ id: `${s}-tab`, name: "1" }] })), bots };
  setSnapshot(snap);
  for (const [k, v] of Object.entries(shared)) state.shared.set(k, v);
  const view = sidebar(Spaces, snap);
  view.ledger = null;
  const cx = { notify() {}, stop_propagation() {} };
  const render = () => index(view.render(cx));
  render();
  return { view, render, cx };
}

test("the stopped bots' line opens on a click, and a stopped bot's own click opens its menu", () => {
  const d = draw({ spaces: ["s1"], bots: [{ ...file([main]), key: PROJECT, machine: null, spaces: ["s1"] }] });
  const fold = [...nodes.keys()].find((k) => String(k).startsWith("row-s:"));
  assert.match(textOf(nodes.get(fold)), /1 stopped bot/);
  assert.equal(nodes.has(`row-b:${id(1)}`), false);
  nodes.get(fold).click(null, d.cx);
  d.render();
  state.opened = [];
  nodes.get(`row-b:${id(1)}`).click(null, d.cx);
  assert.equal(state.opened.length, 1);
});

test("a project with bots and no open space is in the last group, with Start", () => {
  draw({ spaces: [], bots: [{ ...file([main]), key: PROJECT, machine: null, spaces: [] }] });
  const keys = [...nodes.keys()].map(String);
  assert.ok(keys.includes("other-projects"), keys.join(" "));
  assert.ok(keys.some((k) => k.startsWith("project-start-")));
  assert.ok(keys.indexOf("other-projects") > keys.indexOf("space-list"));
});

test("an agent that is another's helper is drawn once, under it, and a pinned one first on its own", () => {
  const terminals = [{ address: "t1", space: "s1", status: "working" }, { address: "t2", space: "s1", status: "idle", parent: "t1" }, { address: "t3", space: "s1", status: "idle" }];
  draw({ spaces: ["s1"], terminals });
  const rows = () => [...nodes.keys()].map(String).filter((k) => /^(ag|sub)-t/.test(k));
  assert.deepEqual(rows(), ["ag-t1", "sub-t2", "ag-t3"]);
  assert.deepEqual(state.agentOrder, ["t1", "t2", "t3"]);
});
