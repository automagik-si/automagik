// The rename migration (Group 6a): an am-* pack installed over a v0.2.0 home and an owner-shaped
// one, through `node update.mjs install … --setup` as install.sh runs it, on scratch app homes
// only. Layouts and keys follow the folders the record renamed, each rewritten file backed up
// with a journal; a rollback reverts exactly those edits; shared.json and Pocket Link are never
// written. Neutral names throughout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, utimesSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import {
  ABSORBED, KEY_RENAMES, RENAMES, SHARED_RENAMES, activeRenames, carryShared, renameAction, rewriteKeys, rewriteLayout,
} from "../mods/am-sidebar/migrate.js";
import { apply, plan, pending, revert } from "../mods/am-sidebar/migrateHome.mjs";
import { CATALOG_URL, parseMarker } from "../mods/am-sidebar/release.js";
import { migrateRefs, revertRefs, setupHome } from "../mods/am-sidebar/update.mjs";
import { heldFrom, landedNotice } from "../mods/am-sidebar/updateCheck.js";
import { catalogUrl } from "../mods/am-mods/core.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const UPDATE = join(ROOT, "mods", "am-sidebar", "update.mjs");
const today = () => new Date().toISOString().slice(0, 10);
const read = (path) => readFileSync(path, "utf8");
const readJson = (path) => JSON.parse(read(path));
const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const writeJson = (path, value) => write(path, `${JSON.stringify(value, null, 2)}\n`);
/** One digest over every file and link under `dir` (names, modes, link targets, bytes). */
const treeSum = (dir) => {
  const h = createHash("sha256");
  const walk = (at, rel) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name), st = lstatSync(path);
      h.update(`${rel}${name}\0${st.mode}\0`);
      if (st.isSymbolicLink()) h.update(readlinkSync(path));
      else if (st.isDirectory()) walk(path, `${rel}${name}/`);
      else h.update(readFileSync(path));
    }
  };
  walk(dir, "");
  return h.digest("hex");
};

// ---- the pure rules ----

test("RENAMES are the D4 names; every shared key moves under am.*, and the shim copies once, never removing", () => {
  assert.deepEqual(RENAMES, {
    "spaces-agents": "am-sidebar", "sidebar-chrome": "am-footer", "auto-tabs": "am-tabs", "new-menu-tui": "am-new-menu",
    "md-menu": "am-markdown", "mod-manager": "am-mods", automations: "am-automations",
  });
  assert.equal(Object.hasOwn(RENAMES, "am-quota"), false);
  assert.ok(Object.values(SHARED_RENAMES).every((k) => k.startsWith("am.")));
  const store = new Map([["space.colors", { s1: "ansi3" }], ["sidebar.collapsed", false], ["am.sidebar.icons", { s1: "x" }], ["spaces-agents.icons", { s1: "old" }]]);
  const sets = [];
  const shared = (k) => store.get(k), setShared = (k, v) => { sets.push(k); store.set(k, v); };
  assert.deepEqual(carryShared(shared, setShared).sort(), ["am.sidebar.collapsed", "am.space.colors"]);
  assert.deepEqual(store.get("am.sidebar.icons"), { s1: "x" }, "a value already under am.* is never overwritten");
  assert.equal(store.get("am.sidebar.collapsed"), false, "false is a value, carried");
  assert.ok(store.has("space.colors"), "the old key stays for one release");
  assert.deepEqual(carryShared(shared, setShared), [], "the second load copies nothing");
});

test("each mod's own shim maps its keys exactly as SHARED_RENAMES does", () => {
  const stubs = {
    "am-footer": new URL("./footer-herdr.mjs", import.meta.url).href,
    "am-markdown": new URL("./am-markdown-herdr.mjs", import.meta.url).href,
  };
  const gpui = new URL("./gpui-stub.mjs", import.meta.url).href;
  registerHooks({
    resolve: (specifier, context, next) => {
      const mod = Object.keys(stubs).find((m) => context.parentURL?.includes(`/mods/${m}/`));
      if (mod && specifier === "herdr") return { url: stubs[mod], shortCircuit: true };
      if (mod && specifier.startsWith("gpui-")) return { url: gpui, shortCircuit: true };
      return next(specifier, context);
    },
  });
  return Promise.all([import("../mods/am-footer/main.js"), import("../mods/am-markdown/main.js")]).then(([footer, markdown]) => {
    for (const shim of [footer.SHARED_OLD, markdown.SHARED_OLD]) {
      for (const [old, now] of Object.entries(shim)) assert.equal(SHARED_RENAMES[old], now, old);
    }
    const manager = read(join(ROOT, "mods", "am-mods", "main.js"));
    assert.match(manager, /const RECORDS = "am\.mods\.installed";/);
    assert.equal(SHARED_RENAMES["mod-manager.installed"], "am.mods.installed");
    assert.match(manager, /"mod-manager\.installed": RECORDS/);
  });
});

test("references follow ownership: only an old folder that is gone, with its successor installed and recorded", () => {
  const owned = new Set(["am-sidebar", "am-markdown", "mod-manager"]);
  const here = new Set(["am-sidebar", "am-markdown", "mod-manager", "sidebar-chrome"]);
  const { active, kept } = activeRenames(owned, (n) => here.has(n));
  assert.deepEqual(active, { "spaces-agents": "am-sidebar", "md-menu": "am-markdown", "space-icon": "am-sidebar", "markdown-browser": "am-markdown" });
  assert.deepEqual(kept.sort(), ["mod-manager", "sidebar-chrome"]);
  assert.equal(renameAction("spaces-agents.paste", active), "am-sidebar.paste");
  assert.equal(renameAction("markdown-browser.open", active), "am-markdown.open");
  assert.equal(renameAction("markdown-browser.reload", active), null, "an absorbed mod's other commands have no new name");
  assert.equal(renameAction("mod.open:space-icon", active), null, "an absorbed mod is not opened as its new home");
  assert.equal(renameAction("mod.open:mod-manager", active), null, "the person kept mod-manager");
  assert.equal(renameAction("mod.open:pocket-link", active), null);
  assert.equal(renameAction("space.new", active), null);
  // Before the folders are renamed (this release): markdown-browser.open already reaches md-menu.
  const now = activeRenames(new Set(["spaces-agents", "md-menu"]), (n) => ["spaces-agents", "md-menu"].includes(n)).active;
  assert.deepEqual(now, { "space-icon": "spaces-agents", "markdown-browser": "md-menu" });
  assert.equal(renameAction("markdown-browser.open", now), KEY_RENAMES["markdown-browser.open"]);
  assert.equal(ABSORBED["space-icon"], "spaces-agents");
});

test("rewriteLayout and rewriteKeys refuse shapes they don't know, and never take a key the person bound", () => {
  const active = { "spaces-agents": "am-sidebar", "markdown-browser": "am-markdown" };
  assert.equal(rewriteLayout([1, 2], active), null);
  assert.equal(rewriteLayout({ children: { a: 1 } }, active), null);
  assert.equal(rewriteKeys({ global: "cmd-v" }, active), null);
  const r = rewriteKeys({ "mod:markdown-browser": { "cmd-o": "markdown-browser.open", "cmd-r": "pane.reload" }, "mod:am-markdown": { "cmd-r": "mine" } }, active);
  assert.deepEqual(r.keys, { "mod:markdown-browser": { "cmd-r": "pane.reload" }, "mod:am-markdown": { "cmd-r": "mine", "cmd-o": "am-markdown.open" } });
  assert.deepEqual(r.left, [{ mod: "markdown-browser", ref: "mod:markdown-browser cmd-r" }]);
});

// ---- on scratch app homes ----

/** A scratch root: an app home, a bin with a fake herdr-app (logs, passes), never the real ones. */
function scratch(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "am-migrate-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "app"), mods = join(home, "mods"), state = join(home, "automagik-herdr"), bin = join(root, "bin");
  mkdirSync(mods, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(bin, "herdr-app"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "herdr-app"), 0o755);
  const env = { HOME: join(root, "home"), PATH: `${bin}:/usr/bin:/bin`, AUTOMAGIK_HERDR_NO_UPDATE: "1" };
  /** `node update.mjs <args> --mods <mods>`: its JSON line, exit code and log. */
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [UPDATE, ...args, "--mods", mods], { env, encoding: "utf8" });
    return { code: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout.trim().split("\n").at(-1)) : null, log: r.stderr };
  };
  return { root, home, mods, state, cli };
}

/** A folder with main.js, mod.json and `files` (path → text). */
function modFolder(dir, files = {}) {
  write(join(dir, "main.js"), "export default 1;\n");
  write(join(dir, "mod.json"), '{ "place": "none" }\n');
  for (const [path, text] of Object.entries(files)) write(join(dir, path), text);
}

/** An am-* pack tarball at `version` (am-sidebar carries VERSION, release.js and the updater). */
function amPack(root, version, mods = ["am-footer", "am-markdown", "am-mods", "am-sidebar"]) {
  const tree = join(root, `pack-${version}`);
  for (const m of mods) modFolder(join(tree, m), { "release.txt": `${version}\n` });
  write(join(tree, "am-sidebar", "VERSION"), `${version}\n`);
  write(join(tree, "am-sidebar", "release.js"), `export const PACK_MODS = ${JSON.stringify(mods)};\n`);
  write(join(tree, "am-sidebar", "update.mjs"), "// the pack's updater\n");
  writeJson(join(tree, "layouts", "automagik.json"), { id: "root", type: "row", children: [{ id: "spaces", type: "block", content: { mod: "am-sidebar" } }] });
  const out = join(root, `automagik-herdr-pack-${version}.tgz`);
  execFileSync("tar", ["-czf", out, "-C", tree, ...readdirSync(tree)], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return out;
}

const MAIN_AGENTS = {
  id: "root", type: "row", terminal_menu: "md-menu",
  children: [
    { id: "sidebar", type: "column", children: [
      { id: "brand", type: "block", content: { mod: "sidebar-chrome" } },
      { id: "spaces", type: "block", content: { mod: "spaces-agents" } },
      { id: "phone", type: "block", content: { mod: "pocket-link" } },
    ] },
    { id: "main", type: "block", content: { mod: "terminal" } },
  ],
};
const KEYS = {
  global: {
    "cmd-v": "spaces-agents.paste", "ctrl-v": "spaces-agents.paste_image", "cmd-w": "spaces-agents.close_pane",
    "cmd-shift-m": "mod.open:mod-manager", "cmd-shift-p": "mod.open:pocket-link", "cmd-shift-a": "mod.open:machine-add",
    "cmd-t": "tab.new",
  },
  "mod:markdown-browser": { "cmd-o": "markdown-browser.open" },
};
const SHARED = { "spaces-agents.icons": { s1: { kind: "emoji", char: "*" } }, "space.colors": { s1: "ansi3" }, "sidebar.collapsed": true };

/**
 * The owner-shaped home: v0.2.0's spaces-agents (v1 record, its .state), hand-installed
 * sidebar-chrome, md-menu, mod-manager, markdown-browser and space-icon, Pocket Link, an edited
 * main-agents layout, a layout it can't read, the paste bindings, shared keys, the CLI's project
 * list and a catalog URL of the person's own.
 */
function ownerHome(s, base = "0.2.0") {
  modFolder(join(s.mods, "spaces-agents"), { VERSION: `${base}\n`, ".state/bots.txt": "kept\n" });
  modFolder(join(s.mods, "sidebar-chrome"), { ".state/rail.txt": "rail\n" });
  for (const m of ["md-menu", "mod-manager", "markdown-browser", "space-icon"]) modFolder(join(s.mods, m));
  modFolder(join(s.mods, "pocket-link"), { ".state/pairing.key": "secret\n", "bin/run": "#!/bin/sh\n" });
  write(join(s.state, "installed-by-install.sh"), `version=${base}\nlayout=added\nbefore=none\n`);
  writeJson(join(s.home, "layouts", "main-agents.json"), MAIN_AGENTS);
  write(join(s.home, "layouts", "scratch.json"), "{ not json\n");
  writeJson(join(s.home, "keys.json"), KEYS);
  writeJson(join(s.home, "shared.json"), SHARED);
  writeJson(join(s.home, "spaces-agents-projects.json"), ["/p/one"]);
  writeJson(join(s.home, "data", "mod-manager", "catalog.json"), { url: "file:///catalogs/mine.json" });
}

test("owner-shaped home, --adopt: folders, layouts, keys and paths move to the am-* names; a second run does nothing", (t) => {
  const s = scratch(t);
  ownerHome(s);
  const pocket = treeSum(join(s.mods, "pocket-link"));
  const shared = read(join(s.home, "shared.json"));
  const unreadable = read(join(s.home, "layouts", "scratch.json"));
  const pack = amPack(s.root, "0.3.0");

  const r = s.cli("install", "--from", pack, "--version", "0.3.0", "--adopt", "--setup");
  assert.equal(r.code, 0, r.log);
  // Folders: the record's spaces-agents became am-sidebar with its state; the person's were adopted.
  assert.deepEqual(readdirSync(s.mods).sort(), ["am-footer", "am-markdown", "am-mods", "am-sidebar", "pocket-link"]);
  assert.equal(read(join(s.mods, "am-sidebar", ".state", "bots.txt")), "kept\n");
  assert.equal(read(join(s.mods, "am-footer", ".state", "rail.txt")), "rail\n");
  assert.ok(existsSync(join(s.state, ".prev", "spaces-agents", ".state", "bots.txt")), "the replaced pack is kept in .prev");
  for (const m of ["sidebar-chrome", "md-menu", "mod-manager", "markdown-browser", "space-icon"]) {
    assert.ok(existsSync(join(s.state, "backup", `${m}-${today()}`, "main.js")), `${m} adopted into backup/`);
  }
  const record = parseMarker(read(join(s.state, "installed-by-install.sh")));
  assert.deepEqual(record.mods, ["am-footer", "am-markdown", "am-mods", "am-sidebar"]);
  assert.deepEqual(record.migrated, [`backup/layouts-${today()}`]);
  // Keys: Cmd+V and the rest name am-sidebar; the markdown-browser section is am-markdown's.
  const keys = readJson(join(s.home, "keys.json"));
  assert.equal(keys.global["cmd-v"], "terminal.paste");
  assert.equal(keys.global["ctrl-v"], "terminal.paste_image");
  assert.equal(keys.global["cmd-w"], "am-sidebar.close_pane");
  assert.equal(keys.global["cmd-shift-m"], "mod.open:am-mods");
  assert.equal(keys.global["cmd-shift-p"], "mod.open:pocket-link");
  assert.equal(keys.global["cmd-shift-a"], "mod.open:machine-add");
  assert.deepEqual(keys["mod:am-markdown"], { "cmd-o": "am-markdown.open" });
  assert.equal(keys["mod:markdown-browser"], undefined);
  // Layouts: main-agents names am-sidebar, am-footer and am-markdown, and its backup is the original.
  const backup = join(s.state, "backup", `layouts-${today()}`);
  const layout = readJson(join(s.home, "layouts", "main-agents.json"));
  assert.equal(layout.terminal_menu, "am-markdown");
  assert.deepEqual(layout.children[0].children.map((c) => c.content.mod), ["am-footer", "am-sidebar", "pocket-link"]);
  assert.deepEqual(readJson(join(backup, "layouts", "main-agents.json")), MAIN_AGENTS);
  assert.deepEqual(readJson(join(backup, "keys.json")), KEYS);
  assert.ok(existsSync(join(backup, "journal.json")));
  assert.equal(read(join(s.home, "layouts", "scratch.json")), unreadable, "an unreadable layout is left as it is");
  assert.match(r.log, /scratch\.json \(not a layout this migration recognises/);
  // Paths are copied; the person's catalog URL stays theirs; shared.json and Pocket Link are untouched.
  assert.deepEqual(readJson(join(s.home, "am-sidebar-projects.json")), ["/p/one"]);
  assert.ok(existsSync(join(s.home, "spaces-agents-projects.json")));
  assert.deepEqual(readJson(join(s.home, "data", "am-mods", "catalog.json")), { url: "file:///catalogs/mine.json" });
  assert.deepEqual(readJson(join(s.home, "data", "mod-manager", "catalog.json")), { url: "file:///catalogs/mine.json" });
  assert.match(r.log, /kept your mod manager catalog \(file:\/\/\/catalogs\/mine\.json\)/);
  assert.equal(read(join(s.home, "shared.json")), shared);
  assert.match(r.log, /shared keys move to am\.\* when their mod next loads: spaces-agents\.icons, space\.colors, sidebar\.collapsed/);
  assert.equal(treeSum(join(s.mods, "pocket-link")), pocket);

  // The second run: nothing to do, nothing written.
  const before = { keys: read(join(s.home, "keys.json")), layout: read(join(s.home, "layouts", "main-agents.json")) };
  assert.equal(pending(plan(s.home)), false);
  const again = s.cli("install", "--from", pack, "--version", "0.3.0", "--setup");
  assert.equal(again.code, 0, again.log);
  assert.deepEqual(again.out.installed.migration.done, []);
  assert.match(again.log, /rename migration: nothing to migrate/);
  assert.doesNotMatch(again.log, /shared keys move|^left: /m);
  assert.equal(again.out.installed.migration.journal, null);
  assert.deepEqual(readdirSync(join(s.state, "backup")).filter((n) => n.startsWith("layouts-")), [`layouts-${today()}`]);
  assert.deepEqual({ keys: read(join(s.home, "keys.json")), layout: read(join(s.home, "layouts", "main-agents.json")) }, before);
  assert.equal(treeSum(join(s.mods, "pocket-link")), pocket);
});

test("migrate, then rollback: v0.2.0's folders, Cmd+V and main-agents come back; edits made since are kept", (t) => {
  const s = scratch(t);
  ownerHome(s);
  const pocket = treeSum(join(s.mods, "pocket-link"));
  const pack = amPack(s.root, "0.3.0");
  assert.equal(s.cli("install", "--from", pack, "--version", "0.3.0", "--adopt", "--setup").code, 0);
  // Made under v0.3.0: a new binding to am-sidebar, a new state file, and a layout block for a mod
  // of the person's own, in neither pack (a block naming a mod the rollback takes away refuses it, #488).
  const keys = readJson(join(s.home, "keys.json"));
  keys.global["cmd-j"] = "am-sidebar.paste";
  writeJson(join(s.home, "keys.json"), keys);
  write(join(s.mods, "am-sidebar", ".state", "later.txt"), "later\n");
  const layout = readJson(join(s.home, "layouts", "main-agents.json"));
  modFolder(join(s.mods, "my-panel"));
  layout.children.unshift({ id: "extra", type: "block", content: { mod: "my-panel" } });
  writeJson(join(s.home, "layouts", "main-agents.json"), layout);

  const r = s.cli("rollback");
  assert.equal(r.code, 0, r.log);
  // The folders: spaces-agents with its state (and what was written since); the adopted ones back.
  assert.deepEqual(readdirSync(s.mods).sort(), ["markdown-browser", "md-menu", "mod-manager", "my-panel", "pocket-link", "sidebar-chrome", "space-icon", "spaces-agents"]);
  assert.equal(read(join(s.mods, "spaces-agents", ".state", "later.txt")), "later\n");
  assert.equal(read(join(s.mods, "spaces-agents", "VERSION")), "0.2.0\n");
  assert.equal(read(join(s.mods, "sidebar-chrome", ".state", "rail.txt")), "rail\n");
  assert.ok(existsSync(join(s.state, ".prev", "am-sidebar")), "the am-* set is kept for a roll forward");
  const record = parseMarker(read(join(s.state, "installed-by-install.sh")));
  assert.deepEqual(record.mods, ["spaces-agents"]);
  assert.deepEqual([record.adopted, record.migrated], [[], []]);
  // The journal's edits are undone; the binding and the block added since stay as the person made them.
  const back = readJson(join(s.home, "keys.json"));
  assert.deepEqual({ ...back.global }, { ...KEYS.global, "cmd-j": "am-sidebar.paste" });
  assert.deepEqual(back["mod:markdown-browser"], KEYS["mod:markdown-browser"]);
  assert.equal(back["mod:am-markdown"], undefined);
  const restored = readJson(join(s.home, "layouts", "main-agents.json"));
  assert.equal(restored.terminal_menu, "md-menu");
  assert.equal(restored.children[0].content.mod, "my-panel", "a block added since is the person's");
  assert.deepEqual(restored.children[1].children.map((c) => c.content.mod), ["sidebar-chrome", "spaces-agents", "pocket-link"]);
  assert.ok(existsSync(join(s.state, "backup", `layouts-${today()}`, "journal.reverted.json")));
  assert.equal(treeSum(join(s.mods, "pocket-link")), pocket);
});

test("#488: a block added since naming a mod the rollback takes away refuses it, in a layout the migration edited too", (t) => {
  const s = scratch(t);
  ownerHome(s);
  assert.equal(s.cli("install", "--from", amPack(s.root, "0.3.0"), "--version", "0.3.0", "--adopt", "--setup").code, 0);
  const file = join(s.home, "layouts", "main-agents.json");
  const layout = readJson(file);
  layout.children.unshift({ id: "extra", type: "block", content: { mod: "am-sidebar" } });
  writeJson(file, layout);
  const before = { layout: read(file), mods: readdirSync(s.mods).sort(), record: read(join(s.state, "installed-by-install.sh")) };
  const r = s.cli("rollback");
  assert.notEqual(r.code, 0, r.log);
  assert.match(r.out?.error ?? "", /^nothing rolled back: am-sidebar would leave mods\/, but the main-agents layout still names it/);
  assert.deepEqual({ layout: read(file), mods: readdirSync(s.mods).sort(), record: read(join(s.state, "installed-by-install.sh")) }, before);
});

test("v0.2.0 home without --adopt: the person's mods and every reference to them stay; only the record's move", (t) => {
  const s = scratch(t);
  ownerHome(s);
  const pocket = treeSum(join(s.mods, "pocket-link"));
  const kept = ["sidebar-chrome", "md-menu", "mod-manager", "markdown-browser", "space-icon"];
  const sums = kept.map((m) => treeSum(join(s.mods, m)));
  const r = s.cli("install", "--from", amPack(s.root, "0.3.0"), "--version", "0.3.0", "--setup");
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(readdirSync(s.mods).sort(),
    ["am-footer", "am-markdown", "am-mods", "am-sidebar", "markdown-browser", "md-menu", "mod-manager", "pocket-link", "sidebar-chrome", "space-icon"]);
  const keys = readJson(join(s.home, "keys.json"));
  assert.equal(keys.global["cmd-v"], "terminal.paste", "spaces-agents was the record's");
  assert.equal(keys.global["cmd-shift-m"], "mod.open:mod-manager", "an unadopted mod-manager keeps its binding");
  assert.deepEqual(keys["mod:markdown-browser"], KEYS["mod:markdown-browser"]);
  const layout = readJson(join(s.home, "layouts", "main-agents.json"));
  assert.deepEqual(layout.children[0].children.map((c) => c.content.mod), ["sidebar-chrome", "am-sidebar", "pocket-link"]);
  assert.equal(layout.terminal_menu, "md-menu");
  assert.match(r.log, /left: .*keys\.json: mod\.open:mod-manager \(mods\/mod-manager is not the pack's \(--adopt takes it\)\)/);
  assert.match(r.log, /left alone: mods\/sidebar-chrome/);
  assert.equal(existsSync(join(s.home, "data", "am-mods")), false, "data/ follows am-mods only when mod-manager was the pack's");
  assert.match(r.log, /left alone: mods\/space-icon \(not installed by automagik-herdr; the pack's sidebar or Markdown mod/);
  assert.equal(treeSum(join(s.mods, "pocket-link")), pocket);
  assert.deepEqual(kept.map((m) => treeSum(join(s.mods, m))), sums, "every folder the person kept is byte-identical");
});

test("a home already on am-sidebar gets Herdr's paste back, unless the am-sidebar is the person's own", (t) => {
  const s = scratch(t);
  modFolder(join(s.mods, "am-sidebar"));
  const bound = { terminal: { "cmd-v": "am-sidebar.paste", "ctrl-v": "am-sidebar.paste_image", "cmd-w": "am-sidebar.close_pane" } };
  writeJson(join(s.home, "keys.json"), bound);
  write(join(s.state, "installed-by-install.sh"), "version=0.3.0\nmods=am-markdown\nbefore=none\n");
  assert.deepEqual(plan(s.home).keys, [], "not in the record: the person's own, its commands stay");
  write(join(s.state, "installed-by-install.sh"), "version=0.3.0\nmods=am-sidebar\nbefore=none\n");
  apply(plan(s.home), { backupDir: join(s.state, "backup", "layouts-x") });
  assert.deepEqual(readJson(join(s.home, "keys.json")), { terminal: { "cmd-v": "terminal.paste", "ctrl-v": "terminal.paste_image", "cmd-w": "am-sidebar.close_pane" } });
  assert.deepEqual(plan(s.home).keys, [], "nothing left to move");
});

test("apply journals before it writes; revert undoes only what still holds the migration's value, once", (t) => {
  const s = scratch(t);
  modFolder(join(s.mods, "am-sidebar"));
  write(join(s.state, "installed-by-install.sh"), "version=0.3.0\nmods=am-sidebar\nbefore=none\n");
  writeJson(join(s.home, "keys.json"), { global: { "cmd-v": "spaces-agents.paste", "cmd-x": "spaces-agents.close_pane" } });
  const p = plan(s.home);
  assert.deepEqual(p.keys, [["global cmd-v: spaces-agents.paste", "global cmd-v: terminal.paste"], ["global cmd-x: spaces-agents.close_pane", "global cmd-x: am-sidebar.close_pane"]]);
  const backupDir = join(s.state, "backup", "layouts-x");
  const r = apply(p, { backupDir });
  assert.equal(r.journal, backupDir);
  writeJson(join(s.home, "keys.json"), { global: { "cmd-v": "terminal.paste", "cmd-x": "pane.close" } });
  const back = revert(backupDir);
  assert.deepEqual(back.restored, [join(s.home, "keys.json")]);
  assert.deepEqual(readJson(join(s.home, "keys.json")), { global: { "cmd-v": "spaces-agents.paste", "cmd-x": "pane.close" } });
  assert.match(back.skipped[0].reason, /no longer am-sidebar\.close_pane/);
  assert.deepEqual(revert(backupDir), { restored: [], skipped: [], remaining: 0 }, "a reverted journal is not applied twice");
});

test("before the folder rename (this release's old-named pack), markdown-browser.open already reaches md-menu", (t) => {
  const s = scratch(t);
  for (const m of ["spaces-agents", "md-menu"]) modFolder(join(s.mods, m));
  write(join(s.state, "installed-by-install.sh"), "version=0.3.0\nmods=md-menu,spaces-agents\nbefore=none\n");
  writeJson(join(s.home, "keys.json"), KEYS);
  writeJson(join(s.home, "layouts", "main-agents.json"), MAIN_AGENTS);
  const p = plan(s.home);
  assert.equal(p.layouts.length, 0);
  assert.deepEqual(p.keys, [["mod:markdown-browser cmd-o: markdown-browser.open", "mod:md-menu cmd-o: md-menu.open"]]);
  assert.deepEqual(p.left.filter((l) => !/mod-manager|sidebar-chrome/.test(l.item)), [], "the pack's own old-named folders are not reported");
});

test("space-icon and markdown-browser the record lists leave with the kept set, never deleted; a person's own stays", (t) => {
  const s = scratch(t);
  modFolder(join(s.mods, "spaces-agents"), { VERSION: "0.3.0\n" });
  modFolder(join(s.mods, "space-icon"), { ".state/icons.txt": "icons\n" });
  modFolder(join(s.mods, "markdown-browser"));
  write(join(s.state, "installed-by-install.sh"), "version=0.3.0\nmods=markdown-browser,space-icon,spaces-agents\nbefore=none\n");
  const r = s.cli("install", "--from", amPack(s.root, "0.3.1"), "--version", "0.3.1");
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(r.out.installed.retired.sort(), ["markdown-browser", "space-icon", "spaces-agents"]);
  assert.deepEqual(r.out.installed.renamed, [["spaces-agents", "am-sidebar"]]);
  assert.equal(read(join(s.state, ".prev", "space-icon", ".state", "icons.txt")), "icons\n");
  assert.ok(existsSync(join(s.state, ".prev", "markdown-browser", "main.js")));
  assert.equal(existsSync(join(s.mods, "space-icon")), false);

  // Not the record's: left without --adopt, reported.
  const o = scratch(t);
  modFolder(join(o.mods, "spaces-agents"));
  modFolder(join(o.mods, "space-icon"));
  write(join(o.state, "installed-by-install.sh"), "version=0.3.0\nmods=spaces-agents\nbefore=none\n");
  const left = o.cli("install", "--from", amPack(o.root, "0.3.1"), "--version", "0.3.1");
  assert.equal(left.code, 0, left.log);
  assert.deepEqual(left.out.installed.left, ["space-icon"]);
  assert.ok(existsSync(join(o.mods, "space-icon", "main.js")));
});

test("a rollback between two am-* releases reverts nothing and writes no new backup", (t) => {
  const s = scratch(t);
  ownerHome(s);
  assert.equal(s.cli("install", "--from", amPack(s.root, "0.3.0"), "--version", "0.3.0", "--adopt", "--setup").code, 0);
  assert.equal(s.cli("install", "--from", amPack(s.root, "0.3.1"), "--version", "0.3.1", "--setup").code, 0);
  const keys = read(join(s.home, "keys.json"));
  const r = s.cli("rollback");
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(r.out.reverted, []);
  assert.equal(read(join(s.home, "keys.json")), keys);
  assert.deepEqual(parseMarker(read(join(s.state, "installed-by-install.sh"))).migrated, [`backup/layouts-${today()}`]);
  assert.deepEqual(readdirSync(join(s.state, "backup")).filter((n) => n.startsWith("layouts-")), [`layouts-${today()}`]);
  assert.equal(read(join(s.mods, "am-sidebar", "release.txt")), "0.3.0\n");
  assert.equal(existsSync(join(s.mods, "space-icon")), false, "am-sidebar is still in the set: space-icon stays in backup/");
  assert.equal(existsSync(join(s.mods, "markdown-browser")), false);
  const adopted = parseMarker(read(join(s.state, "installed-by-install.sh"))).adopted.map((a) => a.mod).sort();
  assert.deepEqual(adopted, ["markdown-browser", "md-menu", "mod-manager", "sidebar-chrome", "space-icon"]);
});

test("rollback from am-* to a v0.2-shaped 0.3.0: both absorbed mods come back and their bindings work", (t) => {
  const s = scratch(t);
  ownerHome(s, "0.3.0");
  writeJson(join(s.home, "layouts", "icons.json"), { id: "r", children: [{ id: "icons", content: { mod: "space-icon" } }] });
  assert.equal(s.cli("install", "--from", amPack(s.root, "0.4.0"), "--version", "0.4.0", "--adopt", "--setup").code, 0);
  const r = s.cli("rollback");
  assert.equal(r.code, 0, r.log);
  for (const m of ["space-icon", "markdown-browser", "md-menu", "sidebar-chrome", "mod-manager"]) assert.ok(existsSync(join(s.mods, m, "main.js")), m);
  const keys = readJson(join(s.home, "keys.json"));
  assert.deepEqual(keys["mod:markdown-browser"], KEYS["mod:markdown-browser"]);
  assert.equal(keys.global["cmd-v"], "spaces-agents.paste");
  assert.equal(readJson(join(s.home, "layouts", "icons.json")).children[0].content.mod, "space-icon");
  const record = parseMarker(read(join(s.state, "installed-by-install.sh")));
  assert.deepEqual([record.version, record.adopted, record.migrated], ["0.3.0", [], []]);
});

// ---- hardening (security review of #31) ----

/** A home where spaces-agents became am-sidebar: the record lists am-sidebar, spaces-agents is gone. */
function renamedHome(s) {
  modFolder(join(s.mods, "am-sidebar"));
  write(join(s.state, "installed-by-install.sh"), "version=0.3.0\nmods=am-sidebar\nbefore=none\n");
}
const LAYOUT = { id: "r", type: "row", children: [{ id: "s", type: "block", content: { mod: "spaces-agents" } }] };

test("names inherited from Object.prototype are never taken for renames", (t) => {
  const s = scratch(t);
  write(join(s.state, "installed-by-install.sh"), "version=0.3.0\nmods=\nbefore=none\n");
  const layout = { id: "root", terminal_menu: "toString", children: [{ id: "a", content: { mod: "constructor" } }, { id: "b", content: { mod: "__proto__" } }] };
  const keys = { global: { "cmd-1": "toString.run", "cmd-2": "mod.open:constructor", "cmd-3": "hasOwnProperty.x" }, "mod:valueOf": { x: "y" } };
  writeJson(join(s.home, "layouts", "p.json"), layout);
  writeJson(join(s.home, "keys.json"), keys);
  const p = plan(s.home);
  assert.equal(pending(p), false);
  assert.deepEqual(p.left, []);
  const active = { "spaces-agents": "am-sidebar" };
  assert.equal(renameAction("constructor.run", active), null);
  assert.equal(renameAction("mod.open:__proto__", active), null);
  assert.deepEqual(rewriteLayout(layout, active).edits, []);
  assert.deepEqual(rewriteKeys(keys, active).edits, []);
  assert.deepEqual(activeRenames(new Set(["toString"]), () => false).active, {});
});

test("a rewrite that fails part-way is already in the record; a rollback reverts what was written", { skip: process.getuid?.() === 0 }, (t) => {
  const s = scratch(t);
  renamedHome(s);
  writeJson(join(s.home, "layouts", "f.json"), LAYOUT);
  writeJson(join(s.home, "keys.json"), { global: { "cmd-v": "spaces-agents.paste" } });
  chmodSync(s.home, 0o555); // keys.json can't be replaced; layouts/ still can
  const warnings = [];
  let r;
  try { r = migrateRefs({ modsDir: s.mods, warnings }); } finally { chmodSync(s.home, 0o755); }
  assert.deepEqual(warnings, []);
  assert.equal(readJson(join(s.home, "layouts", "f.json")).children[0].content.mod, "am-sidebar");
  assert.deepEqual(readJson(join(s.home, "keys.json")), { global: { "cmd-v": "spaces-agents.paste" } });
  assert.match(r.skipped.find((x) => x.item.endsWith("keys.json")).reason, /not rewritten/);
  assert.deepEqual(parseMarker(read(join(s.state, "installed-by-install.sh"))).migrated, [`backup/layouts-${today()}`]);
  assert.deepEqual(revertRefs({ modsDir: s.mods }).restored, [], "am-sidebar is still installed: its edits stay");
  assert.deepEqual(revertRefs({ modsDir: s.mods, left: (m) => m === "am-sidebar" }).restored, [join(s.home, "layouts", "f.json")]);
  assert.deepEqual(readJson(join(s.home, "layouts", "f.json")), LAYOUT);
  assert.deepEqual(parseMarker(read(join(s.state, "installed-by-install.sh"))).migrated, [], "a fully reverted journal leaves the record");
  // If the journal can't be recorded, nothing is rewritten.
  writeJson(join(s.home, "layouts", "g.json"), LAYOUT);
  assert.throws(() => apply(plan(s.home), { backupDir: join(s.state, "backup", "layouts-y"), onJournal: () => { throw new Error("no record"); } }), /no record/);
  assert.deepEqual(readJson(join(s.home, "layouts", "g.json")), LAYOUT);
});

test("revert writes only this home's layouts and keys.json, and reads no journal through a link", (t) => {
  const s = scratch(t);
  renamedHome(s);
  const outside = join(s.root, "outside");
  writeJson(join(outside, "victim.json"), { terminal_menu: "am-sidebar" });
  const crafted = join(s.state, "backup", "layouts-crafted");
  writeJson(join(crafted, "journal.json"), { version: 1,
    layouts: [{ file: join(outside, "victim.json"), edits: [{ pointer: "/terminal_menu", id: null, field: "terminal_menu", before: "X", after: "am-sidebar" }] }],
    keys: { file: join(outside, "victim.json"), edits: [] } });
  const r = revert(crafted);
  assert.deepEqual(r.restored, []);
  assert.equal(r.skipped.length, 2);
  assert.deepEqual(readJson(join(outside, "victim.json")), { terminal_menu: "am-sidebar" });
  // A backup folder that is a link: its journal is never read.
  writeJson(join(outside, "j", "journal.json"), { version: 1, layouts: [{ file: join(s.home, "layouts", "v.json"), edits: [{ pointer: "/terminal_menu", field: "terminal_menu", before: "X", after: "Y" }] }] });
  writeJson(join(s.home, "layouts", "v.json"), { terminal_menu: "Y" });
  symlinkSync(join(outside, "j"), join(s.state, "backup", "layouts-link"));
  write(join(s.state, "installed-by-install.sh"), "version=0.3.0\nmods=am-sidebar\nbefore=none\nmigrated=backup/layouts-link\n");
  assert.deepEqual(revertRefs({ modsDir: s.mods }).restored, []);
  assert.deepEqual(readJson(join(s.home, "layouts", "v.json")), { terminal_menu: "Y" });
  assert.ok(existsSync(join(outside, "j", "journal.json")), "not marked reverted either");
});

test("links are the person's: a linked layout, layouts/ or keys.json is reported, never replaced; no fixed temp name", (t) => {
  const s = scratch(t);
  renamedHome(s);
  const outside = join(s.root, "dotfiles");
  writeJson(join(outside, "b.json"), LAYOUT);
  writeJson(join(outside, "keys.json"), { global: { "cmd-v": "spaces-agents.paste" } });
  writeJson(join(s.home, "layouts", "a.json"), LAYOUT);
  write(join(outside, "target.txt"), "target\n");
  symlinkSync(join(outside, "target.txt"), join(s.home, "layouts", "a.json.am-tmp"));
  symlinkSync(join(outside, "b.json"), join(s.home, "layouts", "b.json"));
  symlinkSync(join(outside, "keys.json"), join(s.home, "keys.json"));
  const before = { b: read(join(outside, "b.json")), keys: read(join(outside, "keys.json")) };
  const r = migrateRefs({ modsDir: s.mods });
  assert.deepEqual(r.done.length, 1, "a.json only");
  assert.equal(read(join(outside, "target.txt")), "target\n");
  assert.ok(lstatSync(join(s.home, "layouts", "b.json")).isSymbolicLink());
  assert.ok(lstatSync(join(s.home, "keys.json")).isSymbolicLink());
  assert.deepEqual({ b: read(join(outside, "b.json")), keys: read(join(outside, "keys.json")) }, before);
  assert.equal(r.skipped.filter((x) => /a link/.test(x.reason)).length, 2);
  // layouts/ itself a link: nothing in it is read or written.
  const o = scratch(t);
  renamedHome(o);
  writeJson(join(o.root, "elsewhere", "c.json"), LAYOUT);
  symlinkSync(join(o.root, "elsewhere"), join(o.home, "layouts"));
  assert.equal(pending(plan(o.home)), false);
  assert.deepEqual(readJson(join(o.root, "elsewhere", "c.json")), LAYOUT);
});

test("a layout too deep to read is reported, and the others still migrate", (t) => {
  const s = scratch(t);
  renamedHome(s);
  const n = 20000;
  write(join(s.home, "layouts", "deep.json"), '{"children":['.repeat(n) + '{"content":{"mod":"spaces-agents"}}' + "]}".repeat(n));
  writeJson(join(s.home, "layouts", "ok.json"), LAYOUT);
  const warnings = [];
  const r = migrateRefs({ modsDir: s.mods, warnings });
  assert.deepEqual(warnings, []);
  assert.equal(readJson(join(s.home, "layouts", "ok.json")).children[0].content.mod, "am-sidebar");
  assert.ok(r.skipped.some((x) => x.item.endsWith("deep.json")));
});

test("the mod manager catalog: a pack URL in either folder is brought up to date; the person's is kept", (t) => {
  const s = scratch(t);
  const amMods = join(s.home, "data", "am-mods", "catalog.json"), old = join(s.home, "data", "mod-manager", "catalog.json");
  const tgzDir = join(s.root, "empty");
  mkdirSync(tgzDir);
  const setup = () => { const lines = []; setupHome({ modsDir: s.mods, tgzDir, record: { mods: [] }, log: (l) => lines.push(l) }); return lines.join("\n"); };
  writeJson(amMods, { url: CATALOG_URL.replace("/dev/", "/main/") }); // copied by the migration from an early pack's
  writeJson(old, { url: "file:///catalogs/mine.json" });
  const log = setup();
  assert.deepEqual(readJson(amMods), { url: CATALOG_URL }, "the copy core.js reads first does not shadow the pack's URL");
  assert.deepEqual(readJson(old), { url: "file:///catalogs/mine.json" });
  assert.match(log, /kept your mod manager catalog \(file:\/\/\/catalogs\/mine\.json\)/);
  writeJson(amMods, { url: "https://example.test/index.json" });
  setup();
  assert.deepEqual(readJson(amMods), { url: "https://example.test/index.json" }, "an override in the folder core.js reads first is kept");
  rmSync(join(s.home, "data"), { recursive: true });
  setup();
  assert.deepEqual(readJson(amMods), { url: CATALOG_URL }, "with neither, the pack's goes in the folder of the renamed mod");
  assert.equal(existsSync(old), false, "and never in the old one");
});

test("the mod manager catalog: a local path whose file is gone is noted, never rewritten", (t) => {
  const s = scratch(t);
  const amMods = join(s.home, "data", "am-mods", "catalog.json"), old = join(s.home, "data", "mod-manager", "catalog.json");
  const tgzDir = join(s.root, "empty");
  mkdirSync(tgzDir);
  const setup = () => { const lines = []; setupHome({ modsDir: s.mods, tgzDir, record: { mods: [] }, log: (l) => lines.push(l) }); return lines.join("\n"); };
  const gone = join(s.root, "pack-on-dev", "catalog", "index.json");
  const missing = `your mod manager catalog ${gone} is missing; the mod manager uses the published index until it is back`;
  writeJson(amMods, { url: gone });
  let before = read(amMods);
  let log = setup();
  assert.equal(read(amMods), before, "the person's catalog.json is left byte for byte");
  assert.ok(log.includes(missing), log);
  assert.doesNotMatch(log, /kept your mod manager catalog/);
  assert.equal(existsSync(old), false, "nothing else under data/ is written");
  // In the old folder: left there too, and so is data/am-mods/.
  writeJson(amMods, { url: "https://example.test/index.json" });
  writeJson(old, { url: gone });
  const beforeAmMods = read(amMods);
  before = read(old);
  log = setup();
  assert.equal(read(old), before);
  assert.equal(read(amMods), beforeAmMods);
  assert.ok(log.includes(missing), log);
  // When the path is back, it is the person's catalog again.
  mkdirSync(dirname(gone), { recursive: true });
  writeFileSync(gone, "{}");
  writeJson(amMods, { url: gone });
  before = read(amMods);
  log = setup();
  assert.equal(read(amMods), before);
  assert.ok(log.includes(`kept your mod manager catalog (${gone})`), log);
});

test("the mod manager catalog: a symlinked catalog.json whose url is dead is never written", (t) => {
  const s = scratch(t);
  const amMods = join(s.home, "data", "am-mods", "catalog.json");
  const tgzDir = join(s.root, "empty");
  mkdirSync(tgzDir);
  const target = join(s.root, "elsewhere", "catalog.json");
  writeJson(target, { url: join(s.root, "gone", "index.json") });
  mkdirSync(dirname(amMods), { recursive: true });
  symlinkSync(target, amMods);
  const before = read(target);
  setupHome({ modsDir: s.mods, tgzDir, record: { mods: [] }, log: () => {} });
  assert.ok(lstatSync(amMods).isSymbolicLink(), "the link stays a link");
  assert.equal(readlinkSync(amMods), target);
  assert.equal(read(target), before, "its target is left byte for byte");
});

test("the mod manager reads the person's catalog URL wherever it is; a copy holding the pack's never shadows it", async (t) => {
  const s = scratch(t);
  const io = { readText: async (path) => read(path) };
  writeJson(join(s.home, "data", "mod-manager", "catalog.json"), { url: CATALOG_URL });
  writeJson(join(s.home, "data", "am-mods", "catalog.json"), { url: CATALOG_URL }); // the migration's copy
  assert.equal(await catalogUrl(io, s.home), CATALOG_URL);
  writeJson(join(s.home, "data", "mod-manager", "catalog.json"), { url: "file:///catalogs/later.json" }); // changed after migrating
  assert.equal(await catalogUrl(io, s.home), "file:///catalogs/later.json");
  writeJson(join(s.home, "data", "am-mods", "catalog.json"), { url: "file:///catalogs/new.json" });
  assert.equal(await catalogUrl(io, s.home), "file:///catalogs/new.json", "no way to compare: data/am-mods first");
  // Both the person's: the one changed last wins.
  const sh = { ...io, exec: async (cmd, args) => ({ code: spawnSync(cmd, args).status }) };
  const at = (f, secs) => utimesSync(join(s.home, "data", f, "catalog.json"), secs, secs);
  at("am-mods", 1_000_000); at("mod-manager", 2_000_000);
  assert.equal(await catalogUrl(sh, s.home), "file:///catalogs/later.json");
  at("am-mods", 3_000_000);
  assert.equal(await catalogUrl(sh, s.home), "file:///catalogs/new.json");
});

/** An old-named pack (this release's names): spaces-agents carries VERSION, release.js and the updater. */
function oldPack(root, version, mods = ["md-menu", "spaces-agents"]) {
  const tree = join(root, `old-pack-${version}`);
  for (const m of mods) modFolder(join(tree, m), { "release.txt": `${version}\n` });
  write(join(tree, "spaces-agents", "VERSION"), `${version}\n`);
  write(join(tree, "spaces-agents", "release.js"), `export const PACK_MODS = ${JSON.stringify(mods)};\n`);
  write(join(tree, "spaces-agents", "update.mjs"), "// the pack's updater\n");
  const out = join(root, `automagik-herdr-pack-old-${version}.tgz`);
  execFileSync("tar", ["-czf", out, "-C", tree, ...readdirSync(tree)], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return out;
}
const MD_KEYS = { "mod:markdown-browser": { "cmd-o": "markdown-browser.open" }, global: { "cmd-v": "spaces-agents.paste" } };
/** v0.2.2: spaces-agents by the installer (v1 record), md-menu by hand, a markdown-browser binding. */
function v022Home(s) {
  modFolder(join(s.mods, "spaces-agents"), { VERSION: "0.2.2\n" });
  modFolder(join(s.mods, "md-menu"), { "mine.txt": "mine\n" });
  write(join(s.state, "installed-by-install.sh"), "version=0.2.2\nlayout=added\nbefore=none\n");
  writeJson(join(s.home, "keys.json"), MD_KEYS);
}

test("v0.2.2 → this release with --adopt → rollback: the md-menu edit is reverted, the hand-installed md-menu returns", (t) => {
  const s = scratch(t);
  v022Home(s);
  const r = s.cli("install", "--from", oldPack(s.root, "0.3.0"), "--version", "0.3.0", "--adopt", "--setup");
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(readJson(join(s.home, "keys.json"))["mod:md-menu"], { "cmd-o": "md-menu.open" });
  assert.deepEqual(parseMarker(read(join(s.state, "installed-by-install.sh"))).migrated, [`backup/layouts-${today()}`]);
  const back = s.cli("rollback");
  assert.equal(back.code, 0, back.log);
  const keys = readJson(join(s.home, "keys.json"));
  assert.deepEqual(keys["mod:markdown-browser"], MD_KEYS["mod:markdown-browser"]);
  assert.equal(keys["mod:md-menu"], undefined);
  assert.equal(read(join(s.mods, "md-menu", "mine.txt")), "mine\n", "the person's md-menu is back from backup/");
  assert.equal(read(join(s.mods, "spaces-agents", "VERSION")), "0.2.2\n");
  const record = parseMarker(read(join(s.state, "installed-by-install.sh")));
  assert.deepEqual([record.mods, record.adopted, record.migrated], [["spaces-agents"], [], []]);
});

test("0.3.1 → rollback to 0.3.0: md-menu stays installed, so its edit stays, and the record keeps the journal", (t) => {
  const s = scratch(t);
  v022Home(s);
  assert.equal(s.cli("install", "--from", oldPack(s.root, "0.3.0"), "--version", "0.3.0", "--adopt", "--setup").code, 0);
  assert.equal(s.cli("install", "--from", oldPack(s.root, "0.3.1"), "--version", "0.3.1", "--setup").code, 0);
  const keys = read(join(s.home, "keys.json"));
  const back = s.cli("rollback");
  assert.equal(back.code, 0, back.log);
  assert.equal(read(join(s.home, "keys.json")), keys);
  assert.equal(read(join(s.mods, "md-menu", "release.txt")), "0.3.0\n");
  const record = parseMarker(read(join(s.state, "installed-by-install.sh")));
  assert.deepEqual(record.migrated, [`backup/layouts-${today()}`]);
  assert.equal(record.adopted.length, 1, "the person's md-menu stays in backup/");
  assert.ok(existsSync(join(s.state, "backup", `layouts-${today()}`, "journal.json")));
});

test("a layout block of an absorbed mod is reported as removable", (t) => {
  const s = scratch(t);
  renamedHome(s);
  writeJson(join(s.home, "layouts", "icons.json"), { id: "r", children: [{ id: "icons", content: { mod: "space-icon" } }, LAYOUT.children[0]] });
  const r = migrateRefs({ modsDir: s.mods });
  assert.ok(r.skipped.some((x) => /icons\.json: space-icon$/.test(x.item) && /space-icon is part of am-sidebar now, so this shows nothing: you can remove it/.test(x.reason)));
});

test("#387: workspace-status becomes am-status only in a layout showing the pack, placed once, while am-status is on", (t) => {
  const s = scratch(t);
  for (const m of ["am-sidebar", "am-status"]) modFolder(join(s.mods, m));
  write(join(s.state, "installed-by-install.sh"), "version=1.0.0\nmods=am-sidebar,am-status\nlayout=kept\nbefore=none\n");
  const sidebar = { id: "spaces", type: "block", content: { mod: "am-sidebar" } };
  const herdr = (id = "status") => ({ id, type: "block", content: { mod: "workspace-status" } });
  const layouts = {
    "automagik.json": { id: "root", children: [herdr()] }, // the pack's own name: swapped even without the sidebar
    "one.json": { id: "root", children: [sidebar, herdr()] },
    "twice.json": { id: "root", children: [sidebar, herdr("a"), herdr("b")] }, // which one? left, and said why
    "plain.json": { id: "root", children: [herdr()] }, // plain Herdr's: left
    "both.json": { id: "root", children: [sidebar, herdr(), { id: "am", content: { mod: "am-status" } }] }, // already placed
    // A rename too: the file is written as JSON, so the swap line claims nothing about the rest.
    "renamed.json": { id: "root", children: [{ id: "old", content: { mod: "spaces-agents" } }, herdr()] },
  };
  for (const [name, layout] of Object.entries(layouts)) writeJson(join(s.home, "layouts", name), layout);
  writeJson(join(s.home, "keys.json"), { global: { "cmd-s": "workspace-status.toggle" } });
  const p = plan(s.home);
  assert.deepEqual(p.layouts.map((l) => l.file.split("/").at(-1)), ["automagik.json", "one.json", "renamed.json"]);
  assert.deepEqual(p.layouts[1].edits, [
    { pointer: "/children/1/content/mod", id: "status", field: "content.mod", before: "workspace-status", after: "am-status", dropIn: true },
  ]);
  assert.deepEqual(p.layouts.map((l) => l.inPlace), [true, true, false]);
  assert.equal(p.keysFile, null, "keys.json never follows a drop-in");
  assert.deepEqual(p.left, [], "nothing to report: workspace-status is Herdr's, not a renamed folder");
  assert.deepEqual(p.held.map((h) => h.item.split("/").at(-1)), ["twice.json"]);
  assert.match(p.held[0].reason, /^it places Herdr's workspace-status 2 times, so am-status \(the status bar .*\) was not swapped in/);
  // Switched off first, on the same files (mods-disabled/, not mods/): a layout naming it would show plain Herdr.
  rmSync(join(s.mods, "am-status"), { recursive: true });
  modFolder(join(s.home, "mods-disabled", "am-status"));
  const off = plan(s.home);
  assert.deepEqual(off.layouts.flatMap((l) => l.edits).filter((e) => e.dropIn), [], "no swap while am-status is off");
  assert.deepEqual(off.held, [], "nothing held either: the pack's mod is off by choice");
  // Then the planned rewrites (apply writes what plan read, whatever mods/ holds now).
  const r = apply(p, { backupDir: join(s.state, "backup", "layouts-t") });
  const said = (name) => r.done.filter((l) => l.includes(`/layouts/${name} `) || l.includes(`/layouts/${name}:`));
  assert.match(said("one.json")[0], /^swapped Herdr's workspace-status for am-status in .*: .*; nothing else in the file changed \(the original is in /);
  assert.equal(said("renamed.json").length, 2, "the rename's line and the swap's");
  assert.ok(said("renamed.json").every((l) => !/nothing else in the file changed/.test(l)), said("renamed.json").join("\n"));
});

// #432: an old folder update.mjs held for a layout it cannot move (the record lists both names)
// does not stop the rest from following the rename; a person's own old folder still does.
test("activeRenames: a held old folder beside its recorded am-* folder still renames; a person's own is kept", () => {
  const here = new Set(["am-sidebar", "auto-tabs", "am-tabs"]);
  const held = activeRenames(new Set(["am-sidebar", "auto-tabs", "am-tabs"]), (n) => here.has(n));
  assert.equal(held.active["auto-tabs"], "am-tabs");
  assert.ok(!held.kept.includes("auto-tabs"));
  const theirs = activeRenames(new Set(["am-sidebar", "am-tabs"]), (n) => here.has(n));
  assert.equal(theirs.active["auto-tabs"], undefined);
  assert.ok(theirs.kept.includes("auto-tabs"));
});

test("a layout the migration cannot move off a gone old folder is said on every run, never silent", (t) => {
  const s = scratch(t);
  renamedHome(s);
  const outside = join(s.root, "dotfiles");
  writeJson(join(outside, "mine.json"), LAYOUT);
  writeJson(join(s.home, "layouts", "odd.json"), { id: "r", children: { s: { content: { mod: "spaces-agents" } } } });
  symlinkSync(join(outside, "mine.json"), join(s.home, "layouts", "mine.json"));
  const p = plan(s.home);
  const held = p.held.map((h) => [h.item.split("/").at(-1), h.reason]);
  assert.deepEqual(held.map(([f]) => f), ["mine.json", "odd.json"]);
  assert.ok(held.every(([, why]) => /it names spaces-agents, which is gone, and this migration cannot move it to am-sidebar, so Herdr shows plain Herdr/.test(why)), held.join("\n"));
  const lines = [];
  migrateRefs({ modsDir: s.mods, log: (l) => lines.push(l) });
  assert.equal(lines.filter((l) => /cannot move it to am-sidebar/.test(l)).length, 2, lines.join("\n"));
  assert.deepEqual(readJson(join(outside, "mine.json")), LAYOUT, "a link's target is the person's");
});

test("an install says a layout stranded on a renamed folder already gone, with the install and in held-mods.json", (t) => {
  const s = scratch(t);
  renamedHome(s);
  const outside = join(s.root, "dotfiles");
  writeJson(join(outside, "mine.json"), LAYOUT);
  mkdirSync(join(s.home, "layouts"));
  symlinkSync(join(outside, "mine.json"), join(s.home, "layouts", "mine.json"));
  const r = s.cli("install", "--from", amPack(s.root, "0.3.1", ["am-sidebar"]), "--version", "0.3.1");
  assert.equal(r.code, 0, r.log);
  const gone = { mod: "spaces-agents", renamed: "am-sidebar", gone: true, layouts: ["mine"] };
  assert.deepEqual(r.out.installed.held, [gone]);
  assert.match(r.log, /mods\/spaces-agents is gone \(it is am-sidebar now\), but the mine layout still names it, and 0\.3\.1 cannot rewrite it/);
  const note = heldFrom(read(join(s.state, "held-mods.json")), "0.3.1");
  assert.deepEqual(note, [gone]);
  assert.match(landedNotice("0.3.1", "0.3.0", false, note).body, /mods\/spaces-agents is gone \(it is am-sidebar now\).*so Herdr shows plain Herdr instead of it/);
  assert.deepEqual(readJson(join(outside, "mine.json")), LAYOUT, "a link's target is the person's");
});
