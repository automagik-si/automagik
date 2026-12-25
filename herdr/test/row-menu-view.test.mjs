// An agent row's menu as it is drawn and used (rowMenuView.js), with the sidebar's side that runs
// what it asks for (paneActions.js PaneRunner): clicks and keys in, Herdr's calls and the one
// toast out. gpui, Herdr and the CLI are stand-ins; time is a clock the test moves.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { all, index, nodes, textOf } from "./gpui-stub.mjs";
import { cases, load, setSnapshot, sidebar as drawnSidebar, state } from "./sidebar-tree.mjs";
import { ROW_HEIGHT } from "../mods/am-sidebar/rowMenu.js";
import { BEAT_MS, BEAT_STALE_MS, CHANGED, FRESH_MS, NOBODY, PaneRunner, REQUESTS_KEY, RUNNING_KEY, runningText } from "../mods/am-sidebar/paneActions.js";

const { RowMenu, herdrIo, openRowMenu, rowOf } = await import("../mods/am-sidebar/rowMenuView.js");

const claude = { key: "claude", name: "Claude Code", agent: true };
const term = (address, more = {}) => ({ address, state: "live", created_ms: 100, name: "fix-login", status: "idle", cwd: "/work/app", program: claude, foreground: { argv: ["claude"], cwd: "/work/app" }, labels: {}, ...more });
const get = (address, more = {}) => ({ address, state: "live", created_ms: 100, pid: 7, status: { state: "idle" }, foreground: { argv: ["claude"], pid: 7 }, ...more });

let cli, panes;
beforeEach(() => {
  cli = [];
  panes = { t9: get("t9"), "lab/t9": get("lab/t9") };
  state.shared.clear();
  Object.assign(state, { terminals: [term("t9")], agentRows: [{ address: "t9", status: "idle", title: "fix login", pinned: false, tab_name: "3", program: claude }],
    panes: [{ pane: "p1", terminal: "t9", tab: "tab1" }], machineRows: [], runs: [], opened: [], closed: [], notes: [], hcCalls: [], calls: [], spaces: [] });
  state.hcAnswer = ([verb, x]) => {
    if (verb === "server") return { code: 0, stdout: JSON.stringify({ core: { id: "core1" } }), stderr: "" };
    if (verb === "machine") return { code: 0, stdout: JSON.stringify({ machines: [{ name: "lab", id: "core-lab", state: "connected" }] }), stderr: "" };
    if (verb === "get") return panes[x] ? { code: 0, stdout: JSON.stringify(panes[x]), stderr: "" } : { code: 3, stdout: "", stderr: JSON.stringify({ error: { kind: "not_found" } }) };
    if (verb === "kill") { delete panes[x]; return { code: 0, stdout: "{}", stderr: "" }; }
    return { code: 0, stdout: "", stderr: "" };
  };
  // `am … --json`, by its words after run.sh and the CLI's path.
  state.execAnswer = (command, args) => {
    if (command !== "env") return { code: 0, stdout: "", stderr: "" };
    const words = args.slice(4, -1);
    cli.push(words.join(" "));
    const { code = 0, ...out } = state.am?.(words) ?? { ok: true };
    return { code, stdout: JSON.stringify(out), stderr: "" };
  };
  state.am = null;
});

/** A menu on the screen and, unless `sidebar` is false, a sidebar that looks at each wait. */
function open(p, { sidebar = true } = {}) {
  let now = Date.now(), handler = null;
  const realNow = Date.now;
  const waits = [], work = [];
  const cx = {
    focus_handle: () => ({ focus() { cx.focused = true; } }), notify() {}, stop_propagation() {},
    write_to_clipboard: (text) => { cx.clip = text; },
    spawn: (fn) => { work.push(Promise.resolve().then(() => fn(cx))); },
    timer: { after: (ms, fn) => { waits.push({ at: now + ms, fn }); }, every() {} },
  };
  const runner = new PaneRunner({ get: (k) => state.shared.get(k), set: (k, v) => state.shared.set(k, v), notify: (n) => state.notes.push(n), changed() {},
    spawn: (fn) => { work.push(Promise.resolve().then(fn)); }, io: null });
  Date.now = () => now;
  const menu = new RowMenu({ overlay: "o1", ...p }, cx);
  runner.host.io = menu.io;
  const settle = async () => {
    for (let i = 0; i < 200 && (work.length || waits.length); i += 1) {
      await Promise.race([Promise.allSettled(work.splice(0)), new Promise((done) => setImmediate(() => setImmediate(done)))]);
      await new Promise((done) => setImmediate(done));
      if (sidebar) runner.tick();
      if (waits.length) { waits.sort((a, b) => a.at - b.at); const w = waits.shift(); now = Math.max(now, w.at); w.fn(cx); }
      await new Promise((done) => setImmediate(done));
    }
    Date.now = realNow;
  };
  const draw = () => { const root = index(menu.render()); handler = all(root)[0].calls.find((c) => c[0] === "on_key_down")[1]; return root; };
  const act = (fn) => async (x) => { Date.now = () => now; draw(); fn(x); await settle(); };
  return { menu, cx, runner, settle, draw, text: () => textOf(draw()), ids: () => { draw(); return [...nodes.keys()].filter((k) => k !== "menu"); },
    click: act((id) => nodes.get(`mi-${id}`).click(null, cx)), key: act((key) => handler({ key }, cx)) };
}

test("the popup: Herdr's own menu look, 236 wide and as tall as its tallest step", () => {
  openRowMenu({ terminal: "t9", kind: "agent" });
  const [popup] = state.opened;
  assert.deepEqual([popup.mod, popup.kind, popup.width, popup.props], ["am-sidebar", "popup", 236, { form: "row", terminal: "t9", kind: "agent", bot: null, machine: null, step: null }]);
  const m = open({ terminal: "t9", kind: "agent" });
  const root = m.draw();
  assert.equal(m.cx.focused, true);
  const rows = all(root).filter((n) => n.click);
  assert.deepEqual(rows.map(textOf), ["Restart", "Update Claude Code…", "Mark as unread", "Pin to the top", "Rename tab", "Copy address t9", "Open in VS Code", "Open folder", "Link as bot…", "Close"]);
  for (const r of rows) assert.ok(r.calls.some((c) => c[0] === "h" && c[1] === ROW_HEIGHT) && all({ __node: r }).some((n) => n.kind === "svg" && n.calls.some((c) => c[0] === "size" && c[1] === 14)));
  assert.equal(rows.filter((r) => r.calls.some((c) => c[0] === "bg")).length, 1, "one row is selected");
  assert.ok(popup.height >= rows.length * ROW_HEIGHT);
});

test("what a row is: its name, folder, agent and machine from what the sidebar lists", () => {
  const r = rowOf({ terminal: "t9" });
  assert.deepEqual([r.kind, r.name, r.agent, r.status, r.tab, r.folder, r.machine, r.offline, r.pinnable], ["agent", "fix login", "claude", "idle", "tab1", "/work/app", null, false, true]);
  state.agentRows[0].tab_name = "Login work";
  assert.equal(rowOf({ terminal: "t9" }).name, "Login work", "a tab someone named, as the row reads");
  state.terminals = [term("lab/t9", { program: { key: "agy" }, foreground: { argv: ["agy"] } })];
  state.machineRows = [{ name: "lab", layout: "unavailable" }];
  const away = rowOf({ terminal: "lab/t9" });
  assert.deepEqual([away.agent, away.machine, away.offline], ["antigravity", "lab", true]);
  assert.match(open({ terminal: "lab/t9" }).text(), /lab is offline/);
  assert.equal(rowOf({ bot: { bot: "b-1", name: "Reviewer" } }).kind, "stopped");
});

// Herdr's own snapshot (fixtures/sidebar/owner-2026-11-02.json) names Claude Code "claude-code"
// and gives no `foreground`.
test("an agent as Herdr reports it: its program's key is the one Update knows", () => {
  const real = (address, key, agent) => {
    const { foreground: _none, ...t } = term(address, { program: { key, agent } });
    return t;
  };
  const labels = (p) => { const m = open(p); return all(m.draw()).filter((n) => n.click).map(textOf); };
  const show = (key, agent = true) => { state.terminals = [real("t9", key, agent)]; state.agentRows[0].program = { key, agent }; };
  show("claude-code");
  assert.equal(rowOf({ terminal: "t9" }).agent, "claude");
  assert.ok(labels({ terminal: "t9", kind: "agent" }).includes("Update Claude Code…"));
  const bot = { bot: "b-1", name: "Reviewer", project: "/p", agent: null, live: "t9", liveCreated: 100, focus: "t9", focusCreated: 100 };
  assert.equal(rowOf({ terminal: "t9", kind: "bot", bot }).agent, "claude", "a bot with no agent of its own");
  show("agy");
  assert.equal(rowOf({ terminal: "t9" }).agent, "antigravity");
  assert.equal(rowOf({ terminal: "t9", kind: "bot", bot }).agent, "antigravity");
  assert.ok(labels({ terminal: "t9", kind: "bot", bot }).includes("Update Antigravity…"));
  const saved = { ...bot, agent: "claude-code" };
  assert.equal(rowOf({ terminal: "t9", kind: "bot", bot: saved }).agent, "antigravity", "the agent that runs, not the one the bot is saved with");
  assert.ok(labels({ terminal: "t9", kind: "bot", bot: saved }).includes("Update Antigravity…"));
  show("my-agent");
  assert.equal(rowOf({ terminal: "t9", kind: "bot", bot: saved }).agent, "my-agent", "an agent runs that has no update here");
  assert.ok(!labels({ terminal: "t9", kind: "bot", bot: saved }).some((l) => l.startsWith("Update")), "never the saved one's");
  show("zsh", false);
  assert.equal(rowOf({ terminal: "t9", kind: "bot", bot: saved }).agent, "claude", "no agent runs there: the saved one, by any of its names");
  assert.equal(rowOf({ terminal: "t9" }).agent, "zsh", "a program that is no agent keeps its key");
  assert.ok(!labels({ terminal: "t9", kind: "agent" }).some((l) => l.startsWith("Update")));
});

// #231: a linked machine's terminal names its parent by the bare id it has there.
test("the terminals that end with one are those of its own machine", () => {
  state.terminals = [term("t2"), term("t3", { parent: "t2" }), term("box/t2"), term("box/t3", { parent: "t2" }), term("box/t4", { parent: "t3" }), term("box/t5", { parent: "box/t2" })];
  const below = (address) => herdrIo({ sleep: async () => {} }).below(address).map((t) => t.address).sort();
  assert.deepEqual(below("box/t2"), ["box/t3", "box/t4", "box/t5"]);
  assert.deepEqual(below("t2"), ["t3"]);
});

test("an idle agent restarts at once: checked, taken by the sidebar, one toast with its new address", async () => {
  state.am = (words) => (words.includes("--check") ? { ok: true, check: true } : { ok: true, terminal: "t12", replaced: "t9", gone: true, place: "tab", mode: "resume", warnings: [] });
  const m = open({ terminal: "t9", kind: "agent" });
  await m.click("restart");
  assert.deepEqual(cli, ["pane restart t9 --expect-pane core1/t9/100 --check", "pane restart t9 --expect-pane core1/t9/100"]);
  assert.deepEqual(state.closed, ["o1"]);
  assert.deepEqual(state.notes.map((n) => [n.title, n.body, n.level]), [["Restart: fix login", "fix login restarted. It is now t12.", "success"]]);
  assert.deepEqual(state.notes[0].action, { name: "am-sidebar.show", args: { terminal: "t12" } });
  assert.deepEqual([state.shared.get(REQUESTS_KEY), state.shared.get(RUNNING_KEY)], [{}, {}]);
});

test("a working agent is asked about once, with Cancel first; only \"Restart now\" passes --force", async () => {
  state.am = (words) => (words.includes("--check") ? { ok: false, refused: "working", reasons: ["working", "helpers"], helpers: 2, code: 1 } : { ok: true, terminal: "t12", gone: true, place: "tab" });
  const m = open({ terminal: "t9", kind: "agent" });
  await m.click("restart");
  assert.equal(cli.length, 1, "nothing but the check ran");
  assert.match(m.text(), /Restart fix login\? It is working\. Restarting now cuts its turn\. 2 helpers will end too\. Cancel Restart now$/);
  await m.key("enter");
  assert.deepEqual([state.closed, cli.length, state.notes], [["o1"], 1, []], "Enter on the question is the safe answer");
  const again = open({ terminal: "t9", kind: "agent" });
  await again.click("restart");
  await again.click("now");
  assert.equal(cli.at(-1), "pane restart t9 --expect-pane core1/t9/100 --force");
});

test("keys: Esc steps back, then closes; a check left behind changes nothing", async () => {
  const m = open({ terminal: "t9", kind: "bot", bot: { bot: "b-1", name: "Reviewer", project: "/p", agent: "claude", live: "t9", liveCreated: 100, focus: "t9", focusCreated: 100, deletePin: "core1/t9/100" } });
  await m.click("manage");
  assert.deepEqual(m.ids(), ["mi-back", "mi-fresh", "mi-switch", "mi-edit", "mi-history", "mi-detach", "mi-delete"]);
  await m.key("escape");
  assert.ok(m.ids().includes("mi-restart"));
  assert.deepEqual(state.closed, []);
  await m.key("escape");
  assert.deepEqual(state.closed, ["o1"]);
  state.am = () => ({ ok: true, check: true });
  const gone = open({ terminal: "t9", kind: "agent" });
  gone.draw();
  nodes.get("mi-restart").click(null, gone.cx);
  assert.match(gone.text(), /One moment…/);
  gone.menu.key({ key: "escape" }, gone.cx);
  await gone.settle();
  assert.deepEqual([state.shared.get(REQUESTS_KEY) ?? {}, state.notes], [{}, []], "closed while it was checked: nothing is asked for");
});

test("with no sidebar on screen nothing is done, it says so, and nothing can run it later", async () => {
  state.am = () => ({ ok: true, check: true });
  const m = open({ terminal: "t9", kind: "agent" }, { sidebar: false });
  await m.click("restart");
  assert.ok(m.text().includes(NOBODY));
  assert.deepEqual([state.shared.get(REQUESTS_KEY), cli.length, state.closed], [{}, 1, []]);
});

test("Close: idle ends at once; pinned asks; an address another program took is left alone", async () => {
  const m = open({ terminal: "t9", kind: "agent" });
  await m.click("close");
  assert.deepEqual(state.hcCalls.filter(([v]) => v === "kill"), [["kill", "t9", "--json"]]);
  assert.equal(state.notes[0].body, "fix login is closed.");
  panes.t9 = get("t9");
  state.agentRows[0].pinned = true;
  const pinned = open({ terminal: "t9", kind: "agent" });
  await pinned.click("close");
  assert.match(pinned.text(), /It is pinned to the top\. Cancel Close now$/);
  panes.t9 = get("t9", { created_ms: 555 });
  const other = open({ terminal: "t9", kind: "agent" });
  await other.click("close");
  assert.ok(other.text().includes(CHANGED));
  assert.equal(state.hcCalls.filter(([v]) => v === "kill").length, 1);
});

test("N7: a remote row's actions name its machine, and it offers nothing of this computer's", async () => {
  state.terminals = [term("lab/t9")];
  state.agentRows = [{ address: "lab/t9", status: "idle", title: "fix login", program: claude }];
  state.am = (words) => (words.includes("--check") ? { ok: true, check: true } : { ok: true, terminal: "lab/t12", gone: true, place: "tab" });
  const m = open({ terminal: "lab/t9", kind: "agent" });
  assert.ok(!m.ids().some((id) => ["mi-open", "mi-reveal", "mi-link"].includes(id)));
  await m.click("restart");
  assert.deepEqual(cli, ["pane restart lab/t9 --expect-pane core-lab/t9/100 --machine lab --check", "pane restart lab/t9 --expect-pane core-lab/t9/100 --machine lab"]);
  const closing = open({ terminal: "lab/t9", kind: "agent" });
  await closing.click("close");
  assert.deepEqual(state.hcCalls.filter(([v]) => v === "kill"), [["kill", "lab/t9", "--json"]]);
});

test("Update: the version there now, then one toast that says only what was read back", async () => {
  state.am = (words) => (words.includes("--check") ? { ok: true, before: "2.4.1" } : { ok: true, state: "same", before: "2.4.1", after: "2.4.1", last: "Done." });
  const m = open({ terminal: "t9", kind: "agent" });
  await m.click("update");
  assert.match(m.text(), /Update Claude Code 2\.4\.1 on this computer\. Running agents keep it until they restart\. Update Update, then restart this one$/);
  await m.click("update-now");
  assert.deepEqual(cli, ["agent update claude --check", "agent update claude"]);
  assert.deepEqual(state.notes.map((n) => n.body), ["Claude Code is still 2.4.1. Done."]);
});

test("Update on a bot running another agent than its saved one checks and updates the one that runs", async () => {
  state.am = (words) => (words.includes("--check") ? { ok: true, before: "0.9" } : { ok: true, state: "same", before: "0.9", after: "0.9", last: "Done." });
  state.terminals = [term("t9", { foreground: { argv: ["/usr/bin/node", "/opt/x/bin/codex.js"], cwd: "/work/app" } })];
  const m = open({ terminal: "t9", kind: "bot", bot: { bot: "b-1", name: "Reviewer", project: "/p", agent: "claude", live: "t9", liveCreated: 100, focus: "t9", focusCreated: 100 } });
  await m.click("update");
  await m.click("update-now");
  assert.deepEqual(cli, ["agent update codex --check", "agent update codex"]);
});

// A word after an option may be that option's value (`--require FILE`, `env -C DIR`), not what runs.
test("Update never takes an option's value in a start command for the agent that runs", async () => {
  const bot = { bot: "b-1", name: "Reviewer", project: "/p", agent: "codex", live: "t9", liveCreated: 100, focus: "t9", focusCreated: 100 };
  const show = (argv, program) => { state.terminals = [term("t9", { program, foreground: { argv, cwd: "/work/app" } })]; state.agentRows[0].program = program; };
  const labels = (p) => { const m = open(p); return all(m.draw()).filter((n) => n.click).map(textOf); };
  state.am = (words) => (words.includes("--check") ? { ok: true, before: "0.9" } : { ok: true, state: "same", before: "0.9", after: "0.9", last: "Done." });
  for (const argv of [["/usr/bin/node", "--require", "/opt/claude.js", "/opt/codex.js"], ["/usr/bin/env", "-C", "/work/claude", "node", "/opt/codex.js"]]) {
    for (const [program, saved] of [[{ key: "codex", agent: true }, "codex"], [{ key: "codex", agent: true }, "claude"], [{ key: "node", agent: false }, "codex"]]) {
      cli.length = 0;
      show(argv, program);
      const m = open({ terminal: "t9", kind: "bot", bot: { ...bot, agent: saved } });
      await m.click("update");
      await m.click("update-now");
      assert.deepEqual(cli, ["agent update codex --check", "agent update codex"], `${argv.join(" ")}, ${program.key}, saved ${saved}`);
    }
    show([...argv.slice(0, -1), "/opt/my-agent.js"], { key: "my-agent", agent: true });
    assert.equal(rowOf({ terminal: "t9", kind: "bot", bot: { ...bot, agent: "omp" } }).agent, "my-agent");
    assert.ok(!labels({ terminal: "t9", kind: "bot", bot: { ...bot, agent: "omp" } }).some((l) => l.startsWith("Update")), "an agent with no update here");
  }
  // With nothing else in the command that could run, a switch before the agent changes nothing, whichever it is.
  for (const argv of [["/usr/bin/node", "--no-warnings", "/opt/codex.js", "--model", "gpt"], ["/usr/bin/node", "--require=/opt/claude.js", "--trace-gc", "/opt/codex.js"],
    ["/usr/bin/node", "--use-strict", "/opt/codex.js", "resume", "s1"], ["node", "--tls-min-v1.2", "/opt/codex.js", "fix app.js"], ["/usr/bin/bun", "--smol", "/opt/codex.js", "-c", "a=1"],
    ["env", "-i", "A=1", "codex"], ["nice", "-5", "codex"], ["sudo", "-E", "codex"], ["npx", "-y", "codex"], ["node", "--a-new-switch", "/opt/codex.js"],
    // An option known to take the next word, before it.
    ["node", "-r", "/opt/claude.js", "/opt/codex.js"], ["node", "--no-warnings", "--import", "/opt/claude.js", "--trace-gc", "/opt/codex.js"], ["bun", "--preload", "/opt/claude.js", "/opt/codex.js"],
    ["/usr/bin/env", "-u", "time", "-a", "claude", "node", "/opt/codex.js"], ["env", "-C", "/work/claude", "-u", "A", "B=1", "codex"]]) {
    for (const p of [{ kind: "agent" }, { kind: "bot", bot: { ...bot, agent: "claude" } }, { kind: "bot", bot: { ...bot, agent: "omp" } }]) {
      cli.length = 0;
      show(argv, { key: "node", agent: false });
      const m = open({ terminal: "t9", ...p });
      await m.click("update");
      await m.click("update-now");
      assert.deepEqual(cli, ["agent update codex --check", "agent update codex"], `${argv.join(" ")}, ${p.kind} ${p.bot?.agent}`);
    }
  }
  // In doubt, and Herdr names only the runtime: the saved agent when it is the one that follows, else none.
  for (const argv of [["sudo", "-p", "claude", "codex"], ["node", "--title", "claude", "--trace-gc", "/opt/codex.js"], ["npx", "-p", "claude", "codex"], ["node", "--title", "claude", "/opt/My Tools/my-agent.js"]]) {
    const same = !argv.at(-1).includes("my-agent");
    for (const program of [{ key: "node", agent: false }, null]) {
      show(argv, program);
      assert.equal(rowOf({ terminal: "t9", kind: "bot", bot }).agent, same ? "codex" : program?.key ?? null, argv.join(" "));
      for (const p of [{ kind: "agent" }, { kind: "bot", bot: { ...bot, agent: "claude" } }, { kind: "bot", bot: { ...bot, agent: "omp" } }]) {
        assert.ok(!labels({ terminal: "t9", ...p }).some((l) => l.startsWith("Update")), `${argv.join(" ")}, ${p.kind} ${p.bot?.agent}`);
      }
    }
    show(argv, { key: "my-agent", agent: true });
    assert.equal(rowOf({ terminal: "t9", kind: "bot", bot }).agent, "my-agent", argv.join(" "));
  }
  // An option that holds its value, or env's own `-u NAME`, leaves the agent where it is.
  for (const argv of [["/usr/bin/node", "--max-old-space-size=8192", "/opt/codex.js"], ["env", "-u", "CODEX_HOME", "A=1", "codex"], ["env", "--", "codex"],
    ["node", "--title=x", "/opt/codex.js", "/work/claude.js"], ["env", "--", "codex", "claude"]]) {
    show(argv, { key: "node", agent: false });
    assert.equal(rowOf({ terminal: "t9", kind: "bot", bot: { ...bot, agent: "claude" } }).agent, "codex", argv.join(" "));
  }
  // Which program is an agent is read from the one that names it.
  state.terminals = [term("t9", { program: { key: "zsh" }, foreground: { argv: ["zsh"] } })];
  state.agentRows[0].program = { key: "claude", agent: true };
  assert.equal(rowOf({ terminal: "t9", kind: "bot", bot }).agent, "codex");
  // A terminal with no program of its own: the agents list names it. An unfinished command breaks nothing.
  state.terminals = [term("t9", { program: null, foreground: { argv: ["env", "-u"] } })];
  assert.equal(rowOf({ terminal: "t9", kind: "bot", bot }).agent, "claude");
});

test("quick rows act through Herdr and close; Copy says Copied first", async () => {
  for (const [id, runs] of [["pin", [["terminal.pin", { terminal: "t9", pinned: true }]]], ["rename", [["tab.rename", { id: "tab1" }]]]]) {
    Object.assign(state, { runs: [], closed: [] });
    await open({ terminal: "t9", kind: "agent" }).click(id);
    assert.deepEqual([state.runs, state.closed], [runs, ["o1"]]);
  }
  await open({ terminal: "t9", kind: "agent" }).click("unread");
  assert.deepEqual(state.shared.get("agents.unread"), { t9: { left: false } });
  await open({ terminal: "t9", kind: "agent" }).click("read");
  assert.deepEqual(state.shared.get("agents.unread"), {});
  state.closed = [];
  const m = open({ terminal: "t9", kind: "agent" });
  m.draw();
  nodes.get("mi-copy").click(null, m.cx);
  assert.deepEqual([m.cx.clip, state.closed], ["t9", []]);
  assert.match(m.text(), /Copied/);
  await m.settle();
  assert.deepEqual(state.closed, ["o1"]);
  await open({ terminal: "t9", kind: "agent" }).click("open");
  assert.deepEqual(state.calls.filter((c) => c.command === "code").map((c) => c.args), [["/work/app"]]);
  await open({ terminal: "t9", kind: "helper" }).click("show");
  assert.equal(state.runs.at(-1)[1].terminal, "t9");
});

const reviewer = { bot: "b-1", name: "Reviewer", project: "/p", agent: "claude", live: "t9", liveCreated: 100, focus: "t9", focusCreated: 100, deletePin: "core1/t9/100" };
test("a bot: Restart waits for its turn when asked, Stop and the rest go to the bot's own forms", async () => {
  panes.t9 = get("t9", { status: { state: "working" } });
  state.am = () => ({ queued: true, terminal: "t9" });
  const m = open({ terminal: "t9", kind: "bot", bot: reviewer });
  await m.click("restart");
  assert.match(m.text(), /When it is idle Restart now Cancel$/);
  await m.click("when-idle");
  assert.deepEqual(cli, ["restart b-1 --project /p --expect-pane core1/t9/100"]);
  assert.equal(state.notes[0].body, "Reviewer will restart when it is idle.");
  cli = [];
  state.am = () => ({ id: "b-1", stopped: true });
  const stop = open({ terminal: "t9", kind: "bot", bot: reviewer });
  await stop.click("stop");
  await stop.click("now");
  assert.deepEqual(cli, ["stop b-1 --project /p --expect-pane core1/t9/100 --force"]);
  for (const view of ["history", "detach", "switch", "delete"]) {
    state.opened = [];
    const manage = open({ terminal: "t9", kind: "bot", bot: reviewer });
    await manage.click("manage");
    await manage.click(view);
    const { props } = state.opened[0];
    assert.deepEqual([props.form, props.view, props.bot, props.live], ["menu", view, "b-1", "t9"]);
  }
  state.opened = [];
  await open({ terminal: "t9", kind: "agent" }).click("link");
  assert.deepEqual([state.opened[0].props.form, state.opened[0].props.terminal], ["attach", "t9"]);
});

test("a bot's new conversation starts one: from Manage, and from the toast that said it can't resume", async () => {
  state.am = () => ({ terminal: "t12", replaced: "t9" });
  const m = open({ terminal: "t9", kind: "bot", bot: reviewer });
  await m.click("manage");
  await m.click("fresh");
  assert.deepEqual(cli, ["restart b-1 --project /p --idle-only --fresh --expect-pane core1/t9/100"]);
  const toast = open({ terminal: "t9", kind: "bot", bot: reviewer, step: "fresh" });
  await toast.settle();
  assert.equal(cli.at(-1), cli[0]);
});

test("opened at a step, Esc leaves from it", async () => {
  state.am = () => ({ ok: false, refused: "working", code: 1 });
  const m = open({ terminal: "t9", kind: "agent", step: "restart" });
  await m.settle();
  assert.match(m.text(), /^Restart fix login\?/);
  await m.key("escape");
  assert.deepEqual(state.closed, ["o1"]);
});

// ---- the sidebar's side ----

function sidebar(now = 1_000_000) {
  const shared = new Map(), notes = [], work = [];
  const clock = { now };
  let release;
  const held = new Promise((done) => { release = done; });
  const host = { get: (k) => shared.get(k), set: (k, v) => shared.set(k, v), notify: (n) => notes.push(n), changed() {}, spawn: (fn) => work.push(fn()),
    io: { now: () => clock.now, offline: () => false, cli: async () => { await held; return { code: 0, out: { ok: true, state: "same", before: "1", after: "1" } }; } } };
  return { shared, notes, work, clock, release, runner: new PaneRunner(host) };
}
const update = (id, at, more = {}) => ({ [id]: { id, what: "update", terminal: "t9", agent: "claude", machine: null, name: "fix-login", at, ...more } });

test("the sidebar runs one update per agent and machine, keeps it alive and drops what is stale", async () => {
  const s = sidebar();
  s.shared.set(REQUESTS_KEY, { ...update("a", s.clock.now), ...update("old", s.clock.now - FRESH_MS) });
  s.runner.tick();
  assert.deepEqual([s.work.length, s.shared.get(REQUESTS_KEY)], [1, {}]);
  assert.equal(runningText(s.shared.get(RUNNING_KEY), "t9", s.clock.now), "Updating…");
  s.shared.set(REQUESTS_KEY, update("b", s.clock.now));
  s.runner.tick();
  assert.deepEqual([s.work.length, s.notes.map((n) => n.body)], [1, ["An update is already running. Nothing was done."]]);
  for (let i = 0; i * BEAT_MS < BEAT_STALE_MS * 2; i += 1) { s.clock.now += BEAT_MS; s.runner.tick(); }
  assert.equal(runningText(s.shared.get(RUNNING_KEY), "t9", s.clock.now), "Updating…", "still renewed while it runs");
  s.release();
  await Promise.all(s.work);
  assert.deepEqual([s.shared.get(RUNNING_KEY), s.notes.length], [{}, 2]);
});

// ---- the sidebar's rows ----

test("every agent row opens the one menu: bots, their helpers, plain agents and sub-agents, on any machine", async () => {
  const Spaces = await load();
  const [, snap] = cases().find(([name]) => name.startsWith("synthetic n=4"));
  setSnapshot(snap);
  const s = drawnSidebar(Spaces, snap);
  index(s.render({ notify() {} }));
  const seen = {};
  for (const [id, node] of nodes) {
    const kind = /^(ag-|sub-|row-h:|row-b:)/.exec(id)?.[1];
    if (!kind) continue;
    state.opened = [];
    node.calls.find((c) => c[0] === "on_mouse_down" && c[1] === "right")[2]();
    const { props } = state.opened[0];
    assert.equal(props.form, "row", id);
    assert.equal(props.machine, props.terminal?.includes("/") ? props.terminal.split("/")[0] : null, id);
    (seen[kind] ??= new Set()).add(props.kind);
    if (props.kind === "bot") {
      // A result's button finds the same row by its terminal, at the step it names.
      state.opened = [];
      s.openMenuOf(props.terminal, "restart");
      assert.deepEqual([state.opened[0].props.bot.bot, state.opened[0].props.step], [props.bot.bot, "restart"]);
    }
  }
  assert.deepEqual(Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, [...v].sort()])),
    { "ag-": ["agent"], "sub-": ["helper"], "row-h:": ["helper"], "row-b:": ["bot"] });
  state.opened = [];
  s.openMenuOf("t9", "close");
  assert.deepEqual([state.opened[0].props.kind, state.opened[0].props.step], ["agent", "close"]);
  // With no terminal of its own, a bot is stopped.
  const none = { ...snap, terminals: snap.terminals.map((x) => ({ ...x, labels: {} })) };
  setSnapshot(none);
  index(drawnSidebar(Spaces, none).render({ notify() {} }));
  const [, row] = [...nodes].find(([id]) => id.startsWith("row-b:"));
  state.opened = [];
  row.calls.find((c) => c[0] === "on_mouse_down" && c[1] === "right")[2]();
  assert.deepEqual([state.opened[0].props.kind, state.opened[0].props.terminal], ["stopped", null]);
});

test("the sidebar as Herdr starts it takes a menu's request on its timer and shows the row as busy", async () => {
  const Spaces = await load();
  const every = [], work = [], view = Object.create(Spaces.prototype);
  const cx = { notify() {}, focus_handle: () => ({ focus() {} }), spawn: (fn) => { work.push(Promise.resolve().then(() => fn(cx))); }, timer: { every: (ms, fn) => every.push([ms, fn]), after() {} } };
  const warn = console.error;
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  console.error = () => {};
  try {
    view.init(null, cx);
    state.shared.set(REQUESTS_KEY, update("a", Date.now()));
    for (const [ms, fn] of every) if (ms === 250) fn(cx);
    assert.deepEqual(state.shared.get(REQUESTS_KEY), {});
    assert.equal(textOf(view.runs({}, "t9") ?? (view.running = state.shared.get(RUNNING_KEY), view.runs({ muted: "" }, "t9"))), "Updating…");
    for (let i = 0; i < 50 && !state.notes.some((n) => n.title === "Update Claude Code"); i += 1) await new Promise((done) => setTimeout(done, 10));
  } finally { console.error = warn; }
  assert.ok(cli.includes("agent update claude"), cli.join("; "));
  assert.ok(state.notes.some((n) => n.title === "Update Claude Code"));
});
