// The whole sidebar tree (sidebar-tree.mjs: every case, expanded and collapsed, two renders
// each) drawn by the pack's main.js, against the golden recorded from main.js as it was before
// it joined its lists by maps (#409) and read each snapshot key once per render: same rows,
// same agent order, and the same sha256 of every element's props and builder calls. Recorded
// from 21dba9ec^ (ebe68f59) with
//   git archive ebe68f59 herdr/mods | tar -x -C <dir>
//   node test/sidebar-tree.mjs <dir>/herdr/mods/am-sidebar/main.js
// and equal for 21dba9ec (#409). A difference: write both with --full and diff them.
// Re-recorded for #231's parent mark: the owner fixture's two cases add one parent-<bot> node
// on each of three bots (hc parent t1m, lead's pane t201); with those nodes left out, every
// case's --full tree equals dev's before #231, and the other cases' sha256 are unchanged.
// Re-recorded for the machine header's Move to top: every header but the first gains a hidden
// machine-top-<machine> node and every header an on_hover call; with those left out, every
// case's --full tree equals dev's at 0524c6e1 (no saved order draws the machines as before).
// Re-recorded for the row menu on every agent row: another machine's agent rows, sub-agents and
// helpers gain a right-click; with those calls left out, every case's --full tree equals dev's
// at 6373ecba.
// Re-recorded for the one sidebar (sideView.js, the spaces-sidebar port): every element is drawn
// anew, so no tree equals an older one. Compared by row ids and agent order with the golden before
// it, the four synthetic cases draw the same ag-, sub-, row- and machine- rows. In the owner fixture
// every running bot and its helpers show without opening a fold, one stopped bot is behind
// "1 stopped bot", and two agents that are a bot's helpers (t220, t221) are drawn under it only.
// The agent order drops helpers with no pane, which agent.next can't show.
// Re-recorded for the older sidebar's colors (takeOldColors): the first render also writes the empty
// shared "am.sidebar.colors-taken"; without that key and its one write, every case's --full output
// equals 1102e49f's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseBots } from "../mods/am-sidebar/model.js";
import { GOLDEN, load, trees, digest, cases, setSnapshot, sidebar, state } from "./sidebar-tree.mjs";
import { all, textOf } from "./gpui-stub.mjs";

const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));

test("sidebar render: every case draws the tree it drew before the lookup maps and single reads", async () => {
  const got = digest(trees(await load()));
  assert.deepEqual(Object.keys(got), Object.keys(golden));
  for (const name of Object.keys(golden)) {
    assert.deepEqual(got[name].ids, golden[name].ids, `${name}: rows`);
    assert.deepEqual(got[name].order, golden[name].order, `${name}: agent order`);
    assert.equal(got[name].sha256, golden[name].sha256, `${name}: same rows, another tree (props or builder calls); diff with --full`);
  }
});

test("sidebar render cases: aliases, a renamed machine, sibling sub-agents, helpers, bots, loading", () => {
  const ids = Object.values(golden).flatMap((c) => c.ids);
  // host-b/t2 and host-b/t4 have one core terminal each under another machine's name; host-b/t3 two.
  assert.ok(ids.includes("ag-host-b/t2") && ids.includes("ag-host-b/t4") && !ids.includes("ag-host-b/t3"));
  const [, snap] = cases().find(([name]) => name.startsWith("synthetic n=4"));
  const live = snap.terminals.filter((k) => k.state === "live" && k.parent);
  const siblings = new Map();
  for (const k of live) siblings.set(k.parent, (siblings.get(k.parent) ?? 0) + 1);
  assert.ok([...siblings.values()].some((n) => n >= 2), "a parent with two live sub-agents");
  assert.ok(ids.some((id) => id.startsWith("sub-")) && ids.some((id) => id.startsWith("row-h:")) && ids.some((id) => id.startsWith("row-b:")));
  assert.ok(ids.some((id) => id.startsWith("unknown-")), "a Hermes extra");
  assert.ok(ids.includes("machine-loading-boot") && ids.includes("machine-new-away"));
  assert.equal(new Set(Object.values(golden).map((c) => c.sha256)).size, Object.keys(golden).length, "each case draws its own tree");
});

// #524: the accepted update's advisories (updater onAdvisories -> shared value) as one wrapping,
// dismissible row at the top of the space list; no row without valid notes or when collapsed.
test("#524 sidebar advisory row: full notes once, wrapping, dismissed for good, absent without notes", async () => {
  const KEY = "am.sidebar.update-advisories";
  const ADVISORY = "removing layouts/automagik.json without knowing the layout Herdr shows (herdr-app did not answer), so it may be the one shown: its blocks name am-tabs, which leaves mods/ too. If Herdr shows it, Herdr drops it (plain Herdr instead): switch layouts (ctrl-shift-l), or `am install herdr.pack` puts the pack back";
  const notes = [ADVISORY, "the failed pack could not be removed: it is in /x/.prev-next-1"];
  const Spaces = await load();
  const [, snap] = cases().find(([name]) => name.startsWith("synthetic n=1"));
  const draw = (value, collapsed = false) => {
    setSnapshot(snap, collapsed);
    if (value !== undefined) state.shared.set(KEY, value);
    const s = sidebar(Spaces, snap);
    const tree = s.render({ notify() {} });
    return { tree, nodes: all(tree), row: all(tree).find((n) => n.id === "update-advisories") };
  };
  const { tree, nodes, row } = draw(notes);
  assert.ok(row, "the row is drawn");
  const list = nodes.find((n) => n.id === "space-list");
  assert.equal(list.kids[0]?.__node, row, "first in the scrolling space list (no new panel)");
  const texts = row.kids.map((k) => k.__node).filter((n) => n.kind !== "button");
  assert.deepEqual(texts.map((n) => textOf(n)), notes, "each note as received, in order");
  for (const note of notes) assert.equal(textOf(tree).split(note).length - 1, 1, "each note once in the sidebar");
  const clipping = ["truncate", "text_ellipsis", "line_clamp", "overflow_hidden", "whitespace_nowrap", "max_h", "h"];
  for (const n of [row, ...texts]) assert.deepEqual(n.calls.filter(([p]) => clipping.includes(p)), [], "no clamp, ellipsis or fixed height");
  for (const n of texts) assert.ok(n.calls.some(([p]) => p === "whitespace_normal"), "each note wraps");
  assert.deepEqual(state.shared.get(KEY), notes, "drawing leaves the presentation value as accepted");
  const dismiss = row.kids.map((k) => k.__node).find((n) => n.kind === "button");
  assert.equal(dismiss?.id, "dismiss-update-advisories");
  assert.ok(dismiss.calls.some(([p, label]) => p === "accessibility_label" && label === "Dismiss update advisories"));
  dismiss.click();
  assert.equal(state.shared.get(KEY), null, "dismiss clears the presentation value");
  const s = sidebar(Spaces, snap);
  assert.equal(all(s.render({ notify() {} })).find((n) => n.id === "update-advisories"), undefined, "gone after an ordinary redraw");
  assert.equal(all(s.render({ notify() {} })).find((n) => n.id === "update-advisories"), undefined, "and stays gone");
  assert.equal(draw(notes, true).row, undefined, "collapsed: no row");
  for (const bad of [undefined, null, [], [""], ["ok", ""], [1], "text"]) assert.equal(draw(bad).row, undefined, `no row for ${JSON.stringify(bad)}`);
});

test("sidebar row Start logs unexpected failures and shows an actionable sentence", async (t) => {
  const { state } = await import("./sidebar-tree.mjs");
  const Sidebar = await load();
  const sidebar = Object.create(Sidebar.prototype);
  sidebar.botCommand = async () => { throw new Error("launch failed\n    at launchRun (models.js:508:3)"); };
  const logs = [];
  t.mock.method(console, "error", (line) => logs.push(line));
  state.notes = [];
  const pending = [];
  sidebar.startFromRow("b-aaaaaaaaaa", { spawn: (fn) => pending.push(fn({})) });
  await Promise.all(pending);
  assert.equal(state.notes.length, 1);
  assert.equal(state.notes[0].body, "launch failed.");
  assert.ok(logs.some((line) => line.includes("at launchRun")));
});

// The tree's bot node by id, wherever it nests.
function nodeOf(tree, id) {
  let found = null;
  const walk = (n) => { if (!n || found) return; if (n.bot.id === id) found = n; for (const m of n.members ?? []) walk(m); };
  walk(tree.main);
  for (const c of tree.categories) for (const n of c.bots) walk(n);
  for (const n of tree.uncategorised) walk(n);
  return found;
}

test("sidebar #223 maps labelled and unlabelled panes with and without the attach ledger", async () => {
  const Spaces = await load();
  const snap = cases()[2][1];
  const main = "b-bot0aaaa", member = "b-bot0bbbb", project = "/work/s0";
  const labelled = snap.terminals.find((t) => t.state === "live" && t.labels?.bot === main).address;
  const unlabelled = "t6";
  const binding = (bot, terminal) => ({ bot, terminal, address: terminal, project, machine: null, state: "live" });
  const ledger = [binding(main, unlabelled), binding(member, labelled)];
  for (const [bindings, labelledBot, unlabelledBot, mainPane] of [
    [ledger, member, main, unlabelled],
    [undefined, main, undefined, labelled],
  ]) {
    setSnapshot(snap);
    const s = sidebar(Spaces, snap);
    if (bindings) s.ledger = bindings;
    s.render({ notify() {} });
    assert.equal(s.botOf.get(labelled), labelledBot);
    assert.equal(s.botOf.get(unlabelled), unlabelledBot);
    const tree = s.trees.find((t) => t.key === project);
    assert.equal(nodeOf(tree, main).live?.terminal, mainPane);
    if (bindings) assert.equal(nodeOf(tree, member).live?.terminal, labelled);
  }
});

// A folded machine hides its rows, never that one of them waits on the person (rows.js machineAsksOf).
test("a folded machine's head says how many panes wait on the person; open, narrow or quiet it says nothing", async () => {
  const Spaces = await load();
  const [, base] = cases().find(([name]) => name.startsWith("synthetic n=4"));
  const mine = (snap) => { const tabs = new Set(snap.spaces.find((w) => w.machine === "hx").tabs.map((tab) => tab.id));
    return snap.panes.filter((p) => tabs.has(p.tab)).map((p) => snap.terminals.find((k) => k.address === p.terminal)); };
  const chip = ({ blocked = 0, folded = true, collapsed = false, hidden = false } = {}) => {
    const snap = structuredClone(base);
    for (const k of mine(snap).slice(0, blocked)) k.status = "blocked";
    setSnapshot(snap, collapsed);
    if (hidden) state.shared.set("names.hidden", true);
    const s = sidebar(Spaces, snap);
    if (folded) s.folded.add("hx");
    const nodes = all(s.render({ notify() {} }));
    assert.ok(nodes.some((n) => n.id === "machine-hx"));
    return nodes.find((n) => n.id === "machine-asks-hx");
  };
  const tip = (n) => n.props.tooltip;
  assert.equal(textOf(chip({ blocked: 1 })), "Needs you");
  const two = chip({ blocked: 2 });
  assert.equal(textOf(two), "Needs you 2");
  assert.match(tip(two), /^Permission · space 3: .+\nPermission · space 3: .+$/);
  assert.doesNotMatch(tip(chip({ blocked: 2, hidden: true })), /space 3/, "a hidden name stays hidden");
  assert.equal(chip(), undefined, "nothing waits");
  assert.equal(chip({ blocked: 2, folded: false }), undefined, "open: the rows say it");
  assert.equal(chip({ blocked: 2, collapsed: true }), undefined, "the narrow rail has no room");
});

test("while names are hidden no real name, question or error is drawn, in a row or in a tooltip", async () => {
  const Spaces = await load();
  for (const collapsed of [false, true]) for (const hide of [false, true]) {
    const snap = structuredClone(cases().find(([name]) => name.startsWith("synthetic n=4"))[1]);
    for (const w of snap.spaces) w.name = `Zq${w.name}`;
    for (const x of [...snap.panes, ...snap.agents]) if (/task|bot/.test(x.title ?? "")) x.title = `Zqtitle ${x.title}`;
    for (const k of snap.terminals) if (k.name) k.name = `Zq${k.name}`;
    const bot = (id, name, more) => ({ id, name, kind: "member", role: "", instructions: "", agent: "claude", look: { character: "gem", colour: "rose" }, ...more });
    const project = (key, spaces, bots, categories = []) => ({ key, machine: null, spaces, ...parseBots(JSON.stringify({ version: 1, categories, bots })) });
    // A main with two categories, both with a bot at work; a project whose bots have no main; one with no space.
    snap.bots = [project("/work/s0", ["s0"], [bot("b-bot0aaaa", "Zqmain", { kind: "main" }), bot("b-bot0bbbb", "Zqone", { category: "c1" }), bot("b-bot1bbbb", "Zqtwo", { category: "c2" })],
      [{ id: "c1", title: "Zqcategory one", sub: "Zqsub" }, { id: "c2", title: "Zqcategory two" }]),
    { ...project("/work/Zqnotice", ["s1"], [bot("b-zz11zz11", "Zqlone")]), warnings: ["Zqnote about Zqlone"] }, project("/work/Zqspaceless", [], [bot("b-zz22zz22", "Zqafar", { kind: "main" })])];
    const ask = snap.agents.find((a) => a.space === "s1");
    Object.assign(snap.terminals.find((k) => k.address === ask.address), { status: "idle", labels: { "automagik-herdr.needs-owner": "Zqquestion?" } });
    ask.status = "idle";
    setSnapshot(snap, collapsed);
    if (hide) state.shared.set("names.hidden", true);
    state.shared.set("am.sidebar.update-advisories", ["left layouts/Zqclient.json", "a second Zqnote"]);
    const s = sidebar(Spaces, snap);
    s.machines[0] = { name: "hx", state: "unreachable", why: 'a different core answers there ("x")' };
    s.view = s.sideView();
    s.view.reconnecting = { hx: { error: "Zqerror" } };
    const real = s.prepareBots;
    s.prepareBots = function prepareBots() { real.call(this); for (const tree of this.trees) for (const n of [tree.main]) if (n) {
      n.warning = "Zqwarning"; n.parentMark = { parent: "Zqbox/t9", leadPanes: ["Zqbox/t2"], leadName: "Zqlead" }; } };
    const drawnText = all(s.render({ notify() {} })).flatMap((n) => [n.props.tooltip, ...n.kids.filter((k) => typeof k === "string")]).filter((x) => /zq/i.test(x ?? ""));
    if (hide) assert.deepEqual(drawnText, [], collapsed ? "rail" : "sidebar");
    else for (const word of collapsed ? ["Zqspace", "Zqmain", "Zqquestion"] : ["Zqspace", "Zqmain", "Zqone", "Zqcategory one", "Zqsub", "Zqquestion", "Zqerror", "Zqwarning", "Zqbox", "Zqnotice: ", "Zqspaceless", "Zqtitle", "Zqclient"]) {
      assert.ok(drawnText.some((x) => x.includes(word)), `${word} is drawn while names show`);
    }
  }
});
