// Two things a person sees: the bots' own looks right after Herdr opens, and which row is marked
// as the open one once the program in the open tab has ended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load, setSnapshot, sidebar, state } from "./sidebar-tree.mjs";
import { index, nodes } from "./gpui-stub.mjs";
import { openRow } from "../mods/am-sidebar/sideAgents.js";

const Spaces = await load();
const claude = { key: "claude", name: "Claude Code", agent: true }, bash = { key: "bash", name: "bash", shell: true };
const place = (id, folder, tabs = []) => ({ id, name: id, folder, machine: null, active: true, status: null, tabs });

// A sidebar after init whose discoveries never answer: `looks` has the spaces each one started is
// for, `end()` counts one as over. `tick()` is the 250 ms timer's part.
function started(at, now) {
  setSnapshot({ terminals: [], panes: [], agents: [], spaces: at });
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  const view = Object.create(Spaces.prototype), looks = [];
  view.refreshBots = function (cx, sp) { looks.push(sp.map((s) => s.id)); Spaces.prototype.refreshBots.call(this, cx, sp); };
  const cx = { notify() {}, spawn() {}, timer: { every() {}, after() {} } }, warn = console.error, clock = Date.now;
  console.error = () => {};
  Date.now = () => now.at;
  try { view.init(null, cx); } finally { console.error = warn; Date.now = clock; }
  return { view, looks, end: () => { view.botsBusy -= 1; }, tick: () => { Date.now = () => now.at; try { view.checkNew(cx); } finally { Date.now = clock; } } };
}

test("start: the bots are looked for as soon as Herdr lists its spaces, not 15 seconds later", () => {
  const now = { at: 1000 }, s = started([], now);
  assert.deepEqual(s.looks, [], "init has no spaces yet: a look would find no bot");
  s.tick();
  assert.deepEqual(s.looks, []);
  state.spaces = [place("s1", "/w/one")];
  s.tick(); s.tick();
  assert.deepEqual(s.looks, [["s1"]], "on that tick, for those spaces, once");
  assert.deepEqual(started([place("s1", "/w/one")], now).looks, [["s1"]], "listed already (a reload): at init");
});

test("start: with no space at all the look for remembered projects still comes, a second later", () => {
  const now = { at: 1000 }, s = started([], now);
  now.at = 1900; s.tick();
  assert.deepEqual(s.looks, []);
  now.at = 2000; s.tick(); s.tick();
  assert.deepEqual(s.looks, [[]]);
});

test("spaces that change are looked at again, one look at a time and only the latest", () => {
  const one = place("s1", "/w/one"), two = place("s2", "/w/two"), s = started([one], { at: 1000 });
  for (let i = 0; i < 4; i += 1) { state.spaces = i % 2 ? [one] : [one, two]; s.tick(); }
  state.spaces = [one, two]; s.tick();
  assert.equal(s.looks.length, 1, "none beside the one that runs");
  s.end();
  s.tick(); s.tick();
  assert.deepEqual(s.looks, [["s1"], ["s1", "s2"]], "then one, for the spaces of now");
  s.end();
  s.tick();
  assert.equal(s.looks.length, 2, "the same spaces are not looked at again on every tick, whatever the answer was");
  state.spaces = [{ ...one, name: "renamed", status: "working" }, two]; s.tick();
  assert.equal(s.looks.length, 2, "a name or a status is no new place");
});

test("a discovery that ends, or fails, counts as over", async () => {
  for (const fail of [false, true]) {
    const s = started([], { at: 1000 }), jobs = [];
    state.spaces = [place("s1", "/w/one")];
    const at = fail ? null : state.spaces; // a list it cannot read makes it throw
    s.view.botsRun = 0; s.view.botsBusy = 0;
    Spaces.prototype.refreshBots.call(s.view, { notify() {}, spawn: (fn) => jobs.push(fn), timer: { after() {} } }, at ?? Object.assign([], { map: () => { if (jobs.length) throw new Error("x"); return []; } }));
    assert.equal(s.view.botsBusy, 1);
    await jobs[0]({ notify() {}, spawn() {}, timer: { after() {} } });
    assert.equal(s.view.botsBusy, 0, fail ? "failed" : "ended");
  }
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

const run = (focused, more = {}) => openRow(focused, [{ pane: "p1", terminal: "t1", tab: "x1" }, { pane: "p2", terminal: "t2", tab: "x2" }], more);

test("the open row, case by case", () => {
  assert.equal(run(null), null);
  assert.equal(run({ ...onAda, terminal: "t9" }), null, "a shell open: the agent Herdr names is in another tab, no row is open");
  assert.equal(run({ ...onAda, tab: "x1", terminal: "t9" }), "t1", "a shell beside the agent in one tab: the agent");
  assert.equal(run({ ...onAda, tab: "x1", terminal: "t2" }, { own: (x) => x === "t2" }), "t2", "a row of its own beside a running agent: that row");
  assert.equal(run({ ...onAda, agent: "t5" }), "t5", "an agent in no pane (a helper)");
  assert.equal(run({ ...onAda, tab: "x1", terminal: "t1", shown: "t5" }), "t5", "shown in place of the open terminal");
  assert.equal(run({ terminal: "t1", agent: "t1" }), "t1", "no tab named");
  assert.equal(run(onAda, { block: true, own: () => true }), "t1", "an agent block shows the agent it names");
});

test("the open row: an ordinary session follows the same rule in the list and on the rail", () => {
  const row = (address, pane, tab, focused) => ({ address, pane, tab, space: "s1", status: "idle", program: claude, title: address, focused });
  for (const collapsed of [false, true]) for (const [focused, want] of [[{ ...onAda, terminal: "t9" }, []], [{ ...onAda, tab: "x1", pane: "p1", terminal: "t1" }, ["t1"]], [{ ...onAda, agent: "t2" }, ["t2"]]]) {
    const snap = { spaces: [place("s1", "/w/shop", [{ id: "x1", name: "one", named: true }, { id: "x2", name: "two", named: true }])], bots: [], focused,
      terminals: ["t1", "t2"].map((address) => ({ address, state: "live", status: "idle", program: claude, labels: {} })),
      panes: [["p1", "t1", "x1"], ["p2", "t2", "x2"]].map(([pane, terminal, tab]) => ({ pane, terminal, tab, program: claude })),
      // Herdr's own flag set on t1 whatever is open: the row does not follow it.
      agents: [row("t1", "p1", "x1", true), row("t2", "p2", "x2", false)] };
    setSnapshot(snap, collapsed);
    index(sidebar(Spaces, snap).render({ notify() {} }));
    const marked = ["t1", "t2"].filter((x) => nodes.get(collapsed ? `rail-agent-${x}` : `ag-${x}`).calls.some(([name]) => name === "bg"));
    assert.deepEqual(marked, want, `${collapsed ? "rail" : "list"} ${JSON.stringify(focused)}`);
  }
});

test("the open row: a session Herdr does not list as an agent (Hermes, Antigravity, one on a renamed machine) is marked while open", () => {
  const python = { key: "python" };
  const kinds = { hermes: ["t2", "t2", { program: python, argv: ["hermes", "chat"] }], agy: ["t2", "t2", { program: python, foreground: { argv: ["agy"] } }],
    "agy on a renamed machine": ["host-b/t2", "server/t2", { program: python, foreground: { argv: ["agy"] } }],
    "renamed machine": ["host-b/t2", "server/t2", { status: "working", report: { app: "claude" } }] };
  // t1, the agent Herdr names meanwhile, is in the same tab or in another one.
  for (const [kind, [address, core, more]] of Object.entries(kinds)) for (const tab of ["x1", "x2"]) for (const collapsed of [false, true]) {
    const snap = { spaces: [place("s1", "/w/shop", ["x1", "x2"].map((id) => ({ id, name: id, named: true })))], bots: [],
      terminals: [{ address: "t1", state: "live", status: "working", program: claude, labels: {} }, { address: core, state: "live", created_ms: 1, labels: { "herdr.tab": "x2" }, ...more }],
      panes: [{ pane: "p1", terminal: "t1", tab, program: claude, focused: false }, { pane: "p2", terminal: address, tab: "x2", program: more.program, focused: true }],
      agents: [{ address: "t1", pane: "p1", tab, space: "s1", status: "working", program: claude, title: "one", focused: false }],
      focused: { space: "s1", tab: "x2", pane: "p2", terminal: address, shown: null, agent: "t1" } };
    setSnapshot(snap, collapsed);
    index(sidebar(Spaces, snap).render({ notify() {} }));
    const rows = [...nodes].filter(([id]) => String(id).startsWith(collapsed ? "rail-agent-" : "ag-")), marked = rows.filter(([, n]) => n.calls.some(([name]) => name === "bg")).map(([id]) => id);
    assert.equal(rows.length, 2, kind);
    assert.equal(marked.length, 1, `${kind}, t1 in ${tab}, ${collapsed ? "rail" : "list"}: ${marked}`);
    assert.ok(!String(marked[0]).endsWith("t1"), `${kind}, t1 in ${tab}: ${marked}`);
  }
});

test("the open row: an agent block in the layout keeps the mark on its agent, a hidden one does not", () => {
  const layout = (hidden) => ({ id: "root", type: "row", children: [{ id: "work", type: "block", hidden, content: { agent: "focused" } }] });
  assert.deepEqual(scene({ focused: onAda, layout: layout(false) }), { maestro: true, ada: false });
  assert.deepEqual(scene({ focused: onAda, layout: layout(true) }), { maestro: false, ada: true });
});
