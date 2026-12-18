// am-markdown's contract, driven through a stub runtime: what the terminal printed becomes rows, a
// missing path stays hidden, and a click opens or re-points the preview the way the shared keys say.
// Not Herdr itself — the in-app check in RECIPE.md still applies.
//
// Determinism: the mod shells out (`hc`, `git`, one `sh` per open), so nothing here waits a fixed
// time. Every assertion is preceded by `until(predicate)`, and each case waits for the previous
// case's spawned work to settle before it resets the shared stub state — a late `reveal` from one
// case must not write into the next one's `slots`/`show`.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";

const stubs = {
  herdr: new URL("./am-markdown-herdr.mjs", import.meta.url).href,
  "gpui-kit": new URL("./gpui-stub.mjs", import.meta.url).href,
  "gpui-base": new URL("./gpui-stub.mjs", import.meta.url).href,
};
const fromMod = (context) => context.parentURL?.includes("/mods/am-markdown/");
registerHooks({
  resolve: (specifier, context, next) =>
    stubs[specifier] && fromMod(context) ? { url: stubs[specifier], shortCircuit: true } : next(specifier, context),
});

const herdr = await import(stubs.herdr);
const { state } = herdr;
const { default: MdMenu } = await import("../mods/am-markdown/main.js");
const { index, textOf, nodes, all } = await import(stubs["gpui-kit"]);

const SLOTS = "am.markdown.slots";
const SHOW = "am.markdown.show";
const LAST = "am.markdown.last";

// Every task this file's views spawn, so a case can wait for its work to finish before the next
// one resets the shared state. The preview's folder watch never resolves, so the wait is bounded.
let spawned = [];
let timers = [];
let notifies = 0;
const cxFor = () => {
  const cx = {
    // Run the task now and capture it, as Herdr does: a view relies on it having started (and on
    // having taken its "before" snapshot) by the time the click handler returns.
    spawn: (fn) => {
      let p;
      try {
        p = Promise.resolve(fn(cx));
      } catch (e) {
        p = Promise.reject(e);
      }
      spawned.push(p.catch(() => {}));
      return p;
    },
    timer: {
      every: (ms, handler) => {
        const t = { ms, handler, cancelled: false, cancel() { t.cancelled = true; } };
        timers.push(t);
        return t;
      },
    },
    focus_handle: () => ({ focus() {} }),
    sleep: async () => {},
    notify: () => { notifies += 1; },
    stop_propagation: () => {},
  };
  return cx;
};
const tick = () => {
  for (const t of timers.filter((t) => !t.cancelled)) t.handler(cxFor());
};
const reads = () => state.hcCalls.filter((a) => a[0] === "read").length;

/** Waits for `predicate` to hold, polling; never a fixed sleep. */
async function until(predicate, what, timeout = 20000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Lets the previous case's spawned work finish (bounded: a folder watch never resolves). */
async function quiesce() {
  const batch = spawned;
  spawned = [];
  await Promise.race([Promise.allSettled(batch), new Promise((r) => setTimeout(r, 2000))]);
}

async function reset({ props, panes, printed = "", terminals = [] }) {
  await quiesce();
  state.shared.clear();
  state.runs.length = 0;
  state.hcCalls.length = 0;
  state.notes.length = 0;
  state.terminals = terminals;
  timers = [];
  notifies = 0;
  herdr.ui.props = props;
  herdr.ui.panes = panes;
  herdr.ui.closed = 0;
  state.hcAnswer = () => ({ code: 0, stdout: printed, stderr: "" });
}

// A directory to resolve paths against, with the file a terminal "printed".
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "am-markdown-"));
  writeFileSync(join(dir, "NOTES.md"), "# Notes\n");
  return dir;
};

const menuView = async (dir) => {
  const pane = { pane: "p1", tab: "t1", terminal: "t1", focused: true, cwd: dir };
  await reset({ props: { tab: "pane", target: { pane: "p1" } }, panes: [pane], printed: `opened ${dir}/NOTES.md\n` });
  state.focused = { tab: "t1", pane: "p1" };
  const view = new MdMenu();
  view.init(null, cxFor());
  await until(() => view.marks.length === 1, "the printed file to become a row");
  return view;
};

test("the menu lists the Markdown the terminal printed, and hides a path that is not there", async () => {
  const dir = folder();
  const view = await menuView(dir);
  assert.match(textOf(view.render(cxFor())), /NOTES\.md/, "the printed file is a row");
  assert.match(textOf(view.render(cxFor())), /Markdown and images in this terminal/);

  // A path the terminal printed but that is not on disk never becomes a row.
  const pane = { pane: "p1", tab: "t1", terminal: "t1", focused: true, cwd: dir };
  await reset({ props: { tab: "pane", target: { pane: "p1" } }, panes: [pane], printed: "see /nope/MISSING.md\n" });
  state.focused = { tab: "t1", pane: "p1" };
  const spent = new MdMenu();
  spent.init(null, cxFor());
  await until(() => spent.note === "No Markdown or image files in this terminal", "the empty-menu note");
  const empty = textOf(spent.render(cxFor()));
  assert.doesNotMatch(empty, /MISSING\.md/);
  assert.match(empty, /No Markdown or image files in this terminal/);
});

test("a click splits a new pane to the right, as am-markdown, and records its slot", async () => {
  const dir = folder();
  const view = await menuView(dir);
  index(view.render(cxFor()));
  assert.ok(nodes.get("mm-0"), "the first Markdown row is drawn");
  nodes.get("mm-0").click(null, cxFor());
  // The app creates the pane within the same turn; the mod polls for it before it will record it.
  herdr.ui.panes = [...herdr.ui.panes, { pane: "p2", tab: "t1", mod: "am-markdown" }];
  await until(() => state.shared.get(SLOTS) && state.shared.get(SHOW), "the slot to be recorded");

  const split = state.runs.find(([name]) => name === "pane.split");
  assert.ok(split, "the panes were split");
  const args = split[1];
  assert.equal(args.direction, "right");
  assert.equal(args.mod, "am-markdown", "the preview is this mod now, not the old Markdown panel");
  assert.equal(args.pane, "p1", "beside the pane that was clicked");
  assert.equal(args.props.file, join(dir, "NOTES.md"));
  assert.ok(args.props.slot, "the new pane carries a slot");
  assert.deepEqual(state.shared.get(SLOTS), { p2: args.props.slot });
  assert.deepEqual(state.shared.get(SHOW), { [args.props.slot]: { file: join(dir, "NOTES.md"), on: null } });
  assert.ok(state.shared.has(LAST), "the tab's focused preview is recorded");
  await until(() => herdr.ui.closed === 1, "the popup to close once the work has started");
});

test("a second click switches the tab's preview in place instead of splitting again", async () => {
  const dir = folder();
  const pane = { pane: "p1", tab: "t1", terminal: "t1", focused: true, cwd: dir };
  const preview = { pane: "p2", tab: "t1", mod: "am-markdown", focused: true };
  await reset({ props: { tab: "pane", target: { pane: "p1" } }, panes: [pane, preview], printed: `opened ${dir}/NOTES.md\n` });
  state.focused = { tab: "t1", pane: "p1" };
  state.shared.set(SLOTS, { p2: "s1" });
  const view = new MdMenu();
  view.init(null, cxFor());
  await until(() => view.marks.length === 1, "the printed file to become a row");
  index(view.render(cxFor()));
  assert.ok(nodes.get("mm-0"), "the row is drawn");
  nodes.get("mm-0").click(null, cxFor());
  await until(() => state.shared.get(SHOW)?.s1, "the slot to be re-pointed");

  assert.equal(state.runs.some(([name]) => name === "pane.split"), false, "no new pane");
  assert.deepEqual(state.shared.get(SHOW), { s1: { file: join(dir, "NOTES.md"), on: null } }, "the slot is re-pointed");
  assert.deepEqual(state.runs.find(([name]) => name === "pane.focus")?.[1], { pane: "p2" });
  await until(() => herdr.ui.closed === 1, "the popup to close");
});

const open = async (dir, answer, terminal = "t1", terminals = []) => {
  const pane = { pane: "p1", tab: "t1", terminal, focused: true, cwd: dir };
  await reset({ props: { tab: "pane", target: { pane: "p1" } }, panes: [pane], terminals });
  state.hcAnswer = answer;
  state.focused = { tab: "t1", pane: "p1" };
  const view = new MdMenu();
  view.init(null, cxFor());
  return view;
};

test("the menu says Searching… until find is done, then lists the files", async () => {
  const dir = folder();
  const view = await open(dir, () => ({ code: 0, stdout: `see ${dir}/NOTES.md\n`, stderr: "" }));
  assert.match(textOf(view.render(cxFor())), /Searching…/);
  await until(() => view.marks.length === 1, "the row");
  assert.doesNotMatch(textOf(view.render(cxFor())), /Searching…/);
});

test("a pane that is working lists the screen's paths and says so; the read asks for --json", async () => {
  const dir = folder();
  const json = JSON.stringify({ text: `see ${dir}/NOTES.md\n`, how: "screen", complete: false, why: "working" });
  const view = await open(dir, () => ({ code: 0, stdout: json, stderr: "" }));
  await until(() => view.marks.length === 1, "the row");
  assert.ok(state.hcCalls.some((a) => a[0] === "read" && a.includes("--json")));
  assert.match(textOf(view.render(cxFor())), /Pane is working: only paths on screen/);

  const none = JSON.stringify({ text: "nothing here", how: "screen", complete: false, why: "working" });
  const bare = await open(dir, () => ({ code: 0, stdout: none, stderr: "" }));
  await until(() => bare.note === "Pane is working: only paths on screen", "the working note");
});

// hc's `why` for a read that is the screen alone: every one is a partial read, never "no files".
for (const [why, says] of [
  ["blocked", /Pane is blocked: only paths on screen/],
  ["error", /Pane has an error: only paths on screen/],
  [null, /Pane was not fully read: only paths on screen/],
]) {
  test(`a pane read with complete:false and why ${why} is a partial read, with its own note`, async () => {
    const dir = folder();
    const json = JSON.stringify({ text: `see ${dir}/NOTES.md\n`, how: "screen", complete: false, why });
    const view = await open(dir, () => ({ code: 0, stdout: json, stderr: "" }));
    await until(() => view.marks.length === 1, "the row");
    assert.match(textOf(view.render(cxFor())), says);

    // No path on screen: the note says the read was partial, not that the terminal has no files.
    const none = JSON.stringify({ text: "nothing here", how: "screen", complete: false, why });
    const bare = await open(dir, () => ({ code: 0, stdout: none, stderr: "" }));
    await until(() => !bare.searching, "find to end");
    assert.match(bare.note, says);
    assert.doesNotMatch(textOf(bare.render(cxFor())), /No Markdown or image files/);
  });
}

test("a failed hc read shows its stderr instead of an empty list", async () => {
  const view = await open(folder(), () => ({ code: 1, stdout: "", stderr: "no such terminal" }));
  await until(() => view.note !== null && view.note !== undefined && !view.searching, "the error note");
  assert.match(view.note, /no such terminal/);
  assert.doesNotMatch(view.note, /No Markdown or image files/);
});

test("a failing existence check shows the error, not an empty list", async () => {
  const dir = folder();
  const view = await open(dir, () => ({ code: 0, stdout: `see ${dir}/NOTES.md\n`, stderr: "" }));
  state.execFault = (command) => (command === "sh" ? new Error("sh blew up") : undefined);
  try {
    await until(() => /sh blew up/.test(view.note ?? ""), "the exec error");
  } finally {
    state.execFault = undefined;
  }
});

test("~/ is expanded by the terminal's own $HOME and the row shows the resolved path", async () => {
  const home = mkdtempSync(join(tmpdir(), "am-markdown-home-"));
  writeFileSync(join(home, "todo.md"), "# t\n");
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const view = await open(folder(), () => ({ code: 0, stdout: "wrote ~/todo.md\n", stderr: "" }));
    await until(() => view.marks.length === 1, "the home file");
    assert.equal(view.marks[0].path, join(home, "todo.md"));
  } finally {
    process.env.HOME = saved;
  }
});

test("~/ printed by another machine's terminal is expanded and checked on that machine", async () => {
  const home = mkdtempSync(join(tmpdir(), "am-markdown-home-"));
  writeFileSync(join(home, "todo.md"), "# t\n");
  const saved = process.env.HOME;
  process.env.HOME = home;
  state.calls.length = 0;
  try {
    const view = await open(folder(), () => ({ code: 0, stdout: "wrote ~/todo.md\n", stderr: "" }), "box/t1");
    await until(() => view.marks.length === 1, "the home file");
    assert.deepEqual(state.hcCalls.find((a) => a[0] === "read")?.[1], "box/t1", "the read names the machine's terminal");
    const checks = state.calls.filter((c) => c.kind === "exec" && c.command === "sh");
    assert.equal(checks.length, 1, "one existence check");
    assert.equal(checks[0].on, "box", "the check runs on the terminal's machine");
    assert.ok(checks[0].args.includes("~/todo.md"), "~/ goes to that machine as printed, for its own $HOME");
    assert.deepEqual(view.marks[0], { path: join(home, "todo.md"), rel: view.marks[0].rel, on: "box" });
    assert.match(textOf(view.render(cxFor())), /box/, "the row names the machine");
  } finally {
    process.env.HOME = saved;
  }
});

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const partial = (dir, why = "working") =>
  JSON.stringify({ text: `see ${dir}/NOTES.md\n`, how: "screen", complete: false, why });
const whole = (text) => JSON.stringify({ text, how: "stitched", complete: true, why: null });

test("after a partial read, the menu reads again once the pane stops and lists the whole read's files", async () => {
  const dir = folder();
  writeFileSync(join(dir, "OLD.md"), "# Old\n");
  const view = await open(dir, () => ({ code: 0, stdout: partial(dir) }), "t1", [{ address: "t1", status: "working" }]);
  await until(() => !view.searching && view.marks.length === 1, "the first read");
  assert.equal(view.note, "Pane is working: only paths on screen");
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 500);
  assert.equal(timers[0].cancelled, false);

  const callsBefore = state.hcCalls.length;
  tick();
  assert.equal(state.hcCalls.length, callsBefore);

  state.terminals = [{ address: "t1", status: "idle" }];
  const gate = deferred();
  state.hcAnswer = () => gate.promise;
  tick();
  assert.equal(reads(), 2);
  const [first, second] = state.hcCalls.filter((a) => a[0] === "read");
  assert.deepEqual(first, ["read", "t1", "--lines", "600", "--json"]);
  assert.deepEqual(second, first);
  assert.equal(view.searching, true);
  const searching = textOf(view.render(cxFor()));
  assert.match(searching, /NOTES\.md/);
  assert.match(searching, /Searching…/);
  assert.doesNotMatch(searching, /only paths on screen/);

  gate.resolve({ code: 0, stdout: whole(`older ${dir}/OLD.md\nsee ${dir}/NOTES.md\n`) });
  await until(() => !view.searching && view.marks.length === 2, "the whole read");
  assert.deepEqual(view.marks.map((m) => m.path), [join(dir, "NOTES.md"), join(dir, "OLD.md")]);
  assert.equal(view.note, null);
  const rendered = textOf(view.render(cxFor()));
  assert.match(rendered, /NOTES\.md/);
  assert.match(rendered, /OLD\.md/);
  assert.doesNotMatch(rendered, /Searching…|only paths on screen/);
  assert.ok(timers.every((t) => t.cancelled));

  state.terminals = [{ address: "t1", status: "working" }];
  tick();
  state.terminals = [{ address: "t1", status: "idle" }];
  tick();
  assert.equal(reads(), 2);
});

test("the selected file stays selected when the list is replaced", async () => {
  const dir = folder();
  const notes = join(dir, "NOTES.md");
  const newer = join(dir, "NEW.md");
  writeFileSync(newer, "# New\n");

  const openPartial = async () => {
    const view = await open(dir, () => ({ code: 0, stdout: partial(dir) }), "t1", [{ address: "t1", status: "working" }]);
    await until(() => view.marks.length === 1, "the first row");
    return view;
  };
  const selectNotes = (view) => {
    index(view.render(cxFor()));
    const [, onKeyDown] = nodes.get("menu").calls.find(([name]) => name === "on_key_down");
    for (let i = 0; i < view.rows().length && !view.rows()[view.at]?.md; i++) {
      onKeyDown({ key: "down" }, cxFor());
    }
    assert.equal(view.rows()[view.at]?.md?.path, notes);
  };
  const replace = async (view, text, count) => {
    state.terminals = [{ address: "t1", status: "idle" }];
    state.hcAnswer = () => ({ code: 0, stdout: whole(text) });
    tick();
    await until(() => view.marks.length === count, "the replaced rows");
  };
  const reordered = `see ${notes}\nwrote ${newer}\n`;

  const moved = await openPartial();
  selectNotes(moved);
  await replace(moved, reordered, 2);
  assert.deepEqual(moved.marks.map((m) => m.path), [newer, notes]);
  assert.equal(moved.rows()[moved.at].md.path, notes);

  const omitted = await openPartial();
  selectNotes(omitted);
  const other = [];
  for (let i = 1; i <= 12; i++) {
    const file = join(dir, `F${String(i).padStart(2, "0")}.md`);
    writeFileSync(file, "# File\n");
    other.push(file);
  }
  await replace(omitted, other.join("\n"), 12);
  assert.equal(omitted.marks.length, 12);
  assert.equal(omitted.marks[11].path, notes);
  assert.equal(omitted.rows()[omitted.at].md.path, notes);

  const command = await openPartial();
  assert.equal(command.at, 0);
  await replace(command, reordered, 2);
  assert.equal(command.at, 0);

  const pointer = await openPartial();
  index(pointer.render(cxFor()));
  const beforeRow = nodes.get("mm-0");
  await replace(pointer, reordered, 2);
  herdr.ui.panes = [...herdr.ui.panes, { pane: "p2", tab: "t1", mod: "am-markdown" }];
  beforeRow.click(null, cxFor());
  await until(() => herdr.ui.closed === 1, "the popup to close");
  const split = state.runs.find(([name]) => name === "pane.split");
  assert.equal(split?.[1].props.file, notes);
});

test("closing the menu before the pane stops leaves nothing running", async () => {
  const dir = folder();
  const view = await open(dir, () => ({ code: 0, stdout: partial(dir) }), "t1", [{ address: "t1", status: "working" }]);
  await until(() => view.marks.length === 1 && timers.length === 1 && !timers[0].cancelled, "the row and live timer");
  const staleHandler = timers[0].handler;
  view.close(cxFor());
  assert.ok(timers.every((t) => t.cancelled));
  const callsBefore = state.hcCalls.length;
  const notifiesBefore = notifies;

  state.terminals = [{ address: "t1", status: "idle" }];
  tick();
  staleHandler(cxFor());
  assert.equal(reads(), 1);
  assert.equal(state.hcCalls.length, callsBefore);
  assert.equal(view.marks.length, 1);
  assert.equal(view.note, "Pane is working: only paths on screen");
  assert.equal(notifies, notifiesBefore);
});

test("closing during the re-read drops its answer", async () => {
  const dir = folder();
  writeFileSync(join(dir, "OLD.md"), "# Old\n");
  const view = await open(dir, () => ({ code: 0, stdout: partial(dir) }), "t1", [{ address: "t1", status: "working" }]);
  await until(() => view.marks.length === 1, "the first row");
  state.terminals = [{ address: "t1", status: "idle" }];
  const gate = deferred();
  state.hcAnswer = () => gate.promise;
  tick();
  assert.equal(reads(), 2);
  assert.equal(view.searching, true);

  view.close(cxFor());
  const notifiesBefore = notifies;
  gate.resolve({ code: 0, stdout: whole(`older ${dir}/OLD.md\nsee ${dir}/NOTES.md\n`) });
  await quiesce();
  assert.equal(view.marks.length, 1);
  assert.equal(view.marks[0].path, join(dir, "NOTES.md"));
  assert.equal(view.note, "Pane is working: only paths on screen");
  assert.equal(notifies, notifiesBefore);
});

test("a re-read that fails leaves the first list and its note", async () => {
  const dir = folder();
  writeFileSync(join(dir, "OLD.md"), "# Old\n");
  const answers = [
    () => ({ code: 1, stdout: "", stderr: "no such terminal" }),
    () => Promise.reject(new Error("hc took longer than 30 s and was stopped")),
    () => ({ code: 0, stdout: JSON.stringify({ text: `see ${dir}/OLD.md\n`, how: "screen", complete: false, why: "blocked" }) }),
  ];
  for (const answer of answers) {
    const view = await open(dir, () => ({ code: 0, stdout: partial(dir, "working") }), "t1", [{ address: "t1", status: "working" }]);
    await until(() => view.marks.length === 1, "the first row");
    state.terminals = [{ address: "t1", status: "idle" }];
    state.hcAnswer = answer;
    tick();
    await until(() => !view.searching, "the re-read to finish");
    assert.equal(view.marks.length, 1);
    assert.equal(view.marks[0].path, join(dir, "NOTES.md"));
    const rendered = textOf(view.render(cxFor()));
    assert.match(rendered, /Pane is working: only paths on screen/);
    assert.doesNotMatch(rendered, /Could not read|took longer than 30 s|Pane is blocked/);
    assert.equal(reads(), 2);
    assert.equal(timers.length, 1);
    assert.ok(timers.every((t) => t.cancelled));
    tick();
    assert.equal(reads(), 2);
  }
});

test("the wait is bounded", async () => {
  const dir = folder();
  const working = [{ address: "t1", status: "working" }];
  const workingAnswer = () => ({ code: 0, stdout: partial(dir) });
  const waiting = await open(dir, workingAnswer, "t1", working);
  await until(() => waiting.marks.length === 1, "the first row before the cap");
  for (let i = 0; i < 239; i++) tick();
  assert.ok(timers.some((t) => !t.cancelled));
  assert.equal(reads(), 1);
  tick();
  assert.ok(timers.every((t) => t.cancelled));
  assert.equal(reads(), 1);
  state.terminals = [{ address: "t1", status: "idle" }];
  tick();
  assert.equal(reads(), 1);

  const gone = await open(dir, workingAnswer, "t1", working);
  await until(() => gone.marks.length === 1, "the first row before the terminal leaves");
  state.terminals = [];
  tick();
  assert.ok(timers.every((t) => t.cancelled));
  assert.equal(reads(), 1);

  const unknown = await open(dir, () => ({ code: 0, stdout: partial(dir, null) }), "t1", working);
  await until(() => !unknown.searching, "the partial read with no reason");
  assert.equal(timers.length, 0);
  const full = await open(dir, () => ({ code: 0, stdout: whole(`see ${dir}/NOTES.md\n`) }), "t1", working);
  await until(() => !full.searching, "the whole first read");
  assert.equal(timers.length, 0);
});

// Images (the preview draws them): a printed picture is a row, and its preview copies it under the
// app's folder, because Herdr's image() draws only a path there.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);
const sends = (what) => state.calls.filter((c) => c.kind === "exec" && c.command === "sh" && c.args[1].includes(what)).length;

const previewView = async (file, on = null) => {
  await reset({ props: { file, on }, panes: [] });
  state.calls.length = 0;
  state.appHome = mkdtempSync(join(tmpdir(), "am-markdown-app-"));
  const view = new MdMenu();
  view.init(null, cxFor());
  return view;
};
const drawn = (view) => all(view.render(cxFor())).filter((n) => n.kind === "image").map((n) => n.arg);

test("the menu lists a printed image beside the Markdown, with its own icon", async () => {
  const dir = folder();
  writeFileSync(join(dir, "shot.png"), PNG);
  const pane = { pane: "p1", tab: "t1", terminal: "t1", focused: true, cwd: dir };
  await reset({ props: { tab: "pane", target: { pane: "p1" } }, panes: [pane], printed: `opened ${dir}/NOTES.md\nsaved shot.png and gone.jpg\n` });
  state.focused = { tab: "t1", pane: "p1" };
  const view = new MdMenu();
  view.init(null, cxFor());
  await until(() => view.marks.length === 2, "both files to become rows");
  assert.deepEqual(view.marks.map((m) => m.rel), ["shot.png", "NOTES.md"], "newest first; a missing image stays hidden");
  const tree = view.render(cxFor());
  assert.match(textOf(tree), /Markdown and images in this terminal/);
  const icons = all(tree).filter((n) => n.kind === "svg").map((n) => n.arg);
  assert.ok(icons.includes("mods/workspace-chrome/files.svg"), "the image row has the files icon");
  assert.ok(icons.includes("mods/workspace-chrome/file-text.svg"), "the Markdown row keeps its icon");
});

test("an image preview copies the picture under the app's folder and draws that copy", async () => {
  const dir = folder();
  const file = join(dir, "shot.png");
  writeFileSync(file, PNG);
  const view = await previewView(file);
  await until(() => view.picture, "the copy");
  assert.match(view.picture, /^am-markdown-images\/[0-9a-z]+-[0-9a-z]+\.png$/, "a path relative to the app's folder");
  assert.deepEqual(readFileSync(join(state.appHome, view.picture)), PNG, "the same bytes");
  assert.deepEqual(drawn(view), [view.picture]);
  assert.equal(sends("base64"), 0, "a file on this machine is read, not sent through sh");
});

test("an image on another machine comes as base64 once, and again only when it changes", async () => {
  const dir = folder();
  const file = join(dir, "shot.png");
  writeFileSync(file, PNG);
  const view = await previewView(file, "vps");
  await until(() => view.picture && !view.reading, "the copy");
  assert.deepEqual(readFileSync(join(state.appHome, view.picture)), PNG);
  assert.ok(state.calls.every((c) => c.kind !== "exec" || c.on === "vps"), "every call goes to that machine");
  assert.equal(sends("base64"), 1);
  assert.deepEqual(drawn(view), [view.picture]);

  // The 3-second look: unchanged time and size, nothing sent again.
  tick();
  await until(() => sends("stat") === 2 && !view.reading, "the second look");
  assert.equal(sends("base64"), 1);

  // A new picture (another size): fetched again, and the copy it replaces is removed.
  const first = view.picture;
  const bigger = Buffer.concat([PNG, Buffer.from([5, 6, 7])]);
  writeFileSync(file, bigger);
  tick();
  await until(() => view.picture !== first, "the new copy");
  assert.equal(sends("base64"), 2);
  assert.deepEqual(readFileSync(join(state.appHome, view.picture)), bigger);
  await until(() => !existsSync(join(state.appHome, first)), "the old copy to go");
});

test("a missing or too large image says so in the preview", async () => {
  const dir = folder();
  const gone = await previewView(join(dir, "gone.png"), "vps");
  await until(() => gone.error, "the error");
  assert.equal(gone.error, "File not found");
  assert.match(textOf(gone.render(cxFor())), /File not found/);
  assert.deepEqual(drawn(gone), []);

  const big = join(dir, "big.png");
  writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1));
  const remote = await previewView(big, "vps");
  await until(() => remote.error, "the remote error");
  assert.match(remote.error, /5\.0 MB preview limit/);
  const local = await previewView(big);
  await until(() => local.error, "the local error");
  assert.match(local.error, /5\.0 MB preview limit/);
});
