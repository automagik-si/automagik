// A space's color across the change of key: the older Automagik sidebar kept it in shared
// "am.space.colors", the one sidebar (sideView.js) keeps Herdr's "space.colors". Each run draws the
// whole sidebar over one shared store, as an update, a reload or a step back leaves it. Under
// sidebar-tree.mjs's stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load, setSnapshot, sidebar, state } from "./sidebar-tree.mjs";
import { carryShared } from "../mods/am-sidebar/migrate.js";

const Spaces = await load();
const { applyStyle } = await import("../mods/am-sidebar/sideAppearance.js");
const { TAKEN_COLORS_KEY } = await import("../mods/am-sidebar/spaceIconModel.js");
const NOW = "space.colors", OLD = "am.space.colors";
const PALETTE = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
const space = (id, name = id) => ({ id, name, folder: `/work/${id}`, machine: null, active: id === "s1", status: "idle", tabs: [] });
const SNAP = { spaces: [space("s1"), space("s2")], terminals: [], panes: [], agents: [] };
const CX = { notify() {}, spawn() {}, timer: { after() {}, every() {} }, focus_handle: () => ({ focus() {} }) };

/** A home whose shared values are `shared`. */
function home(shared = {}) {
  setSnapshot(SNAP);
  const get = (k) => state.shared.get(k), set = (k, v) => { state.shared.set(k, structuredClone(v)); };
  for (const [k, v] of Object.entries(shared)) set(k, v);
  const h = { get, set };
  /** One of the sidebar's own dialogs opens: main.js's init, with the rename shim. */
  h.dialog = () => { new Spaces().init({ side: "update" }, CX); };
  /** The sidebar loads and draws, twice; the second time writes nothing. */
  h.load = () => {
    h.dialog();
    const s = sidebar(Spaces, SNAP);
    s.render(CX);
    const writes = state.setSharedCalls;
    s.render(CX);
    assert.equal(state.setSharedCalls, writes, "a draw with nothing new writes nothing");
    return get(NOW);
  };
  h.choose = (id, color) => assert.ok(applyStyle({ id }, { color }));
  /** The older sidebar (dev's main.js): its shim fills an empty key, then every draw drops the colors
   *  of spaces that are not listed and gives each space without one the palette's least used. */
  h.back = (ids = ["s1", "s2"]) => {
    carryShared(get, set, ["space.colors"]);
    const kept = Object.fromEntries(Object.entries(get(OLD) ?? {}).filter(([id]) => ids.includes(id)));
    for (const id of ids) {
      const uses = (c) => Object.values(kept).filter((v) => v === c).length;
      kept[id] ??= PALETTE.reduce((best, c) => (uses(c) < uses(best) ? c : best));
    }
    set(OLD, kept);
    return kept;
  };
  h.older = (id, c) => set(OLD, { ...get(OLD), [id]: c }); // a color picked in the older icon dialog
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
  assert.deepEqual(home({ [OLD]: { s1: "ansi3" } }).load(), { s1: "ansi3", s2: "ansi6" }, "a space with neither gets the least used");
});

test("a home from v0.2 keeps its colors, forward, back to the older sidebar and forward again", () => {
  const h = home({ [NOW]: { s1: "#123456", s2: "ansi1" } });
  assert.deepEqual(h.load(), { s1: "#123456", s2: "ansi1" });
  assert.equal(h.get(OLD), undefined, "the older sidebar's key is only read");
  h.choose("s2", "#00aa55");
  assert.deepEqual(h.load(), { s1: "#123456", s2: "#00aa55" });
  assert.deepEqual(h.back(), { s1: "#123456", s2: "#00aa55" }, "the older sidebar finds them, by its own shim");
  assert.deepEqual(h.load(), { s1: "#123456", s2: "#00aa55" });
});

test("a color chosen in the new sidebar stays, on the next draw, a reload and another run", () => {
  for (const shared of [{ [OLD]: { s1: "#e3814f", s2: "ansi4" }, [NOW]: { s1: "ansi6" } }, { [OLD]: { s1: "#e3814f", s2: "ansi4" } }, {}, { [NOW]: { s1: "ansi1" } }]) {
    const h = home(shared);
    h.load();
    const old = structuredClone(h.get(OLD));
    h.choose("s1", "#00aa55");
    h.choose("s2", "ansi5");
    for (const run of ["reload", "second run", "third run"]) assert.deepEqual(h.load(), { s1: "#00aa55", s2: "ansi5" }, `${run}: ${JSON.stringify(shared)}`);
    assert.deepEqual(h.get(OLD), old, "the older key stays as it was");
  }
});

test("on a new home, a color chosen before the first reload is not undone, a hex or transparent either", () => {
  for (const [first, then] of [["ansi5", "ansi2"], ["#f97316", "#00aa55"], ["transparent", "ansi4"]]) {
    const h = home({});
    h.load();
    h.choose("s1", first);
    h.dialog();
    h.choose("s1", then);
    assert.equal(h.load().s1, then);
    assert.equal(h.get(OLD), undefined, "the older sidebar's key is only read");
  }
});

test("back to the older sidebar and forward again: a hex picked there wins, once; a color chosen here stays", () => {
  const h = home({ [OLD]: { s1: "#e3814f", s2: "ansi4" }, [NOW]: { s1: "ansi6" } });
  h.load();
  h.choose("s1", "#00aa55");
  h.choose("s2", "#0055aa");
  h.back();
  assert.deepEqual(h.load(), { s1: "#00aa55", s2: "#0055aa" }, "nothing picked there");
  h.back();
  h.older("s1", "#abcdef");
  assert.deepEqual(h.load(), { s1: "#abcdef", s2: "#0055aa" });
  h.choose("s1", "ansi2");
  assert.equal(h.load().s1, "ansi2", "and it is taken once");
  h.back();
  h.older("s1", "transparent");
  assert.equal(h.load().s1, "transparent", "a second trip back works the same");
});

test("a palette swatch picked in the older sidebar wins over a color this one gave or took, not over a chosen one", () => {
  // s2's color here is this sidebar's own default; the older one gives it the same, then ansi1 is picked.
  const h = home({ [OLD]: { s1: "ansi6" }, [NOW]: { s1: "ansi6" } });
  assert.equal(h.load().s2, "ansi3");
  assert.equal(h.back().s2, "ansi3");
  h.older("s2", "ansi1");
  assert.equal(h.load().s2, "ansi1");
  h.back();
  h.older("s1", "ansi5");
  h.older("s2", "ansi4");
  assert.deepEqual(h.load(), { s1: "ansi5", s2: "ansi4" }, "colors taken over follow the older sidebar too");
  // The older sidebar hands swatches out by itself, so one never replaces a choice made here.
  h.choose("s2", "#0055aa");
  h.load();
  h.back();
  h.older("s2", "ansi1");
  assert.equal(h.load().s2, "#0055aa");
});

test("a space the older sidebar had no color for keeps the one chosen here, unless a hex or transparent is picked there", () => {
  for (const [picked, drawn] of [[null, "#0055aa"], ["ansi1", "#0055aa"], ["#abcdef", "#abcdef"], ["transparent", "transparent"]]) {
    const h = home({ [OLD]: { s1: "ansi4" } });
    h.load();
    h.choose("s2", "#0055aa");
    h.load();
    assert.equal(h.back().s2, "ansi6", "it colors every space it draws, without being asked");
    if (picked) h.older("s2", picked);
    assert.equal(h.load().s2, drawn, String(picked));
  }
});

test("a color the older sidebar hands out again after a space was away never replaces a chosen one", () => {
  const h = home({ [OLD]: { s1: "ansi1", s2: "ansi6" } });
  h.load();
  h.choose("s1", "#0055aa");
  h.load();
  h.back(["s2"]);
  assert.notEqual(h.back().s1, "ansi1", "another color than before");
  assert.equal(h.load().s1, "#0055aa");
});

// A hex or transparent here is always a person's choice, whatever is remembered as this sidebar's own.
const HISTORIES = {
  "a v0.2 home whose older key lacks the space": (color) => {
    const h = home({ [NOW]: { s1: color }, [OLD]: { s2: "ansi4" } });
    h.load();
    return h;
  },
  "a v0.2 home, the space away and back": (color) => {
    const h = home({ [NOW]: { s1: color } });
    h.load();
    h.back();
    h.back(["s2"]);
    return h;
  },
  "a second trip back, the space away": (color) => {
    const h = home();
    h.load();
    h.choose("s1", color);
    h.load();
    h.back();
    h.load();
    h.back(["s2"]);
    return h;
  },
};
for (const [name, history] of Object.entries(HISTORIES)) {
  test(`a swatch the older sidebar hands out never replaces a hex or transparent: ${name}`, () => {
    for (const color of ["#0055aa", "transparent"]) {
      const h = history(color);
      assert.ok(PALETTE.includes(h.back().s1), "handed out");
      assert.equal(h.load().s1, color);
      for (const picked of ["#abcdef", "transparent", "#123456"].filter((c) => c !== color)) {
        h.back();
        h.older("s1", picked);
        assert.equal(h.load().s1, picked, "one picked there still wins");
      }
    }
  });
}

test("on the first run a palette color of the older sidebar wins over a hex here", () => {
  assert.equal(home({ [NOW]: { s1: "#0055aa" }, [OLD]: { s1: "ansi4" } }).load().s1, "ansi4");
});

test("a damaged stored value is passed over, never thrown on, and never costs a chosen color", () => {
  for (const damaged of ["x", 5, true, [], [1], { s1: 5, s2: null }, { s1: { a: 1 }, s2: "not a color" }]) {
    const said = JSON.stringify(damaged);
    assert.deepEqual(home({ [OLD]: damaged, [NOW]: { s1: "ansi3", s2: "#123456" } }).load(), { s1: "ansi3", s2: "#123456" }, `older key: ${said}`);
    const taken = home({ [OLD]: { s1: "#e3814f", s2: "ansi4" }, [NOW]: damaged }).load();
    assert.deepEqual([taken.s1, taken.s2], ["#e3814f", "ansi4"], `newer key: ${said}`);
  }
  // The older key unreadable for one run: the color it had is still one seen before.
  const once = home({ [OLD]: { s1: "#e3814f" } });
  once.load();
  once.choose("s1", "#00aa55");
  for (const old of [[], { s1: "#e3814f" }]) { once.set(OLD, old); assert.equal(once.load().s1, "#00aa55"); }
  const chosen = { own: "#e3814f", old: "#e3814f" };
  for (const damaged of ["x", 5, true, [], [1], {}, ...[5, null, "#e3814f", "", {}, { ...chosen, own: 5 }, { ...chosen, old: "" }, { ...chosen, old: "not a color" }].map((s1) => ({ s1 }))]) {
    const said = `what it remembers: ${JSON.stringify(damaged)}`;
    const h = home({ [OLD]: { s1: "#e3814f" } });
    h.load();
    h.choose("s1", "#00aa55");
    h.set(TAKEN_COLORS_KEY, damaged);
    assert.equal(h.load().s1, "#00aa55", said);
    assert.equal(h.load().s1, "#00aa55", said);
    h.older("s1", "#abcdef");
    assert.equal(h.load().s1, "#abcdef", `${said}: a hex picked in the older sidebar afterwards still wins`);
  }
});
