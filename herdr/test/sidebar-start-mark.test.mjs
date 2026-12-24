// Two things a person sees: the bots' own looks right after Herdr opens, and which row is marked
// as the open one once the program in the open tab has ended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load, setSnapshot, sidebar, state } from "./sidebar-tree.mjs";
import { index, nodes } from "./gpui-stub.mjs";

const Spaces = await load();
const claude = { key: "claude", name: "Claude Code", agent: true }, bash = { key: "bash", name: "bash", shell: true };
const place = (id, folder, tabs = []) => ({ id, name: id, folder, machine: null, active: true, status: null, tabs });

test("start: Herdr lists the spaces only after init, and the bots are looked for again at once, not 15 seconds later", () => {
  setSnapshot({ terminals: [], panes: [], agents: [], spaces: [] });
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  const every = [], view = Object.create(Spaces.prototype), warn = console.error;
  let looks = 0;
  view.refreshBots = function (...a) { looks += 1; return Spaces.prototype.refreshBots.apply(this, a); };
  const cx = { notify() {}, spawn() {}, timer: { every: (ms, fn) => every.push([ms, fn]), after() {} } };
  console.error = () => {};
  try {
    view.init(null, cx);
    const tick = () => view.checkNew(cx);
    assert.equal(looks, 1, "init looks once");
    tick();
    assert.equal(looks, 1, "nothing changed: no other look");
    state.spaces = [place("s1", "/w/one")];
    tick();
    assert.equal(looks, 2, "the spaces came: looked again on that tick");
    tick();
    assert.equal(looks, 2, "and only once");
    state.spaces = [{ ...state.spaces[0], name: "renamed", status: "working" }];
    tick();
    assert.equal(looks, 2, "a name or a status is no new place");
    state.spaces = [...state.spaces, place("s2", "/w/two")];
    tick();
    assert.equal(looks, 3, "a space made later is looked at too");
  } finally { console.error = warn; }
});

// Two bots in one space, each in a tab of its own; Ada's program has ended, so its pane is a shell.
const roster = [{ id: "b-maestroaaa", kind: "main", name: "Maestro", agent: "claude" }, { id: "b-adaaaaaaaa", kind: "member", name: "Ada", agent: "claude" }];
function scene({ focused, collapsed = false, layout = null, ended = true }) {
  const term = (address, bot, on) => ({ address, state: "live", status: on ? "idle" : null, program: on ? claude : bash, labels: { bot } });
  const snap = {
    spaces: [place("s1", "/w/shop", [{ id: "x1", name: "Maestro", named: true }, { id: "x2", name: "Ada", named: true }])],
    terminals: [term("t1", roster[0].id, true), term("t2", roster[1].id, !ended)],
    panes: [{ pane: "p1", terminal: "t1", tab: "x1", program: claude }, { pane: "p2", terminal: "t2", tab: "x2", program: ended ? bash : claude }],
    agents: [["t1", "p1", "x1"], ...(ended ? [] : [["t2", "p2", "x2"]])].map(([address, pane, tab]) => ({ address, pane, tab, space: "s1", status: "idle", program: claude, title: "job", focused: focused?.pane === pane })),
    bots: [{ key: "/w/shop", machine: null, spaces: ["s1"], file: { version: 1, categories: [], bots: roster } }], focused,
  };
  setSnapshot(snap, collapsed);
  state.layout = layout;
  try {
    index(sidebar(Spaces, snap).render({ notify() {} }));
    // A marked row gets the selected colour itself; another only when the pointer is on it.
    const marked = (part) => { const hit = [...nodes].filter(([k]) => String(k).includes(part)); assert.equal(hit.length, 1, `one row for ${part}: ${[...nodes.keys()]}`); return hit[0][1].calls.some(([name]) => name === "bg"); };
    return collapsed ? { maestro: marked("rail-agent-t1"), ada: marked("rail-agent-t2") } : { maestro: marked(`row-b:${roster[0].id}`), ada: marked(`row-b:${roster[1].id}`) };
  } finally { state.layout = null; }
}
// What Herdr answers with Ada's tab open once Ada ended: the last agent is still named.
const onAda = { space: "s1", tab: "x2", pane: "p2", terminal: "t2", shown: null, agent: "t1" };

test("the open row: a session that ended in the open tab keeps the mark; the last agent, in another tab, does not take it", () => {
  for (const collapsed of [false, true]) {
    assert.deepEqual(scene({ focused: { ...onAda, agent: "t2" }, collapsed, ended: false }), { maestro: false, ada: true }, "while it runs");
    assert.deepEqual(scene({ focused: onAda, collapsed }), { maestro: false, ada: true }, "once it ended");
    assert.deepEqual(scene({ focused: { ...onAda, agent: null }, collapsed }), { maestro: false, ada: true }, "after Herdr opened again: no agent named");
    assert.deepEqual(scene({ focused: { ...onAda, tab: "x1", pane: "p1", terminal: "t1" }, collapsed }), { maestro: true, ada: false }, "back on the running one");
  }
});

test("the open row: a shell beside the agent in one tab leaves the mark on the agent", () => {
  assert.deepEqual(scene({ focused: { ...onAda, tab: "x1", pane: "p9", terminal: "t9" } }), { maestro: true, ada: false });
});

test("the open row: in a layout with an agent block the agent it shows keeps the mark, whatever tab is open", () => {
  const layout = { id: "root", type: "row", children: [{ id: "work", type: "block", content: { agent: "focused" } }] };
  assert.deepEqual(scene({ focused: onAda, layout }), { maestro: true, ada: false });
});
