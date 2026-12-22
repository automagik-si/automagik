// The sidebar's folders as plain data (sideModel.js), and the order the drawn sidebar keeps.
// Ported from herdr-powertools' spaces-sidebar nesting.test.mjs and ordering.test.mjs (commit
// 9211d29, Copyright 2026 Stefano Ginella, Apache-2.0), changed: the store is the test's own, and
// where upstream moved Herdr's spaces to follow the sidebar, this one asserts nothing is moved.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as model from "../mods/am-sidebar/sideModel.js";
import { index, nodes } from "./gpui-stub.mjs";
import { load, setSnapshot, sidebar, state } from "./sidebar-tree.mjs";

const folderOf = (id, spaces = [], on = null) => ({ id, name: id, folded: false, on, spaces });
/** A store: load() reads both keys, save() writes only what changed and says whether it did. */
function store(root, parents, projects = {}) {
  const s = { [model.KEY]: { root, projects }, ...(parents ? { [model.PARENTS]: parents } : {}) };
  return {
    s,
    load: (ids = []) => model.modelOf(s[model.KEY], s[model.PARENTS], ids),
    save(m, ids = []) {
      const { folders, parents } = model.changes(m, s[model.KEY], s[model.PARENTS], ids);
      if (folders) s[model.KEY] = structuredClone(folders);
      if (parents) s[model.PARENTS] = structuredClone(parents);
      return Boolean(folders || parents);
    },
  };
}
const ids = (m) => m.root.map((e) => (typeof e === "string" ? e : e.id));

test("a subfolder is saved apart from the one-level folders, which keep their shape", () => {
  const st = store(["s1", folderOf("work", ["s2"])]);
  const m = st.load();
  const id = model.addFolder(m, "clients", {}, null, "work");
  model.moveSpace(m, "s2", { folder: id });
  assert.equal(st.save(m), true);
  assert.deepEqual(Object.keys(st.s[model.KEY]).sort(), ["projects", "root"]);
  assert.deepEqual(st.s[model.PARENTS], { [id]: "work" });
  assert.equal(model.path(st.load(), id), "work / clients");
  assert.equal(st.save(st.load()), false, "nothing changed, nothing written");
});

test("load keeps only parent links that hold", () => {
  // a and b point at each other, c into that loop, d at a folder on another machine, e is gone.
  const st = store([folderOf("a"), folderOf("b"), folderOf("c"), folderOf("d"), folderOf("x", [], "box")], { a: "b", b: "a", c: "a", d: "x", e: "a" });
  assert.deepEqual(st.load().parents, { b: "a", c: "a" });
});

test("load repairs a broken store: a space listed twice stays where it is first, junk is dropped", () => {
  const m = store(["s1", 7, null, folderOf("f", ["s1", "s2", "s2"]), { spaces: ["s3"] }, folderOf("f", ["s9"]), "s2"]).load();
  assert.deepEqual(m.root, ["s1", folderOf("f", ["s2"])]);
  for (const raw of [null, undefined, "x", [], { root: "x" }]) assert.deepEqual(model.modelOf(raw, null), { root: [], projects: {}, parents: {} });
});

test("a folder from before machines were stored is split by machine, once", () => {
  const st = store([{ id: "f", name: "Work", spaces: ["s1", "box/s2"] }], undefined,
    { [`dir:${JSON.stringify(["box", "/srv/app"])}`]: "f" });
  const m = st.load();
  assert.deepEqual(m.root.map((f) => [f.id, f.on, f.spaces]), [["f", null, ["s1"]], ["f~box", "box", ["box/s2"]]]);
  assert.deepEqual(Object.values(m.projects), ["f~box"], "the project's folder is the one on its machine");
  assert.equal(st.save(m), true);
  assert.equal(st.save(st.load()), false);
});

test("a space no folder lists shows at the end without being written", () => {
  const st = store([folderOf("work", ["s2"]), "s1"]);
  const m = st.load(["s1", "s2", "s3"]);
  assert.deepEqual(ids(m), ["work", "s1", "s3"]);
  assert.equal(st.save(m, ["s1", "s2", "s3"]), false, "discovery alone writes nothing");
});

test("a folder moves into another, never into itself, one inside it, or another machine's", () => {
  const m = store([folderOf("a"), folderOf("b"), folderOf("c"), folderOf("x", [], "box")]).load();
  assert.equal(model.moveFolder(m, "b", { into: "a" }), true);
  assert.equal(model.moveFolder(m, "c", { into: "b" }), true);
  assert.equal(model.within(m, "c", "a"), true);
  assert.equal(model.moveFolder(m, "a", { into: "a" }), false);
  assert.equal(model.moveFolder(m, "a", { into: "c" }), false);
  assert.equal(model.moveFolder(m, "c", { into: "x" }), false);
  // Beside a folder: in the folder that one is in. To the end: the top.
  assert.equal(model.moveFolder(m, "c", { before: "b" }), true);
  assert.equal(model.parentOf(m, "c"), "a");
  assert.equal(model.moveFolder(m, "c", {}), true);
  assert.equal(model.parentOf(m, "c"), null);
  assert.deepEqual(model.subfolders(m, null).map((f) => f.id), ["a", "x", "c"]);
});

test("a space moves only among its own machine's folders, to the place asked for", () => {
  const m = store(["s1", "s2", "box/s3", folderOf("w", ["s4", "s5"]), folderOf("x", [], "box")]).load();
  assert.equal(model.moveSpace(m, "s1", { folder: "x" }), false);
  assert.equal(model.moveSpace(m, "s1", { folder: "nowhere" }), false);
  assert.equal(model.moveSpace(m, "s1", { folder: "w", after: "s4" }), true);
  assert.deepEqual(model.folder(m, "w").spaces, ["s4", "s1", "s5"]);
  assert.equal(model.moveSpace(m, "s5", { folder: null, before: "s2" }), true);
  assert.deepEqual(ids(m), ["s5", "s2", "box/s3", "w", "x"]);
  assert.equal(model.moveSpace(m, "box/s3", { folder: "x" }), true);
});

test("removing a folder hands what it held to its parent, or puts it where it was", () => {
  const project = `dir:${JSON.stringify([null, "/w/p"])}`;
  const st = store(["s0", folderOf("a", ["s1"]), folderOf("b", ["s2"]), folderOf("c", ["s3"]), "s9"], { b: "a", c: "b" }, { [project]: "b" });
  let m = st.load();
  model.removeFolder(m, "b");
  assert.equal(model.parentOf(m, "c"), "a");
  assert.deepEqual(model.folder(m, "a").spaces, ["s1", "s2"]);
  assert.equal(m.projects[project], "a");
  st.save(m);
  m = st.load();
  model.removeFolder(m, "a");
  assert.deepEqual(ids(m), ["s0", "c", "s1", "s2", "s9"]);
  assert.equal(model.parentOf(m, "c"), null);
});

// ---- the drawn sidebar over this model ----

const Spaces = await load();
const space = (id, machine = null) => ({ id, name: `name ${id}`, folder: `/w/${id}`, machine, active: id === "s1", status: "idle", tabs: [] });
function drawn(live, root, parents) {
  const snap = { terminals: [], panes: [], agents: [], spaces: live };
  setSnapshot(snap);
  state.shared.set(model.KEY, { root, projects: {} });
  if (parents) state.shared.set(model.PARENTS, parents);
  state.runs = [];
  const view = sidebar(Spaces, snap);
  const cx = { notify() {}, stop_propagation() {}, spawn() {} };
  const draw = () => index(view.render(cx));
  draw();
  const order = () => [...nodes.keys()].filter((id) => /^(space|folder)-(?!icon-|new|list|add-|empty-)/.test(id));
  const on = (id, event, button) => nodes.get(id).calls.find((c) => c[0] === event && (button === undefined || c[1] === button)).at(-1);
  /** Presses `from`, moves over `to` at `y` of its 30 px, and lets go there. */
  const drag = (from, to, y) => {
    on(from, "on_mouse_down", "left")(null, cx);
    on(to, "on_mouse_move")({ local_position: { y }, bounds: { height: 30 } }, cx);
    draw();
    on(to, "on_mouse_up", "left")(null, cx);
    draw();
  };
  return { view, draw, order, drag };
}

test("the sidebar draws a folder's subfolders before its spaces, and never moves Herdr's spaces", () => {
  const d = drawn([space("s1"), space("s2"), space("s3")], ["s1", folderOf("work", ["s2"]), folderOf("clients", ["s3"])], { clients: "work" });
  assert.deepEqual(d.order(), ["space-s1", "folder-work", "folder-clients", "space-s3", "space-s2"]);
  assert.deepEqual(state.runs, []);
});

test("a drag files a space, orders it and nests a folder, on this machine's rows only", () => {
  const d = drawn([space("s1"), space("s2"), space("s3")], ["s1", "s2", "s3", folderOf("work"), folderOf("play")]);
  d.drag("space-s3", "space-s1", 2);
  assert.deepEqual(d.order(), ["space-s3", "space-s1", "space-s2", "folder-work", "folder-play"]);
  d.drag("space-s1", "folder-work", 20);
  assert.deepEqual(d.order(), ["space-s3", "space-s2", "folder-work", "space-s1", "folder-play"]);
  d.drag("folder-play", "folder-work", 15);
  assert.deepEqual(state.shared.get(model.PARENTS), { play: "work" });
  d.drag("folder-work", "folder-play", 15);
  assert.deepEqual(state.shared.get(model.PARENTS), { play: "work" }, "a folder never goes inside itself");
  assert.deepEqual(state.runs, [], "Herdr's own space order is never written");
});

test("a press and release on one row is a click: a space is shown, a folder folds", () => {
  const d = drawn([space("s1"), space("s2")], [folderOf("work", ["s1"]), "s2"]);
  const press = (id) => { const c = nodes.get(id).calls; c.find((x) => x[0] === "on_mouse_down" && x[1] === "left").at(-1)(null, null); c.find((x) => x[0] === "on_mouse_up").at(-1)(null, { notify() {} }); };
  press("space-s2");
  assert.deepEqual(state.runs, [["space.select", { id: "s2" }]]);
  press("folder-work");
  d.draw();
  assert.deepEqual(d.order(), ["folder-work", "space-s2"]);
});
