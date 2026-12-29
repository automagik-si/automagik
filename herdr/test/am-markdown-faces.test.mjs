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
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
const { index, textOf, nodes } = await import(stubs["gpui-kit"]);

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
  assert.match(textOf(view.render(cxFor())), /Markdown in this terminal/);

  // A path the terminal printed but that is not on disk never becomes a row.
  const pane = { pane: "p1", tab: "t1", terminal: "t1", focused: true, cwd: dir };
  await reset({ props: { tab: "pane", target: { pane: "p1" } }, panes: [pane], printed: "see /nope/MISSING.md\n" });
  state.focused = { tab: "t1", pane: "p1" };
  const spent = new MdMenu();
  spent.init(null, cxFor());
  await until(() => spent.note === "No Markdown files in this terminal", "the empty-menu note");
  const empty = textOf(spent.render(cxFor()));
  assert.doesNotMatch(empty, /MISSING\.md/);
  assert.match(empty, /No Markdown files in this terminal/);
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
    assert.doesNotMatch(textOf(bare.render(cxFor())), /No Markdown files/);
  });
}

test("a failed hc read shows its stderr instead of an empty list", async () => {
  const view = await open(folder(), () => ({ code: 1, stdout: "", stderr: "no such terminal" }));
  await until(() => view.note !== null && view.note !== undefined && !view.searching, "the error note");
  assert.match(view.note, /no such terminal/);
  assert.doesNotMatch(view.note, /No Markdown files/);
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

test("a row shows the file's name whole and its folder shortened from the front", async () => {
  const { nameAndFolder } = await import("../mods/am-markdown/marks.js");
  assert.deepEqual(nameAndFolder("CLAUDE.md"), { name: "CLAUDE.md", folder: "" });
  assert.deepEqual(nameAndFolder("docs/a.md"), { name: "a.md", folder: "docs" });
  assert.deepEqual(nameAndFolder("/x.md"), { name: "x.md", folder: "/" });
  assert.deepEqual(nameAndFolder("/data/poc/RESULTADO.md"), { name: "RESULTADO.md", folder: "/data/poc" });
  assert.deepEqual(nameAndFolder("/home/ana/.cache/review/x/RESULTADO.md"), { name: "RESULTADO.md", folder: "…/review/x" });
  assert.deepEqual(nameAndFolder("/Users/ana/notes/a.md"), { name: "a.md", folder: "~/notes" });
  assert.deepEqual(nameAndFolder("/root/a.md"), { name: "a.md", folder: "~" });

  const dir = folder();
  const deep = join(dir, "one", "two", "three", "four");
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "PLAN.md"), "# p\n");
  const view = await open(dir, () => ({ code: 0, stdout: `wrote ${join(deep, "PLAN.md")}\n`, stderr: "" }));
  await until(() => view.marks.length === 1, "the deep file");
  const text = textOf(view.render(cxFor()));
  assert.match(text, /PLAN\.md.*…\/three\/four/, "the name comes first, then the folder's tail");
});

const mermaid = await import("../mods/am-markdown/mermaid.js");
const { all } = await import(stubs["gpui-kit"]);
const FLOW = "flowchart LR\n  A --> B";

// A preview of `text` with a scratch app folder; `answer(blocks)` is what the browser page prints.
async function preview(text, answer) {
  const dir = mkdtempSync(join(tmpdir(), "am-markdown-mermaid-"));
  const file = join(dir, "D.md"), cache = join(dir, "data", "am-markdown");
  mkdirSync(cache, { recursive: true });
  writeFileSync(file, text);
  await reset({ props: { file, on: null }, panes: [] });
  state.appHome = dir;
  state.calls.length = 0;
  state.execAnswer = (command, args) => {
    const html = readFileSync(fileURLToPath(args.at(-1)), "utf8");
    const out = answer(JSON.parse(html.match(/BLOCKS = (.*);\n/)[1]), html);
    return out && { code: 0, stderr: "", stdout: `<pre id="out">${JSON.stringify(out).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>` };
  };
  const view = new MdMenu();
  view.init(null, cxFor());
  await until(() => view.text !== null, "the file to be read");
  return { view, cache, draw: () => index(view.render(cxFor())) };
}
const execs = () => state.calls.filter((c) => c.kind === "exec");
const PIC = { w: 1000, h: 400, png: "data:image/png;base64,AAAA" };

test("a file is split at its closed mermaid fences only", () => {
  const of = (s) => mermaid.parts(s).map((p) => (p.code !== undefined ? ["code", p.code] : ["md", p.md]));
  assert.deepEqual(of("a\n```mermaid\nx\n```\nb"), [["md", "a"], ["code", "x"], ["md", "b"]]);
  assert.deepEqual(of("a\r\n```mermaid\r\nx\r\n```\r\n"), [["md", "a"], ["code", "x"]]);
  assert.deepEqual(of("~~~mermaid\nx\n~~~"), [["code", "x"]]);
  const quoted = "````md\n```mermaid\nx\n```\n````";
  assert.deepEqual(of(quoted), [["md", quoted]], "an example inside another fence is not a diagram");
  assert.deepEqual(of("```mermaid\nx"), [["md", "```mermaid\nx"]], "an open fence (a file being written) stays text");
  assert.notEqual(mermaid.keyOf("x", true), mermaid.keyOf("x", false), "each theme has its own picture");
});

test("a mermaid block is drawn once, from the cache after that, and the text around it stays", async () => {
  const p = await preview(`# Before\n\n\`\`\`mermaid\n${FLOW}\n\`\`\`\n\nAfter`, () => [PIC]);
  assert.match(textOf(p.draw()), /Before.*flowchart LR.*Drawing….*After/s);
  await until(() => Object.keys(p.view.drawn).length === 1, "the picture");
  const root = p.draw();
  const pic = all(root).find((n) => n.kind === "image");
  assert.match(pic.arg, /^data\/am-markdown\/[0-9a-f]{16}\.svg$/, "a path under the app's folder");
  assert.match(textOf(root), /Before.*After/s);
  assert.doesNotMatch(textOf(root), /flowchart/);
  assert.equal(execs().length, 1);
  const again = await mermaid.draw([FLOW], true);
  assert.equal(again[mermaid.keyOf(FLOW, true)].path, pic.arg);
  assert.equal(execs().length, 1, "the cached picture needs no browser");
});

test("a diagram's source can't leave its page's script, and the page can't use the network", async () => {
  const evil = "flowchart LR\n A[\"</script><script>x()</script>\"]";
  let page;
  const p = await preview(`\`\`\`mermaid\n${evil}\n\`\`\``, (blocks, html) => { page = html; assert.deepEqual(blocks, [evil]); return [PIC]; });
  p.draw();
  await until(() => page, "the page");
  assert.equal(page.match(/<\/script>/g).length, 2, "only the page's own two scripts end");
  assert.match(page, /default-src 'none'/);
});

test("a block that can't be drawn keeps its code and says why", async () => {
  const p = await preview(`\`\`\`mermaid\n${FLOW}\n\`\`\``, () => [{ error: "Parse error <line 2>" }]);
  p.draw();
  await until(() => Object.keys(p.view.drawn).length === 1, "the answer");
  assert.match(textOf(p.draw()), /flowchart LR.*Can't draw this diagram: Parse error <line 2>/s);

  const none = await preview(`\`\`\`mermaid\n${FLOW}\n\`\`\``, () => null);
  state.execFault = () => new Error("not installed");
  try {
    none.draw();
    await until(() => Object.keys(none.view.drawn).length === 1, "the refusal");
  } finally { state.execFault = null; }
  assert.match(textOf(none.draw()), /flowchart LR.*Chrome or Edge not found/s);
});

test("a diagram's size: auto shrinks a tall one, - and + step and are kept, a click toggles full size", async () => {
  const p = await preview(`\`\`\`mermaid\n${FLOW}\n\`\`\``, () => [{ ...PIC, h: 2600 }]);
  p.draw();
  await until(() => Object.keys(p.view.drawn).length === 1, "the picture");
  const key = mermaid.keyOf(FLOW, true), zoom = () => state.shared.get("am.markdown.zoom")?.[key];
  assert.match(textOf(p.draw()), /50%/);
  assert.equal(nodes.has("md-auto-0"), false);
  nodes.get("md-more-0").click(null, cxFor());
  assert.equal(zoom(), 0.6);
  assert.match(textOf(p.draw()), /60%.*Auto/);
  nodes.get("md-less-0").click(null, cxFor());
  p.draw();
  nodes.get("md-less-0").click(null, cxFor());
  assert.equal(zoom(), 0.4);
  p.draw();
  nodes.get("md-auto-0").click(null, cxFor());
  assert.equal(zoom(), undefined);
  p.draw();
  nodes.get("md-pic-0").click(null, cxFor());
  assert.equal(zoom(), 1);
  p.draw();
  nodes.get("md-pic-0").click(null, cxFor());
  assert.equal(zoom(), undefined);
});

test("drawing removes the month-old pictures, and only those", async () => {
  const p = await preview(`\`\`\`mermaid\n${FLOW}\n\`\`\``, () => [PIC]);
  const DAY = 86400000, a = "a".repeat(16), b = "b".repeat(16);
  for (const [k, days] of [[a, 31], [b, 29]]) {
    writeFileSync(join(p.cache, `${k}.json`), JSON.stringify({ w: 1, h: 1, path: "x", at: Date.now() - days * DAY }));
    writeFileSync(join(p.cache, `${k}.svg`), "<svg/>");
  }
  writeFileSync(join(p.cache, "notes.json"), "{}");
  p.draw();
  await until(() => Object.keys(p.view.drawn).length === 1, "the picture");
  const left = readdirSync(p.cache);
  assert.equal(left.some((f) => f.startsWith(a)), false);
  assert.ok(left.includes(`${b}.svg`) && left.includes(`${b}.json`) && left.includes("notes.json"));
  assert.equal(left.some((f) => f.endsWith(".html")), false, "the browser's page goes once it is drawn");
});
