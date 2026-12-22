// Idle agents marked unread (sideUnread.js): what sets a mark, what the menu's own switch writes,
// and when a mark has served. The settle rules are herdr-powertools' (mark-agents-unread, commit
// 9211d29); upstream has no test file for them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { index, nodes } from "./gpui-stub.mjs";
import { load, setSnapshot, sidebar, state } from "./sidebar-tree.mjs";

const { GONE_MS, KEY, marks, settled, toggle, unmark } = await import("../mods/am-sidebar/sideUnread.js");
const agent = (address, status = "idle", more = {}) => ({ address, status, pane: `p-${address}`, focused: false, ...more });
const live = (address) => ({ address, state: "live" });
const MARK = { t1: { left: false } };
const settle = (more) => settled({ all: MARK, agents: [agent("t1")], terminals: [live("t1")], ...more });

test("only an idle agent is marked; a second time takes the mark off; the row menu shares the key", () => {
  state.shared.clear();
  toggle("t1", "working");
  assert.deepEqual(marks(), {});
  toggle("t1", "idle");
  toggle("box/t2", "idle");
  assert.deepEqual(marks(), { t1: { left: false }, "box/t2": { left: false } });
  toggle("t1", "working");
  assert.deepEqual(marks(), { "box/t2": { left: false } }, "a mark comes off in any status");
  const before = state.setSharedCalls;
  unmark("t9");
  assert.equal(state.setSharedCalls, before, "nothing to take off, nothing written");
  assert.match(readFileSync(new URL("../mods/am-sidebar/rowMenuView.js", import.meta.url), "utf8"), new RegExp(`UNREAD_KEY = "${KEY}"`));
  state.shared.set(KEY, [1]);
  assert.deepEqual(marks(), {});
});

test("marking the agent you are in keeps the mark until you leave and come back", () => {
  const here = agent("t1", "idle", { focused: true });
  assert.deepEqual(settle({ agents: [here], pane: "p-t1" }), { marks: MARK, changed: false, wakeAt: null });
  const away = settle({ pane: "p-other" });
  assert.deepEqual(away.marks, { t1: { left: true } });
  assert.equal(away.changed, true);
  assert.deepEqual(settled({ all: away.marks, agents: [here], terminals: [live("t1")], pane: "p-t1" }), { marks: {}, changed: true, wakeAt: null });
});

test("an agent that is no longer idle drops its mark", () => {
  for (const status of ["working", "blocked", "done"]) assert.deepEqual(settle({ agents: [agent("t1", status)] }).marks, {}, status);
});

test("a gone terminal keeps its mark ten seconds; one that comes back starts over", () => {
  const missing = {};
  const gone = (now) => settled({ all: MARK, missing, now });
  assert.deepEqual(gone(1000), { marks: MARK, changed: false, wakeAt: 1000 + GONE_MS });
  assert.deepEqual(gone(1000 + GONE_MS - 1).marks, MARK);
  settled({ all: MARK, terminals: [live("t1")], missing, now: 1000 + GONE_MS });
  assert.deepEqual(missing, {}, "alive but unlisted is not gone");
  assert.deepEqual(gone(20_000).marks, MARK);
  assert.deepEqual(gone(20_000 + GONE_MS), { marks: {}, changed: true, wakeAt: null });
});

test("a machine that is away keeps its agents' marks however long", () => {
  const all = { "box/t1": { left: true } }, missing = {};
  const at = (now, ready) => settled({ all, missing, now, ready: (m) => m !== "box" || ready });
  assert.deepEqual(at(0, false).marks, all);
  assert.deepEqual(at(1e9, false), { marks: all, changed: false, wakeAt: null });
  assert.equal(at(1e9, true).wakeAt, 1e9 + GONE_MS, "the ten seconds count from when its list can be read");
});

test("drawn: a marked idle agent shows done, its space too, and opening it after leaving settles the mark", async () => {
  const Spaces = await load();
  const claude = { key: "claude", name: "Claude Code", agent: true };
  const row = { address: "t1", pane: "p1", tab: "x", space: "s1", program: claude, status: "idle", title: "job" };
  const snap = { terminals: [{ address: "t1", state: "live", status: "idle", program: claude, labels: {} }],
    panes: [{ pane: "p1", terminal: "t1", tab: "x", program: claude, title: "job" }], agents: [row],
    spaces: [{ id: "s1", name: "one", folder: "/w/1", machine: null, active: true, status: "idle", tabs: [{ id: "x", name: "1" }] }] };
  const draw = (left, focused) => {
    setSnapshot({ ...snap, agents: [{ ...row, focused }], focused: focused ? { pane: "p1", terminal: "t1", agent: "t1" } : null });
    state.shared.set(KEY, { t1: { left } });
    const view = sidebar(Spaces, snap);
    index(view.render({ notify() {} }));
    return { status: view.view.statusOf(snap.spaces[0]), kept: state.shared.get(KEY) };
  };
  assert.deepEqual(draw(false, false), { status: "done", kept: { t1: { left: false } } });
  assert.ok([...nodes.keys()].some((k) => String(k).includes("t1")));
  assert.deepEqual(draw(true, true), { status: "idle", kept: {} });
});
