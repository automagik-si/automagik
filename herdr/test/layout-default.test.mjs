// The layout the pack ships (herdr-layout/layouts/automagik.json). It must show the Automagik
// sidebar, name only mods the pack always installs or Herdr itself has, and hold nothing personal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OFF_BY_DEFAULT, PACK_MODS } from "../mods/am-sidebar/release.js";
import { loadList, scan } from "../scripts/privacy-check.mjs";

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const TEXT = readFileSync(at("../../herdr-layout/layouts/automagik.json"), "utf8");
const LAYOUT = JSON.parse(TEXT);
// Herdr's own mods this layout uses, shipped inside the app since 0.1.19.
const HERDR_MODS = ["changes", "files", "sheet-pane", "sheet-side", "sheet-tabs"];

const nodes = (n) => [n, ...(n.children ?? []).flatMap(nodes)];
const byId = (id, root = LAYOUT) => nodes(root).find((n) => n.id === id);
/** Every mod the layout names: blocks' contents (a pane's header too) and the terminal menu. */
function modsOf(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => modsOf(v, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) {
    if ((k === "mod" || k === "terminal_menu") && typeof v === "string") out.push(v); else modsOf(v, out);
  }
  return out;
}
/** Whether a node is on screen in the layout as shipped: neither it nor a parent is hidden. */
const shown = (id, n = LAYOUT, hidden = false) => (n.id === id ? !(hidden || n.hidden) : (n.children ?? []).some((c) => shown(id, c, hidden || Boolean(n.hidden))));

test("the shipped layout always shows an am-sidebar block, in the sidebar column, with room", () => {
  const blocks = nodes(LAYOUT).filter((n) => n.type === "block" && n.content?.mod === "am-sidebar");
  assert.equal(blocks.length, 1, "one am-sidebar block");
  const [block] = blocks;
  assert.ok(shown(block.id), "and it is shown");
  assert.ok(byId("sidebar").children.includes(block), "in the sidebar column");
  assert.deepEqual(block.size, { weight: 1 }, "it takes the column's free height");
  assert.equal(block.content.props?.form, undefined, "the sidebar itself, not one of its forms");
});

test("it names only the pack's always-installed mods and Herdr's own", () => {
  const mods = modsOf(LAYOUT);
  assert.deepEqual([...new Set(mods)].sort(), ["am-back-forward", "am-footer", "am-markdown", "am-sidebar", ...HERDR_MODS].sort());
  for (const mod of mods.filter((m) => m.startsWith("am-"))) {
    assert.ok(PACK_MODS.includes(mod), `${mod} is in the pack`);
    assert.ok(!OFF_BY_DEFAULT.includes(mod), `${mod} can ship off, so the layout may not need it`);
    assert.ok(existsSync(at(`../mods/${mod}/mod.json`)), mod);
  }
  // The older sidebar's blocks are gone: one sidebar, no second agents list.
  for (const old of ["spaces", "agents", "spaces-sidebar", "back-and-forward", "tabs", "am-tabs"]) assert.ok(!mods.includes(old), old);
});

test("the layout's part.json asks for the parts whose mods it names", () => {
  const requires = JSON.parse(readFileSync(at("../../herdr-layout/part.json"), "utf8")).requires.map((r) => r.cap);
  for (const mod of new Set(modsOf(LAYOUT).filter((m) => m.startsWith("am-")))) {
    const { provides } = JSON.parse(readFileSync(at(`../mods/${mod}/part.json`), "utf8"));
    assert.ok(provides.some((p) => requires.includes(p.split("@")[0])), `${mod}: one of ${provides}`);
  }
});

test("its shape: the 268 px sidebar, Herdr's top row, the compact footer, back and forward beside the tabs", () => {
  assert.deepEqual(LAYOUT.cloned_from, { name: "main", version: "0.1.21" });
  assert.equal(LAYOUT.terminal_menu, "am-markdown");
  assert.deepEqual(byId("sidebar").size, { px: 268 });
  assert.deepEqual(byId("sidebar").children.map((c) => c.id), ["sidebar-top", "spaces", "sidebar-footer"]);
  assert.deepEqual(byId("sidebar-top").content, { mod: "sheet-side", props: { part: "top" } });
  assert.deepEqual([byId("sidebar-footer").size, byId("sidebar-footer").content], [{ px: 32 }, { mod: "am-footer", props: { footer: true, compact: true } }]);
  assert.deepEqual(byId("nav-row").children.map((c) => c.content.mod), ["sheet-tabs", "am-back-forward"]);
  assert.ok(existsSync(at(`../${LAYOUT.preview}`)), "the preview it names ships");
});

test("block ids are unique, and those the pack's mods look up are there", () => {
  const ids = nodes(LAYOUT).map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length);
  // sideView.js reads the sidebar's width, the footer folds it, back and forward put the panel back.
  for (const id of ["sidebar", "panel", "panel-body", "files", "changes", "main", "tabs"]) assert.ok(ids.includes(id), id);
});

test("nothing personal in it: no private name, home path, machine, space or command", () => {
  assert.deepEqual(scan("herdr-layout/layouts/automagik.json", TEXT, loadList()), []);
  for (const n of nodes(LAYOUT)) {
    assert.deepEqual(Object.keys(n.content ?? {}).filter((k) => !["mod", "props", "tab", "pane"].includes(k)), [], `${n.id}: a block runs no command`);
    assert.ok(!n.content || !("tab" in n.content) || n.content.tab === "active", `${n.id}: names no tab of someone's`);
  }
  assert.doesNotMatch(TEXT, /[~/](?:Users|home)\/|"(?:t|p|s)\d+[a-z0-9]*"|"machine"|"terminal":|"space":/);
});
