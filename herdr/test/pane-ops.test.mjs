// `am pane restart` (paneOps.mjs): a replacement starts first and the old terminal ends only once
// it is up. The core here is a small in-memory one that logs every call; the CLI cases at the end
// run the real verb against the tests' stand-in hc.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { placeOf, relaunchPlan, replacementLabels, replacementName, restartPane, sessionInFront, splitLaunch } from "../mods/am-sidebar/paneOps.mjs";
import { AGENTS } from "../mods/am-sidebar/models.js";
import { ledgerPath, startRow } from "../mods/am-sidebar/workers.js";
import { PACK, scene as accounts } from "./accounts-fixture.mjs";
import { ID, SID, SID2, at, ledgerOf, restartScene, runCall, scene, team, term } from "./cli-test-helpers.mjs";

const PIN = "core1/t9/100";
const HERDR_WRAP = ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh"];
const HERDR_SHELL = ["sh", "-c", 'shell=${SHELL:-/bin/sh}\ncase "${shell##*/}" in\n  *) exec "$shell" -lic \'"$@"; exec "$0" -li\' "$shell" "$@" ;;\nesac', "sh"];
const pane = (more = {}) => ({ address: "t9", name: "fix-login", state: "live", created_ms: 100, pid: 7, cwd: "/work/app", parent: null, die_with_parent: false,
  labels: { "herdr.space": "sp1", "herdr.tab": "tb1", "agent.session": SID, "herdr.pinned": "1" }, status: { state: "idle" },
  argv: ["claude", "--model", "opus"], foreground: { argv: ["claude", "--model", "opus"], pid: 7 }, ...more });
const helper = (address, parent = "t9") => ({ address, parent, state: "live", die_with_parent: true, created_ms: 1 });

/**
 * An in-memory core with one terminal (`old`). `log` keeps the order of what changes something;
 * `on(step, core)` runs at a step ("run", "up", "end"), to change the world in between.
 */
function core(old = pane(), { on = () => {}, up = "live", below = [], children = [], screen = null, end = true, run = true, ...io } = {}) {
  const log = [], terminals = new Map(old ? [[old.address, old]] : []);
  const c = { log, terminals, below, io: {
    self: null, agents: AGENTS, realpath: (p) => p,
    core: async () => "core1",
    get: async (t) => terminals.get(t) ?? null,
    below: async () => c.below, children: async () => children, screen: async () => screen,
    bound: async () => false, protects: async () => false, record: async () => null, known: async () => null, worker: async () => null,
    names: async () => new Set(["fix-login"]),
    prepare: async (plan) => ({ argv: plan.argv, path: plan.ownPath ? null : "/bin" }),
    run: async (args) => {
      log.push(["run", ...args]);
      if (!run) throw new Error("hc run failed");
      const cut = args.indexOf("--");
      terminals.set("t12", { ...old, address: "t12", created_ms: 900, argv: cut < 0 ? [] : args.slice(cut + 1) });
      on("run", c);
      return { address: "t12", created_ms: 900 };
    },
    up: async (t) => { log.push(["up", t]); on("up", c); return { state: up, get: terminals.get(t), ...(up === "live" ? {} : { why: "it exited" }) }; },
    end: async (t) => { log.push(["end", t]); on("end", c); if (end) terminals.delete(t); return end; },
    moved: async () => { log.push(["moved"]); return []; }, ...io,
  } };
  return c;
}
const restart = async (c, more = {}) => restartPane({ terminal: "t9", pin: PIN, ...more }, c.io);
const steps = (c) => c.log.map(([what, x]) => (what === "end" || what === "up" ? `${what} ${x}` : what));
const words = (c) => { const [, ...args] = c.log.find((x) => x[0] === "run"); return args; };

test("the new one starts and is up before the old one ends", async () => {
  const c = core();
  assert.deepEqual(await restart(c), { ok: true, terminal: "t12", replaced: "t9", gone: true, place: "tab", mode: "resume", warnings: [] });
  assert.deepEqual(steps(c), ["run", "up t12", "end t9", "moved"]);
  const args = words(c);
  assert.deepEqual(args.slice(args.indexOf("--") + 1), ["/usr/bin/env", "PATH=/bin", "claude", "--model", "opus", "--resume", SID]);
  for (const label of ["herdr.space=sp1", "herdr.tab=tb1", "herdr.pinned=1", `agent.session=${SID}`]) assert.ok(args.includes(label), label);
  assert.equal(args[args.indexOf("--cwd") + 1], "/work/app");
  assert.ok(args.includes("--no-parent"));
  assert.equal(args[args.indexOf("--name") + 1], "fix-login-r2", "the old one still has its name while both live");
});

test("N6: a replacement that doesn't start leaves the old terminal untouched", async () => {
  for (const [name, options] of [["hc run fails", { run: false }], ["it ends", { up: "ended" }], ["it is never up", { up: "late" }],
    ["its command can't be prepared", { prepare: async () => { throw new Error("its folder isn't there"); } }],
    ["readiness can't be read", { up: async () => { throw new Error("hc is away"); } }]]) {
    const c = core(pane(), options);
    const out = await restart(c, { force: true });
    assert.deepEqual([out.ok, out.refused], [false, "start-failed"], name);
    assert.ok(c.terminals.has("t9"), name);
    assert.ok(!steps(c).includes("end t9"), `${name}: ${steps(c)}`);
    assert.ok(!c.terminals.has("t12") || steps(c).includes("end t12"), `${name}: the failed one is cleaned up`);
    assert.ok(!steps(c).includes("moved"));
  }
});

test("N5: any part of the pin that differs refuses, before anything starts", async () => {
  for (const [old, pin] of [[pane({ created_ms: 101 }), PIN], [pane(), "core2/t9/100"], [pane(), "core1/t8/100"], [pane(), "core1/t9/99"], [null, PIN], [pane({ state: "finished" }), PIN]]) {
    for (const force of [false, true]) {
      const c = core(old);
      const out = await restartPane({ terminal: "t9", pin, force, fresh: force }, c.io);
      assert.deepEqual([out, c.log], [{ ok: false, refused: "pane-changed" }, []], `${pin} ${force}`);
    }
  }
  const c = core(pane(), { on: (step, x) => { if (step === "up") x.terminals.set("t9", pane({ created_ms: 555 })); } });
  assert.equal((await restart(c)).refused, "pane-changed", "another program took the address while the new one started");
  assert.deepEqual(steps(c), ["run", "up t12", "end t12"]);
});

const shell = { argv: ["/bin/zsh", "-l"], status: null, foreground: { argv: ["/bin/zsh", "-l"], pid: 7 } };
test("N4: a working, waiting or unknown terminal is refused with every reason at once, and nothing starts", async () => {
  for (const [old, options, code, more] of [
    [{ status: { state: "working" } }, {}, "working"],
    [{ status: { state: "blocked" } }, {}, "blocked"],
    [{ status: { state: "error" } }, {}, "blocked"],
    [{ status: { state: "unknown" } }, {}, "status-unknown"],
    [{ status: null }, {}, "status-unknown"],
    [{}, { screen: "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel" }, "blocked"],
    [{ argv: ["npm", "run", "dev"], status: null, foreground: { argv: ["npm", "run", "dev"], pid: 7 } }, {}, "shell-has-children", { program: "npm" }],
    [{ ...shell, foreground: { argv: ["/usr/bin/make"], pid: 8 } }, {}, "shell-has-children", { program: "make" }],
    [shell, { children: ["42"] }, "shell-has-children"],
    [shell, { children: null }, "status-unknown"],
    [{}, { below: [helper("t10"), helper("t11", "t10")] }, "helpers", { helpers: 2 }],
  ]) {
    for (const check of [false, true]) {
      const c = core(pane(old), options);
      const out = await restart(c, { check });
      assert.deepEqual([out.ok, out.refused, c.log], [false, code, []], code);
      for (const [k, v] of Object.entries(more ?? {})) assert.equal(out[k], v);
    }
    const forced = core(pane(old), options);
    assert.equal((await restart(forced, { force: true })).ok, true, `--force: ${code}`);
  }
  const all = await restart(core(pane({ status: { state: "working" }, labels: {} }), { below: [helper("t10")] }), { check: true });
  assert.deepEqual([all.refused, all.reasons], ["working", ["working", "helpers", "no-session"]]);
});

test("busy again while the new one started: the old turn is kept and the new one ends", async () => {
  const c = core(pane(), { on: (step, x) => { if (step === "up") x.terminals.set("t9", pane({ status: { state: "working" } })); } });
  const out = await restart(c);
  assert.deepEqual([out.ok, out.refused], [false, "working"]);
  assert.deepEqual(steps(c), ["run", "up t12", "end t12"]);
  const grew = core(pane(), { below: [helper("t10")], on: (step, x) => { if (step === "up") x.below = [helper("t10"), helper("t11")]; } });
  assert.equal((await restart(grew, { force: true })).refused, "helpers", "a helper the person was never asked about");
  assert.ok(grew.terminals.has("t9"));
});

test("an old terminal that won't end is never called gone", async () => {
  const out = await restart(core(pane(), { end: false }));
  assert.deepEqual([out.ok, out.refused, out.terminal, out.gone], [false, "old-still-running", "t12", undefined]);
});

test("a core that doesn't answer refuses, and never reads as a missing terminal", async () => {
  const away = async () => { throw new Error("hc is away"); };
  for (const io of [{ get: away }, { core: away }, { below: away }]) {
    const c = core(pane(), io);
    assert.deepEqual([(await restart(c, { force: true })).refused, c.log], ["unanswered", []]);
  }
});

test("a bot's terminal, the caller's own and one on a chosen login are not this verb's", async () => {
  for (const [io, code] of [[{ bound: async () => true }, "bot-pane"], [{ self: "t9" }, "own-pane"], [{ self: "fix-login" }, "own-pane"], [{ protects: async () => true }, "chosen-home"]]) {
    const c = core(pane(), io);
    assert.deepEqual([(await restart(c, { force: true, fresh: true })).refused, c.log], [code, []]);
  }
});

test("--check changes nothing and says the restart can go", async () => {
  const c = core();
  assert.deepEqual(await restart(c, { check: true }), { ok: true, check: true, terminal: "t9", place: "tab", mode: "resume", helpers: 0 });
  assert.deepEqual(c.log, []);
});

test("a conversation is resumed by its own id or asked about, never guessed", async () => {
  const none = pane({ labels: { "herdr.space": "sp1" } });
  assert.deepEqual((await restart(core(none))).reasons, ["no-session"]);
  assert.equal((await restart(core(none), { force: true })).refused, "no-session", "--force is not an answer to it");
  const c = core(pane());
  const out = await restart(c, { fresh: true });
  assert.deepEqual([out.ok, out.mode], [true, "fresh"]);
  assert.ok(!words(c).some((w) => w.includes(SID) || ["--resume", "--continue"].includes(w)));
  const known = core(none, { known: async () => SID2 });
  assert.equal((await restart(known)).mode, "resume");
  assert.ok(words(known).includes(SID2));
});

test("Claude's own record of the running process names its session, after a /clear too", () => {
  const get = pane();
  assert.equal(sessionInFront(get, "claude", { pid: 7, sessionId: SID2, startedAt: 150 }), SID2);
  for (const record of [null, { pid: 8, sessionId: SID2, startedAt: 150 }, { pid: 7, sessionId: SID2, startedAt: 99 }, { pid: 7, sessionId: "x", startedAt: 150 }]) {
    assert.equal(sessionInFront(get, "claude", record), SID, "another process's record is not this one's");
  }
  assert.equal(sessionInFront(pane({ labels: {} }), "claude", null), null);
});

test("parent, notes and keep are carried; the marks of one launch are not", async () => {
  const args = async (more) => { const c = core(pane(more)); await restart(c, { force: true }); return words(c); };
  const kid = await args({ parent: "t2", die_with_parent: true });
  assert.deepEqual([kid[kid.indexOf("--parent") + 1], kid.includes("--outlive-parent"), kid.includes("--no-notify")], ["t2", false, false]);
  const loose = await args({ parent: "t2", die_with_parent: false, notify: false, keep: true });
  for (const flag of ["--outlive-parent", "--no-notify", "--keep"]) assert.ok(loose.includes(flag), flag);
  assert.deepEqual(replacementLabels({ labels: { a: "1", "herdr.restart-launch": "x", "agent.session": SID } }), { a: "1", "agent.session": SID });
  assert.deepEqual(replacementLabels({ labels: { a: "1", "agent.session": SID, "revive.session": SID } }, { fresh: true }), { a: "1" });
  assert.deepEqual([{ "herdr.tab": "t", "herdr.space": "s" }, { "herdr.space": "s" }, {}].map(placeOf), ["tab", "space", "none"]);
  assert.equal(replacementName("a".repeat(32), new Set()).length, 31);
  assert.equal(replacementName("fix-r2", new Set(["fix-r2"])), "fix-r3");
  assert.equal(replacementName(null, new Set()), null);
});

test("how a terminal was launched: the env words and the shell that stays around a program", () => {
  const program = ["claude", "--model", "opus"];
  for (const before of [[], HERDR_WRAP, HERDR_SHELL, ["/usr/bin/env", "-u", "X", "A=1"], ["/bin/bash", "-ic", '"$@"; exec "$0" -i', "/bin/bash", "/usr/bin/env", "A=1"]]) {
    assert.deepEqual(splitLaunch([...before, ...program]), { before, program });
  }
  assert.deepEqual(splitLaunch(["sh", "-c", 'claude --x "$@"', "sh", "fix it"]).before, [], "a template's own command is no wrapper");
  assert.deepEqual(splitLaunch(["/bin/zsh", "-l"]), { before: [], program: ["/bin/zsh", "-l"] });
  assert.deepEqual(splitLaunch(null), { before: [], program: [] });
});

test("what runs again keeps the person's own words", () => {
  const plan = (argv, front, more = {}) => relaunchPlan({ get: { argv, foreground: { argv: front }, status: { state: "idle" } }, agents: AGENTS, session: SID, ...more });
  assert.deepEqual(plan([...HERDR_WRAP, "claude", "--permission-mode", "plan"], ["claude", "--permission-mode", "plan"]).argv,
    [...HERDR_WRAP, "claude", "--permission-mode", "plan", "--resume", SID]);
  assert.deepEqual(plan([...HERDR_SHELL, "claude", "--resume", SID2], ["claude"]).argv, [...HERDR_SHELL, "claude", "--resume", SID], "its old resume words go");
  assert.deepEqual(plan(["agy", "--dangerously-skip-permissions"], ["agy"], { fresh: true }).argv, ["agy", "--dangerously-skip-permissions"], "how it may act isn't changed");
  assert.deepEqual(plan(["claude", "fix the login bug"], ["claude"]).argv, ["claude", "--resume", SID], "its first prompt isn't sent again");
  const typed = plan(["/bin/zsh", "-l"], ["/opt/x/2.1/bin/claude", "--model", "opus"]);
  assert.deepEqual([typed.argv.slice(2), typed.ownPath], [['"$@"; exec "${SHELL:-sh}" -i', "sh", "claude", "--model", "opus", "--resume", SID], false], "typed into a shell: the shell stays");
  // An agent that is a script shows its runtime in front (a #! line): the runtime is not the agent.
  const words = (front) => plan(["/bin/zsh", "-l"], front, { fresh: true }).argv.slice(4);
  assert.deepEqual(words(["/usr/bin/bun", "/h/.bun/bin/omp", "--model=kimi/k3"]), ["omp", "--model=kimi/k3"]);
  assert.deepEqual(words(["/usr/bin/node", "/opt/x/bin/codex.js", "--model", "gpt"]), ["codex", "--model", "gpt"]);
  for (const typed of [["/usr/bin/node", "--max-old-space-size=8192", "/opt/x/bin/codex.js"], ["/usr/bin/nice", "/opt/x/bin/claude"], ["bun", "/h/.bun/bin/omp"], ["/usr/bin/node", "codex.js"]]) {
    assert.deepEqual(words(typed), typed, "anything else in front of the agent is the person's own");
  }
  // A command the person configured (programs.json) goes back whole, script and all, its own flags once.
  const front = ["/usr/bin/node", "/opt/codex.js", "--model", "gpt"];
  for (const [run, want] of [[front.slice(0, 2), front], [["/usr/bin/node", "/opt/new/codex.js", "--model", "gpt"], front], [["env", "A=1", "codex"], ["env", "A=1", "codex", "--model", "gpt"]],
    [["/usr/bin/node", "--no-warnings", "/opt/new/codex.js"], front],
    // Where the agent isn't found in it, what ran is kept.
    [["/usr/bin/env", "-C", "/work/app", "node", "/opt/codex.js"], front], [["/usr/bin/env", "-C", "/work/codex", "node", "/opt/codex.js"], front], [["/usr/bin/node", "--require", "/opt/hook.js", "/opt/codex.js"], front],
    [["env", "A=1", "mise", "x", "codex"], front]]) {
    const agents = { ...AGENTS, codex: { ...AGENTS.codex, run } };
    assert.deepEqual(plan(["/bin/zsh", "-l"], front, { fresh: true, agents }).argv.slice(4), want);
    assert.deepEqual(plan(["/bin/zsh", "-l"], front, { agents }).argv.slice(4), [...want, "resume", SID]);
  }
  // The same program in front of both: its configured name finds the version installed now, and nothing else changes.
  const old = "/versions/v22/bin/node", flagged = ["--no-warnings", "/opt/codex.js", "--model", "gpt"];
  for (const [run, front, want] of [[["node", "--no-warnings", "/opt/codex.js"], [old, ...flagged], ["node", ...flagged]], [["node", "/opt/codex.js"], [old, ...flagged], ["node", ...flagged]],
    [["node", "--no-warnings", "/opt/codex.js"], [old, "/opt/codex.js"], ["node", "/opt/codex.js"]],
    // The script that ran stays: the configured one may be relative to another folder, or what ran may be no agent at all.
    [["node", "./node_modules/codex/bin/codex.js"], ["/usr/bin/node", "/repo/node_modules/codex/bin/codex.js"], ["node", "/repo/node_modules/codex/bin/codex.js"]],
    [["node", "/opt/codex.js"], ["/usr/bin/node", "/w/node_modules/.bin/nodemon"], ["node", "/w/node_modules/.bin/nodemon"]],
    [["bun", "./codex.js"], ["/usr/bin/node", "/repo/codex.js"], ["bun", "/repo/codex.js"]],
    [["python3.12", "/opt/codex.py"], ["/usr/bin/python3", "/h/bin/codex"], ["python3.12", "/h/bin/codex"]],
    [["nice", "./node_modules/.bin/codex"], ["/usr/bin/node", "/repo/codex.js"], ["/usr/bin/node", "/repo/codex.js"]],
    [["nice", "codex"], ["/usr/bin/nice", "/opt/x/codex"], ["nice", "/opt/x/codex"]],
    [["/usr/bin/bun", "/opt/codex.js"], ["node", "/repo/codex.js"], ["node", "/repo/codex.js"]],
    [["node", "/new/codex.js"], ["/old/2.1/codex", "--model", "gpt"], ["node", "/new/codex.js", "--model", "gpt"]],
    // A runtime alone is no agent, whatever it is configured to run.
    [["/usr/bin/node", "/opt/codex.js"], ["/usr/bin/node"], ["/usr/bin/node"]], [["/usr/bin/python3.12", "/opt/codex.py"], ["/usr/bin/python3.12"], ["/usr/bin/python3.12"]]]) {
    assert.deepEqual(plan(["/bin/zsh", "-l"], front, { fresh: true, agents: { ...AGENTS, codex: { ...AGENTS.codex, run } } }).argv.slice(4), want);
  }
  assert.deepEqual(plan(["sh", "-c", "claude --model opus"], ["claude", "--model", "opus"]).argv, ["sh", "-c", 'claude --model opus "$@"', "sh", "--resume", SID]);
  assert.deepEqual(plan(["claude"], ["codex"]), { refused: "no-command" }, "which of the two isn't known");
  assert.deepEqual(plan(["hermes"], ["hermes"], { session: null }), { refused: "no-session" });
});

test("a script whose path has a blank in it is no prompt: it runs again, and only the prompt goes", () => {
  const script = "/opt/My Tools/codex.js";
  const plan = (argv, front, more = {}) => relaunchPlan({ get: { argv, foreground: { argv: front }, status: { state: "idle" } }, agents: AGENTS, session: SID, ...more }).argv;
  const typed = (front, run = ["codex"], more = {}) => plan(["/bin/zsh", "-l"], front, { agents: { ...AGENTS, codex: { ...AGENTS.codex, run } }, ...more }).slice(4);
  const flagged = ["/usr/bin/node", "--max-old-space-size=8192", script], bare = ["/usr/bin/node", script];
  for (const [front, run, want] of [[flagged, ["codex"], flagged], [bare, ["node", "--no-warnings", "/new/codex.js"], ["node", script]], [bare, ["codex"], ["codex"]],
    [bare, ["node", "/new/My Tools/codex.js"], ["node", script]], [[script], ["node", "--no-warnings", "/new/codex.js"], [script]]]) {
    for (const rest of [[], ["--model", "gpt"], ["resume", SID2], ["fix the login bug"], ["resume", SID2, "fix the login bug"]]) {
      const kept = rest[0] === "--model" ? rest : [];
      assert.deepEqual(typed([...front, ...rest], run, { fresh: true }), [...want, ...kept], [...front, ...rest].join(" "));
      assert.deepEqual(typed([...front, ...rest], run), [...want, ...kept, "resume", SID], [...front, ...rest].join(" "));
    }
  }
  // Launched with it, not typed into a shell.
  for (const wrap of [[], HERDR_WRAP]) {
    assert.deepEqual(plan([...wrap, ...flagged, "fix the login bug"], flagged, { fresh: true }), [...wrap, ...flagged]);
    assert.deepEqual(plan([...wrap, ...bare], bare), [...wrap, ...bare, "resume", SID]);
  }
});

test("a shell comes back as its shell; one an agent left behind does not start the agent again", () => {
  const plan = (argv, front) => relaunchPlan({ get: { argv, foreground: { argv: front } }, agents: AGENTS });
  assert.deepEqual(plan(["/bin/zsh", "-l"], ["/bin/zsh", "-l"]).argv, ["/bin/zsh", "-l"]);
  assert.deepEqual(plan(["/bin/zsh", "-l"], ["/usr/bin/make"]).argv, ["/bin/zsh", "-l"]);
  assert.deepEqual(plan([], ["-zsh"]).argv, []);
  assert.deepEqual(plan([...HERDR_WRAP, "claude"], ["/bin/zsh", "-li"]).argv, ["/bin/zsh", "-li"]);
  assert.deepEqual(plan(["npm", "run", "dev"], ["npm", "run", "dev"]).argv, ["npm", "run", "dev"]);
});

// ---- the verb, against the stand-in hc ----

const CORE = "fakecore0000";
const pinOf = (get) => `${CORE}/${get.address}/${get.created_ms}`;
function paneScene(t, over = {}, extra = []) {
  const s = scene(t);
  s.seed(team());
  const old = { ...term("t5", { cwd: s.project, status: "idle" }), created_ms: 500, die_with_parent: false, ...over };
  old.labels = over.labels ?? { "herdr.space": "sp9", "herdr.tab": "tb3", "agent.session": SID };
  const state = join(s.root, "hc.json");
  writeFileSync(state, JSON.stringify({ terminals: [old, ...extra], next: 100 }));
  return { ...s, old, restart: (args = [], options) => s.cli(["pane", "restart", "t5", "--expect-pane", pinOf(old), ...args, "--json"], options) };
}

test("am pane restart: replaced in its tab, resumed, and the old one ended after", (t) => {
  const s = paneScene(t);
  const r = s.restart();
  assert.equal(r.code, 0, r.err + r.out);
  assert.deepEqual(r.json(), { ok: true, terminal: "t100", replaced: "t5", gone: true, place: "tab", mode: "resume", warnings: [] });
  const calls = s.calls();
  assert.ok(at(calls, "run") >= 0 && at(calls, "run") < at(calls, "kill", "t5"));
  assert.ok(["herdr.space=sp9", "herdr.tab=tb3", `agent.session=${SID}`].every((l) => runCall(calls).includes(l)));
  assert.deepEqual(runCall(calls).slice(-2), ["--resume", SID]);
  assert.ok(!`${r.out}${r.err}`.includes(SID), "a session id is never printed");
  assert.deepEqual(s.hcState().terminals.map((x) => [x.address, x.state]), [["t100", "live"]]);
});

test("am pane restart: refusals are codes with exit 1, and nothing starts", (t) => {
  for (const [over, args, refused] of [
    [{ status: { state: "working" } }, [], "working"], [{ status: { state: "working" } }, ["--check"], "working"],
    [{ labels: { bot: ID.main } }, ["--force"], "bot-pane"], [{ labels: {} }, [], "no-session"],
  ]) {
    const s = paneScene(t, over);
    const r = s.restart(args);
    assert.deepEqual([r.code, r.json().ok, r.json().refused], [1, false, refused], r.err);
    assert.equal(at(s.calls(), "run"), -1);
    assert.equal(at(s.calls(), "kill"), -1);
  }
  const s = paneScene(t);
  const other = s.cli(["pane", "restart", "t5", "--expect-pane", `${CORE}/t5/501`, "--force", "--json"]);
  assert.deepEqual([other.code, other.json()], [1, { ok: false, refused: "pane-changed" }]);
  assert.equal(at(s.calls(), "run"), -1);
});

test("am pane restart: usage exits 2 before any hc call", (t) => {
  const s = paneScene(t);
  const pin = ["--expect-pane", `${CORE}/t5/500`];
  for (const args of [["pane"], ["pane", "restart"], ["pane", "restart", "t5"], ["pane", "close", "t5", ...pin], ["pane", "restart", "t5", ...pin, "--tree"],
    ["pane", "restart", "lab/t5", ...pin, "--machine", "other"], ["pane", "restart", "fix-login", ...pin], ["agent", "update"], ["agent", "update", "hermes"], ["agent", "update", "claude", "--force"]]) {
    assert.equal(s.cli([...args, "--json"]).code, 2, args.join(" "));
  }
  assert.deepEqual(s.calls(), []);
});

test("am pane restart: a replacement hc can't start leaves the old terminal running", (t) => {
  const s = paneScene(t);
  const file = join(s.root, "hc.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), failRun: ["t5-r2"] }));
  const r = s.restart(["--force"]);
  assert.deepEqual([r.code, r.json().refused], [1, "start-failed"], r.err);
  assert.ok(at(s.calls(), "run") >= 0, "it did try");
  assert.equal(at(s.calls(), "kill", "t5"), -1);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t5").state, "live");
});

test("am pane restart from a bot's or a worker's own pane is refused: they end only their own workers", (t) => {
  for (const labels of [{ bot: ID.main }, { "worker.of": ID.main }]) {
    const s = paneScene(t, {}, [{ ...term("t7", { status: "idle" }), created_ms: 700, labels }]);
    const r = s.restart(["--force"], { env: { HC_TERMINAL_ID: "t7" } });
    assert.deepEqual([r.code, r.json().refused], [1, "caller"], r.err);
    assert.equal(at(s.calls(), "run"), -1);
  }
});

test("am pane restart of a worker: it stays its bot's, with its start and session rows", (t) => {
  const s = paneScene(t, { parent: "t2", die_with_parent: true, labels: { "worker.of": ID.main, "agent.session": SID } }, [{ ...term("t2"), created_ms: 2 }]);
  const file = ledgerPath(s.app);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(startRow({ kind: "worker", terminal: "t5", botId: ID.main, task: "login", project: s.project,
    agent: "claude", core: CORE, createdMs: 500, parent: "t2", at: "2026-12-01T00:00:00.000Z" }))}\n`);
  const r = s.restart();
  assert.equal(r.code, 0, r.err + r.out);
  const rows = ledgerOf(s).filter((x) => x.terminal === "t100");
  assert.deepEqual(rows.map((x) => x.event), ["start", "session"], JSON.stringify(rows));
  assert.deepEqual([rows[0].kind, rows[0].botId, rows[0].task, rows[1].session], ["worker", ID.main, "login", SID]);
  const call = runCall(s.calls());
  assert.equal(call[call.indexOf("--parent") + 1], "t2");
  assert.ok(call.includes(`worker.of=${ID.main}`));
});

test("a bot's pinned restart on this computer: another terminal is refused, the shown one goes", (t) => {
  const s = restartScene(t);
  const other = s.cli(["restart", ID.main, "--project", s.project, "--expect-pane", `${CORE}/t5/999`, "--json"]);
  assert.deepEqual([other.code, other.json().refused], [1, "binding"], other.err);
  assert.equal(at(s.calls(), "run"), -1);
  assert.equal(at(s.calls(), "kill"), -1);
  const created = s.hcState().terminals.find((x) => x.address === "t5").created_ms;
  const same = s.cli(["restart", ID.main, "--project", s.project, "--expect-pane", `${CORE}/t5/${created}`, "--json"]);
  assert.equal(same.code, 0, same.err);
  assert.ok(at(s.calls(), "kill", "t5") > at(s.calls(), "run"));
  // "When it is idle": the same pinned restart without --idle-only waits for the turn to end.
  const busy = restartScene(t, { status: "working" });
  const made = busy.hcState().terminals.find((x) => x.address === "t5").created_ms;
  const wait = busy.cli(["restart", ID.main, "--project", busy.project, "--expect-pane", `${CORE}/t5/${made}`, "--json"]);
  assert.deepEqual([wait.code, wait.json().queued], [0, true], wait.err);
  assert.equal(at(busy.calls(), "kill"), -1);
});

/** A linked machine whose installed Automagik only logs what it is asked and answers `answer`. */
function linked(t, answer, code = 0) {
  const s = accounts(t), m = s.machine("lab"), log = join(m.home, "am.log");
  const cli = join(m.home, ".local/bin/automagik-herdr");
  mkdirSync(dirname(cli), { recursive: true });
  if (answer !== undefined) writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nprintf '%s' '${answer}'\nexit ${code}\n`, { mode: 0o755 });
  s.setState((state) => state.terminals.push({ address: "lab/t9", state: "live", created_ms: 100, labels: {}, argv: ["claude"], status: { state: "idle" } }));
  const asked = () => { try { return readFileSync(log, "utf8").trim().split("\n"); } catch { return []; } };
  return { ...s, m, asked, am: (...args) => s.run(PACK, [...args, "--json"]) };
}
const changedHere = (s) => s.log().filter((a) => ["run", "kill", "label"].includes(a[0]));

test("N7: a linked machine's terminal is restarted by that machine, and its new address says so", (t) => {
  const s = linked(t, JSON.stringify({ ok: true, terminal: "t12", replaced: "t9", gone: true, place: "tab", mode: "resume", warnings: [] }));
  const r = s.am("pane", "restart", "lab/t9", "--expect-pane", "core-lab/t9/100", "--force");
  assert.deepEqual([r.code, r.json().terminal, r.json().replaced], [0, "lab/t12", "lab/t9"], r.stderr);
  assert.deepEqual(s.asked(), ["pane restart t9 --expect-pane core-lab/t9/100 --force --json"]);
  assert.deepEqual(changedHere(s), []);
  const update = linked(t, JSON.stringify({ ok: true, state: "same", agent: "claude", name: "Claude Code", before: "2.1", after: "2.1", last: null }));
  assert.equal(update.am("agent", "update", "claude", "--machine", "lab").json().state, "same");
  assert.deepEqual(update.asked(), ["agent update claude --json"]);
});

test("N7: a machine that is away, another core or has no such verb is refused, never done here", (t) => {
  const go = (s, core = "core-lab") => { const r = s.am("pane", "restart", "lab/t9", "--expect-pane", `${core}/t9/100`); return [r.code, r.json().refused]; };
  const ok = JSON.stringify({ ok: true, terminal: "t12", replaced: "t9" });
  const away = linked(t, ok);
  away.setState((state) => { state.machines[0].state = "offline"; });
  assert.deepEqual([go(away), away.asked()], [[1, "machine-offline"], []]);
  assert.equal(away.am("agent", "update", "claude", "--machine", "lab").json().refused, "machine-offline");
  const other = linked(t, ok);
  assert.deepEqual([go(other, "core-else"), other.asked()], [[1, "pane-changed"], []]);
  for (const [answer, code, refused] of [["", 2, "old-automagik"], ["", 1, "unanswered"], [undefined, 0, "no-automagik"]]) {
    const s = linked(t, answer, code);
    assert.deepEqual(go(s), [1, refused]);
    assert.deepEqual(changedHere(s), []);
  }
});
