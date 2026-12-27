// What an update left behind, as every reader of the shared state says it: an install whose release
// did not load (put back, or not), or that herdr-app could not judge. update.mjs's note on disk says
// so whenever it is written and whoever ran the update; the checks after it must not lose it, and the
// update step, the menu row, the footer's dot and the status bar must agree. The real updater over a
// fake clock, files and update.mjs. Under sidebar-tree.mjs's stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import "./sidebar-tree.mjs";

const stubs = { herdr: "./footer-herdr.mjs", "gpui-base": "./gpui-stub.mjs", "gpui-kit": "./gpui-stub.mjs" };
registerHooks({ resolve: (s, c, next) => (stubs[s] && c.parentURL?.includes("/mods/am-footer/")
  ? { url: new URL(stubs[s], import.meta.url).href, shortCircuit: true } : next(s, c)) });
const { Updater } = await import("../mods/am-sidebar/updater.js");
const { LANDING_WAIT_MS, REQUEST_KEY, STATE_KEY } = await import("../mods/am-sidebar/updateCheck.js");
const { CHECK_FILE, HELD_FILE, RESTORE_FILE } = await import("../mods/am-sidebar/release.js");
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
 *  not VERSION's; `offline`: the next check fails; `gate`: a promise the next check waits for. */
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
