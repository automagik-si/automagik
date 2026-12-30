// automagik-herdr CLI tests: restart, shared-folder bots (#328), history (#85), restart --tree (#213/#256), Claude logins (#453) and launch briefings.
import { startFakeCore } from "./fake-core.mjs";
import { runClock } from "./hc-run-clock.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { causeLine, main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { KILL_GUARD_DIR, ledgerPath } from "../mods/am-sidebar/workers.js";
import { WORKER_LINE } from "../mods/am-sidebar/briefingText.mjs";
import { restartAnswer } from "../mods/am-sidebar/restart.js";
import { loginFixture, privateFixtureHome, selectedRootFixture } from "./login-fixture.mjs";
import { POINTER_VAR, REQUIRED_VAR } from "../mods/am-sidebar/loginRecord.js";
import { attachPath as attachFile, foldAttach as foldRows } from "../mods/am-sidebar/attach.js";
import { readJsonLines } from "./log-lines.mjs";
import { scratchRoot } from "./scratch-project.mjs";
import {
  plain, CODEX_MODE, grantsApart, codexWords, agySettingsPath, SID_SHAPE, freshClaude, CLI, RUNTIME, FAKE_HC, ID, git, exe, scene, bot, team, term, runCall, agentParts, agentWords, SID, SID2, ledgerOf, attachOf, restartScene, at, CODEX_GONE, CODEX_SCREEN, shareScene, ownWords, fresh, captainScene, runs, SID3, treeScene, managedTree, seat, rowsOf_, seatRows, attachSeat,
} from "./cli-test-helpers.mjs";

const screenFixture = (name) => readFileSync(new URL(`../mods/pocket-link/chat/fixtures/screens/${name}`, import.meta.url), "utf8");

test("restart: the new pane resumes the session in the old one's space and tab, folder and labels; the old one ends only after", (t) => {
  const s = restartScene(t);
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "t100", "prints the new terminal");
  assert.match(r.err, /Genie: t100 replaces t5, resuming its session by id\./);
  assert.ok(!r.err.includes(SID), r.err); // RFC 0021: never printed
  const calls = s.calls();
  const run = runCall(calls);
  assert.deepEqual(plain(agentWords(run)), ["claude", "--permission-mode", "auto", "--resume", SID]);
  assert.equal(agentWords(run).filter((w) => w === "--append-system-prompt-file").length, 1, "a restart starts with it too, once");
  assert.ok(["herdr.space=sp9", "herdr.tab=tb3", `bot=${ID.main}`, "role=main", "squad=core", `agent.session=${SID}`].every((l) => run.includes(l)), run.join(" "));
  assert.equal(run[run.indexOf("--cwd") + 1], s.project);
  // Started, seen live at several checks (hc get of the new pane), and only then the old one killed.
  const ran = at(calls, "run"), killed = at(calls, "kill", "t5");
  assert.ok(ran >= 0 && ran < killed, JSON.stringify(calls));
  const seen = calls.slice(ran, killed).filter((c) => c[0] === "get" && c[1] === "t100").length;
  assert.ok(seen >= 2, `the new pane was checked before the kill: ${JSON.stringify(calls)}`);
  assert.equal(calls.filter((c) => c[0] === "kill").length, 1);
  assert.ok(at(calls, "rm", "t5") > killed);
  const state = s.hcState();
  assert.equal(state.terminals.some((x) => x.address === "t5"), false);
  assert.equal(state.terminals.find((x) => x.address === "t100").state, "live");
  // The attach ledger: t5's binding detached (by start, moved), t100 attached (by start), and
  // exactly one live binding for Genie, on t100.
  const attach = attachOf(s);
  assert.deepEqual(attach.slice(-2).map((x) => [x.event, x.terminal, x.by, x.reason ?? null]), [["detach", "t5", "start", "moved"], ["attach", "t100", "start", null]]);
  const bound = [...foldRows(attach).byKey.values()].filter((b) => b.bot === ID.main);
  assert.deepEqual(bound.map((b) => b.terminal), ["t100"]);
  assert.equal(foldRows(attach).byBot.get(ID.main).terminal, "t100");
  const whois = s.cli(["whois", "--bot", ID.main, "--json"]);
  assert.equal(whois.json().terminal, "t100", whois.err);
  // The seat row and the resumed session's row, for t100.
  const rows = ledgerOf(s).filter((x) => x.terminal === "t100");
  assert.deepEqual(rows.map((x) => [x.event, x.kind ?? x.session]), [["start", "seat"], ["session", SID]]);
  assert.equal(rows[0].project, s.project);
  // A second restart resumes the same conversation: the label went with it (t100 is mid-turn in the fake).
  const again = s.cli(["restart", "Genie", "--force"]);
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(plain(s.calls().filter((c) => c[0] === "run")[1]).slice(-5), ["claude", "--permission-mode", "auto", "--resume", SID]);
});

// #217 item 1: an old pane with no herdr.space label has no place to keep. The restart must not
// fall through to the start path, which opens a space for an unseen pane; it runs unseen instead.
test("restart: an old pane with no herdr.space label asks no window and opens no space", (t) => {
  const s = restartScene(t, { window: { spaces: [] }, placed: false });
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /No open Herdr space shows .* it runs, unseen/);
  assert.deepEqual(s.appCalls(), [], "no herdr-app ls and no space.new");
  const run = runCall(s.calls());
  assert.equal(run.some((w) => w.startsWith("herdr.space=") || w.startsWith("herdr.tab=")), false, run.join(" "));
  assert.equal(s.hcState().terminals.find((x) => x.address === "t100").state, "live");
});

test("restart rebuilds the launch from the bot's source, never the old pane's argv (#597)", (t) => {
  // The Housekeeper repro: a pane once started with a retired proxy and -c. Its definition
  // (agent, model) no longer names them, so restart launches from the source and says so.
  const stale = ["claude", "--proxy=http://proxy.example:8080", "-c"];
  const s = restartScene(t, { paneArgv: stale });
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(plain(agentWords(runCall(s.calls()))), ["claude", "--permission-mode", "auto", "--resume", SID], "the source's command, resumed by the session");
  assert.match(r.err, /Genie: its pane's command differs from its source now \(drops --proxy=\*\*\*; adds --settings=\*\*\*, --permission-mode=\*\*\*\): restarting from the source/);
  assert.equal(r.err.includes("proxy.example"), false, "the value is masked");
  // --fresh: the source's command, and never the old pane's resume words.
  const f = restartScene(t, { paneArgv: stale });
  const fresh = f.cli(["restart", "Genie", "--fresh", "--json"]);
  assert.equal(fresh.code, 0, fresh.err);
  const words = plain(agentWords(runCall(f.calls())));
  assert.deepEqual(freshClaude(words), ["claude", "--permission-mode", "auto"], "neither the proxy nor a resume word");
  assert.equal(words.some((w) => ["-c", "--continue", "--resume"].includes(w)), false);
});

test("#805 restart queues working panes, lists, replaces and cancels watchers", (t) => {
  const s = restartScene(t, { status: "working" });
  const r = s.cli(["restart", "Genie", "--json"], { env: { STRAY_CORE_VAR: "leaked" } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().queued, true);
  assert.equal(r.json().reason, "working");
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const queued = s.cli(["restart", "--queued", "--json"]);
  assert.equal(queued.code, 0, queued.err);
  assert.equal(queued.json().queued[0].terminal, "t5");
  assert.equal(queued.json().queued[0].watcher, r.json().watcher);
  const watcher = runCall(s.calls());
  for (const flag of ["--bg", "--rm", "--no-parent", "--run-queued"]) assert.ok(watcher.includes(flag));
  const envAt = watcher.indexOf("/bin/sh");
  assert.ok(envAt >= 0 && watcher[envAt + 1] === "-c", "the watcher starts through a shell");
  assert.match(watcher[envAt + 2], /exec \/usr\/bin\/env -i "\$@"/, "the watcher starts from an empty environment");
  for (const prefix of ["HOME=", "HERDR_APP_HOME=", "PATH="]) {
    const word = watcher.find((w) => w.startsWith(prefix));
    assert.ok(word && word.length > prefix.length, `the watcher gets ${prefix}`);
  }
  assert.equal(watcher.some((w) => w.startsWith("STRAY_CORE_VAR=")), false, "herdr-core's environment does not leak");
  assert.equal(at(s.calls(), "kill", "t5"), -1);
  const again = s.cli(["restart", "Genie"]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /restart queued.*next idle/);
  assert.ok(at(s.calls(), "kill", r.json().watcher) >= 0);
  const canceled = s.cli(["restart", "--cancel", ID.main, "--json"]);
  assert.deepEqual(canceled.json(), { id: ID.main, canceled: true, terminal: "t5" });
  assert.deepEqual(s.cli(["restart", "--queued", "--json"]).json(), { queued: [] });
  assert.match(s.cli(["restart", "Genie", "--cancel"]).out, /No restart is queued/);
  const forced = s.cli(["restart", "Genie", "--force"]);
  assert.equal(forced.code, 0, forced.err);
});

test("#1509 policy-off watcher argv keeps 4beec409f login behavior with DSH_HOME set", (t) => {
  const s = restartScene(t, { status: "working" });
  const path = `${s.root}/bin:${dirname(process.execPath)}:/usr/bin:/bin`;
  const env = { ...s.env, PATH: path, DSH_HOME: join(s.root, "dsh"), AUTOMAGIK_HOME: s.root, [REQUIRED_VAR]: "off" };
  const queued = s.cli(["restart", "Genie", "--json"], { env });
  assert.equal(queued.code, 0, queued.err);
  const [{ id, invocation }] = JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8"));
  assert.match(invocation, SID_SHAPE);
  const inherited = Object.entries(env).filter(([key, value]) => value !== undefined &&
    (key.startsWith("AUTOMAGIK_HERDR_") || ["USER", "LOGNAME", "TMPDIR", "XDG_RUNTIME_DIR", "HERMES_HOME", "VIRTUAL_ENV"].includes(key)));
  const shell = [
    'if [ -n "${HC_SOCKET-}" ]; then set -- "HC_SOCKET=$HC_SOCKET" "$@"; fi',
    'if [ -n "${HC_TERMINAL_ID-}" ]; then set -- "HC_TERMINAL_ID=$HC_TERMINAL_ID" "$@"; fi',
    'exec /usr/bin/env -i "$@"',
  ].join("\n");
  // #1557 adds only watcher identity to the old argv. Login policy off still adds no login words.
  assert.deepEqual(runCall(s.calls()), ["run", "--bg", "--json", "--rm", "--no-parent", "--cwd", s.project,
    "--label", `herdr.queued-restart=${ID.main}`, "--name", `am-watch-${invocation.replaceAll("-", "").slice(0, 22)}`,
    "--", "/bin/sh", "-c", shell, "sh", `HOME=${s.home}`, `HERDR_APP_HOME=${s.app}`,
    `AUTOMAGIK_HERDR_QUEUE_INVOCATION=${invocation}`, `PATH=${path}`, ...inherited.map(([key, value]) => `${key}=${value}`),
    process.execPath, CLI, "restart", ID.main, "--project", s.project, "--run-queued", id]);
});

test("#1509 the captured watcher resolves the new generation at fire time", async (t) => {
  const setup = (s) => {
    const current = join(s.root, "acp", "cli-homes", "current");
    const generation = "11111111-1111-4111-8111-111111111111";
    const login = join(dirname(current), "homes", "claude", generation, ".claude");
    const dsh = join(s.root, "dsh");
    mkdirSync(current, { recursive: true }); mkdirSync(login, { recursive: true }); mkdirSync(dsh, { recursive: true });
    selectedRootFixture(t, join(s.root, "acp"), dirname(current), dsh);
    privateFixtureHome(login);
    writeFileSync(join(current, "generation.json"), JSON.stringify({ version: 1, sequence: 6,
      claude: { generation, configDir: login }, codex: null, updatedAt: "2026-11-16T20:00:00.000Z" }));
    writeFileSync(join(current, "claude"), generation);
    return { current, pointer: join(current, "claude"), login, dsh };
  };
  const queue = (s, env) => {
    const q = s.cli(["restart", "Genie", "--json"], { env });
    assert.equal(q.code, 0, q.err);
    assert.equal(q.json().queued, true, q.out);
    return { watcher: runCall(s.calls()), entry: JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8"))[0] };
  };
  const runs = (s) => s.calls().filter((call) => call[0] === "run");
  const fire = async (s, entry, env) => {
    const state = s.hcState();
    state.idleOnWait = "t5";
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    return s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env });
  };

  const s = restartScene(t, { status: "working" });
  const { current, pointer, login, dsh } = setup(s);
  const first = queue(s, { [POINTER_VAR]: pointer, [REQUIRED_VAR]: "required", DSH_HOME: dsh, AUTOMAGIK_HOME: s.root });
  assert.ok(first.watcher.includes(`${POINTER_VAR}=${pointer}`), JSON.stringify(first.watcher));
  assert.ok(first.watcher.includes(`${REQUIRED_VAR}=required`), JSON.stringify(first.watcher));
  assert.ok(first.watcher.includes(`DSH_HOME=${dsh}`), JSON.stringify(first.watcher));
  assert.ok(first.watcher.includes(`AUTOMAGIK_HOME=${s.root}`), JSON.stringify(first.watcher));
  const next = loginFixture(t, dirname(current), "claude", "22222222-2222-4222-8222-222222222222");
  const state = s.hcState();
  state.idleOnWait = "t5";
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  // The watcher's env -i deliberately removes fixture variables. Bake those into its fake hc.
  exe(join(s.root, "bin", "hc"), `#!/bin/sh
HC_FAKE_STATE="${s.env.HC_FAKE_STATE}" HC_FAKE_LOG="${s.env.HC_FAKE_LOG}" exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const [command, ...args] = first.watcher.slice(first.watcher.indexOf("--") + 1);
  const fired = spawnSync(command, args, { cwd: s.project, env: s.env, encoding: "utf8" });
  assert.equal(fired.status, 0, fired.error?.message ?? fired.stderr);
  const launch = runs(s).at(-1);
  assert.ok(launch.includes(`CLAUDE_CONFIG_DIR=${next.dir}`), JSON.stringify(launch));
  assert.equal(launch.includes(`CLAUDE_CONFIG_DIR=${login}`), false);

  // The marker without the pointer refuses before anything is queued: no watcher, no launch.
  const early = restartScene(t, { status: "working" });
  setup(early);
  const refused = early.cli(["restart", "Genie", "--json"], { env: { [REQUIRED_VAR]: "required" } });
  assert.equal(refused.code, 2, refused.out);
  assert.match(refused.err, /login-required/);
  assert.equal(runs(early).length, 0, "no watcher and no launch");

  // A fire whose env lost the pointer refuses at the queued fire; no launch happens.
  const required = restartScene(t, { status: "working" });
  const second = queue(required, (({ pointer: p, dsh: d }) => ({ [POINTER_VAR]: p, [REQUIRED_VAR]: "required", DSH_HOME: d, AUTOMAGIK_HOME: required.root }))(setup(required)));
  assert.ok(second.watcher.includes(`${REQUIRED_VAR}=required`), JSON.stringify(second.watcher));
  const before = runs(required).length;
  const noPointer = await fire(required, second.entry, { [REQUIRED_VAR]: "required" });
  assert.equal(noPointer.code, 2, noPointer.err);
  assert.match(noPointer.err, /login-required/);
  assert.equal(runs(required).length, before, "no launch after the queued refusal");
});

test("#805 restart queues dialogs and tells the owner to answer", (t) => {
  for (const status of ["blocked", "idle", "working"]) {
    const s = restartScene(t, { status });
    const state = s.hcState();
    state.terminals[0].screen = "Do you want to proceed?\n> 1. Yes\n2. No";
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const r = s.cli(["restart", "Genie"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /blocked on dialog "Do you want to proceed\?".*the owner must answer.*Herdr never answers dialogs/);
    const q = s.cli(["restart", "--queued", "--json"]).json().queued[0];
    assert.equal(q.reason, "blocked");
    assert.deepEqual(q.dialog, { question: "Do you want to proceed?", who: "the owner" });
    assert.equal(s.calls().some((c) => ["send", "keys"].includes(c[0])), false);
  }
});

test("#805 restart immediately handles a background shell at an empty prompt", (t) => {
  const s = restartScene(t, { status: "working" });
  const state = s.hcState();
  state.terminals[0].screen = "1 background task\n❯ ";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().replaced, "t5");
  assert.equal(r.json().queued, undefined);
});

test("#805 queued watcher waits for idle, honors saved options and consumes its entry", async (t) => {
  const s = restartScene(t, { status: "working" });
  const q = s.cli(["restart", "Genie", "--fresh", "--json"]);
  assert.equal(q.code, 0, q.err);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const state = s.hcState();
  state.idleOnWait = "t5";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).mode, "fresh");
  assert.ok(at(s.calls(), "wait", "t5") >= 0);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
  assert.equal(s.cli(["restart", ID.main, "--run-queued", entry.id]).code, 0);
});

test("#805 a queued watcher runs as its own terminal, never the caller's pane", async (t) => {
  // #805's main case: the caller is the bot's own pane, restart typed inside t5. hc starts the
  // watcher as a terminal of its own (the queue's `watcher`); that run's HC_SOCKET and
  // HC_TERMINAL_ID are the ones the watcher must reach hc with, never t5's.
  const scenario = (t, tree) => {
    const s = tree ? treeScene(t).s : restartScene(t, { status: "working" });
    // The watcher finds hc on the PATH it was queued with; env -i strips the test's
    // HC_FAKE_* variables from it, so the fake carries its own state and log, as the real
    // hc carries its own core.
    exe(join(s.root, "bin", "hc"), `#!/bin/sh\nHC_FAKE_STATE="${join(s.root, "hc.json")}" `
      + `HC_FAKE_LOG="${join(s.root, "hc.log")}" exec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
    const callerCore = startFakeCore(t, s.env);
    const watcherCore = startFakeCore(t, { ...s.env, AUTOMAGIK_HERDR_TEST_ROOTS: callerCore.env.AUTOMAGIK_HERDR_TEST_ROOTS });
    const caller = { HC_TERMINAL_ID: "t5", HC_SOCKET: callerCore.env.AUTOMAGIK_HERDR_CORE_SOCKET,
      HC_TERMINAL_SOCKET: join(s.root, "caller-terminal.sock"),
      AUTOMAGIK_HERDR_TEST_ROOTS: watcherCore.env.AUTOMAGIK_HERDR_TEST_ROOTS };
    if (tree) {
      const state = s.hcState();
      state.terminals.find((x) => x.address === "t5").status = { app: "claude-code", state: "working" };
      writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    }
    const q = s.cli(["restart", "Genie", ...(tree ? ["--tree"] : []), "--json"], { env: caller });
    assert.equal(q.code, 0, q.err);
    assert.equal(q.json().queued, true, q.err);
    assert.equal(at(s.calls(), "kill"), -1, "queuing ended nothing");
    const watcher = q.json().watcher;
    assert.ok(watcher, "the queue started a watcher");
    // The pane reaches its prompt; the watcher fires as herdr-core starts it, with its own
    // run's terminal in HC_SOCKET and HC_TERMINAL_ID.
    const state = s.hcState();
    const pane = state.terminals.find((x) => x.address === "t5");
    pane.status = { app: "claude-code", state: "idle" };
    pane.screen = "❯ ";
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const run = runCall(s.calls());
    const words = run.slice(run.indexOf("--") + 1);
    const fired = spawnSync(words[0], words.slice(1), { cwd: s.project, encoding: "utf8",
      env: { ...s.env, HC_TERMINAL_ID: watcher, HC_SOCKET: watcherCore.env.AUTOMAGIK_HERDR_CORE_SOCKET,
        HC_TERMINAL_SOCKET: join(s.root, "watcher-terminal.sock") } });
    const why = `${fired.stderr}${fired.stdout}`;
    assert.equal(fired.signal, null, `the watcher was ended as its own caller: ${why}`);
    assert.equal(fired.status, 0, `the watcher didn't fire the restart: ${why}`);
    assert.doesNotMatch(fired.stderr, /This runs in t5/);
    // Nothing in the command hc starts names the caller's pane: not its id, nor either socket.
    assert.equal(words.includes(`HC_TERMINAL_ID=${caller.HC_TERMINAL_ID}`), false,
      "the watcher command carries the caller's terminal id");
    assert.equal(words.some((w) => w.includes(caller.HC_SOCKET)), false, "the watcher command carries the caller's socket");
    assert.equal(words.some((w) => w.includes(caller.HC_TERMINAL_SOCKET)), false,
      "the watcher command carries the caller's terminal socket");
    const calls = s.calls();
    const ran = calls.findIndex((c) => c[0] === "run" && !c.includes("--run-queued"));
    assert.ok(ran > 0, "the watcher started the replacement");
    assert.ok(at(calls, "kill", "t5") > ran, "the old pane ended only after the replacement started");
    assert.equal(at(calls, "kill", watcher), -1, "the watcher's own terminal was left alone");
    const after = s.hcState();
    const stateOf = (addr) => after.terminals.find((x) => x.address === addr)?.state;
    assert.equal(stateOf("t5"), undefined, "the old pane was removed");
    assert.equal(stateOf(watcher), "live", "the watcher's own terminal was left alone");
    assert.deepEqual(JSON.parse(readFileSync(join(s.app, "automagik-herdr/queued-restarts.json"), "utf8")), []);
    if (!tree) {
      assert.equal(stateOf("t101"), "live", "the replacement runs");
      return;
    }
    assert.deepEqual(["t7", "t8"].map(stateOf), [undefined, undefined]);
    assert.equal(stateOf("t9"), "live", "the member bot that outlives the pane is left alone");
    assert.ok(calls.some((c) => c[0] === "run" && c.includes("fix-213-dev")), "the worker ran again");
    assert.ok(calls.some((c) => c[0] === "run" && c.includes("rev-1")), "the template helper ran again");
    assert.ok(at(calls, "kill", "t5") < calls.findIndex((c) => c[0] === "run" && c.includes("fix-213-dev")),
      "the old pane ended before its helpers ran again");
  };
  await t.test("plain restart", (t) => scenario(t, false));
  await t.test("restart --tree", (t) => scenario(t, true));
});

test("#805 a direct restart cancels the queued entry and kills its watcher", (t) => {
  const s = restartScene(t, { status: "working" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const r = s.cli(["restart", "Genie", "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().replaced, "t5");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
  const calls = s.calls(), replacement = calls.find((c) => c[0] === "run" && !c.includes("--run-queued"));
  assert.ok(replacement, "the replacement was launched");
  assert.ok(calls.indexOf(replacement) < at(calls, "kill", entry.watcher), "the queue is canceled only after the launch");
  assert.ok(at(calls, "kill", entry.watcher) >= 0, "the superseded watcher was ended");
});

test("#805 a mid-turn pane with a background task still queues instead of being cut off", (t) => {
  for (const screen of ["1 background task\nesc to interrupt\n❯ ", "1 background task\nctrl+b to run in background\n❯ "]) {
    const s = restartScene(t, { status: "working" });
    const state = s.hcState();
    state.terminals[0].screen = screen;
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const r = s.cli(["restart", "Genie", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().queued, true, screen);
    assert.equal(r.json().reason, "working", screen);
    assert.equal(at(s.calls(), "kill", "t5"), -1, "the turn was not cut short");
  }
});

test("#805 assistant prose and a markdown list above an idle prompt restart immediately", (t) => {
  for (const screen of ["Do you want to merge it now?\n\n❯ ", "Should I allow the deploy?\n\n❯ ",
    "Completed steps:\n1. Read files\n2. Run tests\n❯ "]) {
    const s = restartScene(t, { status: "idle" });
    const state = s.hcState();
    state.terminals[0].screen = screen;
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const r = s.cli(["restart", "Genie", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().replaced, "t5", screen);
    assert.equal(r.json().queued, undefined, screen);
  }
});

test("#805 a queued restart waits for a helper that appeared and never ends it with force", async (t) => {
  const s = restartScene(t, { status: "working" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const state = s.hcState();
  state.terminals[0].status = { state: "idle" };
  state.terminals.push({ ...term("t7", { argv: ["codex"], app: "codex", parent: "t5", created: 2, status: "working" }),
    die_with_parent: true, exitAfterGets: 3 });
  state.surviveParent = ["t7"]; // the fake keeps it live if t5 is ended first
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "1" } });
  assert.equal(r.code, 0, r.err);
  assert.equal(at(s.calls(), "kill", "t7"), -1, "the helper that appeared was never ended");
  const calls = s.calls(), replacement = calls.find((c) => c[0] === "run" && !c.includes("--run-queued"));
  assert.ok(replacement, "the replacement was launched");
  const helperGetIdx = calls.reduce((all, c, i) => (c[0] === "get" && c[1] === "t7" ? [...all, i] : all), []);
  const helperGets = helperGetIdx.filter((i) => i < calls.indexOf(replacement)).length;
  assert.ok(helperGets >= 4, `the replacement waited for the helper (${helperGets} gets)`);
  assert.ok(at(calls, "kill", "t5") > helperGetIdx[3], "t5 was ended only after t7 finished");
  assert.equal(s.hcState().terminals.find((x) => x.address === "t7").state, "finished", "the helper finished on its own");
  assert.equal(JSON.parse(r.out).replaced, "t5");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
});

test("#805 a helper that never finishes ends the queue with a refusal notice", async (t) => {
  const s = restartScene(t, { status: "working" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const state = s.hcState();
  state.terminals[0].status = { state: "idle" };
  state.terminals[0].screen = "❯ ";
  state.terminals.push({ ...term("t7", { argv: ["codex"], app: "codex", parent: "t5", created: 2, status: "working" }), die_with_parent: true });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"],
    { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "10", AUTOMAGIK_HERDR_QUEUE_HELPER_WAIT_MS: "100" } });
  assert.equal(r.code, 1);
  assert.match(r.err, /has a helper that ends with it: t7/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
  const sent = s.calls().find((c) => c[0] === "send" && c[1] === "t5");
  assert.ok(sent, "the idle bot was told why");
  assert.match(sent[2], /queued restart refused — .*t7/);
  assert.equal(at(s.calls(), "kill", "t5"), -1);
});

test("#805 a failed queued fire leaves no stale entry", async (t) => {
  const s = restartScene(t, { status: "working" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const bots = s.bots();
  bots.bots.find((b) => b.id === ID.main).model = "not-a-model";
  writeFileSync(s.botsPath, `${JSON.stringify(bots, null, 2)}\n`);
  const state = s.hcState();
  state.terminals[0].status = { state: "idle" };
  state.terminals[0].screen = "❯ ";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" } });
  assert.equal(r.code, 1);
  assert.match(r.err, /pinned to "not-a-model"/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
});

test("#805 --cancel never kills a reused watcher address", (t) => {
  const s = restartScene(t, { status: "working" });
  const q = s.cli(["restart", "Genie", "--json"]);
  assert.equal(q.code, 0, q.err);
  const state = s.hcState();
  state.terminals.find((x) => x.address === q.json().watcher).labels = {};
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  assert.equal(s.cli(["restart", "--cancel", ID.main, "--json"]).json().canceled, true);
  assert.equal(at(s.calls(), "kill", q.json().watcher), -1);
});

test("#805 an empty poll override keeps the slow floor", async (t) => {
  const s = restartScene(t, { status: "blocked" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const running = s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"],
    { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "", AUTOMAGIK_HERDR_QUEUE_MAX_MS: "1000" } });
  const r = await running;
  // The whole run, not a sample of it: an empty value read as 1 ms would have polled hundreds of
  // times before the 1000 ms max ended it, so no sleep has to guess when to look.
  assert.ok(s.calls().filter((c) => c[0] === "get" && c[1] === "t5").length <= 10, "an empty value is not 1ms");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
});

test("#805 the watcher checks helpers before asking cmdRestart", async (t) => {
  const s = restartScene(t, { status: "working" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const state = s.hcState();
  state.terminals[0].status = { state: "idle" };
  state.terminals[0].screen = "❯ ";
  state.terminals.push({ ...term("t7", { argv: ["codex"], app: "codex", parent: "t5", created: 2, status: "working" }), die_with_parent: true });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const reads = () => s.calls().filter((c) => c[0] === "read" && c[1] === "t5").length;
  const before = reads();
  const POLL_MS = 3000;
  const running = s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"],
    { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: String(POLL_MS), AUTOMAGIK_HERDR_QUEUE_MAX_MS: "1000" } });
  const deadline = Date.now() + 30_000;
  while (reads() - before < 1 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10));
  assert.equal(reads() - before, 1, "the watcher's helper check read the pane once");
  const r = await running;
  // Exact with no clock: with max 1000 ms the watcher's second turn returns before it reads.
  assert.equal(reads() - before, 1, "one read in the whole run: cmdRestart was never asked");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
});

test("#805 a helper that appears between checks is still waited out", async (t) => {
  const s = restartScene(t, { status: "working" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const state = s.hcState();
  state.terminals[0].status = { state: "idle" };
  state.terminals[0].screen = "❯ ";
  state.addAfterLs = { nth: 1, terminal: { ...term("t7", { argv: ["codex"], app: "codex", parent: "t5", created: 2, status: "working" }),
    die_with_parent: true, exitAfterGets: 1 } };
  state.surviveParent = ["t7"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" } });
  assert.equal(r.code, 0, r.err);
  const calls = s.calls();
  const helperGetIdx = calls.reduce((all, c, i) => (c[0] === "get" && c[1] === "t7" ? [...all, i] : all), []);
  assert.ok(helperGetIdx.length >= 2, "the helper was checked at fire time and after");
  assert.ok(at(calls, "kill", "t5") > helperGetIdx[1], "t5 was ended only after t7 finished");
  assert.equal(s.hcState().terminals.find((x) => x.address === "t7").state, "finished", "the helper finished on its own");
  assert.equal(at(calls, "kill", "t7"), -1);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
});

test("#805 a pane that turns busy at fire time is waited out", async (t) => {
  const s = restartScene(t, { status: "working" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const state = s.hcState();
  state.terminals[0].status = { state: "idle" };
  state.terminals[0].screen = "❯ ";
  state.idleOnWait = "t5";
  state.onRead = { terminal: "t5", nth: 1, status: "working", screen: "Thinking… (5s · esc to interrupt)\n❯ " };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" } });
  assert.equal(r.code, 0, r.err);
  const calls = s.calls();
  const waitAt = at(calls, "wait", "t5");
  assert.ok(waitAt >= 0, "the busy pane was waited for");
  const replacement = calls.find((c) => c[0] === "run" && !c.includes("--run-queued"));
  assert.ok(replacement && calls.indexOf(replacement) > waitAt, "nothing was launched while it was busy");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
});

test("#805 a blocked pane polls without spinning hc wait and restarts once answered", async (t) => {
  const s = restartScene(t, { status: "blocked" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const running = s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "25" } });
  const until = Date.now() + 30_000;
  while (Date.now() < until && s.calls().filter((c) => c[0] === "get" && c[1] === "t5").length < 2) {
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.equal(at(s.calls(), "wait"), -1, "a blocked pane is polled, never hc wait");
  const state = s.hcState();
  state.terminals[0].status = { state: "idle" };
  state.terminals[0].screen = "❯ ";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  let timer;
  const hang = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the queued watcher did not restart")), 8000); });
  let r;
  try { r = await Promise.race([running, hang]); } finally { clearTimeout(timer); }
  assert.equal(r.code, 0, r.err);
  assert.equal(at(s.calls(), "wait"), -1);
  assert.equal(JSON.parse(r.out).replaced, "t5");
});

test("#805 a spinner above 10 todo lines still queues instead of cutting the turn", (t) => {
  const s = restartScene(t, { status: "working" });
  const todos = Array.from({ length: 10 }, (_, i) => `  ⎿ todo ${i + 1}`);
  const state = s.hcState();
  state.terminals[0].screen = ["Thinking… (5s · esc to interrupt)", ...todos, "────────", "❯ ", "────────", "  1 background task"].join("\n");
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().queued, true);
  assert.equal(at(s.calls(), "kill", "t5"), -1);
});

test("#805 real Claude and Codex idle footers restart immediately", (t) => {
  for (const [name, prompt] of [["claude-idle.txt", '❯ Try "how does <filepath> work?"'], ["codex-idle.txt", "› Ask Codex to do anything"]]) {
    const s = restartScene(t, { status: "idle" });
    const state = s.hcState();
    state.terminals[0].screen = screenFixture(name).replace(prompt, `Do you want to create the PR now?\n\n${prompt}`);
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const r = s.cli(["restart", "Genie", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().replaced, "t5", name);
    assert.equal(r.json().queued, undefined, name);
  }
});

test("#805 a queued restart fires on an omp idle screen", async (t) => {
  const s = restartScene(t, { status: "working" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const state = s.hcState();
  state.terminals[0].status = { state: "idle" };
  state.terminals[0].screen = screenFixture("omp-idle.txt");
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "5" } });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).replaced, "t5");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
});

test("#805 --queued prunes an entry whose watcher is gone", (t) => {
  const s = restartScene(t, { status: "working" });
  const q = s.cli(["restart", "Genie", "--json"]);
  assert.equal(q.code, 0, q.err);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const state = s.hcState();
  state.terminals.find((x) => x.address === q.json().watcher).state = "finished";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  assert.deepEqual(s.cli(["restart", "--queued", "--json"]).json(), { queued: [] });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
});

test("#805 a queued watcher expires at its max lifetime", async (t) => {
  const s = restartScene(t, { status: "blocked" });
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const file = join(s.app, "automagik-herdr/queued-restarts.json");
  const entry = JSON.parse(readFileSync(file, "utf8"))[0];
  const r = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"],
    { env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: "25", AUTOMAGIK_HERDR_QUEUE_MAX_MS: "1000" } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), []);
  assert.equal(at(s.calls(), "kill", "t5"), -1);
});

test("restart refuses while a helper would end with the pane; a member bot that outlives it doesn't count", (t) => {
  const worker = { ...term("t7", { argv: ["codex"], app: "codex", parent: "t5" }), die_with_parent: true };
  const member = { ...term("t8", { bot: ID.cap, parent: "t5" }), die_with_parent: false };
  const s = restartScene(t, { extra: [worker, member] });
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /t5 has a helper that ends with it: t7\. Let it finish, pass --tree to restart it too \(resumed, under the new pane\), or pass --force to end it with the pane\./);
  assert.equal(runCall(s.calls()), undefined);
});

test("restart keeps the old pane when the new one never brings its agent up, exits, or exits after coming up", (t) => {
  process.env.AUTOMAGIK_HERDR_RESTART_WAIT_MS = "400";
  t.after(() => { delete process.env.AUTOMAGIK_HERDR_RESTART_WAIT_MS; });
  const s = restartScene(t, { runAs: "shell" });
  assert.equal(s.cli(["whois", "--bot", ID.main, "--json"]).json().terminal, "t5"); // the ledger imported t5
  const before = attachOf(s);
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /t100 didn't keep an agent in front within 0\.4s, so it was ended; t5 still runs Genie, untouched\./);
  assert.deepEqual(s.calls().filter((c) => c[0] === "kill").map((c) => c[1]), ["t100"], "the abandoned pane ended, never t5");
  assert.equal(s.hcState().terminals.find((x) => x.address === "t5").state, "live");
  assert.equal(ledgerOf(s).some((x) => x.terminal === "t100"), false, "no seat row for the abandoned pane");
  assert.deepEqual(attachOf(s).filter((x) => x.event !== "end"), before, "a failed replacement writes no attach rows");
  assert.equal(foldRows(attachOf(s)).byBot.get(ID.main).terminal, "t5");
  const s2 = restartScene(t, { runAs: "exit" });
  const r2 = s2.cli(["restart", "Genie"]);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /t100 exited before its agent was up .*t5 still runs Genie, untouched\. Try am restart b-aaaaaaaaaa --fresh\./);
  assert.equal(at(s2.calls(), "kill"), -1);
  // Its agent in front at the first check, then gone (a stale --resume id): the old pane survives.
  delete process.env.AUTOMAGIK_HERDR_RESTART_WAIT_MS;
  const s3 = restartScene(t, { runAs: "flaky" });
  const r3 = s3.cli(["restart", "Genie"]);
  assert.equal(r3.code, 1);
  assert.match(r3.err, /t100 exited before its agent was up/);
  assert.equal(at(s3.calls(), "kill"), -1);
  assert.equal(s3.hcState().terminals.find((x) => x.address === "t5").state, "live");
  assert.equal(ledgerOf(s3).some((x) => x.terminal === "t100"), false);
  assert.equal(attachOf(s3).some((x) => x.terminal === "t100"), false, "no attach row for the replacement that exited");
  assert.equal(foldRows(attachOf(s3)).byBot.get(ID.main).terminal, "t5");
});

test("causeLine: the agent's last line that names a failure, past prompts, rules and colour codes", () => {
  assert.equal(causeLine(CODEX_SCREEN), CODEX_GONE);
  assert.equal(causeLine("starting\nno conversation found\n$ "), "no conversation found", "no failure word: the last line");
  assert.equal(causeLine("Error: bad flag\nRun codex --help for usage\n"), "Error: bad flag");
  assert.equal(causeLine("Error: bad flag\n(quit)\n"), "Error: bad flag", "a word in brackets is no failure code");
  assert.equal(causeLine("\n  \n% \n"), null);
  assert.equal(causeLine(""), null);
  assert.equal(causeLine(`error ${"x".repeat(400)}`).length, 300);
});

test("restart that exits before its agent is up names the agent's own last line, in the error and in --json (#413)", (t) => {
  const s = restartScene(t, { runAs: "exit", runScreen: CODEX_SCREEN });
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 1);
  assert.ok(r.err.includes(`t100 exited before its agent was up; its agent said: "${CODEX_GONE}" (hc read t100 shows the rest); t5 still runs Genie, untouched.`), r.err);
  assert.equal(at(s.calls(), "kill"), -1);
  const s2 = restartScene(t, { runAs: "exit", runScreen: CODEX_SCREEN });
  const j = s2.cli(["restart", "Genie", "--json"]);
  assert.equal(j.code, 1);
  assert.deepEqual([j.json().cause, j.json().terminal], [CODEX_GONE, "t100"]);
  assert.match(j.json().error, /^t100 exited before its agent was up; its agent said: .*modelProviderNotConfigured/);
  assert.equal(s2.hcState().terminals.find((x) => x.address === "t5").state, "live", "the old pane still runs");
  // Nothing on the screen: the old wording, and a null cause.
  const s3 = restartScene(t, { runAs: "exit" });
  const k = s3.cli(["restart", "Genie", "--json"]);
  assert.match(k.err, /t100 exited before its agent was up \(hc read t100 says why\); t5 still runs Genie/);
  assert.equal(k.json().cause, null);
  // Another failure carries no detail: stderr only, stdout empty as before.
  const n = s3.cli(["restart", "Nobody", "--json"]);
  assert.notEqual(n.code, 0);
  assert.equal(n.out, "");
});

test("restart --json: a busy refusal says it is one, working or helpers, with the pane to wait on (#413)", (t) => {
  const s = restartScene(t, { status: "working" });
  const w = s.cli(["restart", "Genie", "--json"]);
  assert.equal(w.code, 0, w.err);
  assert.equal(w.json().queued, true);
  assert.equal(w.json().reason, "working");
  const worker = { ...term("t7", { argv: ["codex"], app: "codex", parent: "t5" }), die_with_parent: true };
  const s2 = restartScene(t, { extra: [worker] });
  const h = s2.cli(["restart", "Genie", "--json"]);
  assert.equal(h.code, 1);
  assert.deepEqual([h.json().refused, h.json().terminal], ["helpers", "t5"]);
  assert.match(h.json().error, /^t5 has a helper that ends with it: t7./);
  assert.equal(runCall(s2.calls()), undefined, "nothing started");
});

test("restart with no session id known: claude --continue, with a warning; --fresh starts a new conversation", (t) => {
  const s = restartScene(t, { session: "-rf" }); // not a session id: never passed to --resume
  const r = s.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().mode, r.json().replaced, r.json().terminal], ["resume", "t5", "t100"]);
  assert.deepEqual(plain(runCall(s.calls())).slice(-4), ["claude", "--permission-mode", "auto", "--continue"]);
  assert.match(r.err, /No Claude session id was known for t5, so t100 resumes the latest conversation in .* \(--continue\)/);
  const s2 = restartScene(t);
  const fresh = s2.cli(["restart", "Genie", "--fresh", "--json"]);
  assert.equal(fresh.code, 0, fresh.err);
  assert.equal(fresh.json().mode, "fresh");
  assert.deepEqual(freshClaude(plain(agentWords(runCall(s2.calls())))), ["claude", "--permission-mode", "auto"]);
});

test("restart --agent swaps fresh without touching bots.json; --save writes the agent and drops the old pin; --save alone is a usage mistake", (t) => {
  const s = restartScene(t);
  const before = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["restart", "Genie", "--agent", "codex", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().mode, r.json().agent, r.json().saved], ["swap", "codex", false]);
  const swapped = grantsApart(plain(agentWords(runCall(s.calls()))));
  assert.deepEqual(swapped.words, ["codex", ...CODEX_MODE]);
  assert.equal(swapped.dirs[0], realpathSync(join(s.project, ".git")), "the project's .git, its first grant");
  assert.equal(readFileSync(s.botsPath, "utf8"), before, "bots.json untouched");
  // Again from the claude pin, written down this time (t100 is mid-turn in the fake: --force).
  const f = team();
  f.bots[0].model = "claude-opus-5-5";
  s.seed(f);
  const saved = s.cli(["restart", "Genie", "--agent", "codex", "--save", "--force"]);
  assert.equal(saved.code, 0, saved.err);
  assert.equal(s.bots().bots[0].agent, "codex");
  assert.equal("model" in s.bots().bots[0], false, "the claude pin is dropped");
  assert.match(saved.err, /bots\.json now says codex/);
  const lone = s.cli(["restart", "Genie", "--save"]);
  assert.equal(lone.code, 2);
  assert.match(lone.err, /--save keeps a swap/);
});

test("restart a codex bot resumes with codex resume --last; a bot not running is started as start does", (t) => {
  const s = scene(t, { terminals: [term("t6", { bot: ID.cap, argv: ["codex"], app: "codex", cwd: "/p" })] });
  const f = team();
  f.bots[1].agent = "codex";
  s.seed(f);
  const r = s.cli(["restart", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(codexWords(plain(runCall(s.calls()))).slice(-(CODEX_MODE.length + 3)), ["codex", ...CODEX_MODE, "resume", "--last"]);
  assert.equal(r.json().replaced, "t6");
  // Genie isn't running: a plain start, nothing killed but t6.
  const started = s.cli(["restart", "Genie", "--json"]);
  assert.equal(started.code, 0, started.err);
  assert.deepEqual([started.json().mode, started.json().replaced], ["start", null]);
  assert.deepEqual(freshClaude(plain(agentWords(s.calls().filter((c) => c[0] === "run")[1]))), ["claude", "--permission-mode", "auto"]);
  assert.deepEqual(s.calls().filter((c) => c[0] === "kill").map((c) => c[1]), ["t6"]);
});

test("restart: the ledger's session row for the old pane stands in for a missing label; beside another bot's Claude, a new conversation, not --continue", (t) => {
  const s = restartScene(t, { session: null });
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(ledgerPath(s.app), [{ event: "session", terminal: "t5", session: SID2, transcript: "/x.jsonl" }, { event: "session", terminal: "t6", session: SID }]
    .map((x) => `${JSON.stringify(x)}\n`).join(""));
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(plain(runCall(s.calls())).slice(-5), ["claude", "--permission-mode", "auto", "--resume", SID2]);
  assert.deepEqual(ledgerOf(s).filter((x) => x.terminal === "t100" && x.event === "session").map((x) => [x.session, x.transcript]), [[SID2, "/x.jsonl"]]);
  // No label, no ledger row, and Captain's Claude in the same folder: refused, nothing started.
  const mate = term("t9", { bot: ID.cap, cwd: "" });
  const s2 = restartScene(t, { session: null, extra: [mate] });
  const st = s2.hcState();
  st.terminals.find((x) => x.address === "t9").cwd = s2.project;
  st.terminals.find((x) => x.address === "t9").foreground.cwd = s2.project;
  writeFileSync(join(s2.root, "hc.json"), JSON.stringify(st));
  const r2 = s2.cli(["restart", "Genie", "--json"]);
  assert.equal(r2.code, 0, r2.err);
  assert.equal(r2.json().mode, "fresh");
  assert.equal(r2.json().note, `no Claude session id is known for t5, and Captain (t9) also runs Claude in ${s2.project}, so --continue could resume theirs instead of Genie's`);
  assert.deepEqual(freshClaude(plain(agentWords(runCall(s2.calls())))), ["claude", "--permission-mode", "auto"], "no --continue");
  assert.doesNotMatch(r2.err, /No Claude session id was known/, "no --continue warning: it didn't continue");
});

const runsOf = (s) => s.calls().filter((c) => c[0] === "run");

test("restart (#328): two bots on omp, then codex, in one folder: each resumes its own session id, from its label or the ledger", (t) => {
  for (const [agent, words] of [["omp", (id) => [`--resume=${id}`]], ["codex", (id) => [...CODEX_MODE, "resume", id]]]) {
    const s = shareScene(t, agent, { labels: ["sess-tester", "sess-dev"] });
    const a = s.cli(["restart", "Genie", "--json"]);
    assert.equal(a.code, 0, a.err);
    assert.deepEqual([a.json().mode, a.json().session], ["resume", "***"], agent); // RFC 0021: masked
    assert.deepEqual(ownWords(runsOf(s)[0]), [agent, ...words("sess-tester")], agent);
    assert.ok(runsOf(s)[0].includes("agent.session=sess-tester"), "the new pane keeps its own id for the next restart");
    const b = s.cli(["restart", "Captain", "--json"]);
    assert.equal(b.code, 0, b.err);
    assert.deepEqual([b.json().mode, b.json().session], ["resume", "***"], agent); // RFC 0021: masked
    assert.deepEqual(ownWords(runsOf(s)[1]), [agent, ...words("sess-dev")], agent);
  }
  // No labels: the ledger's session rows, each naming its agent, feed the same ids.
  const s = shareScene(t, "omp", { ledger: [{ event: "session", terminal: "t5", session: "sess-tester", agent: "omp" },
    { event: "session", terminal: "t9", session: "sess-dev", agent: "omp" }] });
  assert.equal(s.cli(["restart", "Genie"]).code, 0);
  assert.equal(s.cli(["restart", "Captain"]).code, 0);
  assert.deepEqual(runsOf(s).map(ownWords), [["omp", "--resume=sess-tester"], ["omp", "--resume=sess-dev"]]);
});

test("restart (#328): omp with no session id beside another bot's omp (its pane, or its seat row) starts fresh and says why; alone, --continue as before", (t) => {
  const s = shareScene(t, "omp");
  const r = s.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().mode, r.json().session], ["fresh", null]);
  const note = `no Oh My Pi session id is known for t5, and Captain (t9) also runs Oh My Pi in ${s.project}, so --continue could resume theirs instead of Genie's`;
  assert.equal(r.json().note, note);
  // The sidebar's Restart shows --json's warnings (restart.js restartAnswer): the why is there too.
  assert.ok(restartAnswer({ code: 0, out: r.json(), err: r.err }).warnings.includes(`Genie starts on a new conversation: ${note}.`), r.err);
  assert.deepEqual(ownWords(runCall(s.calls())), ["omp"], "no --continue");
  const text = shareScene(t, "omp").cli(["restart", "Genie"]);
  assert.equal(text.code, 0, text.err);
  assert.ok(text.err.includes("Genie: t100 replaces t5, a new conversation (no Oh My Pi session id is known for t5, and Captain (t9)"), text.err);
  assert.match(text.err, /also runs Oh My Pi in .*, so --continue could resume theirs instead of Genie's\)\./);
  // Captain's pane shows a shell now, but the workers ledger seated it there on omp: still a sharer.
  const seated = shareScene(t, "omp", { captain: { argv: ["zsh"], app: "zsh" },
    ledger: [{ event: "start", kind: "seat", terminal: "t9", botId: ID.cap, worktree: "", agent: "omp" }] });
  writeFileSync(ledgerPath(seated.app), `${JSON.stringify({ event: "start", kind: "seat", terminal: "t9", botId: ID.cap, worktree: seated.project, agent: "omp" })}\n`);
  const r3 = seated.cli(["restart", "Genie", "--json"]);
  assert.equal(r3.code, 0, r3.err);
  assert.equal(r3.json().mode, "fresh");
  assert.match(r3.json().note, /Captain \(t9\) also runs Oh My Pi/);
  // Captain on another agent, or in another folder: no sharer, so omp --continue as today, with the warning.
  for (const captain of [{ argv: ["codex"], app: "codex" }, { cwd: "/elsewhere" }]) {
    const alone = shareScene(t, "omp", { captain });
    const a = alone.cli(["restart", "Genie", "--json"]);
    assert.equal(a.code, 0, a.err);
    assert.equal(a.json().mode, "resume", JSON.stringify(captain));
    assert.deepEqual(ownWords(runCall(alone.calls())), ["omp", "--continue"]);
    assert.match(a.err, /No Oh My Pi session id was known for t5, so t100 resumes the latest conversation in .* \(--continue\)\. No other bot's Oh My Pi runs there/);
  }
  // --fresh is untouched: a new conversation, no note.
  const f = shareScene(t, "omp").cli(["restart", "Genie", "--fresh", "--json"]);
  assert.deepEqual([f.code, f.json().mode, f.json().note], [0, "fresh", null]);
});

test("restart (#328 review): an ended teammate's seat row in the folder is a sharer; one elsewhere or on another agent isn't", (t) => {
  // Captain's pane is gone (not in hc at all); its last seat row put it here on omp.
  const ended = shareScene(t, "omp", { captain: null,
    ledger: [{ event: "start", kind: "seat", terminal: "t9", botId: ID.cap, worktree: "", agent: "omp" }] });
  writeFileSync(ledgerPath(ended.app), `${JSON.stringify({ event: "start", kind: "seat", terminal: "t9", botId: ID.cap, worktree: ended.project, agent: "omp" })}\n`);
  assert.match(fresh(ended), /Captain \(t9, ended\) also ran Oh My Pi in .*, so --continue could resume theirs instead of Genie's/);
  // A seat row elsewhere, or on another agent, isn't one.
  for (const row of [{ worktree: "/elsewhere", agent: "omp" }, { agent: "codex" }]) {
    const other = shareScene(t, "omp", { captain: null, ledger: [{ event: "start", kind: "seat", terminal: "t9", botId: ID.cap, worktree: "", agent: "omp" }] });
    writeFileSync(ledgerPath(other.app), `${JSON.stringify({ event: "start", kind: "seat", terminal: "t9", botId: ID.cap, worktree: other.project, ...row })}\n`);
    assert.equal(other.cli(["restart", "Genie", "--json"]).json().mode, "resume", JSON.stringify(row));
  }
});

test("restart (#341): a teammate re-seated in a worktree still left its omp conversation here; Genie starts fresh, never --continue", (t) => {
  // Captain sat here on omp (t7), then was re-seated in a worktree of the project (same bot ids).
  const seats = (s, wt, last) => {
    mkdirSync(wt, { recursive: true });
    writeFileSync(ledgerPath(s.app), [{ terminal: "t7", worktree: s.project }, { terminal: last, worktree: wt }]
      .map((x) => `${JSON.stringify({ event: "start", kind: "seat", botId: ID.cap, agent: "omp", ...x })}\n`).join(""));
  };
  const seed = [{ event: "start", kind: "seat", terminal: "t0", botId: ID.cap, worktree: "/elsewhere", agent: "omp" }];
  // Both of Captain's panes ended: its old omp session here can still be the folder's latest.
  const gone = shareScene(t, "omp", { captain: null, ledger: seed });
  seats(gone, join(gone.root, "wt"), "t12");
  assert.match(fresh(gone), /^no Oh My Pi session id is known for t5, and Captain \(t7, ended\) also ran Oh My Pi in /);
  // Captain live in the worktree (t9): that pane isn't here, its old seat row here still is.
  const wt = join(scratchRoot(t, "herdr-341-"), "wt");
  const moved = shareScene(t, "omp", { captain: { cwd: wt }, ledger: seed });
  seats(moved, wt, "t9");
  const note = fresh(moved);
  assert.match(note, /Captain \(t7, ended\) also ran Oh My Pi in /);
  // The note quotes the project path, whose random scratch name can itself spell `t9`; match the pane the note names.
  assert.doesNotMatch(note, /Captain \(t9[,)]/, "the worktree pane isn't in this folder");
});

test("restart (#328 review): a wrapped or hand-launched Oh My Pi in the same folder is a sharer", (t) => {
  for (const [captain, extra, expected] of [
    [{ argv: ["sh", "-c", '"$@"; exec "${SHELL:-sh}" -i', "sh", "omp"] }, [], /Captain \(t9\) also runs Oh My Pi/],
    [{ cwd: "/elsewhere" }, [term("t12", { argv: ["omp"], app: "omp", cwd: "" })], /a pane \(t12\) also runs Oh My Pi in /],
  ]) {
    const s = shareScene(t, "omp", { captain, extra });
    if (extra.length) {
      const state = s.hcState();
      const pane = state.terminals.find((p) => p.address === "t12");
      pane.cwd = pane.foreground.cwd = s.project;
      writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    }
    assert.match(fresh(s), expected);
  }
});

test("restart (#328 review): agy's --continue isn't limited to the folder, so another bot's agy anywhere is a sharer", (t) => {
  const s = shareScene(t, "antigravity", { captain: { cwd: "/elsewhere" } });
  const r = s.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().mode, "fresh", r.err);
  assert.equal(r.json().note, "no Antigravity session id is known for t5, and Captain (t9) also runs Antigravity, so --continue could resume theirs "
    + "instead of Genie's (Antigravity's --continue isn't limited to one folder)");
  assert.deepEqual(ownWords(runCall(s.calls())), ["agy", "--settings", agySettingsPath(s, ID.main), "--dangerously-skip-permissions", "--mode", "auto"]);
  // Alone on agy: --continue, as before.
  const alone = shareScene(t, "antigravity", { captain: { argv: ["codex"], app: "codex", cwd: "/elsewhere" } });
  const a = alone.cli(["restart", "Genie", "--json"]);
  assert.equal(a.json().mode, "resume", a.err);
  assert.deepEqual(ownWords(runCall(alone.calls())), ["agy", "--settings", agySettingsPath(alone, ID.main), "--dangerously-skip-permissions", "--mode", "auto", "--continue"]);
});

test("restart (#328 review): a ledger session row from an earlier pane at a reused address is never resumed", (t) => {
  // t5 was created at created_ms 5000; a row stamped before then is another pane's.
  const row = (at) => ({ event: "session", terminal: "t5", session: "old-pane", agent: "omp", at });
  const reused = shareScene(t, "omp", { captain: { argv: ["codex"], app: "codex" }, ledger: [row("1970-01-01T00:00:01.000Z")] });
  const st = reused.hcState();
  st.terminals.find((x) => x.address === "t5").created_ms = 5000;
  writeFileSync(join(reused.root, "hc.json"), JSON.stringify(st));
  const r = reused.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().mode, r.json().session], ["resume", null]);
  assert.deepEqual(ownWords(runCall(reused.calls())), ["omp", "--continue"], "no --resume=old-pane");
  // Stamped after the pane was created: its own, resumed.
  const own = shareScene(t, "omp", { captain: { argv: ["codex"], app: "codex" }, ledger: [row("1970-01-01T00:00:09.000Z")] });
  const st2 = own.hcState();
  st2.terminals.find((x) => x.address === "t5").created_ms = 5000;
  writeFileSync(join(own.root, "hc.json"), JSON.stringify(st2));
  assert.equal(own.cli(["restart", "Genie", "--json"]).json().session, "***"); // resumed; RFC 0021: masked
});

test("restart (#328): an agent with no resume starts fresh as before, a teammate beside it or not", (t) => {
  const s = shareScene(t, "opencode");
  const r = s.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().mode, r.json().note], ["fresh", "opencode has no resume this pack knows"]);
  assert.deepEqual(ownWords(runCall(s.calls())), ["opencode"]);
});

test("a bot restarting itself writes and prints everything before its old pane is ended and removed", (t) => {
  const s = restartScene(t);
  const r = s.cli(["restart", "Genie", "--agent", "codex", "--save", "--json"], { env: { HC_TERMINAL_ID: "t5" } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100", r.err);
  assert.deepEqual([r.json().replaced, r.json().mode, r.json().saved], ["t5", "swap", true]);
  assert.equal(s.bots().bots[0].agent, "codex", "saved before the kill");
  const calls = s.calls();
  assert.ok(at(calls, "kill", "t5") > at(calls, "run"));
  assert.deepEqual(calls.at(-1), ["rm", "t5", "--json"]);
  assert.equal(s.hcState().terminals.some((p) => p.address === "t5"), false);
  assert.ok(ledgerOf(s).some((x) => x.terminal === "t100" && x.kind === "seat"));
});

test("self-restart retirement refuses a terminal whose launch changed after handoff", (t) => {
  const s = restartScene(t);
  const code = `import { retireSelfRestart } from ${JSON.stringify(new URL(
    "../mods/am-sidebar/bin/automagik-herdr.mjs", import.meta.url).href)};
    await retireSelfRestart("t5", 99, "fakecore0000", []);`;
  const r = spawnSync(RUNTIME, ["--input-type=module", "-e", code], {
    cwd: s.project, env: { ...s.env, HC_TERMINAL_ID: "t5" }, detached: true, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(s.calls(), [["get", "t5", "--json"]]);
  assert.equal(s.hcState().terminals.find((p) => p.address === "t5").state, "live");
});

test("restart rechecks the local old pane after its replacement is ready", (t) => {
  const s = restartScene(t);
  const state = s.hcState();
  state.failGetOnRun = ["t5"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["restart", "Genie", "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.ok(r.json().warnings.includes(
    "t5 wasn't ended (hc kill: couldn't confirm it is still the same live terminal); "
    + "end it with hc kill t5."));
  const calls = s.calls();
  assert.equal(at(calls, "kill", "t5"), -1);
  const recheck = calls.findLastIndex(([op, pane]) => op === "get" && pane === "t5");
  const ready = calls.slice(at(calls, "run") + 1, recheck)
    .filter(([op, pane]) => op === "get" && pane === "t100");
  assert.ok(ready.length >= 2, "looked up t5 after replacement readiness checks");
  assert.equal(s.hcState().terminals.find((p) => p.address === "t5").state, "live");
});

test("restart: the bot attached elsewhere while the new pane came up: the new pane is ended, no rows written, the other binding kept", (t) => {
  const other = term("t9", { bot: null, cwd: "/elsewhere", created: 77 });
  const s = restartScene(t, { extra: [other] });
  assert.equal(s.cli(["whois", "--bot", ID.main, "--json"]).json().terminal, "t5");
  // While hc run starts t100, another CLI attaches Genie to t9 (an attach row, as attach --move writes).
  const rows = attachOf(s);
  const moved = { ...rows.find((x) => x.terminal === "t5"), terminal: "t9", created_ms: 77, by: "attach", at: new Date().toISOString() };
  const st = s.hcState();
  st.onRunWrite = { path: attachFile(s.app), text: [...rows, moved].map((x) => `${JSON.stringify(x)}\n`).join("") };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Genie was attached to t9 while it restarted, so t100 was ended and nothing changed\./);
  assert.deepEqual(s.calls().filter((c) => c[0] === "kill").map((c) => c[1]), ["t100"]);
  assert.equal(attachOf(s).some((x) => x.terminal === "t100"), false);
  assert.equal(foldRows(attachOf(s)).byBot.get(ID.main).terminal, "t9");
});

// ---- history (#85): what a bot did, by the two ledgers ----
test("history: the bot's panes, starts, sessions (only while it held the pane) and workers; text and --json", (t) => {
  const s = scene(t);
  s.seed(team());
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  const at = (m) => `2026-11-03T10:0${m}:00.000Z`;
  const row = (event, b, terminal, m, by) => ({ v: 1, event, bot: b, project: s.project, terminal, core: "c1", created_ms: 1, machine: null, by, at: at(m) });
  writeFileSync(attachFile(s.app), [row("attach", ID.dev, "t5", 1, "start"), row("detach", ID.dev, "t5", 3, "detach"), row("attach", ID.cap, "t5", 4, "attach")]
    .map((r) => `${JSON.stringify(r)}\n`).join(""), { mode: 0o600 });
  writeFileSync(ledgerPath(s.app), [
    { event: "start", kind: "seat", terminal: "t5", botId: ID.dev, agent: "claude", model: null, at: at(1) },
    { event: "session", terminal: "t5", session: "11111111-aaaa", transcript: "/x/dev.jsonl", at: at(2) },
    { event: "start", kind: "worker", terminal: "t8", botId: ID.dev, branch: "fix-x", role: "dev", agent: "codex", at: at(2) },
    { event: "session", terminal: "t5", session: "22222222-bbbb", transcript: "/x/captain.jsonl", at: at(5) },
  ].map((r) => `${JSON.stringify(r)}\n`).join(""));
  const json = s.cli(["history", "Dev", "--json"]);
  assert.equal(json.code, 0, json.err);
  const h = json.json();
  assert.equal(h.id, ID.dev);
  assert.equal(h.name, "Dev");
  assert.deepEqual(h.attach.map((r) => r.event), ["attach", "detach"]);
  assert.deepEqual(h.starts.map((r) => r.terminal), ["t5"]);
  assert.deepEqual(h.workers.map((r) => r.branch), ["fix-x"]);
  // One session row, Dev's (Captain's later session in t5 isn't Dev's); its id shown as *** (RFC 0021).
  assert.deepEqual(h.sessions.map((r) => [r.terminal, r.session]), [["t5", "***"]]);
  assert.equal(json.out.includes("11111111-aaaa"), false);
  assert.equal(h.transcript, "/x/dev.jsonl");
  const text = s.cli(["history", "Dev"]);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /^Dev \(b-cccccccccc\)\n {2}what happened\n {4}2026-11-03 10:03 detached from t5 · by detach\n/);
  assert.match(text.out, / {2}workers\n {4}2026-11-03 10:02 fix-x · dev · codex · t8\n/);
  assert.match(text.out, / {2}transcript {3}\/x\/dev\.jsonl/);
  assert.equal(`${text.out}${text.err}`.includes("11111111-aaaa"), false, "no session id in text either");
  // The ledgers are only read.
  assert.equal(attachOf(s).length, 3);
  assert.equal(ledgerOf(s).length, 4);
});

test("history (#206): a linked machine's rows for the same bot and terminal id never show here or move a local session", (t) => {
  const s = scene(t);
  s.seed(team());
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  const at = (m) => `2026-11-03T10:0${m}:00.000Z`;
  const row = (event, b, terminal, when, by, extra = {}) => ({ v: 1, event, bot: b, project: s.project, terminal, core: "c1", created_ms: 1, machine: null, by, at: when, ...extra });
  const vm = { machine: "vm", core: "core-of-vm" };
  writeFileSync(attachFile(s.app), [
    row("attach", ID.dev, "t5", at(1), "start"),
    // On vm, Dev's own id in vm's t5: attached, then detached before the local session began.
    row("attach", ID.dev, "t5", "2026-11-03T10:01:10.000Z", "attach", vm),
    row("detach", ID.dev, "t5", "2026-11-03T10:01:30.000Z", "detach", vm),
  ].map((r) => `${JSON.stringify(r)}\n`).join(""), { mode: 0o600 });
  writeFileSync(ledgerPath(s.app), [
    { event: "session", terminal: "t5", session: "11111111-aaaa", transcript: "/x/dev.jsonl", at: at(2) },
  ].map((r) => `${JSON.stringify(r)}\n`).join(""));
  const json = s.cli(["history", "Dev", "--json"]);
  assert.equal(json.code, 0, json.err);
  const h = json.json();
  // The local shape, with no machine key.
  assert.deepEqual(Object.keys(h), ["id", "name", "bot", "attach", "starts", "workers", "sessions", "transcript"]);
  assert.deepEqual(h.attach.map((r) => [r.event, r.terminal, r.machine]), [["attach", "t5", null]]);
  // vm's detach of its own t5 leaves the local t5 Dev's: the session is still Dev's.
  assert.deepEqual(h.sessions.map((r) => [r.terminal, r.session]), [["t5", "***"]]);
  assert.equal(h.transcript, "/x/dev.jsonl");
  const text = s.cli(["history", "Dev"]);
  assert.equal(text.code, 0, text.err);
  assert.doesNotMatch(text.out, /detached from/);
  assert.match(text.out, /^Dev \(b-cccccccccc\)\n/);
  assert.equal(attachOf(s).length, 3);
});

test("history: no ledgers is an empty history;a removed bot by its bare id; an unknown name is refused", (t) => {
  const s = scene(t);
  s.seed(team());
  assert.match(s.cli(["history", "Studio"]).out, /nothing recorded on this computer/);
  const gone = s.cli(["history", "b-zzzzzzzzzz", "--json"]);
  assert.equal(gone.code, 0, gone.err);
  assert.deepEqual(gone.json(), { id: "b-zzzzzzzzzz", name: null, bot: "b-zzzzzzzzzz", attach: [], starts: [], workers: [], sessions: [], transcript: null });
  assert.match(s.cli(["history", "nobody"]).err, /No bot "nobody"/);
  assert.equal(s.cli(["history"]).code, 2);
});

test("restart #413: codex can't resume a thread whose model provider is gone: one new pane on a new thread, the old id in the note", (t) => {
  const codexBot = (runQueue) => {
    const s = captainScene(t, { agent: "codex", over: { foreground: { argv: ["codex", "resume", SID], cwd: "/p" }, argv: ["codex", "resume", SID],
      labels: { bot: ID.cap, "agent.session": SID } } });
    const st = s.hcState();
    writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...st, runQueue }));
    return s;
  };
  const s = codexBot([{ runAs: "exit", screen: CODEX_SCREEN }]);
  const r = s.cli(["restart", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  const [first, second] = runs(s);
  assert.deepEqual(plain(agentWords(first)).slice(-2), ["resume", SID], "it tried the thread first");
  assert.deepEqual(codexWords(plain(agentWords(second))), ["codex", ...CODEX_MODE], "then a new thread");
  const j = r.json();
  assert.deepEqual([j.mode, j.terminal, j.replaced, j.session], ["fresh", "t101", "t6", null]);
  assert.equal(j.note, `codex can't resume its thread (***) (t100 said "${CODEX_GONE}"), so it starts on a new one`);
  assert.ok(j.warnings.some((w) => w.includes("its thread (***)")), "the sidebar's warnings say it too");
  assert.equal(`${r.out}${r.err}`.includes(SID), false, "the thread's id is never printed (RFC 0021)");
  assert.equal(s.hcState().terminals.find((x) => x.address === "t101").labels["agent.session"], undefined, "the dead thread's id isn't carried on");
  assert.ok(at(s.calls(), "kill", "t6") > at(s.calls(), "run"), "t6 ends once t101 is up");
  assert.equal(foldRows(attachOf(s)).byBot.get(ID.cap).terminal, "t101");
  // Any other resume failure is still a failure, with its own cause: one try, t6 untouched.
  const other = "Error: no rollout found for thread id " + SID;
  const s2 = codexBot([{ runAs: "exit", screen: `${other}\n% ` }]);
  const r2 = s2.cli(["restart", "Captain", "--json"]);
  assert.equal(r2.code, 1);
  // codex's own words, relayed with the thread id shown as *** (RFC 0021: no id in any output).
  assert.equal(r2.json().cause, other.split(SID).join("***"));
  assert.equal(`${r2.out}${r2.err}`.includes(SID), false);
  assert.equal(runs(s2).length, 1);
  assert.equal(at(s2.calls(), "kill"), -1);
  // The phrase without codex's code is another failure: no fresh start.
  const s4 = codexBot([{ runAs: "exit", screen: "Error: model provider example-proxy is no longer configured\n" }]);
  const r4 = s4.cli(["restart", "Captain", "--json"]);
  assert.equal(r4.code, 1);
  assert.equal(runs(s4).length, 1);
  // The new thread failing too: its own cause, t6 still untouched.
  const s3 = codexBot([{ runAs: "exit", screen: CODEX_SCREEN }, { runAs: "exit", screen: "Error: not logged in\n" }]);
  const r3 = s3.cli(["restart", "Captain", "--json"]);
  assert.equal(r3.code, 1);
  assert.deepEqual([r3.json().terminal, r3.json().cause], ["t101", "Error: not logged in"]);
  assert.equal(at(s3.calls(), "kill"), -1);
  assert.equal(s3.hcState().terminals.find((x) => x.address === "t6").state, "live");
});

test("restart #213/#597: an omp bot from a template, in a worktree, comes back on the template's CURRENT command, resumed", (t) => {
  const s0 = scene(t);
  const wt = join(s0.root, "proj.worktrees", "rust-cap");
  mkdirSync(wt, { recursive: true });
  const cmd = 'env PATH="$HOME/.bun/bin:$PATH" omp --auto-approve --model kimi/k3';
  const s = captainScene(t, { templates: [{ name: "dev-kimi", command: cmd }],
    over: { cwd: wt, foreground: { argv: ["bun", "/h/.bun/bin/omp", "--auto-approve", "--model", "kimi/k3"], cwd: wt },
      argv: ["sh", "-c", cmd], template: "dev-kimi" } });
  const r = s.cli(["restart", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().replaced, r.json().mode, r.json().agent], ["t6", "resume", "omp"]);
  const run = runCall(s.calls());
  assert.equal(run[run.indexOf("--cwd") + 1], wt, "the old pane's folder, not the project's");
  // The template's own CURRENT command (its env, flags and model), with --continue as an argument.
  assert.deepEqual(agentWords(run), ["sh", "-c", `${cmd} "$@"`, "sh", "--continue"]);
  assert.ok(run.includes("worker.template=dev-kimi"), "the template's name goes with the new pane");
  assert.doesNotMatch(r.err, /differs from/, "its command is the template's: no line");
  // Again (t100 is mid-turn in the fake: --force), now with an omp session id on the pane: the
  // template is found by its label and the resume words come from the id.
  const st = s.hcState();
  st.terminals.find((x) => x.address === "t100").labels["agent.session"] = SID2;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const again = s.cli(["restart", "Captain", "--force", "--json"]);
  assert.equal(again.code, 0, again.err);
  assert.equal(again.json().session, "***"); // RFC 0021: masked
  const next = runs(s)[1];
  assert.equal(next[next.indexOf("--cwd") + 1], wt);
  assert.deepEqual(agentWords(next), ["sh", "-c", `${cmd} "$@"`, "sh", `--resume=${SID2}`]);
  assert.ok(next.includes(`agent.session=${SID2}`), "the session label goes with it");
  assert.ok(next.includes("worker.template=dev-kimi"), "and the template's name too");
  assert.doesNotMatch(again.err, /differs from/);
});

test("#1418: restart through a live template records its name on the new pane and seat row", (t) => {
  const template = { name: "dev-kimi", command: "omp --auto-approve --model kimi/k3" };
  const s = captainScene(t, { templates: [template], over: { template: template.name,
    argv: ["sh", "-c", "omp --model old"], foreground: { argv: ["omp", "--model", "old"] } } });
  const r = s.cli(["restart", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.deepEqual(agentWords(runCall(s.calls())), ["sh", "-c", `${template.command} "$@"`, "sh", "--continue"]);
  assert.equal(s.hcState().terminals.find((p) => p.address === "t100").labels["worker.template"], template.name);
  assert.deepEqual(seatRows(s).map((row) => [row.terminal, row.botId, row.agent, row.template]), [["t100", ID.cap, "omp", template.name]]);
});

test("restart #597: a template hc no longer lists falls back to the agent row; its line names the template, not its text", (t) => {
  const cmd = 'env PATH="$HOME/.bun/bin:$PATH" omp --auto-approve --model kimi/k3';
  const s = captainScene(t, { templates: [], over: {
    foreground: { argv: ["omp", "--auto-approve"], cwd: "/x" }, argv: ["sh", "-c", cmd], template: "dev-kimi" } });
  const r = s.cli(["restart", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(ownWords(runCall(s.calls())), ["omp", "--continue"], "the agent row, not the gone template");
  assert.match(r.err, /Captain: its pane's template dev-kimi differs from its source now: restarting from the source/);
  assert.equal(r.err.includes("auto-approve"), false, "never the template's text");
});

test("restart D2: a bot moved to dsh-tui whose pane's agent can't be read doesn't restart its old omp template", (t) => {
  const cmd = "omp --auto-approve --model kimi/k3";
  const s = captainScene(t, { agent: "dsh-tui", templates: [{ name: "old-omp", command: cmd }],
    over: { foreground: { argv: ["zsh"], cwd: "/x" }, argv: ["sh", "-c", cmd], template: "old-omp" } });
  exe(join(s.root, "bin", "dsh-tui"), "#!/bin/sh\nexit 0\n");
  const r = s.cli(["restart", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  const words = ownWords(runCall(s.calls()));
  assert.equal(words[0], "dsh-tui", JSON.stringify(words));
  assert.equal(words.includes("omp"), false, "never the old omp template");
  assert.match(r.err, /Captain: its pane's template old-omp differs from its source now: restarting from the source/);
});

test("restart F2: a quoted template command is read, and another agent's quoted command still never matches", (t) => {
  const cmd = 'sh -c "omp --auto-approve"';
  const s = captainScene(t, { templates: [{ name: "quoted", command: cmd }],
    over: { foreground: { argv: ["omp"], cwd: "/x" }, argv: ["sh", "-c", cmd], template: "quoted" } });
  const r = s.cli(["restart", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  const words = agentWords(runCall(s.calls()));
  assert.deepEqual(words.slice(0, 2), ["sh", "-c"], "the template's command, wrapped with its resume words");
  assert.ok(words[2].startsWith(cmd), words.join(" "));
  assert.doesNotMatch(r.err, /differs from/, "its command is the template's: no line");
  // The same quoted shape running another agent never matches this omp bot.
  const other = captainScene(t, { templates: [{ name: "quoted", command: 'sh -c "claude --model x"' }],
    over: { foreground: { argv: ["omp"], cwd: "/x" }, argv: ["sh", "-c", 'sh -c "claude --model x"'], template: "quoted" } });
  const o = other.cli(["restart", "Captain", "--json"]);
  assert.equal(o.code, 0, o.err);
  assert.deepEqual(ownWords(runCall(other.calls())), ["omp", "--continue"], "the agent row, not the quoted template");
  assert.match(o.err, /Captain: its pane's template quoted differs from its source now: restarting from the source/);
});

test("restart #597: a hand-started codex bot comes back from its source, not its old flags; the old pane's folder gone: the project's, said", (t) => {
  const s = captainScene(t, { agent: "codex", over: {
    cwd: "/gone/folder", foreground: { argv: ["codex", "-m", "gpt-a", "-c", "model_reasoning_effort=high", "resume", "--last"], cwd: "/gone/folder" },
    argv: ["/usr/bin/env", "PATH=/old", "codex", "-m", "gpt-a", "-c", "model_reasoning_effort=high", "resume", "--last"],
    labels: { bot: ID.cap, "agent.session": SID } } });
  const r = s.cli(["restart", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = runCall(s.calls());
  assert.deepEqual(codexWords(plain(agentWords(run))), ["codex", ...CODEX_MODE, "resume", SID], "the source's command, resumed by its session");
  assert.match(r.err, /Captain: its pane's command differs from its source now \(drops -m=\*\*\*; adds --approve-for-me, --disable=\*\*\*, --no-daemon=\*\*\*; changes -c=\*\*\*\)/);
  assert.equal(r.err.includes("gpt-a"), false, "the value is masked");
  assert.equal(r.json().session, "***"); // RFC 0021: masked
  assert.equal(run[run.indexOf("--cwd") + 1], s.project);
  assert.match(r.err, /t6's folder \/gone\/folder isn't there now, so t100 runs in .*; its conversation may not be found there\./);
  // RFC 0021 (f) 5: a session id the restart carries, any harness, is a session row on the new
  // launch (its agent, core and created_ms), the id itself only in the ledger.
  const t100 = s.hcState().terminals.find((x) => x.address === "t100");
  assert.deepEqual(ledgerOf(s).filter((x) => x.event === "session").map((x) => [x.terminal, x.session, x.agent, x.core, x.created_ms]),
    [["t100", SID, "codex", "fakecore0000", t100.created_ms]]);
});

test("restart #213: the pane always gets the CLI's PATH, so a bare codex (#!/usr/bin/env node) finds the node this PATH has", (t) => {
  const s = captainScene(t, { agent: "codex", over: { foreground: { argv: ["codex"], cwd: "/x" }, argv: ["codex"] } });
  const nodeDir = join(s.root, "node-bin");
  mkdirSync(nodeDir);
  exe(join(nodeDir, "node"), "#!/bin/sh\necho v24.1.0\n");
  exe(join(s.root, "bin", "codex"), "#!/usr/bin/env node\n");
  const path = `${nodeDir}:${join(s.root, "bin")}:/usr/bin:/bin`;
  const r = s.cli(["restart", "Captain", "--json"], { env: { PATH: path } });
  assert.equal(r.code, 0, r.err);
  const run = runCall(s.calls());
  const parts = agentParts(run);
  // Before #213 nothing was passed here (this PATH already had node), and the pane got herdr-core's.
  assert.deepEqual(parts.prefix, ["/usr/bin/env"]);
  assert.deepEqual(parts.env, [`PATH=${KILL_GUARD_DIR}:${path}`, `HERDR_APP_HOME=${s.app}`],
    "the hc kill shim (#955), then the CLI's PATH, and its app home: no env word lost or leaked (#650)");
  assert.deepEqual(codexWords(plain(parts.words)), ["codex", ...CODEX_MODE, "resume", "--last"]);
});

/**
 * The invariant --tree keeps (#256 reviews), at every fake hc call (the fake's .doubles file) and
 * at the end: no session id (agent.session or revive.session) is on two live panes, but for the
 * bot's own while its new pane proves itself (`bot`: [old, new], both idle then: a restart
 * without --tree has that window too, so a failed new pane leaves the old one running).
 */
function onePanePerSession(s, { bot = ["t5", "t100"] } = {}) {
  const live = new Map();
  for (const x of s.hcState().terminals.filter((y) => y.state === "live")) {
    const id = x.labels?.["agent.session"] ?? x.labels?.["revive.session"];
    if (id) live.set(id, [...(live.get(id) ?? []), x.address]);
  }
  for (const [id, panes] of live) assert.equal(panes.length, 1, `session ${id} is live in ${panes.join(", ")} at the end`);
  const file = join(s.root, "hc.json.doubles");
  const doubles = existsSync(file) ? readJsonLines(file) : [];
  for (const d of doubles) assert.deepEqual(d.panes, bot, `call ${d.call} (${d.word}): session ${d.session} live in ${d.panes.join(", ")}`);
  // The bot's pair only between the new pane's run and the old pane's kill.
  const calls = s.calls();
  const ran = calls.findIndex((c) => c[0] === "run" && c.includes(`agent.session=${SID}`));
  const killed = calls.findIndex((c) => c[0] === "kill" && c[1] === bot[0]);
  // d.call counts the fake's calls from 1, itself included, and sees the state before it acts: call ran+1 is the run itself.
  for (const d of doubles) assert.ok(d.call - 1 > ran && d.call - 1 <= killed, `call ${d.call} (${d.word}) outside the up-check (run ${ran}, kill ${killed})`);
}

test("restart --tree: the helpers that end with the bot run again under its new pane, each in its folder, on its command, resumed", (t) => {
  const { s, wt1, wt2 } = treeScene(t);
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.deepEqual(r.json().helpers.map((h) => [h.name, h.replaced, h.terminal, h.agent, h.mode, h.up, h.error]),
    [["fix-213-dev", "t7", "t101", "omp", "resume", true, null], ["rev-1", "t8", "t102", "omp", "resume", true, null]]);
  const [, w, v] = runs(s);
  // The worker: rebuilt from its ledger row, so its task isn't sent again; its name, folder and labels kept.
  assert.deepEqual([w[w.indexOf("--name") + 1], w[w.indexOf("--cwd") + 1], w[w.indexOf("--parent") + 1]], ["fix-213-dev", wt1, "t100"]);
  assert.ok(["worker.of=b-aaaaaaaaaa", "branch=fix/213", "worker.role=dev"].every((l) => w.includes(l)), w.join(" "));
  assert.deepEqual(agentWords(w), ["omp", "--model=kimi/k3", "--thinking=high", "--continue"]);
  // The template helper: its own command, resumed.
  assert.deepEqual([v[v.indexOf("--name") + 1], v[v.indexOf("--cwd") + 1], v[v.indexOf("--parent") + 1]], ["rev-1", wt2, "t100"]);
  // The template helper: its own command, resumed by the session a reviver keeps in revive.session.
  assert.deepEqual(agentWords(v), ["sh", "-c", 'omp --auto-approve --model deepseek/flash "$@"', "sh", `--resume=${SID2}`]);
  // The old helpers end before their replacements start; the old pane last.
  const calls = s.calls();
  const killAt = (x) => at(calls, "kill", x), runAt = (name) => calls.findIndex((c) => c[0] === "run" && c.includes(name));
  // The old pane ends (its helpers with it) before any helper runs again; none is killed on its own.
  assert.ok(killAt("t5") > 0 && killAt("t5") < runAt("fix-213-dev") && runAt("fix-213-dev") < runAt("rev-1"), JSON.stringify(calls));
  assert.deepEqual([killAt("t7"), killAt("t8")], [-1, -1]);
  const state = s.hcState();
  assert.deepEqual(["t5", "t7", "t8", "t9", "t101", "t102"].map((x) => state.terminals.find((y) => y.address === x)?.state),
    [undefined, undefined, undefined, "live", "live", "live"], "the member bot that outlives the pane is left alone");
  // The worker's ledger row goes to its new terminal; helpers get no attach rows (they are no bots).
  assert.deepEqual(ledgerOf(s).filter((x) => x.terminal === "t101").map((x) => [x.kind, x.task, x.agent, x.model, x.effort]), [["worker", "fix-213", "omp", "kimi/k3", "high"]]);
  assert.equal(attachOf(s).some((x) => ["t101", "t102"].includes(x.terminal)), false);
  onePanePerSession(s);
  const text = treeScene(t).s.cli(["restart", "Genie", "--tree"]);
  assert.equal(text.code, 0, text.err);
  const lines = text.err.split("\n");
  assert.ok(lines.includes(`am: Genie's helper fix-213-dev: t101 replaces t7, resuming its last conversation (--continue).`), text.err);
  assert.ok(lines.includes("am: Genie's helper rev-1: t102 replaces t8, resuming its session by id (--resume=***)."), text.err);
  assert.equal(text.code, 0);
});

test("restart --tree leaves a helper that exits independently and reports one failed removal", (t) => {
  const { s } = treeScene(t);
  const state = s.hcState();
  state.afterKill = { terminal: "t7", patch: { reason: "exited" } };
  state.failRm = "t8";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().helpers.map((h) => h.up), [true, true]);
  const warning = "t8 was left listed. Run hc rm t8";
  assert.deepEqual(r.json().warnings.filter((w) => w.includes("hc rm")), [warning]);
  assert.deepEqual(r.err.split("\n").filter((line) => line.includes("hc rm")), [`am: ${warning}`]);
  assert.equal(at(s.calls(), "rm", "t7"), -1);
  assert.equal(s.hcState().terminals.find((p) => p.address === "t7").state, "finished");
});

test("restart keeps an independently killed descendant without die_with_parent", (t) => {
  const { s } = treeScene(t);
  const state = s.hcState();
  state.terminals.find((p) => p.address === "t7").die_with_parent = false;
  state.afterKill = { terminal: "t7", patch: {
    state: "finished", reason: "killed", finished_ms: Date.now() + 60_000,
  } };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["restart", "Genie", "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(at(s.calls(), "rm", "t5") >= 0);
  assert.equal(at(s.calls(), "rm", "t7"), -1);
  assert.equal(s.hcState().terminals.find((p) => p.address === "t7").state, "finished");
});

test("restart --tree #413: refused before anything starts while a pane waits for an answer or an agent reports no status; --force still goes", (t) => {
  const asking = treeScene(t, { workerStatus: "blocked" }).s;
  const r = asking.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /t7 is waiting for an answer\. Nothing was started: answer it first, or pass --force to end it\./);
  assert.equal(runCall(asking.calls()), undefined);
  assert.equal(at(asking.calls(), "kill"), -1);
  const bot = treeScene(t).s;
  const held = bot.hcState();
  held.terminals.find((x) => x.address === "t5").status = { app: "claude-code", state: "blocked" };
  writeFileSync(join(bot.root, "hc.json"), JSON.stringify(held));
  const queued = bot.cli(["restart", "Genie", "--tree"]);
  assert.equal(queued.code, 0, queued.err);
  assert.match(queued.out, /restart queued.*the owner must answer/);
  assert.ok(runCall(bot.calls()).includes("--run-queued"));
  assert.equal(at(bot.calls(), "kill", "t5"), -1);
  const plainHelper = treeScene(t).s;
  const st = plainHelper.hcState();
  st.terminals.find((x) => x.address === "t8").status = null;
  writeFileSync(join(plainHelper.root, "hc.json"), JSON.stringify(st));
  const w = plainHelper.cli(["restart", "Genie", "--tree"]);
  assert.equal(w.code, 1);
  assert.match(w.err, /t8 doesn't tell hc whether it is busy, so --tree can't tell whether it has finished\. Nothing was started\. Look at it first, then pass --force to restart anyway\./);
  assert.equal(runCall(plainHelper.calls()), undefined);
  assert.equal(asking.cli(["restart", "Genie", "--tree", "--force"]).code, 0, "--force is the hand-run way past it");
});

test("restart --tree #413: a plain program reporting no status, a dev server say, passes as before and runs again", (t) => {
  const s = treeScene(t).s;
  const st = s.hcState();
  st.terminals.push({ ...term("t11", { argv: ["npm", "run", "dev"], app: "x", cwd: s.project, parent: "t5" }), status: null, die_with_parent: true, name: "dev", argv: ["sh", "-c", "npm run dev"] });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.doesNotMatch(r.err, /doesn't tell hc/);
  assert.ok(r.json().helpers.some((h) => h.replaced === "t11" && h.terminal), r.err);
});

test("restart --tree waits, before anything starts, for helpers and the old pane to be idle: a turn's note types into the old pane only then; still mid-turn after the wait refuses", (t) => {
  const busy = treeScene(t, { workerStatus: "working" }).s;
  const st = busy.hcState();
  st.terminals.find((x) => x.address === "t7").idleAfterGets = 2; // its turn ends during the wait: a note into t5, whose agent takes a turn
  writeFileSync(join(busy.root, "hc.json"), JSON.stringify(st));
  const r = busy.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().helpers.map((h) => [h.replaced, h.up]), [["t7", true], ["t8", true]]);
  const calls = busy.calls();
  const ran = calls.findIndex((c) => c[0] === "run");
  const notes = busy.hcState().notes ?? [];
  assert.deepEqual(notes.map((n) => [n.to, n.from]), [["t5", "t7"]]);
  assert.ok(notes.every((n) => n.call < ran), "the note went in, and t5's turn ended, before the new pane started");
  assert.ok(calls.slice(0, ran).filter((c) => c[0] === "get" && c[1] === "t5").length >= 3, "t5's own turn was waited for too");
  onePanePerSession(busy);
  // Still mid-turn when the wait runs out: refused, nothing started or ended.
  const stays = treeScene(t, { workerStatus: "working" }).s;
  const w = stays.cli(["restart", "Genie", "--tree"], { env: { AUTOMAGIK_HERDR_TREE_TURN_WAIT_MS: "1000" } });
  assert.equal(w.code, 1);
  assert.match(w.err, /t7 was still mid-turn 1s later\. Nothing was started: restart once it is idle, or pass --force to cut its turn\./);
  assert.equal(runCall(stays.calls()), undefined);
  assert.equal(at(stays.calls(), "kill"), -1);
  // From inside a helper, or inside the old pane (which --tree ends before its helpers run again): refused.
  const inside = treeScene(t).s;
  const me = inside.cli(["restart", "Genie", "--tree"], { env: { HC_TERMINAL_ID: "t7" } });
  assert.equal(me.code, 1);
  assert.match(me.err, /This runs in t7, one of t5's helpers, which --tree ends and runs again: run it from another terminal\./);
  const self = inside.cli(["restart", "Genie", "--tree"], { env: { HC_TERMINAL_ID: "t5" } });
  assert.equal(self.code, 1);
  assert.match(self.err, /This runs in t5, the pane --tree ends before its helpers run again: run restart --tree from another terminal\./);
  assert.equal(runCall(inside.calls()), undefined);
  // --force alone (no --tree): the helpers end with the pane, as before.
  const forced = treeScene(t).s;
  const f = forced.cli(["restart", "Genie", "--force", "--json"]);
  assert.equal(f.code, 0, f.err);
  assert.equal(runs(forced).length, 1, "only the bot runs again");
  assert.equal("helpers" in f.json(), false);
  assert.deepEqual(["t7", "t8"].map((x) => forced.hcState().terminals.find((y) => y.address === x)?.state), [undefined, undefined]);
});

test("restart --tree: a helper whose turn starts and ends once the new pane is up types into no pane older than it (the old one has ended)", (t) => {
  const s = treeScene(t).s;
  const st = s.hcState();
  // t8 starts a turn as the bot's new pane starts (the 1st hc run) and ends it on its own clock at
  // the 2nd hc run (the first helper's), looked at or not. Had the old pane still run then (a
  // tree that runs helpers again before ending it), the note would go into t5.
  st.workingOnRun = ["t8"];
  st.terminals.find((x) => x.address === "t8").endTurnOn = { word: "run", nth: 2 };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  const calls = s.calls();
  const ran = calls.findIndex((c) => c[0] === "run");
  const notes = (s.hcState().notes ?? []).filter((n) => n.call - 1 > ran);
  assert.deepEqual(notes.filter((n) => !["t100", "t101", "t102"].includes(n.to)), [], `a note went into an old pane: ${JSON.stringify(notes)}`);
  assert.deepEqual(r.json().helpers.map((h) => [h.replaced, h.up]), [["t7", true], ["t8", true]]);
  onePanePerSession(s);
});

test("restart --tree: a helper that is itself a bot (started under the pane, then attached) keeps its binding: moved to its new terminal", (t) => {
  const s = restartScene(t);
  const wt = join(s.root, "proj.worktrees", "dev");
  mkdirSync(wt, { recursive: true });
  const dev = { ...term("t8", { bot: ID.dev, parent: "t5", cwd: wt }), die_with_parent: true, argv: ["claude", "--model", "m"] };
  const st = s.hcState();
  st.terminals.push(dev);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.equal(s.cli(["whois", "--bot", ID.dev, "--json"]).json().terminal, "t8", "the ledger imported t8 for Dev");
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().helpers.map((h) => [h.replaced, h.terminal, h.bot, h.up]), [["t8", "t101", ID.dev, true]]);
  assert.deepEqual(agentWords(runs(s)[1]), ["claude", "--model", "m", "--continue"]);
  const rows = attachOf(s).filter((x) => x.bot === ID.dev);
  assert.deepEqual(rows.slice(-2).map((x) => [x.event, x.terminal, x.by, x.reason ?? null]), [["detach", "t8", "start", "moved"], ["attach", "t101", "start", null]]);
  assert.equal(s.cli(["whois", "--bot", ID.dev, "--json"]).json().terminal, "t101");
  assert.deepEqual(ledgerOf(s).filter((x) => x.terminal === "t101").map((x) => [x.kind, x.botId, x.worktree]), [["seat", ID.dev, wt]]);
});

test("#1418: restart --tree records the native template of a bound helper on its rebuilt pane and seat row", (t) => {
  const s = restartScene(t);
  const wt = join(s.root, "proj.worktrees", "dev");
  mkdirSync(wt, { recursive: true });
  const command = "claude --model custom";
  const st = s.hcState();
  st.terminals.push({ ...term("t8", { bot: ID.dev, parent: "t5", cwd: wt }), die_with_parent: true,
    argv: ["sh", "-c", command], template: "child-dev" });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.equal(s.cli(["whois", "--bot", ID.dev, "--json"]).json().terminal, "t8");
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().helpers.map((h) => [h.replaced, h.terminal, h.bot, h.up]), [["t8", "t101", ID.dev, true]]);
  assert.deepEqual(agentWords(runs(s)[1]), ["sh", "-c", `${command} "$@"`, "sh", "--continue"]);
  const helper = s.hcState().terminals.find((p) => p.address === "t101");
  assert.deepEqual([helper.parent, helper.labels["worker.template"]], ["t100", "child-dev"]);
  const rows = seatRows(s).filter((row) => row.terminal === "t101");
  assert.deepEqual(rows.map((row) => [row.botId, row.agent, row.template, row.created_ms]), [[ID.dev, "claude", "child-dev", helper.created_ms]]);
});

// ---- Claude logins (#453): claude-logins.json read at each launch, start, restart and --tree ----
test("start #453: login 2's folder by value after PATH; a bad record starts Claude on login A, warned; a codex bot never reads it", (t) => {
  const f = team();
  f.bots[1].agent = "codex";
  const s = scene(t);
  s.seed(f);
  const two = join(s.home, ".claude-2");
  mkdirSync(two);
  const record = join(s.app, "claude-logins.json");
  writeFileSync(record, JSON.stringify({ use: "2", logins: [{ id: "2", dir: two }] }));
  const r = s.cli(["start", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  let { prefix, env, words } = agentParts(runsOf(s).at(-1));
  assert.deepEqual(prefix, ["/usr/bin/env"]);
  assert.match(env[0], /^PATH=/);
  assert.deepEqual(env.slice(1), [`HERDR_APP_HOME=${s.app}`, `CLAUDE_CONFIG_DIR=${two}`],
    "the login's folder, by value, last: no env word lost or leaked (#650)");
  assert.equal(words[0], "claude");
  assert.doesNotMatch(r.err, /claude-logins/);
  assert.deepEqual(r.json().argv.slice(0, 1), ["claude"], "start's own argv is the agent's, as before");

  rmSync(record);
  mkdirSync(record); // unreadable: a folder in its place
  const codex = s.cli(["start", "Captain", "--json"]);
  assert.equal(codex.code, 0, codex.err);
  ({ prefix, env, words } = agentParts(runsOf(s).at(-1)));
  assert.equal(words[0], "codex");
  assert.deepEqual(env.slice(1), [`HERDR_APP_HOME=${s.app}`], `codex: no login words: ${env.join(" ")}`);
  assert.doesNotMatch(codex.err, /claude-logins/, "a codex launch never reads or warns about the record");

  const dev = s.cli(["start", "Dev", "--json"]);
  assert.equal(dev.code, 0, dev.err);
  ({ prefix, env, words } = agentParts(runsOf(s).at(-1)));
  assert.deepEqual(prefix, ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR"], "login A, never a refusal");
  assert.deepEqual(env.slice(1), [`HERDR_APP_HOME=${s.app}`], "the CLI's app home only (#650)");
  assert.equal(words[0], "claude");
  assert.match(dev.err, /claude-logins\.json: can't be read \(EISDIR\); started on the default login/);
});

test("restart --tree #453: the bot's own -u launch is rebuilt on login 2; a Claude helper gets the words, a codex helper none", (t) => {
  const s = restartScene(t);
  const two = join(s.home, ".claude-2");
  mkdirSync(two);
  writeFileSync(join(s.app, "claude-logins.json"), JSON.stringify({ use: "2", logins: [{ id: "2", dir: two }] }));
  const st = s.hcState();
  // Genie was started on login A (its launch argv has -u): Restart rebuilds its command from the
  // source (claude and its session) and puts login 2's words in front (#597).
  st.terminals[0].argv = ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR", "PATH=/old", "claude", "--model", "opus"];
  const wa = join(s.root, "wa"), wb = join(s.root, "wb");
  mkdirSync(wa);
  mkdirSync(wb);
  st.terminals.push({ ...term("t8", { parent: "t5", cwd: wa }), die_with_parent: true, argv: ["claude", "--model", "m"] });
  st.terminals.push({ ...term("t9", { parent: "t5", cwd: wb, argv: ["codex", "-m", "g"], app: "codex" }), die_with_parent: true, argv: ["codex", "-m", "g"] });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  const [bot, claude, codex] = runs(s).map(agentParts);
  assert.deepEqual(bot.prefix, ["/usr/bin/env"]);
  assert.deepEqual(bot.env.slice(1), [`HERDR_APP_HOME=${s.app}`, `CLAUDE_CONFIG_DIR=${two}`],
    "the app home and login 2: no env word lost or leaked (#650)");
  assert.deepEqual(plain(bot.words), ["claude", "--permission-mode", "auto", "--resume", SID], "the source's command, never the pane's --model");
  assert.match(r.err, /Genie: its pane's command differs from its source now \(drops --model=\*\*\*; adds --settings=\*\*\*, --permission-mode=\*\*\*\)/);
  assert.deepEqual(claude.env.slice(1), [`CLAUDE_CONFIG_DIR=${two}`], "a helper (workerArgs) keeps its env words");
  assert.equal(claude.words[0], "claude");
  assert.equal(codex.words[0], "codex");
  assert.equal(codex.env.length, 1, `codex helper: PATH only: ${codex.env.join(" ")}`);
});

for (const mode of ["ready", "paused", "recovery", "late refusal"]) {
  test(`#1509 restart --tree checks the helper's own Bot login (${mode})`, (t) => {
    const s = restartScene(t);
    const root = join(s.root, "acp", "cli-homes");
    const claude = loginFixture(t, root, "claude");
    const codex = loginFixture(t, root, "codex");
    const work = join(s.root, "helper-work");
    mkdirSync(work);
    const state = s.hcState();
    state.terminals.push({ ...term("t8", { parent: "t5", cwd: work, argv: ["codex"], app: "codex" }),
      name: "reader-helper", die_with_parent: true, argv: ["codex"] });
    if (mode === "paused") writeFileSync(join(dirname(codex.dir), "paused"), "");
    if (mode === "recovery") state.failRun = ["reader-helper"];
    if (mode === "late refusal") state.onKillWrite = { terminal: "t5", path: join(dirname(codex.dir), "paused"), text: "" };
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const r = s.cli(["restart", "Genie", "--tree", "--json"], { env: claude.env });
    if (mode === "paused") {
      assert.equal(r.code, 2, r.err);
      assert.match(r.err, /login-paused/);
      assert.deepEqual(s.calls().filter((call) => ["run", "kill"].includes(call[0])), []);
      return;
    }
    if (mode === "late refusal") {
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, /t8 \(reader-helper\): The Bot login record is missing or out of date; sign in again\. \(login-paused\)/);
      assert.equal(r.json().helpers[0].login, "login-paused");
      assert.equal(runs(s).length, 1, "only the parent restarted");
      return;
    }
    assert.equal(r.code, mode === "recovery" ? 1 : 0, r.err);
    assert.ok(runs(s)[0].includes(`CLAUDE_CONFIG_DIR=${claude.dir}`));
    assert.ok(runs(s)[1].includes(`CODEX_HOME=${codex.dir}`));
    if (mode === "recovery") {
      const line = r.json().helpers[0].by_hand;
      assert.equal(line, "Start the helper through am so it uses the current Bot login.");
      assert.doesNotMatch(r.err, /CODEX_HOME=|hc run --bg/);
    }
  });
}

test("#1509 an early start refusal opens neither a space nor a pane", (t) => {
  const s = scene(t, { window: { spaces: [], place: true } });
  s.seed(team());
  const r = s.cli(["start", "Genie"], { env: { [POINTER_VAR]: "" } });
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /\(pointer-invalid\)/);
  assert.deepEqual(s.appCalls().filter((c) => c[0] === "do"), []);
  assert.deepEqual(runs(s), []);
});

for (const launch of [["sh", "-c", "exec codex"], ["opaque-helper"]]) {
  test(`#1509 restart --tree refuses the helper's ${launch[0]} command`, (t) => {
    const { s, env } = managedTree(t, launch);
    const r = s.cli(["restart", "Genie", "--tree"], { env });
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /\(launch-not-direct\)/);
    assert.deepEqual(s.calls().filter((c) => ["run", "kill"].includes(c[0])), []);
    assert.deepEqual(rowsOf_(s, "start"), []);
  });
}

test("#1509 the final helper check ends only the new parent and leaves the old tree attached", (t) => {
  const { s, env, codex, state, save } = managedTree(t);
  attachSeat(s, "Genie", "t5");
  state.onRunWrite = { path: join(dirname(codex.dir), "paused"), text: "" };
  save();
  const before = attachOf(s);
  const starts = rowsOf_(s, "start");
  const r = s.cli(["restart", "Genie", "--tree", "--json"], { env });
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /\(login-paused\)/);
  assert.equal(runs(s).length, 1);
  assert.deepEqual(s.calls().filter((c) => c[0] === "kill").map((c) => c[1]), ["t100"]);
  assert.deepEqual(s.hcState().terminals.map(({ address, state }) => [address, state]),
    [["t5", "live"], ["t8", "live"]]);
  assert.deepEqual(attachOf(s), before);
  assert.deepEqual(rowsOf_(s, "start"), starts, "the abandoned replacement adds no start row");
});

test("#1509 a restarted Codex helper records the home and login passed to its launch", (t) => {
  const { s, env, state, save } = managedTree(t);
  const codex = loginFixture(t, join(s.root, "acp", "cli-homes"), "codex", "22222222-2222-4222-8222-222222222222");
  const record = JSON.parse(codex.text);
  const file = s.bots();
  file.bots.find((b) => b.id === ID.dev).agent = "codex";
  s.seed(file);
  const previous = join(s.root, "previous-codex");
  state.terminals[1].argv = ["/usr/bin/env", "PATH=/bin", `HOME=${s.home}`, `CODEX_HOME=${previous}`, "codex"];
  // The parent has resolved its login by the time hc receives the run. The helper resolves later.
  state.onRunWrite = { path: codex.recordPath, text: JSON.stringify({ ...record, sequence: record.sequence + 1 }) };
  save();
  attachSeat(s, "Dev", "t8");
  const r = s.cli(["restart", "Genie", "--tree", "--json"], { env });
  assert.equal(r.code, 0, r.err);
  const terminal = r.json().helpers[0].terminal;
  assert.equal(terminal, "t101");
  const overrides = runs(s)[1].filter((word) => word.startsWith("CODEX_HOME="));
  assert.equal(overrides.at(-1), `CODEX_HOME=${codex.dir}`);
  const rows = seatRows(s);
  const helper = rows.find((row) => row.terminal === terminal);
  const parent = rows.find((row) => row.terminal === r.json().terminal);
  assert.equal(helper.env.CODEX_HOME, codex.dir);
  assert.deepEqual([helper.generation, helper.sequence], [record.codex.generation, record.sequence + 1]);
  assert.deepEqual([parent.generation, parent.sequence], [record.claude.generation, record.sequence]);
});

test("#1509 guarded tree recovery runs after a successful kill even when queue cleanup fails", (t) => {
  const { s, env, state, save } = managedTree(t);
  const queue = join(s.app, "automagik-herdr/queued-restarts.json");
  mkdirSync(dirname(queue), { recursive: true });
  writeFileSync(queue, JSON.stringify([{ id: "guarded-tree-queue", project: realpathSync(s.project),
    botId: ID.main, terminal: "t5", created_ms: state.terminals[0].created_ms }]));
  // Make the queue unreadable only after cleanup has found the row and entered its write path.
  const hook = join(s.root, "queue-error.cjs");
  writeFileSync(hook, `
    const fs = require("node:fs");
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      if (dest === ${JSON.stringify(queue)}) throw new Error("fixture queue rename failed");
      return rename(src, dest);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  save();
  const r = s.cli(["restart", "Genie", "--tree", "--json"], { env: { ...env, NODE_OPTIONS: `--require=${hook}` } });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /Could not clear Genie's queued restart: fixture queue rename failed/);
  const result = r.json();
  assert.ok(result.warnings.some((line) => line.includes("fixture queue rename failed")));
  assert.equal(result.helpers[0].up, true);
  assert.equal(result.helpers[0].error, null);
  assert.deepEqual(s.hcState().terminals.map(({ address, state: life }) => [address, life]),
    [["t100", "live"], ["t101", "live"]]);
});

test("restart --tree #453: a Claude helper's by-hand line under a bad record carries login A's words and says why (review Low 2)", (t) => {
  const s = restartScene(t);
  writeFileSync(join(s.app, "claude-logins.json"), "{ not json");
  const st = s.hcState();
  const wa = join(s.root, "wa");
  mkdirSync(wa);
  st.terminals.push({ ...term("t8", { parent: "t5", cwd: wa }), name: "rev-9", die_with_parent: true, argv: ["claude", "--model", "m"] });
  st.failRun = ["rev-9"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 1);
  const line = r.json().helpers[0].by_hand;
  assert.ok(pastedLine(t, line).join(" ").includes("/usr/bin/env -u CLAUDE_CONFIG_DIR PATH="), line);
  assert.match(r.err, new RegExp(`  ${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n(.*\\n)*.*# claude-logins\\.json: is not valid JSON; started on the default login`));
});

// ---- restart --tree: shared folders and failure paths (#256 review) ----

/** Genie's t5 with six codex helpers of one template in one folder (as t2p6's integrators), each with `labels(n)`. */
// #1142: a literal Codex run, the one shape whose words are proved to reach Codex as options.
const SIX_CMD = "codex --no-daemon -m gpt-6.1-sol -c model_reasoning_effort=high";

function sixScene(t, labels = () => ({}), cmd = SIX_CMD) {
  const s = restartScene(t);
  const wt = join(s.root, "proj.worktrees", "integration");
  mkdirSync(wt, { recursive: true });
  const names = ["acc-262", "acc-261b", "acc-218", "acc-264b", "acc-265", "e8-v16b"];
  const st = s.hcState();
  names.forEach((name, n) => st.terminals.push({ ...term(`t${20 + n}`, { argv: ["codex", "--no-daemon", "-m", "gpt-6.1-sol"], app: "codex", cwd: wt, parent: "t5" }),
    name, die_with_parent: true, argv: ["sh", "-c", cmd], template: "integrator", labels: { where: "Brain / Integrator", ...labels(n) } }));
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  return { s, wt, cmd, names };
}

const idOf = (n) => `01a1a160-cb95-74a2-b6ad-6b0a3ae94f1${n}`;

test("restart --tree: six codex helpers in one folder resume each its own session (revive.session); with none known, refused, or fresh with --fresh-shared", (t) => {
  const { s, wt, cmd, names } = sixScene(t, (n) => ({ "revive.agent": "codex", "revive.session": idOf(n), "revive.cwd": "x" }));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().helpers.map((h) => [h.name, h.session, h.mode, h.up]), names.map((name) => [name, "***", "resume", true]));
  assert.deepEqual(runs(s).slice(1).map((w) => [w[w.indexOf("--cwd") + 1], ...agentWords(w).slice(-2)]), names.map((_, n) => [wt, "resume", idOf(n)]));
  assert.ok(runs(s).slice(1).every((w) => agentWords(w)[2] === `${cmd} "$@"`));
  onePanePerSession(s);
  // None known: every one of them would take the folder's latest. Refused before anything starts.
  const bare = sixScene(t).s;
  const refused = bare.cli(["restart", "Genie", "--tree"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, new RegExp(`${names.join(", ")} would resume the latest codex conversation in .*integration \\(no session id\\), `
    + `which ${names.join(", ")} all use: one could pick up another's\\. Nothing was started\\. Give each an agent\\.session label, or pass --fresh-shared`));
  assert.equal(runCall(bare.calls()), undefined);
  assert.equal(at(bare.calls(), "kill"), -1);
  // --fresh-shared: each starts its own new conversation, with its command, and says why.
  const fresh = bare.cli(["restart", "Genie", "--tree", "--fresh-shared", "--json"]);
  assert.equal(fresh.code, 0, fresh.err);
  assert.deepEqual(fresh.json().helpers.map((h) => [h.mode, h.session]), names.map(() => ["fresh", null]));
  assert.match(fresh.json().helpers[0].note, /no session id, and its folder .*integration has other codex sessions \(--fresh-shared\)/);
  // #1125: these panes ran an hc template but are no template worker (no worker.template label):
  // each keeps its command and gets the launch-mode words it lacks after it, through "$@".
  const lacking = ["--approve-for-me", "--disable", "hooks", "-c", "sandbox_workspace_write.network_access=true",
    "-c", "allow_login_shell=false"];
  assert.ok(runs(bare).slice(1).every((w) => JSON.stringify(codexWords(agentWords(w))) === JSON.stringify(["sh", "-c", `${cmd} "$@"`, "sh", ...lacking])),
    JSON.stringify(runs(bare).slice(1).map(agentWords)));
  assert.equal(s.cli(["restart", "Genie", "--fresh-shared"]).code, 2, "--fresh-shared goes with --tree");
  // #1142: the fixture's old command, behind an env PATH wrapper, is no shape the pack proves passes the words: each helper
  // is refused by name before anything starts, never run again as written.
  const wrapped = sixScene(t, (n) => ({ "revive.agent": "codex", "revive.session": idOf(n), "revive.cwd": "x" }),
    `env PATH="$HOME/.bun/bin:$PATH" ${SIX_CMD}`).s;
  const no = wrapped.cli(["restart", "Genie", "--tree"]);
  assert.equal(no.code, 1);
  for (const name of names) {
    assert.match(no.err, new RegExp(`${name} can't be run again: its command runs Codex but can't pass the pack's Codex words to Codex as options`));
  }
  assert.equal(runCall(wrapped.calls()), undefined, "nothing started");
  assert.equal(at(wrapped.calls(), "kill"), -1, "nothing ended");
});

/** The resume line --tree printed (its hc run line), checked to parse as sh, then run as sh would split it. */
function pastedLine(t, line) {
  const r = spawnSync("sh", ["-n", "-c", line], { encoding: "utf8" });
  assert.equal(r.status, 0, `sh -n rejects: ${line}\n${r.stderr}`);
  const words = spawnSync("sh", ["-c", `for w in ${line.replace(/^hc /, "")}; do printf '%s\\0' "$w"; done`], { encoding: "utf8" });
  return words.stdout.split("\0").slice(0, -1);
}

test("restart --tree: hc run failing for helper 2 of 3: helpers 1 and 3 run again, the old pane ends, helper 2's line runs as pasted, exit 1", (t) => {
  const { s, wt2 } = treeScene(t, { third: true });
  const st = s.hcState();
  st.failRun = ["rev-1"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 1, "the bot and two helpers restarted, one didn't");
  assert.equal(r.json().terminal, "t100");
  assert.deepEqual(r.json().helpers.map((h) => [h.replaced, h.terminal, h.up, Boolean(h.error)]), [["t7", "t101", true, false], ["t8", null, false, true], ["t10", "t102", true, false]]);
  const shown = r.json().helpers[1].by_hand;
  // RFC 0021: the line shows *** for the session id; put back as its note says, it is the same
  // words the restart ran for it: its name, folder, labels, parent, the seat's PATH and its command, resumed.
  assert.equal(shown.includes(SID2), false);
  const line = shown.split("***").join(SID2);
  const tried = s.calls().find((c) => c[0] === "run" && c.includes("rev-1"));
  assert.deepEqual(pastedLine(t, line), tried);
  assert.deepEqual([tried[tried.indexOf("--cwd") + 1], tried[tried.indexOf("--parent") + 1]], [wt2, "t100"]);
  assert.ok(tried.includes(`revive.session=${SID2}`) && tried.includes("/usr/bin/env") && tried.some((w) => w.startsWith("PATH=")), tried.join(" "));
  assert.deepEqual(agentWords(tried).slice(-2), ["sh", `--resume=${SID2}`]);
  assert.ok(r.err.includes(`t8 (rev-1) wasn't run again: hc run failed (hc: can't start rev-1). Its conversation is kept; to run it again by hand:\n`
    + `am:   ${shown}\n`) || r.err.includes(`  ${shown}\n  # resumes its session by id`), r.err);
  assert.match(r.err, /# resumes its session by id: put the id where \*\*\* stands; hc get t8 shows it/);
  assert.equal(`${r.out}${r.err}`.includes(SID2), false, "no session id printed");
  assert.deepEqual(codexWords(agentWords(runs(s).at(-1))), ["codex", "-m", "gpt-a", ...CODEX_MODE, "resume", SID3], "helper 3 resumed by its id, in the launch mode");
  const state = s.hcState();
  const pane = (id) => state.terminals.find((y) => y.address === id);
  assert.deepEqual(["t5", "t7", "t8", "t10", "t100", "t101", "t102"].map((id) => pane(id)?.state),
    [undefined, undefined, "finished", undefined, "live", "live", "live"]);
  assert.equal(pane("t8").labels["revive.session"], SID2, "hc get can recover the session");
  const calls = s.calls();
  for (const [old, next] of [["t7", "t101"], ["t10", "t102"]]) {
    const removed = at(calls, "rm", old);
    assert.ok(removed >= 0, `${old} is removed after its replacement starts`);
    const checks = calls.slice(0, removed).filter(([op, id]) => op === "get" && id === next);
    assert.ok(checks.length > 1, `${old} stays through readiness checks for ${next}`);
  }
  onePanePerSession(s);
});

test("restart --tree keeps a separately killed helper listed when its rerun fails", (t) => {
  const { s } = treeScene(t);
  const state = s.hcState();
  state.surviveParent = ["t8"];
  state.failRun = ["rev-1"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));

  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /t8 \(rev-1\) wasn't run again: hc run failed \(hc: can't start rev-1\)/);
  assert.match(r.err, /put the id where \*\*\* stands; hc get t8 shows it/);
  const calls = s.calls();
  const parentKill = at(calls, "kill", "t5"), helperKill = at(calls, "kill", "t8");
  const helperRun = calls.findIndex((c) => c[0] === "run" && c.includes("rev-1"));
  assert.ok(parentKill >= 0 && parentKill < helperKill && helperKill < helperRun);
  const old = s.hcState().terminals.find((p) => p.address === "t8");
  assert.equal(old?.state, "finished", "the helper's old terminal stays listed");
  assert.equal(old.labels["revive.session"], SID2);
});

test("restart --tree failing with a gone folder on the project list: pruned, no note, the last stderr line stays the helper's (review Low 4)", (t) => {
  const { s } = treeScene(t, { third: true });
  const st = s.hcState();
  st.failRun = ["rev-1"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const list = join(s.app, "am-sidebar-projects.json"), gone = join(s.root, "gone");
  writeFileSync(list, JSON.stringify([gone]));
  const r = s.cli(["restart", "Genie", "--tree"]);
  assert.equal(r.code, 1, r.err);
  assert.ok(!JSON.parse(readFileSync(list, "utf8")).includes(gone), "the prune still ran");
  assert.doesNotMatch(r.err, /taken off the project list/);
  assert.equal(restartAnswer({ code: r.code, err: r.err }).refused,
    "Genie's helper probe: t102 replaces t10, resuming its session by id (resume ***).");
  assert.doesNotMatch(restartAnswer({ code: r.code, err: r.err }).refused, /^am: tidy:/);
  assert.match(r.err, /t8 \(rev-1\) wasn't run again: hc run failed/);
});

test("restart --tree: a helper that survives its parent's end (and its kill) is said, never run twice nor offered by hand; one never up, or that hc can't read, is reported", (t) => {
  // t7 outlives t5's end and its own kill fails: it holds its session, so no second pane and no hand line.
  const stuck = treeScene(t).s;
  const st = stuck.hcState();
  st.surviveParent = ["t7"];
  st.failKill = "t7";
  writeFileSync(join(stuck.root, "hc.json"), JSON.stringify(st));
  const k = stuck.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(k.code, 1);
  assert.match(k.err, /t7 \(fix-213-dev\) it still runs after its parent ended \(hc kill t7 failed: kill refused on t7\): it holds its session, so it isn't run again/);
  assert.deepEqual(k.json().helpers.map((h) => [h.replaced, h.up, h.still_running, h.by_hand]), [["t7", false, true, null], ["t8", true, false, null]]);
  assert.equal(runs(stuck).filter((c) => c.includes("fix-213-dev")).length, 0, "t7 never started twice");
  assert.deepEqual(["t5", "t7"].map((x) => stuck.hcState().terminals.find((y) => y.address === x)?.state), [undefined, "live"]);
  onePanePerSession(stuck);
  // A helper that survives its parent but ends on its own kill: run again.
  const once = treeScene(t).s;
  const st1 = once.hcState();
  st1.surviveParent = ["t7"];
  writeFileSync(join(once.root, "hc.json"), JSON.stringify(st1));
  const o = once.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(o.code, 0, o.err);
  assert.ok(at(once.calls(), "kill", "t7") > at(once.calls(), "kill", "t5"));
  assert.ok(at(once.calls(), "rm", "t7") > at(once.calls(), "kill", "t7"));
  assert.deepEqual(o.json().helpers.map((h) => h.up), [true, true]);
  // Advance the helper's readiness clock once the first observation says it is still a shell.
  const late = treeScene(t).s;
  const st2 = late.hcState();
  st2.runAsFor = { "fix-213-dev": "shell" };
  writeFileSync(join(late.root, "hc.json"), JSON.stringify(st2));
  const observed = join(late.root, "helper-observed");
  const r = late.cli(["restart", "Genie", "--tree", "--json"], { env: {
    ...runClock(observed, 10_100, { args: ["get", "t101"], advance: true }),
    AUTOMAGIK_HERDR_RESTART_WAIT_MS: "10000",
  } });
  assert.ok(existsSync(observed));
  assert.equal(r.code, 1);
  assert.match(r.err, /t7 \(fix-213-dev\) wasn't run again: t101 didn't keep an agent in front within 10s, so it was ended\. Its conversation is kept/);
  assert.match(r.err, /# a worker: its workers-ledger row \(task fix-213\) isn't copied/);
  pastedLine(t, r.json().helpers[0].by_hand);
  assert.deepEqual(["t101", "t102", "t5"].map((x) => late.hcState().terminals.find((y) => y.address === x)?.state), [undefined, "live", undefined]);
  onePanePerSession(late);
  // hc get of t7 fails once the bot's pane starts: unknown is not gone; no second copy.
  const blind = treeScene(t).s;
  const st3 = blind.hcState();
  st3.failGetOnRun = ["t7"];
  writeFileSync(join(blind.root, "hc.json"), JSON.stringify(st3));
  const b = blind.cli(["restart", "Genie", "--tree"]);
  assert.equal(b.code, 1);
  assert.match(b.err, /t7 \(fix-213-dev\) wasn't run again: hc get t7 failed \(hc: server error reading t7\), so it may still run; with it possibly running, a second copy would share its session\./);
  assert.equal(runs(blind).filter((c) => c.includes("fix-213-dev")).length, 0);
  assert.equal(blind.hcState().terminals.some((y) => y.address === "t5"), false);
});

test("restart --tree refuses before anything starts: a gone folder, a helper hc can't read, a helper's own helpers, one session named twice", (t) => {
  const { s: gone, wt2 } = treeScene(t);
  rmSync(wt2, { recursive: true });
  const g = gone.cli(["restart", "Genie", "--tree"]);
  assert.equal(g.code, 1);
  assert.match(g.err, new RegExp(`t8's folder ${wt2} isn't there\\. Nothing was started\\.`));
  assert.equal(runCall(gone.calls()), undefined);
  const blind = treeScene(t).s;
  const st = blind.hcState();
  st.failGet = ["t8"];
  writeFileSync(join(blind.root, "hc.json"), JSON.stringify(st));
  const b = blind.cli(["restart", "Genie", "--tree"]);
  assert.equal(b.code, 1);
  assert.match(b.err, /hc get t8 failed \(hc: server error reading t8\): --tree can't check t5's helper\. Nothing was started\./);
  assert.equal(runCall(blind.calls()), undefined);
  const nest = treeScene(t).s;
  const st4 = nest.hcState();
  st4.terminals.push({ ...term("t30", { argv: ["codex"], app: "codex", parent: "t7" }), die_with_parent: true });
  writeFileSync(join(nest.root, "hc.json"), JSON.stringify(st4));
  const n = nest.cli(["restart", "Genie", "--tree"]);
  assert.equal(n.code, 1);
  assert.match(n.err, /--tree restarts t5's helpers, not theirs: t30 \(under t7\) would end with its parent and not run again\. Nothing was started\./);
  assert.equal(runCall(nest.calls()), undefined);
  const f = nest.cli(["restart", "Genie", "--tree", "--force"]);
  assert.equal(f.code, 0, f.err);
  assert.match(f.err, /--force: t30 \(under t7\) ends with its parent and isn't run again\./);
  assert.equal(nest.hcState().terminals.some((p) => p.address === "t30"), false);
  // t8 labelled with Genie's own session: two panes would run it.
  const dup = treeScene(t).s;
  const st5 = dup.hcState();
  st5.terminals.find((x) => x.address === "t8").labels["revive.session"] = SID;
  writeFileSync(join(dup.root, "hc.json"), JSON.stringify(st5));
  const d = dup.cli(["restart", "Genie", "--tree"]);
  assert.equal(d.code, 1);
  assert.match(d.err, /Genie and rev-1 would all resume one session \(\*\*\*\): one session runs in one pane\. Nothing was started\./);
  assert.equal(d.err.includes(SID), false);
  assert.equal(runCall(dup.calls()), undefined);
});

test("restart --tree: a helper bot whose attach row can't be written runs, and is named with the attach to run; exit 1", (t) => {
  const s = restartScene(t);
  const wt = join(s.root, "proj.worktrees", "dev");
  mkdirSync(wt, { recursive: true });
  const st = s.hcState();
  st.terminals.push({ ...term("t8", { bot: ID.dev, parent: "t5", cwd: wt }), die_with_parent: true, argv: ["claude"] });
  st.noCreated = ["t8"]; // its replacement (named t8 too) has no created_ms: attachMoved can't be given one
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.equal(s.cli(["whois", "--bot", ID.dev, "--json"]).json().terminal, "t8");
  const r = s.cli(["restart", "Genie", "--tree"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /t8 runs again in t101, but bot b-cccccccccc's attach row wasn't written \(hc get gave no created_ms for t101\): am attach b-cccccccccc t101\./);
  assert.equal(s.hcState().terminals.find((y) => y.address === "t101").state, "live");
});

test("restart: the pane's PATH leaves out the caller's venv, node_modules/.bin and folders under the project, and always has /usr/bin and /bin", (t) => {
  const s = captainScene(t, { agent: "codex", over: { foreground: { argv: ["codex"], cwd: "/x" }, argv: ["codex"] } });
  const bin = join(s.root, "bin");
  const path = [join(s.project, ".venv/bin"), join(s.project, "node_modules/.bin"), "/opt/tool/node_modules/.bin", "/v/env/bin", bin].join(":");
  const r = s.cli(["restart", "Captain", "--json"], { env: { PATH: path, VIRTUAL_ENV: "/v/env" } });
  assert.equal(r.code, 0, r.err);
  const run = runCall(s.calls());
  assert.equal(run[run.indexOf("--") + 2], `PATH=${KILL_GUARD_DIR}:${bin}:/usr/bin:/bin`);
});

test("restart (#955): from a pane with the hc kill shim first on PATH, the CLI still ends the old pane (the real hc), and the new pane has the shim once", (t) => {
  const s = captainScene(t, { agent: "codex", over: { foreground: { argv: ["codex"], cwd: "/x" }, argv: ["codex"] } });
  const bin = join(s.root, "bin");
  // The caller is no main bot's seat: its own `hc kill` through the shim would be refused, and a
  // restart that ended its old pane that way would stop here.
  const path = `${KILL_GUARD_DIR}:${bin}:${dirname(process.execPath)}:/usr/bin:/bin`;
  const r = s.cli(["restart", "Captain", "--json"], { env: { PATH: path } });
  assert.equal(r.code, 0, r.err);
  assert.ok(s.calls().some((call) => call[0] === "kill" && call[1] === "t6"), "the old pane was ended through the real hc");
  const run = runCall(s.calls());
  const word = run[run.indexOf("--") + 2];
  assert.ok(word.startsWith(`PATH=${KILL_GUARD_DIR}:`), word);
  assert.equal(word.split(":").filter((dir) => dir.endsWith("/hc-kill")).length, 1, "the shim's folder is on the new pane's PATH once");
});

test("attach by a pane's name writes hc's terminal id, so whois by id finds it (#261 review)", (t) => {
  const s = scene(t);
  s.seed(team());
  const st = JSON.parse(readFileSync(join(s.root, "hc.json"), "utf8"));
  st.terminals = [{ ...term("t4", { cwd: s.project }), name: "mypane" }];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["attach", "Genie", "mypane", "--json"]);
  assert.equal(r.code, 0, r.err);
  const w = s.cli(["whois", "t4", "--json"]);
  assert.equal(w.json().bot, ID.main);
  assert.equal(w.json().terminal, "t4");
});

test("restart --cwd: a folder of the same Claude slug resumes the session by id there; another slug is refused unless --fresh; helpers keep their folders", (t) => {
  const s = restartScene(t);
  const from = join(s.root, "repos", "automagik-herdr"), to = join(s.root, "repos", "automagik", "herdr"), other = join(s.root, "elsewhere");
  for (const d of [from, to, other]) mkdirSync(d, { recursive: true });
  const st = s.hcState();
  const t5 = st.terminals.find((x) => x.address === "t5");
  t5.cwd = from;
  t5.foreground.cwd = from;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  // automagik-herdr and automagik/herdr: one slug, so Claude finds the session in the new folder.
  const r = s.cli(["restart", "Genie", "--cwd", to, "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = runCall(s.calls());
  assert.equal(run[run.indexOf("--cwd") + 1], to);
  assert.deepEqual(plain(agentWords(run)), ["claude", "--permission-mode", "auto", "--resume", SID]);
  assert.deepEqual([r.json().mode, r.json().session, r.json().replaced], ["resume", "***", "t5"]);
  // Another slug: refused, nothing started or ended; --fresh starts a new conversation there.
  const s2 = restartScene(t);
  const st2 = s2.hcState();
  Object.assign(st2.terminals.find((x) => x.address === "t5"), { cwd: from, foreground: { ...st2.terminals[0].foreground, cwd: from } });
  writeFileSync(join(s2.root, "hc.json"), JSON.stringify(st2));
  const refused = s2.cli(["restart", "Genie", "--cwd", other]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, new RegExp(`Claude keeps Genie's conversation under its folder's slug, .*automagik-herdr \\(.*\\); .*elsewhere is .*-elsewhere, `
    + `so a resume there would find nothing\\. Nothing was started\\. Restart with --fresh`));
  assert.equal(runCall(s2.calls()), undefined);
  assert.equal(at(s2.calls(), "kill"), -1);
  const fresh = s2.cli(["restart", "Genie", "--cwd", other, "--fresh", "--json"]);
  assert.equal(fresh.code, 0, fresh.err);
  const run2 = runCall(s2.calls());
  assert.equal(run2[run2.indexOf("--cwd") + 1], other);
  assert.deepEqual([freshClaude(plain(agentWords(run2))), fresh.json().mode], [["claude", "--permission-mode", "auto"], "fresh"]);
  // Not a folder: a usage mistake.
  assert.equal(s2.cli(["restart", "Genie", "--cwd", join(s2.root, "nope")]).code, 2);
  // --tree --cwd: the bot moves, its helpers run again in their own folders.
  const { s: tr, wt1, wt2 } = treeScene(t);
  const moved = join(tr.root, "moved");
  mkdirSync(moved);
  const tree = tr.cli(["restart", "Genie", "--tree", "--cwd", moved, "--fresh", "--json"]);
  assert.equal(tree.code, 0, tree.err);
  const [bot, w, v] = runs(tr);
  assert.deepEqual([bot, w, v].map((c) => c[c.indexOf("--cwd") + 1]), [moved, wt1, wt2]);
  onePanePerSession(tr);
});

test("restart --cwd: a non-Claude resume into another folder is said; --cwd with --machine is refused; a Claude bot's briefing hook goes into DIR", (t) => {
  const from = "/never/used";
  const s = captainScene(t, { agent: "codex", over: { foreground: { argv: ["codex"], cwd: from }, argv: ["codex"], cwd: from } });
  const a = join(s.root, "a"), b = join(s.root, "b");
  mkdirSync(a);
  mkdirSync(b);
  const st = s.hcState();
  Object.assign(st.terminals.find((x) => x.address === "t6"), { cwd: a, foreground: { argv: ["codex"], cwd: a } });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["restart", "Captain", "--cwd", b, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`t100 runs in ${b}, not ${a}: codex finds its last conversation by folder, so it may not find it there\\.`));
  const run = runCall(s.calls());
  assert.deepEqual([run[run.indexOf("--cwd") + 1], ...codexWords(plain(agentWords(run)))], [b, "codex", ...CODEX_MODE, "resume", "--last"]);
  // --machine: refused before anything is read or started, whatever DIR is.
  const m = s.cli(["restart", "Captain", "--machine", "box", "--cwd", b]);
  assert.equal(m.code, 2);
  assert.match(m.err, /--cwd is a folder on this computer; a restart on a linked machine keeps the old pane's\./);
  assert.equal(runs(s).length, 1, "nothing more started");
  // Claude: the briefing hook is written into DIR, as the help says.
  const c = restartScene(t);
  const dir = join(c.root, "moved");
  mkdirSync(dir);
  const moved = c.cli(["restart", "Genie", "--cwd", dir, "--fresh"]);
  assert.equal(moved.code, 0, moved.err);
  const hook = JSON.parse(readFileSync(join(dir, ".claude/settings.local.json"), "utf8"));
  assert.match(hook.hooks.UserPromptSubmit[0].hooks[0].command, /briefing\.mjs/);
});

// ---- the briefing in each agent's command: once, right after the executable ----

/** A scene whose main bot runs `agent` (a stand-in executable on PATH), started once. */
function agentScene(t, agent, { config = null } = {}) {
  const s = scene(t);
  exe(join(s.root, "bin", agent), "#!/bin/sh\nexit 0\n");
  if (config) { mkdirSync(join(s.home, dirname(config.path)), { recursive: true }); writeFileSync(join(s.home, config.path), config.text); }
  const file = team();
  file.bots[0].agent = agent;
  s.seed(file);
  return s;
}

const briefingWords = (words) => words.map((w, i) => [w, i]).filter(([w]) => w.includes("<herdr-bot>"));

test("worker scope: start and brief agree for git, worktree, opted-out and non-git projects", (t) => {
  for (const mode of ["git", "worktree", "opt-out", "non-git"]) {
    const s = scene(t, { isGit: mode !== "non-git" });
    const file = team();
    if (mode === "opt-out") file.bots[0].code = false;
    s.seed(file);
    let cwd = s.project;
    if (mode === "worktree") {
      cwd = join(s.root, "tree");
      git(s.project, "worktree", "add", "-q", "-b", "tree", cwd);
    }
    const full = s.cli(["brief", "Genie", "--json"], { cwd });
    assert.equal(full.code, 0, full.err);
    const started = s.cli(["start", "Genie", "--json"], { cwd });
    assert.equal(started.code, 0, started.err);
    const words = agentWords(runCall(s.calls()));
    const path = words[words.indexOf("--append-system-prompt-file") + 1];
    const launch = readFileSync(path, "utf8");
    const expected = mode === "git" || mode === "worktree";
    for (const text of [full.json().briefing, launch]) {
      assert.equal(text.includes(WORKER_LINE), expected, mode);
      if (!expected) assert.doesNotMatch(text, /\bam workers?\b/);
    }
  }
});

test("code setting: create, edit, unrelated edits and invalid input preserve the stored choice, and ls, show and help print it", (t) => {
  const s = scene(t);
  s.seed(team());
  assert.match(s.cli(["--help"]).out, /edit <bot> \[the create options\] \[--code true\|false\]/);
  const made = s.cli(["create", "--name", "Writer", "--agent", "claude", "--code", "false"]);
  assert.equal(made.code, 0, made.err);
  const writer = () => s.bots().bots.find((b) => b.name === "Writer");
  assert.equal(writer().code, false);
  assert.equal(s.cli(["ls", "--json"]).json().projects[0].bots.find((b) => b.name === "Writer").code, false);
  assert.match(s.cli(["ls"]).out, /Writer {2}→ Genie {2}code false {2}claude/);
  assert.equal(s.cli(["show", "Writer", "--json"]).json().code, false);
  assert.match(s.cli(["show", "Writer"]).out, /code {9}false/);
  const role = s.cli(["edit", "Writer", "--role", "Writes prose"]);
  assert.equal(role.code, 0, role.err);
  assert.equal(writer().code, false);
  const before = readFileSync(s.botsPath, "utf8");
  for (const value of ["off", "0", "", "False"]) {
    const invalid = s.cli(["edit", "Writer", "--code", value]);
    assert.equal(invalid.code, 2, invalid.err);
    assert.match(invalid.err, /--code is true or false/);
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  }
  const enabled = s.cli(["edit", "Writer", "--code", "true"]);
  assert.equal(enabled.code, 0, enabled.err);
  assert.equal(writer().code, true);
  assert.equal(s.cli(["ls", "--json"]).json().projects[0].bots.find((b) => b.name === "Writer").code, true);
  const listed = s.cli(["ls"]).out;
  assert.match(listed, /Writer {2}→ Genie {2}claude/);
  assert.doesNotMatch(listed, /code true/);
  assert.equal(s.cli(["show", "Writer", "--json"]).json().code, true);
  assert.match(s.cli(["show", "Writer"]).out, /code {9}true/);
  assert.ok(s.cli(["brief", "Writer", "--json"]).json().briefing.includes(WORKER_LINE));
});

test("start: omp, pi and grok get the briefing once, as the word or value right after their executable", (t) => {
  for (const [agent, flag] of [["omp", null], ["pi", "--append-system-prompt"], ["grok", "--rules"]]) {
    const s = agentScene(t, agent);
    const r = s.cli(["start", "Genie", "--json"]);
    assert.equal(r.code, 0, r.err);
    const words = agentWords(runCall(s.calls()));
    assert.equal(words[0], agent);
    const found = briefingWords(words);
    assert.equal(found.length, 1, `${agent}: one copy`);
    if (flag) assert.deepEqual([words[1], found[0][1]], [flag, 2], `${agent}: ${flag} <text> first`);
    else assert.deepEqual([found[0][1], found[0][0].startsWith("--append-system-prompt=<herdr-bot>\n")], [1, true]);
    assert.match(found[0][0], /You are Genie, this project's main bot/);
  }
});

test("restart: an omp bot's pane command is not reused: one briefing, the new one, the source's words and a line naming the dropped flag (#597)", (t) => {
  const s = agentScene(t, "omp");
  assert.equal(s.cli(["start", "Genie", "--json"]).code, 0);
  const first = agentWords(runCall(s.calls()));
  const st = s.hcState();
  const pane = st.terminals.find((x) => x.labels?.bot === ID.main);
  pane.argv = ["/usr/bin/env", "PATH=/bin", "omp", "--thinking=high", ...first.slice(1)];
  pane.foreground = { argv: ["omp", "--thinking=high", ...first.slice(1)], cwd: s.project };
  pane.status = { app: "omp", state: "idle" };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const file = s.bots();
  file.bots[0].instructions = "Edited.";
  s.seed(file);
  const r = s.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  const words = agentWords(s.calls().filter((c) => c[0] === "run").at(-1));
  const found = briefingWords(words);
  assert.equal(found.length, 1, "never twice");
  assert.equal(found[0][1], 1, "right after the executable");
  assert.match(found[0][0], /Edited\./, "the new text, not the old");
  assert.equal(words.includes("--thinking=high"), false, "the pane's old flag isn't carried over");
  assert.ok(words.includes("--continue"), "the source's own resume words");
  assert.match(r.err, /Genie: its pane's command differs from its source now \(drops --thinking=\*\*\*\)/);
});

test("start: hermes gets the briefing in its environment, unless its config sets its own prompt (then a warning)", (t) => {
  const plainStart = agentScene(t, "hermes");
  const r = plainStart.cli(["start", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = runCall(plainStart.calls());
  const { prefix, env, words } = agentParts(run);
  assert.deepEqual(prefix, ["/usr/bin/env"]);
  assert.match(env[0], /^PATH=/);
  assert.equal(env.length, 3, `PATH, the app home and the briefing: no env word lost or leaked: ${env.join(" ")}`);
  assert.equal(env[1], `HERDR_APP_HOME=${plainStart.app}`, "the CLI's app home beside the briefing's env (#650)");
  assert.match(env[2], /^HERMES_EPHEMERAL_SYSTEM_PROMPT=<herdr-bot>\n/);
  assert.equal(words[0], "hermes");
  for (const text of ["agent:\n  system_prompt: Be terse.\n", "display:\n  personality: pirate\n"]) {
    const own = agentScene(t, "hermes", { config: { path: ".hermes/config.yaml", text } });
    const o = own.cli(["start", "Genie", "--json"]);
    assert.equal(o.code, 0, o.err);
    assert.ok(!agentParts(runCall(own.calls())).env.some((x) => x.startsWith("HERMES_EPHEMERAL_SYSTEM_PROMPT=")), text);
    assert.match(o.json().warnings.join("\n"), /hermes' config\.yaml sets a personality or agent\.system_prompt/);
  }
});

// #230: a project's formatter may use tabs (Biome's default) or four spaces. Every write keeps
// the indentation the file has; a new file is two spaces, as before.
const indented = (file, indent) => `${JSON.stringify(file, null, indent)}\n`;

const seedAs = (s, file, indent) => { mkdirSync(dirname(s.botsPath), { recursive: true }); writeFileSync(s.botsPath, indented(file, indent)); };

test("create, edit, rm and category keep bots.json's indentation (#230): tabs and four spaces stay", (t) => {
  for (const indent of ["\t", "    "]) {
    const s = scene(t);
    seedAs(s, team(), indent);
    const steps = [
      ["create", "--name", "Scout", "--agent", "claude"],
      ["edit", "Dev", "--role", "builds"],
      ["rm", "Scout"],
      ["category", "add", "--title", "Quality"],
      ["category", "edit", "quality", "--sub", "tests"],
      ["category", "order", "quality", "eng"],
      ["category", "rm", "quality"],
    ];
    for (const args of steps) {
      const r = s.cli(args);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}`);
      const text = readFileSync(s.botsPath, "utf8");
      assert.equal(text, indented(JSON.parse(text), indent), `${args.join(" ")} kept ${JSON.stringify(indent)}`);
    }
  }
});

test("a new bots.json is two spaces (#230); one from a worktree copies the main checkout's indentation", (t) => {
  const s = scene(t);
  const made = s.cli(["create", "--name", "Genie", "--agent", "claude"]);
  assert.equal(made.code, 0, made.err);
  const text = readFileSync(s.botsPath, "utf8");
  assert.equal(text, indented(JSON.parse(text), 2));
  const tabs = scene(t);
  const wt = join(tabs.root, "wt");
  git(tabs.project, "worktree", "add", "-q", wt);
  seedAs(tabs, team(), "\t"); // the main checkout's file, not committed: the worktree has none
  const e = tabs.cli(["edit", "Dev", "--role", "scouting"], { cwd: wt });
  assert.equal(e.code, 0, e.err);
  const wtText = readFileSync(join(wt, ".herdr/bots.json"), "utf8");
  assert.equal(JSON.parse(wtText).bots.find((b) => b.name === "Dev").role, "scouting");
  assert.equal(wtText, indented(JSON.parse(wtText), "\t"));
});

test("restart --save keeps bots.json's tabs (#230)", (t) => {
  const s = restartScene(t);
  seedAs(s, team(), "\t");
  const r = s.cli(["restart", "Genie", "--agent", "codex", "--save", "--force"]);
  assert.equal(r.code, 0, r.err);
  const text = readFileSync(s.botsPath, "utf8");
  assert.equal(JSON.parse(text).bots[0].agent, "codex");
  assert.equal(text, indented(JSON.parse(text), "\t"));
});

// ---- Remote Control: the old pane hands its session over before it is ended ----

const RC_ACTIVE = "  /remote-control is active · Continue here, on your phone, or at https://claude.ai/code/session_x\n❯ ";
const RC_RELEASED = `${RC_ACTIVE}\n∷ Remote Control disconnected — another connection took over this session — this device is standing down (code 4090)\n❯ `;

/** restartScene with Genie on Remote Control and its old pane running it (`screen`: t5's). */
function remoteScene(t, screen, { remote = true } = {}) {
  const s = restartScene(t, { paneArgv: ["claude", "--remote-control", "Genie", "--resume", SID] });
  const f = team();
  if (remote) f.bots[0].remoteControl = true;
  s.seed(f);
  const st = s.hcState();
  st.terminals.find((x) => x.address === "t5").screen = screen;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  return s;
}

test("remote control: a restart that resumes the session waits for the old pane to stand down, then ends it", (t) => {
  const s = remoteScene(t, RC_ACTIVE);
  // The old pane says it stood down only at its second look after the new pane is up.
  const before = s.calls().length;
  const st = s.hcState();
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...st, onRead: { terminal: "t5", nth: 3, screen: RC_RELEASED } }));
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /didn't show it handed/);
  const calls = s.calls().slice(before);
  const words = plain(agentWords(runCall(calls)));
  assert.equal(words[words.indexOf("--remote-control") + 1], "Genie", words.join(" "));
  const ran = at(calls, "run"), killed = at(calls, "kill", "t5");
  const looks = calls.slice(ran, killed).filter((c) => c[0] === "read" && c[1] === "t5").length;
  assert.ok(ran >= 0 && ran < killed, JSON.stringify(calls));
  assert.ok(looks >= 2, `t5 was read until it stood down, before the kill: ${JSON.stringify(calls)}`);
});

test("remote control: an old pane that never says it stood down is ended after the wait, with the way back", (t) => {
  const s = remoteScene(t, RC_ACTIVE);
  const r = s.cli(["restart", "Genie"], { env: { AUTOMAGIK_HERDR_RC_HANDOVER_WAIT_MS: "200" } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /t5 didn't show it handed Genie's Remote Control to t100 within 0s, so it is ended anyway\. If t100 says Remote Control disconnected \(code 4090\), run \/remote-control there\./);
  const calls = s.calls();
  assert.ok(at(calls, "kill", "t5") > at(calls, "run"), JSON.stringify(calls));
});

test("remote control: no wait when the new pane doesn't take the session over", (t) => {
  // A fresh conversation is another Remote Control session, and a bot with it off takes none.
  for (const [args, remote] of [[["restart", "Genie", "--fresh"], true], [["restart", "Genie"], false]]) {
    const s = remoteScene(t, RC_ACTIVE, { remote });
    const r = s.cli(args, { env: { AUTOMAGIK_HERDR_RC_HANDOVER_WAIT_MS: "200" } });
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.err, /didn't show it handed/, args.join(" "));
  }
});
