// What an update left behind, as every reader of the shared state says it: an install whose release
// did not load (put back, or not), or that herdr-app could not judge, seen by the build Herdr
// reloads, by the checks after it, and by the menu row, the update step and the status bar. The real
// updater over fakes, as auto-update.test.mjs drives it. Under sidebar-tree.mjs's stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./sidebar-tree.mjs";

const { Updater } = await import("../mods/am-sidebar/updater.js");
const { APPLY_STALE_MS, REQUEST_KEY, STATE_KEY, checkPatch } = await import("../mods/am-sidebar/updateCheck.js");
const { CHECK_FILE, RESTORE_FILE } = await import("../mods/am-sidebar/release.js");
const { updateView } = await import("../mods/am-sidebar/sideUpdate.js");
const { automagikRow } = await import("../mods/am-sidebar/paneActions.js");
const { statusLabel } = await import("../mods/am-status/label.js");

const HOME = "/fake/herdr-app", NOW = 1_800_000_000_000;
const OLD = "3.1.0", BAD = "3.2.0", NEXT = "3.3.0";
const WHY = "could not restore: EACCES";
const release = (version) => ({ version, page: `https://example.invalid/${version}` });
const reply = (o) => ({ code: 0, stdout: `${JSON.stringify(o)}\n`, stderr: "" });
const checked = (current, latest) => reply({ current, latest, update: latest === current ? null : release(latest), disabled: false });
const OFFLINE = { code: 1, stdout: '{"error":"offline"}\n', stderr: "" };

/** A Herdr at OLD that a check just offered BAD: `answer(args)` is update.mjs's reply. */
function herdr(more = {}) {
  const h = { shared: new Map(), files: new Map(), notes: [], now: NOW, answer: () => new Promise(() => {}) };
  h.shared.set(STATE_KEY, { kind: "update", current: OLD, latest: BAD, update: release(BAD), at: NOW - 60_000, busy: null, ...more });
  h.state = () => h.shared.get(STATE_KEY);
  h.put = (version) => h.files.set(`${HOME}/mods/am-sidebar/VERSION`, `${version}\n`);
  h.note = (file, record) => h.files.set(`${HOME}/automagik-herdr/${file}`, JSON.stringify({ ...record, at: h.now }));
  h.flush = async () => { for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done)); };
  h.build = () => new Updater({ exec: async (_node, args) => h.answer(args.slice(1)), get: (k) => h.shared.get(k),
    set: (k, v) => { h.shared.set(k, structuredClone(v)); }, notify: (n) => h.notes.push(n.title), after() {},
    readText: async (p) => h.files.get(p) ?? null, writeText: async () => {}, appHome: HOME, now: () => h.now });
  h.put(OLD);
  return h;
}
/** The next automatic check of a build that is loaded, `result` being update.mjs's reply. */
async function nextCheck(h, result) {
  h.now += 30_000;
  h.answer = () => result;
  h.build().check(false);
  await h.flush();
}
const LANDED = {
  restored: { version: OLD, file: RESTORE_FILE, note: { version: OLD, failedVersion: BAD, mod: "am-tabs", failed: ["am-tabs"], checked: true },
    installed: { version: BAD, check: { failed: ["am-tabs"], checked: true }, restored: { version: OLD, failedVersion: BAD, mod: "am-tabs", failed: ["am-tabs"], checked: true } } },
  "restore-failed": { version: BAD, file: RESTORE_FILE, note: { version: BAD, error: WHY },
    installed: { version: BAD, check: { failed: ["am-tabs"], checked: true }, restoreError: WHY } },
  unchecked: { version: BAD, file: CHECK_FILE, note: { version: BAD, from: OLD, failed: [], checked: false, unavailable: "herdr-app is not on PATH" },
    installed: { version: BAD, check: { failed: [], checked: false, unavailable: "herdr-app is not on PATH" } } },
};
/** An install of BAD ending as `kind`. `reload`: Herdr reloads the build before the answer arrives. */
async function install(kind, { reload, more = {} }) {
  const h = herdr(more), { version, file, note, installed } = LANDED[kind];
  if (!reload) h.answer = () => reply({ current: OLD, latest: BAD, update: release(BAD), installed, notice: [] });
  h.build().apply("click-1", BAD);
  await h.flush();
  h.put(version);
  if (reload) {
    h.note(file, note);
    await h.build().arrive();
  }
  return h;
}
const said = (h, version) => ({
  step: updateView({ state: h.state(), request: h.shared.get(REQUEST_KEY), version, now: h.now }),
  row: automagikRow(h.state()).label,
  bar: statusLabel({ state: h.state(), request: h.shared.get(REQUEST_KEY), version, now: h.now }),
});

for (const kind of Object.keys(LANDED)) {
  test(`${kind}: after a reload the state holds what the install itself would have recorded`, async () => {
    const [stayed, reloaded] = [await install(kind, { reload: false }), await install(kind, { reload: true })];
    // `landed`, `announced` and `autoFailed` are the updater's own notes, not the result; the restore
    // note does not carry herdr-app's answer (`check`).
    const result = ({ landed, announced, autoFailed, check, ...rest }) => rest;
    assert.equal(reloaded.state().kind, stayed.state().kind);
    assert.deepEqual(result(reloaded.state()), result(stayed.state()));
    if (kind === "unchecked") assert.deepEqual(reloaded.state().check, { failed: [], checked: false, unavailable: "herdr-app is not on PATH" });
    assert.equal(reloaded.notes.length, 1, "one notice, as before");
  });
}

test("a release that did not load and is still installed is never up to date, whatever the next checks find", async () => {
  for (const reload of [true, false]) {
    const h = await install("restore-failed", { reload });
    const broken = (when) => {
      const { step, row, bar } = said(h, BAD);
      assert.equal(step.detail, "3.2.0 did not load, and the version before it could not be put back: EACCES", when);
      assert.equal(row, "Automagik update failed", when);
      assert.match(bar.tooltip, /3\.2\.0 did not load, and the version before it could not be put back: EACCES/, when);
      assert.doesNotMatch(bar.tooltip, /Up to date|Not checked/, when);
    };
    broken("at once");
    await nextCheck(h, checked(BAD, BAD));
    broken("after a check that found nothing newer");
    await nextCheck(h, OFFLINE);
    assert.doesNotMatch(said(h, BAD).step.detail, /Up to date/);
    await nextCheck(h, checked(BAD, BAD));
    broken("after a check that could not run, then one that did");
    await nextCheck(h, checked(BAD, NEXT));
    assert.equal(said(h, BAD).step.action.to, NEXT, "a newer release is offered");
    await nextCheck(h, checked(BAD, BAD));
    broken("after the newer release was taken back");
    await nextCheck(h, checked(NEXT, NEXT));
    assert.equal(said(h, NEXT).step.detail, "Up to date.", "another version is installed");
    await nextCheck(h, checked(BAD, BAD));
    assert.equal(said(h, BAD).step.detail, "Up to date.", "and what failed before it is forgotten");
  }
});

test("a release that was put back may be offered again, and the step says it did not load last time", async () => {
  for (const reload of [true, false]) {
    const h = await install("restored", { reload });
    assert.equal(said(h, OLD).step.detail, "3.2.0 did not load, so 3.1.0 was put back.");
    assert.match(said(h, OLD).bar.tooltip, /3\.2\.0 did not load, so 3\.1\.0 was put back\./);
    const again = (when) => {
      const { step, row, bar } = said(h, OLD);
      assert.match(step.detail, /^3\.2\.0 did not load last time\. /, when);
      assert.deepEqual(step.action, { what: "apply", label: "Update to 3.2.0", to: BAD }, when);
      assert.equal(row, "Update Automagik to 3.2.0", when);
      assert.match(bar.tooltip, /3\.2\.0 did not load last time\./, when);
    };
    await nextCheck(h, checked(OLD, BAD));
    again("the next check");
    await nextCheck(h, OFFLINE);
    await nextCheck(h, checked(OLD, BAD));
    again("after a check that could not run");
    // Tried again and the download failed: both are said.
    h.answer = () => ({ code: 1, stdout: '{"error":"offline"}\n', stderr: "" });
    h.build().apply(null, BAD);
    await h.flush();
    assert.match(said(h, OLD).step.detail, /did not load last time\. .*offline/);
    await nextCheck(h, checked(OLD, NEXT));
    assert.doesNotMatch(said(h, OLD).step.detail, /did not load/, "another version is offered");
    await nextCheck(h, checked(OLD, BAD));
    assert.doesNotMatch(said(h, OLD).step.detail, /did not load/, "and what failed before it is forgotten");
  }
});

test("a version announced before is recorded all the same when it is put back, without a second notice", async () => {
  // The usual home: OLD came through this updater too, so `announced` names it already.
  const h = await install("restored", { reload: true, more: { announced: OLD } });
  assert.deepEqual([h.state().kind, h.state().busy, h.state().request], ["restored", null, "click-1"]);
  assert.equal(said(h, OLD).step.detail, "3.2.0 did not load, so 3.1.0 was put back.");
  assert.deepEqual(h.notes, [], "the notices are as they were");
  // A later reload reads the same note: what a check found since then stands.
  await nextCheck(h, checked(OLD, NEXT));
  await h.build().arrive();
  assert.deepEqual([h.state().kind, h.state().update.version], ["update", NEXT]);
});

test("an update that succeeds ends it, and a state from an older sidebar carries it too", () => {
  const failed = { kind: "restore-failed", current: BAD, restoreError: WHY };
  const check = (state, current, latest) => checkPatch(checked(current, latest), NOW, state);
  assert.equal(check(failed, BAD, BAD).kind, "restore-failed");
  assert.equal(check({ kind: "restored", current: OLD, restore: { failedVersion: BAD } }, OLD, BAD).notLoaded.version, BAD);
  // An install that went in, then checks: nothing of the failure is left in the state.
  const kept = { ...failed, ...check(failed, BAD, NEXT) };
  const installed = { ...kept, kind: "installed", from: BAD, current: NEXT };
  const after = { ...installed, ...check(installed, NEXT, NEXT) };
  assert.deepEqual([after.kind, after.notLoaded], ["current", null]);
  for (const notLoaded of ["x", 5, [], { version: 5 }, { version: BAD }]) assert.equal(check({ kind: "current", notLoaded }, OLD, OLD).kind, "current");
  assert.ok(APPLY_STALE_MS > 0);
});
