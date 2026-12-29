// What an update left behind, as every reader of the shared state says it: an install whose release
// did not load (put back, or not), or that herdr-app could not judge. update.mjs's note on disk says
// so whenever it is written and whoever ran the update; the checks after it must not lose it, and the
// update step, the menu row, the footer's dot and the status bar must agree. The real updater over a
// fake clock, files and update.mjs. Under sidebar-tree.mjs's stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { keys, pointerBytes, signatureOf } from "./pointer.mjs";
import "./sidebar-tree.mjs";

const stubs = { herdr: "./footer-herdr.mjs", "gpui-base": "./gpui-stub.mjs", "gpui-kit": "./gpui-stub.mjs" };
registerHooks({ resolve: (s, c, next) => (stubs[s] && c.parentURL?.includes("/mods/am-footer/")
  ? { url: new URL(stubs[s], import.meta.url).href, shortCircuit: true } : next(s, c)) });
const { Updater } = await import("../mods/am-sidebar/updater.js");
const { LANDING_WAIT_MS, REQUEST_KEY, STATE_KEY } = await import("../mods/am-sidebar/updateCheck.js");
const { CHECK_FILE, HELD_FILE, RESTORE_FILE } = await import("../mods/am-sidebar/release.js");
const { applyUpdate, checkForUpdate, installUpdate, repairInstall } = await import("../mods/am-sidebar/update.mjs");
const { updateView } = await import("../mods/am-sidebar/sideUpdate.js");
const { automagikRow } = await import("../mods/am-sidebar/paneActions.js");
const { updateMark } = await import("../mods/am-footer/main.js");
const { statusLabel } = await import("../mods/am-status/label.js");

const HOME = "/fake/herdr-app", NOW = 1_800_000_000_000, LATE = 601_000;
const OLD = "3.1.0", BAD = "3.2.0", NEXT = "3.3.0";
const WHY = "could not restore: EACCES";
const release = (version) => ({ version, page: `https://example.invalid/${version}` });
const reply = (o) => ({ code: 0, stdout: `${JSON.stringify(o)}\n`, stderr: "" });
const OFFLINE = { code: 1, stdout: '{"error":"offline"}\n', stderr: "" };
const file = (name) => `${HOME}/automagik-herdr/${name}`;

/** A Herdr at OLD that a check just offered BAD. `record`: the install record's version when it is
 *  not VERSION's; `offline`: the next check fails; `gate`: a promise the next check waits for;
 *  `answer`: what every check says, instead of the one made up from these. */
function herdr(more = {}) {
  const h = { shared: new Map(), files: new Map(), notes: [], timers: [], now: NOW, checks: 0, latest: BAD, record: null, applies: [] };
  h.shared.set(STATE_KEY, { kind: "update", current: OLD, latest: BAD, update: release(BAD), at: NOW - 60_000, busy: null, ...more });
  h.state = () => h.shared.get(STATE_KEY);
  h.version = () => h.files.get(`${HOME}/mods/am-sidebar/VERSION`).trim();
  h.put = (version) => h.files.set(`${HOME}/mods/am-sidebar/VERSION`, `${version}\n`);
  h.note = (name, record) => h.files.set(file(name), JSON.stringify({ ...record, at: h.now }));
  h.apply = () => new Promise(() => {}); // the build that asked is reloaded away
  h.exec = async (_node, [, what, ...args]) => {
    if (what === "apply") { h.applies.push(args[1]); return h.apply(); }
    h.checks += 1;
    if (h.gate) await h.gate;
    if (h.offline) { h.offline = false; return OFFLINE; }
    if (h.answer) return reply(h.answer);
    const current = h.record ?? h.version();
    return reply({ current, latest: h.latest, update: h.latest === current ? null : release(h.latest), disabled: false, ...(h.auto ? { auto: h.auto } : {}) });
  };
  h.flush = async () => { for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done)); };
  h.build = () => {
    const u = new Updater({ exec: h.exec, get: (k) => h.shared.get(k), set: (k, v) => { h.shared.set(k, structuredClone(v)); }, notify: (n) => h.notes.push(n.title),
      after: (ms, fn) => h.timers.push({ at: h.now + ms, fn }), readText: async (p) => h.files.get(p) ?? null, writeText: async () => {}, appHome: HOME, now: () => h.now });
    return u;
  };
  /** Herdr reloads the mods: the old build's timers stop, and the new one starts. */
  h.reload = async () => { h.timers = []; h.now += 1; h.u = h.build(); h.u.start(); await h.flush(); return h.u; };
  h.tick = async (ms) => {
    const end = h.now + ms;
    for (;;) {
      const due = h.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      h.timers.splice(h.timers.indexOf(due), 1);
      h.now = due.at;
      due.fn();
      await h.flush();
    }
    h.now = end;
  };
  /** Until the loaded build's own timers have run one more check. */
  h.nextCheck = async () => { const was = h.checks; while (h.checks === was) await h.tick(Math.min(...h.timers.map((t) => t.at)) - h.now); };
  h.put(OLD);
  return h;
}
/** The four readers, as they stand. */
function said(h) {
  const at = { state: h.state(), request: h.shared.get(REQUEST_KEY), version: h.version(), now: h.now };
  const bar = statusLabel(at);
  return { step: updateView(at), dot: updateMark(h.state()), row: automagikRow(h.state()).label, bar: bar.parts.map((p) => p.text).join(""), tip: bar.tooltip };
}
function broken(h, when) {
  const { step, dot, row, bar, tip } = said(h);
  assert.equal(step.detail, "3.2.0 did not load, and the version before it could not be put back: EACCES", `step, ${when}`);
  assert.deepEqual([dot, row, bar], ["failed", "Automagik update failed", "3.2.0 · update failed"], when);
  assert.equal(tip, "3.2.0 did not load, and the version before it could not be put back: EACCES. Click to check again.", when);
}
function offeredAgain(h, when) {
  const { step, dot, row, tip } = said(h);
  assert.match(step.detail, /^3\.2\.0 did not load last time\. /, when);
  assert.deepEqual([step.action?.to, dot, row], [BAD, "update", "Update Automagik to 3.2.0"], when);
  assert.match(tip, /^3\.2\.0 did not load last time\. /, when);
}
/** Three checks on the build's own timers, another reload, and a check after it. */
async function holds(h, look) {
  for (const n of [1, 2, 3]) { await h.nextCheck(); look(h, `check ${n}`); }
  await h.reload();
  look(h, "after another reload");
  await h.nextCheck();
  look(h, "the check after that reload");
}

const LANDED = {
  restored: { version: OLD, file: RESTORE_FILE, note: { version: OLD, failedVersion: BAD, mod: "am-tabs", failed: ["am-tabs"], checked: true },
    installed: { version: BAD, check: { failed: ["am-tabs"], checked: true }, restored: { version: OLD, failedVersion: BAD, mod: "am-tabs", failed: ["am-tabs"], checked: true } } },
  "restore-failed": { version: BAD, file: RESTORE_FILE, note: { version: BAD, error: WHY },
    installed: { version: BAD, check: { failed: ["am-tabs"], checked: true }, restoreError: WHY } },
  unchecked: { version: BAD, file: CHECK_FILE, note: { version: BAD, from: OLD, failed: [], checked: false, unavailable: "herdr-app is not on PATH" },
    installed: { version: BAD, check: { failed: [], checked: false, unavailable: "herdr-app is not on PATH" } } },
};
const leave = (h, kind) => h.note(LANDED[kind].file, LANDED[kind].note);
/** An install of BAD ending as `kind`. `reload`: Herdr reloads the build before the answer arrives. */
async function install(kind, { reload, more = {} }) {
  const h = herdr(more), { version, installed } = LANDED[kind];
  if (!reload) h.apply = () => reply({ current: OLD, latest: BAD, update: release(BAD), installed, notice: [] });
  await h.reload();
  h.now += 1000;
  leave(h, kind);
  h.put(version);
  h.u.apply("click-1", BAD);
  await h.flush();
  h.now += 1;
  leave(h, kind);
  if (reload) await h.reload();
  return h;
}

for (const kind of Object.keys(LANDED)) {
  test(`${kind}: after a reload the state holds what the install itself would have recorded`, async () => {
    const [stayed, reloaded] = [await install(kind, { reload: false }), await install(kind, { reload: true })];
    // The updater's own notes are not the result, and the restore note does not carry herdr-app's
    // answer (`check`).
    const result = ({ landed, announced, autoFailed, autoHeld, noted, check, at, ...rest }) => rest;
    assert.equal(reloaded.state().kind, stayed.state().kind);
    assert.deepEqual(result(reloaded.state()), result(stayed.state()));
    if (kind === "unchecked") assert.deepEqual(reloaded.state().check, { failed: [], checked: false, unavailable: "herdr-app is not on PATH" });
    assert.equal(reloaded.notes.length, 1, "one notice, as before");
  });
}

test("a release that did not load and is still installed is never up to date, whatever the next checks find", async () => {
  for (const reload of [true, false]) {
    const h = await install("restore-failed", { reload });
    broken(h, "at once");
    await holds(h, broken);
    h.offline = true;
    await h.nextCheck();
    assert.doesNotMatch(said(h).step.detail + said(h).tip, /Up to date/);
    await h.nextCheck();
    broken(h, "after a check that could not run, then one that did");
    h.latest = NEXT;
    await h.nextCheck();
    assert.equal(said(h).step.action.to, NEXT, "a newer release is offered");
    h.latest = BAD;
    await h.nextCheck();
    broken(h, "after the newer release was taken back");
    h.latest = NEXT;
    h.files.delete(file(RESTORE_FILE)); // the next update clears the note, then swaps
    h.put(NEXT);
    await h.nextCheck();
    assert.deepEqual([said(h).step.detail, said(h).dot], ["Up to date.", null], "another version is installed");
  }
});

test("a release that was put back may be offered again, and the step and the bar say it did not load last time", async () => {
  for (const reload of [true, false]) {
    const h = await install("restored", { reload });
    assert.equal(said(h).step.detail, "3.2.0 did not load, so 3.1.0 was put back.");
    assert.match(said(h).tip, /3\.2\.0 did not load, so 3\.1\.0 was put back\./);
    await h.nextCheck();
    offeredAgain(h, "the next check");
    h.offline = true;
    await h.nextCheck();
    await h.nextCheck();
    offeredAgain(h, "after a check that could not run");
    // Tried again and the download failed: both are said.
    h.apply = () => OFFLINE;
    h.u.apply(null, BAD);
    await h.flush();
    assert.match(said(h).step.detail, /did not load last time\. .*offline/);
    h.latest = NEXT;
    await h.nextCheck();
    assert.doesNotMatch(said(h).step.detail + said(h).tip, /did not load/, "another version is offered");
  }
});

// Every way the note reaches a build late or beside a claim. `run(h)` leaves BAD in place and its
// note on disk; `notes`: the notices, the ones there were before.
const LATER = {
  "written 65 s after the reload, past the wait": { claim: true, run: async (h) => { await h.reload(); await h.tick(65_000); leave(h, "restore-failed"); }, notes: ["Automagik Herdr updated to 3.2.0"] },
  "written 2.5 s after the reload, of an update run elsewhere": { run: async (h) => { await h.reload(); await h.tick(2_500); leave(h, "restore-failed"); } },
  "written 5 min after the reload": { run: async (h) => { await h.reload(); await h.tick(300_000); leave(h, "restore-failed"); } },
  "first read 601 s after it was written": { run: async (h) => { leave(h, "restore-failed"); h.now += LATE; await h.reload(); } },
  "first read 601 s after it was written, with a claim": { claim: true, run: async (h) => { leave(h, "restore-failed"); h.now += LATE; await h.reload(); } },
  "of a version announced before, with a claim": { claim: true, more: { announced: BAD }, run: async (h) => { await h.reload(); await h.tick(2_500); leave(h, "restore-failed"); } },
  "of a version announced before, already there": { more: { announced: BAD }, run: async (h) => { leave(h, "restore-failed"); await h.reload(); } },
  "with an install record that still names the version before": { claim: true, run: async (h) => { h.record = OLD; h.auto = { on: true, managed: true, skip: null, why: null }; await h.reload(); await h.tick(2_500); leave(h, "restore-failed"); },
    notes: ["Automagik Herdr could not restore the previous version"] },
};
for (const [name, { claim = false, more = {}, run, notes = [] }] of Object.entries(LATER)) {
  test(`a restore-failed note ${name}: said by every reader, over three checks and another reload`, async () => {
    const h = herdr(more);
    if (claim) { h.build().apply("click-1", BAD); await h.flush(); h.now += 1000; }
    h.put(BAD);
    await run(h);
    await h.tick(10_000);
    broken(h, "within 10 s");
    assert.equal(h.state().busy, null, "the ended install's claim is freed");
    if (claim) assert.equal(h.state().request, "click-1", "and its click answered");
    await holds(h, broken);
    assert.deepEqual(h.notes, notes);
    assert.equal(h.applies.length, claim ? 1 : 0, "nothing is installed again");
  });
}

test("a note found while a manual check runs is kept, and the check keeps its claim and its click", async () => {
  for (const announced of [OLD, BAD]) {
    const h = herdr({ announced });
    h.put(BAD);
    await h.reload();
    let open;
    h.gate = new Promise((done) => { open = done; });
    h.u.check(false, "click-2");
    await h.tick(2_500);
    leave(h, "restore-failed");
    await h.tick(10_000);
    assert.equal(h.state().kind, "restore-failed", "recorded beside the check");
    assert.deepEqual([h.state().busy?.what, h.state().busy?.request, h.state().request], ["check", "click-2", undefined]);
    assert.equal(h.state().at, NOW - 60_000, "no answer to a click: the last one keeps its time");
    h.gate = null;
    open();
    await h.flush();
    assert.deepEqual([h.state().busy, h.state().request], [null, "click-2"]);
    broken(h, "the check's own answer");
    await holds(h, broken);
  }
});

test("a version put back that was announced before: recorded, the claim freed, no notice, and offered as one that did not load", async () => {
  // The usual home: OLD came through this updater too, so `announced` names it already.
  const h = await install("restored", { reload: true, more: { announced: OLD } });
  assert.deepEqual([h.state().kind, h.state().busy, h.state().request], ["restored", null, "click-1"]);
  assert.equal(said(h).step.detail, "3.2.0 did not load, so 3.1.0 was put back.");
  await h.nextCheck();
  await holds(h, offeredAgain);
  h.latest = NEXT;
  await h.nextCheck();
  await h.reload();
  assert.equal(said(h).step.action.to, NEXT, "a reload leaves what a check found since");
  assert.deepEqual(h.notes.filter((n) => !/update$/.test(n)), [], "the notices are as they were");
});

test("a note recorded once is not recorded again over what a check found since, nor written again", async () => {
  const h = herdr();
  await h.reload();
  await h.tick(2_500);
  leave(h, "restored");
  await h.nextCheck();
  offeredAgain(h, "the check");
  const state = h.state();
  await h.tick(60_000);
  assert.equal(h.state(), state, "the later looks write nothing");
  await h.reload(); // not announced yet: the notice is said now, as before
  assert.deepEqual(h.notes.filter((n) => !/update$/.test(n)), ["Automagik Herdr restored 3.1.0"]);
  offeredAgain(h, "a reload");
});

test("an install started since is never ended by an older note", async () => {
  const h = await install("restored", { reload: true });
  await h.nextCheck();
  h.shared.set(STATE_KEY, { ...h.state(), noted: null });
  h.u.apply("click-3", BAD);
  await h.tick(30_000);
  assert.equal(h.state().busy?.request, "click-3");
  assert.equal(said(h).step.title, "Updating Automagik…");
  await h.reload(); // the mods reload before the download ends: the note is still the older one
  await h.tick(30_000);
  assert.equal(h.state().busy?.request, "click-3");
});

test("an offer a check made after the failed update stands when the note comes later", async () => {
  const h = herdr();
  h.put(BAD);
  h.latest = NEXT;
  await h.reload();
  await h.nextCheck();
  leave(h, "restore-failed");
  await h.tick(10_000);
  assert.equal(said(h).step.action.to, NEXT);
  h.latest = BAD;
  await holds(h, broken);
});

test("an unchecked note written past the wait keeps why it was not judged", async () => {
  const h = herdr();
  h.build().apply("click-1", BAD);
  await h.flush();
  h.put(BAD);
  await h.reload();
  await h.tick(65_000);
  leave(h, "unchecked");
  await holds(h, () => assert.equal(said(h).dot, null));
  assert.deepEqual(h.state().check, { failed: [], checked: false, unavailable: "herdr-app is not on PATH" });
  assert.deepEqual(h.notes, ["Automagik Herdr updated to 3.2.0"]);
});

test("when the wait runs out the state still names the mods held for a layout", async () => {
  const h = herdr(), held = [{ mod: "am-tabs", layouts: ["mine.json"] }];
  h.build().apply("click-1", BAD);
  await h.flush();
  h.put(BAD);
  h.files.set(file(HELD_FILE), JSON.stringify({ version: BAD, held }));
  await h.reload();
  await h.tick(LANDING_WAIT_MS);
  assert.deepEqual([h.state().kind, h.state().heldMods], ["installed", held]);
});

test("the version on disk is never offered over itself, and still installs on its own to mend its record", async () => {
  const h = herdr({ announced: BAD });
  h.put(BAD);
  h.record = OLD;
  h.auto = { on: false, managed: true, skip: null, why: null };
  await h.reload();
  await h.nextCheck();
  assert.deepEqual([said(h).step.detail, said(h).dot, said(h).row], ["Up to date.", null, "Automagik 3.2.0"]);
  assert.deepEqual([h.applies, h.notes], [[], []]);
  h.auto = { ...h.auto, on: true };
  await h.nextCheck();
  assert.deepEqual(h.applies, [BAD]);
});

test("while an install is being checked, the bar never says up to date", async () => {
  const h = herdr();
  h.build().apply("click-1", BAD);
  await h.flush();
  h.put(BAD);
  await h.reload();
  await h.tick(5_000);
  h.shared.set(STATE_KEY, { ...h.state(), kind: "current" });
  assert.doesNotMatch(said(h).tip, /Up to date/);
  assert.equal(said(h).step.title, "Updating Automagik…");
});

const UPDATE = fileURLToPath(new URL("../mods/am-sidebar/update.mjs", import.meta.url));
const MODS = ["am-sidebar", "am-tabs"], FAILED = { version: BAD, error: WHY }, RECORD = "installed-by-install.sh";
/** A real app home with BAD installed and `note` on disk, BAD's tarball, and a stand-in herdr-app
 *  that passes every folder that is there unless `bad` (a shell line) says otherwise. `own`: mods of the
 *  person's there before the pack, which its install leaves alone. */
async function realHome(t, { note = FAILED, bad = "", own = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "repair-home-")), bin = join(root, "bin"), tree = join(root, "tree"), mods = join(root, "home", "mods");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of [bin, mods, ...MODS.map((m) => join(tree, m))]) mkdirSync(dir, { recursive: true });
  for (const m of MODS) { writeFileSync(join(tree, m, "main.js"), `// ${m}\n`); writeFileSync(join(tree, m, "mod.json"), '{ "place": "none" }\n'); }
  writeFileSync(join(tree, "am-sidebar", "VERSION"), `${BAD}\n`);
  writeFileSync(join(tree, "am-sidebar", "release.js"), `export const PACK_MODS = ${JSON.stringify(MODS)};\n`);
  writeFileSync(join(tree, "am-sidebar", "update.mjs"), "// the pack's updater\n");
  const tgzPath = join(root, `automagik-herdr-pack-${BAD}.tgz`), herdrApp = join(bin, "herdr-app");
  execFileSync("tar", ["czf", tgzPath, "-C", tree, ...MODS], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  for (const m of own) { mkdirSync(join(mods, m)); writeFileSync(join(mods, m, "main.js"), "// my own\n"); }
  await applyUpdate({ tgzPath, version: BAD, modsDir: mods });
  writeFileSync(herdrApp, `#!/bin/sh\n${bad}\n[ -d "$2" ]\n`);
  chmodSync(herdrApp, 0o755);
  const state = (name) => join(root, "home", "automagik-herdr", name);
  const write = (name, body) => writeFileSync(state(name), JSON.stringify({ ...body, at: NOW - 60_000 }));
  if (note) write(RESTORE_FILE, note);
  write(CHECK_FILE, LANDED.unchecked.note);
  const read = (name) => (existsSync(state(name)) ? readFileSync(state(name), "utf8") : null);
  const run = (command, ...flags) => spawnSync(process.execPath, [UPDATE, command, "--from", tgzPath, "--version", BAD, "--mods", mods, ...flags],
    { encoding: "utf8", env: { ...process.env, HOME: root, PATH: `${bin}:/usr/bin:/bin` } });
  /** install.sh's other path, as it runs it: BAD put in with --setup. */
  const setup = (...flags) => run("install", "--setup", ...flags);
  /** The ownership record with `key` set to `value`. */
  const record = (key, value) => writeFileSync(state(RECORD), read(RECORD).replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`));
  /** install.sh once more, without --adopt: it repairs the version its record names, and installs any other. */
  const again = () => (/^version=3\.2\.0$/m.test(read(RECORD)) ? run("repair") : setup());
  return { mods, bin, tgzPath, herdrApp, state, read, setup, record, again, repair: (more = {}) => repairInstall({ tgzPath, version: BAD, modsDir: mods, herdrApp, ...more }),
    off: (m) => { const dir = join(root, "home", "mods-disabled"); mkdirSync(dir, { recursive: true }); renameSync(join(mods, m), join(dir, m)); },
    /** BAD put in again on a home whose pack was uninstalled. */
    install: () => {
      for (const m of MODS) rmSync(join(mods, m), { recursive: true });
      rmSync(state(RECORD));
      return setup();
    } };
}
/** A sidebar that said BAD failed, once the state folder's note is what the real home now holds. */
async function sidebarOver(r) {
  const h = herdr({ current: BAD, latest: BAD, update: null, kind: "restore-failed", restoreError: WHY, noted: NOW - 60_000 });
  h.put(BAD);
  const note = r.read(RESTORE_FILE);
  if (note) h.files.set(file(RESTORE_FILE), note);
  await h.reload();
  return h;
}
/** Herdr opened a minute after the note, its sidebar knowing of no failure, and its first check: update.mjs's
 *  own answer about the real home. */
async function checkedOver(r) {
  const h = herdr({ kind: "current", current: BAD, update: null }), pointer = pointerBytes(BAD);
  h.put(readFileSync(join(r.mods, "am-sidebar", "VERSION"), "utf8").trim());
  const note = r.read(RESTORE_FILE);
  if (note) { h.files.set(file(RESTORE_FILE), note); h.now = JSON.parse(note).at + 60_000; }
  h.answer = await checkForUpdate({ modsDir: r.mods, env: {}, keys, fetch: async (url) => new Response(String(url).endsWith(".sig") ? signatureOf(pointer) : pointer) });
  assert.deepEqual([h.answer.current, h.answer.latest, h.answer.update], [BAD, BAD, null]);
  await h.reload();
  await h.nextCheck();
  return h;
}
function current(h, when) {
  const { step, dot, row, tip } = said(h);
  assert.deepEqual([step.detail, dot, row], ["Up to date.", null, `Automagik ${BAD}`], when);
  assert.match(tip, /^Up to date/, when);
}

test("a repair of the installed version that every mod passes retires its failure, for every reader", async (t) => {
  const r = await realHome(t);
  const { checked, checkFailed } = await r.repair();
  assert.deepEqual([checked, checkFailed, r.read(RESTORE_FILE)], [true, [], null]);
  assert.ok(r.read(CHECK_FILE), "the unchecked note is not the repair's");
  await holds(await sidebarOver(r), (h, when) => { if (when !== "after another reload") current(h, when); });
});

test("a mod switched off is not one the repair has to check", async (t) => {
  const r = await realHome(t);
  r.off("am-tabs");
  await r.repair();
  assert.equal(r.read(RESTORE_FILE), null);
});

test("a repair with no note, or one it cannot read, goes through as before", async (t) => {
  const r = await realHome(t, { note: null }), path = join(r.mods, "..", "automagik-herdr", RESTORE_FILE);
  assert.deepEqual((await r.repair()).checkFailed, []);
  for (const body of ["{ cut", "null"]) {
    writeFileSync(path, body);
    assert.deepEqual((await r.repair()).checkFailed, []);
    assert.equal(r.read(RESTORE_FILE), body);
  }
});

test("the same version installed again after an uninstall retires its failure too, once every mod passes", async (t) => {
  const good = await realHome(t);
  assert.equal(good.install().status, 0);
  assert.equal(good.read(RESTORE_FILE), null);
  assert.ok(good.read(CHECK_FILE));
  const bad = await realHome(t, { bad: 'case "$2" in */am-tabs) exit 1;; esac' });
  const was = bad.read(RESTORE_FILE);
  assert.equal(bad.install().status, 3);
  assert.equal(bad.read(RESTORE_FILE), was);
  broken(await checkedOver(bad), "a mod still fails");
});

// The mods to check come from the ownership record. When it could not be written it still lists the
// install before this one: am-tabs, the person's own then and the pack's now, is not among them.
for (const [name, unwritable, status, checks] of [
  ["could not be written: only a part of the pack was checked", true, 4, ["passed: am-sidebar"]],
  ["was written: every mod was checked, and one fails", false, 3, ["passed: am-sidebar", "FAILED: am-tabs"]],
]) {
  test(`an install over the same version leaves the note when its record ${name}`, async (t) => {
    const r = await realHome(t, { own: ["am-tabs"], bad: TABS_FAIL }), was = r.read(RESTORE_FILE);
    assert.match(r.read(RECORD), /^mods=am-sidebar$/m);
    if (unwritable) mkdirSync(r.state(`${RECORD}.tmp`)); // the record's write fails on it
    const ran = r.setup("--adopt"), { installed } = JSON.parse(ran.stdout);
    assert.deepEqual([ran.status, installed.recorded, installed.mods], [status, !unwritable, MODS]);
    assert.equal(readFileSync(join(r.mods, "am-tabs", "main.js"), "utf8"), "// am-tabs\n", "the pack's is in place");
    assert.deepEqual(checksOf(ran), checks);
    assert.equal(r.read(RESTORE_FILE), was);
    broken(await checkedOver(r), "after a real check");
  });
}

const TABS_FAIL = 'case "$2" in */am-tabs) exit 1;; esac';
const checksOf = (ran) => [...ran.stderr.matchAll(/check ((?:passed|FAILED): [a-z-]+)/g)].map((m) => m[1]);
/** The installer's last run checked am-sidebar alone and passed, with a failing am-tabs in place: the note
 *  is as it was, and opening Herdr only now still warns, then shows the failure. */
async function stays(r, ran, was) {
  assert.deepEqual([ran.status, checksOf(ran), r.read(RESTORE_FILE)], [0, ["passed: am-sidebar"], was]);
  const h = await checkedOver(r), { step, dot, row, bar } = said(h);
  assert.deepEqual(h.notes, ["Automagik Herdr could not restore the previous version"]);
  assert.match(step.detail, /^3\.2\.0 did not load, and the version before it could not be put back/);
  assert.deepEqual([dot, row, bar], ["failed", "Automagik update failed", "3.2.0 · update failed"]);
}

for (const version of [BAD, OLD]) {
  test(`a run after an install whose record could not be written leaves the note: the record names ${version}`, async (t) => {
    const r = await realHome(t, { own: ["am-tabs"], bad: TABS_FAIL }), was = r.read(RESTORE_FILE);
    r.record("version", version);
    mkdirSync(r.state(`${RECORD}.tmp`));
    assert.equal(r.setup("--adopt").status, 4);
    rmSync(r.state(`${RECORD}.tmp`), { recursive: true });
    await stays(r, r.again(), was);
  });

  test(`a record put back from a backup, without one of the mods in place, leaves the note: it names ${version}`, async (t) => {
    const r = await realHome(t, { bad: TABS_FAIL }), was = r.read(RESTORE_FILE);
    r.record("version", version);
    r.record("mods", "am-sidebar");
    await stays(r, r.again(), was);
  });

  test(`a mod of the person's own under a pack mod's name is not checked and leaves the note: the record names ${version}`, async (t) => {
    const r = await realHome(t, { own: ["am-tabs"], bad: TABS_FAIL }), was = r.read(RESTORE_FILE);
    r.record("version", version);
    await stays(r, r.again(), was);
    assert.equal(readFileSync(join(r.mods, "am-tabs", "main.js"), "utf8"), "// my own\n");
  });
}

test("a mod new in the release, missing from the record its update could not write, leaves the note", async (t) => {
  const r = await realHome(t, { note: null, bad: TABS_FAIL }), body = readFileSync(r.tgzPath), pointer = pointerBytes(BAD, { body });
  r.record("version", OLD);
  r.record("mods", "am-sidebar");
  for (const m of MODS) rmSync(join(r.mods, m), { recursive: true }); // no version before it to put back
  mkdirSync(r.state(`${RECORD}.tmp`));
  const { installed } = await installUpdate({ modsDir: r.mods, keys, env: {}, herdrApp: r.herdrApp, projectDir: r.bin, hcRun: () => { throw new Error("no hc"); },
    fetch: async (url) => new Response(String(url).endsWith(".sig") ? signatureOf(pointer) : String(url).endsWith(".tgz") ? body : pointer) });
  assert.deepEqual([installed.recorded, installed.check.failed], [false, ["am-tabs"]]);
  const was = r.read(RESTORE_FILE);
  assert.equal(JSON.parse(was).error, "could not restore: no previous version kept");
  rmSync(r.state(`${RECORD}.tmp`), { recursive: true });
  await stays(r, r.again(), was);
});

test("an install that checked every mod in place retires the failure, its record written or not", async (t) => {
  const r = await realHome(t);
  mkdirSync(r.state(`${RECORD}.tmp`));
  const ran = r.setup();
  assert.deepEqual([ran.status, checksOf(ran), r.read(RESTORE_FILE)], [4, ["passed: am-sidebar", "passed: am-tabs"], null]);
});

const STAYS = {
  "a mod is switched on while the others are checked": { bad: 'case "$2" in */am-sidebar) mv "$2/../../mods-disabled/am-tabs" "$2/../am-tabs";; esac',
    repair: (r) => { r.off("am-tabs"); return r.repair(); } },
  "none of the release's mods is in place": { repair: async (r) => {
    mkdirSync(join(r.mods, "am-older")); // the record's, from a release before: it is checked, and passes
    r.record("mods", [...MODS, "am-older"].join(","));
    for (const m of MODS) r.off(m);
    assert.equal((await r.repair()).checked, true);
  } },
  "herdr-app is not there": { repair: (r) => r.repair({ herdrApp: join(r.bin, "nothing") }) },
  "a check could not run": { bad: 'case "$2" in */am-tabs) exit 127;; esac' },
  "one mod fails": { bad: 'case "$2" in */am-tabs) exit 1;; esac' },
  "nothing was checked": { repair: (r) => { for (const m of MODS) r.off(m); return r.repair(); } },
  "the repair threw": { repair: (r) => { writeFileSync(join(r.mods, "..", "keys.json"), "{ invalid"); return assert.rejects(r.repair(), /keys\.json is unreadable/); } },
  "the note is about another release": { note: { version: NEXT, error: WHY } },
  "the note is about a version put back": { note: { ...LANDED.restored.note, version: BAD, failedVersion: NEXT } },
};
for (const [name, { note = FAILED, bad, repair = (r) => r.repair() }] of Object.entries(STAYS)) {
  test(`a repair leaves the note when ${name}`, async (t) => {
    const r = await realHome(t, { note, bad });
    const was = r.read(RESTORE_FILE);
    await repair(r);
    assert.equal(r.read(RESTORE_FILE), was);
    if (note === FAILED) await holds(await sidebarOver(r), broken);
  });
}
