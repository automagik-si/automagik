// A space's color across the change of key: the older Automagik sidebar kept it in shared
// "am.space.colors", the one sidebar (sideView.js) keeps Herdr's "space.colors". Each run draws the
// whole sidebar over one shared store, as an update, a reload or a step back leaves it. Under
// sidebar-tree.mjs's stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load, setSnapshot, sidebar, state } from "./sidebar-tree.mjs";
import { SHARED_RENAMES, carryShared } from "../mods/am-sidebar/migrate.js";

const Spaces = await load();
const { applyStyle } = await import("../mods/am-sidebar/sideAppearance.js");
const NOW = "space.colors", OLD = "am.space.colors";
const space = (id, name = id) => ({ id, name, folder: `/work/${id}`, machine: null, active: id === "s1", status: "idle", tabs: [] });
const SNAP = { spaces: [space("s1"), space("s2")], terminals: [], panes: [], agents: [] };

/** A home whose shared values are `shared`. */
function home(shared = {}, snap = SNAP) {
  setSnapshot(snap);
  const get = (k) => state.shared.get(k);
  for (const [k, v] of Object.entries(shared)) state.shared.set(k, structuredClone(v));
  const h = { get, colors: () => get(NOW) };
  // The sidebar loads (its rename shim runs, as main.js init does) and draws; nothing else is kept.
  h.load = () => {
    carryShared(get, (k, v) => state.shared.set(k, v), Object.keys(SHARED_RENAMES));
    const s = sidebar(Spaces, snap);
    s.render({ notify() {} });
    s.render({ notify() {} });
    return h.colors();
  };
  // The older sidebar's own write: its key alone.
  h.older = (id, c) => state.shared.set(OLD, { ...get(OLD), [id]: c });
  return h;
}

test("the first run takes the older sidebar's color over a leftover one, for every space that has one", () => {
  const old = { s1: "#e3814f", s2: "ansi4", away: "transparent" };
  const h = home({ [NOW]: { s1: "ansi6", s2: "ansi1", away: "ansi3", other: "ansi2" }, [OLD]: old });
  assert.deepEqual(h.load(), { ...old, other: "ansi2" });
  assert.deepEqual(h.get(OLD), old, "the older key stays as it was");
});

test("with only one of the keys, its colors are the ones drawn", () => {
  assert.deepEqual(home({ [OLD]: { s1: "#e3814f", s2: "ansi4" } }).load(), { s1: "#e3814f", s2: "ansi4" });
  assert.deepEqual(home({ [NOW]: { s1: "#123456", s2: "ansi1" } }).load(), { s1: "#123456", s2: "ansi1" });
  assert.deepEqual(home({ [OLD]: { s1: "ansi3" } }).load(), { s1: "ansi3", s2: "ansi6" }, "a space with neither gets the least used");
});

test("a color chosen in the new sidebar stays, on the next draw, a reload and another run", () => {
  for (const shared of [{ [OLD]: { s1: "#e3814f", s2: "ansi4" }, [NOW]: { s1: "ansi6" } }, { [OLD]: { s1: "#e3814f", s2: "ansi4" } }, {}, { [NOW]: { s1: "ansi1" } }]) {
    const h = home(shared);
    h.load();
    const old = structuredClone(h.get(OLD));
    for (const [id, color] of [["s1", "#00aa55"], ["s2", "ansi5"]]) assert.ok(applyStyle({ id }, { color }));
    for (const run of ["reload", "second run", "third run"]) assert.deepEqual(h.load(), { s1: "#00aa55", s2: "ansi5" }, `${run}: ${JSON.stringify(shared)}`);
    if (old) assert.deepEqual(h.get(OLD), old, "the older key stays as it was");
  }
});

test("on a new home, a color chosen before the first reload is not undone by the older key's copy", () => {
  const h = home({});
  h.load();
  assert.ok(applyStyle({ id: "s1" }, { color: "ansi5" }));
  // A dialog of the sidebar opens (the rename shim fills the older key), then the color changes.
  carryShared(h.get, (k, v) => state.shared.set(k, v), ["space.colors"]);
  assert.ok(applyStyle({ id: "s1" }, { color: "ansi2" }));
  assert.equal(h.load().s1, "ansi2");
});

test("back to the older sidebar and forward again: a color chosen there wins, the others keep the newer sidebar's", () => {
  const h = home({ [OLD]: { s1: "#e3814f", s2: "ansi4" }, [NOW]: { s1: "ansi6" } });
  h.load();
  applyStyle({ id: "s1" }, { color: "#00aa55" });
  applyStyle({ id: "s2" }, { color: "#0055aa" });
  h.older("s1", "ansi1");
  assert.deepEqual(h.load(), { s1: "ansi1", s2: "#0055aa" });
  applyStyle({ id: "s1" }, { color: "ansi2" });
  assert.equal(h.load().s1, "ansi2", "and it is taken once");
  h.older("s1", "#abcdef");
  assert.equal(h.load().s1, "#abcdef", "a second trip back works the same");
});

test("a space the older sidebar never saw keeps its color when that sidebar gives it one of its own", () => {
  const h = home({ [OLD]: { s1: "ansi4" } });
  h.load();
  applyStyle({ id: "s2" }, { color: "#0055aa" });
  h.older("s2", "ansi6"); // it colors every space it draws, without being asked
  assert.equal(h.load().s2, "#0055aa");
  h.older("s2", "ansi3");
  assert.equal(h.load().s2, "ansi3", "a color chosen there afterwards wins");
  h.older("s3", "#abcdef");
  assert.equal(h.load().s3, "#abcdef", "its own coloring never gives a hex: that one was chosen");
});

test("a damaged stored value is passed over, never thrown on, and never costs a chosen color", () => {
  for (const damaged of ["x", 5, true, [], [1], { s1: 5, s2: null }, { s1: { a: 1 }, s2: "not a color" }]) {
    const said = JSON.stringify(damaged);
    const drawn = home({ [OLD]: damaged, [NOW]: { s1: "ansi3", s2: "#123456" } }).load();
    assert.deepEqual(drawn, { s1: "ansi3", s2: "#123456" }, `older key: ${said}`);
    const taken = home({ [OLD]: { s1: "#e3814f", s2: "ansi4" }, [NOW]: damaged }).load();
    assert.deepEqual([taken.s1, taken.s2], ["#e3814f", "ansi4"], `newer key: ${said}`);
  }
  for (const damaged of ["x", 5, true, [], [1], { s1: 5 }, { s1: null }]) {
    const h = home({ [OLD]: { s1: "#e3814f" } });
    const before = new Set(state.shared.keys());
    h.load();
    applyStyle({ id: "s1" }, { color: "#00aa55" });
    const own = [...state.shared.keys()].filter((k) => !before.has(k) && k !== NOW && /color/i.test(k));
    assert.equal(own.length, 1, "one shared key of its own");
    state.shared.set(own[0], damaged);
    assert.equal(h.load().s1, "#00aa55", `its own key: ${JSON.stringify(damaged)}`);
    assert.equal(h.load().s1, "#00aa55");
  }
});
