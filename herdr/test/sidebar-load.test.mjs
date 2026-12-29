// The sidebar loaded as Herdr loads it: init(), then a render that may make no state of its own.
import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { cases, load, setSnapshot } from "./sidebar-tree.mjs";

const newer = new URL("./gpui-stub-new.mjs", import.meta.url).href;
registerHooks({ resolve: (specifier, context, next) => (specifier === "gpui-base" && context.parentURL?.endsWith("/mods/am-sidebar/sideHost.js")
  ? { url: newer, shortCircuit: true } : next(specifier, context)) });
const { drawn, made } = await import(newer);

test("a newer Herdr refuses state made while drawing: the sidebar makes its scroll position in init and keeps it", async () => {
  const Spaces = await load();
  setSnapshot(cases()[0][1]);
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  const view = Object.create(Spaces.prototype), warn = console.error;
  const cx = { notify() {}, spawn() {}, timer: { every() {}, after() {} } };
  console.error = () => {};
  try {
    view.init(null, cx);
    assert.ok(drawn(() => view.render(cx)));
    assert.ok(drawn(() => view.render(cx)));
  } finally { console.error = warn; }
  assert.equal(made.length, 1);
});
