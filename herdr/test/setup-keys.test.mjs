import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupHome } from "../mods/am-sidebar/update.mjs";
import { PACK_KEYS } from "../mods/am-sidebar/release.js";

function machine(t, { linkedMods = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "herdr-setup-keys-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const modsDir = join(home, "mods"), tgzDir = join(home, "archive"), path = join(home, "keys.json");
  mkdirSync(tgzDir);
  if (!linkedMods) mkdirSync(modsDir);
  const lines = [];
  return { home, modsDir, path, lines, setup: () => setupHome({ modsDir, tgzDir, record: { mods: [] }, log: (line) => lines.push(line) }) };
}

// A native key file that Herdr creates at first launch, with a personal shortcut too.
const native = () => ({
  global: { "ctrl-shift-t": "tab.new", "ctrl-alt-a": "space.next" },
  terminal: { "ctrl-shift-v": "terminal.paste", "shift-insert": "terminal.paste", "ctrl-shift-c": "terminal.copy" },
});

test("pack setup before Herdr's first launch leaves keys.json absent for native initialization", (t) => {
  const m = machine(t);
  assert.deepEqual(m.setup(), []);
  assert.equal(existsSync(m.path), false, "a pack-only keys file would suppress Herdr's native defaults");
  assert.deepEqual(m.setup(), []);
  assert.equal(existsSync(m.path), false, "a second pre-launch install must also leave initialization to Herdr");
  assert.match(m.lines.join("\n"), /Open Herdr.*rerun/);
});

test("after native initialization, rerunning setup merges pack shortcuts and preserves terminal and personal keys", (t) => {
  const m = machine(t), defaults = native();
  m.setup();
  writeFileSync(m.path, JSON.stringify(defaults), { flag: "wx" });
  m.setup();
  const keys = JSON.parse(readFileSync(m.path, "utf8"));
  assert.deepEqual(keys.terminal, defaults.terminal);
  for (const [key, action] of Object.entries(defaults.global)) assert.equal(keys.global[key], action);
  for (const [section, bindings] of Object.entries(PACK_KEYS)) {
    for (const [key, action] of Object.entries(bindings)) assert.equal(keys[section][key], action);
  }
  const before = readFileSync(m.path);
  m.setup();
  assert.deepEqual(readFileSync(m.path), before, "a rerun does not rewrite unchanged bindings");
});

test("existing personal rebindings stay intact, including a deliberately empty key map", (t) => {
  const m = machine(t), personal = native();
  for (const [section, bindings] of Object.entries(PACK_KEYS)) {
    for (const key of Object.keys(bindings)) (personal[section] ??= {})[key] = "my.action";
  }
  personal.terminal["ctrl-shift-v"] = "terminal";
  const text = JSON.stringify(personal);
  writeFileSync(m.path, text);
  m.setup();
  assert.equal(readFileSync(m.path, "utf8"), text);
  writeFileSync(m.path, "{}\n");
  m.setup();
  assert.deepEqual(JSON.parse(readFileSync(m.path, "utf8")), PACK_KEYS);
});

const tree = (dir) => readdirSync(dir, { recursive: true }).sort().map((p) => `${p}:${lstatSync(join(dir, p)).isFile() ? readFileSync(join(dir, p), "utf8") : ""}`);

test("keys rule through links: a linked mods/ moves nothing, keys.json merges by a rename; a linked keys.json stays theirs", (t) => {
  // A linked mods/: keys.json stays absent, then merges by a rename in the home.
  const m = machine(t, { linkedMods: true });
  const theirs = mkdtempSync(join(tmpdir(), "herdr-keys-theirs-"));
  t.after(() => rmSync(theirs, { recursive: true, force: true }));
  mkdirSync(join(theirs, "my-mod"));
  writeFileSync(join(theirs, "my-mod", "main.js"), "// mine\n");
  symlinkSync(theirs, m.modsDir);
  const before = tree(theirs);
  m.setup();
  assert.equal(existsSync(m.path), false, "before Herdr's first launch keys.json is left for Herdr");
  writeFileSync(m.path, JSON.stringify(native()), { flag: "wx" });
  const ino = statSync(m.path).ino;
  m.setup();
  assert.equal(lstatSync(m.path).isFile(), true);
  assert.notEqual(statSync(m.path).ino, ino, "replaced by a rename (layoutSafe change()), never written in place");
  const merged = JSON.parse(readFileSync(m.path, "utf8"));
  assert.deepEqual(merged.terminal, native().terminal);
  assert.equal(merged.global["ctrl-alt-a"], "space.next");
  for (const [section, entries] of Object.entries(PACK_KEYS)) for (const [key, action] of Object.entries(entries)) assert.equal(merged[section][key], action);
  assert.deepEqual(tree(theirs), before, "nothing written through the linked mods/");
  assert.deepEqual(readdirSync(m.home).filter((f) => f.includes(".am-tmp-")), [], "no temporary file left");

  // A linked keys.json (the person's dotfile): never written through, the link stays.
  const l = machine(t);
  const target = join(theirs, "keys.json"), text = JSON.stringify(native());
  writeFileSync(target, text);
  symlinkSync(target, l.path);
  l.setup();
  assert.equal(readFileSync(target, "utf8"), text, "the person's file keeps its bytes");
  assert.equal(lstatSync(l.path).isSymbolicLink(), true);
  assert.equal(readlinkSync(l.path), target);
  assert.match(l.lines.join("\n"), /keys\.json .* is a link, your own file: left as it is; add cmd-shift-m/);
});
