// am-back-forward: the history (history.js), and what a step asks of Herdr (main.js, under a stub).
// Ported from herdr-powertools' back-and-forward history.test.mjs (commit 9211d29), the tests of
// PostHog's MIT mod (Copyright (c) 2026 PostHog Inc.); changed: the stub, and the last two tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import * as H from "../mods/am-back-forward/history.js";

const here = (f) => new URL(f, import.meta.url).href;
const kept = new Map(), host = { commands: [], overlays: [], focus: null, tree: null, spaces: [], panes: [] };
globalThis.__backForward = host;
const HERDR = `data:text/javascript,${encodeURIComponent(`const h = globalThis.__backForward;
export const focused = () => h.focus, layout = () => h.tree, spaces = () => h.spaces, panes = () => h.panes;
export const props = () => h.props ?? null, shared = () => null, theme = () => ({});
export const run = (c, a) => { h.commands.push([c, a]); }, openOverlay = (o) => { h.overlays.push(o); }, closeOverlay = () => {};
export const nextCommand = () => new Promise(() => {});`)}`;
const stubs = { herdr: HERDR, "gpui-kit": here("./gpui-stub.mjs"), "gpui-base": here("./gpui-stub.mjs") };
registerHooks({
  resolve: (specifier, context, next) =>
    stubs[specifier] && context.parentURL?.includes("/mods/am-back-forward/") ? { url: stubs[specifier], shortCircuit: true } : next(specifier, context),
});
const storage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
const { default: BackForward } = await import("../mods/am-back-forward/main.js");
const { index, nodes, refuses } = await import("./gpui-stub.mjs");

const spaceList = (layout) => Object.entries(layout).map(([id, tabs]) => ({ id, tabs: tabs.map((tab) => ({ id: tab })) }));
const ALL = spaceList({ a: ["a1", "a2"], b: ["b1"], "box/c": ["box/c1"] });
const at = (space, tab, pane = `${tab}-p`) => ({ space, tab, pane });

// Visits each place in turn, far enough apart that no arrival window is open.
function visit(h, places, panel) {
  let now = 0;
  for (const p of places) H.follow(h, p, panel, (now += 5000));
}

// A step as Herdr would land it: a render on the right tab with another pane, then the pane.
function walk(h, direction, now, available = ALL) {
  const target = H.start(h, direction, available, now);
  if (!target) return null;
  H.follow(h, { space: target.space, tab: target.tab, pane: "elsewhere" }, undefined, now + 10);
  H.follow(h, target, target.panel, now + 20);
  return target;
}

test("a step is a tab: panes and panels update it, a new tab or space adds one", () => {
  const h = H.create();
  visit(h, [at("a", "a1", "left"), at("a", "a1", "right")], "files");
  assert.equal(h.steps.length, 1);
  H.follow(h, at("a", "a1", "right"), "changes", 20000);
  assert.deepEqual(h.steps[0], { space: "a", tab: "a1", pane: "right", panel: "changes" });
  H.follow(h, at("b", "b1"), null, 30000);
  assert.equal(h.steps.length, 2);
  assert.deepEqual(h.recent, ["b", "a"]);
});

test("a missing pane or a layout without a side panel keeps what the step had", () => {
  const h = H.create();
  visit(h, [at("a", "a1", "left")], "files");
  H.follow(h, { space: "a", tab: "a1", pane: null }, undefined, 9000);
  assert.deepEqual(h.steps[0], { space: "a", tab: "a1", pane: "left", panel: "files" });
});

test("back and forward return to the pane and panel each tab was left with", () => {
  const h = H.create();
  H.follow(h, at("a", "a1", "left"), "files", 0);
  H.follow(h, at("b", "b1"), null, 5000);
  H.follow(h, at("box/c", "box/c1"), "search", 10000);
  assert.deepEqual(walk(h, -1, 20000), { space: "b", tab: "b1", pane: "b1-p", panel: null });
  assert.deepEqual(walk(h, -1, 30000), { space: "a", tab: "a1", pane: "left", panel: "files" });
  assert.equal(H.nextIndex(h, -1, ALL), null);
  assert.equal(walk(h, 1, 40000).tab, "b1");
  assert.equal(walk(h, 1, 50000).tab, "box/c1");
  assert.equal(H.nextIndex(h, 1, ALL), null);
});

test("a render between the selection commands does not add a step or move the saved pane", () => {
  const h = H.create();
  visit(h, [at("a", "a1", "split-2"), at("b", "b1")]);
  const target = H.start(h, -1, ALL, 100000);
  H.follow(h, at("b", "b1"), undefined, 100001); // still on the old tab
  H.follow(h, { space: "a", tab: "a1", pane: "split-1" }, undefined, 100002);
  assert.deepEqual([target.pane, h.steps.length, h.index], ["split-2", 2, 0]);
});

test("going somewhere new after Back drops the forward steps but not the recent spaces", () => {
  const h = H.create();
  visit(h, [at("a", "a1"), at("b", "b1"), at("box/c", "box/c1")]);
  walk(h, -1, 100000);
  walk(h, -1, 110000);
  H.follow(h, at("a", "a2"), undefined, 120000);
  assert.deepEqual(h.steps.map((s) => s.tab), ["a1", "a2"]);
  assert.equal(H.nextIndex(h, 1, ALL), null);
  assert.deepEqual(h.recent, ["a", "b", "box/c"]);
});

test("closed tabs are skipped, and so is a repeat of the tab shown", () => {
  const h = H.create();
  visit(h, [at("a", "a1"), at("b", "b1"), at("a", "a1"), at("a", "a2")]);
  const closedB = spaceList({ a: ["a1", "a2"] });
  // a2 → a1 (index 2), then index 1 (b1) is closed and index 0 repeats a1: nowhere left.
  assert.equal(walk(h, -1, 100000, closedB).tab, "a1");
  assert.equal(H.nextIndex(h, -1, closedB), null);
});

test("the steps and the recent spaces stop at their limits", () => {
  const h = H.create();
  visit(h, Array.from({ length: H.MAX_STEPS + 20 }, (_, i) => at(`s${i}`, `t${i}`)));
  assert.deepEqual([h.steps.length, h.steps[0].tab, h.recent.length, h.recent[0]], [H.MAX_STEPS, "t20", H.MAX_RECENT, `s${H.MAX_STEPS + 19}`]);
});

test("a saved history comes back where it was, without the step in progress", () => {
  const h = H.create();
  visit(h, [at("a", "a1"), at("b", "b1"), at("box/c", "box/c1")], "files");
  walk(h, -1, 100000);
  H.start(h, -1, ALL, 200000);
  const back = H.load(H.save(h));
  assert.deepEqual(back, { ...h, goingTo: null });
  assert.equal(H.nextIndex(back, 1, ALL), 2);
});

test("a broken or foreign save starts empty, and bad steps are dropped", () => {
  for (const text of [null, "", "{", "[]", JSON.stringify({ steps: [at("a", "a1")] })]) assert.deepEqual(H.load(text), H.create());
  const h = H.load(JSON.stringify({ version: 1, index: 2, recent: ["a", "a", 4, "b"],
    steps: [{ space: "a" }, at("a", "a1"), { space: "b", tab: "b1", pane: 7, panel: 3 }, at("a", "a2")] }));
  assert.deepEqual(h.steps, [at("a", "a1"), { space: "b", tab: "b1", pane: null }, at("a", "a2")]);
  assert.equal(h.index, 1);
  assert.deepEqual(h.recent, ["a", "b"]);
});

// main.js on this recorded Herdr, which has no checking(), as before 0.1.21.
function mod(focus, panel = { hidden: false, active: "files" }) {
  Object.assign(host, { commands: [], overlays: [], focus, spaces: ALL, panes: [{ tab: "a1", pane: "left" }, { tab: "a1", pane: "right" }, { tab: "b1", pane: "b1-p" }],
    tree: { id: "root", children: [{ id: "panel", hidden: panel.hidden, children: [{ id: "panel-body", active: panel.active, children: [{ id: "files" }, { id: "changes" }, { id: "search" }] }] }] } });
  const timers = [], cx = { spawn() {}, notify() {}, timer: { after: (ms, fn) => timers.push([ms, fn]) } };
  const m = new BackForward();
  m.init(null, cx);
  return { m, cx, timers };
}

test("a step selects the space, tab and saved pane, then puts back the panel after the tab bar", () => {
  kept.clear();
  const t = mod(at("b", "b1"));
  H.follow(t.m.history, at("a", "a1", "left"), "changes", 0);
  H.follow(t.m.history, at("b", "b1"), null, 5000);
  t.m.go(-1, t.cx);
  assert.deepEqual(host.commands, [["space.select", { id: "a" }], ["tab.select", { id: "a1" }], ["pane.focus", { pane: "left" }]]);
  assert.equal(t.timers[0][0], 300);
  host.focus = at("a", "a1", "left");
  host.commands = [];
  t.timers[0][1]();
  assert.deepEqual(host.commands, [["layout.select", { stack: "panel-body", child: "changes" }], ["layout.show", { id: "panel" }]]);
});

test("the panel stays as it is when you have already moved on", () => {
  kept.clear();
  const t = mod(at("b", "b1"));
  H.follow(t.m.history, at("a", "a1", "left"), null, 0);
  H.follow(t.m.history, at("b", "b1"), "files", 5000);
  t.m.go(-1, t.cx);
  host.commands = [];
  t.timers[0][1]();
  assert.deepEqual(host.commands, []);
});

test("drawn: the history follows the focus and is kept; Back is live only with somewhere to go", () => {
  kept.clear();
  const t = mod(at("a", "a1", "left"));
  const draw = () => index(t.m.render(null, t.cx));
  draw();
  const buttons = () => [...nodes.values()].filter((n) => /Right-click for recent/.test(n.props.tooltip ?? "")).map((n) => n.props.opacity);
  assert.deepEqual(buttons(), [0.45, 0.45]);
  host.focus = at("b", "b1");
  draw();
  assert.deepEqual(buttons(), [1, 0.45]);
  const again = mod(at("b", "b1"));
  assert.deepEqual(again.m.history.steps.map((s) => s.tab), ["a1", "b1"], "a new copy reads it back");
});

test("the mouse's own back and forward buttons are used where Herdr knows them, and never stop the arrows", () => {
  const pressed = () => { const m = mod(at("a", "a1", "left")); return m.m.render(null, m.cx).__node.calls.filter(([c]) => c === "on_mouse_down").map(([, b]) => b); };
  assert.deepEqual(pressed(), ["back", "forward"]);
  refuses.buttons = ["left", "right", "middle"]; // Herdr 0.1.13
  try {
    assert.deepEqual(pressed(), []);
    const t = mod(at("a", "a1", "left"));
    index(t.m.render(null, t.cx));
    assert.ok(nodes.has("back") && nodes.has("forward"));
  } finally { refuses.buttons = null; }
});
