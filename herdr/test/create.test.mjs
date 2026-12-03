// The bot form (create.js) under `node --test`, with gpui and herdr stood in for
// (gpui-stub.mjs, form-herdr-stub.mjs): what it lists, what Copy copies, how a save or a
// Start that fails is reported, and that a picture it can't write is not retried.
import { registerHooks } from "node:module";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonLines } from "./log-lines.mjs";
import { scratchProject, scratchRoot } from "./scratch-project.mjs";

const here = (f) => new URL(f, import.meta.url).href;
const stubs = { herdr: here("./form-herdr-stub.mjs"), "fs/promises": here("./fs-stub.mjs"), "gpui-kit": here("./gpui-stub.mjs"), "gpui-base": here("./gpui-stub.mjs") };
const FAKE_APP = new URL("./fake-herdr-app.mjs", import.meta.url).pathname;
const FAKE_AGY = new URL("./fake-agy.mjs", import.meta.url).pathname;
const fromPack = (context) => context.parentURL?.includes("/mods/am-sidebar/");
registerHooks({
  resolve: (specifier, context, next) => (stubs[specifier] && fromPack(context) ? { url: stubs[specifier], shortCircuit: true } : next(specifier, context)),
});
const { state } = await import(stubs.herdr);
const { nodes, textOf, index, all } = await import(stubs["gpui-kit"]);
const { BotForm, FORM_SIZE } = await import("../mods/am-sidebar/create.js");
const { menuError } = await import("../mods/am-sidebar/menuCopy.js");
const { layoutPopup } = await import("./popup-layout.mjs");
const { hcFileOps } = await import("./hc-file-ops.mjs");

const look = (character, colour) => ({ character, colour });
const MAIN = { id: "b-mainaaaaaa", name: "orch", kind: "main", look: look("octopus", "deepseek"), role: "", instructions: "", agent: "claude" };
const OMP = { id: "b-ompaaaaaaa", name: "pi-bot", kind: "member", look: look("hex", "sky"), role: "r", instructions: "", agent: "omp", model: "kimi-k3" };
const KIMI = { id: "b-kimiaaaaaa", name: "kimi-bot", kind: "member", look: look("gem", "rose"), role: "r", instructions: "", agent: "kimi" };
const AGENTS = [
  { key: "claude", name: "Claude Code", installed: true, icon: "icons/claude.svg", tint: false },
  { key: "omp", name: "Oh My Pi", installed: true, icon: "icons/pi.svg", tint: true },
  { key: "kimi", name: "Kimi", installed: false, icon: "icons/kimi.svg", tint: false },
  { key: "amp", name: "Amp", installed: false, icon: "icons/amp.svg", tint: false },
  { key: "antigravity", name: "Antigravity", installed: false, icon: null, tint: false },
];
// The fixture with Antigravity's installed flag set, no duplicate entry.
const withAntigravity = (installed) => AGENTS.map((a) => (a.key === "antigravity" ? { ...a, installed } : a));

function makeCx() {
  const cx = {
    pending: [], spawns: 0, notifies: 0, clip: null,
    spawn(fn) { cx.spawns += 1; const p = Promise.resolve().then(() => fn(cx)); cx.pending.push(p); return p; },
    notify() { cx.notifies += 1; },
    write_to_clipboard(text) { cx.clip = text; },
    stop_propagation() {},
  };
  cx.settle = async () => { for (let i = 0; i < 100 && cx.pending.length; i += 1) await Promise.allSettled(cx.pending.splice(0)); };
  return cx;
}

let root, project;
beforeEach((t) => {
  root = scratchRoot(t, "hb-create-");
  project = scratchProject(root, "proj");
  state.appHome = join(root, "app");
  state.notes = [];
  state.closed = [];
  state.runs = [];
  state.spaces = [];
  state.focused = null;
  state.pickFolder = null;
  state.terminals = [];
  state.agents = AGENTS;
  delete state.agentsOn;
  delete state.execAnswer;
  state.hcAnswer = () => ({ code: 0, stdout: "{}", stderr: "" });
  state.offline = new Set();
  state.calls = [];
  state.hcCalls = [];
  state.trimExec = false;
});

const seed = (bots, extra = {}) => writeFileSync(join(project, ".herdr/bots.json"), `${JSON.stringify({ version: 1, categories: [], bots, ...extra }, null, 2)}\n`);
// The pack's Antigravity model cache (modelCache.js) in the test app home: opening a form on
// Antigravity then reads this list and never runs the host's agy. A test that deletes it and
// puts a fake agy on PATH watches the one refresh.
const seedAgModels = (models = [{ id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" }, { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" }],
  at = new Date().toISOString()) => {
  mkdirSync(join(state.appHome, "automagik-herdr"), { recursive: true });
  writeFileSync(join(state.appHome, "automagik-herdr/antigravity-models.json"), JSON.stringify({ version: 1, source: "agy models", at, models }));
};
const stored = () => JSON.parse(readFileSync(join(project, ".herdr/bots.json"), "utf8"));
async function open(props) {
  const cx = makeCx();
  const form = new BotForm({ overlay: "o9", project, ...props }, cx);
  await cx.settle();
  return { form, cx, draw: () => index(form.render(cx)), click: async (id) => { nodes.get(id).click(null, cx); await cx.settle(); } };
}

test("FORM_SIZE is the mockup's 1000 x 840", () => {
  assert.deepEqual(FORM_SIZE, { width: 1000, height: 840 });
});

test("Runs on: installed agents only, plus the bot's own agent when it isn't installed", async () => {
  seed([MAIN, KIMI]);
  const { draw } = await open({ form: "create" });
  draw();
  assert.ok(nodes.has("bot-agent-claude") && nodes.has("bot-agent-omp"));
  assert.ok(!nodes.has("bot-agent-kimi") && !nodes.has("bot-agent-amp"));
  const e = await open({ form: "edit", bot: KIMI.id });
  e.draw();
  assert.ok(nodes.has("bot-agent-kimi"), "the bot's own agent stays shown");
  assert.equal(nodes.get("bot-agent-kimi").props.opacity, 0.45);
  assert.ok(!nodes.has("bot-agent-amp"));
});

test("Runs on: gemini is never offered; a gemini bot opens on Antigravity", async () => {
  state.agents = [...withAntigravity(false),
    { key: "gemini", name: "Gemini", installed: true, icon: "icons/gemini.svg", tint: false }];
  const GEM = { ...KIMI, id: "b-gemaaaaaaa", name: "gem-bot", agent: "gemini" };
  seedAgModels();
  seed([MAIN, GEM]);
  const { draw } = await open({ form: "create" });
  draw();
  assert.ok(!nodes.has("bot-agent-gemini"), "installed, but retired");
  const e = await open({ form: "edit", bot: GEM.id });
  e.draw();
  assert.ok(!nodes.has("bot-agent-gemini"));
  assert.ok(nodes.has("bot-agent-antigravity"), "the mapped agent is the bot's own");
});

test("Runs on: the pack's agents fill in what knownAgents misses (#793), installed or not", async () => {
  seed([MAIN]);
  const { form } = await open({ form: "create" });
  form.programFile = async () => "/fake/bin/agy";
  const merged = await form.withPackAgents([{ key: "claude", name: "Claude Code", installed: true, icon: "icons/claude.svg" }]);
  assert.deepEqual(merged.find((a) => a.key === "antigravity"), { key: "antigravity", name: "Antigravity", installed: true, icon: null, tint: false });
  assert.equal(merged.find((a) => a.key === "claude").icon, "icons/claude.svg", "Herdr's own entry is kept");
  assert.deepEqual(merged.map((a) => a.key).sort(), ["antigravity", "claude"], "antigravity is the only pack agent added");
  form.programFile = async () => null;
  const dim = await form.withPackAgents([]);
  assert.equal(dim.find((a) => a.key === "antigravity").installed, false, "not installed: shown dimmed when it is the bot's own");
  assert.equal(new Set(dim.map((a) => a.key)).size, dim.length, "no duplicates");
  // Use a fixture-specific program name so lookup cannot pick up an installed agy.
  delete form.programFile;
  const early = join(root, "early");
  const later = join(root, "later bin");
  const put = (dir, mode) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "agy-809"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "agy-809"), mode);
  };
  put(early, 0o644);
  put(later, 0o755);
  const pathBefore = process.env.PATH;
  process.env.PATH = `${early}:${later}`;
  try {
    state.calls = [];
    assert.equal(await form.programFile("agy-809-missing"), null, "nowhere: null");
    assert.equal(state.calls.filter((call) => call.kind === "exec").length, 0, "missing candidates need no probe");
    assert.equal(await form.programFile(join(later, "agy-809")), join(later, "agy-809"), "an explicit executable path is kept");
    if (existsSync("/bin/test")) {
      state.calls = [];
      assert.equal(await form.programFile("agy-809"), join(later, "agy-809"), "the 0644 file is passed; the later folder, with a space, has the one that runs");
      assert.equal(await form.programFile(join(early, "agy-809")), null, "an explicit path that is not executable is a miss");
      assert.ok(!state.calls.some((c) => c.kind === "exec" && String(c.command).endsWith("/agy-809")), "the check never runs the program");
    }
    // The probe cannot run (no /bin/test on this system): the exists answer is kept.
    state.execFault = (command) => (command === "/bin/test" ? new Error("spawn /bin/test ENOENT") : null);
    assert.equal(await form.programFile("agy-809"), join(early, "agy-809"), "an existing file still counts when the probe throws");
  } finally {
    delete state.execFault;
    process.env.PATH = pathBefore;
  }
});

test("Antigravity (#793): the pin list is the cached agy models, never the settings label", async () => {
  state.agents = withAntigravity(true);
  const AG = { ...MAIN, id: "b-agyaaaaaaa", name: "ag-bot", kind: "member", lead: MAIN.id, agent: "antigravity" };
  seedAgModels();
  seed([MAIN, AG]);
  const { form, draw } = await open({ form: "edit", bot: AG.id });
  draw();
  assert.ok(nodes.has("bot-pin"));
  form.pop = "models";
  draw();
  const labels = ["bot-pin-1", "bot-pin-2"].map((id) => nodes.get(id)?.calls.find(([call]) => call === "accessibility_label")?.[1]);
  assert.deepEqual(labels, ["gemini-4-argon-high", "claude-sonnet-5-5-high"]);
  assert.ok(!labels.includes("Gemini 4 Argon (High)"), "the settings label is the Default, never a pin");
});

test("Antigravity (#793): a missing model cache is refreshed once with `agy models`, then read from the app home", async (t) => {
  const bin = join(root, "later bin");
  mkdirSync(bin, { recursive: true });
  const exe = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); };
  exe(join(bin, "agy"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`);
  // #809: an earlier PATH folder holds an agy that is not executable; the scan passes it.
  const shadow = join(root, "shadow bin");
  mkdirSync(shadow, { recursive: true });
  writeFileSync(join(shadow, "agy"), "#!/bin/sh\nexit 9\n");
  chmodSync(join(shadow, "agy"), 0o644);
  const before = process.env.PATH;
  process.env.PATH = `${existsSync("/bin/test") ? `${shadow}:` : ""}${bin}:${before}`;
  t.after(() => { process.env.PATH = before; });
  state.agents = withAntigravity(true);
  const AG = { ...MAIN, id: "b-agyaaaaaaa", name: "ag-bot", kind: "member", lead: MAIN.id, agent: "antigravity" };
  seed([MAIN, AG]);
  const { form } = await open({ form: "edit", bot: AG.id });
  const info = form.modelInfo("antigravity");
  assert.ok(info.models.includes("gemini-4-argon-high") && info.models.includes("claude-opus-5-5-high"));
  const cache = JSON.parse(readFileSync(join(state.appHome, "automagik-herdr/antigravity-models.json"), "utf8"));
  assert.ok(cache.models.some((m) => m.id === "claude-opus-5-5-high"), "the fixture list was written");
  const call = state.calls.find((c) => c.kind === "exec" && c.args?.[0] === "models");
  assert.ok(call, "agy models ran");
  assert.equal(call.command, join(bin, "agy"), "the resolved absolute path, as the CLI resolves it");
  // A second form in the same session reads the file: no second `agy models`.
  const execs = () => state.calls.filter((c) => c.kind === "exec" && c.args?.[0] === "models").length;
  assert.equal(execs(), 1);
  await open({ form: "edit", bot: AG.id });
  assert.equal(execs(), 1, "once per session");
  assert.deepEqual(readdirSync(join(state.appHome, "automagik-herdr")).filter((n) => n.startsWith("antigravity-models.json")),
    ["antigravity-models.json"], "the form's temp file was moved into place");

  // #809: exercise both Herdr rejecting exec and the real /bin/mv returning a non-zero exit.
  t.after(() => { delete state.execFault; });
  for (const result of ["exec rejects", "mv exits non-zero"]) {
    state.appHome = join(root, result);
    state.calls = [];
    const dir = join(state.appHome, "automagik-herdr");
    const otherTemp = "antigravity-models.json.tmp-unrelated";
    const rejects = result === "exec rejects";
    if (rejects) seedAgModels([{ id: "old-model", label: "Old Model" }], "2000-01-01T00:00:00.000Z");
    else mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, otherTemp), "another refresh");
    state.execFault = (command, [from, to]) => {
      if (command !== "/bin/mv") return;
      if (rejects) return new Error("mv was ended");
      // A directory of the same name inside the destination makes mv refuse the move.
      mkdirSync(join(to, from.split("/").pop()), { recursive: true });
    };
    const { form: failed } = await open({ form: "edit", bot: AG.id });
    delete state.execFault;
    const moves = state.calls.filter((c) => c.kind === "exec" && c.command === "/bin/mv");
    assert.equal(moves.length, 1, result);
    assert.match(moves[0].args[0], /antigravity-models\.json\.tmp-\d+-\d+-[a-z0-9]+$/);
    assert.equal(failed.modelsWhy, "the model cache couldn't be written", result);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes(".tmp-")), [otherTemp], result);
    assert.equal(readFileSync(join(dir, otherTemp), "utf8"), "another refresh", result);
    if (rejects) {
      assert.ok(failed.modelInfo("antigravity").models.includes("old-model"), "the old list stays");
    } else {
      assert.deepEqual(readdirSync(moves[0].args[1]), [moves[0].args[0].split("/").pop()], "only the blocking folder is at the destination");
    }
  }
});

test("Antigravity (#793): a slow refresh updates both forms and preserves edits typed while it runs", async (t) => {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const release = join(root, "agy-release");
  const agy = join(bin, "agy");
  // The fake agy waits for the test's release file: the refresh is held while the person types.
  writeFileSync(agy, `#!/bin/sh\ni=0\nwhile [ ! -e "${release}" ] && [ $i -lt 1500 ]; do sleep 0.02; i=$((i + 1)); done\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`);
  chmodSync(agy, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  t.after(() => { process.env.PATH = before; });
  state.agents = withAntigravity(true).filter((a) => a.key === "antigravity");
  const AG = { ...MAIN, id: "b-agyaaaaaaa", name: "ag-bot", kind: "member", lead: MAIN.id, agent: "antigravity" };
  seed([MAIN, AG]);

  for (const mode of ["create", "edit"]) {
    state.appHome = join(root, `app-${mode}`);
    state.calls = [];
    seedAgModels([{ id: "old-model", label: "Old Model" }], "2000-01-01T00:00:00.000Z");
    const cx = makeCx();
    const form = new BotForm({ overlay: "o9", project, form: mode, bot: AG.id }, cx);
    const refreshing = () => state.calls.some((call) => call.command === agy && call.args?.[0] === "models");
    try {
      // Wait for the call itself; the 10 s ceiling is only a net against a hang.
      const until = Date.now() + 10_000;
      while (!refreshing() && Date.now() < until) await new Promise((go) => setTimeout(go, 10));
      assert.ok(refreshing(), `${mode}: agy started`);
      if (mode === "edit") {
        assert.ok(form.initial, "the edit form snapshotted before the refresh");
        form.inputs.name.type("typed-while-refreshing", cx);
      }
      assert.deepEqual(form.modelInfo("antigravity").models, ["old-model"], `${mode}: memoize the old list during refresh`);
    } finally {
      writeFileSync(release, "go");
      await cx.settle();
      rmSync(release);
    }
    assert.ok(form.modelInfo("antigravity").models.includes("claude-opus-5-5-high"), `${mode}: the refreshed list is used`);
    if (mode === "edit") {
      index(form.render(cx));
      nodes.get("bot-save").click(null, cx);
      await cx.settle();
      assert.equal(stored().bots.find((b) => b.id === AG.id).name, "typed-while-refreshing", "the typed name was not lost to the snapshot");
    }
  }
});

test("Runs on: a knownAgents() failure is shown, not swallowed", async () => {
  seed([MAIN]);
  Object.defineProperty(state, "agents", { configurable: true, get() { throw new Error("no program table"); } });
  try {
    const { form, draw } = await open({ form: "create" });
    assert.match(textOf(draw()), /couldn't list its coding agents \(no program table\)/);
    assert.ok(form.agentsError);
  } finally {
    Object.defineProperty(state, "agents", { configurable: true, writable: true, value: AGENTS });
  }
});

test("a stored pin can be cleared when the agent lists no models", async () => {
  seed([MAIN, OMP]);
  const { form, draw, click } = await open({ form: "edit", bot: OMP.id });
  draw();
  assert.ok(nodes.has("bot-pin"), "the pin control shows for a stored pin");
  form.pop = "models";
  draw();
  await click("bot-pin-0"); // Default
  assert.equal(form.s.pin, "");
  draw();
  assert.ok(!nodes.has("bot-pin"), "no list and no pin: no control");
});

test("Copy copies only a line the form would save; a refused one shows why", async () => {
  seed([MAIN]);
  const { form, cx, draw, click } = await open({ form: "create" });
  draw();
  await click("bot-copy");
  assert.equal(cx.clip, null);
  assert.equal(form.error, "Not copied: Give the bot a name.");
  form.inputs.name.type("qa", cx);
  draw();
  await click("bot-copy");
  assert.match(cx.clip, /^am create --name=qa /);
  // The model is read once per agent, not on every render.
  assert.ok(form.models.has("claude"));
});

test("a refused write says Not saved once", async () => {
  // An entry parseBots leaves out (a bad id) stays in the raw copy, so checkBots refuses the write.
  seed([MAIN, { id: "x", name: "broken", kind: "member" }]);
  const { form, cx, draw, click } = await open({ form: "create" });
  form.inputs.name.type("qa", cx);
  draw();
  await click("bot-save");
  assert.match(form.error, /^Not saved: x: id is not b- plus 10 base32 characters/);
  assert.doesNotMatch(form.error, /Not saved: Not saved/);
});

test("Create & start: a Start that throws after the save says Saved, not started", async () => {
  seed([MAIN]);
  const { form, cx, draw, click } = await open({ form: "create" });
  form.inputs.name.type("qa", cx);
  draw();
  Object.defineProperty(state, "terminals", { configurable: true, get() { throw new Error("terminals gone"); } });
  try {
    await click("bot-save-start");
  } finally {
    Object.defineProperty(state, "terminals", { configurable: true, writable: true, value: [] });
  }
  assert.match(form.error, /^Saved, not started: /);
  assert.ok(stored().bots.some((b) => b.name === "qa"), "the bot was saved");
  draw();
  assert.ok(!nodes.has("bot-save") && !nodes.has("bot-save-start"), "not offered a second time");
  assert.deepEqual(state.closed, []);
});

test("a character picture that can't be written is not retried, and one notice names the folder", async () => {
  seed([MAIN]);
  writeFileSync(join(root, "app"), "a file where the app home should be");
  const { form, cx, draw, click } = await open({ form: "create" });
  const spawns = cx.spawns;
  assert.equal(state.notes.length, 1);
  assert.match(state.notes[0].body, new RegExp(`${root}/app/am-sidebar-pets`));
  assert.ok(form.petsFailed.size > 0 && form.pets.size === 0);
  // Redraws and a new colour: no endless retry, no second notice.
  draw(); draw();
  await cx.settle();
  assert.equal(cx.spawns, spawns);
  draw();
  await click("bot-colour-rose");
  assert.ok(cx.spawns <= spawns + 1);
  assert.equal(state.notes.length, 1);
});

test("character pictures are written under the app home outside mods/ and drawn", async () => {
  seed([MAIN]);
  const { form } = await open({ form: "create" });
  assert.ok(form.pets.size >= 22);
  const file = [...form.pets][0];
  assert.match(readFileSync(join(root, "app/am-sidebar-pets", file), "utf8"), /^<svg /);
});

test("the mockup's six icons are SVG files under the app home, drawn tinted with svg()", async () => {
  seed([MAIN]);
  const { form, draw } = await open({ form: "create" });
  for (const name of ["folder", "clock", "shuffle", "chevron", "close", "copy"]) {
    assert.match(readFileSync(join(root, "app/am-sidebar-pets", `ui-${name}.svg`), "utf8"), /^<svg [^>]*stroke="currentColor"/, name);
  }
  const drawn = all(draw()).filter((n) => n.kind === "svg" && /^am-sidebar-pets\/ui-/.test(n.arg));
  assert.deepEqual([...new Set(drawn.map((n) => n.arg))].sort(),
    ["chevron", "clock", "close", "copy", "folder", "shuffle"].map((n) => `am-sidebar-pets/ui-${n}.svg`));
  assert.ok(drawn.every((n) => /^#[0-9a-f]{6}$/i.test(n.props.color)), "each one tinted");
  assert.ok(form.pets.has("ui-close.svg"));
});

test("Rank chips (A16): shown for a member, picked into the save and the copied line; None clears", async () => {
  seed([MAIN]);
  const { form, cx, draw, click } = await open({ form: "create" });
  form.inputs.name.type("qa", cx);
  draw();
  assert.ok(nodes.has("bot-rank-none") && nodes.has("bot-rank-tester") && nodes.has("bot-rank-fixer") && !nodes.has("bot-rank-main"));
  await click("bot-rank-tester");
  draw();
  await click("bot-copy");
  assert.match(cx.clip, / --rank=tester /);
  await click("bot-rank-none");
  draw();
  await click("bot-copy");
  assert.doesNotMatch(cx.clip, /--rank/);
  await click("bot-rank-fixer");
  draw();
  await click("bot-copy");
  assert.match(cx.clip, / --rank=fixer /);
  await click("bot-rank-pm");
  draw();
  await click("bot-save");
  assert.equal(stored().bots.find((b) => b.name === "qa").rank, "pm");
});

test("Rank chips are not offered for the main bot", async () => {
  seed([]);
  const { draw } = await open({ form: "create" });
  draw();
  assert.ok(!nodes.has("bot-rank-none"));
});

test("Code bot toggle (#774): defaults on, toggles into the copied line and save, and edits back to on", async () => {
  seed([MAIN]);
  const { form, cx, draw, click } = await open({ form: "create" });
  form.inputs.name.type("writer", cx);
  draw();
  assert.ok(nodes.has("bot-code"));
  assert.equal(form.s.code, true);
  await click("bot-copy");
  assert.doesNotMatch(cx.clip, /--code/);
  await click("bot-code");
  assert.equal(form.s.code, false);
  draw();
  await click("bot-copy");
  assert.match(cx.clip, / --code=false /);
  await click("bot-save");
  const writer = stored().bots.find((b) => b.name === "writer");
  assert.equal(writer.code, false);

  const edited = await open({ form: "edit", bot: writer.id });
  edited.draw();
  assert.equal(edited.form.s.code, false);
  await edited.click("bot-code");
  assert.equal(edited.form.s.code, true);
  edited.draw();
  await edited.click("bot-copy");
  assert.match(edited.cx.clip, / --code=true /);
  await edited.click("bot-save");
  assert.equal(stored().bots.find((b) => b.id === writer.id).code, true);
});

test("toggles #848: code and planned change independently and keep their accessible labels", async () => {
  seed([MAIN]);
  const { form, draw, click } = await open({ form: "create" });
  draw();
  const label = (id) => nodes.get(id)?.calls.find(([call]) => call === "accessibility_label")?.[1];
  assert.equal(label("bot-code"), "Code bot (worker instruction in Git projects)");
  assert.equal(label("bot-planned"), "Planned for a later wave");
  assert.equal(form.s.code, true);
  assert.equal(form.s.planned, false);
  await click("bot-planned");
  assert.equal(form.s.planned, true);
  assert.equal(form.s.code, true);
  draw();
  await click("bot-code");
  assert.equal(form.s.code, false);
  assert.equal(form.s.planned, true);
  draw();
  await click("bot-planned");
  assert.equal(form.s.planned, false);
  assert.equal(form.s.code, false);
});

test("Bot settings (pick) with no bot: one New bot line that opens the Create form and closes the list", async () => {
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  seed([]);
  const { draw, click } = await open({ form: "pick" });
  draw();
  assert.ok(nodes.has("pick-new"));
  assert.equal(textOf(nodes.get("bot-form-body")), "New bot");
  state.opened = [];
  await click("pick-new");
  assert.deepEqual(state.opened, [{ mod: "am-sidebar", kind: "dialog", modal: true, ...FORM_SIZE, props: { form: "create" } }]);
  assert.deepEqual(state.closed, ["o9"]);
});

test("Bot settings (pick) with bots: the bots with Edit / Start, no New bot line", async () => {
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  seed([MAIN, OMP]);
  const { draw } = await open({ form: "pick" });
  draw();
  assert.ok(!nodes.has("pick-new"));
  assert.ok(nodes.has(`pick-${MAIN.id}`) && nodes.has(`edit-${OMP.id}`) && nodes.has(`start-${OMP.id}`));
});

test("Start in Bot settings with no space on the project: one space opened, waited for on the form's timer, the bot sent there", async () => {
  // Start runs the CLI with the place the sidebar picked; this scratch app home has no CLI, so
  // only that call is checked (the CLI's own start is tested in cli.test.mjs).
  // The stand-in answers "no window", so requestSpace falls back to run("space.new").
  const appBin = join(root, "app-bin");
  const appState = join(root, "herdr-app.json");
  const appLog = join(root, "herdr-app.log");
  mkdirSync(appBin);
  writeFileSync(join(appBin, "herdr-app"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_APP}" "$@"\n`, { mode: 0o755 });
  writeFileSync(appState, JSON.stringify({ down: true }));
  writeFileSync(appLog, "");
  const saved = {
    PATH: process.env.PATH,
    HERDR_APP_FAKE_STATE: process.env.HERDR_APP_FAKE_STATE,
    HERDR_APP_FAKE_LOG: process.env.HERDR_APP_FAKE_LOG,
  };
  state.calls = [];
  // Herdr shows the space a little after space.new.
  state.runFault = (name) => {
    if (name === "space.new") setTimeout(() => { state.spaces = [{ id: "s5", folder: project, machine: null, active: true, tabs: [{ id: "t5", active: true }] }]; }, 30);
  };
  seed([MAIN]);
  // Its space closed: the project is found as a remembered one.
  state.shared.set("am.sidebar.projects", [{ key: project, machine: null }]);
  try {
    process.env.PATH = `${appBin}:${saved.PATH}`;
    process.env.HERDR_APP_FAKE_STATE = appState;
    process.env.HERDR_APP_FAKE_LOG = appLog;
    const { cx, draw, click } = await open({ form: "pick" });
    cx.timer = { after(ms, fn) { setTimeout(() => fn(cx), ms); } };
    draw();
    await click(`start-${MAIN.id}`);
  } finally {
    state.runFault = null;
    state.shared.delete("am.sidebar.projects");
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.equal(state.runs.filter(([name]) => name === "space.new").length, 1);
  const cli = state.calls.find((c) => c.kind === "exec" && c.args.includes("start")).args;
  assert.deepEqual(cli.slice(cli.indexOf("--space"), cli.indexOf("--space") + 2), ["--space", "s5"]);
  assert.equal(cli.includes("--tab"), false, "a tab of its own: no --tab");
  assert.deepEqual(readJsonLines(appLog).map((c) => c.slice(0, 2)), [["do", "space.new"]], "the test's own herdr-app answered no window, not the host's");
});

test("Attach with no bot keeps its message (the New bot line is the pick list's alone)", async () => {
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  seed([]);
  const { draw } = await open({ form: "attach", terminal: "t1" });
  draw();
  assert.ok(!nodes.has("pick-new"));
  assert.match(textOf(nodes.get("bot-form-body")), /No bots on this computer yet/);
});

// ---- #239, #241, #397: the list popups keep their content's height and paint a scrollbar ----

// A popup is as tall as its content, its height only the most (Herdr's openOverlay). Live,
// a size_full scroll area measured 0 there: overflow_y_scrollbar's wrapper (#239) and #327's
// relative wrapper (#397) drew only the title and Cancel. A flex_1().min_h(0) scroll area,
// a flex item itself, keeps the items' height (#239's fix). The bar is placed beside it (#241):
// a relative flex column that shrinks to the popup holds the area, in flow, and a Scrollbar
// paired with it by name, the only absolute element. This checks how the body is built; the
// layout tests below lay it out (popup-layout.mjs).
const builds = (node) => node.calls.map(([name]) => name);
for (const [mode, extra] of [["menu", { bot: OMP.id, name: OMP.name, terminal: "t3" }], ["pick", {}], ["attach", { terminal: "t1" }]]) {
  test(`${mode} popup: the body scrolls in flow with a bar paired by name, so its items have a height (#239, #241)`, async () => {
    state.spaces = [{ id: "s1", folder: project, machine: null }];
    seed([MAIN, OMP]);
    const { draw } = await open({ form: mode, planned: false, machine: null, live: null, ...extra });
    const tree = all(draw());
    const area = nodes.get("bot-form-body");
    assert.equal(area.kind, "div", "the scroll area, not the bar, carries the id");
    const body = builds(area);
    assert.ok(body.includes("overflow_y_scroll"), "the body scrolls past the popup's height");
    assert.ok(!body.includes("overflow_y_scrollbar"), "no scrollbar wrapper: it collapses to 0 in a popup");
    for (const call of ["flex_1", "min_h"]) assert.ok(body.includes(call), `the area has ${call}: a flex item, sized by its items`);
    assert.ok(!body.includes("size_full") && !body.includes("h_full"), "no percentage height: it measures 0 in a popup (#397)");
    assert.ok(!body.includes("absolute"), "the area stays in flow, so its items' height reaches the popup");
    assert.ok(textOf(area).length > 0, "items are drawn in the body");

    const bars = tree.filter((n) => n.kind.startsWith("scrollbar"));
    assert.equal(bars.length, 1, "one bar");
    const [bar] = bars;
    assert.equal(bar.kind, "scrollbar-y", "a vertical bar");
    assert.equal(bar.arg, "bot-form-body", "keyed to the scroll area");
    assert.equal(bar.id, undefined, "the bar takes no id, so the name stays the area's");
    assert.ok(builds(bar).includes("absolute") && builds(bar).includes("inset_0"), "the bar fills its wrapper");

    const wrapper = tree.find((n) => n.kids.some((k) => k?.__node === area));
    assert.ok(wrapper.kids.some((k) => k?.__node === bar), "the bar sits beside the area");
    assert.equal(wrapper.kind, "v_flex", "a flex column, so the area's flex_1 and min_h(0) apply");
    const wraps = builds(wrapper);
    for (const call of ["relative", "flex_1", "min_h"]) assert.ok(wraps.includes(call), `the wrapper has ${call}`);
    assert.ok(!wraps.includes("absolute"), "the wrapper stays in flow");
    const form = nodes.get("bot-form");
    assert.ok(form.kids.some((k) => k?.__node === wrapper), "the wrapper is the popup's body");
    assert.equal(form.kids.length, mode === "menu" ? 2 : 3, "title, body, and footer where needed");
  });
}

// ---- #397: laid out, the popups show every item of a short list and scroll a long one ----

// Herdr's popup sizes (main.js openBotForm): the menu 380 x 640, the Bots list and Attach 360
// high at the most; the Attach dialog from the command palette is a set 0.85 of the window.
const MAX = { menu: 640, pick: 360, attach: 360 };
const ROWS = { menu: /^menu-(?!.*-divider$)/, pick: /^pick-b-/, attach: /^pick-b-/ };
const rowIds = (mode) => [...nodes.keys()].filter((id) => ROWS[mode].test(id));
const many = Array.from({ length: 20 }, (_, i) => ({ ...OMP, id: `b-many${String(i).padStart(6, "0")}`, name: `bot-${i}` }));
async function laidOut(mode, extra, bots, size) {
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  seed(bots);
  const { draw } = await open({ form: mode, planned: false, machine: null, live: null, ...extra });
  const root = draw();
  return layoutPopup(root, size, nodes);
}
const MODES = [["menu", { bot: OMP.id, name: OMP.name, terminal: "t3" }], ["pick", {}], ["attach", { terminal: "t1" }]];

for (const [mode, extra] of MODES) {
  test(`${mode} popup, short list: as tall as its items, and every item row has its height (#397)`, async () => {
    const pop = await laidOut(mode, extra, [MAIN, OMP], { height: MAX[mode] });
    const ids = rowIds(mode);
    assert.ok(ids.length > 0, "the list has item rows");
    const area = pop.box("bot-form-body");
    assert.ok(area.h > 0, `the scroll area has a height (got ${area.h})`);
    assert.equal(area.h, pop.contentOf("bot-form-body"), "the area is as tall as its items: nothing scrolls");
    assert.ok(pop.height < MAX[mode], `the popup is as tall as its content, under ${MAX[mode]} (got ${pop.height})`);
    for (const id of ids) assert.equal(pop.box(id).visible, 30, `${id} shows its 30 px`);
    if (mode === "menu") assert.equal(pop.box("delete-divider").visible, 1, "the Delete divider shows");
  });
}

test("pick popup, long list: held at 360, the area scrolls and the bar spans it (#241, #397)", async () => {
  const pop = await laidOut("pick", {}, [MAIN, ...many], { height: MAX.pick });
  assert.equal(pop.height, MAX.pick, "the popup stops at its height");
  const area = pop.box("bot-form-body");
  const form = nodes.get("bot-form");
  const [title, wrapper, footer] = form.kids.map((k) => pop.box(k));
  assert.equal(title.h, 42);
  assert.ok(footer.h > 0, "the footer and its Cancel stay");
  assert.equal(area.h, MAX.pick - 2 - title.h - footer.h, "the area takes what the title and footer leave");
  assert.ok(pop.contentOf("bot-form-body") > area.h, "its items are taller than it: it scrolls");
  const ids = rowIds("pick");
  assert.equal(pop.box(ids[0]).visible, 30, "the first rows show");
  assert.equal(pop.box(ids.at(-1)).visible, 0, "the last rows are scrolled to, not squeezed");
  const bar = all(form.kids[1]).find((n) => n.kind === "scrollbar-y");
  assert.deepEqual([pop.box(bar).y, pop.box(bar).h], [wrapper.y, wrapper.h], "the bar spans the area's wrapper");
  assert.equal(wrapper.h, area.h);
});

test("menu popup lower than its items: the area shrinks to it and scrolls (#397)", async () => {
  const pop = await laidOut("menu", MODES[0][1], [MAIN, OMP], { height: 150 });
  assert.equal(pop.height, 150);
  const area = pop.box("bot-form-body");
  assert.ok(area.h > 0 && area.h < pop.contentOf("bot-form-body"), `it scrolls (area ${area.h}, items ${pop.contentOf("bot-form-body")})`);
  assert.equal(pop.box("menu-start").visible, 30, "the first item shows");
});

test("Attach as a dialog of a set height: the area fills it (#239)", async () => {
  const pop = await laidOut("attach", { terminal: "t1" }, [MAIN, OMP], { height: 700, fixed: true });
  const [title, , footer] = nodes.get("bot-form").kids.map((k) => pop.box(k));
  assert.equal(pop.box("bot-form-body").h, 700 - 2 - title.h - footer.h);
});

test("pick popup: a long bot name truncates, so Edit / Start / Restart stay in the popup (#239)", async () => {
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  seed([MAIN]);
  const { draw } = await open({ form: "pick" });
  draw();
  const name = nodes.get(`pick-${MAIN.id}`).kids[0].__node;
  assert.equal(textOf(name), MAIN.name);
  assert.ok(builds(name).includes("truncate") && builds(name).includes("min_w"), "the name can shrink");
  assert.ok(!builds(name).includes("flex_none"), "a fixed-width name pushes the buttons out");
});

// The owner's case: a folder outside git (child) under a folder holding another project's
// bots.json (repos). `project` is the parent here, seeded with its main bot.
function underParent() {
  rmSync(join(project, ".git"), { recursive: true, force: true });
  const child = join(project, "child");
  mkdirSync(child);
  return child;
}
const kindWhy = (kind) => nodes.get(`bot-kind-${kind}`)?.props.tooltip ?? null;

test("a folder picked outside git is its own project, even under another project's folder: Main bot, saved there", async () => {
  seed([MAIN]);
  const parentBefore = readFileSync(join(project, ".herdr/bots.json"), "utf8");
  const child = underParent();
  state.pickFolder = child;
  const { form, cx, draw, click } = await open({ form: "create", project: undefined });
  draw();
  assert.match(textOf(nodes.get("bot-project")), /Pick a project…/);
  await click("bot-project");
  assert.equal(form.key, child);
  assert.equal(form.s.kind, "main", "a new project's first bot is its main bot");
  draw();
  assert.equal(kindWhy("main"), null, "Main bot is offered");
  assert.equal(kindWhy("member"), "A project's first bot is its main bot.");
  form.inputs.name.type("Child", cx);
  draw();
  await click("bot-save");
  assert.equal(form.error, null);
  const saved = JSON.parse(readFileSync(join(child, ".herdr/bots.json"), "utf8"));
  assert.deepEqual(saved.bots.map((b) => [b.name, b.kind]), [["Child", "main"]]);
  assert.equal(readFileSync(join(project, ".herdr/bots.json"), "utf8"), parentBefore, "the parent project is untouched");
});

test("a focused space whose folder is gone is not keyed: the form asks for the project", async () => {
  seed([MAIN]);
  state.spaces = [{ id: "s1", name: "gone", folder: join(project, "gone") }];
  state.focused = { space: "s1" };
  const { form, draw } = await open({ form: "create", project: undefined });
  draw();
  assert.ok(!form.key);
  assert.match(textOf(nodes.get("bot-project")), /Pick a project…/);
  assert.ok(!nodes.has("bot-project-parent") && !nodes.has("bot-project-own"));
});

test("a focused folder under another project's folder is offered both ways, never assumed", async () => {
  seed([MAIN]);
  const child = underParent();
  state.spaces = [{ id: "s1", name: "child", folder: child }];
  state.focused = { space: "s1" };
  const { form, draw, click } = await open({ form: "create", project: undefined });
  draw();
  assert.ok(!form.key, "the parent's project is not assumed");
  assert.equal(textOf(nodes.get("bot-project-parent")), "proj (parent project)");
  assert.equal(textOf(nodes.get("bot-project-own")), "Make child its own project");
  await click("bot-project-own");
  assert.equal(form.key, child);
  assert.equal(form.s.kind, "main");
  draw();
  assert.ok(!nodes.has("bot-project-parent"), "the choice is gone once made");
  // Picking the parent instead: a member of its team, as before.
  const again = await open({ form: "create", project: undefined });
  again.draw();
  await again.click("bot-project-parent");
  assert.equal(again.form.key, project);
  assert.equal(again.form.s.kind, "member");
});

test("a focused folder with its own bots.json, or in a git worktree, is keyed with no question", async (t) => {
  seed([MAIN]);
  const child = underParent();
  mkdirSync(join(child, ".herdr"), { recursive: true });
  writeFileSync(join(child, ".herdr/bots.json"), `${JSON.stringify({ version: 1, categories: [], bots: [] })}\n`);
  state.spaces = [{ id: "s1", name: "child", folder: child }];
  state.focused = { space: "s1" };
  const own = await open({ form: "create", project: undefined });
  own.draw();
  assert.equal(own.form.key, child);
  assert.ok(!nodes.has("bot-project-parent"));
  // A worktree of a repository keys to its main checkout (Decision 15), unchanged.
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  mkdirSync(repo);
  g("init", "-q");
  g("commit", "-q", "--allow-empty", "-m", "init");
  g("worktree", "add", "-q", "-b", "wt", wt);
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const tree = await open({ form: "create", project: undefined });
  tree.draw();
  assert.equal(tree.form.key, repo);
  assert.ok(!nodes.has("bot-project-own"));
});

// #234, RFC 0014 Q16: a focused worktree space's edit is written in that worktree; the project
// (and what the sidebar reads) stays its main checkout.
test("from a focused worktree space, the form saves into the worktree's bots.json, never the main checkout's", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  mkdirSync(join(repo, ".herdr"), { recursive: true });
  const mainPath = join(repo, ".herdr/bots.json");
  writeFileSync(mainPath, `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`);
  g("init", "-q");
  g("add", ".");
  g("commit", "-q", "-m", "bots");
  g("worktree", "add", "-q", "-b", "wt", wt);
  const mainText = readFileSync(mainPath, "utf8");
  const wtPath = join(wt, ".herdr/bots.json");
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const first = await open({ form: "create", project: undefined });
  first.draw();
  assert.equal(first.form.key, repo, "the project is the main checkout");
  assert.equal(first.form.dir, wt, "the edit is written in the worktree");
  first.form.inputs.name.type("qa", first.cx);
  first.draw();
  // Before saving: where it goes and when the sidebar shows it; no Create & start (bots start
  // from the main checkout's file, which gets the bot only once merged).
  assert.match(textOf(nodes.get("bot-where")), /^Edits this branch only\. Merge to main for the sidebar to use it\./);
  assert.ok(nodes.has("bot-save") && !nodes.has("bot-save-start"));
  await first.click("bot-save");
  assert.equal(first.form.error, null);
  // After: the form stays open, saying so, with only Close (the sidebar won't show qa yet).
  assert.deepEqual(state.closed, []);
  first.draw();
  assert.match(textOf(nodes.get("bot-where")), /^Saved to this branch only\./);
  assert.equal(textOf(nodes.get("bot-cancel")), "Close");
  assert.ok(!nodes.has("bot-save"), "not offered a second time");
  assert.deepEqual(JSON.parse(readFileSync(wtPath, "utf8")).bots.map((b) => b.name), ["orch", "qa"]);
  assert.equal(readFileSync(mainPath, "utf8"), mainText, "the main checkout's file is untouched");
  assert.equal(g("status", "--porcelain"), "");
  // A second form from the same space starts from the worktree's file, whose text the save checks.
  const second = await open({ form: "create", project: undefined });
  second.form.inputs.name.type("ops", second.cx);
  second.draw();
  await second.click("bot-save");
  assert.equal(second.form.error, null);
  assert.deepEqual(JSON.parse(readFileSync(wtPath, "utf8")).bots.map((b) => b.name), ["orch", "qa", "ops"]);
  assert.equal(readFileSync(mainPath, "utf8"), mainText);
  // The main checkout's own space: its file, as before.
  state.spaces = [{ id: "s3", name: "repo", folder: repo }];
  state.focused = { space: "s3" };
  const home = await open({ form: "create", project: undefined });
  assert.equal(home.form.dir, repo);
  home.form.inputs.name.type("dev", home.cx);
  home.draw();
  await home.click("bot-save");
  assert.equal(home.form.error, null);
  assert.deepEqual(JSON.parse(readFileSync(mainPath, "utf8")).bots.map((b) => b.name), ["orch", "dev"]);
  // A folder picked from the project chip decides, over the focused worktree space.
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const picked = await open({ form: "create", project: undefined });
  state.pickFolder = repo;
  picked.draw();
  await picked.click("bot-project");
  assert.equal(picked.form.key, repo);
  assert.equal(picked.form.dir, repo, "the main checkout, picked: written there");
  picked.draw();
  assert.ok(!nodes.has("bot-where") && nodes.has("bot-save-start"), "the main checkout's form is as before");
  // Edit, from the worktree space, of a bot the main checkout has and the worktree's file hasn't:
  // the refusal names both files.
  const late = { ...MAIN, id: "b-lateaaaaaa", name: "late", kind: "member" };
  writeFileSync(mainPath, `${JSON.stringify({ version: 1, categories: [], bots: [MAIN, late] }, null, 2)}\n`);
  const edit = await open({ form: "edit", bot: late.id, project: repo });
  assert.match(edit.form.error, /This bot is on the main branch\. Update this branch from main/);
});

test("a worktree space whose main checkout's bots.json isn't committed: the form warns its pull would stop on it", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  mkdirSync(repo);
  g("init", "-q");
  g("commit", "-q", "--allow-empty", "-m", "init");
  g("worktree", "add", "-q", "-b", "wt", wt);
  mkdirSync(join(repo, ".herdr"), { recursive: true });
  writeFileSync(join(repo, ".herdr/bots.json"), `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`);
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const f = await open({ form: "create", project: undefined });
  f.draw();
  assert.equal(f.form.dir, wt);
  assert.match(textOf(nodes.get("bot-where")), /Commit or discard the bot file changes/);
});

// #332, a follow-up to #234: a pull stops on the main checkout's committed bots.json too once
// it has local changes, not only on an untracked one; the form warns for either.
test("a worktree space whose main checkout's bots.json has local changes: the form warns its pull would stop on it", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  const mainPath = join(repo, ".herdr/bots.json");
  const committed = `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`;
  mkdirSync(join(repo, ".herdr"), { recursive: true });
  writeFileSync(mainPath, committed);
  g("init", "-q");
  g("add", ".");
  g("commit", "-q", "-m", "bots");
  g("worktree", "add", "-q", "-b", "wt", wt);
  // An edit made on the main checkout (allowed by design), not committed: the file is tracked.
  writeFileSync(mainPath, `${JSON.stringify({ version: 1, categories: [], bots: [MAIN, OMP] }, null, 2)}\n`);
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const f = await open({ form: "create", project: undefined });
  f.draw();
  assert.equal(f.form.dir, wt);
  assert.match(textOf(nodes.get("bot-where")), /Commit or discard the bot file changes/);
  // Committed and clean, the main checkout's file draws no warning.
  writeFileSync(mainPath, committed);
  const clean = await open({ form: "create", project: undefined });
  clean.draw();
  assert.match(textOf(nodes.get("bot-where")), /^Edits this branch only\. Merge to main for the sidebar to use it\./);
  assert.doesNotMatch(textOf(nodes.get("bot-where")), /before pulling/);
});

// #332 low: a committed bots.json deleted in the main checkout's working tree without staging
// (` D`) is said as deleted; the pull restores it with the worktree's version, it doesn't stop.
test("a worktree space whose main checkout's bots.json is deleted: the form says the pull restores it", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  const mainPath = join(repo, ".herdr/bots.json");
  mkdirSync(join(repo, ".herdr"), { recursive: true });
  writeFileSync(mainPath, `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`);
  g("init", "-q");
  g("add", ".");
  g("commit", "-q", "-m", "bots");
  g("worktree", "add", "-q", "-b", "wt", wt);
  g("config", "rebase.autoStash", "false");
  rmSync(mainPath);
  assert.equal(g("status", "--porcelain"), " D .herdr/bots.json\n");
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const f = await open({ form: "create", project: undefined });
  f.draw();
  assert.equal(f.form.dir, wt);
  const where = textOf(nodes.get("bot-where"));
  assert.match(where, /The bot file was deleted on your main checkout\./);
  assert.match(where, /Restore it before pulling/);
  assert.doesNotMatch(where, /modified|has local changes|isn't committed|stops on it|autoStash/);
});

// #665: with rebase.autoStash=true git stashes the unstaged deletion and lets the rebase pull
// through; the stash apply then conflicts (UD), so the form says that instead of "refuses".
test("a worktree space with rebase.autoStash on: the form says the deleted bots.json is stashed", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  const mainPath = join(repo, ".herdr/bots.json");
  mkdirSync(join(repo, ".herdr"), { recursive: true });
  writeFileSync(mainPath, `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`);
  g("init", "-q");
  g("add", ".");
  g("commit", "-q", "-m", "bots");
  g("worktree", "add", "-q", "-b", "wt", wt);
  g("config", "pull.rebase", "true");
  g("config", "rebase.autoStash", "true");
  rmSync(mainPath);
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const f = await open({ form: "create", project: undefined });
  f.draw();
  const where = textOf(nodes.get("bot-where"));
  assert.match(where, /The bot file was deleted on your main checkout\./);
  assert.doesNotMatch(where, /refuses the pull until/);
});

// #665: a staged deletion ("1 D.") is not "modified": committing it turns the pull into
// modify/delete. The form says to restore and commit the file, or unstage the deletion.
test("a worktree space whose main checkout staged its bots.json deletion: the form says restore or unstage", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  const mainPath = join(repo, ".herdr/bots.json");
  mkdirSync(join(repo, ".herdr"), { recursive: true });
  writeFileSync(mainPath, `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`);
  g("init", "-q");
  g("add", ".");
  g("commit", "-q", "-m", "bots");
  g("worktree", "add", "-q", "-b", "wt", wt);
  g("rm", "-q", ".herdr/bots.json");
  assert.match(g("status", "--porcelain=v2"), /^1 D\. /m);
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const f = await open({ form: "create", project: undefined });
  f.draw();
  const where = textOf(nodes.get("bot-where"));
  assert.match(where, /The bot file was deleted on your main checkout\./);
  assert.doesNotMatch(where, /has local changes|isn't committed|is deleted:/);
});

// #626: Herdr's exec may return stdout trimmed, turning v1's unstaged " D" into "D "; the
// porcelain=v2 read keeps the state field explicit, so the form still says deleted.
test("a trimmed status answer still reads the main checkout's deleted bots.json (porcelain v2)", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  const mainPath = join(repo, ".herdr/bots.json");
  mkdirSync(join(repo, ".herdr"), { recursive: true });
  writeFileSync(mainPath, `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`);
  g("init", "-q");
  g("add", ".");
  g("commit", "-q", "-m", "bots");
  g("worktree", "add", "-q", "-b", "wt", wt);
  rmSync(mainPath);
  assert.equal(g("status", "--porcelain"), " D .herdr/bots.json\n");
  state.trimExec = true; // what a Herdr whose exec trims stdout gives the rule
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const f = await open({ form: "create", project: undefined });
  f.draw();
  assert.equal(f.form.dir, wt);
  const where = textOf(nodes.get("bot-where"));
  assert.match(where, /The bot file was deleted on your main checkout\./);
  assert.doesNotMatch(where, /has local changes|isn't committed/);
});

// #626: a committed deletion leaves porcelain empty, yet the pull ends in modify/delete; the
// form warns about that conflict too.
test("a worktree space whose main checkout has committed its bots.json deletion: the form warns the pull conflicts", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  mkdirSync(join(repo, ".herdr"), { recursive: true });
  writeFileSync(join(repo, ".herdr/bots.json"), `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`);
  g(repo, "init", "-q");
  g(repo, "add", ".");
  g(repo, "commit", "-q", "-m", "bots");
  g(repo, "worktree", "add", "-q", "-b", "wt", wt);
  // The worktree commits its change; main commits the deletion of the same file.
  writeFileSync(join(wt, ".herdr/bots.json"), `${JSON.stringify({ version: 1, categories: [], bots: [MAIN, OMP] }, null, 2)}\n`);
  g(wt, "add", ".");
  g(wt, "commit", "-q", "-m", "worktree bots");
  g(repo, "rm", "-q", ".herdr/bots.json");
  g(repo, "commit", "-q", "-m", "delete bots");
  assert.equal(g(repo, "status", "--porcelain"), "");
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const f = await open({ form: "create", project: undefined });
  f.draw();
  assert.equal(f.form.dir, wt);
  const where = textOf(nodes.get("bot-where"));
  assert.match(where, /The bot file was deleted on your main checkout\./);
  assert.doesNotMatch(where, /isn't committed|has local changes|is deleted: a merge pull/);
});

// #626 F1: a main checkout that never had bots.json is not a committed deletion: the pull only
// adds the worktree's file, so the form does not warn.
test("a worktree space whose main checkout never had a bots.json: the form does not warn", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  mkdirSync(repo);
  g(repo, "init", "-q");
  g(repo, "commit", "-q", "--allow-empty", "-m", "init");
  g(repo, "worktree", "add", "-q", "-b", "wt", wt);
  mkdirSync(join(wt, ".herdr"), { recursive: true });
  writeFileSync(join(wt, ".herdr/bots.json"), `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`);
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const f = await open({ form: "create", project: undefined });
  f.draw();
  assert.equal(f.form.dir, wt);
  assert.doesNotMatch(textOf(nodes.get("bot-where")), /before pulling/);
});

// #626 F1: main deleted bots.json before the worktree branched: the merge base has no file, so
// the form does not warn; the merge only adds the worktree's file.
test("a worktree space whose main deleted bots.json before branching: the form does not warn", async (t) => {
  const repo = join(root, "repo");
  const wt = join(root, "repo-wt");
  const g = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  mkdirSync(join(repo, ".herdr"), { recursive: true });
  writeFileSync(join(repo, ".herdr/bots.json"), `${JSON.stringify({ version: 1, categories: [], bots: [MAIN] }, null, 2)}\n`);
  g(repo, "init", "-q");
  g(repo, "add", ".");
  g(repo, "commit", "-q", "-m", "bots");
  g(repo, "rm", "-q", ".herdr/bots.json");
  g(repo, "commit", "-q", "-m", "delete bots");
  g(repo, "worktree", "add", "-q", "-b", "wt", wt);
  mkdirSync(join(wt, ".herdr"), { recursive: true });
  writeFileSync(join(wt, ".herdr/bots.json"), `${JSON.stringify({ version: 1, categories: [], bots: [MAIN, OMP] }, null, 2)}\n`);
  state.spaces = [{ id: "s2", name: "wt", folder: wt }];
  state.focused = { space: "s2" };
  const f = await open({ form: "create", project: undefined });
  f.draw();
  assert.equal(f.form.dir, wt);
  assert.doesNotMatch(textOf(nodes.get("bot-where")), /before pulling/);
});

// ---- #85: the pick and attach lists draw the sidebar's known bots at once ----

test("Bot settings (pick) draws the sidebar's known bots before discovery answers, then the fresh list", async () => {
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  seed([MAIN, OMP]);
  const cx = makeCx();
  const known = [{ key: project, machine: null, file: { version: 1, categories: [], bots: [MAIN] } },
    { key: "/x/elsewhere", machine: "box", file: { version: 1, categories: [], bots: [KIMI] } }];
  const form = new BotForm({ overlay: "o9", form: "pick", known }, cx);
  index(form.render(cx)); // before cx.settle(): nothing has answered yet
  assert.doesNotMatch(textOf(nodes.get("bot-form-body")), /Finding bots/);
  assert.ok(nodes.has(`pick-${MAIN.id}`), "the known bot shows at once");
  assert.ok(nodes.has(`pick-${KIMI.id}`), "a linked machine's project shows too");
  assert.match(textOf(nodes.get("bot-form-body")), /ELSEWHERE · box/);
  assert.ok(nodes.has(`edit-${KIMI.id}`) && nodes.has(`start-${KIMI.id}`) && nodes.has(`restart-${KIMI.id}`), "Edit, Start and Restart there");
  assert.ok(nodes.has(`start-${MAIN.id}`));
  await cx.settle();
  index(form.render(cx));
  assert.ok(nodes.has(`pick-${MAIN.id}`) && nodes.has(`pick-${OMP.id}`), "the refreshed list replaces it");
});

test("Attach draws the sidebar's known bots at once too; with nothing known it still says it is looking", async () => {
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  seed([MAIN]);
  const cx = makeCx();
  const form = new BotForm({ overlay: "o9", form: "attach", terminal: "t1", known: [{ key: project, machine: null, file: { bots: [MAIN] } }] }, cx);
  index(form.render(cx));
  assert.ok(nodes.has(`pick-${MAIN.id}`));
  await cx.settle();
  const bare = new BotForm({ overlay: "o9", form: "attach", terminal: "t1" }, makeCx());
  assert.match(textOf(index(bare.render(cx))), /Finding bots/, "no known list (an older caller): as before");
});

// ---- #85: a bot row's menu ----

// The CLI as runCli runs it (sh <app home>/mods/am-sidebar/bin/run.sh <cli> <args> --json): a
// stand-in that logs its arguments and prints `answer` (exits `code`).
function fakeCli(answer, code = 0, stderr = "") {
  const bin = join(state.appHome, "mods/am-sidebar/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "answer.json"), JSON.stringify(answer));
  writeFileSync(join(bin, "error.txt"), stderr);
  writeFileSync(join(bin, "run.sh"), `shift\nprintf '%s\\n' "$*" >> "${bin}/args.log"\ncat "${bin}/answer.json"\ncat "${bin}/error.txt" >&2\nexit ${code}\n`);
  return () => readFileSync(join(bin, "args.log"), "utf8").trim().split("\n");
}
const menu = (extra = {}) => open({ form: "menu", bot: OMP.id, name: OMP.name, planned: false, machine: null, terminal: null, live: null, ...extra });

const editAndHistory = ["Edit bot…", "History ▸"];
const switchAgent = "Switch agent / model… ▸";
const runningRows = ["Open pane", "Restart", "New conversation", switchAgent, "Stop", ...editAndHistory, "Unlink pane", "Delete…"];
const stopPin = "fakecore/t5/1";
for (const [name, props, expected] of [
  ["running", { live: "t5", deletePin: stopPin, terminal: "t3" }, runningRows],
  ["stopped", { terminal: "t3" }, ["Start", switchAgent, "Link focused pane", ...editAndHistory, "Delete…"]],
  ["label-only", { focus: "t5", terminal: "t3" }, ["Open pane", "Restart", switchAgent, ...editAndHistory, "Delete…"]],
  ["no attachment evidence yet", { live: "t5" }, runningRows.filter((row) => row !== "Stop")],
  ["planned", { planned: true, live: "t5", deletePin: stopPin }, [...editAndHistory, "Delete…"]],
  ["linked-online", { machine: "vm", live: "vm/t5", deletePin: stopPin }, runningRows],
  ["linked label-only", { machine: "vm", focus: "vm/t5" }, ["Open pane", "Restart", switchAgent, ...editAndHistory, "Delete…"]],
  ["linked-stopped", { machine: "vm", terminal: "vm/t3" }, ["Start", switchAgent, "Link focused pane", ...editAndHistory, "Delete…"]],
  ["linked-offline", { machine: "vm", stale: true, live: "vm/t5", deletePin: stopPin }, ["History ▸"]],
  ["paired Hermes", { live: "t5", deletePin: stopPin, hermes: { profile: "default" } }, ["Open pane", "Restart", "Stop", ...editAndHistory, "Unlink pane", "Delete…"]],
  ["stopped paired Hermes", { terminal: "t3", hermes: { profile: "default" } }, ["Start", "Link focused pane", ...editAndHistory, "Delete…"]],
]) {
  test(`PR 5 ordered menu rows for a ${name} bot`, async () => {
    state.terminals = [{ address: props.terminal, state: "live", program: { agent: true } }];
    const { draw } = await menu(props);
    const rows = all(draw()).filter((n) => n.click).map(textOf);
    assert.deepEqual(rows, expected);
  });
}

for (const machine of [null, "vm"]) {
  test(`menu Stop on ${machine ?? "this computer"} calls the CLI once and refreshes`, async () => {
    const terminal = machine ? "vm/t5" : "t5";
    const stopped = !machine;
    const args = fakeCli({ id: OMP.id, stopped, ...(stopped ? { terminal } : { running: false }) });
    const { draw, click } = await menu({ machine, live: terminal, deletePin: stopPin });
    draw();
    await click("menu-stop");
    const on = machine ? " --machine vm" : "";
    assert.deepEqual(args(), [`stop ${OMP.id} --project ${project}${on} --expect-pane ${stopPin} --json`]);
    assert.deepEqual(state.runs, [["am-sidebar.refresh", undefined]]);
    assert.deepEqual(state.closed, ["o9"]);
    assert.equal(state.notes.at(-1)?.body, stopped ? `Stopped ${OMP.name}.` : `${OMP.name} isn't running.`);
  });
}

test("menu Stop retries separately for work and helpers, retaining the pane pin", async () => {
  // checkRmIdle and checkRmStop in automagik-herdr.mjs, with the test bot's name and helper count.
  const working = `${OMP.name} is working. Wait for an idle pane or pass --force to stop it now.`;
  const helpers = "2 helper panes will also stop. Pass --confirm-helpers to confirm.";
  const args = fakeCli({ refused: "working", error: working }, 1, `am: ${working}`);
  const { draw, click } = await menu({ machine: "vm", live: "vm/t5", deletePin: stopPin });
  draw();
  await click("menu-stop");
  assert.match(textOf(draw()), /The bot is working\. Stopping it now will interrupt its work\./);
  assert.equal(textOf(nodes.get("menu-stop-force")), "Stop anyway");
  assert.equal(nodes.has("bot-copy-recovery"), false);
  fakeCli({ refused: "helpers", helpers: 2, error: helpers }, 1, `am: ${helpers}`);
  await click("menu-stop-force");
  const body = textOf(draw());
  assert.match(body, /2 helper panes will also stop\./);
  assert.doesNotMatch(body, /--|b-ompaaaaaaa|\/proj/);
  assert.equal(textOf(nodes.get("menu-stop-helpers")), "Stop with its helpers");
  assert.equal(nodes.has("bot-copy-recovery"), false);
  fakeCli({ id: OMP.id, stopped: true, terminal: "vm/t5" });
  await click("menu-stop-helpers");
  const command = `stop ${OMP.id} --project ${project} --machine vm --expect-pane ${stopPin}`;
  assert.deepEqual(args(), [
    `${command} --json`, `${command} --force --json`, `${command} --force --confirm-helpers --expect-helpers 2 --json`,
  ]);
});

for (const [refused, error, copy] of [
  // rmPaneChanged in automagik-herdr.mjs.
  ["pane-changed", "The bot's pane changed. Check the bot and try again.", "The bot's pane changed. Reopen its menu to try again."],
  // assertOwner in actOnBotAttachment in automagik-herdr.mjs.
  ["pane-owner", "The pane may belong to another bot. Nothing was changed.", "This pane or one of its helpers may belong to another bot. Check the panes before stopping."],
  // assertNoUnboundRmPane in automagik-herdr.mjs, with the stop-only suffix.
  ["unbound-pane", "The pane is running without an attachment record, so it cannot be stopped from here. Stop it in its own terminal.",
    "Another pane carries this bot's name but isn't linked to it. Stop that pane in its own terminal."],
  // pane action error after appendLinkedDetach fails in automagik-herdr.mjs.
  ["detach-failed", "The pane was stopped, but its attachment couldn't be closed. Couldn't detach the pane on its machine. Check its attachment and try again.",
    "The pane stopped, but its link couldn't be cleared. Check the bot's pane before trying again."],
]) {
  test(`menu Stop maps ${refused} to plain copy without offering the failed command`, async () => {
    fakeCli({ refused, error, ...(refused === "detach-failed" ? { paneAction: "stopped" } : {}) }, 1, `am: ${error}`);
    const { form, draw, click } = await menu({ live: "t5", deletePin: stopPin });
    draw();
    await click("menu-stop");
    assert.equal(form.error, copy);
    assert.doesNotMatch(textOf(draw()), /--|b-ompaaaaaaa|\/proj/);
    for (const id of ["menu-stop-force", "menu-stop-helpers", "bot-copy-recovery"]) assert.equal(nodes.has(id), false, id);
  });
}

test("menu Stop interrupted by Herdr offers a pinned terminal retry", async () => {
  fakeCli(null, 143);
  const { cx, form, draw, click } = await menu({ live: "t5", deletePin: stopPin });
  draw();
  await click("menu-stop");
  assert.equal(form.error, `Herdr was interrupted while stopping ${OMP.name}. Check the panes before retrying from a terminal.`);
  draw();
  assert.equal(textOf(nodes.get("bot-copy-recovery")), "Copy command");
  await click("bot-copy-recovery");
  assert.equal(cx.clip, `am stop ${OMP.id} --project ${project} --expect-pane ${stopPin}`);
});

test("PR 5 closed linked Hermes menu omits headers and permanent notes", async () => {
  const { draw, click } = await menu({ machine: "vm", live: "vm/t5", hermes: { profile: "default" } });
  fakeCli({});
  assert.doesNotMatch(textOf(draw()), /\b(?:RUN|INSPECT|Cancel)\b|Hermes Bot Chat|recorded by this computer/);
  await click("menu-inspect");
  assert.match(textOf(draw()), /Events recorded on this computer\. No history yet\./);
});

function seedQueue(...entries) {
  const data = join(state.appHome, "automagik-herdr");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "queued-restarts.json"), JSON.stringify(entries));
}

test("PR 5 menu actions retain their single CLI invocation and cancellation uses the local queue", async () => {
  seed([MAIN, OMP]);
  state.spaces = [{ id: "s1", folder: project }];
  const calls = fakeCli({ terminal: "t5", canceled: true });
  for (const [action, props, args] of [
    ["start", {}, ["start", OMP.id, "--project", project, "--space", "s1"]],
    ["restart", { live: "t5" }, ["restart", OMP.id, "--project", project]],
    ["restart-fresh", { live: "t5" }, ["restart", OMP.id, "--project", project, "--fresh"]],
    ["attach", { terminal: "t3" }, ["attach", OMP.id, "t3", "--project", project]],
    ["detach", { live: "t5" }, ["detach", OMP.id, "--project", project]],
    ["inspect", {}, ["history", OMP.id, "--project", project]],
    ["inspect", { machine: "vm" }, ["history", OMP.id, "--project", project, "--machine", "vm"]],
    ["cancel-restart", { live: "t5" }, ["restart", "--cancel", OMP.id, "--project", project]],
  ]) {
    state.terminals = [{ address: "t3", state: "live", program: { agent: true } }];
    if (action === "cancel-restart") seedQueue({ botId: OMP.id, project });
    const before = state.calls.length;
    const { draw, click } = await menu(props);
    draw();
    assert.ok(nodes.has(`menu-${action}`), action);
    await click(`menu-${action}`);
    assert.deepEqual(state.calls.slice(before).filter((call) => call.command === "env").map((call) => call.args.slice(4)),
      [[...args, "--json"]], action);
    assert.equal(calls().at(-1), [...args, "--json"].join(" "));
  }
});

for (const [name, props, patch, shown] of [
  ["another bot", {}, { botId: MAIN.id }, false],
  ["another project", {}, { project: "/another/project" }, false],
  ["linked", { machine: "vm", live: "vm/t5" }, {}, false],
  ["planned", { planned: true }, {}, false],
  ["stopped", { live: null }, {}, false],
  ["another pane", {}, { terminal: "t6" }, false],
  ["another pane generation", {}, { created_ms: 101 }, false],
  ["unknown pane generation", { liveCreated: null }, {}, false],
  ["launching", {}, { launch: { at: 1 } }, false],
  ["replaced", {}, { replacement: { terminal: "t6" } }, false],
  ["matching", {}, {}, true],
  ["matching label-only", { live: null, focus: "t5", focusCreated: 100 }, {}, true],
  ["legacy", {}, { terminal: undefined, created_ms: undefined }, true],
]) {
  test(`PR 5 repair Cancel queued restart with queue or bot state: ${name}`, async () => {
    seedQueue({ botId: OMP.id, project, terminal: "t5", created_ms: 100, ...patch });
    (await menu({ live: "t5", liveCreated: 100, ...props })).draw();
    assert.equal(nodes.has("menu-cancel-restart"), shown);
  });
}

// Diagnostic fixtures below copy the indicated lines of mods/am-sidebar/bin/automagik-herdr.mjs.
const pinnedModelCopy = "The bot's agent doesn't list the saved model kimi-k3. Choose another model or use the default in Edit bot.";
const partialStartError = (project) =>
  `vm/t8 runs, but its attach row wasn't written (disk full): attach it with am attach ${OMP.id} vm/t8 --machine vm --project ${project}`; // 6735–6736
const duplicateStartError = "pi-bot has duplicate live labels in vm/t5, vm/t6; inspect those panes before starting or restarting."; // 2170
const startTimeoutError = "hc run on vm didn't answer within 15 s; vm/t8 may be a worker still starting on a chosen agent home (its launch in automagik-herdr/workers.jsonl is unresolved); it can't be a Bot's seat. It was left as it is."; // 6693–6699, 15877
const treeTurnError = "hc get t7 failed (offline): --tree can't tell whether it is mid-turn. Nothing was started."; // 8365, 8388

for (const action of ["stop", "delete"]) {
  test(`#2300 menu ${action} keeps the unreachable machine and its cause`, async () => {
    seed([MAIN, OMP]);
    // remoteKeyOf's CliError and fake-hc's execUnanswered message.
    const error = "vm can't be reached: vm stopped answering";
    const calls = fakeCli({ refused: "machine-unreachable", error }, 1, `am: ${error}\n`);
    const { draw, click } = await menu({ machine: "vm", live: "vm/t5", deletePin: stopPin });
    draw();
    await click(`menu-${action}`);
    if (action === "delete") {
      draw();
      await click("delete-stop");
    }
    assert.ok(textOf(draw()).includes("Herdr couldn't reach vm (vm stopped answering). Check the connection and try again."));
    assert.equal(nodes.has("bot-copy-recovery"), false);
    assert.equal(calls().length, 1);
  });
}

test("#2301 Stop omits empty parentheses when the linked machine's cause cleans to nothing", async () => {
  seed([MAIN, OMP]);
  // unreachable at automagik-herdr.mjs:882, with a punctuation-only hc message.
  const error = "vm can't be reached: .";
  fakeCli({ refused: "machine-unreachable", error }, 1, `am: ${error}\n`);
  const { draw, click } = await menu({ machine: "vm", live: "vm/t5", deletePin: stopPin });
  draw();
  await click("menu-stop");
  const text = textOf(draw());
  assert.ok(text.includes("Herdr couldn't reach vm. Check the connection and try again."), text);
});

for (const save of [false, true]) {
  test(`#2301 ${save ? "Save & start" : "Start"} offers the CLI's deadline recovery command`, async (t) => {
    seed([MAIN, OMP]);
    state.agentsOn = { vm: [AGENTS[0]] };
    state.timeoutProbe = "honours";
    t.after(() => { delete state.timeoutProbe; });
    t.mock.method(console, "error", () => {});
    fakeCli({ models: [], accepted: [] });
    const { cx, draw, click } = await menu({ machine: "vm", agent: OMP.agent });
    draw();
    if (save) {
      await click("menu-restart-on");
      draw();
      await click("menu-switch-agent-claude");
      draw();
    }
    // tooLate at automagik-herdr.mjs:6100–6106 and cmdEdit's wrapper at 4105.
    const prefix = save ? "Saved, but couldn't start: " : "";
    const space = save ? " (the space it opened, sp-new1, stays, with only its shell)" : "";
    const error = `${prefix}Only 0 s of this Herdr's 30 s limit for the sidebar's programs was left, and starting ${OMP.name} `
      + `on vm needs ${save ? 16 : 20} s to finish once its pane starts, so nothing was started${space}. `
      + `Start it from a terminal: am start ${OMP.id} --project ${project} --machine vm`;
    fakeCli({ refused: "start-deadline", error, ...(save ? { saved: true } : {}) }, 1, `am: ${error}\n`);
    await click(save ? "menu-switch-start" : "menu-start");
    const text = textOf(draw());
    assert.equal(textOf(nodes.get("bot-copy-recovery")), "Copy command");
    assert.ok(text.includes(`${prefix}Herdr ran out of time before it could start the bot.`), text);
    assert.equal(text.includes("The space Herdr opened stays open with only its shell."), save, text);
    assert.doesNotMatch(text, /--project|--machine|b-ompaaaaaaa|sp-new1/);
    assert.ok(!text.includes(project), text);
    await click("bot-copy-recovery");
    assert.equal(cx.clip, error.split("Start it from a terminal: ")[1]);
  });
}

test("#2300 Delete describes a second pane whose launch folder can't be confirmed", async () => {
  seed([MAIN, OMP]);
  // linkedPaneProject in automagik-herdr.mjs.
  const error = "vm/t9's launch folder cannot be confirmed.";
  fakeCli({ refused: "launch-folder-unverified", error }, 1, `am: ${error}\n`);
  const { draw, click } = await menu({ machine: "vm", live: "vm/t5", deletePin: stopPin });
  draw();
  await click("menu-delete");
  draw();
  await click("delete-stop");
  assert.ok(textOf(draw()).includes("Herdr couldn't confirm where pane vm/t9 was started. Check the pane before trying again."));
  assert.equal(nodes.has("bot-copy-recovery"), false);
});

for (const [action, error, expected] of [
  // cmdAttach's created_ms refusal in automagik-herdr.mjs.
  ["attach", () => "hc get t3 gave no created_ms; nothing was attached.",
    "Herdr couldn't confirm pane t3's identity because its creation time is missing. Check the pane before retrying."],
  ["start", partialStartError,
    "The bot is running in pane vm/t8, but its link couldn't be saved (disk full). Check the running pane, then use Copy link command to link it."],
]) {
  test(`#2300 ${action} reads the last uncoded CLI error after a warning`, async (t) => {
    seed([MAIN, OMP]);
    state.terminals = [{ address: "t3", state: "live", program: { agent: true } }];
    t.mock.method(console, "error", () => {});
    // lockRetry in automagik-herdr.mjs.
    const lock = join(project, ".herdr/bots.json.lock");
    const warning = `am: waiting for ${lock} (${lock}), held by another am; up to 3 s in all.`;
    fakeCli(null, 1, `${warning}\nam: ${error(project)}\n`);
    const { draw, click, cx } = await menu(action === "attach" ? { terminal: "t3" } : { machine: "vm" });
    draw();
    await click(`menu-${action}`);
    const text = textOf(draw());
    assert.ok(text.includes(expected), text);
    assert.doesNotMatch(text, /waiting for|--machine|b-ompaaaaaaa/);
    if (action === "start") {
      await click("bot-copy-recovery");
      assert.equal(cx.clip, `am attach ${OMP.id} vm/t8 --project ${project} --machine vm`);
    } else assert.equal(nodes.has("bot-copy-recovery"), false);
  });
}

test("#2300 the first briefing hook toast points to the Restart row", async () => {
  seed([MAIN, OMP]);
  state.terminals = [{ address: "t3", state: "live", program: { agent: true } }];
  // cmdAttach's hook.written warning in automagik-herdr.mjs.
  const warning = `${OMP.name}'s briefing hook was added while its Claude session was running. If its next prompt brings no briefing, restart the bot: am restart ${OMP.id} (or the bot row's Restart).`;
  fakeCli({ hookWritten: true, warnings: [warning] }, 0, `am: ${warning}\n`);
  const { draw, click } = await menu({ terminal: "t3" });
  draw();
  await click("menu-attach");
  assert.deepEqual(state.notes.map(({ body }) => body), [
    "The briefing hook was added while the pane was running. If the next prompt brings no briefing, choose Restart from the bot's menu.",
  ]);
});

test("#2301 Link completes when Attach exits successfully with non-JSON stdout", async () => {
  seed([MAIN, OMP]);
  state.terminals = [{ address: "t3", state: "live", program: { agent: true } }];
  const calls = fakeCli(null);
  writeFileSync(join(state.appHome, "mods/am-sidebar/bin/answer.json"), "non-JSON stdout\n");
  const { form, draw, click } = await menu({ terminal: "t3" });
  draw();
  await click("menu-attach");
  assert.deepEqual(calls(), [`attach ${OMP.id} t3 --project ${project} --json`]);
  assert.deepEqual(state.closed, ["o9"]);
  assert.equal(form.busy, false);
  assert.deepEqual(state.notes, []);
});

for (const [name, action, refused, error, expected] of [
  // 11102, 11160
  ["app home", "restart", "app-home",
    "t5 belongs to a different HERDR_APP_HOME than the one selected; nothing was started.",
    "Pane t5 was started under another app home. Open Herdr with that app home and restart the bot there."],
  // 10998–10999
  ["two app homes", "restart", "app-home",
    "pi-bot has bindings in two app homes (/a/automagik-herdr/attach.jsonl, /b/automagik-herdr/attach.jsonl); inspect both ledgers before restarting, and set HERDR_APP_HOME to the home that owns it.",
    "This bot is linked in two app homes. Check both and use the app home that owns the bot before retrying."],
  // 11146–11147
  ["two live panes under an app-home refusal", "restart", "app-home",
    "pi-bot has two live panes: t5 in the selected app home, and t7 carrying its label. Inspect both, then attach the pane it should run in (or detach the other) before restarting.",
    "More than one live pane is marked as this bot (t5, t7). Inspect those panes before starting or restarting the bot."],
  // 11192
  ["binding in a different live pane", "restart", "app-home",
    "pi-bot is attached to the live pane t7 in /a/automagik-herdr/attach.jsonl, not t5; nothing was started.",
    "This bot is already linked to live pane t7. Check t7 and t5 and use the pane linked to the bot."],
  // 11286–11287
  ["login", "restart", "login",
    "t5: its launch runs on a different Claude login from /a's selection, and this restart can't keep it. Nothing was started. Set HERDR_APP_HOME to the app home that selects its login, or attach it there before restarting.",
    "Pane t5 uses a different Claude login and the restart can't keep it. Open the app home that uses the pane's login and link the pane there before restarting."],
  // 11267–11268
  ["unknown login", "restart", "login",
    "t5: its launch proves no Claude login, and the adopted app home selects another. Nothing was started. Set HERDR_APP_HOME to the home its session belongs to, or attach it there before restarting.",
    "The original Claude login for pane t5 can't be confirmed. Open the app home that owns the conversation and link the pane there before restarting."],
  // 11276–11277
  ["unusable login", "restart", "login",
    "t5: its launch names a Claude login this restart can't reuse. Nothing was started. Set HERDR_APP_HOME to the home its session belongs to, or attach it there before restarting.",
    "The restart can't reuse the Claude login for pane t5. Open the app home that owns the conversation and link the pane there before restarting."],
  // 11245–11247
  ["different recovered login", "restart", "login",
    "t5: the selected Claude login differs from its launch in the recovered app home. Nothing was started. Select that app home explicitly to apply an account change.",
    "The bot last ran under a different Claude login in its own app home (pane t5). Open that app home to restart it or to change its account there."],
  // 11245–11247
  ["unknown recovered login", "restart", "login",
    "t5: its launch gives no Claude login in the recovered app home. Nothing was started. Select that app home explicitly to apply an account change.",
    "Herdr couldn't confirm which Claude login the bot last used in pane t5 in its own app home. Open that app home to restart it or to change its account there."],
  ["duplicate", "linked-start", "duplicate", duplicateStartError,
    "More than one live pane is marked as this bot (vm/t5, vm/t6). Inspect those panes before starting or restarting the bot."],
  // 15935–15937
  ["chosen home", "restart", "chosen-home",
    "t7 is a worker on a chosen agent home that would end with its parent (under t5). Nothing was started or ended, --force included: end it with am worker kill t7 first.",
    "Helper t7 uses a separate login and would end with its parent pane t5. Let the helper finish or stop it before restarting."],
  // 15935–15937
  ["chosen home whose lifetime is unknown", "restart", "chosen-home",
    "hc doesn't say whether t7, a worker on a chosen agent home, ends with its parent (under t5). Nothing was started or ended, --force included: end it with am worker kill t7 first.",
    "Herdr couldn't confirm that helper t7, which uses a separate login, would stay open. Check t7 and its parent t5 before restarting."],
  // 15927–15928
  ["chosen home still starting", "restart", "chosen-home",
    "t7 may be a worker still starting on a chosen agent home (under t5), so it can't be shown to outlive t5. Nothing was started or ended, --force included: check it with hc get t7.",
    "Helper t7 may still be starting with a separate login, and Herdr couldn't confirm that it would stay open. Check t7 and its parent t5 before restarting."],
  // 12230, 15878
  ["chosen home focused worker", "attach", null,
    "t3 is a worker on a chosen agent home; it can't be a Bot's seat. Nothing was attached or started.",
    "Pane t3 is a worker using a separate login. Open the bot's own pane or start it separately."],
  // 15877, 15884
  ["chosen home unresolved bot seat", "restart", "chosen-home",
    "t5 may be a worker still starting on a chosen agent home (its launch in automagik-herdr/workers.jsonl is unresolved); it can't be a Bot's seat. Nothing was attached or started.",
    "Pane t5 may be a worker still starting with a separate login. Open the bot's own pane or start it separately."],
  // 8724–8725
  ["nested helpers", "restart-tree", null,
    "--tree restarts t5's helpers, not theirs: t8 (under t7) would end with its parent and not run again. Nothing was started. Let it finish first, or pass --force to end it.",
    "Some helpers of t5 have helpers of their own that would stop and stay stopped (t8 under t7). Let them finish before restarting the bot and its helpers."],
  // 8336, 8365
  ["unreadable helpers", "restart-tree", null,
    "hc get t7 failed (offline): --tree can't check t5's helper. Nothing was started.",
    "Herdr couldn't check one or more helpers of t5 (t7). Check the helper panes before restarting the bot and its helpers."],
  // 266–267, 277
  ["failed pane lookup", "restart", null, "hc get t5 failed: connection lost (exit 1)",
    "Herdr couldn't read pane t5 (connection lost (exit 1)). Check that the pane is still open and reachable before retrying."],
  // 6709–6710
  ["started pane closed because creation time was missing", "linked-start", null,
    "vm/t8 started, but hc get gave no created_ms, so it could have no attach row; it was ended.",
    "Herdr started pane vm/t8 but closed it because its creation time was missing. Check the linked machine before starting the bot again."],
  // 6709–6710
  ["started pane left open because cleanup failed", "linked-start", null,
    "vm/t8 started, but hc get gave no created_ms, so it could have no attach row; it couldn't be ended: end it with hc kill vm/t8.",
    "Herdr couldn't confirm the identity of pane vm/t8 or close it. Check for that pane and close it before starting the bot again."],
  // 7617–7618
  ["unlisted model on local Start", "start", null,
    `pi-bot is pinned to "kimi-k3", which isn't a omp model this computer lists. Pick one with am edit ${OMP.id} --model <model> (the error lists them), or clear it with --no-model.`,
    pinnedModelCopy],
  // 6549–6550
  ["unlisted model on linked Start", "linked-start", null,
    (project) => `pi-bot is pinned to "kimi-k3", which isn't on vm's omp model list. Pick one with am edit ${OMP.id} --model <model> --machine vm --project ${project}, or clear it with --no-model.`,
    pinnedModelCopy],
  ["linked start without link", "linked-start", null, partialStartError,
    "The bot is running in pane vm/t8, but its link couldn't be saved (disk full). Check the running pane, then use Copy link command to link it."],
  // 7754
  ["local start without creation time", "start", null,
    `t8 runs, but hc get gave no created_ms, so it has no attach row: attach it with am attach ${OMP.id} t8`,
    "The bot is running in pane t8, but its link couldn't be saved because the pane's creation time is missing. Check the running pane, then use Copy link command to link it."],
  // 12256
  ["unreadable focused pane", "attach", null, "Can't read where t3's Claude session runs (hc get t3); nothing was attached.",
    "Herdr couldn't read the session folder for focused Claude pane t3. Focus a pane in this bot's project and try linking it again."],
  // 12235
  ["missing creation time while linking", "attach", null, "hc get t3 gave no created_ms; nothing was attached.",
    "Herdr couldn't confirm pane t3's identity because its creation time is missing. Check the pane before retrying."],
  ["unmapped mid-turn check", "restart-tree", null, treeTurnError, treeTurnError],
  ["unmapped linked timeout", "linked-start", null, startTimeoutError, startTimeoutError],
]) {
  test(`PR 5 repair refusal for ${name} keeps the diagnostic and recovery`, async (t) => {
    seed([MAIN, OMP]);
    state.spaces = [{ id: "s1", folder: project }];
    state.terminals = [{ address: "t3", state: "live", program: { agent: true } }];
    state.timeoutProbe = "honours";
    t.after(() => { delete state.timeoutProbe; });
    t.mock.method(console, "error", () => {});
    const message = typeof error === "function" ? error(project) : error;
    const calls = fakeCli(refused ? { refused, error: message } : null, 1, `am: ${message}`);
    const props = action.startsWith("restart") ? { live: "t5" }
      : action === "attach" ? { terminal: "t3" } : action === "linked-start" ? { machine: "vm" } : {};
    const { form, cx, draw, click } = await menu(props);
    draw();
    if (action === "restart-tree") {
      form.restart({ key: project }, OMP, cx, { tree: true });
      await cx.settle();
      assert.match(calls()[0], / --tree --json$/);
    } else await click(`menu-${action === "linked-start" ? "start" : action}`);
    assert.ok(textOf(draw()).includes(expected), textOf(draw()));
    if (!name.startsWith("unmapped")) {
      assert.doesNotMatch(textOf(draw()), /--[a-z]|HERDR_APP_HOME|\bhc get\b|b-ompaaaaaaa/);
    }
    if (name === "linked start without link" || name === "local start without creation time") {
      assert.equal(textOf(nodes.get("bot-copy-recovery")), "Copy link command");
      await click("bot-copy-recovery");
      const target = props.machine ? `vm/t8 --project ${project} --machine vm` : `t8 --project ${project}`;
      assert.equal(cx.clip, `am attach ${OMP.id} ${target}`);
    } else {
      assert.equal(nodes.has("bot-copy-recovery"), false);
    }
    assert.equal(calls().length, 1);
  });
}

test("PR 5 repair retains the edit pin mapping and the fallback for real CLI diagnostics", () => {
  // entryFrom at 3089 (edit without a replacement model).
  assert.equal(menuError("pi-bot is pinned to kimi-k3, which omp doesn't list; pass --model or --no-model.", "Edit"), pinnedModelCopy);
  // queuedLaunchRefusal at 8866.
  assert.equal(menuError("pi-bot's queued restart is launching. Check it with am restart --queued.", "Cancel queued restart"),
    "pi-bot's queued restart is launching.");
  // cmdWorkerDone at 15683.
  const usage = "Use am worker done --report <file> [--state done|blocked].";
  assert.equal(menuError(usage, "Worker done"), usage);
});

test("PR 5 repair Cancel queued restart reports when the queue entry already went away", async () => {
  seedQueue({ botId: OMP.id, project, terminal: "t5", created_ms: 100 });
  // 9096, the JSON reply for no matching entry.
  const calls = fakeCli({ id: OMP.id, canceled: false, terminal: null });
  const { draw, click } = await menu({ live: "t5", liveCreated: 100 });
  draw();
  await click("menu-cancel-restart");
  assert.deepEqual(state.notes.map(({ body, level }) => [body, level]), [["No restart was queued.", "info"]]);
  assert.deepEqual(state.closed, ["o9"]);
  assert.equal(calls().length, 1);
});

test("PR 5 repair Cancel queued restart explains two matches without exposing the command or bot id", async () => {
  seedQueue({ botId: OMP.id, project, terminal: "t5", created_ms: 100 },
    { botId: OMP.id, project, terminal: "t6", created_ms: 200 });
  // 9083 and 19128, uncoded CLI refusal on stderr.
  const calls = fakeCli(null, 2, `am: More than one queued bot matches ${OMP.id}; use --project.`);
  const { draw, click } = await menu({ live: "t5", liveCreated: 100 });
  draw();
  await click("menu-cancel-restart");
  assert.match(textOf(draw()), /More than one restart is queued for this bot. Check the queued restarts before canceling./);
  assert.doesNotMatch(textOf(draw()), /--project|b-ompaaaaaaa/);
  assert.deepEqual(state.closed, []);
  assert.equal(calls().length, 1);
});

for (const action of ["menu Restart bot & helpers", "Edit Save & restart"]) {
  test(`PR 5 repair ${action} reports success with the Oh My Pi resume warning`, async () => {
    seed([MAIN, OMP]);
    const edit = action.startsWith("Edit");
    // 12076–12077, 8727, and 11894.
    fakeCli({ terminal: "t100", replaced: "t5", warnings: [
      `No Oh My Pi session id was known for t5, so t100 resumes the latest conversation in ${project} (--continue). No other bot's Oh My Pi runs there; if it isn't ${OMP.name}'s, restart again with --fresh.`,
      ...(edit ? [] : ["--force: t8 (under t7) ends with its parent and isn't run again."]),
      `t5's folder ${join(project, "former")} isn't there now, so t100 runs in ${project}; its conversation may not be found there.`,
    ] });
    const view = edit ? await open({ form: "edit", bot: OMP.id }) : await menu({ live: "t5" });
    if (edit) view.form.instructions.type("Updated instructions", view.cx);
    view.draw();
    if (edit) await view.click("bot-save-restart");
    else {
      view.form.restart({ key: project }, OMP, view.cx, { tree: true, force: true });
      await view.cx.settle();
    }
    const body = state.notes.find((note) => note.level === "warning")?.body;
    assert.equal(body, [
      "Restarted. Herdr couldn't identify this bot's Oh My Pi conversation in pane t5. Pane t100 resumes the latest conversation in that folder. If it isn't this bot's, use New conversation.",
      ...(edit ? [] : ["Helpers of the bot's helpers stopped with their parents (t8 under t7). Start them again if they're still needed."]),
      `t5's folder ${join(project, "former")} isn't there now, so t100 runs in ${project}; its conversation may not be found there.`,
    ].join("\n"));
    assert.deepEqual(state.closed, ["o9"]);
  });
}

for (const [refused, error, expected] of [
  // 11578–11580
  ["model-unavailable", `pi-bot is pinned to "kimi-k3", which isn't a omp model this computer lists. Pick one with am edit ${OMP.id} --model <model>, restart it on one with --model <model>, or clear the pin with --no-model.`, "The saved model is unavailable. Choose a different model or use the default in Edit bot."],
  // 11102, 11160
  ["app-home", "t5 belongs to a different HERDR_APP_HOME than the one selected; nothing was started.",
    "Pane t5 was started under another app home. Open Herdr with that app home and restart the bot there."],
]) {
  test(`PR 5 repair Edit Save & restart shows the ${refused} refusal in plain words`, async () => {
    seed([MAIN, OMP]);
    fakeCli({ terminal: "t5" });
    const { form, cx, draw, click } = await open({ form: "edit", bot: OMP.id });
    form.instructions.type("Updated instructions", cx);
    draw();
    assert.ok(nodes.has("bot-save-restart"));
    fakeCli({ refused, error }, 1);
    await click("bot-save-restart");
    assert.ok(textOf(draw()).includes(`Saved. ${expected}`), form.error);
    assert.doesNotMatch(textOf(draw()), /Configure/);
    assert.equal(nodes.has("bot-copy"), false);
    assert.equal(stored().bots.find((b) => b.id === OMP.id).instructions, "Updated instructions");
  });
}

test("PR 5 displayed menu, history and Edit copy is free of CLI flags", async () => {
  const agy = { ...OMP, agent: "antigravity", model: undefined };
  seed([MAIN, agy]);
  seedAgModels();
  const rendered = (tree) => [textOf(tree), ...all(tree).map((n) => n.props.tooltip)].filter(Boolean).join("\n");
  const flags = /--[a-z][\w-]*/i;
  const edit = await open({ form: "edit", bot: agy.id });
  const surfaces = [rendered(edit.draw())];
  fakeCli({ error: "Could not read history. Pass --machine to retry." }, 1, "Could not read history. Pass --machine to retry.");
  const { draw, click } = await menu();
  surfaces.push(rendered(draw()));
  await click("menu-inspect");
  surfaces.push(rendered(draw()));
  assert.doesNotMatch(surfaces.join("\n"), flags);
});

test("an offline bot's History reads only its recorded events and makes no CLI call", async () => {
  const data = join(state.appHome, "automagik-herdr");
  mkdirSync(data, { recursive: true });
  const event = { v: 1, event: "attach", bot: OMP.id, project, terminal: "t8",
    core: "core-of-vm", machine: "vm", created_ms: 1, by: "attach" };
  writeFileSync(join(data, "attach.jsonl"), [
    { ...event, at: "2026-11-03T10:01:00.000Z" },
    { ...event, at: "2026-11-03T10:02:00.000Z", machine: "other" },
    { ...event, at: "2026-11-03T10:03:00.000Z", project: "/other/project" },
  ].map((row) => JSON.stringify(row)).join("\n"));
  const { draw, click } = await menu({ machine: "vm", stale: true });
  assert.match(textOf(draw()), /vm is offline\. Actions resume when it reconnects\./);
  await click("menu-inspect");
  const text = textOf(draw());
  assert.match(text, /10:01 Pane linked/);
  assert.doesNotMatch(text, /10:0[23]|t8/);
  assert.ok(!state.calls.some((call) => call.kind === "exec" || call.on));
});

test("Link focused pane requires a live unlinked agent on the bot's machine", async () => {
  const pane = { address: "vm/t3", state: "live", program: { agent: true } };
  for (const [terminal, bound] of [
    [{ ...pane, address: "t3" }, false],
    [{ ...pane, state: "finished" }, false],
    [{ ...pane, program: { shell: true } }, false],
    [{ ...pane, labels: { bot: MAIN.id } }, false],
    [{ ...pane, labels: { "worker.of": MAIN.id } }, false],
    [pane, true],
  ]) {
    state.terminals = [terminal];
    (await menu({ machine: "vm", terminal: terminal.address, focusedPaneBound: bound })).draw();
    assert.ok(!nodes.has("menu-attach"), JSON.stringify({ terminal, bound }));
  }
});

test("menu Edit bot opens the Edit form for the bot and closes the menu", async () => {
  seed([MAIN, OMP]);
  const { draw, click } = await menu();
  draw();
  state.opened = [];
  await click("menu-configure");
  assert.deepEqual(state.opened, [{ mod: "am-sidebar", kind: "dialog", modal: true, ...FORM_SIZE, props: { form: "edit", bot: OMP.id, project, machine: null } }]);
  assert.deepEqual(state.closed, ["o9"]);
});

test("menu Focus: the bot's pane by agent.focus when Herdr shows it", async () => {
  seed([MAIN, OMP]);
  state.panes = [{ terminal: "t5" }];
  try {
    const { draw, click } = await menu({ live: "t5" });
    draw();
    await click("menu-focus");
  } finally { state.panes = []; }
  assert.deepEqual(state.runs.at(-1), ["agent.focus", { terminal: "t5" }]);
  assert.deepEqual(state.closed, ["o9"]);
});

test("menu Focus: the session the menu was drawn for is focused (#1875)", async () => {
  seed([MAIN, OMP]);
  state.panes = [{ terminal: "t5" }];
  state.terminals = [{ address: "t5", state: "live", created_ms: 200 }];
  try {
    const { draw, click } = await menu({ live: "t5", liveCreated: 200 });
    draw();
    await click("menu-focus");
  } finally { state.panes = []; state.terminals = []; }
  assert.deepEqual(state.runs.at(-1), ["agent.focus", { terminal: "t5" }]);
  assert.deepEqual(state.closed, ["o9"]);
});

test("menu Focus: a pane reused after the menu was drawn is not focused (#1875)", async () => {
  seed([MAIN, OMP]);
  state.panes = [{ terminal: "t5" }];
  state.terminals = [{ address: "t5", state: "live", created_ms: 300 }];
  try {
    // The menu was drawn for the t5 generated at 200; the address now names another session.
    const { draw, click } = await menu({ live: "t5", liveCreated: 200 });
    draw();
    await click("menu-focus");
  } finally { state.panes = []; state.terminals = []; }
  assert.equal(state.runs.filter(([name]) => name === "agent.focus").length, 0, "the click is unavailable");
  assert.deepEqual(state.closed, ["o9"], "the menu closes rather than acting on the replacement");
});

test("menu Detach: the CLI's detach for the bot and its project; a refusal is shown", async () => {
  seed([MAIN, OMP]);
  const args = fakeCli({ id: OMP.id, detached: ["t5"] });
  const { draw, click } = await menu({ live: "t5" });
  draw();
  await click("menu-detach");
  assert.deepEqual(args(), [`detach ${OMP.id} --project ${project} --json`]);
  assert.deepEqual(state.closed, ["o9"]);
  state.closed = [];
  fakeCli({}, 1);
  const again = await menu({ live: "t5" });
  again.draw();
  await again.click("menu-detach");
  assert.match(again.form.error, /Unlink pane failed/);
  assert.deepEqual(state.closed, []);
});

test("menu Inspect: what happened, by automagik-herdr history: timeline, transcript (a click copies it), workers, helpers", async () => {
  seed([MAIN, OMP]);
  const at = (m) => `2026-11-03T10:0${m}:00.000Z`;
  const args = fakeCli({ id: OMP.id, bot: OMP.id,
    attach: [{ v: 1, event: "attach", bot: OMP.id, terminal: "t5", by: "start", at: at(1) }],
    starts: [{ event: "start", kind: "seat", terminal: "t5", botId: OMP.id, agent: "omp", at: at(1) }],
    workers: [{ event: "start", kind: "worker", terminal: "t8", botId: OMP.id, branch: "fix-x", role: "dev", agent: "codex", at: at(3) }],
    sessions: [], transcript: "/x/sessions/one.jsonl" });
  const { cx, draw, click } = await menu({ live: "t5", helpers: [{ terminal: "t8", name: "fix-x" }] });
  draw();
  await click("menu-inspect");
  const text = textOf(draw());
  assert.deepEqual(args(), [`history ${OMP.id} --project ${project} --json`]);
  assert.match(text, /2026-11-03 10:01 Started/);
  assert.match(text, /2026-11-03 10:03 fix-x/);
  assert.ok(nodes.has("menu-helper-t8"));
  await click("menu-transcript");
  assert.equal(cx.clip, "/x/sessions/one.jsonl");
  assert.doesNotMatch(text, /spend|cost/i, "no spend line: usagemeter has no per-bot figure");
});

test("menu Inspect: a CLI failure is shown in place, not a blank section", async () => {
  seed([MAIN, OMP]);
  const { form, draw, click } = await menu();
  draw();
  await click("menu-inspect");
  draw();
  assert.ok(form.history.error);
  assert.ok(nodes.has("menu-history"));
});

test("Attach with an empty known list says it is looking until discovery answers, then that there are none", async () => {
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  seed([]);
  const cx = makeCx();
  const form = new BotForm({ overlay: "o9", form: "attach", terminal: "t1", known: [] }, cx);
  assert.match(textOf(index(form.render(cx))), /Finding bots/);
  await cx.settle();
  assert.match(textOf(index(form.render(cx))), /No bots on this computer yet/);
});

// ---- #88 review: pick while discovering, a failed prompt read, Focus as the row's click, busy labels ----

test("Bot settings (pick) with an empty known list says it is looking, never New bot alone, until discovery answers", async () => {
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  seed([MAIN]);
  const cx = makeCx();
  const form = new BotForm({ overlay: "o9", form: "pick", known: [] }, cx);
  assert.match(textOf(index(form.render(cx))), /Finding bots/);
  assert.ok(!nodes.has("pick-new"), "no New bot while the bots may still be found: a duplicate risk");
  await cx.settle();
  index(form.render(cx));
  assert.ok(nodes.has(`pick-${MAIN.id}`) && !nodes.has("pick-new"));
  seed([]);
  const empty = new BotForm({ overlay: "o9", form: "pick", known: [] }, cx);
  await cx.settle();
  index(empty.render(cx));
  assert.ok(nodes.has("pick-new"), "discovery answered with no bot: New bot");
});

test("menu Focus does what the row's click does: a kept pane with no pane opens as a tab after its starter's", async () => {
  seed([MAIN, OMP]);
  state.panes = [{ terminal: "t1", tab: "tab1" }];
  state.spaces = [{ id: "s1", folder: project, machine: null, tabs: [{ id: "tab1", index: 1 }] }];
  // Herdr gives the kept terminal its pane in a new tab.
  state.runFault = (name) => { if (name === "terminal.keep") state.panes.push({ terminal: "t5", tab: "tab2" }); };
  try {
    const { draw, click } = await menu({ live: "t5", worker: { terminal: "t5", botTerminal: "t1", name: OMP.name } });
    draw();
    await click("menu-focus");
  } finally { state.runFault = null; state.panes = []; }
  const names = state.runs.map(([name]) => name);
  assert.deepEqual(names.slice(0, 3), ["space.select", "tab.select", "terminal.keep"]);
  assert.deepEqual(state.runs[2], ["terminal.keep", { terminal: "t5", place: "tab" }]);
  assert.ok(!names.includes("terminal.peek"), "not a peek");
  assert.deepEqual(state.closed, ["o9"]);
});

test("menu Focus with no pane and no starter's tab peeks, as the row's click does", async () => {
  seed([MAIN, OMP]);
  const { draw, click } = await menu({ live: "t5", worker: { terminal: "t5", botTerminal: null, name: OMP.name } });
  draw();
  await click("menu-focus");
  assert.deepEqual(state.runs.at(-1), ["terminal.peek", { terminal: "t5" }]);
  assert.deepEqual(state.closed, ["o9"]);
});

test("menu busy labels: only the running action's item changes", async () => {
  seed([MAIN, OMP]);
  fakeCli({ id: OMP.id, detached: ["t5"] });
  const { form, cx, draw } = await menu({ live: "t5", terminal: "t9" });
  form.detach(cx); // its spawn hasn't run yet: Detach is in progress
  draw();
  assert.equal(textOf(nodes.get("menu-detach")), "Unlinking…");
  for (const [id, label] of [["menu-restart", "Restart"], ["menu-restart-fresh", "New conversation"]]) {
    assert.equal(textOf(nodes.get(id)), label, id);
  }
  await cx.settle();
  const r = await menu({ live: "t5", terminal: "t9" });
  r.form.restart({ key: project }, { id: OMP.id }, r.cx, { fresh: true });
  r.draw();
  assert.equal(textOf(nodes.get("menu-restart-fresh")), "Restarting…");
  assert.equal(textOf(nodes.get("menu-restart")), "Restart", "a fresh restart leaves plain Restart's label");
  await r.cx.settle();
});

// ---- automagik#206: a project on a linked machine ("vm": its files are scratch paths here) ----

test("menu Edit bot opens the form on the linked machine", async () => {
  seed([MAIN, OMP]);
  const { draw, click } = await menu({ machine: "vm" });
  draw();
  state.opened = [];
  await click("menu-configure");
  assert.deepEqual(state.opened[0].props, { form: "edit", bot: OMP.id, project, machine: "vm" });
});

test("menu History on a linked machine asks history --machine and displays the recorded events (#206)", async () => {
  seed([MAIN, OMP]);
  const at = (m) => `2026-11-03T10:0${m}:00.000Z`;
  const args = fakeCli({ id: OMP.id, name: OMP.name, machine: "vm", bot: OMP.id,
    attach: [{ v: 1, event: "attach", bot: OMP.id, terminal: "t8", core: "core-of-vm", machine: "vm", by: "attach", at: at(1) },
      { v: 1, event: "detach", bot: OMP.id, terminal: "t8", core: "core-of-vm", machine: "vm", by: "detach", at: at(2) },
      { v: 1, event: "attach", bot: OMP.id, terminal: "t9", core: "core-of-vm", machine: "vm", by: "start", at: at(3) },
      { v: 1, event: "detach", bot: OMP.id, terminal: "t9", core: "core-of-vm", machine: "vm", by: "detach", reason: "finished", at: at(4) }],
    starts: [], workers: [], sessions: [], transcript: null });
  const { draw, click } = await menu({ machine: "vm" });
  draw();
  await click("menu-inspect");
  const text = textOf(draw());
  assert.deepEqual(args(), [`history ${OMP.id} --project ${project} --machine vm --json`]);
  assert.match(text, /2026-11-03 10:02 Pane unlinked/);
  assert.match(text, /2026-11-03 10:01 Pane linked/);
  assert.match(text, /2026-11-03 10:04 Stopped/);
  assert.match(textOf(nodes.get("menu-history")), /Events recorded on this computer\./);
  assert.ok(!nodes.has("menu-transcript"));

  seed([MAIN, OMP]);
  fakeCli({ id: OMP.id, name: OMP.name, machine: "vm", bot: OMP.id, attach: [], starts: [], workers: [], sessions: [], transcript: null });
  const none = await menu({ machine: "vm" });
  none.draw();
  await none.click("menu-inspect");
  assert.match(textOf(none.draw()), /No history yet\./);
});

test("menu on a linked machine, running: Unlink passes --machine", async () => {
  seed([MAIN, OMP]);
  const there = await menu({ machine: "vm", live: "vm/t8", terminal: "vm/t3" });
  there.draw();
  for (const id of ["menu-focus", "menu-detach", "menu-restart"]) assert.ok(nodes.has(id), id);
  assert.ok(!nodes.has("menu-attach"));
  state.calls = [];
  await there.click("menu-detach");
  const cli = state.calls.find((c) => c.kind === "exec" && c.args.includes("detach"));
  assert.ok(cli && cli.args.includes("--machine") && cli.args[cli.args.indexOf("--machine") + 1] === "vm");
  // A pane of this computer (or another machine) focused: no Attach for a vm bot.
  const here = await menu({ machine: "vm", live: "vm/t8", terminal: "t3" });
  here.draw();
  assert.ok(!nodes.has("menu-attach"));
});

test("Edit form on a linked machine: its agents and file there, the CLI line names --machine, saved there", async () => {
  seed([MAIN, OMP]);
  state.hcAnswer = hcFileOps(state);
  const { form, cx, draw, click } = await open({ form: "edit", bot: OMP.id, machine: "vm" });
  draw();
  assert.equal(form.machine, "vm");
  assert.match(textOf(nodes.get("bot-machine")), /on vm/);
  await click("bot-copy");
  assert.match(cx.clip, /--machine=('vm'|vm) --project=/);
  form.inputs.role.type("trades", cx);
  draw();
  await click("bot-save");
  assert.equal(form.error, null);
  assert.equal(stored().bots.find((b) => b.id === OMP.id).role, "trades");
  assert.equal(state.calls.filter((c) => c.kind === "write").length, 0);
  // The machine away: the save fails with its reason, not as stale.
  state.offline.add("vm");
  const away = await open({ form: "edit", bot: OMP.id, machine: "vm" });
  away.draw();
  away.form.inputs.role.type("x", away.cx);
  away.draw();
  await away.click("bot-save");
  assert.match(away.form.error ?? "", /^Not saved: /);
  assert.doesNotMatch(away.form.error ?? "", /changed since/);
});

test("Create from a focused space on a linked machine: that machine's project, created there", async () => {
  state.spaces = [{ id: "s1", folder: project, machine: "vm", name: "hedge" }];
  state.focused = { space: "s1" };
  const { form, cx, draw, click } = await open({ form: "create", project: undefined });
  draw();
  assert.equal(form.key, project);
  assert.equal(form.machine, "vm");
  assert.ok(nodes.has("bot-save") && nodes.has("bot-save-start"));
  form.inputs.name.type("Hedge", cx);
  draw();
  await click("bot-save");
  assert.equal(form.error, null);
  assert.equal(stored().bots[0].name, "Hedge");
  assert.ok(state.calls.some((c) => c.kind === "exec" && c.command === "sh" && c.on === "vm"), "made there");
  assert.equal(state.calls.filter((c) => c.kind === "write").length, 0);
  assert.deepEqual(state.shared.get("am.sidebar.projects")?.at(-1), { key: project, machine: "vm" });
});

// #230: a project's formatter may use tabs (Biome's default); the form's saves keep the file's
// indentation, and a new file is two spaces, as before.
const indented = (file, indent) => `${JSON.stringify(file, null, indent)}\n`;
const botsText = () => readFileSync(join(project, ".herdr/bots.json"), "utf8");

test("PR 5 repair #230: Create and Edit Save keep tabs, and Create uses two spaces for a new file", async () => {
  writeFileSync(join(project, ".herdr/bots.json"), indented({ version: 1, categories: [], bots: [MAIN, OMP] }, "\t"));
  const made = await open({ form: "create" });
  made.form.inputs.name.type("qa", made.cx);
  made.draw();
  await made.click("bot-save");
  assert.equal(made.form.error, null);
  assert.deepEqual(stored().bots.map((b) => b.name), ["orch", "pi-bot", "qa"]);
  assert.equal(botsText(), indented(stored(), "\t"));

  const edit = await open({ form: "edit", bot: OMP.id });
  edit.form.instructions.type("new words", edit.cx);
  edit.draw();
  await edit.click("bot-save");
  assert.equal(edit.form.error, null);
  assert.equal(stored().bots.find((b) => b.id === OMP.id).instructions, "new words");
  assert.equal(botsText(), indented(stored(), "\t"));

  rmSync(join(project, ".herdr/bots.json"));
  const fresh = await open({ form: "create" });
  fresh.form.inputs.name.type("orch", fresh.cx);
  fresh.draw();
  await fresh.click("bot-save");
  assert.equal(fresh.form.error, null);
  assert.equal(botsText(), indented(stored(), 2));
});

test("PR 5 repair #1208: Edit Save keeps worker.agentHome when instructions change", async () => {
  const worker = { agent: "codex", agentHome: "/homes/codex-b" };
  seed([MAIN, { ...OMP, instructions: "old words", worker }]);
  const { form, cx, draw, click } = await open({ form: "edit", bot: OMP.id });
  form.instructions.type("new words", cx);
  draw();
  await click("bot-save");
  const saved = stored().bots.find((b) => b.id === OMP.id);
  assert.equal(saved.instructions, "new words");
  assert.deepEqual(saved.worker, worker);
});

test("menu Restart queued: the click shows the bot's name and when it will restart", async () => {
  seed([MAIN, OMP]);
  fakeCli({ queued: true, terminal: "t5", reason: "blocked", dialog: { question: "Do you want to proceed?", who: "the owner" } });
  const { draw, click } = await menu({ live: "t5", terminal: "t5" });
  draw();
  await click("menu-restart");
  assert.equal(state.notes.length, 1);
  assert.deepEqual(state.notes[0], { title: "Bots", level: "info", timeout: 15000,
    body: `${OMP.name} will restart when you answer its prompt.` });
});

for (const machine of [null, "vm"]) for (const action of ["start", "restart", "restart-on"]) for (const failure of ["throw", "exit"]) {
  test(`PR 5 repair menu ${action} ${machine ?? "local"} ${failure}: a stopped command offers a terminal retry`, async (t) => {
    seed([MAIN, OMP]);
    state.spaces = [{ id: "s1", folder: project }];
    const { form, cx, draw, click } = await menu({ machine });
    const logs = [];
    t.mock.method(console, "error", (...words) => logs.push(words.join(" ")));
    state.timeoutProbe = "honours";
    // Herdr's exec timeout rejection (launch.test.mjs) or a signal exit with no answer from am.
    if (failure === "throw") {
      state.execFault = (command) => command === "env" ? new Error("env took longer than 30 s and was stopped") : null;
    } else {
      fakeCli(null, 143);
    }
    t.after(() => { delete state.execFault; delete state.timeoutProbe; });
    if (action === "start") form.start({ key: project, machine }, OMP, cx);
    else form.restart({ key: project, machine }, OMP, cx, action === "restart-on" ? { agent: "codex" } : {});
    await cx.settle();
    assert.equal(form.busy, false);
    assert.doesNotMatch(form.error, /\n|Error:|at launchRun|models\.js/);
    assert.equal(form.error, `Herdr stopped the ${action === "start" ? "start" : "restart"} command before it finished. Check the panes before retrying from a terminal.`);
    draw();
    await click("bot-copy-recovery");
    assert.match(cx.clip, action === "start" ? /^am start / : /^am restart /);
    if (failure === "throw") assert.ok(logs.some((line) => line.includes("env took longer than 30 s and was stopped")));
    assert.equal(state.closed.length, 0);
  });
}

test("PR 5 repair Unlink offers a terminal retry after Herdr stops it", async (t) => {
  seed([MAIN, OMP]);
  const { form, cx, draw, click } = await menu({ live: "t5" });
  t.mock.method(console, "error", () => {});
  draw();
  state.execFault = (command) => command === "env" ? new Error("env took longer than 30 s and was stopped") : null;
  t.after(() => { delete state.execFault; });
  await click("menu-detach");
  assert.equal(form.error, "Herdr stopped the unlink pane command before it finished. Check the panes before retrying from a terminal.");
  draw();
  await click("bot-copy-recovery");
  assert.equal(cx.clip, `am detach ${OMP.id} --project ${project}`);
  assert.deepEqual(state.closed, []);
});

for (const machine of [null, "vm"]) for (const choice of ["menu-restart-helpers", "menu-end-helpers-restart"]) {
  test(`helper refusal: ${choice} is one click on ${machine ?? "local"}, keeping agent and conversation choice`, async (t) => {
    seed([MAIN, OMP]);
    const args = fakeCli({ refused: "helpers", terminal: "t5", error: "Its helpers would end." }, 1);
    state.timeoutProbe = "honours";
    t.after(() => { delete state.timeoutProbe; });
    const { form, cx, draw, click } = await menu({ machine });
    form.restart({ key: project, machine }, OMP, cx, { agent: "codex", fresh: true });
    await cx.settle();
    draw();
    assert.ok(nodes.has("menu-restart-helpers"));
    assert.ok(nodes.has("menu-end-helpers-restart"));
    assert.equal(nodes.has("menu-restart-force"), false);
    fakeCli({ terminal: "t100", replaced: "t5" });
    const press = nodes.get(choice).click;
    press(null, cx);
    assert.doesNotThrow(() => press(null, cx), "a repeated click cannot read a cleared retry choice");
    await cx.settle();
    assert.equal(args().length, 2, "one initial refusal and only one retry");
    const last = args().at(-1);
    assert.match(last, /--agent codex/);
    assert.equal(last.includes("--force"), Boolean(machine) || choice === "menu-end-helpers-restart", last);
    assert.match(last, /--fresh/);
    assert.equal(last.includes("--tree"), choice === "menu-restart-helpers");
    assert.equal(last.includes("--machine vm"), Boolean(machine));
    assert.equal(form.busy, false);
    assert.equal(form.error, null);
    assert.deepEqual(state.closed, ["o9"]);
  });
}

test("menu Restart with its helpers for a linked bot sends both --tree and --force to the CLI", async (t) => {
  seed([MAIN, OMP]);
  const args = fakeCli({ refused: "helpers", terminal: "vm/t8" }, 1);
  state.timeoutProbe = "honours";
  t.after(() => { delete state.timeoutProbe; });
  const { draw, click } = await menu({ machine: "vm", live: "vm/t8", terminal: "vm/t8" });
  draw();
  await click("menu-restart");
  draw();
  fakeCli({ terminal: "vm/t100", replaced: "vm/t8" });
  await click("menu-restart-helpers");
  const target = `restart ${OMP.id} --project ${project} --machine vm`;
  assert.deepEqual(args(), [`${target} --json`, `${target} --force --tree --json`]);
  assert.deepEqual(state.closed, ["o9"]);
});

test("a repeated Restart anyway click does not read a cleared retry choice", async () => {
  seed([MAIN, OMP]);
  const args = fakeCli({ refused: "working" }, 1);
  const { cx, draw, click } = await menu({ live: "t5" });
  draw();
  await click("menu-restart");
  fakeCli({ terminal: "t100" });
  draw();
  const press = nodes.get("menu-restart-force").click;
  press(null, cx);
  assert.doesNotThrow(() => press(null, cx));
  await cx.settle();
  assert.equal(args().length, 2);
});

test("menu Restart anyway keeps the fresh conversation selected on the first attempt", async () => {
  seed([MAIN, OMP]);
  const args = fakeCli({ refused: "working", error: "The bot is working." }, 1,
    "The bot is working; wait until it is idle or pass --force.\n");
  const { draw, click } = await menu({ live: "t5" });
  draw();
  await click("menu-restart-fresh");
  draw();
  fakeCli({ terminal: "t100" });
  await click("menu-restart-force");
  assert.match(args().at(-1), /--force --fresh/);
});

test("Bot settings renders and runs restart retries for the selected bot", async () => {
  seed([MAIN, OMP]);
  state.spaces = [{ id: "s1", folder: project, machine: null }];
  const failures = [
    [{ refused: "helpers", error: "Helpers would end." }, "menu-restart-helpers", "--tree"],
    [{ refused: "session-unknown", error: "Conversation unavailable." }, "menu-restart-fresh", "--fresh"],
    [{ refused: "working", error: "The bot is still working." }, "menu-restart-force", "--force"],
  ];
  state.timeoutProbe = "honours";
  try {
    for (const [failure, button, flag] of failures) {
      const args = fakeCli(failure, 1);
      const { draw, click } = await open({ form: "pick" });
      draw();
      await click(`restart-${OMP.id}`);
      draw();
      assert.ok(nodes.has(button), button);
      fakeCli({ terminal: "t100" });
      await click(button);
      assert.ok(args().at(-1).startsWith(`restart ${OMP.id} `));
      assert.ok(args().at(-1).includes(flag));
    }
  } finally { delete state.timeoutProbe; }
});

test("menu restart with an unconfirmed attachment copies the link command for the running pane", async (t) => {
  seed([MAIN, OMP]);
  fakeCli({ refused: "attachment-unconfirmed", terminal: "vm/t8", error: "Unexpected wording." }, 1);
  state.timeoutProbe = "honours";
  t.after(() => { delete state.timeoutProbe; });
  const { cx, draw, click } = await menu({ machine: "vm", live: "vm/t8" });
  draw();
  await click("menu-restart");
  const view = draw();
  assert.match(textOf(view), /running in a pane that is not linked to it here/);
  await click("bot-copy-recovery");
  assert.equal(cx.clip, `am attach ${OMP.id} vm/t8 --project ${project} --machine vm`);
});

test("Fable: menu restart shows target ledger mismatch guidance without a retry command", async (t) => {
  seed([MAIN, OMP]);
  const args = fakeCli({ refused: "target-ledger-mismatch", terminal: "vm/t8", error: "Unexpected wording mentioning --force." }, 1);
  state.timeoutProbe = "honours";
  t.after(() => { delete state.timeoutProbe; });
  const { draw, click } = await menu({ machine: "vm", live: "vm/t8" });
  draw();
  await click("menu-restart");
  const copy = textOf(draw());
  assert.match(copy, /Inspect the pane on that machine before restarting/);
  assert.doesNotMatch(copy, /--force|--fresh|Copy (?:link )?command/);
  assert.equal(nodes.has("menu-restart-force"), false);
  assert.equal(nodes.has("bot-copy-recovery"), false);
  assert.equal(args().length, 1);
});

// Herdr ends a mod's program at 30 s unless exec gets a timeout; a tree restart runs each helper in
// turn (26.5 s with 4 helpers, 36.8 s with 6), so the button must pass the long one (or not run).
for (const machine of [null, "vm"]) test(`menu Restart with its helpers on ${machine ?? "local"}: the CLI runs with the 600 s exec timeout`, async (t) => {
  seed([MAIN, OMP]);
  const args = fakeCli({ terminal: "t100", replaced: "t5" });
  Object.assign(state, { timeoutProbe: "honours", execTimeouts: [] });
  t.after(() => { delete state.timeoutProbe; delete state.execTimeouts; });
  const { form, cx } = await menu({ machine });
  form.restart({ key: project, machine }, OMP, cx, { tree: true, force: true });
  await cx.settle();
  assert.match(args().at(-1), /--tree/);
  assert.deepEqual(state.execTimeouts.filter((x) => x.command === "env"), [{ command: "env", timeout: 600_000 }]);
});

test("menu Restart with its helpers on a Herdr that takes no exec timeout: not run, nothing restarted, a terminal command", async (t) => {
  seed([MAIN, OMP]);
  const args = fakeCli({ terminal: "t100", replaced: "t5" });
  Object.assign(state, { timeoutProbe: "ignores", execTimeouts: [] });
  t.after(() => { delete state.timeoutProbe; delete state.execTimeouts; });
  const { form, cx } = await menu();
  form.restart({ key: project }, OMP, cx, { tree: true, force: true });
  await cx.settle();
  assert.equal(state.execTimeouts.some((x) => x.command === "env"), false, "the CLI never ran");
  assert.throws(() => args(), /ENOENT/, "no restart reached the CLI");
  assert.match(form.error, /cannot wait long enough for a restart with its helpers\. Restart it from a terminal/);
  assert.equal(form.busy, false);
});

for (const [machine, agent, model] of [[null, "claude", "sonnet"], ["vm", "antigravity", "target-model"]]) {
  test(`PR 3 Switch applies agent and model in one command (${machine ? "linked" : "local"})`, async () => {
    seed([MAIN, OMP]);
    seedAgModels([{ id: "local-only", label: "Local only" }]);
    state.agents = AGENTS.filter((a) => a.key !== "antigravity");
    if (machine) {
      state.agentsOn = { vm: [AGENTS[1]] };
      state.execAnswer = (cmd, args, on) => on === "vm" && cmd === "sh"
        ? { code: 0, stdout: "", stderr: "" }
        : null;
    }
    const args = fakeCli({ terminal: "t100", replaced: "t5", saved: true, models: ["target-model"], accepted: ["target-model"] });
    const { draw, click } = await menu({ machine, agent: OMP.agent, live: machine ? "vm/t5" : "t5" });
    draw();
    assert.match(textOf(nodes.get("menu-restart-on")), /Switch agent \/ model/);
    await click("menu-restart-on");
    draw();
    assert.ok(nodes.has(`menu-switch-agent-${agent}`));
    if (machine) assert.equal(nodes.has("menu-switch-agent-claude"), false, "only the target's agents");
    await click(`menu-switch-agent-${agent}`);
    draw();
    assert.equal(textOf(nodes.get("menu-switch-model-")), "Default");
    if (machine) assert.equal(nodes.has("menu-switch-model-local-only"), false);
    await click(`menu-switch-model-${model}`);
    const view = draw();
    assert.equal(textOf(nodes.get("menu-switch-apply")), "Apply & restart");
    assert.match(textOf(view), /starts a new conversation/i);
    await click("menu-switch-apply");
    assert.deepEqual(args().filter((line) => line.startsWith("restart ")), [
      `restart ${OMP.id} --project ${project}${machine ? " --machine vm" : ""} --agent ${agent} --model ${model} --save --idle-only --json`,
    ]);
    assert.deepEqual(state.closed, ["o9"]);
  });
}

for (const andStart of [false, true]) {
  test(`PR 3 a stopped bot offers ${andStart ? "Save & start" : "Save"} in one command`, async () => {
    seed([MAIN, OMP]);
    const args = fakeCli({ terminal: andStart ? "t100" : null, saved: true });
    const { draw, click } = await menu({ agent: OMP.agent, model: OMP.model });
    draw();
    await click("menu-restart-on");
    draw();
    await click("menu-switch-agent-claude");
    draw();
    assert.equal(textOf(nodes.get("menu-switch-save")), "Save");
    assert.equal(textOf(nodes.get("menu-switch-start")), "Save & start");
    assert.equal(nodes.has("menu-switch-apply"), false);
    await click(andStart ? "menu-switch-start" : "menu-switch-save");
    assert.deepEqual(args(), [
      `edit ${OMP.id} --project ${project} --agent claude --no-model${andStart ? " --start" : ""} --json`,
    ]);
  });
}

test("PR 3 Edit on a linked machine shows the machine's models and installed Antigravity", async () => {
  seed([MAIN, OMP]);
  seedAgModels([{ id: "local-only", label: "Local only" }]);
  state.agentsOn = { vm: [AGENTS[1]] };
  state.execAnswer = (cmd, args, on) => on === "vm" && cmd === "sh"
    ? { code: 0, stdout: "", stderr: "" }
    : null;
  fakeCli({ models: ["linked-only"], accepted: ["linked-only"], def: "linked-default" });
  const { form, draw, click } = await open({ form: "edit", bot: OMP.id, machine: "vm" });
  draw();
  assert.ok(nodes.has("bot-agent-antigravity"), "the target has agy even though Herdr omits it");
  await click("bot-agent-antigravity");
  form.pop = "models";
  draw();
  assert.match(textOf(nodes.get("bot-pin-0")), /Default \(linked-default\)/);
  assert.match(textOf(nodes.get("bot-pin-1")), /linked-only/);
  assert.equal(nodes.has("bot-pin-2"), false);
});

for (const machine of [null, "vm"]) for (const [field, patch] of [
  ["agent", { agent: "claude", pin: "" }],
  ["model", { pin: "" }],
  ["Antigravity mode", { agyMode: "plan" }],
  ["instructions", null],
]) {
  test(`2287 running Edit restarts after changing ${field} (${machine ? "linked" : "local"})`, async (t) => {
    const bot = field === "Antigravity mode" ? { ...OMP, agent: "antigravity", model: undefined } : OMP;
    seed([MAIN, bot]);
    seedAgModels();
    if (machine) {
      state.hcAnswer = hcFileOps(state);
      state.timeoutProbe = "honours";
      t.after(() => { delete state.timeoutProbe; });
    }
    const args = fakeCli({ terminal: "t5", replaced: "t4" });
    const { form, cx, draw, click } = await open({ form: "edit", bot: bot.id, machine });
    draw();
    assert.equal(nodes.has("bot-save-restart"), false);
    if (patch) form.set(patch, cx); else form.instructions.type("Updated instructions", cx);
    const view = draw();
    assert.equal(textOf(nodes.get("bot-save-restart")), "Save & restart");
    assert.ok(nodes.has("bot-save"));
    if (field === "agent") assert.match(textOf(view), /starts a new conversation/i);
    else assert.doesNotMatch(textOf(view), /starts a new conversation/i);
    await click("bot-save-restart");
    const selection = field === "agent" ? " --agent claude --no-model" : "";
    assert.deepEqual(args().filter((line) => line.startsWith("restart ")), [
      `restart ${bot.id} --project ${project}${machine ? " --machine vm" : ""}${selection} --idle-only --json`,
    ]);
    const entry = stored().bots.find((b) => b.id === bot.id);
    if (patch && "agent" in patch) assert.equal(entry.agent, patch.agent);
    if (patch && "pin" in patch) assert.equal(entry.model, undefined);
    if (field === "Antigravity mode") assert.equal(entry.agyMode, patch.agyMode);
    if (!patch) assert.equal(entry.instructions, "Updated instructions");
  });
}

test("2287 Switch offers a same-agent Antigravity mode change", async () => {
  const bot = { ...OMP, agent: "antigravity", model: undefined };
  seed([MAIN, bot]);
  seedAgModels();
  state.agents = withAntigravity(true);
  const args = fakeCli({ terminal: "t100", replaced: "t5", saved: true });
  const { draw, click } = await menu({ agent: bot.agent, live: "t5" });
  draw();
  await click("menu-restart-on");
  draw();
  assert.ok(nodes.has("menu-switch-mode-plan"));
  await click("menu-switch-mode-plan");
  assert.doesNotMatch(textOf(draw()), /starts a new conversation/i);
  await click("menu-switch-apply");
  assert.deepEqual(args(), [
    `restart ${bot.id} --project ${project} --agent antigravity --no-model --agy-mode plan --save --idle-only --json`,
  ]);
});

test("2287 Switch Apply & restart with a saved choice withholds the command when Herdr cannot wait", async (t) => {
  seed([MAIN, OMP]);
  state.timeoutProbe = "ignores";
  t.after(() => { delete state.timeoutProbe; });
  const { draw, click } = await menu({ machine: "vm", agent: OMP.agent, live: "vm/t5" });
  draw();
  await click("menu-restart-on");
  draw();
  const before = state.calls.length;
  await click("menu-switch-apply");
  assert.match(textOf(draw()), /cannot wait long enough for a linked-machine restart. Restart it from a terminal./);
  assert.equal(nodes.has("bot-copy-recovery"), false);
  assert.equal(state.calls.slice(before).some((call) => call.command === "env"), false);
});

for (const refusal of ["duplicate", null]) {
  test(`PR 5 repair Switch Save & start keeps Saved on ${refusal ?? "a running bot without a saved link"}`, async (t) => {
    seed([MAIN, OMP]);
    state.agentsOn = { vm: [AGENTS[0]] };
    state.timeoutProbe = "honours";
    t.after(() => { delete state.timeoutProbe; });
    fakeCli({ models: [], accepted: [] });
    const { cx, draw, click } = await menu({ machine: "vm", agent: OMP.agent });
    draw();
    await click("menu-restart-on");
    draw();
    await click("menu-switch-agent-claude");
    draw();
    // cmdEdit at 4096 wraps both the coded refusal (2170) and the uncoded partial start (6735–6736).
    const error = `Saved, but couldn't start: ${refusal ? duplicateStartError : partialStartError(project)}`;
    fakeCli({ error, saved: true, ...(refusal ? { refused: refusal, duplicate: true } : {}) }, 1, `am: ${error}`);
    await click("menu-switch-start");
    const expected = refusal
      ? "More than one live pane is marked as this bot (vm/t5, vm/t6). Inspect those panes before starting or restarting the bot."
      : "The bot is running in pane vm/t8, but its link couldn't be saved (disk full). Check the running pane, then use Copy link command to link it.";
    assert.ok(textOf(draw()).includes(`Saved, but couldn't start: ${expected}`), textOf(draw()));
    assert.doesNotMatch(textOf(draw()), /--[a-z]|b-ompaaaaaaa/);
    if (refusal) assert.equal(nodes.has("bot-copy-recovery"), false);
    else {
      assert.equal(textOf(nodes.get("bot-copy-recovery")), "Copy link command");
      await click("bot-copy-recovery");
      assert.equal(cx.clip, `am attach ${OMP.id} vm/t8 --project ${project} --machine vm`);
    }
    assert.deepEqual(state.closed, []);
  });
}

test("2287 Switch keeps Copy link command on an unconfirmed attachment", async (t) => {
  seed([MAIN, OMP]);
  state.timeoutProbe = "honours";
  t.after(() => { delete state.timeoutProbe; });
  fakeCli({ models: [], accepted: [] });
  const { cx, draw, click } = await menu({ machine: "vm", agent: OMP.agent, live: "vm/t8" });
  draw();
  await click("menu-restart-on");
  draw();
  fakeCli({ refused: "attachment-unconfirmed", terminal: "vm/t8", error: "Unexpected wording." }, 1);
  await click("menu-switch-apply");
  draw();
  assert.equal(textOf(nodes.get("bot-copy-recovery")), "Copy link command");
  await click("bot-copy-recovery");
  assert.equal(cx.clip, `am attach ${OMP.id} vm/t8 --project ${project} --machine vm`);
  assert.deepEqual(state.closed, []);
});

test("2287 Save & start reports an already running bot and offers Apply & restart", async () => {
  seed([MAIN, OMP]);
  const args = fakeCli({ running: "t5", saved: true, warnings: ["A start warning."] });
  const { draw, click } = await menu({ agent: OMP.agent });
  draw();
  await click("menu-restart-on");
  draw();
  await click("menu-switch-agent-claude");
  draw();
  await click("menu-switch-start");
  assert.match(textOf(draw()), /saved.*still running.*until.*restart/i);
  assert.deepEqual(state.closed, []);
  assert.ok(state.notes.some(({ body }) => body === "A start warning."));
  assert.equal(textOf(nodes.get("menu-switch-apply")), "Apply & restart");
  fakeCli({ terminal: "t100", replaced: "t5", saved: true });
  await click("menu-switch-apply");
  assert.deepEqual(args(), [
    `edit ${OMP.id} --project ${project} --agent claude --no-model --start --json`,
    `restart ${OMP.id} --project ${project} --agent claude --no-model --save --idle-only --json`,
  ]);
});

test("2287 Switch identifies an unreachable linked machine", async () => {
  seed([MAIN, OMP]);
  state.offline.add("vm");
  const { draw, click } = await menu({ machine: "vm", agent: OMP.agent });
  draw();
  await click("menu-restart-on");
  assert.match(textOf(draw()), /could not be reached/i);
});

for (const mode of ["menu", "edit"]) for (const scenario of ["running", "stopped", "planned", "leading", "main", "offline"]) {
  test(`PR 4 ${mode} Delete confirms ${scenario} bots inline`, async () => {
    const bot = scenario === "main" ? MAIN : scenario === "planned" ? { ...OMP, planned: { wave: 2 } } : OMP;
    const running = scenario === "running";
    const machine = scenario === "offline" ? "vm" : null;
    seed([MAIN, bot.id === MAIN.id ? OMP : bot, ...(scenario === "leading" ? [{ ...KIMI, lead: OMP.id }] : [])]);
    if (running) {
      state.hcAnswer = ([verb]) => ({ code: 0, stdout: JSON.stringify(verb === "ls"
        ? { terminals: [{ address: "t5", labels: { bot: bot.id }, cwd: project, state: "live" }] }
        : { address: "t5", labels: { bot: bot.id }, cwd: project, state: "live", foreground: { argv: ["omp"] } }), stderr: "" });
    }
    if (machine) state.offline.add(machine);
    const args = fakeCli(running && mode === "edit" ? { terminal: "t5" } : { removed: bot.id });
    const { draw, click } = await open({ form: mode, bot: bot.id, name: bot.name, machine, stale: Boolean(machine),
      planned: Boolean(bot.planned), live: running ? "t5" : null, deletePin: running ? "fakecore/t5/1" : null, helpers: running ? [{ terminal: "t7" }] : [] });
    draw();
    const trigger = mode === "menu" ? "menu-delete" : "bot-delete";
    if (machine) {
      assert.equal(nodes.has(trigger), false);
      state.offline.delete(machine);
      const online = await open({ form: mode, bot: bot.id, name: bot.name, machine });
      online.draw();
      assert.ok(nodes.has(trigger), "the same linked bot can be deleted when online");
      return;
    }
    assert.equal(textOf(nodes.get(trigger)), mode === "menu" ? "Delete…" : "Delete bot…");
    if (mode === "menu") assert.ok(nodes.has("delete-divider"));
    await click(trigger);
    const confirmation = textOf(draw());
    assert.ok(confirmation.includes(`Delete ${bot.name}?`), confirmation);
    assert.match(confirmation, /Conversations and worktrees are kept/);
    assert.doesNotMatch(confirmation, /--(?:stop|detach|reassign)/);
    assert.ok(nodes.has("delete-cancel"));
    if (scenario === "main") {
      assert.match(confirmation, /Promote another bot to main first/);
      assert.equal(nodes.has("delete-confirm"), false);
      assert.equal(nodes.has("delete-reassign"), false);
      return;
    }
    let action = "delete-confirm", flags = "";
    if (running) {
      assert.match(confirmation, /1 helper pane.*will also stop/);
      assert.equal(textOf(nodes.get("delete-stop")), "Stop running pane and delete");
      assert.equal(textOf(nodes.get("delete-detach")), "Keep pane running, delete bot");
      action = "delete-detach";
      flags = " --detach --expect-pane fakecore/t5/1";
    }
    if (scenario === "leading") {
      assert.match(confirmation, /leads kimi-bot.*Reassign them to orch/);
      assert.equal(textOf(nodes.get("delete-reassign")), "Reassign & delete");
      action = "delete-reassign";
      flags = " --reassign-to-main";
    }
    await click("delete-cancel");
    draw();
    assert.ok(nodes.has(trigger));
    await click(trigger);
    draw();
    if (running && mode === "edit") fakeCli({ removed: bot.id });
    await click(action);
    assert.deepEqual(args().filter((line) => line.startsWith("rm ")),
      [`rm ${bot.id} --project ${project}${flags} --json`]);
    assert.equal(state.notes.at(-1)?.body, `Deleted ${bot.name}.`);
    assert.deepEqual(state.closed, ["o9"]);
  });
}

test("PR 4 linked Delete keeps the confirmation open when helpers appear and confirms them explicitly", async () => {
  seed([MAIN, OMP]);
  const args = fakeCli({ refused: "helpers", helpers: 2 }, 1);
  const { draw, click } = await menu({ machine: "vm", live: "vm/t5", deletePin: "fakecore/t5/1" });
  draw();
  await click("menu-delete");
  draw();
  await click("delete-stop");
  assert.match(textOf(draw()), /2 helper panes.*will also stop/);
  assert.equal(textOf(nodes.get("delete-stop")), "Stop running pane and delete");
  fakeCli({ removed: OMP.id });
  await click("delete-stop");
  assert.deepEqual(args(), [
    `rm ${OMP.id} --project ${project} --machine vm --stop --expect-pane fakecore/t5/1 --json`,
    `rm ${OMP.id} --project ${project} --machine vm --stop --expect-pane fakecore/t5/1 --confirm-helpers --expect-helpers 2 --json`,
  ]);
});

test("Delete M6 resolves and sends the displayed linked pane pin", async () => {
  seed([MAIN, OMP]);
  const args = fakeCli({ terminal: "t5", core: "fakecore", created_ms: 12 });
  const { draw, click } = await menu({ machine: "vm", focus: "vm/t5", focusCreated: 12 });
  draw();
  await click("menu-delete");
  draw();
  assert.ok(nodes.has("delete-stop"));
  fakeCli({ removed: OMP.id });
  await click("delete-stop");
  assert.deepEqual(args(), [
    `whois --bot ${OMP.id} --project ${project} --machine vm --json`,
    `rm ${OMP.id} --project ${project} --machine vm --stop --expect-pane fakecore/t5/12 --json`,
  ]);
});

for (const answer of [{ terminal: null }, { terminal: "t5", core: "fakecore", created_ms: 99 }]) {
  test(`Delete with ${answer.terminal ? "a replacement linked pane" : "an unbound linked pane"} offers no Stop`, async () => {
    seed([MAIN, OMP]);
    const args = fakeCli(answer);
    const { draw, click } = await menu({ machine: "vm", focus: "vm/t5", focusCreated: 12 });
    draw();
    await click("menu-delete");
    const text = textOf(draw());
    assert.equal(nodes.has("delete-stop"), false);
    assert.equal(nodes.has("delete-detach"), !answer.terminal);
    assert.ok(nodes.has("delete-cancel"));
    assert.match(text, answer.terminal ? /pane changed/ : /running without an attachment record/);
    if (!answer.terminal) {
      fakeCli({ refused: "unbound-pane" }, 1);
      await click("delete-detach");
      assert.match(textOf(draw()), /stop it in its own terminal/i);
    }
    assert.equal(args().some((line) => line.includes(" --stop")), false);
  });
}

test("Delete names a busy helper and only the lead's explicit second Stop sends force", async () => {
  seed([MAIN, OMP, { ...KIMI, lead: OMP.id }]);
  const args = fakeCli({ refused: "working", helper: "t7" }, 1);
  const { draw, click } = await menu({ live: "t5", deletePin: "fakecore/t5/1", helpers: [{ terminal: "t7" }] });
  draw();
  await click("menu-delete");
  draw();
  await click("delete-reassign");
  assert.match(textOf(draw()), /Helper t7 is working/);
  assert.equal(textOf(nodes.get("delete-reassign")), "Stop now, reassign & delete");
  fakeCli({ removed: OMP.id });
  await click("delete-reassign");
  const [first, second] = args();
  assert.doesNotMatch(first, /--force/);
  assert.match(second, /--stop --expect-pane fakecore\/t5\/1 --force.*--reassign-to-main/);
});

for (const [refused, phrase] of [
  ["runtime-missing", /Install Node .* or Bun on the bot's machine/],
  ["ledger-disagreement", /The two machines disagree about the pane/],
]) {
  test(`Delete explains ${refused} in the confirmation`, async () => {
    seed([MAIN, OMP]);
    fakeCli({ refused }, 1);
    const { draw, click } = await menu({ machine: "vm", live: "vm/t5", deletePin: "fakecore/t5/1" });
    draw();
    await click("menu-delete");
    draw();
    await click("delete-stop");
    assert.match(textOf(draw()), phrase);
  });
}

for (const [action, outcome, phrase] of [
  ["stop", "stopped", /The pane was stopped, but/],
  ["detach", "detached", /The pane was detached and still runs, but/],
]) {
  test(`Delete drops the stale pin and retries after a partial ${action}`, async () => {
    seed([MAIN, OMP]);
    const args = fakeCli({ paneAction: outcome }, 1);
    const { draw, click } = await menu({ live: "t5", deletePin: "fakecore/t5/1" });
    draw();
    await click("menu-delete");
    draw();
    await click(`delete-${action}`);
    assert.match(textOf(draw()), phrase);
    assert.equal(nodes.has("delete-stop"), false);
    fakeCli({ removed: OMP.id });
    await click("delete-confirm");
    assert.deepEqual(args(), [
      `rm ${OMP.id} --project ${project} --${action} --expect-pane fakecore/t5/1 --json`,
      `rm ${OMP.id} --project ${project} --json`,
    ]);
  });
}

test("Edit Delete waits for its pane detection to finish", async () => {
  seed([MAIN, OMP]);
  const cx = makeCx();
  const form = new BotForm({ overlay: "o9", project, form: "edit", bot: OMP.id }, cx);
  const detection = Promise.withResolvers();
  const started = Promise.withResolvers();
  form.detect = () => { started.resolve(); return detection.promise; };
  await started.promise;
  index(form.render(cx));
  assert.equal(Boolean(nodes.get("bot-delete")?.click), false);
  detection.resolve();
  await cx.settle();
  index(form.render(cx));
  assert.equal(typeof nodes.get("bot-delete")?.click, "function");
});
