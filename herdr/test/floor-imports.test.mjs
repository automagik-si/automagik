// Every mod of the pack loads on every Herdr the pack supports (0.1.13 and later). A named
// import of something that Herdr's module lacks stops the whole mod from loading, so nothing newer
// than the floor may be imported by name: sideHost.js reads such a name off the module instead, and
// answers as if the feature were off. The list below is what `herdr` and `gpui-base` gained between
// 0.1.13 and 0.1.21, and the element methods this pack's folders may not call for the same reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PACK_MODS } from "../mods/am-sidebar/release.js";

const MODS = fileURLToPath(new URL("../mods/", import.meta.url));
const NEWER = {
  herdr: ["checking", "layoutOptions", "pickFiles", "setBadge", "setWindowTitle", "terminalRows", "unavailableLayoutOptions"],
  "gpui-base": ["ScrollHandle"],
};
const NEWER_METHODS = ["on_window_mouse_move", "drag_paths", "on_pinch"];

/** What `text` imports or re-exports by name from `herdr` and `gpui-base` that the floor lacks. */
export function newerNames(text) {
  const out = [];
  for (const m of text.matchAll(/\b(?:import|export)\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
    const newer = NEWER[m[2]] ?? [];
    for (const part of m[1].replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").split(",")) {
      const name = part.trim().split(/\s+as\s+/)[0].trim();
      if (newer.includes(name)) out.push(`${name} from "${m[2]}"`);
    }
  }
  for (const method of NEWER_METHODS) if (new RegExp(`\\.${method}\\s*\\(`).test(text)) out.push(`.${method}()`);
  return out;
}

const files = PACK_MODS.flatMap((mod) => readdirSync(join(MODS, mod), { recursive: true })
  .filter((f) => /\.m?js$/.test(f)).map((f) => join(mod, f)));

test("no file of a pack mod imports a name Herdr 0.1.13 lacks", () => {
  for (const mod of ["am-sidebar", "am-back-forward", "am-footer"]) assert.ok(PACK_MODS.includes(mod), mod);
  for (const mod of PACK_MODS) assert.ok(files.includes(join(mod, "main.js")), `${mod} was scanned`);
  assert.ok(files.includes(join("am-sidebar", "sideHost.js")));
  const found = files.flatMap((f) => newerNames(readFileSync(join(MODS, f), "utf8")).map((n) => `${f}: ${n}`));
  assert.deepEqual(found, [], "ask sideHost.js for it");
});

test("the scan sees every way to name one", () => {
  assert.deepEqual(newerNames('import { run, layoutOptions } from "herdr";'), ['layoutOptions from "herdr"']);
  assert.deepEqual(newerNames("import {\n  run, // runs\n  checking as c,\n} from 'herdr'"), ['checking from "herdr"']);
  assert.deepEqual(newerNames('import herdr, { pickFiles } from "herdr"'), ['pickFiles from "herdr"']);
  assert.deepEqual(newerNames('export { ScrollHandle } from "gpui-base"'), ['ScrollHandle from "gpui-base"']);
  assert.deepEqual(newerNames("el.on_pinch(() => {})"), [".on_pinch()"]);
  assert.deepEqual(newerNames('import * as herdr from "herdr"; import { layoutOptions } from "./sideHost.js"; herdr.layoutOptions?.()'), []);
});

test("sideHost.js answers without any of them, as on Herdr 0.1.13", async () => {
  // sidebar-tree.mjs's stubs for `herdr` and `gpui-base` have none of the names.
  await import("./sidebar-tree.mjs");
  const herdr = await import("./sidebar-herdr-stub.mjs"), base = await import("./gpui-stub.mjs");
  for (const name of NEWER.herdr) assert.equal(name in herdr, false, name);
  assert.equal("ScrollHandle" in base, false);
  const host = await import("../mods/am-sidebar/sideHost.js");
  assert.deepEqual([host.layoutOptions(), host.checking(), host.filePicker(), host.scrollHandle()], [{}, false, null, null]);
  const el = {};
  assert.equal(host.tracked(el, null), el);
});

test("every file the shipped folders name as their own is there", () => {
  for (const f of files) for (const m of readFileSync(join(MODS, f), "utf8").matchAll(/["'`]mods\/(am-sidebar|am-back-forward)\/([\w-]+\.svg)["'`]/g)) {
    assert.ok(existsSync(join(MODS, m[1], m[2])), `${f} draws ${m[1]}/${m[2]}`);
  }
});
