// Ported code keeps its licence and its notice. Every file of the pack whose header says it comes
// from someone else's work must be covered in its own mod folder: a NOTICE that names the work, its
// commit and its copyright line, and the licence text. Each mod folder ships alone in the tarball,
// so a notice at the pack's top is not enough.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PACK_MODS } from "../mods/am-sidebar/release.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (...p) => { const at = join(ROOT, ...p); return existsSync(at) ? readFileSync(at, "utf8") : null; };
const COMMIT = "9211d2929e2db74cf32f39b9d6ef33fb53886297";
const POWERTOOLS = "https://github.com/stefanoginella/herdr-powertools";
const POWERTOOLS_NOTICE = "Herdr Power Tools\nCopyright 2026 Stefano Ginella";
const flat = (s) => (s ?? "").replace(/^ +/gm, "");
/** A .js file's leading comment. */
const header = (text) => (/^(?:\/\/[^\n]*\n)+/.exec(text)?.[0] ?? "").replace(/^\/\/ ?/gm, "").replace(/\s+/g, " ");
const ported = PACK_MODS.flatMap((mod) => readdirSync(join(ROOT, "mods", mod)).filter((f) => f.endsWith(".js"))
  .map((f) => ({ mod, file: f, head: header(read("mods", mod, f)) })).filter((x) => /herdr-powertools/.test(x.head)));

test("the sidebar and am-back-forward hold herdr-powertools code, each file saying so and that it changed", () => {
  assert.ok(ported.filter((x) => x.mod === "am-sidebar").length >= 15, "the sidebar's ported files were found");
  assert.deepEqual(ported.filter((x) => x.mod === "am-back-forward").map((x) => x.file).sort(), ["alias.js", "history.js", "main.js"]);
  assert.deepEqual([...new Set(ported.map((x) => x.mod))].sort(), ["am-back-forward", "am-sidebar"]);
  for (const x of ported) {
    assert.match(x.head, /commit 9211d29/, `${x.mod}/${x.file}: the commit`);
    assert.match(x.head, /Copyright (?:\(c\) )?2026 (?:Stefano Ginella|PostHog Inc\.)/, `${x.mod}/${x.file}: the copyright`);
    assert.match(x.head, /Modified|Unchanged/, `${x.mod}/${x.file}: whether it changed`);
    assert.match(x.head, /NOTICE/, `${x.mod}/${x.file}: where the notice is`);
  }
});

test("each folder with ported code carries upstream's notice, commit and Apache licence", () => {
  for (const mod of new Set(ported.map((x) => x.mod))) {
    const notice = read("mods", mod, "NOTICE");
    assert.ok(notice, `mods/${mod}/NOTICE`);
    assert.ok(flat(notice).includes(POWERTOOLS_NOTICE), `mods/${mod}/NOTICE repeats upstream's`);
    assert.ok(notice.includes(COMMIT), `mods/${mod}/NOTICE names the commit`);
    assert.ok(notice.replace(/\s+/g, " ").includes(POWERTOOLS.replace("https://github.com/", "")), `mods/${mod}/NOTICE names the repository`);
    const apache = ["LICENSE", "LICENSE-APACHE"].map((f) => read("mods", mod, f)).find((t) => /Apache License\s+Version 2\.0, January 2004/.test(t ?? ""));
    assert.ok(apache && /END OF TERMS AND CONDITIONS/.test(apache), `mods/${mod}: the whole Apache licence`);
  }
});

test("the sidebar's NOTICE names every ported file and every icon it took", () => {
  const notice = read("mods", "am-sidebar", "NOTICE");
  for (const x of ported.filter((x) => x.mod === "am-sidebar")) assert.ok(notice.includes(x.file), `NOTICE names ${x.file}`);
  for (const f of readdirSync(join(ROOT, "mods", "am-sidebar")).filter((f) => f.endsWith(".svg"))) assert.ok(notice.includes(basename(f, ".svg")), `NOTICE names ${f}`);
});

test("am-back-forward carries PostHog's MIT licence with its copyright and permission notice", () => {
  const mit = read("mods", "am-back-forward", "LICENSE");
  assert.match(mit ?? "", /^MIT License/m);
  assert.match(mit, /Copyright \(c\) 2026 PostHog Inc\./);
  assert.match(mit, /The above copyright notice and this permission notice shall be included/);
  assert.match(read("mods", "am-back-forward", "NOTICE"), /PostHog/);
});

test("the pack's own NOTICE names both, and the layout's lineage", () => {
  const notice = read("NOTICE");
  for (const text of ["mods/am-back-forward", "PostHog", "stefanoginella/herdr-powertools", COMMIT, "herdr-layout/layouts/automagik.json"]) {
    assert.ok(notice.includes(text), `herdr/NOTICE names ${text}`);
  }
  assert.ok(flat(notice).includes("Copyright (c) 2026 PostHog Inc."));
});

test("every pack mod folder ships a licence", () => {
  for (const mod of PACK_MODS) assert.ok(read("mods", mod, "LICENSE"), `mods/${mod}/LICENSE`);
});
