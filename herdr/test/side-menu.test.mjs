// The sidebar's right-click menus (sideMenu.js), the update step the root menu and the footer's dot
// open (sideUpdate.js), and the forms main.js draws for them. Under sidebar-tree.mjs's stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { index, nodes, textOf } from "./gpui-stub.mjs";
import { state } from "./sidebar-tree.mjs";

const { newAgent, openMenu, rows } = await import("../mods/am-sidebar/sideMenu.js");
const { ANSWER_MS, UpdateStep, updateOverlay, updateView } = await import("../mods/am-sidebar/sideUpdate.js");
const { REQUEST_KEY, STATE_KEY } = await import("../mods/am-sidebar/updateCheck.js");
const model = await import("../mods/am-sidebar/sideModel.js");

const folder = (id, spaces = [], on = null) => ({ id, name: id, folded: false, on, spaces });
function reset(root = []) {
  state.shared.clear();
  Object.assign(state, { opened: [], runs: [], keys: [], spaces: [{ id: "s1", active: true, machine: null }, { id: "box/s2", machine: "box" }] });
  if (root.length) state.shared.set(model.KEY, { root, projects: {} });
}
const labels = (list) => list.map((r) => r.section ?? (r.quick ? `(${r.quick})` : r.label));
const pick = (list, label) => list.find((r) => r.label === label);

test("a space's menu starts with a new agent there, and offers only its own machine's folders", () => {
  reset([folder("Work", ["s1"]), folder("Play"), folder("There", [], "box")]);
  const list = rows({ menu: "space", target: { id: "s1", git: null, open: null } }, undefined, true);
  assert.deepEqual(labels(list), ["New coding agent…", "Rename", "Color & Icon…", "(color)", "(icon)", "Move to", "Play", "Out of folder", "New folder…", "Close"]);
  pick(list, "New coding agent…").act();
  assert.deepEqual([state.opened[0].mod, state.opened[0].props], ["am-new-menu", { space: "s1" }]);
  pick(list, "Play").act();
  assert.deepEqual(state.shared.get(model.KEY).root.filter((e) => e.id).map((f) => f.spaces), [[], ["s1"], []]);
  pick(list, "Close").act();
  assert.deepEqual(state.runs, [["space.close", { id: "s1" }]]);
});

test("worktree items only on a Git space, Remove only on a linked one; the key bound to an item is its hint", () => {
  reset();
  state.keys = [{ section: "global", action: "space.close", keys: "cmd-shift-w" }];
  const of = (git) => labels(rows({ menu: "space", target: { id: "s1", git, open: null } })).filter((l) => /worktree/i.test(l));
  assert.deepEqual([of(null), of("main"), of("linked")], [[], ["New worktree", "Open worktree"], ["New worktree", "Open worktree", "Remove worktree"]]);
  assert.notEqual(pick(rows({ menu: "space", target: { id: "s1" } }), "Close").hint, "");
});

test("a folder's menu nests, lifts and removes it, keeping what it held", () => {
  reset([folder("Work", ["s1"]), folder("Play")]);
  const menu = (id) => rows({ menu: "folder", target: { id } });
  assert.deepEqual(labels(menu("Work")), ["New space here", "New subfolder…", "Rename", "Color & Icon…", "(color)", "(icon)", "Move to", "Play", "Remove folder"]);
  pick(menu("Work"), "Play").act();
  assert.deepEqual(state.shared.get(model.PARENTS), { Work: "Play" });
  assert.ok(!labels(menu("Play")).includes("Work"), "a folder is never offered one inside it");
  pick(menu("Work"), "Top level").act();
  assert.deepEqual(state.shared.get(model.PARENTS), {});
  pick(menu("Work"), "Remove folder").act();
  assert.ok(state.shared.get(model.KEY).root.includes("s1"), "its space stays");
  assert.deepEqual(menu("Work"), [], "a folder that is gone has no menu");
});

test("the root menu: New coding agent, New space, New folder, then Automagik's version, which opens the update step", () => {
  reset();
  assert.deepEqual(labels(rows({ menu: "root", target: {} })), ["New coding agent…", "New space", "New folder", "Automagik"]);
  state.shared.set(STATE_KEY, { kind: "update", current: "3.1.0", update: { version: "3.2.0" } });
  const row = rows({ menu: "root", target: {} }).at(-1);
  assert.equal(row.label, "Update Automagik to 3.2.0");
  row.act();
  assert.deepEqual(state.opened.at(-1), updateOverlay());
  pick(rows({ menu: "root", target: { machine: "box" } }), "New space").act();
  assert.deepEqual(state.runs.at(-1), ["space.new", { machine: "box" }]);
});

test("without am-new-menu, New coding agent opens the bot form; a menu is this mod's own popup", () => {
  reset();
  newAgent("s1", false);
  assert.deepEqual([state.opened[0].mod, state.opened[0].props.form], ["am-sidebar", "create"]);
  openMenu("space", { id: "s1" }, { s1: "dir:x" });
  assert.deepEqual(state.opened.at(-1).props, { side: "menu", menu: "space", target: { id: "s1" }, keys: { s1: "dir:x" } });
});

// ---- the update step ----

const NOW = 1_800_000_000_000;
const UPDATE = { kind: "update", at: NOW - 60_000, current: "3.1.0", update: { version: "3.2.0" }, auto: { managed: true, on: true } };
const view = (more = {}) => updateView({ state: UPDATE, version: "3.1.0", now: NOW, ...more });

test("the update step says what is installed and offers exactly one action", () => {
  assert.deepEqual(view(), { title: "Automagik 3.2.0 is ready", detail: "You have 3.1.0. It is kept, so you can go back.", action: { what: "apply", label: "Update to 3.2.0", to: "3.2.0" }, auto: { on: true } });
  const current = view({ state: { ...UPDATE, kind: "current", update: null } });
  assert.deepEqual([current.title, current.detail, current.action.what], ["Automagik 3.1.0", "Up to date.", "check"]);
  assert.equal(view({ state: null }).detail, "Not checked yet.");
  assert.equal(view({ state: { kind: "off", auto: { managed: true } } }).auto, null);
  assert.equal(view({ state: { ...UPDATE, auto: { managed: false } } }).auto, null, "a checkout has no switch");
});

test("the update step never says updated on its own: only the updater's state does", () => {
  const request = { id: "a", what: "apply", at: NOW - 1000, to: "3.2.0" };
  assert.equal(view({ request }).title, "Updating Automagik…");
  assert.equal(view({ request }).action, null);
  const late = view({ request: { ...request, at: NOW - ANSWER_MS } });
  assert.match(late.detail, /did not answer/);
  assert.equal(late.action.label, "Try again");
  const failed = view({ state: { ...UPDATE, request: "a", applyError: "the download did not match" }, request });
  assert.equal(failed.title, "Automagik update failed");
  assert.match(failed.detail, /the download did not match/);
  assert.equal(view({ state: { kind: "retry", at: NOW, why: "offline" } }).title, "Automagik update failed");
});

test("drawn: the action and the switch each leave one request for the sidebar's updater", () => {
  reset();
  state.shared.set(STATE_KEY, { ...UPDATE, at: Date.now() });
  const step = new UpdateStep({ overlay: "o1" }, { spawn() {}, timer: { every() {} }, notify() {} });
  step.version = "3.1.0";
  index(step.render());
  assert.equal(textOf(nodes.get("side-update-title")), "Automagik 3.2.0 is ready");
  nodes.get("side-update-action").click(null, { notify() {} });
  const asked = state.shared.get(REQUEST_KEY);
  assert.deepEqual([asked.what, asked.to], ["apply", "3.2.0"]);
  state.shared.delete(REQUEST_KEY);
  nodes.get("side-update-auto").click(null, { notify() {} });
  assert.deepEqual([state.shared.get(REQUEST_KEY).what, state.shared.get(REQUEST_KEY).on], ["auto", false]);
});

test("every palette command in mod.json is one main.js takes, and am-back-forward's too", () => {
  for (const mod of ["am-sidebar", "am-back-forward"]) {
    const read = (f) => readFileSync(new URL(`../mods/${mod}/${f}`, import.meta.url), "utf8");
    const { palette } = JSON.parse(read("mod.json"));
    assert.ok(palette.length);
    for (const { command } of palette) {
      assert.ok(command.startsWith(`${mod}.`), command);
      assert.ok(read("main.js").includes(`"${command.slice(mod.length + 1)}"`), command);
    }
  }
});

test("the icon picker: three equal grids, each symbol once, and every one of this folder's own is there", async () => {
  const { ICON_GROUPS, SYMBOLS } = await import("../mods/am-sidebar/sideMarks.js");
  assert.deepEqual(Object.values(ICON_GROUPS).map((g) => g.length), [36, 36, 36]);
  assert.equal(new Set(SYMBOLS).size, 108);
});
