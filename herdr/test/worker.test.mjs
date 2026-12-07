import { runClock } from "./hc-run-clock.mjs";
import { startFakeCore as startStatusCore } from "./fake-core.mjs";
// `automagik-herdr worker` (bot workers): a bot starts one worker per task, an hc child of its
// pane, in the task's worktree. Run as a program against scratch git projects under $TMPDIR,
// with the fake `hc` first on PATH (test/fake-hc.mjs). The real hc is never run.
import net from "node:net";
import { test } from "node:test";
import { once } from "node:events";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createHash, randomUUID } from "node:crypto";

import { MAX_INSTRUCTIONS, applyBotEdit, checkBots, parseBots, swapProblem } from "../mods/am-sidebar/model.js";
import { AGENTS, AGY_FIXED_DENY, AGY_SHELL_READ, CLAUDE_PERSON_SETTINGS, agySettingsDir, agySettingsFile, effortArgs, promptArgs } from "../mods/am-sidebar/models.js";
import { ENV, GUARD_DIR, WORKER_OF_LABEL, stableGuardDir, stableHelper, stableRunner, baseCandidates, hcProxyEnabled, branchNamesTask, branchSlug, parseWorktrees, readLedger, reapCandidates, runsTemplate, workLeft, sessionChange, startRow, swapArm, swapByte, templateAgent,
  KILL_GUARD_DIR, workerArgs, workerBranch, workerPlan, workerRole, workerTaskId, writesWorktree,
  PR_ASK_MAX_MS, PR_ASK_MIN_MS, PR_QUIET_EVERY_MS, PR_QUIET_FIRST_MS, PR_QUIET_WATCH_MS, PR_STATES, PR_WATCH_MS, endRow, finishedEnds, prAskDue, prBranchKey,
  prBranches, prChecksPath, prChecksText, prLikely, prRow, prRowsFor, prTime, prWatch, readPrChecks } from "../mods/am-sidebar/workers.js";
import { approveProject, recordFileOf } from "../mods/am-sidebar/approved.js";
import { stableRunnerText } from "../mods/am-sidebar/dshTui.mjs";
import { loginFixture, loginPointerFixture, privateFixtureHome } from "./login-fixture.mjs";
import { POINTER_VAR, REQUIRED_VAR } from "../mods/am-sidebar/loginRecord.js";
import { startProxy } from "../mods/am-sidebar/hcProxy.mjs";
import { OWNER_QUESTION_LABEL } from "../mods/am-sidebar/hcGuard.mjs";
import { NEEDS_OWNER_LABEL } from "../mods/am-sidebar/tidy.js";
import { OWNER_QUESTION_LINE } from "../mods/am-sidebar/briefingText.mjs";
import { inProcessCommand } from "./in-process-command.mjs";
import { startFakeCore } from "./fake-hc-core.mjs";
import { fixturePaneEdit } from "./fixture-pane-edit.mjs";
import { readJsonLines } from "./log-lines.mjs";
import { chosenHomeWords } from "../mods/am-sidebar/agentHome.js";
import { envWords } from "../mods/am-sidebar/logins.js";
import { main, workerCallerProven } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { assertScratchProject, scratchProject, scratchRoot, shortSocketDir }
  from "./scratch-project.mjs";
const createHashOf = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

const CLI = new URL("../mods/am-sidebar/bin/automagik-herdr.mjs", import.meta.url).pathname;
const FAKE_REPORT_PS = new URL("./worker-report-processes.mjs", import.meta.url).href;
const FAKE_HC = new URL("./fake-hc.mjs", import.meta.url).pathname;
const FAKE_APP = new URL("./fake-herdr-app.mjs", import.meta.url).pathname;
const ID = { main: "b-aaaaaaaaaa", cap: "b-bbbbbbbbbb", dev: "b-cccccccccc", stray: "b-zzzzzzzzzz" };
// Bot login generations as ACP writes them (#1527): v4 UUIDs, one per vendor generation.
const GEN = {
  claude1: "11111111-1111-4111-8111-111111111111",
  codex1: "22222222-2222-4222-8222-222222222222",
  codex2: "44444444-4444-4444-8444-444444444444",
};

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const gitBin = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const exe = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); };
/**
 * The attach ledger a test writes by hand is the owner's alone, as attach writes it: set here, not
 * left to the umask, or a umask-002 host makes it 0664 and the worker refuses it (#578).
 */
const LEDGER_MODE = 0o600;
const bot = (id, kind, extra = {}) => ({ id, name: `Bot ${id.slice(2, 4)}`, kind, look: { character: "star", colour: "blue" }, role: "r", instructions: "i", agent: "claude", ...extra });
const team = (extra = {}) => ({
  version: 1,
  categories: [],
  bots: [
    bot(ID.main, "main", { name: "Genie" }),
    bot(ID.cap, "member", { name: "Captain", agent: "codex", worker: { model: "gpt-5.5", effort: "high" } }),
    bot(ID.dev, "member", { name: "Dev", worker: { agent: "codex", model: "gpt-5.5", effort: "medium" } }),
  ],
  ...extra,
});
const term = (address, { bot: b, cwd }) => ({ address, name: address, cwd, state: "live", parent: null, created_ms: 1,
  labels: b ? { bot: b } : {}, foreground: { argv: ["claude"], cwd, pid: 4000 }, status: { app: "claude-code", state: "idle" } });

/**
 * ACP's generation record for a scratch scene (#1527): `generation.json` beside a pointer, with
 * both vendors' generations and one sequence. The launch's pointer only needs its folder.
 */
function generationRecord(root, { sequence, claude = null, codex = null }) {
  // ACP's own layout (#1509's reader checks it): each vendor's pointer, its private 0700 config
  // folder under homes/<vendor>/<generation>, and the record written last.
  const current = join(root, "acp", "cli-homes", "current");
  mkdirSync(current, { recursive: true });
  const home = (vendor, generation) => join(root, "acp", "cli-homes", "homes", vendor, generation, `.${vendor}`);
  for (const [vendor, generation] of [["claude", claude], ["codex", codex]]) {
    if (!generation) continue;
    mkdirSync(home(vendor, generation), { recursive: true, mode: 0o700 });
    privateFixtureHome(home(vendor, generation));
    writeFileSync(join(current, vendor), generation);
  }
  const pointer = join(current, "claude");
  const record = join(current, "generation.json");
  writeFileSync(record, JSON.stringify({ version: 1, sequence,
    claude: claude ? { generation: claude, configDir: home("claude", claude) } : null,
    codex: codex ? { generation: codex, home: home("codex", codex) } : null,
    updatedAt: "2026-11-19T00:00:00.000Z" }));
  return { pointer, record };
}

/** A scratch world: a git project on main with its bots, a fake hc whose t1..t3 are panes in it. */
function scene(t, { file = team(), branch = "main", briefing = true, templates = TEMPLATES } = {}) {
  const root = scratchRoot(t, "hb-worker-");
  const project = scratchProject(root, "proj", { branch, commit: true, bots: file });
  const bin = join(root, "bin");
  mkdirSync(bin);
  exe(join(bin, "hc"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  for (const a of ["claude", "codex", "agy"]) exe(join(bin, a), "#!/bin/sh\nexit 0\n");
  // A fake gh (#567's cleanup asks it for a branch's pull requests): gh.json is its answer, else it
  // fails. gh-hook.sh, when there, runs first (something landing between the cleanup's check and its remove).
  exe(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(root, "gh.log")}"\n`
    + `if [ -f "${join(root, "gh-hook.sh")}" ]; then sh "${join(root, "gh-hook.sh")}"; fi\n`
    + `if [ -f "${join(root, "gh.json")}" ]; then cat "${join(root, "gh.json")}"; exit 0; fi\necho "fake gh: no answer" >&2\nexit 1\n`);
  // The same for glab (#1278): a GitLab-hosted project's merge requests are asked there, never
  // of gh. glab.json is its answer; glab.log what it was asked.
  exe(join(bin, "glab"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(root, "glab.log")}"\n`
    + `if [ -f "${join(root, "glab.json")}" ]; then cat "${join(root, "glab.json")}"; exit 0; fi\necho "fake glab: no answer" >&2\nexit 1\n`);
  const home = join(root, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".config/herdr-app"), { recursive: true });
  const app = join(root, "app");
  mkdirSync(join(app, "mods/am-sidebar"), { recursive: true });
  if (briefing) writeFileSync(join(app, "mods/am-sidebar/briefing.mjs"), "// stand-in\n");
  const statePath = join(root, "hc.json");
  const logPath = join(root, "hc.log");
  const caller = { ...term("t1", { bot: ID.dev, cwd: project }), argv: ["/usr/bin/env", `HERDR_APP_HOME=${app}`, "claude"] };
  const terminals = [caller, term("t2", { cwd: project }), term("t3", { bot: ID.stray, cwd: project }),
    term("t4", { bot: ID.cap, cwd: project })];
  writeFileSync(statePath, JSON.stringify({ terminals, next: 100, templates }));
  writeFileSync(logPath, "");
  // No Herdr window: a fake herdr-app first on PATH (start asks it), so the real one is never reached.
  exe(join(bin, "herdr-app"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_APP}" "$@"\n`);
  const appState = join(root, "herdr-app.json"), appLog = join(root, "herdr-app.log");
  writeFileSync(appState, JSON.stringify({ down: true }));
  writeFileSync(appLog, "");
  const env = { ...process.env, XDG_DATA_HOME: join(root, "data"), PATH: `${bin}:${process.env.PATH}`, HOME: home, HERDR_APP_HOME: app, HC_FAKE_STATE: statePath, HC_FAKE_LOG: logPath,
    HERDR_APP_FAKE_STATE: appState, HERDR_APP_FAKE_LOG: appLog, AUTOMAGIK_HERDR_TAB_WAIT_MS: "300", GIT_CEILING_DIRECTORIES: root };
  // The dsh-tui install's stable copies a sandboxed worker's PATH names (guard and kill shim).
  const stable = join(env.XDG_DATA_HOME, "automagik-herdr", "dsh-sandbox");
  for (const [dir, from] of [["guard", GUARD_DIR], ["hc-kill", KILL_GUARD_DIR]]) {
    mkdirSync(join(stable, dir), { recursive: true });
    copyFileSync(join(from, "hc"), join(stable, dir, "hc"));
    chmodSync(join(stable, dir, "hc"), 0o755);
  }
  const core = startStatusCore(t, { ...env, AUTOMAGIK_HERDR_TEST_ROOTS: root });
  Object.assign(env, { ...core.env });
  Object.assign(env, { HC_SESSION: "" });
  // Worker transport discovery must never inherit a host socket into a fixture scene.
  env.HC_SOCKET = core.env.AUTOMAGIK_HERDR_CORE_SOCKET;
  env.HC_TERMINAL_SOCKET = env.HC_SOCKET;
  delete env.HC_TERMINAL_ID;
  // #1420: a Codex worker reads $CODEX_HOME/config.toml; the scene's is under its own HOME, never the host's.
  delete env.CODEX_HOME;
  // #1532: a generation pointer from the host must never leak into a scratch launch.
  delete env.AUTOMAGIK_BOT_CLI_POINTER;
  delete env.AUTOMAGIK_HOME;
  delete env.AUTOMAGIK_BOTS_HOME;
  // Every CLI call, including worker/reap, stays in this scratch world (#1135).
  const preflight = (extra = {}, cwd = project) => {
    const effective = { ...env, ...extra };
    assertScratchProject(project, { ceiling: root, env: effective });
    assert.equal(effective.HOME, home);
    assert.equal(effective.HC_FAKE_STATE, statePath);
    assert.ok(realpathSync(cwd).startsWith(`${root}/`) || realpathSync(cwd) === root);
    assert.ok(realpathSync(effective.HERDR_APP_HOME).startsWith(`${root}/`));
    const executable = (path) => {
      try { return statSync(path).isFile() && (statSync(path).mode & 0o111) !== 0; }
      catch { return false; }
    };
    const paths = effective.PATH.split(":");
    const firstHc = paths.map((dir) => join(dir, "hc")).find(executable);
    // Some existing guard tests intentionally prepend this checkout's guard, which
    // delegates through the remaining PATH. Its next hc must still be this fake.
    if (extra.PATH && firstHc === join(GUARD_DIR, "hc")) {
      assert.equal(paths.filter((dir) => dir !== GUARD_DIR)
        .map((dir) => join(dir, "hc")).find(executable), join(bin, "hc"));
    } else assert.equal(firstHc, join(bin, "hc"));
    assert.ok(readFileSync(join(bin, "hc"), "utf8").includes(FAKE_HC));
    assert.ok(CLI.endsWith("/herdr/mods/am-sidebar/bin/automagik-herdr.mjs"));
  };
  const cli = (args, { from = "t1", cwd = project, env: extra = {}, coreEnv = extra } = {}) => {
    core.control({ ...env, ...coreEnv });
    preflight(extra, cwd);
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: { ...env, ...extra, ...(from ? { HC_TERMINAL_ID: from } : {}) }, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };
  const dispatch = async (args, { from = "t1", cwd = project, env: extra = {}, coreEnv = extra } = {}) => {
    core.control({ ...env, ...coreEnv });
    preflight(extra, cwd);
    const { code, stdout: out, stderr: err } = await inProcessCommand(() => main(args),
      { cwd, env: { ...env, ...extra, ...(from ? { HC_TERMINAL_ID: from } : {}) } });
    return { code, out, err, json: () => JSON.parse(out) };
  };
  const cliAsync = (args, { from = "t1", env: extra = {} } = {}) => new Promise((resolve) => {
    core.control({ ...env, ...extra });
    preflight(extra);
    execFile(process.execPath, [CLI, ...args], { cwd: project, env: { ...env, ...extra, HC_TERMINAL_ID: from }, encoding: "utf8" },
      (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
  });
  /** The CLI as a child process, its stderr readable as it comes. */
  const spawnCli = (args, { from = "t1", env: extra = {} } = {}) => {
    core.control({ ...env, ...extra });
    preflight(extra);
    return spawn(process.execPath, [CLI, ...args],
      { cwd: project, env: { ...env, ...extra, HC_TERMINAL_ID: from },
        stdio: ["ignore", "pipe", "pipe"] });
  };
  const calls = () => readJsonLines(logPath);
  const runs = () => calls().filter((c) => c[0] === "run");
  const setWindow = (w) => writeFileSync(appState, JSON.stringify(w));
  const windowNow = () => JSON.parse(readFileSync(appState, "utf8"));
  const appDos = () => readJsonLines(appLog).filter((c) => c[0] === "do")
    .map((c) => [c[1], JSON.parse(c[2])]);
  const hcState = () => JSON.parse(readFileSync(statePath, "utf8"));
  const ledger = () => { const p = join(app, "automagik-herdr/workers.jsonl"); return existsSync(p) ? readLedger(readFileSync(p, "utf8")) : []; };
  const bots = () => JSON.parse(readFileSync(join(project, ".herdr/bots.json"), "utf8"));
  /** Finishes a terminal `ago` ms ago (hc's finished_ms; #567's cleanup waits 15 min after it). */
  const finish = (address, ago = 16 * 60_000) => {
    const st = hcState();
    Object.assign(st.terminals.find((x) => x.address === address), { state: "finished", finished_ms: Date.now() - ago });
    writeFileSync(statePath, JSON.stringify(st));
  };
  const approve = () => approveProject({ project, env, approvedBy: "tester" });
  return { root, project, app, approve, env, path: env.PATH, cli, dispatch, cliAsync, spawnCli, calls, runs, hcState, ledger, bots, finish, setWindow, windowNow, appDos };
}
/** hc's templates in the scenes: one Codex seat with its own provider, one hc can't place. */
const TEMPLATES = [
  { name: "dev-sol", command: 'env PATH="$HOME/.bun/bin:$PATH" codex -c model_provider=proxy -m gpt-6.1-sol -c model_reasoning_effort=high' },
  { name: "opus-rev", command: "claude --dangerously-skip-permissions --model claude-opus-5-5" },
  { name: "mystery", command: "./run-something.sh" },
];
/** What `hc run` runs after `--`, as raw words. */
const runArgv = (args) => withoutDone(args.slice(args.indexOf("--") + 1));
/** A template run: no `--`; the template and the task follow the last option (`--parent P`). */
const templateArgv = (args) => {
  assert.equal(args.includes("--"), false, `hc's template form has no --: ${JSON.stringify(args)}`);
  return withoutDone(args.slice(args.indexOf("--parent") + 2));
};
/**
 * The agent's argv: after `--`, past the `env PATH=…` every agent worker starts with, and a Claude
 * worker's `-u CLAUDE_CONFIG_DIR` before it (the default login, #453; any other agent has none).
 */
/**
 * A new Claude worker's words with the `--session-id <uuid>` RFC 0021 adds checked and taken out
 * (exactly one, a UUID, before the task); any other worker's as they are.
 */
const freshClaude = (words) => {
  const i = words.indexOf("--session-id");
  if (i < 0) return words;
  assert.match(words[i + 1] ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(words.lastIndexOf("--session-id"), i, "one --session-id");
  return [...words.slice(0, i), ...words.slice(i + 2)];
};
// #1558: a Claude launch's person-feature settings are pinned by person-features.test.mjs; the
// worker tests compare the rest of the launch.
const withoutPerson = (words) => {
  const i = words.indexOf("--settings");
  return i < 0 || words[i + 1] !== CLAUDE_PERSON_SETTINGS ? words : [...words.slice(0, i), ...words.slice(i + 2)];
};
const DONE_LINE = "Before you report done: commit or discard every change you made and leave the worktree "
  + "clean (`git status --porcelain` prints nothing).\n"
  + "Write your final report to a .md file in the system temp folder, then run "
  + "`am worker done --report <file>`.\n"
  + "If you cannot finish, write what is blocking you and run "
  + "`am worker done --report <file> --state blocked`.";
// #2057: the needs-owner rule every non-Hermes worker task carries before the done line,
// written out (never imported), so a wording change shows here.
const OWNER_LINE = "Waiting on the person: when you end your turn because only the person can unblock you (a "
  + "question or a choice, not a permission prompt), ask it in your reply and also mark your own "
  + "pane so the Herdr sidebar shows a Question, with a short paraphrase in single quotes and no "
  + "apostrophe, e.g. `hc label \"$HC_TERMINAL_ID\" 'automagik-herdr.needs-owner=Which release should "
  + "ship?'`. For each new question, set it again with the new paraphrase. Clear it with `hc label "
  + "\"$HC_TERMINAL_ID\" automagik-herdr.needs-owner=` as soon as you work again or the question is "
  + "withdrawn. A question your lead bot can answer: ask it in your reply, without the label. If "
  + "HC_TERMINAL_ID is unset or hc refuses, just ask in your reply.";
const TAIL = `${OWNER_LINE}\n\n${DONE_LINE}`;
const withoutDone = (words) => words.map((w) => typeof w === "string" && w.endsWith(`\n\n${TAIL}`)
  ? w.slice(0, -(TAIL.length + 2)) : w);
const after = (args) => {
  const argv = runArgv(args);
  assert.equal(argv[0], "/usr/bin/env", `an agent worker runs under /usr/bin/env PATH=…: ${JSON.stringify(argv)}`);
  const at = argv[1] === "-u" ? 3 : 1;
  if (at === 3) assert.equal(argv[2], "CLAUDE_CONFIG_DIR");
  assert.match(argv[at], /^PATH=/);
  const rest = argv.slice(at + 1);
  assert.equal(at === 3, rest[0] === "claude", `only a Claude worker gets the login words: ${JSON.stringify(argv)}`);
  return withoutPerson(rest);
};
/** A reader launch (#1509): /usr/bin/env, its `-u NAME` and NAME=value words, then the command. */
const afterLogin = (args) => {
  const argv = runArgv(args);
  assert.equal(argv[0], "/usr/bin/env", JSON.stringify(argv));
  let i = 1;
  while (i < argv.length && (argv[i] === "-u" || /^[A-Z_][A-Z0-9_]*=/.test(argv[i]))) i += argv[i] === "-u" ? 2 : 1;
  return withoutPerson(argv.slice(i));
};
const labelsOf = (args) => args.flatMap((a, i) => (args[i - 1] === "--label" ? [a] : []));

/** A window whose space sp-bot shows a shell (t2, tab tb-a), the bot's pane (t1, tab tb-bot) and t3 (tab tb-c). */
const botWindow = (extra = {}) => ({ spaces: [{ id: "sp-bot", name: "proj", folder: "/p", machine: null, active: true, tabs: [
  { id: "tb-a", name: "1", active: false, terminals: [{ terminal: "t2", pane: "p2" }] },
  { id: "tb-bot", name: "Dev", active: true, terminals: [{ terminal: "t1", pane: "p1" }] },
  { id: "tb-c", name: "3", active: false, terminals: [{ terminal: "t3", pane: "p3" }] }] }], ...extra });
const labelBot = (s, labels) => {
  const st = s.hcState();
  Object.assign(st.terminals.find((x) => x.address === "t1").labels, labels);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
};

// ---- the worker's program: defaults, overrides, fallback ----

test("M4: switch off keeps the complete worker argv byte for byte against C1", (t) => {
  const file = team();
  Object.assign(file.bots[2], { agent: "dsh-tui", hcProxy: false });
  delete file.bots[2].worker;
  const s = scene(t, { file });
  exe(join(s.root, "bin", "dsh-tui"), "#!/bin/sh\nexit 0\n");
  const r = s.cli(["worker", "do the task", "--branch", "feat/proxy-off", "--json"],
    { env: { PATH: `${s.root}/bin:/usr/bin:/bin`, AM_HC_PROXY: "1" } });
  assert.equal(r.code, 0, r.err);
  const baseline = JSON.parse(readFileSync(new URL("./fixtures/dsh-proxy-off-argv.json",
    import.meta.url), "utf8")).worker;
  assert.deepEqual(s.runs()[0].map((word) => word.split(s.root).join("<root>")
    .split(GUARD_DIR).join("<guard>")), baseline);
});

test("#1509 no pointer leaves the vendor env exactly as it was", (t) => {
  const s = scene(t);
  const r = s.cli(["worker", "no pointer task", "--branch", "feat/no-pointer", "--agent", "claude", "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = s.runs().at(-1);
  assert.deepEqual(runArgv(run).slice(0, 3), ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR"]);
  assert.equal(run.some((word) => word.startsWith("CLAUDE_CONFIG_DIR=")), false);
  assert.equal(run.some((word) => word.startsWith("CODEX_HOME=")), false);
});

test("#1509 a nested DSH worker carries policy from its caller into an unguarded core", (t) => {
  const file = team();
  Object.assign(file.bots[2], { agent: "dsh-tui", worker: { agent: "dsh-tui" }, hcProxy: false });
  const s = scene(t, { file });
  const env = { [POINTER_VAR]: "", [REQUIRED_VAR]: "required", DSH_HOME: join(s.root, "dsh"), AUTOMAGIK_HOME: s.root };
  exe(join(s.root, "bin", "dsh-tui"), `#!${process.execPath}
process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(env))}.map((key) => [key, process.env[key]]))));
`);
  const r = s.cli(["worker", "nested DSH task", "--branch", "feat/dsh-policy", "--json"], { env, coreEnv: {} });
  assert.equal(r.code, 0, r.err);
  const [command, ...args] = runArgv(s.runs().at(-1));
  const launched = spawnSync(command, args, { env: s.env, encoding: "utf8" });
  assert.equal(launched.status, 0, launched.error?.message ?? launched.stderr);
  assert.deepEqual(JSON.parse(launched.stdout), env);
});

test("one exported pointer resolves BOTH vendors to their recorded homes (#1509)", (t) => {
  const s = scene(t);
  const current = join(s.root, "acp", "cli-homes", "current");
  const claudeGen = "11111111-1111-4111-8111-111111111111";
  const codexGen = "22222222-2222-4222-8222-222222222222";
  const claudeDir = join(dirname(current), "homes", "claude", claudeGen, ".claude");
  const codexDir = join(dirname(current), "homes", "codex", codexGen, ".codex");
  for (const dir of [current, claudeDir, codexDir]) mkdirSync(dir, { recursive: true });
  privateFixtureHome(claudeDir); privateFixtureHome(codexDir);
  writeFileSync(join(current, "generation.json"), JSON.stringify({ version: 1, sequence: 4,
    claude: { generation: claudeGen, configDir: claudeDir }, codex: { generation: codexGen, home: codexDir },
    updatedAt: "2026-11-16T20:00:00.000Z" }));
  writeFileSync(join(current, "claude"), claudeGen);
  writeFileSync(join(current, "codex"), codexGen);
  // The one export names current/claude; the Codex launch must derive current/codex from it.
  const pointer = loginPointerFixture(t, join(current, "claude"));

  const claude = s.cli(["worker", "claude pointer task", "--branch", "feat/pointer-claude", "--agent", "claude", "--json"], { env: pointer });
  assert.equal(claude.code, 0, claude.err);
  const claudeRun = s.runs().at(-1);
  assert.ok(claudeRun.includes(`CLAUDE_CONFIG_DIR=${claudeDir}`), JSON.stringify(claudeRun));
  assert.equal(claudeRun.some((word) => word.startsWith("CODEX_HOME=")), false);

  const codex = s.cli(["worker", "codex pointer task", "--branch", "feat/pointer-codex", "--agent", "codex", "--json"], { env: pointer });
  assert.equal(codex.code, 0, codex.err);
  const codexRun = s.runs().at(-1);
  assert.ok(codexRun.includes(`CODEX_HOME=${codexDir}`), JSON.stringify(codexRun));
  assert.equal(codexRun.some((word) => word.startsWith("CLAUDE_CONFIG_DIR=")), false);
});

test("#1509 reader refusals stop the worker before any launch", (t) => {
  const s = scene(t);
  const current = join(s.root, "acp", "cli-homes", "current");
  const claudeGen = "11111111-1111-4111-8111-111111111111";
  const codexGen = "22222222-2222-4222-8222-222222222222";
  const claudeDir = join(dirname(current), "homes", "claude", claudeGen, ".claude");
  const codexDir = join(dirname(current), "homes", "codex", codexGen, ".codex");
  for (const dir of [current, claudeDir, codexDir]) mkdirSync(dir, { recursive: true });
  privateFixtureHome(claudeDir); privateFixtureHome(codexDir);
  const writeRecord = (mode = 0o700) => {
    chmodSync(codexDir, mode);
    writeFileSync(join(current, "generation.json"), JSON.stringify({ version: 1, sequence: 4,
      claude: { generation: claudeGen, configDir: claudeDir }, codex: { generation: codexGen, home: codexDir },
      updatedAt: "2026-11-16T20:00:00.000Z" }));
    writeFileSync(join(current, "claude"), claudeGen);
    writeFileSync(join(current, "codex"), codexGen);
  };
  writeRecord();
  const pointer = loginPointerFixture(t, join(current, "claude"));
  const baseline = s.runs().length;
  const args = (extra = []) => ["worker", "reader refusal task", "--branch", "feat/reader-refusal", "--agent", "codex", ...extra, "--json"];

  chmodSync(codexDir, 0o755);
  const mode = s.cli(args(), { env: pointer });
  assert.equal(mode.code, 2, mode.err);
  assert.match(mode.err, /missing or out of date/);
  assert.match(mode.err, /folder-mode/);
  assert.equal(mode.err.includes(s.root), false, "the refusal names no path");
  assert.equal(s.runs().length, baseline, "no launch after a bad mode");

  const required = s.cli(args(), { env: { [REQUIRED_VAR]: "required" } });
  assert.equal(required.code, 2, required.err);
  assert.match(required.err, /login-required/);
  assert.equal(s.runs().length, baseline);
  assert.deepEqual(s.ledger(), []);
});

test("#1509 refuses shell-form worker templates before launching or writing a ledger", async (t) => {
  const s = scene(t);
  const root = join(s.root, "acp", "cli-homes");
  loginFixture(t, root, "codex");
  const login = loginFixture(t, root, "claude");
  for (const command of ["claude", "codex --no-daemon", "bash -lc 'exec claude'",
    "CLAUDE_CONFIG_DIR=/other claude", "export CLAUDE_SECURESTORAGE_CONFIG_DIR=/other; exec claude",
    "env CODEX_HOME=/other codex --no-daemon", "my-unknown-wrapper", "claude;", "codex --no-daemon;"]) {
    hcStateExtra(s, { templates: [{ name: "login-test", command }] });
    const run = ["claude", "codex --no-daemon", "my-unknown-wrapper"].includes(command) ? s.cli : s.dispatch;
    const r = await run(["worker", "task", "--template", "login-test", "--branch", "feat/login-template"], { env: login.env });
    assert.equal(r.code, 2, `${command}: ${r.err}`);
    assert.equal(r.err.trim(), "am: Under the Bot login policy only a direct Claude or Codex command can start; run the agent directly. (launch-not-direct)", command);
    assert.deepEqual(s.runs(), [], command);
    assert.deepEqual(s.ledger(), [], command);
  }
});

test("#1509 a worker alias picks the vendor its programs.json command runs", (t) => {
  const s = scene(t);
  writeFileSync(join(s.app, "programs.json"), JSON.stringify({ programs: { alternate: { run: ["codex"] } } }));
  const login = loginFixture(t, join(s.root, "acp", "cli-homes"), "codex");
  const r = s.cli(["worker", "task", "--agent", "alternate", "--branch", "feat/alternate"], { env: login.env });
  assert.equal(r.code, 0, r.err);
  assert.ok(s.runs()[0].includes(`CODEX_HOME=${login.dir}`));
});

for (const vendor of ["claude", "codex"]) test(`#1509 ${vendor} drops inherited credentials and uses the panel home`, (t) => {
  const s = scene(t);
  const login = loginFixture(t, join(s.root, "acp", "cli-homes"), vendor);
  const variables = vendor === "claude"
    ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_FOUNDRY"]
    : ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"];
  const inherited = Object.fromEntries(variables.map((name) => [name, "fixture-override"]));
  const executable = join(s.root, "bin", vendor);
  const names = [...variables, "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CODEX_HOME"];
  const probe = join(s.root, "probe.mjs");
  writeFileSync(probe, `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(name => [name, process.env[name]]))));`);
  exe(executable, `#!/bin/sh
exec "${process.execPath}" "${probe}"
`);
  const r = s.cli(["worker", "task", "--agent", vendor, "--branch", "feat/login-env"],
    { env: { ...login.env, ...inherited, CODEX_HOME: join(s.root, "caller-codex") } });
  assert.equal(r.code, 0, r.err);
  const [env, ...words] = runArgv(s.runs()[0]);
  const seen = spawnSync(env, words, { env: { PATH: s.env.PATH, ...inherited }, encoding: "utf8" });
  assert.equal(seen.status, 0, seen.stderr);
  const actual = JSON.parse(seen.stdout);
  if (vendor === "claude") {
    assert.equal(actual.CLAUDE_CONFIG_DIR, login.dir);
    assert.equal(actual.CLAUDE_SECURESTORAGE_CONFIG_DIR, login.dir);
  } else {
    assert.equal(actual.CODEX_HOME, login.dir);
    assert.equal(s.ledger().find((row) => row.event === "start").env.CODEX_HOME, login.dir);
  }
  for (const name of variables) assert.equal(actual[name], undefined, name);
});

for (const usable of [true, false]) {
  test(`#1509 worker rereads the generation after worktree creation (${usable ? "ready" : "paused"})`, (t) => {
    const s = scene(t);
    const root = join(s.root, "acp", "cli-homes");
    const nextGeneration = "22222222-2222-4222-8222-222222222222";
    const next = loginFixture(t, root, "claude", nextGeneration);
    const first = loginFixture(t, root, "claude");
    if (!usable) writeFileSync(join(dirname(next.dir), "paused"), "");
    exe(join(s.project, ".git", "hooks", "post-checkout"),
      `#!/bin/sh
printf '%s' '${nextGeneration}' > '${next.pointer}'
printf '%s' '${next.text}' > '${next.recordPath}'
`);
    const r = s.cli(["worker", "task", "--agent", "claude", "--branch", "feat/login-switch"], { env: first.env });
    assert.equal(r.code, usable ? 0 : 2, r.err);
    if (usable) {
      assert.ok(s.runs()[0].includes(`CLAUDE_CONFIG_DIR=${next.dir}`), JSON.stringify(s.runs()));
      // The preflight read [first, 2]; the row must carry the pair the spawn used (#1532).
      const row = s.ledger().find((entry) => entry.event === "start" && entry.kind === "worker");
      assert.deepEqual([row.generation, row.sequence], [nextGeneration, JSON.parse(next.text).sequence]);
    } else {
      assert.match(r.err, /login-paused/);
      assert.deepEqual(s.runs(), []);
    }
  });
}

test("M7: fixture pane edits cannot disable the approved switch at the next worker start",
  { skip: process.platform !== "linux" }, (t) => {
  for (const remove of [false, true]) {
    const file = team();
    Object.assign(file.bots[2], { agent: "dsh-tui", worker: { agent: "dsh-tui" }, hcProxy: true });
    const s = scene(t, { file });
    s.approve();
    exe(join(s.root, "bin", "dsh-tui"), "#!/bin/sh\nexit 0\n");
    fixturePaneEdit(s, remove, 2);
    const result = s.cli(["worker", "do the task", "--branch", "feat/approved", "--json"]);
    assert.equal(result.code, 0, result.err);
    assert.ok(s.runs().at(-1).some((word) => word.endsWith("/hcPane.mjs")));
  }
});

test("worker refuses unapproved working on and corrupt approval without a plain fallback",
  { skip: process.platform !== "linux" }, (t) => {
  for (const approval of ["missing", "off", "bot missing", "corrupt"]) {
    const file = team();
    Object.assign(file.bots[2], { agent: "dsh-tui", worker: { agent: "dsh-tui" } });
    const s = scene(t, { file });
    exe(join(s.root, "bin", "dsh-tui"), "#!/bin/sh\nexit 0\n");
    if (approval !== "missing") {
      if (approval === "bot missing") {
        const path = join(s.project, ".herdr/bots.json");
        writeFileSync(path, JSON.stringify({ ...file, bots: file.bots.slice(0, 2) }));
        s.approve();
        writeFileSync(path, JSON.stringify(file));
      } else s.approve();
      if (approval === "corrupt") writeFileSync(recordFileOf(s.project, s.env), "{broken");
    }
    assert.equal(s.cli(["edit", "Dev", "--hc-proxy", "on"]).code, 0);
    const result = s.cli(["worker", "do the task", "--branch", "feat/refused", "--json"]);
    assert.notEqual(result.code, 0, result.err);
    assert.match(result.err, /run am proxy approve first/);
    assert.equal(s.runs().length, 0);
  }
});

test("the same invalid record warns off to plain worker argv and refuses working on",
  { skip: process.platform !== "linux" }, (t) => {
  const file = team();
  Object.assign(file.bots[2], { agent: "dsh-tui", worker: { agent: "dsh-tui" } });
  const s = scene(t, { file });
  exe(join(s.root, "bin", "dsh-tui"), "#!/bin/sh\nexit 0\n");
  const args = ["worker", "do the task", "--branch", "feat/invalid", "--json"];
  const initialState = readFileSync(join(s.root, "hc.json"));
  const baseline = s.cli(args);
  assert.equal(baseline.code, 0, baseline.err);
  const plain = s.runs().at(-1);
  // Reuse the fixture worktree; only the terminal and ledger state return to their start.
  writeFileSync(join(s.root, "hc.json"), initialState);
  rmSync(join(s.app, "automagik-herdr/workers.jsonl"), { force: true });
  rmSync(join(s.app, "automagik-herdr/attach.jsonl"), { force: true });
  assert.equal(s.cli(["edit", "Dev", "--hc-proxy", "on"]).code, 0);
  const { path, record } = s.approve();
  assert.equal(s.cli(["edit", "Dev", "--hc-proxy", "off"]).code, 0);
  const corrupt = JSON.stringify({ ...record, sha256: "invalid" });
  writeFileSync(path, corrupt);
  const off = s.cli(args);
  assert.equal(off.code, 0, off.err);
  assert.deepEqual(s.runs().at(-1), plain, "invalid approval preserves the whole worker argv");
  assert.equal((off.err.match(/WARNING hc proxy:/g) ?? []).length, 1);
  assert.ok(off.err.includes(path));
  assert.match(off.err, /does not match its sha256.*starting plain.*am proxy approve/);
  assert.doesNotMatch(off.out, /^WARNING hc proxy:/m);
  writeFileSync(join(s.root, "hc.json"), initialState);
  const before = s.runs().length;
  assert.equal(s.cli(["edit", "Dev", "--hc-proxy", "on"]).code, 0);
  const on = s.cli(args);
  assert.notEqual(on.code, 0);
  assert.match(on.err, /does not match its sha256.*am proxy approve first/);
  assert.equal(s.runs().length, before);
  assert.equal(readFileSync(path, "utf8"), corrupt, "both sides used the same corrupt record");
});

test("a dsh-tui worker reads its bot's approved switch; other agents keep the ordinary launch",
  { skip: process.platform !== "linux" }, (t) => {
  const file = team();
  Object.assign(file.bots[2], { agent: "dsh-tui", worker: { agent: "dsh-tui" }, hcProxy: true });
  const s = scene(t, { file });
  exe(join(s.root, "bin", "dsh-tui"), "#!/bin/sh\nexit 0\n");
  s.approve();
  const wrapped = s.cli(["worker", "do the task", "--branch", "feat/proxy", "--json"]);
  assert.equal(wrapped.code, 0, wrapped.err);
  const words = s.runs().at(-1);
  const helper = words.findIndex((word) => word.endsWith("/hcPane.mjs"));
  assert.ok(helper > 0, words.join(" "));
  assert.deepEqual(words.slice(helper + 1, helper + 7),
    ["--bot", ID.dev, "--project", s.project, "--worker", "--"]);
  assert.match(words.at(-1), /Before you report done: commit or discard/);
  assert.doesNotMatch(words.at(-1), /am worker done/);
  const plain = s.cli(["worker", "do another task", "--branch", "feat/plain", "--agent", "codex",
    "--json"]);
  assert.equal(plain.code, 0, plain.err);
  assert.equal(s.runs().at(-1).some((word) => word.endsWith("/hcPane.mjs")), false);
  assert.match(s.runs().at(-1).at(-1), /am worker done --report/);
});

// #1125: Codex's launch mode, spelled out, and a Codex run's --add-dir grants taken apart from its
// other words (the tool-cache grants follow the runner's environment, so they are not compared).
const CODEX_MODE = ["--approve-for-me", "--disable", "hooks", "--no-daemon", "-c", "sandbox_workspace_write.network_access=true",
  "-c", "allow_login_shell=false"];
// #1420: a Codex worker start's per-launch trust word for exactly its worktree.
const TRUST = (worktree) => ["-c", `projects={"${worktree}"={trust_level="trusted"}}`];
const grantsApart = (words) => {
  const rest = [];
  const dirs = [];
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === "--add-dir") dirs.push(words[++i]);
    else rest.push(words[i]);
  }
  return { words: rest, dirs };
};
// A Codex worker's first two grants: its worktree's own git dir, then the project's .git.
const workerGitDirs = (s, worktree) => [realpathSync(join(s.project, ".git", "worktrees", worktree)), realpathSync(join(s.project, ".git"))];

test("worker: the bot's worker defaults are used, and per-task --agent/--model/--effort win", (t) => {
  const s = scene(t);
  const r = s.cli(["worker", "fix the login form", "--branch", "feat/login", "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual([out.agent, out.model, out.effort], ["codex", "gpt-5.5", "medium"]);
  const codex = grantsApart(after(s.runs()[0]));
  assert.deepEqual(codex.words, ["codex", ...CODEX_MODE, ...TRUST(out.worktree), "--model", "gpt-5.5", "-c", "model_reasoning_effort=medium", "fix the login form"]);
  assert.deepEqual(codex.dirs.slice(0, 2), workerGitDirs(s, "feat-login"));
  const o = s.cli(["worker", "review it", "--branch", "feat/review", "--agent", "claude", "--model", "opus", "--effort", "max", "--json"]);
  assert.equal(o.code, 0, o.err);
  assert.deepEqual([o.json().agent, o.json().model, o.json().effort], ["claude", "opus", "max"]);
  assert.deepEqual(freshClaude(after(s.runs()[1])), ["claude", "--permission-mode", "auto", "--model", "opus", "--effort", "max", "review it"]);
});

test("#2413 refuses explicit and inherited Antigravity Opus before making a worktree", (t) => {
  for (const flags of [[], ["--model", "opus"], ["--agent", "agy", "--model", "claude-opus-5-5-high"], ["--template", "agy-opus"]]) {
    const file = team();
    file.bots[2].worker = { agent: "antigravity", model: flags.length ? "claude-sonnet-5-5-high" : "claude-opus-5-5-low" };
    const templates = [...TEMPLATES, { name: "agy-opus", command: "exec agy -model=claude-opus-5-5-medium # --model claude-sonnet-5-5-high" }];
    const s = scene(t, { file, templates });
    const r = s.cli(["worker", "do the task", "--branch", "feat/blocked-opus", ...flags, "--json"]);
    assert.equal(r.code, 1, flags.join(" "));
    assert.equal(r.json().refused, "opus-via-antigravity");
    assert.match(r.err, /Use --agent claude --model claude-opus-5-5\./);
    assert.equal(git(s.project, "branch", "--list", "feat/blocked-opus"), "");
    assert.deepEqual(s.runs(), []);
    assert.deepEqual(s.ledger(), []);
    assert.deepEqual(s.bots(), file);
  }
});

test("#2413 worker launches use the configured default only when unpinned", (t) => {
  const file = team();
  file.bots[2].worker = { agent: "antigravity" };
  const templates = [...TEMPLATES, { name: "agy-default", command: "exec agy" }];
  const s = scene(t, { file, templates });
  const settings = join(s.env.HOME, ".gemini/antigravity-cli");
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, "settings.json"), JSON.stringify({ model: "Claude Opus 5.5 (High)" }));
  for (const flags of [[], ["--template", "agy-default"]]) {
    const r = s.cli(["worker", "do the task", "--branch", "feat/blocked-opus", ...flags, "--json"]);
    assert.equal(r.code, 1, flags.join(" "));
    assert.equal(r.json().refused, "opus-via-antigravity");
  }
  assert.equal(git(s.project, "branch", "--list", "feat/blocked-opus"), "");
  assert.deepEqual(s.runs(), []);
  assert.deepEqual(s.ledger(), []);
  const r = s.cli(["worker", "do the task", "--branch", "feat/direct", "--model", "claude-sonnet-5-5-high", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(runArgv(s.runs()[0]).includes("claude-sonnet-5-5-high"));
});

test("#2413 an Opus mention in a shell comment leaves the template's Sonnet launch alone", (t) => {
  const command = "# old recipe; agy --model opus\nexec agy --model claude-sonnet-5-5-high";
  const templates = [...TEMPLATES, { name: "agy-sonnet", command }];
  const s = scene(t, { templates });
  const r = s.cli(["worker", "do the task", "--branch", "feat/template", "--template", "agy-sonnet", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.hcState().terminals.find((p) => p.address === r.json().terminal).argv, ["sh", "-c", command]);
});

test("worker #1125: a bot's codexAuto false no longer opts out (#946 retired): its Codex workers run the launch mode", (t) => {
  const file = team();
  file.bots[2].codexAuto = false;
  const s = scene(t, { file });
  const r = s.cli(["worker", "fix the login form", "--branch", "feat/login", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(grantsApart(after(s.runs()[0])).words, ["codex", ...CODEX_MODE, ...TRUST(r.json().worktree), "--model", "gpt-5.5", "-c", "model_reasoning_effort=medium", "fix the login form"]);
  const o = s.cli(["worker", "tune it", "--branch", "feat/tune", "--agent", "codex", "--json"]);
  assert.equal(o.code, 0, o.err);
  assert.deepEqual(grantsApart(after(s.runs()[1])).words.slice(0, 1 + CODEX_MODE.length), ["codex", ...CODEX_MODE], "a per-task --agent codex too");
  assert.equal(s.runs()[1].includes("--dangerously-bypass-approvals-and-sandbox"), false);
});

test("worker kill (#955): a bot ends a worker it started and nothing else: a seat, another bot's worker, its own pane and a plain pane are refused", (t) => {
  const s = scene(t);
  const started = s.cli(["worker", "fix the login form", "--branch", "feat/login", "--json"]);
  assert.equal(started.code, 0, started.err);
  const mine = started.json().terminal;
  const kills = () => s.calls().filter((c) => c[0] === "kill");
  // Another bot (Captain, t4) may not end Dev's worker; neither a bot's seat, a plain pane nor the caller's own pane is ended.
  for (const [args, from, why] of [[["worker", "kill", mine], "t4", /is another bot's worker; worker kill ends only a worker you started\. Nothing was ended\./],
    [["worker", "kill", "t4"], "t1", /t4 is a bot's pane, not a worker/], [["worker", "kill", "t2"], "t1", /t2 isn't a worker/],
    [["worker", "kill", "t1"], "t1", /t1 is your own pane/], [["worker", "kill", "t999"], "t1", /t999 isn't a terminal hc knows/],
    [["worker", "kill", "vm/t9"], "t1", /on this computer only/]]) {
    const r = s.cli(args, { from });
    assert.equal(r.code, 1, `${args.join(" ")} from ${from}: ${r.err}`);
    assert.match(r.err, why);
  }
  assert.deepEqual(kills(), [], "no refused call reached hc kill");
  assert.equal(s.cli(["worker", "kill"]).code, 2, "it takes one terminal");
  assert.equal(s.cli(["worker", "kill", mine, "t4"]).code, 2);
  // A pane that isn't a bot's can't call it at all.
  assert.equal(s.cli(["worker", "kill", mine], { from: "t2" }).code, 1);
  assert.deepEqual(kills(), []);
  // Mid-turn, even its own bot doesn't end it; once the turn is over it does.
  const setStatus = (state) => {
    const st = s.hcState();
    st.terminals.find((x) => x.address === mine).status = { state };
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  };
  setStatus("working");
  const busy = s.cli(["worker", "kill", mine]);
  assert.equal(busy.code, 1);
  assert.match(busy.err, /is still working; worker kill ends a worker that has finished its turn/);
  assert.deepEqual(kills(), []);
  setStatus("idle");
  // Its own bot ends it: exactly one hc kill, of that terminal.
  const r = s.cli(["worker", "kill", mine, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().terminal, r.json().ended, r.json().branch], [mine, true, "feat/login"]);
  assert.equal(existsSync(join(s.app, "automagik-herdr/attach.jsonl")), false, "kill does not import the pre-ledger caller");
  assert.deepEqual(kills().map((c) => c.slice(0, 2)), [["kill", mine]]);
  assert.deepEqual(s.calls().filter((c) => c[0] === "rm").map((c) => c.slice(0, 2)), [["rm", mine]]);
  assert.equal(s.hcState().terminals.some((p) => p.address === mine), false);
  // A worker that ended on its own still has its terminal.
  const other = s.cli(["worker", "another task", "--branch", "feat/another", "--json"]).json().terminal;
  s.finish(other);
  const again = s.cli(["worker", "kill", other]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /has already ended/);
  assert.equal(s.hcState().terminals.find((p) => p.address === other).state, "finished");
  assert.equal(s.calls().filter((c) => c[0] === "rm").length, 1);
  assert.equal(kills().length, 1);
  // A task whose text starts with "kill" is still a task: it names --branch.
  const task = s.cli(["worker", "kill", "the", "flaky", "test", "--branch", "feat/kill-flaky", "--json"]);
  assert.equal(task.code, 0, task.err);
  assert.equal(kills().length, 1);
});

test("worker kill succeeds and gives one manual rm line when hc refuses removal", (t) => {
  const s = scene(t);
  const { terminal } = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  const state = s.hcState();
  state.failRm = terminal;
  state.terminals.find((p) => p.address === terminal).status = { state: "idle" };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["worker", "kill", terminal, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().ended, true);
  assert.deepEqual(r.err.trim().split("\n"), [`am: ${terminal} was left listed. Run hc rm ${terminal}`]);
  assert.equal(s.hcState().terminals.find((p) => p.address === terminal).state, "finished");
});

function doneScene(t) {
  const s = scene(t);
  // The retirement helper requires the core's durable bindings.
  bindIn(s, "t1", ID.dev, s.project);
  bindIn(s, "t4", ID.cap, s.project);
  const start = s.cli(["worker", "finish", "--branch", "fix/report", "--json"]);
  assert.equal(start.code, 0, start.err);
  const { terminal, worktree, branch } = start.json();
  const pane = () => s.hcState().terminals.find((p) => p.address === terminal);
  const patch = (change) => {
    const state = s.hcState();
    Object.assign(state.terminals.find((p) => p.address === terminal), change);
    writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  };
  const amHome = join(s.root, "am-home");
  patch({ pid: 7001 });
  hcStateExtra(s, { pid: 7000 });
  const loginEnv = {
    HC_SOCKET: s.env.HC_SOCKET, HC_FAKE_STATE: s.env.HC_FAKE_STATE,
    HC_FAKE_LOG: s.env.HC_FAKE_LOG, HERDR_APP_HOME: s.app, AM_HOME: amHome,
    AUTOMAGIK_HERDR_TEST_ROOTS: s.env.AUTOMAGIK_HERDR_TEST_ROOTS,
    GIT_CEILING_DIRECTORIES: s.root,
    NODE_OPTIONS: "--import=" + FAKE_REPORT_PS,
    HC_FAKE_REPORT_PROCESSES: [
      "7001 7000 Ss worker shell", "7002 7001 S node am worker done",
      "7003 7002 S node -e process.stdin.resume() <token>",
    ].join("\n"),
  };
  const helperEnv = (overrides = {}) => hcStateExtra(s, { localExec: {
    home: s.env.HOME,
    execPath: `${join(s.root, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
    env: { ...loginEnv, ...overrides },
  } });
  helperEnv();
  const reports = join(amHome, "projects", "proj", "reports");
  const name = pane().name;
  const report = join(reports, `${name}.md`);
  const input = join(s.root, "temp-report.md");
  writeFileSync(input, "# Finished\n");
  const done = (file = input, { from = terminal, state, env } = {}) =>
    s.cli(["worker", "done", "--report", file, ...(state ? ["--state", state] : []), "--json"],
      { from, cwd: worktree, env, coreEnv: {} });
  const retirement = () => s.calls().filter(([verb]) => ["send", "kill", "rm"].includes(verb));
  const secret = randomUUID();
  const callerToken = createHash("sha256").update(secret).digest("hex");
  return { ...s, terminal, worktree, branch, pane, patch, name, amHome, reports, report, input,
    done, retirement, helperEnv, loginEnv, secret, callerToken };
}

// Talk to the outside helper directly so the CLI's input checks can't mask a missing guard.
function reportExec(s, method, identity, input) {
  const code = `import { ${method} } from ${JSON.stringify(CLI)};
    await ${method}(...JSON.parse(process.argv[1]));`;
  const args = ["exec", "-i", "--json", "--timeout", "120", "--",
    process.execPath, "--input-type=module", "-e", code, JSON.stringify(identity)];
  const child = spawnSync(join(s.root, "bin", "hc"), args,
    { input, env: s.env, cwd: s.root, encoding: "utf8", timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.code, 0, Buffer.from(result.stderr, "base64").toString());
  return JSON.parse(Buffer.from(result.stdout, "base64").toString());
}

function startReportHelper(s, { callerToken = s.callerToken, contents = Buffer.from("# Finished\n"),
  header = {} } = {}) {
  const identity = ["fakecore0000", s.terminal, s.pane().created_ms, callerToken];
  const metadata = { state: "done", source: s.input, identity: "fixture",
    bytes: contents.length, secret: s.secret, ...header };
  const input = Buffer.concat([Buffer.from(JSON.stringify(metadata) + "\n"), contents]);
  return reportExec(s, "startWorkerRetirement", identity, input);
}

const actOnReport = (s, ticket, action) =>
  reportExec(s, "confirmWorkerRetirement",
    ["fakecore0000", s.terminal, s.pane().created_ms, s.callerToken],
    JSON.stringify({ ticket, action, secret: s.secret }));

function confirmReportHelper(s, ticket, retire) {
  if (!retire) return actOnReport(s, ticket, "withdraw");
  const delivery = actOnReport(s, ticket, "deliver");
  return delivery.error ? delivery : actOnReport(s, ticket, "retire");
}

for (const [guard, input] of [
  ["source-extension", (s) => ({ header: { source: join(s.root, "report.txt") } })],
  ["contents-size", () => ({ contents: Buffer.alloc(64 * 1024 + 1) })],
  ["short-body", () => ({ header: { bytes: 12 } })],
  ["allowed-state", () => ({ header: { state: "forged" } })],
]) {
  test(`worker report helper rejects ${guard}`, (t) => {
    const s = doneScene(t);
    const ledger = s.ledger();
    const reply = startReportHelper(s, input(s));
    assert.match(reply.error ?? "", /readable .md file up to 64 KiB/);
    assert.deepEqual(s.ledger(), ledger);
    assert.equal(readFileSync(s.input, "utf8"), "# Finished\n");
    assert.equal(s.pane().state, "live");
    assert.equal(existsSync(s.reports), false);
    assert.deepEqual(s.retirement(), []);
  });
}

test("worker report helper bounds stdin before EOF", async (t) => {
  const s = doneScene(t);
  const ledger = s.ledger();
  const code = `import { startWorkerRetirement } from ${JSON.stringify(CLI)};
    await startWorkerRetirement("fakecore0000", ...JSON.parse(process.argv[1]));`;
  const args = [s.terminal, s.pane().created_ms, randomUUID()];
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, JSON.stringify(args)],
    { env: s.env, cwd: s.root, stdio: ["pipe", "pipe", "ignore"] });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  t.after(() => clearTimeout(timeout));
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stdin.on("error", () => {});
  // Leave the pipe open while the reader hits its cap.
  child.stdin.write(Buffer.concat([Buffer.from('{"bytes":66560}\n'), Buffer.alloc(65 * 1024)]));
  const [status] = await once(child, "close");
  assert.equal(status, 0, "the helper must refuse an oversized stream before EOF");
  assert.match(JSON.parse(out).error, /readable .md file up to 64 KiB/);
  assert.deepEqual(s.ledger(), ledger);
  assert.equal(readFileSync(s.input, "utf8"), "# Finished\n");
  assert.equal(s.pane().state, "live");
  assert.equal(existsSync(s.reports), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker report helper rejects a wrong handover token", (t) => {
  const s = doneScene(t);
  const { data, ticket } = startReportHelper(s);
  assert.equal(data?.report, s.report);
  assert.ok(confirmReportHelper(s, randomUUID(), true).error);
  assert.deepEqual(s.retirement(), []);
  assert.deepEqual(confirmReportHelper(s, ticket, false), { warnings: [] });
  assert.equal(s.pane()?.state, "live");
});

test("worker report helper checks the worktree itself", (t) => {
  const s = doneScene(t);
  writeFileSync(join(s.worktree, "untracked.txt"), "untracked\n");
  assert.match(startReportHelper(s, { header: { clean: true } }).error,
    /uncommitted changes.*--state blocked/);
  assert.equal(existsSync(s.report), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker done accepts a clean checkout with a local hooks path", (t) => {
  const s = doneScene(t);
  git(s.worktree, "config", "--local", "core.hooksPath", ".githooks");
  assert.equal(git(s.worktree, "status", "--porcelain"), "");
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(s.report, "utf8"), "# Finished\n");
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill", "rm"]);
  assert.equal(s.pane(), undefined);
});

function useCoreSafeDirectory(t, s) {
  const config = join(s.root, "core.gitconfig");
  const env = {
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: "",
    GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
  };
  writeFileSync(config, "");
  const standalone = spawnSync(gitBin, ["status", "--porcelain"], {
    cwd: s.worktree, encoding: "utf8",
    env: { ...s.env, ...env, LC_ALL: "C" },
  });
  assert.ifError(standalone.error);
  if (standalone.status === 0 && standalone.stderr === "") {
    t.skip("This Git does not honor GIT_TEST_ASSUME_DIFFERENT_OWNER");
    return false;
  }
  assert.match(standalone.stderr, /dubious ownership/);
  writeFileSync(config, `[safe]\n  directory = ${s.project}\n  directory = ${s.worktree}\n`);
  s.helperEnv(env);
  return true;
}

test("worker report honors the core account's protected safe.directory", (t) => {
  const s = doneScene(t);
  if (!useCoreSafeDirectory(t, s)) return;
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.equal(s.pane(), undefined);
});

test("worker report PR discovery honors the core account's safe.directory", (t) => {
  const s = doneScene(t);
  if (!useCoreSafeDirectory(t, s)) return;
  withOrigin(s);
  // Like gh, find the repository through Git. The command overrides must still apply.
  exe(join(s.root, "bin", "gh"), `#!/bin/sh
"${gitBin}" remote get-url origin >/dev/null || exit 1
[ "$("${gitBin}" config core.fsmonitor)" = false ] || exit 1
[ "$("${gitBin}" config core.hooksPath)" = /dev/null ] || exit 1
echo '{"number":42}'
`);
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().pr, 42);
  assert.match(s.hcState().sent[0].text, / · PR #42 · report /);
});

test("worker report uses the core Git environment for the base status command", (t) => {
  const s = doneScene(t);
  const args = join(s.root, "git-status-args");
  exe(join(s.root, "bin", "git"), `#!/bin/sh
for arg; do
  if [ "$arg" = status ]; then
    printf '%s\n' "$REPORT_GIT_CONTEXT" "$@" >> "${args}"
    break
  fi
done
exec "${gitBin}" "$@"
`);
  s.helperEnv({ REPORT_GIT_CONTEXT: "core" });
  const config = join(s.root, "worker.gitconfig");
  writeFileSync(config, "[status]\n  showUntrackedFiles = no\n");
  writeFileSync(join(s.worktree, "untracked.txt"), "untracked\n");
  const r = s.done(s.input, { env: { GIT_CONFIG_GLOBAL: config, REPORT_GIT_CONTEXT: "worker" } });
  assert.match(r.err, /uncommitted changes/);
  assert.deepEqual(readFileSync(args, "utf8").trimEnd().split("\n"), [
    "core", "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
    "-c", "diff.external=", "-c", "credential.helper=", "--no-optional-locks", "status", "--porcelain",
  ]);
  assert.equal(existsSync(s.report), false);
  assert.deepEqual(s.retirement(), []);
});

function workerReportSubmodules(s) {
  const leaf = join(s.root, "leaf");
  const sub = join(s.root, "submodule");
  for (const repo of [leaf, sub]) {
    mkdirSync(repo);
    git(repo, "init", "-q");
  }
  writeFileSync(join(leaf, "tracked"), "clean\n");
  git(leaf, "add", "tracked");
  git(leaf, "commit", "-qm", "track leaf file");
  git(sub, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "leaf");
  git(sub, "commit", "-qm", "track leaf");
  git(s.worktree, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub module");
  git(s.worktree, "-c", "protocol.file.allow=always", "submodule", "update", "--init",
    "--recursive", "--quiet");
  git(s.worktree, "commit", "-qm", "track submodule");
  const checkout = join(s.worktree, "sub module");
  git(s.worktree, "config", "diff.ignoreSubmodules", "all");
  git(checkout, "config", "diff.ignoreSubmodules", "all");
  return checkout;
}

test("worker done refuses an untracked file hidden in an initialized submodule", (t) => {
  const s = doneScene(t);
  const checkout = workerReportSubmodules(s);
  git(checkout, "config", "status.showUntrackedFiles", "no");
  const file = join(checkout, "untracked");
  writeFileSync(file, "untracked\n");
  assert.equal(git(s.worktree, "status", "--porcelain"), "");
  assert.equal(git(checkout, "status", "--porcelain"), "");
  assert.equal(git(checkout, "status", "--porcelain", "--untracked-files=all"), "?? untracked\n");

  const r = s.done();
  assert.match(r.err, /uncommitted changes.*--state blocked/);
  assert.notEqual(r.code, 0);
  assert.equal(existsSync(s.report), false);
  assert.deepEqual(s.retirement(), []);
  assert.equal(s.pane()?.state, "live");

  rmSync(file);
  git(checkout, "submodule", "deinit", "--", "leaf");
  const retry = s.done();
  assert.equal(retry.code, 0, retry.err);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill", "rm"]);
});

test("worker done refuses a tracked edit hidden in a nested submodule", (t) => {
  const s = doneScene(t);
  const checkout = workerReportSubmodules(s);
  const leaf = join(checkout, "leaf");
  writeFileSync(join(leaf, "tracked"), "modified\n");
  assert.equal(git(s.worktree, "status", "--porcelain", "--ignore-submodules=none"), "");
  assert.equal(git(leaf, "status", "--porcelain"), " M tracked\n");

  const r = s.done();
  assert.match(r.err, /uncommitted changes.*--state blocked/);
  assert.notEqual(r.code, 0);
  assert.equal(existsSync(s.report), false);
  assert.deepEqual(s.retirement(), []);
  assert.equal(s.pane()?.state, "live");
});

test("worker report watcher keeps the pane when a nested submodule becomes dirty", (t) => {
  const s = doneScene(t);
  const checkout = workerReportSubmodules(s);
  const { data, ticket } = startReportHelper(s);
  assert.equal(data?.report, s.report);
  writeFileSync(join(checkout, "leaf", "tracked"), "modified\n");

  const result = confirmReportHelper(s, ticket, true);
  assert.match(result.error ?? "", /Report saved at .*The worktree became dirty/);
  assert.equal(readFileSync(s.report, "utf8"), "# Finished\n");
  assert.equal(s.pane()?.state, "live");
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send"]);
  assert.match(s.hcState().sent[0].text, /kept: worktree dirty/);
});

test("worker report helper waits for acknowledgement before killing", (t) => {
  const s = doneScene(t);
  const { data, ticket } = startReportHelper(s);
  assert.equal(data?.report, s.report);
  assert.equal(s.pane()?.state, "live");
  assert.deepEqual(s.retirement(), []);
  assert.ok(s.ledger().every((row) => row.event !== "end"));
  assert.match(actOnReport(s, ticket, "retire").error, /Only a verified am worker/);
  s.helperEnv({ HC_FAKE_REPORT_PROCESSES: "7001 1 Ss worker shell" });
  assert.match(confirmReportHelper(s, ticket, true).error, /Only a verified am worker/);
  s.helperEnv();
  assert.deepEqual(confirmReportHelper(s, ticket, false), { warnings: [] });
  assert.ok(confirmReportHelper(s, ticket, true).error);
  assert.equal(s.pane()?.state, "live");
  assert.deepEqual(s.retirement(), []);
});

test("worker report watcher keeps the pane when the worktree becomes dirty after preparation", (t) => {
  const s = doneScene(t);
  const { data, ticket } = startReportHelper(s);
  assert.equal(data?.report, s.report);
  assert.deepEqual(s.retirement(), []);

  const late = join(s.worktree, "late-edit.txt");
  writeFileSync(late, "untracked\n");
  const result = confirmReportHelper(s, ticket, true);
  assert.match(result.error ?? "", /Report saved at .*The worktree became dirty/);
  assert.equal(readFileSync(s.report, "utf8"), "# Finished\n");
  assert.equal(s.pane()?.state, "live");
  assert.ok(s.ledger().every((row) => row.event !== "end"));
  const tail = `branch ${s.branch} · report ${s.report} · # Finished`;
  const open = { to: "t1",
    text: `[am] worker ${s.name} done · kept: worktree dirty · ${tail}` };
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send"]);
  assert.deepEqual(s.hcState().sent, [open]);

  rmSync(late);
  const retry = s.done();
  assert.equal(retry.code, 0, retry.err);
  assert.equal(retry.err, "");
  assert.equal(s.pane(), undefined);
  assert.ok(s.ledger().some((row) => row.event === "end" && row.terminal === s.terminal));
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "send", "kill", "rm"]);
  assert.deepEqual(s.hcState().sent, [open, { to: "t1",
    text: `[am] worker ${s.name} done · retirement pending · ${tail}` }]);
});

test("worker report deduplicates only consecutive dirty hand-ins from the same launch", (t) => {
  const s = doneScene(t);
  const late = join(s.worktree, "late-edit.txt");
  for (const heading of ["A", "B", "A", "A"]) {
    const contents = Buffer.from(`# ${heading}\n`);
    const { ticket } = startReportHelper(s, { contents });
    assert.ok(ticket);
    writeFileSync(late, "untracked\n");
    const result = confirmReportHelper(s, ticket, true);
    assert.match(result.error ?? "", /The worktree became dirty/);
    rmSync(late);
  }
  assert.equal(readFileSync(s.report, "utf8"), "# A\n");
  assert.equal(s.pane()?.state, "live");
  assert.ok(s.ledger().every(({ event }) => event !== "end"));
  assert.equal(s.hcState().sent.length, 3);
  const delivered = s.ledger().filter(({ event, delivered }) => event === "report" && delivered);
  assert.deepEqual(delivered.map(({ digest }) => digest), ["A", "B", "A"].map((heading) =>
    createHash("sha256").update(`# ${heading}\n`).digest("hex")));
  assert.equal(readFileSync(delivered[1].report, "utf8"), "# B\n");
});

test("withdrawing a second worker hand-in preserves the first published report", (t) => {
  const s = doneScene(t);
  const late = join(s.worktree, "late-edit.txt");
  const first = startReportHelper(s);
  writeFileSync(late, "untracked\n");
  assert.match(confirmReportHelper(s, first.ticket, true).error, /The worktree became dirty/);
  assert.match(s.hcState().sent[0].text, / · # Finished$/);
  rmSync(late);

  const second = startReportHelper(s, { contents: Buffer.from("# Withdraw me\n") });
  assert.ok(second.ticket, second.error);
  assert.equal(readFileSync(first.data.report, "utf8"), "# Finished\n");
  assert.equal(existsSync(second.data.report), false);
  assert.deepEqual(confirmReportHelper(s, second.ticket, false), { warnings: [] });
  assert.equal(readFileSync(first.data.report, "utf8"), "# Finished\n");
  assert.equal(existsSync(second.data.report), false);
  assert.deepEqual(readdirSync(join(s.app, "automagik-herdr/locks")), []);

  // A subsequent delivery can also fail, after it has had to publish its own report.
  writeFileSync(s.input, "# Undelivered\n");
  hcStateExtra(s, { failSend: ["t1"] });
  const failed = s.done();
  assert.match(failed.err, /The hand-in is pending/);
  assert.equal(failed.out, "");
  assert.equal(readFileSync(first.data.report, "utf8"), "# Finished\n");
  assert.equal(s.hcState().sent.length, 1);
  assert.equal(s.pane()?.state, "live");
});

test("worker report rechecks the worktree after delivering the retirement notice", (t) => {
  const s = doneScene(t);
  hcStateExtra(s, { onSendWrite: {
    terminal: "t1", path: join(s.worktree, "during-send.txt"), text: "untracked\n",
  } });
  const result = s.done();
  assert.equal(result.code, 1, result.err);
  assert.match(result.err, /The worktree became dirty/);
  assert.equal(readFileSync(s.report, "utf8"), "# Finished\n");
  assert.equal(s.pane()?.state, "live");
  assert.ok(s.ledger().every(({ event }) => event !== "end"));
  assert.ok(s.hcState().sent.every(({ text }) => !text.includes("retiring")));
  assert.match(s.hcState().sent.at(-1).text, /kept: worktree dirty/);
  const reports = s.ledger().filter(({ event }) => event === "report");
  assert.ok(reports.every(({ outcome }) => outcome !== "retiring"));
  assert.equal(reports.at(-1).outcome, "dirty");
  assert.equal(reports.at(-1).delivered, true);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "send"]);
  const listed = s.cli(["workers", ID.dev, "--json"], { from: null });
  assert.equal(listed.code, 0, listed.err);
  const [worker] = listed.json();
  assert.equal(worker.state, "open");
  assert.equal(worker.report, null, "the refusal supersedes the earlier hand-in");
});

test("worker report helper rejects a symlinked reports folder", (t) => {
  const s = doneScene(t);
  const target = join(s.root, "redirected");
  mkdirSync(target);
  mkdirSync(dirname(s.reports), { recursive: true });
  symlinkSync(target, s.reports);
  assert.match(startReportHelper(s).error, /reports is a symlink/);
  assert.deepEqual(readdirSync(target), []);
  assert.deepEqual(s.retirement(), []);
});

test("worker report helper preserves owner-selected report directory modes", (t) => {
  const s = doneScene(t);
  const dirs = [s.amHome, join(s.amHome, "projects"), dirname(s.reports), s.reports];
  mkdirSync(s.reports, { recursive: true });
  for (const dir of dirs) chmodSync(dir, 0o750);
  const { data, ticket } = startReportHelper(s);
  assert.equal(data?.report, s.report);
  for (const dir of dirs) assert.equal(statSync(dir).mode & 0o777, 0o750, dir);
  assert.deepEqual(confirmReportHelper(s, ticket, false), { warnings: [] });
});

test("worker report helper refuses group or other writable report folders", (t) => {
  const s = doneScene(t);
  mkdirSync(s.reports, { recursive: true });
  for (const [dir, mode] of [[s.amHome, 0o770], [s.reports, 0o702]]) {
    chmodSync(dir, mode);
    assert.match(startReportHelper(s).error ?? "", /writable by group or others/);
    assert.equal(statSync(dir).mode & 0o777, mode);
    chmodSync(dir, 0o750);
  }
  assert.equal(existsSync(s.report), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker report helper rejects a writable ancestor of its state home", (t) => {
  const s = doneScene(t);
  const parent = join(s.root, "shared");
  mkdirSync(parent);
  chmodSync(parent, 0o770);
  const state = join(parent, "state");
  s.helperEnv({ AM_HOME: state });
  assert.match(startReportHelper(s).error ?? "", /verify report folder ancestor/);
  assert.equal(existsSync(state), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker report helper rejects a public project marker", (t) => {
  const s = doneScene(t);
  const projectHome = dirname(s.reports);
  mkdirSync(projectHome, { recursive: true });
  const marker = join(projectHome, "project.json");
  writeFileSync(marker, JSON.stringify({ key: s.project }));
  chmodSync(marker, 0o644);
  assert.match(startReportHelper(s).error, /verify private project marker/);
  assert.equal(existsSync(s.reports), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker done rejects K1 when one worker names another worker's pane", (t) => {
  const s = doneScene(t);
  const start = s.cli(["worker", "other task", "--branch", "fix/other", "--json"]);
  assert.equal(start.code, 0, start.err);
  const { terminal } = start.json();
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === terminal).pid = 8001;
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  s.helperEnv({ HC_FAKE_REPORT_PROCESSES:
    s.loginEnv.HC_FAKE_REPORT_PROCESSES + "\n8001 7000 Ss other worker shell" });
  const ledger = s.ledger();
  const refused = s.done(s.input, { from: terminal, state: "blocked" });
  assert.equal(refused.code, 2, refused.err);
  assert.match(refused.err, /^am: Only a verified am worker.*am worker kill <pane>\.\n$/);
  assert.equal(s.pane().state, "live");
  assert.equal(s.hcState().terminals.find((pane) => pane.address === terminal).state, "live");
  assert.ok(s.calls().some(([verb]) => verb === "exec"));
  assert.deepEqual(s.ledger(), ledger);
  assert.equal(existsSync(s.reports), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker done requires its exact token in a live descendant's last argument", (t) => {
  const s = doneScene(t);
  s.helperEnv({ HC_FAKE_REPORT_PROCESSES: [
    "7001 7000 Ss worker shell", "7002 7001 S node x<token>",
    "7003 7001 Z node <token>", "7004 1 S node <token>",
    "7005 7001 S node <token> another-word",
  ].join("\n") });
  const refused = s.done();
  assert.equal(refused.code, 2, refused.err);
  assert.match(refused.err, /^am: Only a verified am worker/);
  assert.equal(existsSync(s.reports), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker report helper rejects an outsider replaying the visible witness token", (t) => {
  const s = doneScene(t);
  const before = s.ledger();
  const reply = startReportHelper(s, { header: { secret: randomUUID() } });
  assert.match(reply.error ?? "", /Only a verified am worker/);
  assert.deepEqual(s.ledger(), before);
  assert.equal(existsSync(s.report), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker report confirmation refuses a witness with a different process birth", (t) => {
  const s = doneScene(t);
  const { ticket } = startReportHelper(s);
  assert.ok(ticket);
  s.helperEnv({ HC_FAKE_REPORT_BIRTH: "101" });
  assert.match(confirmReportHelper(s, ticket, true).error ?? "", /Only a verified am worker/);
  assert.equal(s.pane()?.state, "live");
  assert.deepEqual(s.retirement(), []);
});

test("worker report helper refuses a caller token with the wrong shape", (t) => {
  const s = doneScene(t);
  const reply = startReportHelper(s, { callerToken: "not-a-uuid" });
  assert.equal(reply.code, 2);
  assert.match(reply.error, /^Only a verified am worker/);
});

test("worker caller proof stops at a cycle in the parent walk", () => {
  const code = `import { workerCallerProven } from ${JSON.stringify(CLI)};
    const token = JSON.parse(process.argv[1])[3];
    console.log(await workerCallerProven(7001, token, process.pid));`;
  const result = execFileSync(process.execPath, [
    "--import", FAKE_REPORT_PS, "--input-type=module", "-e", code,
    JSON.stringify([null, null, null, randomUUID()]),
  ], {
    env: { ...process.env, HC_FAKE_REPORT_PROCESSES: [
      "7001 1 Ss worker shell", "7002 7003 S node <token>", "7003 7002 S shell",
    ].join("\n") },
    encoding: "utf8", timeout: 5000, killSignal: "SIGKILL",
  });
  assert.equal(result.trim(), "false");
});

for (const [name, pid, processes] of [
  ["pid 1", 1, "1 0 Ss init\n7002 1 S node <token>"],
  ["a core ancestor", 7001, [
    "7001 1 Ss core", "7002 7001 S node <token>",
    "7003 7001 S starter", "<helper> 7003 S helper",
  ].join("\n")],
]) {
  test(`worker done refuses a pane reporting ${name}`, (t) => {
    const s = doneScene(t);
    s.patch({ pid });
    s.helperEnv({ HC_FAKE_REPORT_PROCESSES: processes });
    const refused = s.done();
    assert.equal(refused.code, 2, refused.err);
    assert.match(refused.err, /^am: Only a verified am worker/);
    assert.deepEqual(s.retirement(), []);
  });
}

test("worker caller proof uses real ps to find its descendant (skips only without /bin/ps)",
  { skip: !existsSync("/bin/ps") }, async (t) => {
    const token = randomUUID();
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()", token],
      { stdio: ["pipe", "ignore", "ignore"] });
    const unrelated = spawn(process.execPath, ["-e", "process.stdin.resume()"],
      { stdio: ["pipe", "ignore", "ignore"] });
    t.after(() => { child.kill(); unrelated.kill(); });
    await Promise.all([once(child, "spawn"), once(unrelated, "spawn")]);
    const helperPid = process.ppid;
    assert.ok(await workerCallerProven(process.pid, token, helperPid));
    assert.equal(await workerCallerProven(unrelated.pid, token, helperPid), false);
  });

test("worker done ignores K2 when the caller puts a planted gh first on PATH", (t) => {
  const s = doneScene(t);
  const planted = join(s.root, "planted");
  const hit = join(planted, "ran");
  mkdirSync(planted);
  exe(join(planted, "gh"), `#!/bin/sh\ntouch "${hit}"\necho '{"number":999}'\n`);
  writeFileSync(join(s.root, "gh.json"), '{"number":42}');
  const result = s.done(s.input, { env: { PATH: `${planted}:${s.env.PATH}` } });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.json().pr, 42);
  assert.equal(existsSync(hit), false);
});

test("worker done ignores K3 when the caller chooses a copied app home and forged lead", (t) => {
  const s = doneScene(t);
  const copy = join(s.root, "copied-app");
  cpSync(s.app, copy, { recursive: true });
  const ledger = join(copy, "automagik-herdr/workers.jsonl");
  const forged = s.ledger().map((row) => row.terminal === s.terminal
    ? { ...row, branch: "forged-branch", lead: ID.cap } : row);
  writeFileSync(ledger, forged.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const copies = readFileSync(ledger, "utf8");
  const result = s.done(s.input, { env: { HERDR_APP_HOME: copy } });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.json().branch, s.branch);
  assert.equal(readFileSync(ledger, "utf8"), copies);
  assert.deepEqual(s.hcState().sent.map(({ to }) => to), ["t1"]);
  assert.ok(s.ledger().some((row) => row.event === "end" && row.terminal === s.terminal));
});

test("worker done ignores K4 when caller AM_HOME has an expired report", (t) => {
  const s = doneScene(t);
  const amHome = join(s.root, "caller-am");
  const reports = join(amHome, "projects", "proj", "reports");
  mkdirSync(reports, { recursive: true });
  const old = join(reports, "old.md");
  writeFileSync(old, "Keep me");
  const stamp = new Date(Date.now() - 40 * 86_400_000);
  utimesSync(old, stamp, stamp);
  const result = s.done(s.input, { env: { AM_HOME: amHome } });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.json().report, s.report);
  assert.deepEqual(readdirSync(dirname(reports)), ["reports"]);
  assert.deepEqual(readdirSync(reports), ["old.md"]);
  assert.equal(readFileSync(old, "utf8"), "Keep me");
});

test("worker done points a worker without a core-local start row to am worker kill", (t) => {
  const s = doneScene(t);
  s.helperEnv({ HERDR_APP_HOME: undefined });
  const result = s.done();
  assert.equal(result.code, 2, result.err);
  assert.match(result.err, /^am: No worker launch.*am worker kill <pane>\.\n$/);
  assert.equal(s.pane().state, "live");
  assert.deepEqual(s.retirement(), []);
});

test("worker done uses the core login's default app home and AM_HOME", (t) => {
  const s = doneScene(t);
  const defaultApp = join(s.env.HOME, ".config", "herdr-app");
  cpSync(join(s.app, "automagik-herdr"), join(defaultApp, "automagik-herdr"), { recursive: true });
  s.helperEnv({ HERDR_APP_HOME: undefined, AM_HOME: undefined });
  const result = s.done();
  const report = join(s.env.HOME, ".automagik", "projects", "proj", "reports", s.name + ".md");
  assert.equal(result.code, 0, result.err);
  assert.equal(result.json().report, report);
  assert.equal(readFileSync(report, "utf8"), "# Finished\n");
  assert.equal(s.ledger().some(({ event }) => event === "end"), false);
});

test("worker done hands off app-home writes and reports acceptance before kill", async (t) => {
  const s = doneScene(t);
  // Include Git and the fixture tools only. The core has no node on PATH.
  symlinkSync(gitBin, join(s.root, "bin", "git"));
  s.helperEnv({ PATH: join(s.root, "bin") });
  const ack = join(s.root, "receipt");
  // Keep the permission restriction on the worker CLI, as Codex confines its shell.
  // The fake local core exec launches its own process without those permissions.
  exe(join(s.root, "bin/hc"), `#!/bin/sh
unset NODE_OPTIONS
if [ "$1" = exec ] && [ -f "${s.input}" ]; then
  mv "${s.input}" "${s.input}.hidden" || exit 89
fi
if [ "$1" = kill ]; then
  for tries in 1 2 3 4 5; do
    [ -f "${ack}" ] && break
    sleep 0.1
  done
  [ -f "${ack}" ] || exit 88
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const permissions = "--permission --allow-fs-read=* --allow-child-process";
  const probe = spawnSync(process.execPath, ["-e",
    "require('node:fs').mkdirSync(process.argv[1])", join(s.app, "blocked")],
  { env: { ...s.env, NODE_OPTIONS: permissions }, encoding: "utf8" });
  assert.match(probe.stderr, /ERR_ACCESS_DENIED/);
  const child = s.spawnCli(["worker", "done", "--report", s.input], {
    from: s.terminal, env: { AM_HOME: s.amHome, NODE_OPTIONS: permissions, NODE_NO_WARNINGS: "1" },
  });
  let receipt = "", err = "";
  child.stdout.on("data", (chunk) => {
    receipt += chunk;
    if (receipt.includes("Report hand-over accepted.")) writeFileSync(ack, receipt);
  });
  child.stderr.on("data", (chunk) => { err += chunk; });
  const status = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(status, 0, err);
  assert.equal(receipt.trim(), `Report hand-over accepted. Saved at ${s.report}.`);
  assert.equal(readFileSync(s.report, "utf8"), "# Finished\n");
  assert.equal(readFileSync(s.input + ".hidden", "utf8"), "# Finished\n");
  assert.equal(s.pane(), undefined);
  const coreExec = s.calls().find((call) => call[0] === "exec");
  assert.ok(Number(coreExec[4]) > 120 && Number(coreExec[4]) <= 125);
  assert.deepEqual(coreExec.filter((_, index) => index !== 4).slice(0, -2),
    ["exec", "-i", "--json", "--timeout", "--",
      process.execPath, "--input-type=module", "-e"]);
  assert.equal(coreExec.length, 11);
  assert.match(coreExec.at(-2), /startWorkerRetirement/);
  const [core, terminal, created, token, deadline] = JSON.parse(coreExec.at(-1));
  assert.deepEqual([core, terminal, created], ["fakecore0000", s.terminal,
    s.ledger().find((row) => row.event === "start" && row.terminal === s.terminal).created_ms]);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(deadline) && deadline > Date.now());
});

test("SIGINT at worker report acceptance leaves the pane open after confirmed delivery", async (t) => {
  const s = doneScene(t);
  const interrupt = join(s.root, "interrupt-acceptance.mjs");
  writeFileSync(interrupt, `import { writeSync } from "node:fs";
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (text, ...args) => {
  if (!text.startsWith("Report hand-over accepted.")) return write(text, ...args);
  writeSync(1, text);
  process.kill(process.pid, "SIGINT");
  return true;
};
`);
  const child = s.spawnCli(["worker", "done", "--report", s.input], {
    from: s.terminal, env: { NODE_OPTIONS: "--import=" + interrupt },
  });
  let stdout = "";
  child.stdout.on("data", (data) => { stdout += data; });
  const [code, signal] = await once(child, "close");
  assert.equal(code, null);
  assert.equal(signal, "SIGINT");
  assert.match(stdout, /Report hand-over accepted/);
  assert.equal(s.hcState().sent?.length ?? 0, 1);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send"]);
  assert.equal(s.pane()?.state, "live");
});

test("worker done hands over 64 KiB with TCP refused and neither side listening", (t) => {
  const s = doneScene(t);
  const deny = join(s.root, "no-report-sockets.mjs");
  writeFileSync(deny, `import net from "node:net";
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (arg, ...args) {
  const endpoint = Array.isArray(arg) ? arg[0] : arg;
  if (typeof endpoint === "number" || (typeof endpoint === "object" && !endpoint.path)) {
    throw new Error("Report transport attempted a TCP connection");
  }
  return connect.call(this, arg, ...args);
};
net.Server.prototype.listen = function () {
  throw new Error("Report transport opened a listening socket");
};
`);
  s.helperEnv({ NODE_OPTIONS: `${s.loginEnv.NODE_OPTIONS} --import=${deny}` });
  const bytes = Buffer.alloc(64 * 1024, 0xff);
  bytes.write("# Binary report\n");
  writeFileSync(s.input, bytes);
  const result = s.done(s.input, { env: { NODE_OPTIONS: "--import=" + deny } });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.json().accepted, true);
  assert.deepEqual(readFileSync(s.report), bytes);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill", "rm"]);
});

test("worker done retires when hc exec reaps detached descendants at exit", (t) => {
  const s = doneScene(t);
  s.patch({ status: { state: "working" } });
  const childPid = join(s.root, "exec-child.pid");
  s.helperEnv({ HC_FAKE_EXEC_CHILD: childPid });
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1" = exec ]; then
  reply=$("${process.execPath}" "${FAKE_HC}" "$@") || exit $?
  if [ -s "${childPid}" ]; then
    read -r child < "${childPid}"
    kill -KILL "$child" || exit 89
    rm -- "${childPid}"
  fi
  printf '%s\\n' "$reply"
else
  exec "${process.execPath}" "${FAKE_HC}" "$@"
fi
`);
  const result = s.done();
  assert.equal(readFileSync(s.report, "utf8"), "# Finished\n");
  assert.equal(result.json().accepted, true);
  assert.equal(result.code, 0, result.err);
  assert.equal(s.pane(), undefined);
  const watchers = s.runs().filter((call) =>
    call.at(-2)?.includes("import { runWorkerReportRetirement }"));
  assert.deepEqual(watchers.map((call) => call.slice(1, 6)),
    [["--bg", "--json", "--rm", "--no-parent", "--"]]);
  assert.ok(watchers[0].includes(`HC_SOCKET=${s.env.HC_SOCKET}`),
    "the core-owned watcher needs an explicit override for the verified socket");
  assert.deepEqual(s.ledger().filter(({ event }) => event === "end").map(({ terminal }) =>
    terminal), [s.terminal]);
});

test("worker report deadline covers a sixteen-second watcher startup", (t) => {
  const s = doneScene(t);
  const answered = join(s.root, "watcher-answered");
  const clock = runClock(answered, 16_000);
  s.helperEnv({ ...clock, NODE_OPTIONS: `${s.loginEnv.NODE_OPTIONS} ${clock.NODE_OPTIONS}` });
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(answered));
  assert.equal(s.pane(), undefined);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill", "rm"]);
  assert.equal(s.ledger().filter(({ event }) => event === "end").length, 1);
});

test("worker report withdraws its receipt when preparation used up the deadline", (t) => {
  const s = doneScene(t);
  const dir = join(s.app, "automagik-herdr/locks");
  const deadline = Date.now() + 120_000;
  const identity = ["fakecore0000", s.terminal, s.pane().created_ms, s.callerToken, deadline];
  const header = { state: "done", source: s.input, identity: "fixture",
    bytes: 11, secret: s.secret };
  const { ticket } = reportExec(s, "startWorkerRetirement", identity,
    Buffer.from(JSON.stringify(header) + "\n# Finished\n"));
  assert.ok(ticket);
  const clock = join(s.root, "expired-report-clock.mjs");
  writeFileSync(clock, `Date.now = () => ${deadline};\n`);
  s.helperEnv({ NODE_OPTIONS: `${s.loginEnv.NODE_OPTIONS} --import=${clock}` });
  const reply = confirmReportHelper(s, ticket, true);
  assert.match(reply.error ?? "", /hand-in timed out/);
  assert.equal(s.pane()?.state, "live");
  assert.deepEqual(s.retirement(), []);
  assert.equal(s.ledger().filter(({ event }) => event === "end").length, 0);
  assert.deepEqual(readdirSync(dir), []);
});

test("worker report never acknowledges a reply received after the deadline", (t) => {
  const s = doneScene(t);
  const expired = join(s.root, "deadline-passed");
  const clock = join(s.root, "report-client-clock.mjs");
  writeFileSync(clock, `
import { existsSync } from "node:fs";
const now = Date.now;
Date.now = () => now() + (existsSync(${JSON.stringify(expired)}) ? 121_000 : 0);
`);
  exe(join(s.root, "bin", "hc"), `#!/bin/sh
case "$1:$*" in
  exec:*'await startWorkerRetirement'*)
    "${process.execPath}" "${FAKE_HC}" "$@" || exit $?
    : > "${expired}"
    ;;
  *) exec "${process.execPath}" "${FAKE_HC}" "$@" ;;
esac
`);
  const r = s.done(s.input, { env: { NODE_OPTIONS: "--import=" + clock } });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /The worker report hand-in timed out/);
  assert.equal(r.out, "");
  assert.equal(existsSync(s.report), false);
  assert.equal(s.pane()?.state, "live");
  assert.deepEqual(s.retirement(), []);
  assert.ok(s.ledger().every(({ event }) => event !== "end"));
  assert.deepEqual(readdirSync(join(s.app, "automagik-herdr/locks")), []);
});

test("worker report withdraws its receipt when confirmation cannot reach the helper", (t) => {
  const s = doneScene(t);
  exe(join(s.root, "bin/hc"), `#!/bin/sh
case "$1:$*" in
  exec:*'await confirmWorkerRetirement'*)
    data=$(cat)
    case "$data" in *'"action":"deliver"'*) exit 90 ;; esac
    printf '%s' "$data" | "${process.execPath}" "${FAKE_HC}" "$@"
    exit $?
    ;;
esac
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.done();
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /did not confirm delivery/);
  assert.equal(r.out, "");
  assert.equal(existsSync(s.report), false);
  assert.equal(s.pane()?.state, "live");
  assert.deepEqual(s.retirement(), []);
  assert.deepEqual(readdirSync(join(s.app, "automagik-herdr/locks")), []);
});

test("worker report preparation reaps an abandoned launch's expired files", (t) => {
  const s = doneScene(t);
  const dir = join(s.app, "automagik-herdr/locks");
  mkdirSync(dir, { recursive: true });
  const abandoned = "worker-done-tabc-123.lock";
  const dead = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(dead.status, 0);
  for (const name of [abandoned, `${abandoned}.receipt`, `${abandoned}.${randomUUID()}.result`]) {
    const path = join(dir, name);
    writeFileSync(path, `${dead.pid} ${randomUUID()}`, { mode: 0o600 });
    utimesSync(path, 1, 1);
  }
  const { ticket } = startReportHelper(s);
  assert.ok(ticket);
  assert.deepEqual(confirmReportHelper(s, ticket, false), { warnings: [] });
  assert.deepEqual(readdirSync(dir), []);
});

test("worker report cleanup preserves receipts after a live holder misses heartbeats", (t) => {
  const s = doneScene(t);
  const dir = join(s.app, "automagik-herdr/locks");
  mkdirSync(dir, { recursive: true });
  const lock = "worker-done-tabc-123.lock";
  const receipt = `${lock}.receipt`;
  s.helperEnv({ AUTOMAGIK_HERDR_LOCK_STALE_MS: "100" });
  const token = `${process.pid} ${randomUUID()}`;
  const missedHeartbeat = new Date(Date.now() - 150);
  for (const name of [lock, receipt]) {
    const path = join(dir, name);
    writeFileSync(path, token, { mode: 0o600 });
    utimesSync(path, missedHeartbeat, missedHeartbeat);
  }
  const { ticket } = startReportHelper(s);
  assert.ok(ticket);
  assert.deepEqual(confirmReportHelper(s, ticket, false), { warnings: [] });
  assert.deepEqual(readdirSync(dir).sort(), [lock, receipt]);
  assert.equal(readFileSync(join(dir, receipt), "utf8"), token);
});

test("worker report reclaims an expired lock after its holder PID is reused", (t) => {
  const s = doneScene(t);
  const dir = join(s.app, "automagik-herdr/locks");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, `worker-done-${s.terminal}-${s.pane().created_ms}.lock`);
  const oldBirth = process.platform === "linux"
    ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() + ":0"
    : "0";
  const staleToken = `${process.pid} ${randomUUID()} ${oldBirth}`;
  writeFileSync(lock, staleToken, { mode: 0o600 });
  utimesSync(lock, 1, 1);
  const reply = startReportHelper(s);
  assert.ok(reply.ticket, reply.error);
  assert.match(readFileSync(lock, "utf8"), /^\d+ [\da-f-]+ \S+$/);
  assert.deepEqual(confirmReportHelper(s, reply.ticket, false), { warnings: [] });
  assert.deepEqual(readdirSync(dir), []);
});

test("worker report reclaims an expired two-field lock after PID reuse", (t) => {
  const s = doneScene(t);
  const dir = join(s.app, "automagik-herdr/locks");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, `worker-done-${s.terminal}-${s.pane().created_ms}.lock`);
  writeFileSync(lock, `${process.pid} ${randomUUID()}`, { mode: 0o600 });
  utimesSync(lock, 1, 1);
  const reply = startReportHelper(s);
  assert.ok(reply.ticket, reply.error);
  assert.deepEqual(confirmReportHelper(s, reply.ticket, false), { warnings: [] });
  assert.deepEqual(readdirSync(dir), []);
});

test("worker report creation interrupted during write leaves no empty lock", (t) => {
  const s = doneScene(t);
  const dir = join(s.app, "automagik-herdr/locks");
  const lock = join(dir, `worker-done-${s.terminal}-${s.pane().created_ms}.lock`);
  const hook = join(s.root, "interrupt-lock-write.mjs");
  writeFileSync(hook, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const lock = ${JSON.stringify(lock)};
const write = fs.writeFileSync;
fs.writeFileSync = (path, data, options) => {
  if (path === lock || (String(path).startsWith(lock + ".") && path.endsWith(".tmp"))) {
    write(path, "", options);
    process.kill(process.pid, "SIGKILL");
  }
  return write(path, data, options);
};
syncBuiltinESMExports();
`);
  s.helperEnv({ NODE_OPTIONS: `${s.loginEnv.NODE_OPTIONS} --import=${hook}` });
  const interrupted = s.done();
  assert.notEqual(interrupted.code, 0);
  assert.ok(readdirSync(dir).some((name) => name.startsWith("worker-done-")),
    "the process reached lock creation");
  assert.equal(existsSync(lock), false, "an interrupted writer published an empty lock");
  s.helperEnv();
  const retry = s.done();
  assert.equal(retry.code, 0, retry.err);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill", "rm"]);
});

function reportBarrierScript(ready, release) {
  return `touch "${ready}"
for i in $(seq 1 1500); do [ ! -f "${release}" ] || break; sleep 0.01; done
[ -f "${release}" ]
`;
}

test("worker report reclaimers cannot move a newly acquired live lock", async (t) => {
  const s = doneScene(t);
  const dir = join(s.app, "automagik-herdr/locks");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, `worker-done-${s.terminal}-${s.pane().created_ms}.lock`);
  const dead = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(dead.status, 0);
  const staleToken = `${dead.pid} ${randomUUID()}`;
  for (const path of [lock, lock + ".receipt"]) {
    writeFileSync(path, staleToken);
    utimesSync(path, 1, 1);
  }
  const paused = join(s.root, "reclaim-paused");
  const competing = join(s.root, "reclaim-competing");
  const release = join(s.root, "reclaim-release");
  const continued = join(s.root, "reclaim-continued");
  const replaced = join(s.root, "reclaim-moved-live");
  const hook = join(s.root, "race-lock.mjs");
  writeFileSync(hook, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const [lock, stale, paused, competing, release, replaced, continued] =
  ${JSON.stringify([lock, staleToken, paused, competing, release, replaced, continued])};
const { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } = fs;
const delay = new Int32Array(new SharedArrayBuffer(4));
let first = false;
fs.readFileSync = (path, ...args) => {
  const value = readFileSync(path, ...args);
  if (path === lock && value === stale && !existsSync(paused)) {
    first = true;
    writeFileSync(paused, "");
    const end = Date.now() + 30_000;
    while (!existsSync(release) && Date.now() < end) Atomics.wait(delay, 0, 0, 10);
    if (!existsSync(release)) throw new Error("reclaim barrier never released");
    writeFileSync(continued, "");
  }
  return value;
};
function checkRemoval(path) {
  if (!first || path !== lock) return;
  let contents;
  try { contents = readFileSync(lock, "utf8"); } catch {}
  if (contents && contents !== stale && !contents.startsWith(process.pid + " ")) {
    writeFileSync(replaced, contents);
  }
}
fs.renameSync = (from, to) => {
  if (!first && to === lock + ".claim" && existsSync(to)) writeFileSync(competing, "");
  checkRemoval(from);
  return renameSync(from, to);
};
fs.unlinkSync = (path) => { checkRemoval(path); return unlinkSync(path); };
syncBuiltinESMExports();
`);
  const acquired = join(s.root, "reclaim-acquired");
  const finish = join(s.root, "reclaim-finish");
  writeFileSync(join(s.root, "gh-hook.sh"), reportBarrierScript(acquired, finish));
  s.helperEnv({ NODE_OPTIONS: `${s.loginEnv.NODE_OPTIONS} --import=${hook}` });
  const done = () => s.cliAsync(["worker", "done", "--report", s.input], { from: s.terminal });
  const waitFor = async (...paths) => {
    const deadline = Date.now() + 20_000;
    while (!paths.some(existsSync) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(paths.some(existsSync), paths.join(" or "));
  };
  const first = done();
  let second;
  try {
    await waitFor(paused);
    second = done();
    await waitFor(competing, acquired);
    writeFileSync(release, "");
    await waitFor(continued);
  } finally {
    writeFileSync(release, "");
    writeFileSync(finish, "");
    await Promise.all([first, second]);
  }
  assert.equal(existsSync(replaced), false, "a reclaimer moved another helper's live lock");
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill", "rm"]);
});

test("worker report watcher startup failure releases its lock and receipt", (t) => {
  const s = doneScene(t);
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1" = run ]; then exit 89; fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.done();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /Couldn't start report retirement/);
  assert.equal(s.pane()?.state, "live");
  assert.deepEqual(readdirSync(join(s.app, "automagik-herdr/locks")), []);
});

test("worker done says why the outside helper cannot start and keeps the report and pane", (t) => {
  const s = doneScene(t);
  hcStateExtra(s, { localExec: false });
  const r = s.done();
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /^am: The local core could not start .* am worker kill <pane>\.\n$/);
  assert.equal(r.out, "");
  assert.equal(readFileSync(s.input, "utf8"), "# Finished\n");
  assert.equal(existsSync(s.report), false);
  assert.equal(s.pane().state, "live");
  assert.deepEqual(s.retirement(), []);
});

test("worker done refuses bot seats, unlabeled terminals and a worker label without a launch", (t) => {
  const s = doneScene(t);
  for (const from of ["t1", "t2", null]) {
    const r = s.done(s.input, { from });
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /am worker kill <pane>/);
  }
  const state = s.hcState();
  state.terminals.find((p) => p.address === "t2").labels = { [WORKER_OF_LABEL]: ID.dev };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  assert.equal(s.done(s.input, { from: "t2" }).code, 2);
  assert.deepEqual(s.retirement(), []);
  assert.equal(existsSync(s.reports), false);
});

test("worker done rejects a registered worker with changed ownership, generation or bot label", (t) => {
  const s = doneScene(t);
  const original = s.pane();
  for (const patch of [
    { labels: {} },
    { labels: { ...original.labels, [WORKER_OF_LABEL]: ID.cap } },
    { created_ms: original.created_ms + 1 },
    { labels: { ...original.labels, bot: ID.dev } },
  ]) {
    s.patch({ ...original, ...patch });
    assert.equal(s.done().code, 2);
    assert.equal(s.pane().state, "live");
  }
  assert.deepEqual(s.retirement(), []);
});

test("worker done refuses a worker that the attach ledger binds as a bot", (t) => {
  const s = doneScene(t);
  const row = {
    v: 1, event: "attach", bot: ID.cap, project: s.project, terminal: s.terminal,
    core: "fakecore0000", created_ms: s.pane().created_ms, machine: null,
    at: new Date().toISOString(), by: "attach",
  };
  appendFileSync(join(s.app, "automagik-herdr/attach.jsonl"), `${JSON.stringify(row)}\n`);
  assert.equal(s.done().code, 2);
  assert.deepEqual(s.retirement(), []);
});

test("worker report helper requires the core's attach ledger", (t) => {
  const s = doneScene(t);
  rmSync(join(s.app, "automagik-herdr", "attach.jsonl"));
  const reply = startReportHelper(s);
  assert.equal(reply.code, 2);
  assert.match(reply.error, /core's Herdr app home has no readable attach ledger/);
});

test("worker done refuses a pane whose cwd differs from the ledger worktree", (t) => {
  const s = doneScene(t);
  s.patch({ cwd: s.project });
  assert.equal(s.done().code, 2);
  assert.equal(s.pane().state, "live");
  assert.equal(existsSync(s.report), false);
});

test("worker done refuses a socket different from the pane endpoint", (t) => {
  const s = doneScene(t);
  const r = s.done(s.input, { env: { HC_TERMINAL_SOCKET: join(s.root, "different.sock") } });
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /verified am worker/);
  assert.equal(s.calls().some(([verb]) => verb === "exec"), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker done refuses a readable report without the .md extension before handing off", (t) => {
  const s = doneScene(t);
  const source = join(s.root, "report.txt");
  writeFileSync(source, "# Readable\n");
  const r = s.done(source);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /readable .md file/);
  assert.equal(s.calls().some(([verb]) => verb === "exec"), false);
  assert.equal(readFileSync(source, "utf8"), "# Readable\n");
});

test("worker done leaves the input and pane when the outside worktree check refuses", (t) => {
  const s = doneScene(t);
  const source = join(s.worktree, "input.md");
  writeFileSync(source, "# Keep me\n");
  exe(join(s.root, "bin/git"), `#!/bin/sh
case " $* " in
  *" worktree list --porcelain "*) printf 'worktree %s\n' "${s.project}"; exit 0 ;;
esac
exec "${gitBin}" "$@"
`);
  const r = s.done(source, { state: "blocked" });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /^am: Couldn't verify the worker's worktree. Nothing was ended.\n$/);
  assert.equal(r.out, "");
  assert.equal(readFileSync(source, "utf8"), "# Keep me\n");
  assert.equal(s.pane().state, "live");
  assert.equal(existsSync(s.report), false);
  assert.deepEqual(s.retirement(), []);
});

test("worker done keeps a report file replaced between reading and removal", (t) => {
  const s = doneScene(t);
  const source = join(s.worktree, "replace.md");
  writeFileSync(source, "# Original\n");
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1" = kill ]; then
  printf '# Replaced\n' > "${source}.new" && mv "${source}.new" "${source}" || exit 88
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.done(source, { state: "blocked" });
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(s.report, "utf8"), "# Original\n");
  assert.equal(readFileSync(source, "utf8"), "# Replaced\n");
});

test("worker done refuses when the source equals the save destination", (t) => {
  const s = doneScene(t);
  const amHome = join(s.root, "reports-home");
  const projectHome = join(amHome, "projects", "proj");
  const report = join(projectHome, "reports", s.name + ".md");
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(report, "# Existing\n");
  const before = statSync(report);
  s.helperEnv({ AM_HOME: amHome });
  const r = s.done(report, { state: "blocked" });
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /outside its save destination/);
  assert.equal(readFileSync(report, "utf8"), "# Existing\n");
  assert.equal(statSync(report).ino, before.ino);
  assert.equal(existsSync(join(projectHome, "project.json")), false);
  assert.deepEqual(s.retirement(), []);
  assert.equal(s.pane().state, "live");
});

test("worker done does not end a pane after losing its report lock token", (t) => {
  const s = doneScene(t);
  const locks = join(s.app, "automagik-herdr/locks");
  const lock = join(locks, `worker-done-${s.terminal}-${s.pane().created_ms}.lock`);
  const watching = join(s.root, "watching");
  exe(join(s.root, "bin/hc"), `#!/bin/sh
[ "$1" != run ] || : > "${watching}"
if [ "$1" = ls ] && [ -e "${watching}" ]; then
  "${process.execPath}" "${FAKE_HC}" "$@" && printf 'other token' > "${lock}"
  exit $?
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.done();
  assert.equal(r.code, 1, r.err);
  assert.equal(readFileSync(lock, "utf8"), "other token");
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send"]);
  assert.ok(s.ledger().every(({ event }) => event !== "end"));
  assert.equal(s.pane().state, "live");
});

test("worker done will not look up its own terminal as a candidate lead", (t) => {
  const s = doneScene(t);
  const broken = { v: 1, event: "attach", bot: ID.dev, project: s.project,
    terminal: s.terminal, core: "fakecore0000", created_ms: s.pane().created_ms + 1,
    machine: null, at: new Date().toISOString(), by: "attach" };
  appendFileSync(join(s.app, "automagik-herdr/attach.jsonl"), `${JSON.stringify(broken)}\n`);
  const r = s.done();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /lead was not told/);
  const calls = s.calls();
  const isConfirmation = (call) => call[0] === "exec"
    && call.at(-2)?.includes("await confirmWorkerRetirement");
  const delivery = calls.slice(calls.findIndex(isConfirmation) + 1,
    calls.findLastIndex(isConfirmation));
  // Delivery reads the pane for caller proof and launch verification. The stale lead
  // binding must never cause another lookup of that same terminal.
  assert.equal(delivery.filter(([verb, address]) =>
    verb === "get" && address === s.terminal).length, 2);
  assert.deepEqual(s.retirement(), []);
  assert.equal(s.pane()?.state, "live");
});

test("worker done respects a socket bound to a different pane", (t) => {
  const s = doneScene(t);
  const state = s.hcState();
  state.boundTerminal = "t1";
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  assert.equal(s.done().code, 2);
  assert.deepEqual(s.retirement(), []);
  assert.equal(existsSync(s.report), false);
});

test("worker done requires a worker name that fits a report filename", (t) => {
  const s = doneScene(t);
  for (const name of [null, "../outside"]) {
    s.patch({ name });
    const r = s.done();
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /report filename/);
  }
  assert.deepEqual(s.retirement(), []);
  assert.equal(existsSync(s.reports), false);
});

test("worker done leaves Herdr's managed files alone", (t) => {
  const s = doneScene(t);
  const mods = join(s.app, "mods");
  const alias = join(s.root, "mods-alias");
  symlinkSync(mods, alias);
  s.helperEnv({ AM_HOME: join(alias, "am") });
  const r = s.done();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /outside Herdr's managed folders/);
  assert.equal(existsSync(join(mods, "am")), false);
  assert.deepEqual(s.retirement(), []);

  const layouts = join(s.app, "layouts");
  const projectHome = dirname(s.reports);
  s.helperEnv();
  mkdirSync(projectHome, { recursive: true });
  symlinkSync(projectHome, layouts);
  const managed = s.done();
  assert.equal(managed.code, 1, managed.err);
  assert.match(managed.err, /outside Herdr's managed folders/);
  assert.equal(existsSync(join(projectHome, "project.json")), false);
  unlinkSync(layouts);

  symlinkSync(s.worktree, layouts);
  const source = join(s.worktree, "report.md");
  writeFileSync(source, "# A shared path\n");
  const done = s.done(source, { state: "blocked" });
  assert.equal(done.code, 0, done.err);
  assert.equal(readFileSync(s.report, "utf8"), "# A shared path\n");
  assert.ok(existsSync(source), "the report under Herdr's layouts stays in place");
  assert.equal(readFileSync(source, "utf8"), "# A shared path\n");
});

test("worker done neither unlinks reports tracked in a nested repo nor changes that repo", (t) => {
  const s = doneScene(t);
  const nested = join(s.worktree, "nested");
  mkdirSync(nested);
  git(nested, "init", "-q");
  const source = join(nested, "report.md");
  writeFileSync(source, "# Nested\n");
  git(nested, "add", "report.md");
  git(nested, "commit", "-qm", "nested repo");
  const r = s.done(source, { state: "blocked" });
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(s.report, "utf8"), "# Nested\n");
  assert.equal(readFileSync(source, "utf8"), "# Nested\n");
  assert.equal(git(nested, "status", "--porcelain"), "");
});

test("worker done refuses a folder at the report path and leaves no temporary file", (t) => {
  const s = doneScene(t);
  mkdirSync(s.report, { recursive: true });
  const r = s.done();
  assert.equal(r.code, 1, r.err);
  assert.deepEqual(readdirSync(s.reports), [s.name + ".md"]);
  assert.equal(s.pane().state, "live");
  assert.equal(readFileSync(s.input, "utf8"), "# Finished\n");
});

test("worker done adopts an unmarked report folder and writes a private full-key marker", (t) => {
  const s = doneScene(t);
  mkdirSync(s.reports, { recursive: true });
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  const marker = join(dirname(s.reports), "project.json");
  assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), { key: s.project });
  assert.equal(statSync(marker).mode & 0o777, 0o600);
});

test("worker done gives one plain line for a broken marker or a file in place of a folder", (t) => {
  const s = doneScene(t);
  const projectHome = dirname(s.reports);
  mkdirSync(projectHome, { recursive: true });
  const marker = join(projectHome, "project.json");
  writeFileSync(marker, "{bad json", { mode: 0o600 });
  assert.equal(s.done().err, `am: Invalid project marker ${marker}.\n`);
  rmSync(projectHome, { recursive: true });
  writeFileSync(projectHome, "Keep me");
  assert.equal(s.done().err, `am: Couldn't create report folder ${projectHome}.\n`);
  assert.equal(readFileSync(projectHome, "utf8"), "Keep me");
  assert.deepEqual(s.retirement(), []);
});

for (const occupied of [false, true]) {
  test(`worker done checks the fallback project marker (occupied: ${occupied})`, (t) => {
    const s = doneScene(t);
    const base = dirname(s.reports);
    const suffix = createHash("sha256").update(s.project).digest("hex").slice(0, 12);
    const alternate = `${base}-${suffix}`;
    const forOtherProject = (dir) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "project.json"), JSON.stringify({ key: join(s.root, "other") }),
        { mode: 0o600 });
    };
    forOtherProject(base);
    if (occupied) forOtherProject(alternate);
    const r = s.done();
    if (occupied) {
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, /Project report folders collide/);
      assert.deepEqual(s.retirement(), []);
    } else {
      assert.equal(r.code, 0, r.err);
      assert.equal(r.json().report, join(alternate, "reports", s.name + ".md"));
      assert.deepEqual(JSON.parse(readFileSync(join(alternate, "project.json"), "utf8")),
        { key: s.project });
    }
    assert.deepEqual(JSON.parse(readFileSync(join(base, "project.json"), "utf8")),
      { key: join(s.root, "other") });
  });
}

test("worker done refuses symlinks in the report directory path and its marker", (t) => {
  const s = doneScene(t);
  const elsewhere = join(s.root, "elsewhere");
  mkdirSync(elsewhere);
  const alias = join(s.root, "state-alias");
  symlinkSync(elsewhere, alias);
  s.helperEnv({ AM_HOME: join(alias, "state") });
  assert.match(s.done().err, /symlink/);
  s.helperEnv();
  const base = dirname(s.reports);
  mkdirSync(base, { recursive: true });
  const marker = join(base, "project.json");
  const target = join(elsewhere, "marker.json");
  writeFileSync(target, JSON.stringify({ key: s.project }), { mode: 0o600 });
  symlinkSync(target, marker);
  assert.match(s.done().err, /verify private project marker/);
  unlinkSync(marker);
  symlinkSync(elsewhere, s.reports);
  assert.match(s.done().err, /symlink/);
  assert.equal(s.pane().state, "live");
  assert.deepEqual(s.retirement(), []);
  assert.deepEqual(readdirSync(elsewhere), ["marker.json"]);
});

for (const kind of ["nonregular", "nonmarkdown"]) {
  test(`worker done expiry keeps old ${kind} entries`, (t) => {
    const s = doneScene(t);
    mkdirSync(s.reports, { recursive: true });
    const file = join(s.reports, kind === "nonregular" ? "old.md" : "old.txt");
    if (kind === "nonregular") mkdirSync(file);
    else writeFileSync(file, "keep");
    const stamp = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(file, stamp, stamp);
    const r = s.done();
    assert.equal(r.code, 0, r.err);
    assert.equal(existsSync(file), true);
  });
}

test("worker done refuses a dirty tree, then blocked saves and unlinks the untracked report", (t) => {
  const s = doneScene(t);
  const file = join(s.worktree, "blocker.md");
  writeFileSync(file, "# Waiting for access\nMore information\n");
  const dirty = s.done(file);
  assert.equal(dirty.code, 1, dirty.err);
  assert.match(dirty.err, /uncommitted changes.*--state blocked/);
  assert.deepEqual(s.retirement(), []);
  assert.equal(existsSync(s.report), false);
  assert.equal(s.pane().state, "live");
  const r = s.done(file, { state: "blocked" });
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(s.worktree), true);
  assert.equal(s.pane(), undefined);
  const line = `[am] worker ${s.name} blocked · retirement pending · branch fix/report · report ${s.report}`
    + " · # Waiting for access";
  assert.deepEqual(s.hcState().sent, [{ to: "t1", text: line }]);
  const listed = s.cli(["workers", ID.dev, "--json"], { from: null });
  assert.equal(listed.code, 0, listed.err);
  const [worker] = listed.json();
  assert.deepEqual([worker.state, worker.report, worker.report_state], ["done", s.report, "blocked"]);
});

test("worker done keeps a tracked report and a failed PR lookup cannot stop retirement", (t) => {
  const s = doneScene(t);
  const file = join(s.worktree, "tracked.md");
  writeFileSync(file, "# Tracked\n");
  git(s.worktree, "add", "tracked.md");
  git(s.worktree, "commit", "-m", "track report");
  const r = s.done(file);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(s.report, "utf8"), "# Tracked\n");
  assert.equal(readFileSync(file, "utf8"), "# Tracked\n");
  assert.equal(Object.hasOwn(r.json(), "pr"), false);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill", "rm"]);
});

test("worker done refuses oversized reports and paths outside the allowed roots", (t) => {
  const s = doneScene(t);
  const outsideFile = join(s.root, "elsewhere.md");
  writeFileSync(outsideFile, "# Outside the allowed roots\n");
  writeFileSync(s.input, Buffer.alloc(64 * 1024 + 1));
  // Set the process temp folder to a sibling of the candidate so outside is genuinely outside.
  const temp = join(s.root, "allowed-temp");
  mkdirSync(temp);
  const opts = { env: { TMPDIR: temp } };
  const input = join(temp, "input.md");
  writeFileSync(input, "# Within the allowed roots\n");
  const pointsOut = join(temp, "points-out.md");
  const pointsIn = join(s.root, "points-in.md");
  symlinkSync(outsideFile, pointsOut);
  symlinkSync(input, pointsIn);
  for (const r of [
    s.done(outsideFile, opts), s.done(pointsOut, opts), s.done(pointsIn, opts), s.done(),
  ]) {
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /readable .md file up to 64 KiB/);
  }
  assert.equal(s.pane().state, "live");
  assert.deepEqual(s.retirement(), []);
});

test("worker done replaces and expires reports, wakes once and records the end", (t) => {
  const s = doneScene(t);
  withOrigin(s);
  const old = join(s.reports, "old.md"), kept = join(s.reports, "kept.md");
  const unrelated = join(dirname(s.reports), "keep.md");
  mkdirSync(s.reports, { recursive: true });
  for (const [path, days] of [[old, 31], [kept, 29], [unrelated, 31], [s.report, 60]]) {
    writeFileSync(path, "previous");
    const stamp = new Date(Date.now() - days * 86_400_000);
    utimesSync(path, stamp, stamp);
  }
  chmodSync(s.report, 0o644);
  writeFileSync(join(s.root, "gh.json"), '{"number":42}');
  const summary = "# " + "é".repeat(120);
  const body = `Draft note\r\n${summary}end\r\nSecond line\n`;
  writeFileSync(s.input, body);
  const bin = join(s.root, "bin/hc");
  const ledger = join(s.app, "automagik-herdr/workers.jsonl");
  exe(bin, `#!/bin/sh
case "$1" in
  send|kill|rm) cmp -s "${s.input}" "${s.report}" || exit 88 ;;
esac
case "$1" in
  send) [ ! -e "${old}" ] && ! grep -q '"event":"end"' "${ledger}" \\
    && grep -q '"event":"report"' "${ledger}" || exit 89 ;;
  rm) grep -q '"event":"end"' "${ledger}" || exit 90 ;;
esac
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(s.report, "utf8"), body);
  assert.equal(statSync(s.report).mode & 0o777, 0o600);
  assert.equal(existsSync(old), false);
  assert.equal(readFileSync(kept, "utf8"), "previous");
  assert.equal(readFileSync(unrelated, "utf8"), "previous");
  assert.equal(existsSync(s.input), true);
  assert.equal(existsSync(s.worktree), true);
  const header = `[am] worker ${s.name} done · retirement pending · branch fix/report · PR #42 · report ${s.report}`
    + " · ";
  const line = header + summary.slice(0, 240 - header.length);
  assert.equal(line.length, 240);
  assert.deepEqual(s.hcState().sent, [{ to: "t1", text: line }]);
  assert.deepEqual(s.retirement().map((call) => call.slice(0, 2)),
    [["send", "t1"], ["kill", s.terminal], ["rm", s.terminal]]);
  const end = s.ledger().find((row) => row.event === "end" && row.terminal === s.terminal);
  assert.equal(end.hc_reason, "killed");
  assert.ok(Date.now() - Date.parse(end.at) < 15 * 60_000);
  assert.equal(s.pane(), undefined);
  const reap = s.cli(["reap", "--json"], { from: null });
  assert.equal(reap.code, 0, reap.err);
  assert.equal(reap.json().waiting, 1);
  assert.equal(existsSync(s.worktree), true);
});

test("worker done removes its own helpers and leaves another bot's descendants listed", (t) => {
  const s = doneScene(t);
  const state = s.hcState();
  const child = (address, properties = {}) => ({
    ...term(address, { cwd: s.project }), parent: s.terminal, die_with_parent: true, ...properties,
  });
  state.terminals.push(child("t501"), child("t502", { labels: { [WORKER_OF_LABEL]: ID.cap } }),
    child("t503", { die_with_parent: false }), child("t504", { parent: "t503" }),
    child("t505", { parent: "t502" }));
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.retirement().filter(([verb]) => verb === "rm").map(([, address]) => address),
    ["t501", s.terminal]);
  const current = s.hcState().terminals;
  assert.equal(current.find((p) => p.address === "t502")?.state, "finished");
  assert.equal(current.find((p) => p.address === "t505")?.state, "finished");
  for (const address of ["t503", "t504"]) {
    assert.equal(current.find((p) => p.address === address)?.state, "live");
  }
});

test("worker done leaves one fallback line and a killable pane when retirement fails", (t) => {
  const s = doneScene(t);
  s.patch({ status: { state: "idle" } });
  const state = s.hcState();
  state.failKill = s.terminal;
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.done();
  assert.equal(r.code, 1, r.err);
  assert.equal(existsSync(s.report), true);
  assert.deepEqual(r.err.trim().split("\n"), [
    `am: Report saved at ${s.report}. Couldn't end ${s.terminal}. `
      + `Ask its bot to run am worker kill ${s.terminal}.`,
  ]);
  assert.equal(s.pane().state, "live");
  assert.equal(s.hcState().sent.length, 1);
  assert.match(s.hcState().sent[0].text, / done · retirement pending · branch /);
  const list = () => s.cli(["workers", ID.dev, "--json"], { from: null });
  const open = list();
  assert.equal(open.code, 0, open.err);
  assert.deepEqual(open.json().map(({ state, report, report_state }) => [state, report, report_state]),
    [["open", s.report, "done"]]);
  hcStateExtra(s, { failGet: [s.terminal] });
  const unreadable = list();
  assert.equal(unreadable.code, 1, unreadable.err);
  assert.deepEqual(unreadable.json().map(({ state, report, report_state }) => [state, report, report_state]),
    [["unknown", s.report, "done"]]);
  assert.match(unreadable.err, /Couldn't determine the state of 1 worker/);
  hcStateExtra(s, { failGet: [] });
  const again = s.done();
  assert.equal(again.code, 1, again.err);
  assert.equal(again.err, r.err);
  assert.equal(s.hcState().sent.length, 1);
  const refreshed = s.hcState();
  delete refreshed.failKill;
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(refreshed));
  const retry = s.done();
  assert.equal(retry.code, 0, retry.err);
  assert.equal(s.hcState().sent.length, 1);
  assert.equal(s.pane(), undefined);
  const closed = list();
  assert.equal(closed.code, 0, closed.err);
  assert.deepEqual(closed.json().map(({ state, report, report_state }) => [state, report, report_state]),
    [["done", s.report, "done"]]);
});

test("worker done keeps its saved report and pane when the lead refuses delivery", (t) => {
  const s = doneScene(t);
  const state = s.hcState();
  state.failSend = ["t1"];
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.done();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /Report saved at .* The hand-in is pending/);
  assert.equal(readFileSync(s.report, "utf8"), "# Finished\n");
  assert.equal(s.pane()?.state, "live");
  assert.ok(s.ledger().every(({ event }) => event !== "end"));
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send"]);
  assert.equal(s.hcState().sent, undefined);

  hcStateExtra(s, { failSend: [] });
  const retry = s.done();
  assert.equal(retry.code, 0, retry.err);
  assert.equal(s.pane(), undefined);
  assert.equal(s.hcState().sent.length, 1);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "send", "kill", "rm"]);
});

for (const expiresAt of ["lead lookup", "cleanup"]) {
  test(`worker done preserves notice-before-kill when the deadline expires during ${expiresAt}`, (t) => {
    const s = doneScene(t);
    const expired = join(s.root, "report-deadline-passed");
    const clock = join(s.root, "report-watcher-clock.mjs");
    writeFileSync(clock, `
import { existsSync } from "node:fs";
const args = process.argv[1]?.startsWith("[") ? JSON.parse(process.argv[1]) : [];
if (${expiresAt === "lead lookup" ? "args.length === 4" : 'typeof args[4] === "string"'}) {
  const now = Date.now;
  Date.now = () => now() + (existsSync(${JSON.stringify(expired)}) ? 121_000 : 0);
}
`);
    s.helperEnv({ NODE_OPTIONS: `${s.loginEnv.NODE_OPTIONS} --import=${clock}` });
    const at = expiresAt === "lead lookup" ? "get:t1" : `rm:${s.terminal}`;
    exe(join(s.root, "bin", "hc"), `#!/bin/sh
[ "$1:$2" != "${at}" ] || : > "${expired}"
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
    const r = s.done();
    assert.equal(readFileSync(s.report, "utf8"), "# Finished\n");
    if (expiresAt === "lead lookup") {
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, /The hand-in is pending/);
      assert.equal(s.pane()?.state, "live");
      assert.ok(s.ledger().every(({ event }) => event !== "end"));
      assert.deepEqual(s.retirement(), []);
    } else {
      assert.equal(r.code, 0, r.err);
      assert.equal(s.pane(), undefined);
      assert.equal(s.ledger().filter(({ event }) => event === "end").length, 1);
      assert.equal(s.hcState().sent?.length, 1);
      assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill", "rm"]);
    }
  });
}

test("worker done rechecks its generation after hand-over and before killing", (t) => {
  const s = doneScene(t);
  const change = patchWorkerPaneCommand(s, s.terminal, { created_ms: s.pane().created_ms + 1 });
  const watching = join(s.root, "watching");
  exe(join(s.root, "bin/hc"), `#!/bin/sh
[ "$1" != run ] || : > "${watching}"
if [ "$1" = ls ] && [ -e "${watching}" ]; then
  "${process.execPath}" "${FAKE_HC}" "$@" && ${change}
  exit $?
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.done();
  assert.equal(r.code, 1, r.err);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send"]);
  assert.equal(s.pane().state, "live");
});

test("worker done rechecks the core after hand-over and before killing", (t) => {
  const s = doneScene(t);
  const script = join(s.root, "change-core.mjs");
  writeFileSync(script, `import { readFileSync, writeFileSync } from "node:fs";
const file = ${JSON.stringify(s.env.HC_FAKE_STATE)};
const state = JSON.parse(readFileSync(file, "utf8"));
state.core = { id: "othercore0000", name: "other-core" };
writeFileSync(file, JSON.stringify(state));
`);
  const watching = join(s.root, "watching");
  exe(join(s.root, "bin/hc"), `#!/bin/sh
[ "$1" != run ] || : > "${watching}"
if [ "$1" = ls ] && [ -e "${watching}" ]; then
  "${process.execPath}" "${FAKE_HC}" "$@" && "${process.execPath}" "${script}"
  exit $?
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.done();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /Report saved at /);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send"]);
  assert.equal(s.pane().state, "live");
});

test("worker done resolves session leads through the worker ledger's bot", (t) => {
  const s = doneScene(t);
  const ledger = join(s.app, "automagik-herdr/workers.jsonl");
  const rows = s.ledger();
  const worker = rows.find((row) => row.terminal === s.terminal);
  worker.lead = "session-00000000-0000-4000-8000-000000000000";
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.retirement().map(([verb, address]) => [verb, address]),
    [["send", "t1"], ["kill", s.terminal], ["rm", s.terminal]]);
});

test("worker done strips terminal controls and bidi characters from the wake fields", (t) => {
  const s = doneScene(t);
  const ledger = join(s.app, "automagik-herdr/workers.jsonl");
  const rows = s.ledger();
  rows.find((row) => row.terminal === s.terminal).branch = "fix/re\u202eport";
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  writeFileSync(s.input, "# Re\x1bport\u2069 ready\u2028another line");
  const amHome = join(s.root, "am-\u200fhome");
  s.helperEnv({ AM_HOME: amHome });
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  const path = join(s.root, "am-home/projects/proj/reports", s.name + ".md");
  assert.deepEqual(s.hcState().sent, [{ to: "t1",
    text: `[am] worker ${s.name} done · retirement pending · branch fix/report · report ${path} · # Report ready` }]);
});

test("worker done uses only the first column-zero H1 outside fences in its summary and wake", async (t) => {
  const rows = [
    ["blank lines before a heading", "\n \r\n\u2069\nDraft note\n# A result\n", "# A result", true],
    ["no heading", "\n \r\n\u2069\nDraft note\n\n", undefined, true],
    ["inside fences, indented, or not H1", [
      "\t# Code", "  # Indented", "Prose\u2028# Same line", "~~~", "# Tilde fence", "~~~",
      "```md", "# Backtick fence", "```", "## Subheading", "# Real heading", "# Later heading",
    ].join("\n"), "# Real heading", false],
    ["Setext headings", "Hyphen heading\n---\n\nEquals heading\n===\n", undefined, false],
  ];
  for (const [name, body, summary, subprocess] of rows) {
    const s = doneScene(t);
    writeFileSync(s.input, body);
    const r = subprocess ? s.done() : await s.dispatch(["worker", "done", "--report", s.input, "--json"],
      { from: s.terminal, cwd: s.worktree, coreEnv: {} });
    assert.equal(r.code, 0, `${name}: ${r.err}`);
    assert.equal(r.json().summary, summary, name);
    const line = `[am] worker ${s.name} done · retirement pending · branch ${s.branch} · report ${s.report}`;
    assert.deepEqual(s.hcState().sent, [{ to: "t1", text: summary ? `${line} · ${summary}` : line }], name);
  }
});

for (const fullPathFits of [true, false]) {
  test(`worker done wakes the lead with a long report path (fits: ${fullPathFits})`, (t) => {
    const s = doneScene(t);
    const prefix = `[am] worker ${s.name} done · retirement pending · branch ${s.branch} · report `;
    const base = join(s.root, "a", "projects", "proj", "reports", s.name + ".md");
    const filler = fullPathFits ? 240 - prefix.length - base.length + 1 : 248;
    const amHome = join(s.root, "a".repeat(filler));
    s.helperEnv({ AM_HOME: amHome });
    const r = s.done();
    assert.equal(r.code, 0, r.err);
    const report = join(amHome, "projects", "proj", "reports", s.name + ".md");
    assert.equal(r.json().report, report);
    assert.deepEqual(s.hcState().sent, [{ to: "t1",
      text: prefix + (fullPathFits ? report : s.name + ".md"),
    }]);
  });
}

for (const kind of ["gone", "reused", "held"]) {
  test(`worker done stays pending when its lead is ${kind}`, (t) => {
    const s = doneScene(t);
    const state = s.hcState();
    const lead = state.terminals.find((p) => p.address === "t1");
    if (kind === "gone") state.terminals = state.terminals.filter((p) => p !== lead);
    if (kind === "reused") lead.created_ms += 1;
    if (kind === "held") lead.status = { state: "blocked" };
    writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
    const r = s.done();
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /The hand-in is pending. The lead was not told\./);
    assert.deepEqual(s.retirement(), []);
    assert.equal(s.pane()?.state, "live");
  });
}

test("worker done keeps a pane with changed identity at the removal recheck", (t) => {
  const s = doneScene(t);
  const state = s.hcState();
  state.afterKill = { terminal: s.terminal, patch: { created_ms: s.pane().created_ms + 1 } };
  // The kill result still identifies the worker originally checked.
  state.killReply = { [s.terminal]: {
    address: s.terminal, created_ms: s.pane().created_ms, state: "finished",
    reason: "killed", finished_ms: Date.now() + 60_000,
  } };
  state.afterKill.patch.finished_ms = state.killReply[s.terminal].finished_ms;
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill"]);
  assert.equal(s.pane().state, "finished");
});

test("worker done keeps a cascade child whose generation changed", (t) => {
  const s = doneScene(t);
  const state = s.hcState();
  state.terminals.push({ ...term("t501", { cwd: s.project }),
    parent: s.terminal, die_with_parent: true });
  state.afterKill = { terminal: "t501", patch: { created_ms: 2 } };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.retirement().map(([verb, address]) => [verb, address]),
    [["send", "t1"], ["kill", s.terminal], ["rm", s.terminal]]);
  assert.equal(s.hcState().terminals.find((p) => p.address === "t501")?.state, "finished");
});

test("worker done keeps the pane and source when the kill replies for another generation", (t) => {
  const s = doneScene(t);
  const source = join(s.worktree, "untracked-report.md");
  writeFileSync(source, "Keep me");
  const state = s.hcState();
  const changed = { created_ms: s.pane().created_ms + 1, finished_ms: Date.now() + 60_000 };
  state.afterKill = { terminal: s.terminal, patch: changed };
  state.killReply = { [s.terminal]: {
    address: s.terminal, state: "finished", reason: "killed", ...changed,
  } };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.done(source, { state: "blocked" });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill"]);
  assert.equal(s.pane().state, "finished");
  assert.ok(existsSync(source), "keep the source until this pane's kill is confirmed");
  assert.equal(readFileSync(source, "utf8"), "Keep me");
});

test("worker done keeps a pane whose finish reason changed at the removal recheck", (t) => {
  const s = doneScene(t);
  const state = s.hcState();
  const finished_ms = Date.now() + 60_000;
  state.afterKill = { terminal: s.terminal, patch: { reason: "exited", finished_ms } };
  state.killReply = { [s.terminal]: {
    address: s.terminal, created_ms: s.pane().created_ms, state: "finished",
    reason: "killed", finished_ms,
  } };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill"]);
  assert.equal(s.pane().state, "finished");
});

test("worker done leaves one manual removal line when hc refuses removal", (t) => {
  const s = doneScene(t);
  const state = s.hcState();
  state.failRm = s.terminal;
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.done();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.err.trim().split("\n"),
    [`am: ${s.terminal} was left listed. Run hc rm ${s.terminal}`]);
  assert.equal(s.pane().state, "finished");
});

test("concurrent worker done calls keep one report and send one wake", async (t) => {
  const s = doneScene(t);
  const second = join(s.root, "other-report.md");
  writeFileSync(second, "# Other outcome\n");
  const ready = join(s.root, "report-in-forge"), release = join(s.root, "release-forge");
  writeFileSync(join(s.root, "gh-hook.sh"), reportBarrierScript(ready, release));
  const done = (file) => s.cliAsync(["worker", "done", "--report", file, "--json"],
    { from: s.terminal, env: { AM_HOME: s.amHome } });
  const first = done(s.input);
  let other, results;
  try {
    await awaitWorkerState(() => existsSync(ready), "the first report holds its lock during the forge read");
    other = done(second);
    await awaitWorkerState(() => s.calls().filter((args) => args[0] === "exec"
      && args.some((word) => word.includes("await startWorkerRetirement"))).length === 2,
    "both callers requested report preparation");
  } finally {
    writeFileSync(release, "");
    results = await Promise.all([first, other]);
  }
  const [winner, loser] = results.sort((a, b) => a.code - b.code);
  assert.equal(winner.code, 0, winner.err);
  // A competing hand-in can exhaust its lock wait before the pane ends.
  if (loser.code === 1) assert.match(loser.err, /this worker's report .* is held by another am/);
  else assert.equal(loser.code, 2, loser.err);
  const result = JSON.parse(winner.out);
  assert.equal(readFileSync(s.report, "utf8"), `${result.summary}\n`);
  const text = `[am] worker ${s.name} done · retirement pending · branch fix/report · report ${s.report}`
    + ` · ${result.summary}`;
  assert.deepEqual(s.hcState().sent, [{ to: "t1", text }]);
  assert.deepEqual(s.retirement().map(([verb]) => verb), ["send", "kill", "rm"]);
});

test("worker kill reports a live reply without claiming it ended", (t) => {
  const s = scene(t);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(w.code, 0, w.err);
  const { terminal } = w.json();
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === terminal).status = { state: "idle" };
  state.killReply = { [terminal]: { address: terminal, state: "live" } };
  state.afterKill = { terminal, patch: { state: "live", reason: null, finished_ms: null } };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.cli(["worker", "kill", terminal]);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`${terminal} is still running`));
  assert.doesNotMatch(r.err, /hc rm/);
  assert.doesNotMatch(r.out, /\bended\b/);
  assert.equal(s.calls().some(([verb]) => verb === "rm"), false);
  assert.equal(s.hcState().terminals.find((pane) => pane.address === terminal)?.state, "live");
});

test("worker kill removes its cascading children and leaves already finished or outliving children", (t) => {
  const s = scene(t);
  const { terminal } = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === terminal).status = { state: "idle" };
  const child = (address, parent = terminal) => ({
    ...term(address, { cwd: s.project }), parent, die_with_parent: true,
  });
  state.terminals.push(child("t501"), child("t502", "t501"),
    { ...child("t503"), state: "finished", reason: "killed", finished_ms: 1 },
    { ...child("t504"), die_with_parent: false }, child("t505", "t504"));
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["worker", "kill", terminal, "--json"]);
  assert.equal(r.code, 0, r.err);
  const removed = s.calls().filter(([verb]) => verb === "rm").map(([, address]) => address);
  assert.deepEqual(removed, ["t502", "t501", terminal]);
  assert.deepEqual(s.hcState().terminals.filter((pane) => /^t50[1-5]$/.test(pane.address))
    .map((pane) => [pane.address, pane.state]), [["t503", "finished"], ["t504", "live"], ["t505", "live"]]);
});

test("worker kill does not inspect grandchildren under an outliving child", (t) => {
  const s = scene(t);
  bindIn(s, "t1", ID.dev, s.project);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(w.code, 0, w.err);
  const { terminal } = w.json();
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === terminal).status = { state: "idle" };
  state.terminals.push(
    { ...term("t501", { cwd: s.project }), parent: terminal, die_with_parent: false },
    { ...term("t502", { cwd: s.project }), parent: "t501", die_with_parent: true },
  );
  state.afterKill = { terminal: "t501", patch: {
    state: "finished", reason: "killed", finished_ms: Date.now() + 60_000,
  } };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.cli(["worker", "kill", terminal]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.calls().filter(([verb, address]) =>
    verb === "get" && ["t501", "t502"].includes(address)).map(([, address]) => address), ["t501"]);
  assert.equal(s.hcState().terminals.find((pane) => pane.address === "t501")?.state, "finished");
  assert.equal(s.hcState().terminals.find((pane) => pane.address === "t502")?.state, "live");
});

test("worker kill keeps cascading bot seats and another bot's workers listed", (t) => {
  const s = scene(t);
  bindIn(s, "t1", ID.dev, s.project);
  bindIn(s, "t4", ID.cap, s.project);
  const start = (task, from) => {
    const r = s.cli(["worker", task, "--branch", `fix/${task}`, "--json"], { from });
    assert.equal(r.code, 0, r.err);
    return r.json().terminal;
  };
  const terminal = start("parent", "t1");
  const foreign = start("foreign", "t4");
  const state = s.hcState();
  const pane = (address) => state.terminals.find((x) => x.address === address);
  pane(terminal).status = { state: "idle" };
  // The attach ledger still binds t4; the workers ledger still records Captain's launch.
  for (const address of ["t4", foreign]) {
    Object.assign(pane(address), { parent: terminal, die_with_parent: true, labels: {} });
  }
  state.terminals.push({
    ...term("t501", { cwd: s.project }), parent: terminal, die_with_parent: true,
    labels: { [WORKER_OF_LABEL]: ID.cap },
  });
  const bindChild = (child, app) => {
    bindIn({ app }, child.address, ID.main, child.cwd);
    state.terminals.push({ ...child, parent: terminal, die_with_parent: true });
  };
  const separate = join(s.root, "separate-app");
  bindChild({ ...term("t502", { cwd: s.project }),
    argv: ["/usr/bin/env", `HERDR_APP_HOME=${separate}`, "claude"] }, separate);
  const project = scratchProject(s.root, "child-project", { branch: "main", commit: true });
  bindChild(term("t503", { cwd: project }), join(project, ".herdr/app-home"));
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const r = s.cli(["worker", "kill", terminal]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.calls().filter(([verb]) => verb === "rm").map(([, address]) => address),
    [terminal]);
  for (const address of ["t4", foreign, "t501", "t502", "t503"]) {
    assert.equal(s.hcState().terminals.find((x) => x.address === address)?.state, "finished");
    const notices = r.err.split("\n").filter((line) => line.includes(address));
    assert.equal(notices.length, 1, r.err);
    assert.match(notices[0], /left listed/);
  }
});

function patchWorkerPaneCommand(s, terminal, patch) {
  const file = join(s.root, "change-worker-pane.mjs");
  writeFileSync(file, `import { readFileSync, writeFileSync } from "node:fs";
const file = ${JSON.stringify(s.env.HC_FAKE_STATE)};
const state = JSON.parse(readFileSync(file, "utf8"));
Object.assign(state.terminals.find((pane) => pane.address === ${JSON.stringify(terminal)}),
  ${JSON.stringify(patch)});
writeFileSync(file, JSON.stringify(state));
`);
  return `"${process.execPath}" "${file}"`;
}

test("worker kill reads its target again after gathering cascading children", (t) => {
  const s = scene(t);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(w.code, 0, w.err);
  const { terminal } = w.json();
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === terminal).status = { state: "idle" };
  state.terminals.push({ ...term("t501", { cwd: s.project }),
    parent: terminal, die_with_parent: true });
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const change = patchWorkerPaneCommand(s, terminal, { labels: { [WORKER_OF_LABEL]: ID.cap } });
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1" = get ] && [ "$2" = t501 ]; then ${change}; fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.cli(["worker", "kill", terminal]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /is another bot's worker/);
  assert.equal(s.calls().some(([verb]) => verb === "kill"), false);
  const pane = s.hcState().terminals.find((x) => x.address === terminal);
  assert.equal(pane.labels[WORKER_OF_LABEL], ID.cap);
  assert.equal(pane.state, "live");
});

test("worker kill #1129: a plain hc run child is refused whatever its parent says, and a worker that changes before the kill is not ended", (t) => {
  const s = scene(t);
  bindIn(s, "t1", ID.dev, s.project);
  const kills = () => s.calls().filter((c) => c[0] === "kill");
  const gets = (address) => s.calls().filter((c) => c[0] === "get" && c[1] === address).length;
  const edit = (address, change) => {
    const st = s.hcState();
    change(st.terminals.find((x) => x.address === address));
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  };
  // A plain child of the caller's own pane, its turn over: hc's parent is no proof of who started it.
  const st = s.hcState();
  st.terminals.push({ ...term("t7", { cwd: st.terminals[0].cwd }), parent: "t1" });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const plain = s.cli(["worker", "kill", "t7"]);
  assert.equal(plain.code, 1, plain.err);
  assert.match(plain.err, /t7 isn't a worker \(it has no worker\.of label\)\. Only the project's main bot can end a terminal started with plain hc run, and worker kill ends only a worker you started\. Nothing was ended\./);
  assert.deepEqual(kills(), []);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t7").state, "live", "the child is still there");

  // A worker that exits between the first look and the recheck: said, never killed.
  const one = s.cli(["worker", "fix the login form", "--branch", "feat/login", "--json"]);
  assert.equal(one.code, 0, one.err);
  const gone = one.json().terminal;
  edit(gone, (x) => { x.status = { state: "idle" }; x.exitAfterGets = 1; });
  const before = gets(gone);
  const exited = s.cli(["worker", "kill", gone]);
  assert.equal(exited.code, 0, exited.err);
  assert.match(exited.out, /has already ended \(finished\)/);
  assert.equal(gets(gone) - before, 2, "a first look and one recheck");
  assert.deepEqual(kills(), []);

  // A worker whose id is another terminal by the recheck: refused, never killed.
  const two = s.cli(["worker", "tidy the docs", "--branch", "feat/docs", "--json"]);
  assert.equal(two.code, 0, two.err);
  const reused = two.json().terminal;
  edit(reused, (x) => { x.status = { state: "idle" }; x.reuseAfterGets = 1; x.reuseCreated = 77; });
  const swapped = s.cli(["worker", "kill", reused]);
  assert.equal(swapped.code, 1, swapped.err);
  assert.match(swapped.err, new RegExp(`${reused} could not be confirmed as the same terminal\\. Nothing was ended\\.`));
  assert.deepEqual(kills(), []);
  assert.equal(s.hcState().terminals.find((x) => x.address === reused).state, "live");
});

test("worker: a bot with no worker field runs its own agent, with that agent's default model and effort", (t) => {
  const file = team();
  delete file.bots[2].worker;
  const s = scene(t, { file });
  const r = s.cli(["worker", "write the parser", "--branch", "feat/parser", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().agent, r.json().model, r.json().effort], ["claude", null, null]);
  const run = s.runs()[0];
  assert.deepEqual(freshClaude(after(run)), ["claude", "--permission-mode", "auto", "write the parser"]);
  assert.equal(labelsOf(run).some((l) => l.startsWith("worker.model=") || l.startsWith("worker.effort=")), false);
});

test("worker: a codex captain starts a Claude reviewer with --agent claude-code; its codex model stays behind", (t) => {
  const s = scene(t);
  const r = s.cli(["worker", "review PR 12", "--branch", "review/pr-12", "--agent", "claude-code", "--json"], { from: "t4" });
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual([out.agent, out.model, out.effort], ["claude", null, "high"]);
  assert.deepEqual(freshClaude(after(s.runs()[0])), ["claude", "--permission-mode", "auto", "--effort", "high", "review PR 12"]);
  assert.match(r.err, /worker model gpt-5\.5 is for codex; claude runs its own default/);
  assert.ok(labelsOf(s.runs()[0]).includes(`worker.of=${ID.cap}`));
});

// ---- Claude logins (#453): claude-logins.json read at each worker launch ----

test("worker #453: a Claude worker gets login 2's folder by value; a codex worker never reads the record; a bad record: login A, warned", (t) => {
  const s = scene(t);
  const two = join(s.root, "home", ".claude-2");
  mkdirSync(two);
  const record = join(s.app, "claude-logins.json");
  writeFileSync(record, JSON.stringify({ use: "2", logins: [{ id: "2", dir: two }] }));
  const r = s.cli(["worker", "review PR 12", "--branch", "review/pr-12", "--agent", "claude-code", "--json"], { from: "t4" });
  assert.equal(r.code, 0, r.err);
  const words = runArgv(s.runs()[0]);
  assert.deepEqual([words[0], words[2], words[3]], ["/usr/bin/env", `CLAUDE_CONFIG_DIR=${two}`, "claude"], words.join(" "));
  assert.match(words[1], /^PATH=/);
  assert.doesNotMatch(r.err, /claude-logins/);

  // Unreadable (a folder in its place): a codex worker neither reads nor warns; a Claude one starts on login A, warned.
  rmSync(record);
  mkdirSync(record);
  const codex = s.cli(["worker", "fix it", "--branch", "feat/codex", "--json"]);
  assert.equal(codex.code, 0, codex.err);
  const cw = runArgv(s.runs()[1]);
  assert.match(cw[1], /^PATH=/);
  assert.equal(cw[2], "codex");
  assert.ok(!cw.includes("-u") && !cw.some((w) => w.startsWith("CLAUDE_CONFIG_DIR")), cw.join(" "));
  assert.doesNotMatch(codex.err, /claude-logins/, "a codex launch never reads or warns about the record");
  const bad = s.cli(["worker", "fix it too", "--branch", "feat/claude", "--agent", "claude-code", "--json"]);
  assert.equal(bad.code, 0, bad.err);
  assert.deepEqual(runArgv(s.runs()[2]).slice(0, 3), ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR"]);
  assert.match(bad.err, /claude-logins\.json: can't be read \(EISDIR\); started on the default login/);
});

test("worker #453: a Claude template runs its own command under the login words, its label kept; a codex template is unchanged", (t) => {
  const s = scene(t);
  const two = join(s.root, "home", ".claude-2");
  mkdirSync(two);
  writeFileSync(join(s.app, "claude-logins.json"), JSON.stringify({ use: "2", logins: [{ id: "2", dir: two }] }));
  const r = s.cli(["worker", "review it", "--branch", "feat/review", "--template", "opus-rev", "--role", "review", "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = s.runs()[0];
  assert.ok(labelsOf(run).includes("worker.template=opus-rev"), "still a template worker");
  assert.deepEqual(runArgv(run), ["/usr/bin/env", `CLAUDE_CONFIG_DIR=${two}`, "sh", "-c",
    'claude --dangerously-skip-permissions --model claude-opus-5-5 "$@"', "sh", "review it"], "the task is an argument, never part of the shell line");
  assert.equal(r.json().template, "opus-rev");
  const codex = s.cli(["worker", "fix it", "--branch", "feat/login", "--template", "dev-sol", "--json"]);
  assert.equal(codex.code, 0, codex.err);
  assert.deepEqual(templateArgv(s.runs()[1]), ["dev-sol", "fix it"], "hc's own template form, no login words");
});

test("worker #453: a Claude template whose command can't take the task is refused before any worktree", (t) => {
  const s = scene(t, { templates: [...TEMPLATES, { name: "opus-x", command: "claude --model opus; echo done;" }] });
  const r = s.cli(["worker", "x", "--branch", "feat/x", "--template", "opus-x"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Template opus-x runs Claude, but its command ends in a separator or a comment/);
  assert.equal(s.runs().length, 0);
  assert.equal(existsSync(join(s.project, ".claude/worktrees/feat-x")), false);
});

// ---- the worktree ----

test("worker --branch creates the task worktree from the base; a second call reuses it; main's HEAD stays", (t) => {
  const s = scene(t);
  git(s.project, "branch", "dev");
  const first = s.cli(["worker", "one", "--branch", "feat/login", "--json"]);
  assert.equal(first.code, 0, first.err);
  const wt = join(s.project, ".claude/worktrees/feat-login");
  assert.equal(first.json().worktree, wt);
  assert.equal(first.json().created, true);
  assert.equal(first.json().base, "dev", "dev before main when there is no origin");
  assert.equal(git(wt, "symbolic-ref", "--short", "HEAD").trim(), "feat/login");
  assert.equal(git(s.project, "symbolic-ref", "--short", "HEAD").trim(), "main");
  // Another bot's reviewer on the same task shares the writer's worktree.
  const second = s.cli(["worker", "two", "--branch", "feat/login", "--role", "review", "--json"], { from: "t4" });
  assert.equal(second.code, 0, second.err);
  assert.equal(second.json().worktree, wt);
  assert.equal(second.json().created, false);
  assert.equal(parseWorktrees(git(s.project, "worktree", "list", "--porcelain")).filter((w) => w.branch === "feat/login").length, 1);
  // --base picks the start; the branch checked out in the main checkout is refused.
  const based = s.cli(["worker", "three", "--branch", "feat/b", "--base", "main", "--json"]);
  assert.equal(based.json().base, "main");
  const onMain = s.cli(["worker", "four", "--branch", "main"]);
  assert.equal(onMain.code, 1);
  assert.match(onMain.err, /checked out in the main checkout/);
});

test("worker --branch with an origin: fetched, and the new branch starts from origin/HEAD's branch", (t) => {
  const s = scene(t);
  git(s.project, "branch", "dev");
  const origin = join(s.root, "origin.git");
  git(s.root, "clone", "-q", "--bare", s.project, origin);
  git(s.project, "remote", "add", "origin", origin);
  git(s.project, "fetch", "-q", "origin");
  git(s.project, "remote", "set-head", "origin", "dev");
  // A commit only origin has: the fetch must bring it before the branch is cut.
  const other = join(s.root, "other-clone");
  git(s.root, "clone", "-q", "-b", "dev", origin, other);
  git(other, "commit", "-q", "--allow-empty", "-m", "upstream work");
  git(other, "push", "-q", "origin", "dev");
  const upstream = git(other, "rev-parse", "HEAD").trim();
  const r = s.cli(["worker", "x", "--branch", "feat/up", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().base, "origin/dev");
  assert.equal(git(r.json().worktree, "rev-parse", "HEAD").trim(), upstream);
  // A branch origin has already is continued, not started over from the base.
  git(other, "checkout", "-q", "-b", "feat/remote");
  git(other, "commit", "-q", "--allow-empty", "-m", "remote branch work");
  git(other, "push", "-q", "origin", "feat/remote");
  const remote = s.cli(["worker", "y", "--branch", "feat/remote", "--json"]);
  assert.equal(remote.json().base, "origin/feat/remote");
  assert.equal(git(remote.json().worktree, "log", "-1", "--format=%s").trim(), "remote branch work");
});

test("worker --branch --base origin/dev: the new branch has no upstream, so pull and push never hit dev", (t) => {
  const s = scene(t);
  git(s.project, "branch", "dev");
  const origin = join(s.root, "origin.git");
  git(s.root, "clone", "-q", "--bare", s.project, origin);
  git(s.project, "remote", "add", "origin", origin);
  git(s.project, "fetch", "-q", "origin");
  // The default (true) already tracks a remote-tracking start; "always" makes the test hold
  // whatever the machine's global git config says.
  git(s.project, "config", "branch.autoSetupMerge", "always");
  const r = s.cli(["worker", "x", "--branch", "docs/drafts", "--base", "origin/dev", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().base, "origin/dev");
  const up = spawnSync("git", ["rev-parse", "--abbrev-ref", "docs/drafts@{upstream}"], { cwd: r.json().worktree, encoding: "utf8" });
  assert.notEqual(up.status, 0, `docs/drafts has an upstream: ${up.stdout.trim()}`);
  const conf = spawnSync("git", ["config", "--get-regexp", "^branch\\.docs/drafts\\."], { cwd: s.project, encoding: "utf8" });
  assert.equal(conf.stdout, "", "no branch.docs/drafts.remote or .merge");
  // Continuing origin's own branch of that name keeps it as the upstream.
  git(origin, "branch", "feat/remote", "dev");
  git(s.project, "fetch", "-q", "origin");
  const remote = s.cli(["worker", "y", "--branch", "feat/remote", "--json"]);
  assert.equal(remote.code, 0, remote.err);
  assert.equal(git(remote.json().worktree, "rev-parse", "--abbrev-ref", "feat/remote@{upstream}").trim(), "origin/feat/remote");
});

test("worker --worktree uses an existing worktree of the project, on its branch; the main checkout is refused", (t) => {
  const s = scene(t);
  const wt = join(s.root, "side");
  git(s.project, "worktree", "add", "-q", "-b", "fix/side", wt);
  const r = s.cli(["worker", "fix it", "--worktree", wt, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().worktree, r.json().branch, r.json().created], [wt, "fix/side", false]);
  const main = s.cli(["worker", "fix it", "--worktree", s.project]);
  assert.equal(main.code, 1);
  assert.match(main.err, /main checkout/);
});

// ---- the spawn: parent, labels, cwd, ledger ----

test("worker: hc run --bg as a child of the bot's pane, in the worktree, with the usage labels and no bot label", (t) => {
  const s = scene(t);
  const r = s.cli(["worker", "fix the login form", "--branch", "feat/login"]);
  assert.equal(r.code, 0, r.err);
  const run = s.runs()[0];
  const wt = join(s.project, ".claude/worktrees/feat-login");
  assert.deepEqual(run.slice(0, 3), ["run", "--bg", "--json"]);
  assert.equal(run[run.indexOf("--parent") + 1], "t1");
  assert.equal(run[run.indexOf("--cwd") + 1], wt);
  assert.equal(run[run.indexOf("--name") + 1], "feat-login");
  // No --task: the branch label, and no task label at all (no faked task id).
  assert.deepEqual(labelsOf(run), [`worker.of=${ID.dev}`, "branch=feat/login", "worker.role=dev", "worker.model=gpt-5.5",
    "worker.effort=medium"]);
  // The agent gets the calling pane's PATH (herdr-core's lacks ~/.bun/bin, where omp lives),
  // as argv words, never a shell string.
  assert.deepEqual(runArgv(run).slice(0, 3), ["/usr/bin/env", `PATH=${KILL_GUARD_DIR}:${s.path}`, "codex"]);
  const made = s.hcState().terminals.find((x) => x.address === "t100");
  assert.equal(made.parent, "t1");
  assert.equal(made.cwd, wt);
  assert.equal(made.labels.bot, undefined);
  // Output: the terminal first, then worktree, branch, agent, model, effort.
  const lines = r.out.trim().split("\n");
  assert.equal(lines[0], "t100");
  assert.match(r.out, new RegExp(`worktree  ${wt}`));
  assert.match(r.out, /branch    feat\/login \(new, from main\)/);
  assert.match(r.out, /model     gpt-5\.5\n  effort    medium/);
  // The ledger row usagemeter joins on, with the worker's foreground pid; no --task: task null.
  const [row] = s.ledger();
  assert.deepEqual({ ...row, at: undefined }, { event: "start", kind: "worker", terminal: "t100", pid: 5100, botId: ID.dev,
    task: null, worktree: wt, agent: "codex", model: "gpt-5.5", effort: "medium", template: null, role: "dev",
    branch: "feat/login", project: s.project, lead: ID.dev, base: git(s.project, "rev-parse", "main").trim(), created: true,
    swap: false, override: false, override_requested: null,
    core: "fakecore0000", created_ms: s.hcState().terminals.find((x) => x.address === "t100").created_ms, squad: ID.dev,
    env: { HOME: s.env.HOME }, session: null, generation: null, sequence: null, name: "feat-login", parent: "t1", at: undefined });
  assert.ok(!Number.isNaN(Date.parse(row.at)));
  const listed = s.cli(["workers", "Dev", "--json"]);
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(listed.json(), [{
    name: "feat-login", terminal: "t100", branch: "feat/login", agent: "codex", model: "gpt-5.5", template: null,
    parent: "t1", core: row.core, created_ms: row.created_ms, report: null, state: "open",
  }]);
});

test("workers lists legacy and current launches and matches reports by pane generation", (t) => {
  const s = scene(t);
  const dir = join(s.app, "automagik-herdr");
  mkdirSync(dir, { recursive: true });
  const legacy = { event: "start", kind: "worker", botId: ID.dev, terminal: "t10",
    worktree: s.project, task: "fix/legacy", agent: "claude", model: "opus", at: new Date(1000).toISOString() };
  const current = { ...legacy, project: s.project, core: "fakecore0000", terminal: "t11", created_ms: 11, branch: "fix/current",
    task: "gh-11", name: "current", parent: "t10", agent: "codex", model: "gpt-5.5" };
  const old = { ...current, created_ms: 10 };
  const reused = { ...legacy, terminal: "t14" };
  const vanished = { ...current, terminal: "t12", created_ms: 12 };
  const finished = { ...current, terminal: "t13", created_ms: 13 };
  const delivered = { event: "report", kind: "worker", terminal: old.terminal, core: old.core,
    created_ms: old.created_ms, report: join(s.root, `${old.name}.md`), delivered: true };
  const absent = Array.from({ length: 21 }, (_, index) => ({ ...current, terminal: `t${20 + index}` }));
  const rows = [legacy, old, current, vanished, finished, reused, ...absent,
    ...absent.map((row) => ({ ...row, event: "end" })),
    delivered, { ...delivered, report: join(s.root, "unconfirmed.md"), delivered: false },
    { ...delivered, created_ms: current.created_ms, delivered: false },
    { ...current, event: "end" }, { ...current, terminal: "t99", botId: ID.cap },
    { ...current, terminal: "t99", project: join(s.root, "other") }];
  writeFileSync(join(dir, "workers.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const state = s.hcState();
  state.terminals.push(
    { ...term("t10", { cwd: s.project }), name: "legacy", parent: "t1",
      labels: { "worker.of": ID.dev, task: "fix/legacy" } },
    { ...term("t11", { cwd: s.project }), created_ms: current.created_ms, parent: "t10" },
    { ...term("t13", { cwd: s.project }), created_ms: finished.created_ms, state: "finished" },
    { ...term("t14", { cwd: s.project }), created_ms: 1001, labels: undefined },
  );
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const result = s.cli(["workers", "Dev", "--project", s.project, "--json"], { cwd: s.root, from: null });
  assert.equal(result.code, 0, result.err);
  const listed = result.json();
  assert.equal(listed.length, 27, "includes launches older than the history limit");
  assert.deepEqual(listed.slice(0, 6).map(({ terminal, branch, name, parent, state, report }) =>
    [terminal, branch, name, parent, state, report]), [
    ["t10", "fix/legacy", "legacy", "t1", "open", null],
    ["t11", "fix/current", "current", "t10", "done", delivered.report],
    ["t11", "fix/current", "current", "t10", "open", null],
    ["t12", "fix/current", "current", "t10", "ended", null],
    ["t13", "fix/current", "current", "t10", "ended", null],
    ["t14", "fix/legacy", null, null, "ended", null],
  ]);
  assert.ok(listed.slice(6).every((worker) => worker.state === "ended"));
  assert.match(s.cli(["workers", ID.dev], { from: null }).out, /t11 · current · fix\/current · codex gpt-5\.5 · parent t10 · open/);
});

test("workers --all includes former bots and filters modern and legacy launches by branch and project", (t) => {
  const s = scene(t);
  const other = scratchProject(s.root, "other", { commit: true });
  const worktree = join(s.root, "linked-worktree");
  git(s.project, "worktree", "add", "--detach", worktree, "HEAD");
  const ledger = join(s.app, "automagik-herdr/workers.jsonl");
  const branch = "fix/shared";
  const base = { event: "start", kind: "worker", core: "fakecore0000", created_ms: 1 };
  const modern = { ...base, botId: ID.dev, terminal: "t20", project: s.project, branch, task: "issue-1" };
  const legacy = { ...base, botId: ID.stray, terminal: "t22", worktree, task: branch };
  const rows = [modern,
    { ...modern, terminal: "t21", botId: ID.cap }, legacy,
    { ...legacy, terminal: "t23", worktree: join(s.project, ".claude/worktrees/fix-shared") },
    { ...modern, terminal: "t24", branch: "fix/other", task: branch },
    { ...modern, terminal: "t25", project: other, botId: "b-eeeeeeeeee" },
    { ...legacy, terminal: "t26", worktree: other },
    { ...modern, terminal: "t27", kind: "seat" }];
  mkdirSync(dirname(ledger), { recursive: true });
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const list = (...options) => s.cli(["workers", "--all", "--project", s.project, "--json", ...options], { cwd: s.root, from: null });
  const all = list();
  assert.equal(all.code, 0, all.err);
  assert.equal(all.json().ledger_exists, true);
  assert.deepEqual(all.json().workers.map((worker) => worker.terminal), ["t20", "t21", "t22", "t23", "t24"]);
  const filtered = list("--branch", branch);
  assert.equal(filtered.code, 0, filtered.err);
  assert.deepEqual(filtered.json().workers.map(({ terminal, botId, branch, state }) => [terminal, botId, branch, state]), [
    ["t20", ID.dev, "fix/shared", "ended"], ["t21", ID.cap, "fix/shared", "ended"],
    ["t22", ID.stray, "fix/shared", "ended"], ["t23", ID.stray, "fix/shared", "ended"],
  ]);
  assert.deepEqual(list("--branch", "missing").json(), { ledger_exists: true, workers: [] });
  assert.match(s.cli(["workers", "--all", "--branch", branch]).out, new RegExp(`t21 · ${ID.cap}`));
  const former = s.cli(["workers", ID.stray, "--json"]);
  assert.equal(former.code, 0, former.err);
  assert.ok(former.json().some((worker) => worker.terminal === "t22"));
  for (const id of ["b-dddddddddd", "b-eeeeeeeeee"]) {
    const unknown = s.cli(["workers", id, "--json"]);
    assert.equal(unknown.code, 1, unknown.err);
    assert.equal(unknown.json().refused, "unknown-bot");
  }
  for (const args of [["--all", ID.dev], [ID.dev, "--branch", branch], ["--all", "--branch="]]) {
    assert.equal(s.cli(["workers", ...args]).code, 2);
  }
});

test("workers distinguishes an empty ledger from missing ledgers across candidate homes", (t) => {
  const s = scene(t);
  const paneEnv = join(s.project, ".herdr/pane-env");
  const home = join(s.root, "pane home");
  const ledger = join(home, "automagik-herdr/workers.jsonl");
  const ownLedger = join(s.project, ".herdr/app-home/automagik-herdr/workers.jsonl");
  for (const path of [ledger, ownLedger]) mkdirSync(dirname(path), { recursive: true });
  const list = (...options) => s.cli(["workers", "--json", ...options], { from: null });
  writeFileSync(paneEnv, `HERDR_APP_HOME=${home}\n`);
  const missing = list("--all");
  assert.equal(missing.code, 0, missing.err);
  assert.deepEqual(missing.json(), { ledger_exists: false, workers: [] });
  for (const selection of ["--all", ID.dev]) {
    const required = list(selection, "--expect-ledger");
    assert.equal(required.code, 1, required.err);
    assert.equal(required.json().refused, "ledger-missing");
    assert.equal(required.json().ledger_exists, false);
  }
  assert.deepEqual(list(ID.dev).json(), []);
  writeFileSync(ownLedger, "");
  assert.deepEqual(list("--all", "--expect-ledger").json(), { ledger_exists: true, workers: [] });
  rmSync(ownLedger);
  writeFileSync(ledger, "");
  assert.deepEqual(list("--all", "--expect-ledger").json(), { ledger_exists: true, workers: [] });
  const start = { event: "start", kind: "worker", botId: ID.dev, project: s.project,
    core: "fakecore0000", created_ms: 1, terminal: "t20", branch: "fix/pane-home" };
  writeFileSync(ledger, JSON.stringify(start) + "\n");
  assert.equal(list("--all").json().workers[0].branch, start.branch);
  const single = list(ID.dev, "--expect-ledger");
  assert.equal(single.code, 0, single.err);
  assert.equal(single.json()[0].branch, start.branch);
  assert.ok(!Object.hasOwn(single.json()[0], "botId"));
});

function writeWorkerRows(home, rows) {
  const ledger = join(home, "automagik-herdr/workers.jsonl");
  mkdirSync(dirname(ledger), { recursive: true });
  writeFileSync(ledger, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return ledger;
}

test("workers <bot> reads explicit HERDR_APP_HOME alongside an empty project app home", (t) => {
  const s = scene(t);
  mkdirSync(join(s.project, ".herdr/app-home"));
  writeWorkerRows(s.app, [{ event: "start", kind: "worker", botId: ID.dev, project: s.project,
    core: "fakecore0000", created_ms: 1, terminal: "t20", branch: "fix/explicit-home" }]);
  const listed = s.cli(["workers", ID.dev, "--expect-ledger", "--json"], { from: null });
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(listed.json().map(({ terminal }) => terminal), ["t20"]);
});

test("workers reads all candidate homes for a named project and lists copied launches once", (t) => {
  const s = scene(t);
  const other = scratchProject(s.root, "other", { commit: true, bots: team() });
  const defaultHome = join(s.env.HOME, ".config/herdr-app");
  const ownHome = join(other, ".herdr/app-home");
  const paneHome = join(s.root, "pane home");
  const branch = "fix/shared";
  const start = { event: "start", kind: "worker", botId: ID.dev, project: other,
    core: "fakecore0000", created_ms: 1, terminal: "t30", branch };
  const legacy = { event: "start", kind: "worker", botId: ID.dev, terminal: "t33", worktree: other,
    task: branch, at: new Date(1000).toISOString() };
  const report = { event: "report", kind: "worker", core: start.core, terminal: start.terminal,
    created_ms: start.created_ms, report: "report.md", delivered: true };
  writeWorkerRows(s.app, [start, { ...start, project: s.project, terminal: "t99" }]);
  const defaultLedger = writeWorkerRows(defaultHome, [{ ...start, terminal: "t31", botId: ID.cap }, report]);
  writeWorkerRows(ownHome, [start, { ...start, terminal: "t32" }, legacy]);
  writeWorkerRows(paneHome, [legacy, { ...start, terminal: "t34" }]);
  writeFileSync(join(other, ".herdr/pane-env"), `HERDR_APP_HOME=${paneHome}\n`);
  const list = (...args) => s.cli(["workers", "--project", other, "--expect-ledger", "--json", ...args], { from: null });
  const all = list("--all", "--branch", branch);
  assert.equal(all.code, 0, all.err);
  assert.equal(all.json().ledger_exists, true);
  assert.deepEqual(all.json().workers.map(({ terminal, state }) => [terminal, state]), [
    ["t30", "done"], ["t31", "ended"], ["t32", "ended"], ["t33", "ended"], ["t34", "ended"],
  ]);
  const single = list(ID.dev);
  assert.equal(single.code, 0, single.err);
  assert.deepEqual(single.json().map(({ terminal }) => terminal), ["t30", "t32", "t33", "t34"]);
  writeFileSync(defaultLedger, "{torn\n");
  for (const selection of ["--all", ID.dev]) {
    const refused = list(selection);
    assert.equal(refused.code, 1, refused.err);
    assert.equal(refused.json().refused, "ledger-unreadable");
  }
});

for (const target of ["missing.jsonl", "regular.jsonl"]) {
  test(`workers refuses a ledger symlink to ${target}`, (t) => {
    const s = scene(t);
    const ledger = writeWorkerRows(s.app, []);
    renameSync(ledger, join(dirname(ledger), "regular.jsonl"));
    symlinkSync(target, ledger);
    for (const selection of ["--all", ID.dev]) {
      const refused = s.cli(["workers", selection, "--expect-ledger", "--json"], { from: null });
      assert.equal(refused.code, 1, refused.err);
      assert.equal(refused.json().refused, "ledger-unreadable");
    }
  });
}

test("workers refuses to guess legacy ownership after git worktree list fails", (t) => {
  const s = scene(t);
  const worktree = join(s.project, ".claude/worktrees/legacy");
  git(s.project, "worktree", "add", "--detach", worktree, "HEAD");
  writeWorkerRows(s.app, [{ event: "start", kind: "worker", botId: ID.dev,
    terminal: "t40", worktree, task: "fix/legacy" }]);
  exe(join(s.root, "bin/git"), `#!/bin/sh
if [ "$1" = worktree ] && [ "$2" = list ]; then exit 128; fi
exec "${gitBin}" "$@"
`);
  for (const selection of ["--all", ID.dev]) {
    const refused = s.cli(["workers", selection, "--expect-ledger", "--json"], { from: null });
    assert.equal(refused.code, 1, refused.err);
    assert.equal(refused.json().refused, "worktree-list-failed");
  }
});

test("workers retains a removed legacy worktree when the project key uses a symlink", (t) => {
  const s = scene(t);
  const alias = join(s.root, "project-link");
  symlinkSync(s.project, alias);
  const worktree = join(s.project, ".claude/worktrees/removed");
  writeWorkerRows(s.app, [{ event: "start", kind: "worker", botId: ID.dev,
    terminal: "t41", worktree, task: "fix/removed" }]);
  // Git can return a spelling that preserves a symlink supplied by the caller.
  exe(join(s.root, "bin/git"), `#!/bin/sh
if [ "$HC_TERMINAL_ID" = t1 ] && [ "$3" = --git-common-dir ]; then printf '%s\\n' "${alias}/.git"; exit 0; fi
exec "${gitBin}" "$@"
`);
  for (const selection of ["--all", ID.dev]) {
    const listed = s.cli(["workers", selection, "--project", alias, "--json"]);
    assert.equal(listed.code, 0, listed.err);
    const workers = selection === "--all" ? listed.json().workers : listed.json();
    assert.deepEqual(workers.map(({ terminal }) => terminal), ["t41"]);
  }
});

test("workers <bot> filters foreign legacy rows before accepting an ID or listing launches", (t) => {
  const s = scene(t);
  const other = scratchProject(s.root, "other", { commit: true });
  const foreign = { event: "start", kind: "worker", botId: ID.stray, terminal: "t50",
    worktree: other, task: "fix/other" };
  writeWorkerRows(s.app, [foreign, { ...foreign, botId: ID.dev, terminal: "t51" },
    { ...foreign, botId: ID.dev, terminal: "t52", worktree: s.project, task: "fix/local" }]);
  const list = (id) => s.cli(["workers", id, "--json"], { from: null });
  const unknown = list(ID.stray);
  assert.equal(unknown.code, 1, unknown.err);
  assert.equal(unknown.json().refused, "unknown-bot");
  const known = list(ID.dev);
  assert.equal(known.code, 0, known.err);
  assert.deepEqual(known.json().map(({ terminal }) => terminal), ["t52"]);
});

test("workers refuses an unreadable pane environment even when another ledger is usable", (t) => {
  const s = scene(t);
  const ledger = join(s.app, "automagik-herdr/workers.jsonl");
  mkdirSync(dirname(ledger), { recursive: true });
  writeFileSync(ledger, "");
  const paneEnv = join(s.project, ".herdr/pane-env");
  writeFileSync(paneEnv, "HERDR_APP_HOME=relative/home\n");
  const malformed = s.cli(["workers", "--all", "--json"]);
  assert.equal(malformed.code, 1, malformed.err);
  assert.equal(malformed.json().refused, "ledger-unreadable");
  assert.match(malformed.err, /isn't an absolute folder/);
  rmSync(paneEnv);
  symlinkSync("missing", paneEnv);
  const unreadable = s.cli(["workers", "--all", "--expect-ledger", "--json"]);
  assert.equal(unreadable.code, 1, unreadable.err);
  assert.equal(unreadable.json().refused, "ledger-unreadable");
  assert.equal(s.calls().length, 0);
});

test("workers returns unknown and a nonzero status for failed reads", (t) => {
  const s = scene(t);
  const dir = join(s.app, "automagik-herdr");
  const ledger = join(dir, "workers.jsonl");
  const list = () => s.cli(["workers", ID.dev, "--json"], { from: null });
  assert.deepEqual(list().json(), []);
  mkdirSync(dir, { recursive: true });
  const start = { event: "start", kind: "worker", botId: ID.dev, project: s.project,
    core: "fakecore0000", created_ms: 1, branch: "fix/read" };
  const rows = ["t1", "t2", "t3", "t99"].map((terminal) => ({ ...start, terminal }));
  rows.push({ ...rows[1], event: "end" });
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const state = { ...s.hcState(), failGet: ["t2"], failGetExit: 3, badGet: ["t3"] };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const result = list();
  assert.equal(result.code, 1);
  assert.deepEqual(result.json().map((row) => [row.terminal, row.state]),
    [["t1", "open"], ["t2", "unknown"], ["t3", "unknown"], ["t99", "ended"]]);
  assert.match(result.err, /Couldn't determine the state of 2 worker/);
  writeFileSync(ledger, "{torn");
  const corrupt = list();
  assert.equal(corrupt.code, 1);
  assert.match(corrupt.json().error, /Malformed workers ledger line 1/);
  rmSync(ledger);
  mkdirSync(ledger);
  const unreadable = list();
  assert.equal(unreadable.code, 1);
  assert.match(unreadable.json().error, /Couldn't read the workers ledger/);
});

// ---- the Bot login generation in the start row (#1532) ----

test("start rows record the Bot login generation and sequence a worker and a seat launch on (#1532)", (t) => {
  const s = scene(t);
  const { pointer } = generationRecord(s.root, { sequence: 7, claude: GEN.claude1, codex: GEN.codex1 });
  const worker = s.cli(["worker", "fix it", "--branch", "feat/generation", "--json"], { env: loginPointerFixture(t, pointer) });
  assert.equal(worker.code, 0, worker.err);
  const seat = s.cli(["start", "Genie"], { from: null, env: loginPointerFixture(t, pointer) });
  assert.equal(seat.code, 0, seat.err);
  const starts = s.ledger().filter((row) => row.event === "start");
  const workerRow = starts.find((row) => row.kind === "worker");
  const seatRow = starts.find((row) => row.kind === "seat");
  assert.deepEqual([workerRow.generation, workerRow.sequence], [GEN.codex1, 7], "the worker's vendor (Codex) generation");
  assert.deepEqual([seatRow.generation, seatRow.sequence], [GEN.claude1, 7], "the seat's vendor (Claude) generation");
});

test("a generation switch during hc run affects the next launch only (#1532)", (t) => {
  const s = scene(t);
  const next = generationRecord(s.root, { sequence: 2, claude: GEN.claude1, codex: GEN.codex2 });
  const nextRecord = readFileSync(next.record, "utf8");
  const first = generationRecord(s.root, { sequence: 1, claude: GEN.claude1, codex: GEN.codex1 });
  const codexPointer = join(dirname(first.pointer), "codex");
  const hcBin = join(s.root, "bin", "hc");
  // The worker has sent its argv before the panel changes the record beside the pointer.
  hcStateExtra(s, { onRunWrite: { path: first.record, text: nextRecord } });
  exe(hcBin, `#!/bin/sh
"${process.execPath}" "${FAKE_HC}" "$@" || exit $?
if [ "$1" = run ]; then printf '%s' '${GEN.codex2}' > "${codexPointer}"; fi
`);
  const env = loginPointerFixture(t, first.pointer);
  const one = s.cli(["worker", "one", "--branch", "feat/gen-one", "--json"], { env });
  assert.equal(one.code, 0, one.err);
  assert.ok(s.runs()[0].includes(`CODEX_HOME=${join(s.root, "acp", "cli-homes", "homes", "codex", GEN.codex1, ".codex")}`));
  assert.equal(readFileSync(first.record, "utf8"), nextRecord);
  assert.equal(readFileSync(codexPointer, "utf8"), GEN.codex2);
  const two = s.cli(["worker", "two", "--branch", "feat/gen-two", "--json"], { env });
  assert.equal(two.code, 0, two.err);
  const rows = s.ledger().filter((row) => row.event === "start" && row.kind === "worker");
  assert.deepEqual(rows.map((row) => [row.branch, row.generation, row.sequence]),
    [["feat/gen-one", GEN.codex1, 1], ["feat/gen-two", GEN.codex2, 2]]);
});

test("a worker records a backwards sequence the reader accepts and null for an unusable one (#1532)", (t) => {
  const s = scene(t);
  for (const [branch, sequence] of [["first", 7], ["backwards", 3], ["unusable", -1]]) {
    const { pointer } = generationRecord(s.root, { sequence, claude: GEN.claude1, codex: GEN.codex1 });
    const r = s.cli(["worker", branch, "--branch", `feat/${branch}`], { env: loginPointerFixture(t, pointer) });
    assert.equal(r.code, 0, r.err);
  }
  assert.deepEqual(s.ledger().filter((row) => row.event === "start").map((row) => [row.generation, row.sequence]),
    [[GEN.codex1, 7], [GEN.codex1, 3], [null, null]]);
});

test("a chosen-home worker records a matching policy login and refuses a different home (#1532)", (t) => {
  const s = scene(t);
  const login = loginFixture(t, join(s.root, "acp", "cli-homes"), "codex");
  const record = JSON.parse(login.text);
  const run = (branch, folder) => s.cli(["worker", "fix it", "--branch", branch, "--agent", "codex", "--agent-home", folder],
    { env: login.env });
  const same = run("feat/matching-home", login.dir);
  assert.equal(same.code, 0, same.err);
  const other = join(s.root, "other-home");
  mkdirSync(other, { mode: 0o700 });
  const differs = run("feat/other-home", other);
  assert.equal(differs.code, 2, differs.err);
  assert.match(differs.err, /\(agent-home-differs\)/);
  assert.deepEqual(s.ledger().filter((row) => row.event === "start").map((row) => [row.branch, row.generation, row.sequence]),
    [["feat/matching-home", record.codex.generation, record.sequence]]);
});

test("a launch with no generation record writes null, never a guess, and the ledger still reads (#1532)", (t) => {
  const s = scene(t);
  // No pointer: the launch is as before and its row names no generation.
  const absent = s.cli(["worker", "no pointer", "--branch", "feat/no-pointer", "--json"]);
  assert.equal(absent.code, 0, absent.err);
  // A pointer with no record beside it: since #1509's reader that launch refuses, so no row
  // can name a generation nobody recorded.
  const pointer = join(s.root, "acp", "cli-homes", "current", "claude");
  mkdirSync(dirname(pointer), { recursive: true });
  writeFileSync(pointer, GEN.claude1);
  const missing = s.cli(["worker", "no record", "--branch", "feat/no-record", "--json"], { env: loginPointerFixture(t, pointer) });
  assert.equal(missing.code, 2, missing.err);
  assert.match(missing.err, /\(record-absent\)/);
  const rows = s.ledger().filter((row) => row.event === "start" && row.kind === "worker");
  assert.deepEqual(rows.map((row) => [row.generation, row.sequence]), [[null, null]]);
  assert.equal(rows.length, 1, "the row reads back");
});

test("a start row written before generation and sequence still reads beside a new launch (#1532)", (t) => {
  const s = scene(t);
  const old = { event: "start", kind: "worker", terminal: "t7", botId: ID.dev, task: "old", branch: "fix/old", project: s.project,
    worktree: join(s.root, "old"), created: false, at: "2026-01-01T00:00:00.000Z" };
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(join(s.app, "automagik-herdr", "workers.jsonl"), `${JSON.stringify(old)}\n`, { mode: LEDGER_MODE });
  const { pointer } = generationRecord(s.root, { sequence: 3, claude: GEN.claude1, codex: GEN.codex1 });
  const r = s.cli(["worker", "new", "--branch", "feat/new", "--json"], { env: loginPointerFixture(t, pointer) });
  assert.equal(r.code, 0, r.err);
  const rows = s.ledger();
  const oldRow = rows.find((row) => row.terminal === "t7");
  const newRow = rows.find((row) => row.event === "start" && row.kind === "worker" && row.terminal !== "t7");
  assert.equal("generation" in oldRow, false);
  assert.equal("sequence" in oldRow, false);
  assert.deepEqual([newRow.generation, newRow.sequence], [GEN.codex1, 3]);
});

test("mode #821: an empty worker mode launches auto without a mode label", (t) => {
  const bot = { id: ID.dev, name: "A", agent: "antigravity", worker: { agyMode: "" } };
  const plan = workerPlan(bot);
  assert.equal(plan.error, undefined);
  assert.equal(plan.agyMode, "auto");
  assert.deepEqual(plan.argv.slice(-2), ["--mode", "auto"]);
  const args = workerArgs({ botId: ID.dev, branch: "feat/task", role: "dev", name: "worker",
    cwd: "/work/task", parent: "t1", ...plan, task: "Do the task", path: "/bin" });
  assert.equal(args.some((word) => word.startsWith("worker.agyMode=")), false);
});

test("worker Antigravity: --mode auto by default, the chosen worker.agyMode when set, one clear line for an unknown one", (t) => {
  const auto = team();
  auto.bots[2].worker = { agent: "antigravity" };
  const s = scene(t, { file: auto });
  const r = s.cli(["worker", "fix the login form", "--branch", "feat/agy", "--json"]);
  assert.equal(r.code, 0, r.err);
  const cwdOf = (run) => run[run.indexOf("--cwd") + 1];
  assert.deepEqual(after(s.runs()[0]), ["agy", "--dangerously-skip-permissions", "--mode", "auto", "--settings",
    agySettingsFile(agySettingsDir(s.app), ID.dev, "worker", "dev", cwdOf(s.runs()[0])), "-i", "fix the login form"]);
  assert.equal(r.json().agyMode, "auto");
  assert.equal(labelsOf(s.runs()[0]).some((l) => l.startsWith("worker.agyMode=")), false, "the default isn't a label");

  const chosen = team();
  chosen.bots[2].worker = { agent: "antigravity", agyMode: "plan" };
  const s2 = scene(t, { file: chosen });
  const r2 = s2.cli(["worker", "fix the login form", "--branch", "feat/agy", "--json"]);
  assert.equal(r2.code, 0, r2.err);
  assert.deepEqual(after(s2.runs()[0]), ["agy", "--dangerously-skip-permissions", "--mode", "plan", "--settings",
    agySettingsFile(agySettingsDir(s2.app), ID.dev, "worker", "dev", cwdOf(s2.runs()[0])), "-i", "fix the login form"]);
  assert.equal(r2.json().agyMode, "plan");
  assert.ok(labelsOf(s2.runs()[0]).includes("worker.agyMode=plan"));

  const bad = team();
  bad.bots[2].worker = { agent: "antigravity", agyMode: "yolo" };
  const s3 = scene(t, { file: bad });
  const r3 = s3.cli(["worker", "fix the login form", "--branch", "feat/agy"]);
  assert.equal(r3.code, 2);
  assert.match(r3.err, /Dev's workers: Antigravity mode "yolo" isn't one of accept-edits, auto, plan\./);
  assert.match(r3.err, /--worker-agy-mode <accept-edits\|auto\|plan>/);
  assert.equal(s3.runs().length, 0, "nothing started");
});

test("worker #1032: a Kimi worker starts bare and gets its task as its first message, after hc says it is ready", (t) => {
  const TASK = "You are a read-only reviewer of the login form";
  const kimi = team();
  kimi.bots[2].worker = { agent: "kimi" };
  const s = scene(t, { file: kimi });
  exe(join(s.root, "bin", "kimi"), "#!/bin/sh\nexit 0\n");
  const r = s.cli(["worker", TASK, "--branch", "feat/kimi", "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  // kimi 2.5.0 reads a bare word as a command name and exits 1: its argv is the program alone.
  assert.deepEqual(after(s.runs()[0]), ["kimi"]);
  assert.equal(s.runs()[0].includes(TASK), false, "the task is no word of hc run");
  assert.equal(s.runs()[0].includes("-p"), false, "never kimi's one-shot print mode");
  assert.deepEqual(out.argv.slice(-1), ["kimi"]);
  // The task goes in once, as a message to the new pane; hc wait comes first (a send to a
  // booting agent can be dropped), both after hc run.
  assert.deepEqual(s.hcState().sent, [{ to: out.terminal, text: `${TASK}\n\n${TAIL}` }]);
  const order = s.calls().filter((c) => ["run", "wait", "send"].includes(c[0])).map((c) => c[0]);
  assert.deepEqual(order, ["run", "wait", "send"]);
  assert.deepEqual(s.calls().find((c) => c[0] === "wait").slice(0, 2), ["wait", out.terminal]);
  assert.deepEqual(s.calls().find((c) => c[0] === "send"), ["send", out.terminal, `${TASK}\n\n${TAIL}`]);
  assert.deepEqual(out.warnings, [], r.err);

  // A send hc refuses (the pane waits for a sign-in or a trust answer, or has ended): the worker
  // is kept and the call succeeds, with one plain line naming the pane and what to do.
  const s2 = scene(t, { file: kimi });
  exe(join(s2.root, "bin", "kimi"), "#!/bin/sh\nexit 0\n");
  const st = s2.hcState();
  writeFileSync(join(s2.root, "hc.json"), JSON.stringify({ ...st, failSend: ["t100"] }));
  const r2 = s2.cli(["worker", TASK, "--branch", "feat/kimi", "--json"]);
  assert.equal(r2.code, 0, r2.err);
  assert.equal(r2.json().terminal, "t100");
  assert.equal(s2.hcState().sent, undefined, "nothing went in");
  assert.equal(r2.json().warnings.length, 1, JSON.stringify(r2.json().warnings));
  assert.match(r2.json().warnings[0], /^t100 started without its task \(hc send: t100 is blocked\): .*hc read t100.*hc send t100 "<task>"\.$/);
  assert.match(r2.err, /t100 started without its task/, "on stderr too");
  assert.equal(s2.ledger().filter((row) => row.terminal === "t100").length, 1, "its start row is written all the same");
});

test("worker #1032: every other agent's task stays a word of hc run, and no message is sent", (t) => {
  for (const [agent, program, words] of [["codex", "codex", ["fix the login form"]], ["claude", "claude", ["fix the login form"]],
    ["antigravity", "agy", ["-i", "fix the login form"]]]) {
    const file = team();
    file.bots[2].worker = { agent };
    const s = scene(t, { file });
    const r = s.cli(["worker", "fix the login form", "--branch", "feat/other", "--json"]);
    assert.equal(r.code, 0, `${agent}: ${r.err}`);
    const argv = freshClaude(after(s.runs()[0]));
    assert.equal(argv[0], program, agent);
    assert.deepEqual(argv.slice(-words.length), words, agent);
    assert.equal(s.calls().some((c) => c[0] === "send" || c[0] === "wait"), false, `${agent}: no first message, no wait`);
    assert.equal(s.hcState().sent, undefined, agent);
  }
});

test("workerArgs #1032: kimi's hc run ends at its program, with no task word; the same call for another agent ends in the task", () => {
  const base = { botId: ID.dev, branch: "feat/a", name: "feat-a", cwd: "/p/wt", parent: "t1", task: "fix the build", path: "/x/bin" };
  const head = ["run", "--bg", "--json", "--name", "feat-a", "--cwd", "/p/wt", "--label", `worker.of=${ID.dev}`, "--label", "branch=feat/a",
    "--parent", "t1", "--", "/usr/bin/env", `PATH=${KILL_GUARD_DIR}:/x/bin`];
  const kimi = workerPlan({ name: "K", agent: "claude", worker: { agent: "kimi" } });
  assert.deepEqual(kimi.argv, ["kimi"]);
  assert.deepEqual(workerArgs({ ...base, agent: kimi.agent, argv: kimi.argv }), [...head, "kimi"]);
  assert.equal(workerArgs({ ...base, agent: kimi.agent, argv: kimi.argv }).includes("fix the build"), false);
  // Its own options stay where they were, and none of them is followed by the task.
  assert.deepEqual(runArgv(workerArgs({ ...base, agent: "kimi", argv: ["kimi", "--auto"] })).slice(2), ["kimi", "--auto"]);
  // Unchanged: every other agent Herdr knows ends in its task (agy behind -i, dsh-tui after --).
  const own = { antigravity: ["-i", "fix the build"], "dsh-tui": ["--", "fix the build"] };
  for (const key of Object.keys(AGENTS).filter((k) => k !== "kimi")) {
    const words = own[key] ?? ["fix the build"];
    assert.deepEqual(runArgv(workerArgs({ ...base, agent: key, argv: ["prog"] })).slice(-words.length - 1), ["prog", ...words], key);
  }
  assert.deepEqual(runArgv(workerArgs({ ...base, argv: ["omp"] })), ["/usr/bin/env", "PATH=/x/bin", "omp", "fix the build"], "no agent named");
});

test("worker #823: an Antigravity worker writes its 0600 permission file (its worktree, the roster's rules), a review worker a read-only one", (t) => {
  const f = team();
  f.bots[2].worker = { agent: "antigravity" };
  f.bots[2].agyPermissions = { allow: ["command(npm publish)"], deny: ["command(git stash)"] };
  const s = scene(t, { file: f });
  const r = s.cli(["worker", "fix the login form", "--branch", "feat/agy", "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = s.runs()[0];
  const cwd = run[run.indexOf("--cwd") + 1];
  const path = agySettingsFile(agySettingsDir(s.app), ID.dev, "worker", "dev", cwd);
  assert.ok(after(run).includes(path), "the task argv carries the file");
  assert.equal(statSync(path).mode & 0o777, 0o600, "private");
  const data = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(data.permissions.allow.includes(`write_file(${cwd})`), "it writes in its worktree");
  assert.equal(data.permissions.allow.some((rule) => rule.startsWith("write_file(") && rule !== `write_file(${cwd})`), false);
  assert.ok(data.permissions.allow.includes("command(hc)"));
  for (const rule of ["command(mkdir)", "command(chmod)", "command(rg)", "command(sort)", "command(uniq)", "command(sed -n)"]) {
    assert.ok(data.permissions.allow.includes(rule), `worker allow ${rule}`);
  }
  for (const tool of AGY_SHELL_READ) {
    assert.ok(data.permissions.allow.includes(`command(${tool})`), `worker allow command(${tool})`);
  }
  for (const bad of ["command(bash)", "command(sh)", "command(env)", "command(xargs)",
    "command(find)", "command(awk)", "command(tee)", "command(sed)"]) {
    assert.equal(data.permissions.allow.includes(bad), false, `worker never allows ${bad}`);
  }
  assert.ok(data.permissions.allow.includes("command(npm publish)"), "the bot's roster reaches its worker");
  assert.ok(data.permissions.deny.includes("command(git stash)"));
  for (const rule of AGY_FIXED_DENY) assert.ok(data.permissions.deny.includes(rule));
  // #879: the file trusts the worker's own worktree, exact, so agy asks no trust question.
  assert.deepEqual(data.trustedWorkspaces, [cwd], "the worker's settings trust its worktree");
  for (const wrong of [s.project, dirname(cwd), s.env.HOME, "/"]) {
    assert.equal(data.trustedWorkspaces.includes(wrong), false, `never ${wrong}`);
  }
  // A reviewer runs on another branch's worktree: no write_file and no writer shell of its own.
  const g = team();
  g.bots[2].worker = { agent: "antigravity" };
  const s2 = scene(t, { file: g });
  const r2 = s2.cli(["worker", "review the login form", "--branch", "feat/agy-review", "--role", "review", "--json"]);
  assert.equal(r2.code, 0, r2.err);
  const run2 = s2.runs()[0];
  const cwd2 = run2[run2.indexOf("--cwd") + 1];
  const path2 = agySettingsFile(agySettingsDir(s2.app), ID.dev, "worker", "review", cwd2);
  assert.ok(after(run2).includes(path2));
  const review = JSON.parse(readFileSync(path2, "utf8"));
  assert.equal(review.permissions.allow.some((rule) => rule.startsWith("write_file(")), false, "a review worker writes nothing");
  assert.equal(review.permissions.allow.includes("command(git)"), false, "no writer shell at all");
  for (const rule of ["command(hc ls)", "command(hc get)", "command(hc read)", "command(hc wait)", "command(hc send)"]) {
    assert.ok(review.permissions.allow.includes(rule), `review worker allow ${rule}`);
  }
  for (const rule of ["command(hc)", "command(hc run)", "command(hc exec)",
    "command(mkdir)", "command(chmod)", "command(rg)", "command(sort)", "command(uniq)", "command(sed -n)"]) {
    assert.equal(review.permissions.allow.includes(rule), false, `review worker excludes ${rule}`);
  }
  assert.ok(review.permissions.allow.includes("command(git diff)"));
  for (const tool of AGY_SHELL_READ) {
    assert.ok(review.permissions.allow.includes(`command(${tool})`), `review worker allow command(${tool})`);
  }
  for (const bad of ["command(bash)", "command(sh)", "command(env)", "command(xargs)",
    "command(find)", "command(awk)", "command(tee)", "command(sed)"]) {
    assert.equal(review.permissions.allow.includes(bad), false, `review worker never allows ${bad}`);
  }
  // #1046: a review worker is read-only in its allow list, but its own worktree is trusted like
  // any writer's, so an unattended --role review worker never stops at agy's trust question.
  assert.deepEqual(review.trustedWorkspaces, [cwd2], "the review worker's settings trust its own worktree");
  for (const wrong of [s2.project, dirname(cwd2), s2.env.HOME, "/"]) {
    assert.equal(review.trustedWorkspaces.includes(wrong), false, `never ${wrong}`);
  }
  assert.equal(readFileSync(path2, "utf8").includes("trustedWorkspaces"), true, "the key is written");
});

test("worker #879: a fake agy reads --settings and trusts only its session cwd, never a saved trust list", (t) => {
  const f = team();
  f.bots[2].worker = { agent: "antigravity" };
  const s = scene(t, { file: f });
  const r = s.cli(["worker", "fix the login form", "--branch", "feat/agy", "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = s.runs()[0];
  const cwd = run[run.indexOf("--cwd") + 1];
  const words = after(run);
  assert.deepEqual(words.slice(0, 3), ["agy", "--dangerously-skip-permissions", "--mode"], JSON.stringify(words));
  const at = words.indexOf("--settings");
  assert.ok(at > 0, "the launch names its settings file");
  // A stand-in agy like the one a worker runs: it reads the file the launch names, from the
  // worker's own folder, and records whether it had to fall back to a saved trust list.
  const script = join(s.root, "fake-agy-trust.mjs");
  writeFileSync(script, [
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "const args = process.argv.slice(2);",
    "const at = args.indexOf('--settings');",
    "const data = at < 0 ? null : JSON.parse(readFileSync(args[at + 1], 'utf8'));",
    "const gemini = existsSync(join(process.env.HOME, '.gemini'));",
    "const trusted = data?.trustedWorkspaces ?? [];",
    "writeFileSync(process.env.AGY_TRUST_OUT, JSON.stringify({ cwd: process.cwd(), trusted, gemini }));",
    "process.exit(trusted.length === 1 && trusted[0] === process.cwd() && !gemini ? 0 : 1);",
  ].join("\n"));
  const report = join(s.root, "fake-agy-trust.json");
  const res = spawnSync(process.execPath, [script, ...words], {
    cwd, env: { ...s.env, HOME: s.env.HOME, AGY_TRUST_OUT: report }, encoding: "utf8" });
  assert.equal(res.status, 0, `fake agy refused the launch: ${res.stderr}`);
  const seen = JSON.parse(readFileSync(report, "utf8"));
  assert.deepEqual(seen.trusted, [cwd], "agy trusts the session's cwd, exact");
  assert.equal(seen.gemini, false, "the fake agy read no saved trust list");
  assert.equal(existsSync(join(s.env.HOME, ".gemini")), false, "the pack never writes agy's saved settings");
});

test("worker #823: a template that runs agy is rebuilt with --settings and its task, or says it can't take the list", (t) => {
  const f = team();
  f.bots[2].worker = { template: "agy-work" };
  const s = scene(t, { file: f, templates: [...TEMPLATES, { name: "agy-work", command: "agy --mode auto" },
    { name: "agy-stuck", command: "agy --mode auto; # no words" }] });
  const r = s.cli(["worker", "do the task", "--branch", "feat/agy", "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = s.runs()[0];
  const cwd = run[run.indexOf("--cwd") + 1];
  const path = agySettingsFile(agySettingsDir(s.app), ID.dev, "worker", "dev", cwd);
  assert.deepEqual(runArgv(run), ["/usr/bin/env", "sh", "-c", 'agy --mode auto "$@"', "sh", "--settings", path, "do the task"]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(JSON.parse(readFileSync(path, "utf8")).permissions.allow.includes(`write_file(${cwd})`));
  // One that can't take words runs through hc's template form without a list, with a plain warning.
  const g = team();
  g.bots[2].worker = { template: "agy-stuck" };
  const s2 = scene(t, { file: g, templates: [...TEMPLATES, { name: "agy-stuck", command: "agy --mode auto; # no words" }] });
  const r2 = s2.cli(["worker", "do the task", "--branch", "feat/agy", "--json"]);
  assert.equal(r2.code, 0, r2.err);
  assert.deepEqual(templateArgv(s2.runs()[0]), ["agy-stuck", "do the task"], "hc's template form, no words");
  assert.match(r2.json().warnings.join("\n"), /template agy-stuck ends in a separator or a comment, so its Antigravity permission list can't be added/);
});

test("worker: a bot's space label the window no longer has is left out; a moved bot pane's space is used", (t) => {
  // The bot's pane is labelled sp-gone, a space the window doesn't have, and isn't shown: no space label.
  const s = scene(t);
  labelBot(s, { "herdr.space": "sp-gone", "herdr.tab": "tb-gone" });
  s.setWindow({ spaces: [{ id: "sp-other", name: "x", folder: "/x", machine: null, active: true, tabs: [{ id: "tb-x", name: "1", active: true, terminals: [] }] }] });
  const r = s.cli(["worker", "fix it", "--branch", "feat/gone"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(labelsOf(s.runs()[0]).some((l) => l.startsWith("herdr.")), false, labelsOf(s.runs()[0]).join(" "));
  assert.equal(s.appDos().length, 0, "no space label: no tab to set up");
  // Its pane moved into sp-bot while its label still says sp-old: the worker goes where the window shows the bot.
  const m = scene(t);
  labelBot(m, { "herdr.space": "sp-old", "herdr.tab": "tb-old" });
  m.setWindow(botWindow());
  assert.equal(m.cli(["worker", "fix it", "--branch", "feat/moved"]).code, 0);
  assert.ok(labelsOf(m.runs()[0]).includes("herdr.space=sp-bot"), labelsOf(m.runs()[0]).join(" "));
});

test("worker: once Herdr shows its pane, its tab is moved right after its bot's and named after it; never focused", (t) => {
  const s = scene(t);
  labelBot(s, { "herdr.space": "sp-bot", "herdr.tab": "tb-bot" });
  s.setWindow(botWindow({ place: true, probe: join(s.app, "automagik-herdr/workers.jsonl") }));
  const r = s.cli(["worker", "fix the login form", "--branch", "feat/login", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.deepEqual(r.json().warnings, []);
  // Herdr put t100 in a tab of its own at the end (tb-t100, position 4): moved to 3, after tb-bot.
  assert.deepEqual(s.appDos(), [["tab.move", { id: "tb-t100", index: 3 }], ["tab.rename", { id: "tb-t100", name: "feat/login" }]]);
  assert.deepEqual(s.windowNow().spaces[0].tabs.map((x) => [x.id, x.name]), [["tb-a", "1"], ["tb-bot", "Dev"], ["tb-t100", "feat/login"], ["tb-c", "3"]]);
  // The workers.jsonl row was written before the tab setup, as launchSeat writes its rows first.
  assert.deepEqual(s.windowNow().probed, [["tab.move", true], ["tab.rename", true]]);
  assert.deepEqual(s.ledger().map((row) => [row.kind, row.terminal]), [["worker", "t100"]]);
  // No window to ask (worker.test's default): no tab setup, as before.
  const d = scene(t);
  labelBot(d, { "herdr.space": "sp-bot" });
  assert.equal(d.cli(["worker", "fix it", "--branch", "feat/down"]).code, 0);
  assert.deepEqual(d.appDos(), []);
  // Herdr never shows the pane (within the wait): the worker runs, its tab untouched, and says so.
  const n = scene(t);
  labelBot(n, { "herdr.space": "sp-bot" });
  n.setWindow(botWindow());
  const late = n.cli(["worker", "fix it", "--branch", "feat/late", "--json"]);
  assert.equal(late.code, 0, late.err);
  assert.match(late.json().warnings.join("\n"), /Herdr hadn't shown t100 after 0\.3s, so its tab isn't named or moved beside its bot's/);
  assert.deepEqual(n.appDos(), []);
  // AUTOMAGIK_HERDR_TAB_WAIT_MS=0 turns the tab setup off: the space label stays, no wait, no tab command, no warning.
  const off = scene(t);
  labelBot(off, { "herdr.space": "sp-bot", "herdr.tab": "tb-bot" });
  off.setWindow(botWindow({ place: true }));
  const quiet = off.cli(["worker", "fix it", "--branch", "feat/off", "--json"], { env: { AUTOMAGIK_HERDR_TAB_WAIT_MS: "0" } });
  assert.equal(quiet.code, 0, quiet.err);
  assert.ok(labelsOf(off.runs()[0]).includes("herdr.space=sp-bot"));
  assert.deepEqual([off.appDos(), quiet.json().warnings], [[], []]);
});

test("worker opens in a tab of its own in its bot's space: herdr.space at hc run, never herdr.tab; no space, no label", (t) => {
  const s = scene(t);
  // The bot's pane (t1) is in tab tb-bot of space sp-bot.
  const st = s.hcState();
  Object.assign(st.terminals.find((x) => x.address === "t1").labels, { "herdr.space": "sp-bot", "herdr.tab": "tb-bot" });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.equal(s.cli(["worker", "fix the login form", "--branch", "feat/login"]).code, 0);
  assert.equal(s.cli(["worker", "review it", "--branch", "feat/review", "--template", "dev-sol", "--role", "review"]).code, 0);
  for (const run of s.runs()) {
    const labels = labelsOf(run);
    assert.ok(labels.includes("herdr.space=sp-bot"), labels.join(" "));
    assert.equal(labels.some((l) => l.startsWith("herdr.tab=")), false, labels.join(" "));
  }
  // Set by hc run itself, so the worker never shows in the bot's tab first: no hc label after.
  assert.equal(s.calls().some((c) => c[0] === "label"), false);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t100").labels["herdr.space"], "sp-bot");
  // A bot whose pane has no space label: the worker gets no placement label, as before.
  const bare = scene(t);
  assert.equal(bare.cli(["worker", "fix it", "--branch", "feat/bare"]).code, 0);
  assert.equal(labelsOf(bare.runs()[0]).some((l) => l.startsWith("herdr.")), false, labelsOf(bare.runs()[0]).join(" "));
});

test("start and attach append a seat row to the ledger", (t) => {
  const s = scene(t);
  assert.equal(s.cli(["start", "Genie"], { from: null }).code, 0);
  const seat = s.ledger().find((r) => r.kind === "seat");
  assert.deepEqual([seat.terminal, seat.botId, seat.task, seat.worktree, seat.agent, seat.pid], ["t100", ID.main, null, s.project, "claude", 5100]);
  assert.equal(seat.project, s.project, "a seat row names its project (usagemeter: task null, project the key)");
  // Captain's label on t4 was imported into the attach ledger: the move is explicit.
  assert.equal(s.cli(["attach", "Captain", "t2", "--move"], { from: null }).code, 0);
  const attached = s.ledger().filter((r) => r.kind === "seat")[1];
  assert.deepEqual([attached.terminal, attached.botId, attached.agent, attached.pid], ["t2", ID.cap, "claude", 4000]);
  assert.deepEqual([attached.task, attached.project], [null, s.project]);
  assert.equal(seat.template, null, "a seat runs no template");
});

test("#1262: a seat start gets the longer hc run timeout too, and a timed-out run is recorded by name", (t) => {
  const s = scene(t);
  const done = join(s.root, "seat-run-answered");

  const r = s.cli(["start", "Genie"], { from: null, env: { ...runClock(done, 16_000), AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "20000" } });
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(done), "the seat's hc run was allowed to answer past the old 15 s timeout");
  const seat = s.ledger().find((x) => x.kind === "seat");
  assert.equal(seat.terminal, "t100");
  assert.equal(seat.botId, ID.main);
});

test("#1532 a seat found after hc run times out records the login it launched with", (t) => {
  const s = scene(t);
  const login = loginFixture(t, join(s.root, "acp", "cli-homes"), "claude");
  const record = JSON.parse(login.text);
  hcStateExtra(s, { onRunWrite: { path: login.recordPath, text: JSON.stringify({ ...record, sequence: record.sequence + 1 }) } });
  const r = s.cli(["start", "Genie", "--json"], { from: null,
    env: { ...login.env, AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "800",
      ...runClock(join(s.root, "run-timeout"), 1000, { timeout: true }) } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /hc run didn't answer .* its start is recorded/);
  assert.ok(s.runs()[0].includes(`CLAUDE_CONFIG_DIR=${login.dir}`));
  const [row] = s.ledger().filter((x) => x.event === "start" && x.kind === "seat");
  assert.deepEqual([row.terminal, row.generation, row.sequence], [r.json().terminal, record.claude.generation, record.sequence]);
});

// ---- hc templates ----

test("worker --template: hc's template form, a child of the bot's pane in the worktree, labelled; ledger names it", (t) => {
  const s = scene(t);
  const r = s.cli(["worker", "fix the login form", "--branch", "feat/login", "--template", "dev-sol", "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = s.runs()[0];
  const wt = join(s.project, ".claude/worktrees/feat-login");
  assert.deepEqual(run.slice(0, 3), ["run", "--bg", "--json"]);
  assert.equal(run[run.indexOf("--parent") + 1], "t1");
  assert.equal(run[run.indexOf("--cwd") + 1], wt);
  assert.equal(run[run.indexOf("--name") + 1], "feat-login");
  assert.deepEqual(labelsOf(run), [`worker.of=${ID.dev}`, "branch=feat/login", "worker.role=dev", "worker.template=dev-sol"]);
  assert.deepEqual(templateArgv(run), ["dev-sol", "fix the login form"], "the template sets its own command: no env, no agent argv");
  const out = r.json();
  assert.deepEqual([out.template, out.agent, out.model, out.effort, out.argv], ["dev-sol", null, null, null, null]);
  assert.doesNotMatch(r.err, /ignored/, "a per-task template sets the bot's defaults aside without a word");
  const [row] = s.ledger();
  assert.deepEqual({ ...row, at: undefined }, { event: "start", kind: "worker", terminal: "t100", pid: 5100, botId: ID.dev,
    task: null, worktree: wt, agent: null, model: null, effort: null, template: "dev-sol", role: "dev",
    branch: "feat/login", project: s.project, lead: ID.dev, base: git(s.project, "rev-parse", "main").trim(), created: true,
    swap: false, override: true, override_requested: null,
    core: "fakecore0000", created_ms: s.hcState().terminals.find((x) => x.address === "t100").created_ms, squad: ID.dev,
    session: null, generation: null, sequence: null, name: "feat-login", parent: "t1", at: undefined });
  // A codex template: no Claude hook in the worktree, and no warning about one.
  assert.equal(existsSync(join(wt, ".claude/settings.local.json")), false);
  assert.doesNotMatch(r.err, /session hook/);
  // Text output names the template and the agent it runs.
  const text = s.cli(["worker", "review it", "--branch", "feat/review", "--template", "opus-rev"]);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /template  opus-rev \(runs claude\)/);
  assert.ok(existsSync(join(s.project, ".claude/worktrees/feat-review/.claude/settings.local.json")), "a Claude template gets the hook");
});

// ---- #1262: hc's first-status wait outlasts the old 15 s program timeout ----

/** Puts `fields` on the scene's fake-hc state (a template that reports no status, say). */
const hcStateExtra = (s, fields) => {
  const st = s.hcState();
  Object.assign(st, fields);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
};

test("#1262: a template worker that reports no status is waited for past hc's 60 s first-status wait and recorded", (t) => {
  const s = scene(t);
  // hc itself waits 60 s for a template's new terminal to report a status before it answers.
  const done = join(s.root, "run-answered");
  const r = s.cli(["worker", "say hi", "--branch", "e2e/x", "--template", "mystery"],
    { env: runClock(done, 61_000) });
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(done), "hc's run was allowed to answer, not killed at 15 s");
  const row = s.ledger().find((x) => x.kind === "worker");
  assert.equal(row.terminal, "t100");
  assert.equal(row.template, "mystery");
  assert.doesNotMatch(r.err, /task wasn't delivered/, "hc answered: the task did go in");
});

test("#1262: an hc run that outlasts its timeout is still recorded: the terminal it started is found by name", (t) => {
  const s = scene(t);
  // The fake saves the terminal before the clock delivers the timeout.
  const r = s.cli(["worker", "say hi", "--branch", "e2e/x", "--template", "mystery"],
    { env: { AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "800",
      ...runClock(join(s.root, "run-timeout"), 1000, { timeout: true }) } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /e2e-x started, but its task wasn't delivered/);
  assert.match(r.err, /hc send t100/);
  const row = s.ledger().find((x) => x.kind === "worker");
  assert.equal(row.terminal, "t100");
  assert.equal(row.template, "mystery");
  assert.ok(s.hcState().terminals.some((x) => x.address === "t100" && x.state === "live"), "the worker is live");
});

test("#1262: the late lookup records the worker's own terminal, never a newer one whose name shares its prefix", (t) => {
  const s = scene(t);
  // Someone else's newer terminal, named with the worker's prefix: a lookup by prefix (or by the
  // newest terminal) must not record this one as the worker.
  const st = s.hcState();
  st.terminals.push({ address: "t99", name: "e2e-x-helper", cwd: s.project, state: "live", parent: null,
    created_ms: Date.now() + 1_000_000, labels: {}, foreground: { argv: ["zsh"], cwd: s.project, pid: 4999 },
    status: { app: "zsh", state: "idle" } });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["worker", "say hi", "--branch", "e2e/x", "--template", "mystery"],
    { env: { AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "800",
      ...runClock(join(s.root, "run-timeout"), 1000, { timeout: true }) } });
  assert.equal(r.code, 0, r.err);
  const row = s.ledger().find((x) => x.kind === "worker");
  assert.equal(row.terminal, "t100", "the worker's own terminal, never the newer t99");
  assert.match(r.err, /hc send t100/);
});

test("#1262: a timeout with no terminal under the name is a failed start, never a recorded worker", (t) => {
  const s = scene(t);
  // The timeout is delivered before the fake creates a terminal.
  const r = s.cli(["worker", "say hi", "--branch", "e2e/x", "--template", "mystery"],
    { env: { AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "800",
      ...runClock(join(s.root, "run-timeout"), 1000, { timeout: true, beforeRun: true }) } });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /didn't answer within 0.8s and no live terminal is named e2e-x/);
  assert.equal(s.ledger().some((x) => x.kind === "worker"), false, "no worker row for a terminal that never ran");
});

test("#1262: hc's first_message sent false is said as started without its task, and the worker is recorded", (t) => {
  const s = scene(t);
  hcStateExtra(s, { runFirstMessage: { sent: false, reason: "it never reported its status, so it may be showing a dialog" } });
  const r = s.cli(["worker", "say hi", "--branch", "e2e/x", "--template", "mystery"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /e2e-x started, but its task wasn't delivered/);
  assert.match(r.err, /hc send t100/);
  assert.equal(s.ledger().find((x) => x.kind === "worker").terminal, "t100");
});

test("worker --template with --agent, --model, --effort or --tier is refused before any worktree", (t) => {
  const s = scene(t);
  for (const extra of [["--model", "gpt-6.1-sol"], ["--agent", "codex"], ["--effort", "high"], ["--tier", "fast"]]) {
    const r = s.cli(["worker", "x", "--branch", "feat/x", "--template", "dev-sol", ...extra]);
    assert.equal(r.code, 2, extra.join(" "));
    assert.match(r.err, /A template owns its command: --template goes alone/);
  }
  const unknown = s.cli(["worker", "x", "--branch", "feat/x", "--template", "nope"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /hc has no template nope\. Its templates: dev-sol, opus-rev, mystery/);
  assert.equal(s.cli(["worker", "x", "--branch", "feat/x", "--template", "-x"]).code, 2, "not a template name");
  const empty = s.cli(["worker", "x", "--branch", "feat/x", "--template="]);
  assert.equal(empty.code, 2, "an empty --template is refused, never the default template");
  assert.match(empty.err, /--template needs a name/);
  assert.equal(s.runs().length, 0);
  assert.equal(existsSync(join(s.project, ".claude/worktrees/feat-x")), false);
});

test("worker: a bots.json template default is used; a per-task --agent sets it aside", (t) => {
  const file = team();
  file.bots[1].worker = { template: "dev-sol" };
  file.bots[2].worker = { ...file.bots[2].worker, template: "dev-sol" };
  const s = scene(t, { file });
  const r = s.cli(["worker", "build it", "--branch", "feat/build", "--json"], { from: "t4" });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(templateArgv(s.runs()[0]), ["dev-sol", "build it"]);
  assert.equal(r.json().template, "dev-sol");
  assert.doesNotMatch(r.err, /ignored/, "no agent, model or effort default to set aside");
  // The captain picks Claude for a reviewer: the template default steps aside.
  const o = s.cli(["worker", "review it", "--branch", "review/x", "--agent", "claude", "--json"], { from: "t4" });
  assert.equal(o.code, 0, o.err);
  assert.deepEqual(freshClaude(after(s.runs()[1])), ["claude", "--permission-mode", "auto", "review it"]);
  assert.deepEqual([o.json().template, o.json().agent], [null, "claude"]);
  assert.equal(labelsOf(s.runs()[1]).some((l) => l.startsWith("worker.template=")), false);
  assert.deepEqual(s.ledger().map((row) => row.template), ["dev-sol", null]);
  // Template and agent, model and effort all as defaults: the template wins, with a warning.
  const both = s.cli(["worker", "dev it", "--branch", "feat/dev", "--json"]);
  assert.equal(both.code, 0, both.err);
  assert.deepEqual(templateArgv(s.runs()[2]), ["dev-sol", "dev it"]);
  assert.match(both.err, /Dev's worker template dev-sol owns its command; its worker agent, model, effort defaults are ignored/);
  // --model alone is a per-task pick too: the default template steps aside for the default agent.
  const m = s.cli(["worker", "tune it", "--branch", "feat/tune", "--model", "gpt-6", "--json"]);
  assert.equal(m.code, 0, m.err);
  const tuned = grantsApart(after(s.runs()[3]));
  assert.deepEqual(tuned.words, ["codex", ...CODEX_MODE, ...TRUST(m.json().worktree), "--model", "gpt-6",
    "-c", "model_reasoning_effort=medium", "-c", "service_tier=default", "tune it"]);
  assert.deepEqual(tuned.dirs.slice(0, 2), workerGitDirs(s, "feat-tune"));
});

test("worker --template: an agent the command doesn't name skips the hook with a warning; no template list refuses", (t) => {
  const s = scene(t);
  const r = s.cli(["worker", "x", "--branch", "feat/x", "--template", "mystery"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /Can't tell which agent template mystery runs, so no session hook was written/);
  assert.equal(existsSync(join(s.project, ".claude/worktrees/feat-x/.claude/settings.local.json")), false);
  const old = scene(t, { templates: null });
  // No list: an unlisted name would run as a program (`--template rm`), so nothing starts.
  const o = old.cli(["worker", "x", "--branch", "feat/x", "--template", "rm"]);
  assert.equal(o.code, 1, o.err);
  assert.match(o.err, /hc templates gave no list .*rm can't be checked as a template.*Not started/);
  assert.equal(old.runs().length, 0);
  assert.equal(existsSync(join(old.project, ".claude/worktrees/feat-x")), false);
});

// ---- refusals ----

test("worker refuses outside a bot's pane: no HC_TERMINAL_ID, a pane with no bot label, a bot of no project here", (t) => {
  const s = scene(t);
  const none = s.cli(["worker", "x", "--branch", "feat/x"], { from: null });
  assert.equal(none.code, 1);
  assert.match(none.err, /Only a bot starts workers.*HC_TERMINAL_ID isn't set/);
  const plain = s.cli(["worker", "x", "--branch", "feat/x"], { from: "t2" });
  assert.equal(plain.code, 1);
  assert.match(plain.err, /t2 isn't a bot's pane/);
  // t3's bot= label names a bot no project defines, so the import leaves it out; a ledger row
  // tying t3 to that bot (written by hand here) is refused as a bot of no project here.
  assert.match(s.cli(["worker", "x", "--branch", "feat/x"], { from: "t3" }).err, /t3 isn't a bot's pane \(the attach ledger ties no bot to it\)/);
  bindIn(s, "t3", ID.stray, s.project);
  const stray = s.cli(["worker", "x", "--branch", "feat/x"], { from: "t3" });
  assert.equal(stray.code, 1);
  assert.match(stray.err, /plays bot b-zzzzzzzzzz, which no project here defines \(looked in .*proj\)/);
  assert.equal(s.runs().length, 0);
  assert.equal(existsSync(join(s.project, ".claude/worktrees")), false, "no worktree made");
  for (const args of [["worker", "--branch", "a"], ["worker", "x"], ["worker", "x", "--branch", "a", "--worktree", "b"], ["worker", "x", "--worktree", "b", "--base", "main"]]) {
    assert.equal(s.cli(args).code, 2, args.join(" "));
  }
});

test("worker refuses a worktree of a project the bot doesn't belong to", (t) => {
  const s = scene(t);
  const other = join(s.root, "other");
  mkdirSync(other);
  git(other, "init", "-q", "-b", "main");
  git(other, "commit", "-q", "--allow-empty", "-m", "start");
  const wt = join(s.root, "other-wt");
  git(other, "worktree", "add", "-q", "-b", "feat/y", wt);
  const r = s.cli(["worker", "y", "--worktree", wt]);
  assert.equal(r.code, 1);
  assert.match(r.err, /is a worktree of .*other, not of Dev's project/);
  assert.equal(s.runs().length, 0);
});

// ---- the bots.json field ----

test("bots.json worker: kept through parse, a form save and checkBots; an invalid one is dropped with a warning", () => {
  const text = JSON.stringify(team());
  const { file, raw, warnings } = parseBots(text);
  assert.deepEqual(warnings, []);
  assert.deepEqual(file.bots[2].worker, { agent: "codex", model: "gpt-5.5", effort: "medium" });
  // The form's entry names no worker field: a save keeps the stored one.
  const formEntry = { id: ID.dev, name: "Dev", kind: "member", role: "builds", instructions: "", look: { character: "star", colour: "blue" }, agent: "claude", lead: ID.main };
  const saved = applyBotEdit(raw, formEntry);
  assert.deepEqual(checkBots(saved, raw), []);
  assert.deepEqual(parseBots(JSON.stringify(saved)).file.bots[2].worker, { agent: "codex", model: "gpt-5.5", effort: "medium" });
  // A template default survives the same round-trip.
  const withTemplate = team();
  withTemplate.bots[1].worker = { template: "dev-sol", effort: "high" };
  const tp = parseBots(JSON.stringify(withTemplate));
  assert.deepEqual(tp.warnings, []);
  const resaved = applyBotEdit(tp.raw, { ...formEntry, id: ID.cap, name: "Captain", agent: "codex" });
  assert.deepEqual(checkBots(resaved, tp.raw), []);
  assert.deepEqual(parseBots(JSON.stringify(resaved)).file.bots[1].worker, { template: "dev-sol", effort: "high" });
  withTemplate.bots[1].worker = { template: "--x" };
  assert.match(parseBots(JSON.stringify(withTemplate)).warnings.join("\n"), /worker template starts with a dash/);
  withTemplate.bots[1].worker = { template: "dev sol; rm" };
  const odd = parseBots(JSON.stringify(withTemplate));
  assert.equal(odd.file.bots[1].worker, undefined, "not an hc template name: dropped");
  assert.match(odd.warnings.join("\n"), /b-bbbbbbbbbb: worker template "dev sol; rm" isn't an hc template name.*; ignored/);
  // An entry naming it empty removes it.
  assert.equal(applyBotEdit(raw, { ...formEntry, worker: {} }).bots[2].worker, undefined);
  const bad = team();
  bad.bots[1].worker = { model: 5 };
  const parsed = parseBots(JSON.stringify(bad));
  assert.equal(parsed.file.bots[1].worker, undefined);
  assert.ok(parsed.warnings.some((w) => /b-bbbbbbbbbb: worker model not text; ignored/.test(w)));
  assert.deepEqual(checkBots(bad), [], "like a bad model: ignored on reading, never a block on writing");
  bad.bots[1].worker = "codex";
  assert.ok(parseBots(JSON.stringify(bad)).warnings.some((w) => /worker is not an object/.test(w)));
});

test("create and edit --worker-agent/--worker-model/--worker-effort write the field; an empty value clears one", (t) => {
  const s = scene(t);
  const r = s.cli(["edit", "Genie", "--worker-agent", "claude-code", "--worker-model", "opus", "--worker-effort", "high"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.bots().bots[0].worker, { agent: "claude", model: "opus", effort: "high" });
  assert.equal(s.cli(["edit", "Genie", "--worker-model", "not-a-model"], { from: null }).code, 1, "a model off the agent's list");
  assert.equal(s.cli(["edit", "Genie", "--worker-effort", "Very High"], { from: null }).code, 2);
  assert.equal(s.cli(["edit", "Genie", "--worker-model="], { from: null }).code, 0);
  assert.deepEqual(s.bots().bots[0].worker, { agent: "claude", effort: "high" });
  s.cli(["edit", "Genie", "--worker-agent=", "--worker-effort="], { from: null });
  assert.equal(s.bots().bots[0].worker, undefined, "nothing left: removed");
  const c = s.cli(["create", "--name", "Tester", "--agent", "claude", "--worker-agent", "codex", "--worker-model", "gpt-5.5", "--json"], { from: null });
  assert.equal(c.code, 0, c.err);
  assert.deepEqual(c.json().bot.worker, { agent: "codex", model: "gpt-5.5" }, "codex lists no models here: any model is taken");
  assert.equal(s.cli(["edit", "Tester", "--worker-template", "dev-sol"], { from: null }).code, 0);
  assert.deepEqual(s.bots().bots.find((b) => b.name === "Tester").worker, { agent: "codex", model: "gpt-5.5", template: "dev-sol" });
  assert.equal(s.cli(["edit", "Tester", "--worker-template", "-x"], { from: null }).code, 2);
  assert.equal(s.cli(["edit", "Tester", "--worker-template="], { from: null }).code, 0);
  assert.deepEqual(s.bots().bots.find((b) => b.name === "Tester").worker, { agent: "codex", model: "gpt-5.5" });
  // --worker-agy-mode: a chosen Antigravity mode is stored; auto, the default, clears it.
  assert.equal(s.cli(["edit", "Tester", "--worker-agy-mode", "plan"], { from: null }).code, 0);
  assert.equal(s.bots().bots.find((b) => b.name === "Tester").worker.agyMode, "plan");
  const badMode = s.cli(["edit", "Tester", "--worker-agy-mode", "yolo"], { from: null });
  assert.equal(badMode.code, 2);
  assert.match(badMode.err, /--worker-agy-mode: Antigravity mode "yolo" isn't one of accept-edits, auto, plan\./);
  assert.equal(s.cli(["edit", "Tester", "--worker-agy-mode", "auto"], { from: null }).code, 0);
  assert.equal(s.bots().bots.find((b) => b.name === "Tester").worker.agyMode, undefined);
});

// ---- the pure parts ----

test("effortArgs: claude/antigravity --effort, codex -c model_reasoning_effort, pi/omp --thinking; others none", () => {
  assert.deepEqual(effortArgs("claude", "high"), ["--effort", "high"]);
  assert.deepEqual(effortArgs("codex", "low"), ["-c", "model_reasoning_effort=low"]);
  assert.deepEqual(effortArgs("pi", "max"), ["--thinking", "max"]);
  assert.deepEqual(effortArgs("omp", "xhigh"), ["--thinking=xhigh"]);
  assert.deepEqual(effortArgs("antigravity", "xhigh"), ["--effort", "xhigh"]);
  assert.deepEqual(effortArgs("grok", "high"), []);
  assert.deepEqual(effortArgs("gemini", "high"), [], "gemini is retired");
  assert.deepEqual(effortArgs("claude", null), []);
  const plan = workerPlan({ name: "G", agent: "grok", worker: { effort: "high" } });
  assert.equal(plan.effort, null);
  assert.deepEqual(plan.argv, ["grok"]);
  assert.match(plan.warnings[0], /Grok has no effort flag; effort high left out/);
  const agy = workerPlan({ name: "A", agent: "antigravity", worker: { model: "gemini-4-argon-high", effort: "max" } });
  assert.deepEqual(agy.argv, ["agy", "--dangerously-skip-permissions", "--mode", "auto", "--model", "gemini-4-argon-high", "--effort", "max"]);
  assert.equal(agy.agyMode, "auto", "the default mode is always passed");
  assert.deepEqual(agy.warnings, []);
  const chosen = workerPlan({ id: ID.dev, name: "A", agent: "antigravity", worker: { agyMode: "plan" } });
  assert.deepEqual([chosen.agyMode, chosen.argv], ["plan", ["agy", "--dangerously-skip-permissions", "--mode", "plan"]]);
  const unknown = workerPlan({ id: ID.dev, name: "A", agent: "antigravity", worker: { agyMode: "yolo" } });
  assert.equal(unknown.error, 'A\'s workers: Antigravity mode "yolo" isn\'t one of accept-edits, auto, plan. '
    + `Fix it with am edit ${ID.dev} --worker-agy-mode <accept-edits|auto|plan>.`);
  assert.equal(unknown.error.includes("\n"), false, "one clear line");
  // Another agent's worker defaults never add mode words: its argv stays as it was.
  const claude = workerPlan({ id: ID.dev, name: "A", agent: "claude", worker: { agyMode: "plan" } });
  assert.deepEqual([claude.agyMode, claude.argv], [null, ["claude", "--settings", CLAUDE_PERSON_SETTINGS, "--permission-mode", "auto"]]);
  const legacy = workerPlan({ name: "L", agent: "claude" }, { agent: "gemini", effort: "low" });
  assert.equal(legacy.agent, "antigravity", "a typed gemini runs antigravity");
  assert.deepEqual(legacy.argv, ["agy", "--dangerously-skip-permissions", "--mode", "auto", "--effort", "low"]);
  assert.match(workerPlan({ name: "G", agent: "claude" }, { agent: "nope" }).error, /isn't a coding agent/);
  assert.match(workerPlan({ name: "G", agent: "claude" }, { effort: "$(x)" }).error, /isn't an effort level/);
});

test("the per-bot proxy switch defaults off and enables only boolean true on Linux", () => {
  for (const bot of [undefined, {}, { hcProxy: false }, { hcProxy: "true" },
    { hcProxy: 1 }, { AM_HC_PROXY: "1" }]) {
    assert.equal(hcProxyEnabled(bot, "linux"), false);
  }
  assert.equal(hcProxyEnabled({ hcProxy: true }, "linux"), true);
  for (const platform of ["darwin", "win32"]) {
    assert.equal(hcProxyEnabled({ hcProxy: true }, platform), false);
  }
});

test("worker args: the default dsh-tui worker keeps the old argv; only sandbox:true wraps it", () => {
  const args = workerArgs({ botId: ID.dev, branch: "feat/a", cwd: "/p/wt", parent: "t1", agent: "dsh-tui", argv: ["dsh-tui"],
    task: "fix it", path: "/bin" });
  const tail = args.slice(args.indexOf("--") + 1);
  assert.deepEqual(tail, [ENV, `PATH=${GUARD_DIR}:/bin`, "dsh-tui", "--", "fix it"]);
});

test("worker args: a sandboxed dsh-tui worker runs through the per-pane helper", () => {
  const args = workerArgs({ botId: ID.dev, branch: "feat/a", cwd: "/p/wt", parent: "t1", agent: "dsh-tui", argv: ["dsh-tui"],
    task: "fix it", path: "/bin", project: "/p", sandbox: true, stableRoot: "/stable" });
  const tail = args.slice(args.indexOf("--") + 1);
  assert.deepEqual(tail, ["/usr/bin/env", `PATH=${stableGuardDir("/stable")}:/bin`, "/bin/sh", stableRunner("/stable"),
    stableHelper("/stable"), "--bot", ID.dev, "--project", "/p", "--worker", "--", "dsh-tui", "--", "fix it"]);
});

test("workers.js: hc run arguments, slugs, worktree list, base order, ledger rows, session changes", () => {
  assert.deepEqual(workerArgs({ botId: ID.dev, branch: "feat/a", name: "feat-a", cwd: "/p/wt", parent: "t1", model: "opus", effort: null, argv: ["claude", "--model", "opus"], task: "do; rm -rf /" }),
    ["run", "--bg", "--json", "--name", "feat-a", "--cwd", "/p/wt", "--label", `worker.of=${ID.dev}`, "--label", "branch=feat/a",
      "--label", "worker.model=opus", "--parent", "t1", "--", "claude", "--model", "opus", "do; rm -rf /"]);
  assert.equal(branchSlug("Feat/Login Form"), "feat-login-form");
  assert.deepEqual(parseWorktrees("worktree /p\nHEAD 1\nbranch refs/heads/main\n\nworktree /p/w\nHEAD 2\ndetached\n"),
    [{ path: "/p", branch: "main", detached: false, bare: false }, { path: "/p/w", branch: null, detached: true, bare: false }]);
  assert.deepEqual(baseCandidates(null, "origin/dev"), ["origin/dev", "dev", "origin/main", "main", "origin/master", "master"]);
  assert.deepEqual(baseCandidates("v1", "origin/dev"), ["v1"]);
  assert.equal(startRow({ kind: "seat", terminal: "t1", botId: ID.main, at: 0 }).at, "1970-01-01T00:00:00.000Z");
  assert.deepEqual(readLedger('{"a":1}\n{torn\n\n[1]\n{"b":2}\n'), [{ a: 1 }, { b: 2 }]);
  const get = { labels: { "agent.session": "s1" } };
  assert.equal(sessionChange(get, JSON.stringify({ session_id: "s1" })), null, "same session: nothing");
  const s2 = JSON.stringify({ session_id: "s2", transcript_path: "/x.jsonl" });
  assert.deepEqual(sessionChange(get, s2),
    { session: "s2", transcript: "/x.jsonl", fresh: true, label: null }, "no folder rule: no path");
  assert.equal(sessionChange(get, "not json"), null);
  // The transcript label (RFC 0015 delivery 2): set beside a new session, set alone for a known
  // session that lacks it or holds another, never for a path the rule refuses.
  const yes = (path) => path;
  const no = () => null;
  const at = (session, transcript_path) => JSON.stringify({ session_id: session, transcript_path });
  assert.deepEqual(sessionChange({ labels: {} }, at("s1", "/x.jsonl"), yes),
    { session: "s1", transcript: "/x.jsonl", fresh: true, label: "/x.jsonl" });
  assert.deepEqual(sessionChange(get, at("s1", "/x.jsonl"), yes),
    { session: "s1", transcript: "/x.jsonl", fresh: false, label: "/x.jsonl" }, "labelled before");
  const both = { labels: { "agent.session": "s1", "agent.transcript": "/x.jsonl" } };
  assert.equal(sessionChange(both, at("s1", "/x.jsonl"), yes), null, "both labels hold: nothing");
  assert.deepEqual(sessionChange(both, at("s1", "/y.jsonl"), yes).label, "/y.jsonl", "stale");
  assert.equal(sessionChange(get, at("s1", "/x.jsonl"), no), null, "refused, same session");
  assert.deepEqual(sessionChange(get, at("s1", "/l.jsonl"), () => "/real.jsonl").label, "/l.jsonl",
    "the path as given (the textual check on another machine passes it), not the real one");
  assert.equal(sessionChange(get, at("s1", "/x.jsonl"), () => true), null, "only a path accepts");
  assert.deepEqual(sessionChange(both, at("s2", "/z.jsonl"), no),
    { session: "s2", transcript: "/z.jsonl", fresh: true, label: "" }, "a new session drops it");
  assert.deepEqual(sessionChange(get, at("s2", "/z.jsonl"), no).label, null, "none to drop");
  assert.equal(sessionChange(both, JSON.stringify({ session_id: "s2" }), yes).label, "", "no path");
  // The template form: `<template> <task>` after the options, no `--`, the template label, no env and no model labels.
  assert.deepEqual(workerArgs({ botId: ID.dev, branch: "feat/a", name: null, cwd: "/p/wt", parent: "t1", model: null, effort: null,
    argv: null, task: "do it", template: "dev-sol", path: "/x/bin" }),
  ["run", "--bg", "--json", "--cwd", "/p/wt", "--label", `worker.of=${ID.dev}`, "--label", "branch=feat/a",
    "--label", "worker.template=dev-sol", "--parent", "t1", "dev-sol", "do it"]);
  assert.deepEqual(runArgv(workerArgs({ botId: ID.dev, branch: "b", cwd: "/w", parent: "t1", argv: ["omp"], task: "t", path: "/a:/b" })),
    ["/usr/bin/env", "PATH=/a:/b", "omp", "t"]);
  // agy takes its first prompt only through -i; a bare trailing task is an error to it. With no permission
  // file named, the launch carries no skip-permissions flag (#955).
  const agyPlan = workerPlan({ name: "A", agent: "antigravity", worker: { model: "gemini-4-argon-high", effort: "high" } });
  assert.deepEqual(workerArgs({ botId: ID.dev, branch: "feat/a", name: "feat-a", cwd: "/p/wt", parent: "t1", agent: agyPlan.agent,
    model: agyPlan.model, effort: agyPlan.effort, agyMode: agyPlan.agyMode, argv: agyPlan.argv, task: "fix the build", path: "/x/bin" }),
  ["run", "--bg", "--json", "--name", "feat-a", "--cwd", "/p/wt", "--label", `worker.of=${ID.dev}`, "--label", "branch=feat/a",
    "--label", "worker.model=gemini-4-argon-high", "--label", "worker.effort=high", "--parent", "t1", "--",
    "/usr/bin/env", `PATH=${KILL_GUARD_DIR}:/x/bin`, "agy", "--mode", "auto", "--model", "gemini-4-argon-high", "--effort", "high", "-i", "fix the build"]);
  // A chosen mode is kept in the label, so Restart --tree runs the worker with the same --mode.
  const plan = workerPlan({ name: "A", agent: "antigravity", worker: { agyMode: "plan" } });
  assert.ok(labelsOf(workerArgs({ botId: ID.dev, branch: "feat/a", cwd: "/p/wt", parent: "t1", agent: plan.agent,
    agyMode: plan.agyMode, argv: plan.argv, task: "t", path: "/x/bin" })).includes("worker.agyMode=plan"));
  assert.ok(!labelsOf(workerArgs({ botId: ID.dev, branch: "feat/a", cwd: "/p/wt", parent: "t1", agent: "antigravity",
    agyMode: "auto", argv: ["agy", "--mode", "auto"], task: "t", path: "/x/bin" })).some((l) => l.startsWith("worker.agyMode=")),
  "the default isn't a label");
  assert.deepEqual(promptArgs("antigravity", "t"), ["-i", "t"]);
  assert.deepEqual(promptArgs("claude", "t"), ["t"]);
  assert.deepEqual(promptArgs(undefined, "t"), ["t"], "no agent named: the bare task, as before");
  assert.deepEqual(TEMPLATES.map((x) => templateAgent(x.command)), ["codex", "claude", null]);
  assert.equal(templateAgent("claude-wrapper --model x"), null, "a word of its own, not a prefix");
  // A template command may be a quoted shell wrapper: look inside sh -c / bash -c (F2).
  assert.equal(templateAgent('sh -c "omp --auto-approve"'), "omp");
  assert.equal(templateAgent("bash -c 'claude --model x'"), "claude");
  assert.equal(templateAgent('/usr/bin/env PATH=/x /bin/sh -c "omp --auto-approve"'), "omp");
  assert.equal(templateAgent('sh -c "claude --model omp-turbo"'), "claude", "the quoted command's own agent");
  // The agent is each simple command's PROGRAM, never a bare agent word in an argument (F2).
  assert.equal(templateAgent('sh -c "claude; omp"'), null, "two programs with two agents: fail closed");
  assert.equal(templateAgent('sh -c "echo omp"'), null, "omp is an argument, not a program");
  assert.equal(templateAgent('sh -c "cd x && omp --auto-approve"'), "omp");
  assert.equal(templateAgent('env A=1 sh -c "exec omp"'), "omp");
  assert.equal(templateAgent("omp | tee log"), "omp");
  assert.equal(startRow({ kind: "worker", terminal: "t9", botId: ID.dev, template: "dev-sol" }).template, "dev-sol");
  assert.match(workerPlan({ name: "G", agent: "claude" }, { template: "x", model: "m" }).error, /--template goes alone, without --model/);
  assert.equal(sessionChange(null, JSON.stringify({ session_id: "s2" })), null);
});

test("the bot briefing says a bot doesn't code: one worker per task, checked, ended with worker kill once merged", async () => {
  const { briefingText, WORKER_LINE, BRIEFING_LIMIT } = await import("../mods/am-sidebar/briefingText.mjs");
  const file = parseBots(JSON.stringify(team())).file;
  const text = briefingText({ self: { ...file.bots[2], instructions: "x".repeat(MAX_INSTRUCTIONS) }, file });
  assert.ok(text.includes(WORKER_LINE));
  assert.match(WORKER_LINE, /am worker/);
  assert.match(WORKER_LINE, /reports and closes its pane with `am worker done --report <file>`/);
  assert.match(WORKER_LINE, /still listed once the task merges, end it with `am worker kill <terminal>`/);
  assert.match(WORKER_LINE, /Before retiring a seat, run `am workers <bot> --json`/);
  assert.doesNotMatch(WORKER_LINE, /hc kill/, "hc kill is the main bot's only (#955)");
  assert.ok(text.length <= BRIEFING_LIMIT);
});

test("the briefing #1129: a member is told a plain hc run child is the main bot's to end, in both renders; the main bot isn't", async () => {
  const { briefingText, launchBriefingText, PLAIN_RUN_LINE, WORKER_LINE, BRIEFING_LIMIT } = await import("../mods/am-sidebar/briefingText.mjs");
  const file = parseBots(JSON.stringify(team())).file;
  const [main, , member] = file.bots;
  assert.match(PLAIN_RUN_LINE, /plain `hc run`/);
  assert.match(PLAIN_RUN_LINE, /`am worker kill` refuses it/);
  assert.match(PLAIN_RUN_LINE, /Only the project's main bot can end it, including after a handoff or restart/);
  assert.match(PLAIN_RUN_LINE, /Start with `am worker`/);
  const cleanup = "A plain `hc run` starts an ordinary terminal. "
    + "Only the project's main bot can end it, including after a handoff or restart.";
  for (const render of [briefingText, launchBriefingText]) {
    const mine = render({ self: member, file });
    assert.ok(mine.includes(PLAIN_RUN_LINE), `${render.name}: a member`);
    assert.ok(mine.includes(WORKER_LINE), `${render.name}: the worker line stays`);
    assert.ok(mine.length <= BRIEFING_LIMIT);
    for (const [mode, self, isGit] of [["outside git", member, false], ["opted out", { ...member, code: false }, true]]) {
      const text = render({ self, file, isGit });
      assert.ok(text.includes(cleanup), `${render.name}: ${mode}`);
      assert.doesNotMatch(text, /\bam workers?\b/, `${render.name}: ${mode}`);
    }
    assert.doesNotMatch(render({ self: main, file }), /A plain `hc run`/, `${render.name}: the main bot`);
  }
});

// ---- review fixes ----

// ---- roles and one writer per worktree ----

/** Puts terminals into the fake hc's state (panes of ranked bots, workers started elsewhere). */
const addTerminals = (s, ...terms) => {
  const st = s.hcState();
  st.terminals.push(...terms);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
};
const worker = (address, cwd, labels) => ({ ...term(address, { cwd }), labels });

test("worker --role: defaults from each rank; a bad --role exits 2; the worker.role label and the ledger role", (t) => {
  const R = { tester: "b-dddddddddd", reviewer: "b-eeeeeeeeee", fixer: "b-ffffffffff", captain: "b-gggggggggg", dev: "b-hhhhhhhhhh" };
  const file = team();
  for (const [rank, id] of Object.entries(R)) file.bots.push(bot(id, "member", { name: `R ${rank}`, rank }));
  const s = scene(t, { file });
  addTerminals(s, ...Object.entries(R).map(([rank, id]) => term(`p-${rank}`, { bot: id, cwd: s.project })));
  const want = { tester: "test", reviewer: "review", fixer: "fix", captain: "dev", dev: "dev" };
  for (const [rank, role] of Object.entries(want)) {
    const r = s.cli(["worker", "go", "--branch", `feat/${rank}`, "--json"], { from: `p-${rank}` });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json().role, role, `a ${rank} bot's worker defaults to ${role}`);
    assert.ok(labelsOf(s.runs().at(-1)).includes(`worker.role=${role}`));
    assert.equal(s.ledger().at(-1).role, role);
  }
  const plain = s.cli(["worker", "go", "--branch", "feat/plain"]);
  assert.equal(plain.code, 0, plain.err);
  assert.match(plain.out, /^t\d+\n {2}role {6}dev\n/, "no rank: dev, shown in the text output");
  // A captain passes --role explicitly.
  const asked = s.cli(["worker", "go", "--branch", "feat/asked", "--role", "test", "--json"], { from: "p-captain" });
  assert.equal(asked.json().role, "test");
  assert.equal(s.hcState().terminals.find((x) => x.address === asked.json().terminal).labels["worker.role"], "test");
  const runs = s.runs().length;
  for (const bad of [["--role", "boss"], ["--role="], ["--role", "reviewer"]]) {
    const r = s.cli(["worker", "go", "--branch", "feat/bad", ...bad]);
    assert.equal(r.code, 2, `${bad.join(" ")}: ${r.err}`);
    assert.match(r.err, /--role is one of dev, test, review, fix/);
  }
  assert.equal(s.runs().length, runs, "nothing started");
  assert.equal(existsSync(join(s.project, ".claude/worktrees/feat-bad")), false, "refused before any worktree is made");
  // Without --task the branch is in the branch label, and a seat row's role is null.
  assert.ok(labelsOf(s.runs().at(-1)).includes("branch=feat/asked"));
  assert.equal(startRow({ kind: "seat", terminal: "t1", botId: ID.main }).role, null);
});

test("worker: one writer per worktree across bots; reviewers alongside; one bot's reviewers one per branch", async (t) => {
  const s = scene(t);
  assert.equal(s.cli(["worker", "one", "--branch", "feat/login"]).code, 0);
  for (const [from, role] of [["t1", "dev"], ["t4", "dev"], ["t4", "test"], ["t4", "fix"]]) {
    const r = s.cli(["worker", "again", "--branch", "feat/login", "--role", role], { from });
    assert.equal(r.code, 1, `${from} ${role}`);
    assert.match(r.err, /feat-login already has a live writer: t100 \(Dev's dev\)\. One writer per worktree\. /);
    assert.match(r.err, /Check it \(hc read t100\) or end it \(hc kill t100\) before starting another\./);
  }
  assert.equal(s.runs().length, 1);
  // Reviewers start alongside the writer, one per bot per branch.
  const review = s.cli(["worker", "review", "--branch", "feat/login", "--role", "review"], { from: "t4" });
  assert.equal(review.code, 0, review.err);
  const twice = s.cli(["worker", "review", "--branch", "feat/login", "--role", "review"], { from: "t4" });
  assert.equal(twice.code, 1);
  assert.match(twice.err, /Captain already has a live review worker on feat\/login: t101\. Check it \(hc read t101\) or end it \(hc kill t101\)/);
  assert.equal(s.cli(["worker", "review", "--branch", "feat/login", "--role", "review"]).code, 0, "another bot's reviewer");
  assert.equal(s.cli(["worker", "review", "--branch", "feat/other", "--role", "review"], { from: "t4" }).code, 0,
    "the same bot reviews another branch in parallel");
  // The writer ends: reviewers hold nothing, so another bot's writer may start.
  s.finish("t100");
  assert.equal(s.cli(["worker", "fix it", "--branch", "feat/login", "--role", "fix"], { from: "t4" }).code, 0);
  // Two bots' writers at once on one worktree: one starts, the other is refused.
  const wt = join(s.project, ".claude/worktrees/feat-conc");
  git(s.project, "worktree", "add", "-q", "-b", "feat/conc", wt);
  const both = await Promise.all([s.cliAsync(["worker", "c", "--worktree", wt]), s.cliAsync(["worker", "c", "--worktree", wt], { from: "t4" })]);
  assert.deepEqual(both.map((r) => r.code).sort(), [0, 1]);
  assert.equal(s.runs().filter((r) => r[r.indexOf("--cwd") + 1] === wt).length, 1);
});

test("worker: a live worker with no worker.role label holds its worktree as a writer; cwd compared as a real path", (t) => {
  const s = scene(t);
  const wt = join(s.project, ".claude/worktrees/feat-old");
  git(s.project, "worktree", "add", "-q", "-b", "feat/old", wt);
  const link = join(s.root, "old-link");
  symlinkSync(wt, link);
  addTerminals(s,
    worker("t50", link, { "worker.of": ID.cap, task: "feat/old" }), // started before roles, its cwd through a symlink
    worker("t51", wt, {}), // a plain terminal in the worktree: no worker
    worker("far/t9", wt, { "worker.of": ID.cap, task: "feat/old", "worker.role": "dev" })); // another machine: not seen
  const r = s.cli(["worker", "go", "--worktree", wt]);
  assert.equal(r.code, 1);
  assert.match(r.err, /already has a live writer: t50 \(Captain's worker, no role label\)\. One writer per worktree\. Check it \(hc read t50\)/);
  assert.equal(s.cli(["worker", "look", "--worktree", wt, "--role", "review"]).code, 0, "a reviewer may start beside it");
  s.finish("t50");
  const now = s.cli(["worker", "go", "--worktree", wt, "--json"]);
  assert.equal(now.code, 0, now.err);
  assert.equal(now.json().role, "dev");
});

test("worker: the check and the start run under one lock per worktree, named by its real path's hash", async (t) => {
  const { worktreeLock } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const s = scene(t);
  const [a, b] = [join(s.root, "wa"), join(s.root, "wb")];
  mkdirSync(a);
  mkdirSync(b);
  symlinkSync(a, join(s.root, "wa-link"));
  assert.match(worktreeLock("/L", a), /^\/L\/worktree-[0-9a-f]{16}\.lock$/);
  assert.notEqual(worktreeLock("/L", a), worktreeLock("/L", b), "two worktrees, two locks");
  assert.equal(worktreeLock("/L", join(s.root, "wa-link")), worktreeLock("/L", a), "one folder, one lock, by its real path");
  // Held while hc runs: the fake hc wrapper lists the lock folder on every call.
  const lockDir = join(s.app, "automagik-herdr");
  const seen = join(s.root, "locks.txt");
  exe(join(s.root, "bin/hc"), `#!/bin/sh\nls "${lockDir}" >> "${seen}" 2>/dev/null\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  assert.equal(s.cli(["worker", "go", "--branch", "feat/lock"]).code, 0);
  const wt = join(s.project, ".claude/worktrees/feat-lock");
  const listed = readFileSync(seen, "utf8");
  assert.ok(listed.includes(worktreeLock(lockDir, wt).slice(lockDir.length + 1)), listed);
  assert.doesNotMatch(listed, /worker-b-/, "no per-bot lock any more");
});

test("workers.js: workerRole from the rank or --role, writesWorktree, the role label in both hc run forms", () => {
  assert.deepEqual(["tester", "reviewer", "fixer", "captain", "dev", undefined].map((rank) => workerRole({ rank }).role),
    ["test", "review", "fix", "dev", "dev", "dev"]);
  assert.deepEqual(workerRole({ rank: "reviewer" }, "dev"), { role: "dev" });
  assert.match(workerRole({}, "boss").error, /--role is one of dev, test, review, fix, not "boss"/);
  assert.deepEqual([{ "worker.role": "dev" }, { "worker.role": "test" }, { "worker.role": "fix" }, {}, { "worker.role": "review" }]
    .map(writesWorktree), [true, true, true, true, false]);
  assert.deepEqual(labelsOf(workerArgs({ botId: ID.dev, branch: "b", role: "review", cwd: "/w", parent: "t1", argv: ["claude"], task: "t" })),
    [`worker.of=${ID.dev}`, "branch=b", "worker.role=review"]);
  assert.deepEqual(labelsOf(workerArgs({ botId: ID.dev, branch: "b", role: "fix", cwd: "/w", parent: "t1", task: "t", template: "dev-sol" })),
    [`worker.of=${ID.dev}`, "branch=b", "worker.role=fix", "worker.template=dev-sol"]);
  assert.equal(startRow({ kind: "worker", terminal: "t9", botId: ID.dev, role: "test" }).role, "test");
});
test("worker: a model starting with a dash is refused, from --model, --worker-model or bots.json", (t) => {
  const file = team();
  file.bots[2].worker = { agent: "claude", model: "--dangerously-skip-permissions" };
  const s = scene(t, { file });
  const flag = s.cli(["worker", "x", "--branch", "feat/x", "--model=--dangerously-skip-permissions"]);
  assert.equal(flag.code, 2);
  assert.match(flag.err, /starts with a dash/);
  assert.equal(s.cli(["edit", "Genie", "--worker-model=-x"], { from: null }).code, 2);
  // The stored one is invalid: dropped on reading, so the worker runs its agent's default.
  assert.match(parseBots(JSON.stringify(file)).warnings.join("\n"), /worker model starts with a dash/);
  const r = s.cli(["worker", "x", "--branch", "feat/x", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(freshClaude(after(s.runs()[0])), ["claude", "--permission-mode", "auto", "x"]);
});

test("worker: task worktrees are excluded from the main checkout; master is the last base; colliding folders are named", (t) => {
  const s = scene(t, { branch: "master" });
  const r = s.cli(["worker", "x", "--branch", "feat/a", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().base, "master");
  assert.ok(readFileSync(join(s.project, ".git/info/exclude"), "utf8").split("\n").includes("/.claude/worktrees/"));
  const status = git(s.project, "status", "--porcelain", "--untracked-files=all");
  assert.equal(status.split("\n").some((l) => l.includes(".claude/")), false, status);
  const clash = s.cli(["worker", "y", "--branch", "Feat-A"]);
  assert.equal(clash.code, 1);
  assert.match(clash.err, /Branch Feat-A uses the same folder as branch feat\/a/);
});

test("worker: --project must define the calling pane's bot; a missing hook script names the usage link", (t) => {
  const s = scene(t, { briefing: false });
  const other = join(s.root, "plain");
  mkdirSync(other);
  const r = s.cli(["worker", "x", "--branch", "feat/x", "--project", other]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--project .*plain doesn't define bot b-cccccccccc, which t1 plays .*it's defined in .*proj\./);
  assert.equal(s.cli(["worker", "x", "--branch", "feat/x", "--project", s.project, "--agent", "claude"]).code, 0);
  const w = s.cli(["worker", "y", "--branch", "feat/y", "--agent", "claude"]);
  assert.match(w.err, /The feat\/y worker's Claude session won't be linked to usage/);
  assert.doesNotMatch(w.err, /gets no/);
});

// ---- the task contract (Genie R1-17): --task, --lead, <id>-<role>, labels, ledger, planned swaps ----

const R = { reviewer: "b-eeeeeeeeee", fixer: "b-ffffffffff" };
const LEAD = "session-0f1e2d3c-4b5a-4968-8776-655443322110";
/** A scene with a reviewer and a fixer bot, whose panes are p-reviewer and p-fixer. */
function rankedScene(t, file = team()) {
  for (const [rank, id] of Object.entries(R)) file.bots.push(bot(id, "member", { name: `R ${rank}`, rank }));
  const s = scene(t, { file });
  addTerminals(s, ...Object.entries(R).map(([rank, id]) => term(`p-${rank}`, { bot: id, cwd: s.project })));
  return s;
}
/** A worktree on `branch` made the way Genie makes one (`git worktree add -b`), from main. */
const genieWorktree = (s, branch) => {
  const wt = join(s.project, ".claude/worktrees", branch.replace(/\//g, "-"));
  git(s.project, "worktree", "add", "-q", "-b", branch, wt);
  return wt;
};

test("worker --task: Genie's short id only; t_ ids get the exact message; bad shapes exit 2; nothing starts", (t) => {
  const s = scene(t);
  const tid = s.cli(["worker", "go", "--branch", "fix/t_9-x", "--task", "t_9f3a"]);
  assert.equal(tid.code, 2);
  assert.equal(tid.err, "am: internal Genie id; pass the short id gn-N, gh-N or gl-N\n");
  for (const bad of ["GL-231", "-gl-1", "gl_231", "gl.231", "", `g${"1".repeat(41)}`, "gl 231"]) {
    const r = s.cli(["worker", "go", "--branch", `fix/x-${bad}`, `--task=${bad}`]);
    assert.equal(r.code, 2, `${JSON.stringify(bad)}: ${r.err}`);
    assert.match(r.err, /--task/);
  }
  assert.equal(s.cli(["worker", "go", "--branch", `fix/${"a".repeat(25)}`, "--task", "a".repeat(25), "--json"]).code, 0,
    "a 25-character id fits hc's names as <id>-dev");
  assert.equal(s.runs().length, 1);
  assert.equal(existsSync(join(s.project, ".claude/worktrees/fix-t_9-x")), false, "refused before any worktree is made");
});

test("worker --task --branch: the branch must contain the id; --worktree is Genie's flow, with no branch check", (t) => {
  const s = scene(t);
  const off = s.cli(["worker", "go", "--branch", "feat/login", "--task", "gl-231"]);
  assert.equal(off.code, 2);
  assert.match(off.err, /--branch feat\/login doesn't contain the task id gl-231/);
  assert.equal(existsSync(join(s.project, ".claude/worktrees/feat-login")), false);
  // The id as a whole token: gl-23 is not in fix/gl-231-login, nor gl-231 in xgl-231.
  for (const [branch, id] of [["fix/gl-231-login", "gl-23"], ["fix/xgl-231", "gl-231"], ["fix/gl-231a", "gl-231"]]) {
    const r = s.cli(["worker", "go", "--branch", branch, "--task", id]);
    assert.equal(r.code, 2, `${branch} ${id}: ${r.err}`);
    assert.match(r.err, /doesn't contain the task id/);
  }
  assert.deepEqual(["gl-231", "fix/gl-231", "gl-231/x", "a_gl-231_b", "fix/gl-231-login", "x-gl-231"].map((b) => branchNamesTask(b, "gl-231")),
    [true, true, true, true, true, true]);
  assert.deepEqual(["fix/gl-2310", "fix/agl-231", "fix/gl-231.x", "fix/gl-23"].map((b) => branchNamesTask(b, "gl-231")),
    [false, false, false, false]);
  const on = s.cli(["worker", "go", "--branch", "fix/gl-231-login", "--task", "gl-231", "--json"]);
  assert.equal(on.code, 0, on.err);
  assert.equal(on.json().branch, "fix/gl-231-login");
  const wt = genieWorktree(s, "feat/anything");
  const genie = s.cli(["worker", "go", "--worktree", wt, "--task", "gh-1415", "--json"]);
  assert.equal(genie.code, 0, genie.err);
  assert.equal(genie.json().task, "gh-1415");
});

test("worker --lead: defaults to the calling bot; a bot id or a Genie session; reviewers and fixers must pass it", (t) => {
  const s = rankedScene(t);
  const own = s.cli(["worker", "go", "--branch", "fix/gl-1-a", "--task", "gl-1", "--json"]);
  assert.equal(own.code, 0, own.err);
  assert.equal(own.json().lead, ID.dev);
  assert.ok(labelsOf(s.runs().at(-1)).includes(`task.lead=${ID.dev}`));
  assert.equal(s.ledger().at(-1).lead, ID.dev);
  const session = s.cli(["worker", "go", "--branch", "fix/gl-2-a", "--task", "gl-2", "--lead", LEAD]);
  assert.equal(session.code, 0, session.err);
  assert.ok(labelsOf(s.runs().at(-1)).includes(`task.lead=${LEAD}`));
  const runs = s.runs().length;
  for (const bad of ["Dev", "b-AAAAAAAAAA", "b-abc", "session-xyz", "t_1"]) {
    const r = s.cli(["worker", "go", "--branch", "fix/gl-3-a", "--task", "gl-3", "--lead", bad]);
    assert.equal(r.code, 2, `${bad}: ${r.err}`);
    assert.match(r.err, /--lead: .* isn't a bot id \(b- plus 10 base32 characters\) or a Genie session \(session-<uuid>\)/);
  }
  for (const rank of ["reviewer", "fixer"]) {
    const r = s.cli(["worker", "go", "--branch", `fix/gl-4-${rank}`, "--task", "gl-4"], { from: `p-${rank}` });
    assert.equal(r.code, 2, `${rank}: ${r.err}`);
    assert.equal(r.err, "am: pass --lead <the task's lead bot>\n");
  }
  assert.equal(s.runs().length, runs, "nothing started");
  const review = s.cli(["worker", "go", "--branch", "fix/gl-4-a", "--task", "gl-4", "--lead", ID.cap, "--json"], { from: "p-reviewer" });
  assert.equal(review.code, 0, review.err);
  assert.equal(review.json().lead, ID.cap);
  assert.equal(review.json().role, "review");
  assert.equal(s.cli(["worker", "go", "--branch", "feat/no-task"], { from: "p-fixer" }).code, 0, "no --task: no lead needed");
});

test("worker --task: named exactly <id>-<role>; a live holder of the name is refused and named, never suffixed", (t) => {
  const s = rankedScene(t);
  const dev = s.cli(["worker", "go", "--branch", "fix/gl-231-login", "--task", "gl-231"]);
  assert.equal(dev.code, 0, dev.err);
  assert.equal(s.runs().at(-1)[s.runs().at(-1).indexOf("--name") + 1], "gl-231-dev");
  assert.match(dev.out, /^t100\n {2}role {6}dev\n {2}task {6}gl-231 \(lead b-cccccccccc\)\n/);
  const review = s.cli(["worker", "look", "--branch", "fix/gl-231-login", "--task", "gl-231", "--lead", ID.dev], { from: "p-reviewer" });
  assert.equal(review.code, 0, review.err);
  assert.equal(s.runs().at(-1)[s.runs().at(-1).indexOf("--name") + 1], "gl-231-review");
  // The same task and role in another worktree: the name is taken by a live terminal.
  const twin = s.cli(["worker", "go", "--branch", "fix/gl-231-again", "--task", "gl-231"], { from: "t4" });
  assert.equal(twin.code, 1);
  assert.match(twin.err, /gl-231-dev is taken by a live terminal: t100\. A task's worker is named exactly <id>-<role>, never suffixed\./);
  assert.equal(s.runs().length, 2);
  assert.equal(s.runs().some((r) => /^gl-231-dev-/.test(r[r.indexOf("--name") + 1])), false);
  s.finish("t100");
  // Another machine's gl-231-dev is its own core's name: it doesn't block one here.
  addTerminals(s, worker("box/t7", "/srv/proj", { "worker.of": ID.cap, task: "gl-231", "worker.role": "dev" }));
  const st = s.hcState();
  st.terminals.find((x) => x.address === "box/t7").name = "gl-231-dev";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const again = s.cli(["worker", "go", "--branch", "fix/gl-231-again", "--task", "gl-231"], { from: "t4" });
  assert.equal(again.code, 0, again.err);
  assert.equal(s.runs().at(-1)[s.runs().at(-1).indexOf("--name") + 1], "gl-231-dev", "a finished holder frees the name");
  assert.doesNotMatch(again.err, /box\/t7/, "a remote terminal is never named as the holder");
  const named = s.cli(["worker", "go", "--branch", "fix/gl-5-a", "--task", "gl-5", "--name", "mine"]);
  assert.equal(named.code, 2);
  assert.match(named.err, /--name goes without --task: a task's worker is named gl-5-<role>/);
  const long = s.cli(["worker", "go", "--branch", `fix/${"a".repeat(26)}`, "--task", "a".repeat(26), "--role", "review"]);
  assert.equal(long.code, 2);
  assert.match(long.err, /is longer than hc's 32-character terminal names/);
  // Without --task the name is the branch slug, as before.
  assert.equal(s.cli(["worker", "go", "--branch", "feat/plain"]).code, 0);
  assert.equal(s.runs().at(-1)[s.runs().at(-1).indexOf("--name") + 1], "feat-plain");
});

test("worker --task: task, task.project, task.lead and branch labels beside worker.of, role, model and effort", (t) => {
  const s = scene(t);
  const r = s.cli(["worker", "go", "--branch", "fix/gl-231-login", "--task", "gl-231"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(labelsOf(s.runs().at(-1)), [`worker.of=${ID.dev}`, "task=gl-231", `task.project=${s.project}`,
    `task.lead=${ID.dev}`, "branch=fix/gl-231-login", "worker.role=dev", "worker.model=gpt-5.5", "worker.effort=medium"]);
  const tpl = s.cli(["worker", "go", "--branch", "fix/gl-232-x", "--task", "gl-232", "--template", "dev-sol"]);
  assert.equal(tpl.code, 0, tpl.err);
  assert.deepEqual(labelsOf(s.runs().at(-1)), [`worker.of=${ID.dev}`, "task=gl-232", `task.project=${s.project}`,
    `task.lead=${ID.dev}`, "branch=fix/gl-232-x", "worker.role=dev", "worker.template=dev-sol"]);
  assert.deepEqual(labelsOf(workerArgs({ botId: ID.dev, branch: "b", role: "dev", cwd: "/w", parent: "t1", argv: ["claude"], task: "t" })),
    [`worker.of=${ID.dev}`, "branch=b", "worker.role=dev"], "no task id: no task, task.project or task.lead label");
});

test("worker: a worker started before the task contract (task=<branch>, no branch label) is read by its task label", (t) => {
  const s = scene(t);
  const wt = genieWorktree(s, "feat/old");
  addTerminals(s, worker("t60", wt, { "worker.of": ID.cap, task: "feat/old", "worker.role": "review" }));
  const twice = s.cli(["worker", "look", "--worktree", wt, "--role", "review"], { from: "t4" });
  assert.equal(twice.code, 1, "the old reviewer's task label is its branch");
  assert.match(twice.err, /Captain already has a live review worker on feat\/old: t60/);
  const wt2 = genieWorktree(s, "fix/gl-9-x");
  addTerminals(s, worker("t61", wt2, { "worker.of": ID.cap, task: "gl-9", branch: "fix/gl-9-x", "worker.role": "review" }));
  const now = s.cli(["worker", "look", "--worktree", wt2, "--role", "review"], { from: "t4" });
  assert.equal(now.code, 1, "a new reviewer's branch label");
  assert.match(now.err, /on fix\/gl-9-x: t61/);
  assert.deepEqual([workerBranch({ task: "feat/old" }), workerTaskId({ task: "feat/old" })], ["feat/old", null]);
  assert.deepEqual([workerBranch({ task: "gl-9", branch: "fix/gl-9-x" }), workerTaskId({ task: "gl-9", branch: "fix/gl-9-x" })],
    ["fix/gl-9-x", "gl-9"]);
  assert.deepEqual([workerBranch({ branch: "feat/x" }), workerTaskId({ branch: "feat/x" }), workerBranch({})], ["feat/x", null, null]);
});

test("worker --task: the ledger row's task, project, lead, worktree, base, created, swap and override", (t) => {
  const s = scene(t);
  const wt = genieWorktree(s, "fix/gl-231-login");
  const base = git(s.project, "rev-parse", "main").trim();
  git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "work");
  const link = join(s.root, "wt-link");
  symlinkSync(wt, link);
  const r = s.cli(["worker", "go", "--worktree", link, "--task", "gl-231", "--lead", ID.cap]);
  assert.equal(r.code, 0, r.err);
  const row = s.ledger().at(-1);
  assert.deepEqual({ ...row, at: undefined, pid: undefined }, { event: "start", kind: "worker", terminal: "t100", pid: undefined,
    botId: ID.dev, task: "gl-231", worktree: realpathSync(wt), agent: "codex", model: "gpt-5.5", effort: "medium", template: null,
    role: "dev", branch: "fix/gl-231-login", project: s.project, lead: ID.cap, base, created: false, swap: false, override: false,
    override_requested: null, core: "fakecore0000", created_ms: s.hcState().terminals.find((x) => x.address === "t100").created_ms, squad: ID.dev,
    env: { HOME: s.env.HOME }, session: null, generation: null, sequence: null, name: "gl-231-dev", parent: "t1", at: undefined });
  assert.notEqual(row.base, git(wt, "rev-parse", "HEAD").trim(), "the base the worktree started from, not its head");
  // --branch making the worktree: created, and the base ref as a SHA; a per-task model is an override.
  git(s.project, "commit", "-q", "--allow-empty", "-m", "later");
  const made = s.cli(["worker", "go", "--branch", "fix/gl-232-x", "--task", "gl-232", "--model", "gpt-5.4"]);
  assert.equal(made.code, 0, made.err);
  const mrow = s.ledger().at(-1);
  assert.deepEqual([mrow.task, mrow.created, mrow.base, mrow.override, mrow.swap, mrow.model],
    ["gl-232", true, git(s.project, "rev-parse", "main").trim(), true, false, "gpt-5.4"]);
  // A seat row: task null, its project key kept, the worker fields empty.
  const seat = startRow({ kind: "seat", terminal: "t1", botId: ID.main, worktree: "/p", project: "/p" });
  assert.deepEqual([seat.task, seat.branch, seat.project, seat.lead, seat.base, seat.created, seat.swap, seat.override,
    seat.override_requested], [null, null, "/p", null, null, false, false, false, null]);
});

test("planned swaps: the rule is sha256(bot:project:task)[0] % 3, deterministic, about one task in three", async () => {
  const { swapTask } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const { createHash } = await import("node:crypto");
  const ids = Array.from({ length: 300 }, (_, i) => `gn-${i + 1}`);
  const swapped = ids.filter((id) => swapTask(ID.dev, "/p", id)).length;
  assert.ok(swapped >= 80 && swapped <= 120, `about 1/3 of 300 (86/256 of bytes): ${swapped}`);
  for (const id of ids.slice(0, 20)) {
    assert.equal(swapTask(ID.dev, "/p", id), swapTask(ID.dev, "/p", id), "the same answer every time");
    assert.equal(swapTask(ID.dev, "/p", id), createHash("sha256").update(`${ID.dev}:/p:${id}`).digest()[0] % 3 === 0);
  }
  assert.ok(ids.some((id) => swapTask(ID.dev, "/p", id) !== swapTask(ID.cap, "/p", id)), "per bot");
  assert.ok(ids.some((id) => swapTask(ID.dev, "/p", id) !== swapTask(ID.dev, "/q", id)), "per project");
  assert.deepEqual([0, 3, 255, 1, 2, 254].map(swapByte), [true, true, true, false, false, false]);
  assert.deepEqual(swapArm({ worker: { model: "m", swap: { effort: "low", model: "", template: "x" } } }), { effort: "low" });
  assert.equal(swapArm({ worker: { model: "m" } }), null);
  assert.equal(runsTemplate({ worker: { template: "dev-sol" } }, {}), true);
  assert.equal(runsTemplate({ worker: { template: "dev-sol" } }, { model: "m" }), false);
  assert.equal(runsTemplate({ worker: {} }, { template: "x" }), true);
});

test("planned swaps: a swap task runs worker.swap; the bot's own --model/--effort are recorded, not used", async (t) => {
  const { swapTask } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const file = team();
  file.bots[2].worker.swap = { effort: "xhigh", model: "gpt-5.4" };
  const s = scene(t, { file });
  const ids = Array.from({ length: 60 }, (_, i) => `gl-${i + 1}`);
  const on = ids.find((id) => swapTask(ID.dev, s.project, id));
  const off = ids.find((id) => !swapTask(ID.dev, s.project, id));
  const swapRun = s.cli(["worker", "go", "--branch", `fix/${on}-a`, "--task", on, "--json"]);
  assert.equal(swapRun.code, 0, swapRun.err);
  assert.deepEqual([swapRun.json().model, swapRun.json().effort, swapRun.json().swap], ["gpt-5.4", "xhigh", true]);
  assert.ok(labelsOf(s.runs().at(-1)).includes("worker.effort=xhigh"));
  assert.deepEqual([s.ledger().at(-1).swap, s.ledger().at(-1).override, s.ledger().at(-1).override_requested], [true, false, null]);
  // The same bot and task again (another role): the same arm.
  const again = s.cli(["worker", "look", "--branch", `fix/${on}-a`, "--task", on, "--role", "review", "--model", "gpt-5.5",
    "--effort", "low", "--json"]);
  assert.equal(again.code, 0, again.err);
  assert.deepEqual([again.json().model, again.json().effort, again.json().swap], ["gpt-5.4", "xhigh", true], "the rule wins");
  assert.deepEqual(s.ledger().at(-1).override_requested, { model: "gpt-5.5", effort: "low" });
  assert.equal(s.ledger().at(-1).override, false);
  const warned = again.err.split("\n").filter((l) => /planned swap tasks/.test(l));
  assert.equal(warned.length, 1, again.err);
  assert.match(warned[0], new RegExp(`${on} is one of Dev's planned swap tasks, so it runs model gpt-5.4 · effort xhigh; `
    + "--model gpt-5.5, --effort low recorded, not used\\."));
  // Off a swap task: the bot's defaults, and a per-task pick is an override.
  const plain = s.cli(["worker", "go", "--branch", `fix/${off}-a`, "--task", off, "--effort", "low", "--json"]);
  assert.equal(plain.code, 0, plain.err);
  assert.deepEqual([plain.json().model, plain.json().effort, plain.json().swap, plain.json().override], ["gpt-5.5", "low", false, true]);
  assert.equal(s.ledger().at(-1).override_requested, null);
  // No --task: never a swap.
  const none = s.cli(["worker", "go", "--branch", "feat/none", "--json"]);
  assert.deepEqual([none.json().effort, none.json().swap, none.json().override], ["medium", false, false]);
  assert.match(s.cli(["show", "Dev"]).out, /worker {7}agent codex · model gpt-5\.5 · effort medium\n {2}swap {9}model gpt-5\.4 · effort xhigh/);
  assert.deepEqual(s.cli(["show", "Dev", "--json"]).json().worker.swap, { effort: "xhigh", model: "gpt-5.4" });
});

test("planned swaps: an unknown swap agent is named only on a swap task, and the rest of the arm runs", async (t) => {
  const { swapTask } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const file = team();
  file.bots[2].worker.swap = { agent: "nosuch", effort: "xhigh" };
  const s = scene(t, { file });
  const ids = Array.from({ length: 60 }, (_, i) => `gl-${i + 1}`);
  const on = ids.find((id) => swapTask(ID.dev, s.project, id));
  const off = ids.find((id) => !swapTask(ID.dev, s.project, id));
  const plain = s.cli(["worker", "go", "--branch", `fix/${off}-a`, "--task", off, "--json"]);
  assert.equal(plain.code, 0, plain.err);
  assert.doesNotMatch(plain.err, /swap agent/, "off a swap task: no word about the swap");
  const swapped = s.cli(["worker", "go", "--branch", `fix/${on}-a`, "--task", on, "--json"]);
  assert.equal(swapped.code, 0, swapped.err);
  assert.match(swapped.err, /Dev's worker swap agent "nosuch" isn't one Herdr knows; this swap task runs without it\./);
  assert.deepEqual([swapped.json().agent, swapped.json().effort, swapped.json().swap], ["codex", "xhigh", true]);
});

test("planned swaps: a template worker never swaps, from a bots.json template or a per-task --template", async (t) => {
  const { swapTask } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const file = team();
  file.bots[2].worker = { template: "dev-sol", swap: { effort: "low" } };
  const s = scene(t, { file });
  const on = Array.from({ length: 60 }, (_, i) => `gl-${i + 1}`).find((id) => swapTask(ID.dev, s.project, id));
  const tpl = s.cli(["worker", "go", "--branch", `fix/${on}-a`, "--task", on, "--json"]);
  assert.equal(tpl.code, 0, tpl.err);
  assert.deepEqual([tpl.json().template, tpl.json().swap], ["dev-sol", false]);
  assert.equal(s.ledger().at(-1).swap, false);
  const given = s.cli(["worker", "go", "--branch", `fix/${on}-b`, "--task", on, "--role", "test", "--template", "opus-rev", "--json"]);
  assert.equal(given.code, 0, given.err);
  assert.deepEqual([given.json().template, given.json().swap, given.json().override], ["opus-rev", false, true]);
});

test("bots.json worker.swap: validated like the worker's agent, model and effort; a bad one drops the worker field", () => {
  const ok = team();
  ok.bots[2].worker.swap = { agent: "claude", model: "claude-opus-5-5", effort: "high" };
  const good = parseBots(JSON.stringify(ok));
  assert.deepEqual(good.warnings, []);
  assert.deepEqual(good.file.bots[2].worker.swap, { agent: "claude", model: "claude-opus-5-5", effort: "high" });
  for (const [agent, model, swap, refused] of [
    ["claude", "sonnet", { agent: "agy", model: "opus" }, true],
    ["antigravity", "sonnet", { model: "opus" }, true],
    ["antigravity", "opus", { effort: "high" }, true],
    ["claude", "opus", { agent: "agy" }, false],
  ]) {
    const f = team();
    f.bots[2].worker = { agent, model, swap };
    const parsed = parseBots(JSON.stringify(f));
    assert.equal(parsed.warnings.some((w) => /Dev's worker swap: Claude Opus/.test(w)), refused, JSON.stringify(f.bots[2].worker));
    assert.deepEqual(parsed.file.bots[2].worker, f.bots[2].worker);
  }
  const cases = [
    [[], /worker swap is not an object/],
    [{}, /worker swap names no agent, model or effort/],
    [{ model: 5 }, /worker swap model not text/],
    [{ agent: " " }, /worker swap agent not text/],
    [{ model: "--yolo" }, /worker swap model starts with a dash/],
    [{ effort: "Very High" }, /worker swap effort "Very High" isn't an effort level/],
    [{ template: "dev-sol" }, /worker swap takes only agent, model and effort, not template/],
  ];
  for (const [swap, why] of cases) {
    const f = team();
    f.bots[2].worker.swap = swap;
    assert.equal(swapProblem(swap) === null, false, JSON.stringify(swap));
    const parsed = parseBots(JSON.stringify(f));
    assert.equal(parsed.file.bots[2].worker, undefined, JSON.stringify(swap));
    assert.match(parsed.warnings.join("\n"), why);
  }
  assert.equal(swapProblem(undefined), null);
});

test("worker lock: named by realpathSync.native, so a folder's case can't split it", async (t) => {
  const { worktreeLock } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const root = scratchRoot(t, "hb-case-");
  mkdirSync(join(root, "Task-Tree"));
  const lock = (p) => worktreeLock("/L", p);
  assert.equal(lock(join(root, "Task-Tree")), `/L/worktree-${createHashOf(realpathSync.native(join(root, "Task-Tree")))}.lock`);
  if (!existsSync(join(root, "task-tree"))) return t.skip("a case-sensitive file system: one spelling, one folder");
  assert.equal(lock(join(root, "task-tree")), lock(join(root, "Task-Tree")), "two spellings of one folder, one lock");
  assert.equal(lock(join(root, "TASK-TREE")), lock(join(root, "Task-Tree")));
});

// ---- the calling bot's project: the one whose bots file defines it ----

/** A second git project beside the scene's, with its own bots file. */
function otherProject(s, name, file) {
  return scratchProject(s.root, name, { branch: "main", commit: true, bots: file });
}
/** Moves a scene terminal: its foreground now works in `cwd` (its launch cwd stays). */
function moveForeground(s, address, cwd, labels = {}) {
  const st = s.hcState();
  const t = st.terminals.find((x) => x.address === address);
  t.foreground.cwd = cwd;
  Object.assign(t.labels, labels);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
}
/** Ties a scene terminal to a bot in the attach ledger, as attach writes it (#57's row shape). */
function bindIn(s, terminal, botId, project) {
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  const row = { v: 1, event: "attach", bot: botId, project, terminal, core: "fakecore0000", created_ms: 1,
    machine: null, at: new Date().toISOString(), by: "attach" };
  appendFileSync(join(s.app, "automagik-herdr/attach.jsonl"), `${JSON.stringify(row)}\n`, { mode: LEDGER_MODE });
}

test("#2357 worker launch from a bound pane leaves another bot's open attachment alone", (t) => {
  const s = scene(t);
  bindIn(s, "t1", ID.dev, s.project);
  bindIn(s, "t7", ID.main, s.project);
  const ledger = join(s.app, "automagik-herdr/attach.jsonl");
  const before = readFileSync(ledger);

  const r = s.cli(["worker", "fix it", "--branch", "feat/x", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(labelsOf(s.runs()[0]).includes(`${WORKER_OF_LABEL}=${ID.dev}`));
  assert.ok(readFileSync(ledger).equals(before), "worker launch must leave the attach ledger byte-identical");
});

test("#2390 worker kill leaves another bot's open attachment alone", (t) => {
  const s = scene(t);
  bindIn(s, "t1", ID.dev, s.project);
  bindIn(s, "t4", ID.cap, s.project);
  const started = s.cli(["worker", "fix it", "--branch", "feat/x", "--json"]);
  assert.equal(started.code, 0, started.err);
  const { terminal } = started.json();
  const state = s.hcState();
  state.terminals = state.terminals.filter((pane) => pane.address !== "t4");
  state.terminals.find((pane) => pane.address === terminal).status = { state: "idle" };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const ledger = join(s.app, "automagik-herdr/attach.jsonl");
  const before = readFileSync(ledger);

  const killed = s.cli(["worker", "kill", terminal, "--json"]);
  assert.equal(killed.code, 0, killed.err);
  assert.equal(killed.json().ended, true);
  assert.deepEqual(readFileSync(ledger), before);

  const next = s.cli(["edit", "Captain", "--role", "updated", "--expect-no-pane", "--json"], { from: null });
  assert.equal(next.code, 1, next.err);
  assert.equal(next.json().refused, "attached");
});

const withoutDev = () => team({ bots: team().bots.filter((b) => b.id !== ID.dev) });
const devOnly = () => team({ bots: team().bots.filter((b) => b.id === ID.dev) });

test("worker: a pane launched in A that works in B, whose bots file alone defines it, starts in B; --project A is refused", (t) => {
  const s = scene(t, { file: withoutDev() }); // A: s.project, launch cwd of t1, no Dev
  const b = otherProject(s, "b", devOnly());
  moveForeground(s, "t1", b);
  const r = s.cli(["worker", "fix it", "--branch", "feat/x", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().worktree, join(b, ".claude/worktrees/feat-x"));
  const cwd = s.runs()[0][s.runs()[0].indexOf("--cwd") + 1];
  assert.equal(cwd, join(b, ".claude/worktrees/feat-x"), "hc run starts the worker in B's worktree");
  assert.equal(existsSync(join(s.project, ".claude/worktrees")), false, "nothing made in A");
  const named = s.cli(["worker", "y", "--branch", "feat/y", "--project", b]);
  assert.equal(named.code, 0, named.err);
  const wrong = s.cli(["worker", "z", "--branch", "feat/z", "--project", s.project]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, new RegExp(`--project ${s.project} doesn't define bot ${ID.dev}, which t1 plays .*it's defined in ${b}\\.`));
  assert.equal(s.runs().length, 2, "the refused call ran nothing");
});

test("worker: the pane's Herdr space names its project when the agent's folder doesn't", (t) => {
  const s = scene(t, { file: withoutDev() });
  const b = otherProject(s, "b", devOnly());
  // t1 works outside any project; t2, in its space, works in B.
  moveForeground(s, "t1", s.root, { "herdr.space": "w9" });
  bindIn(s, "t1", ID.dev, s.project); // bound in A, which no longer defines Dev
  const st = s.hcState();
  Object.assign(st.terminals.find((x) => x.address === "t2"), { cwd: b, labels: { "herdr.space": "w9" } });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["worker", "fix it", "--branch", "feat/x", "--json"], { cwd: s.root });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().worktree, join(b, ".claude/worktrees/feat-x"));
});

test("worker: two fallback projects defining the calling bot are refused with both listed; --project picks one", (t) => {
  const s = scene(t); // A defines Dev
  const b = otherProject(s, "b", devOnly()); // so does B
  moveForeground(s, "t1", b);
  bindIn(s, "t1", ID.dev, join(s.root, "old")); // bound in a project that no longer defines Dev
  const r = s.cli(["worker", "fix it", "--branch", "feat/x"]);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`t1 plays bot ${ID.dev}, which 2 projects define: ${b}, ${s.project}\\. Pick its project with --project`));
  assert.equal(s.runs().length, 0);
  assert.equal(existsSync(join(s.project, ".claude/worktrees")) || existsSync(join(b, ".claude/worktrees")), false, "no worktree made");
  const picked = s.cli(["worker", "fix it", "--branch", "feat/x", "--project", s.project, "--json"]);
  assert.equal(picked.code, 0, picked.err);
  assert.equal(picked.json().worktree, join(s.project, ".claude/worktrees/feat-x"));
});

test("worker: the attach binding's project wins when it defines the bot, even with another project defining it", (t) => {
  const s = scene(t); // A defines Dev
  const b = otherProject(s, "b", devOnly()); // so does B, where t1 now works
  moveForeground(s, "t1", b);
  bindIn(s, "t1", ID.dev, s.project);
  const r = s.cli(["worker", "fix it", "--branch", "feat/x", "--json"], { cwd: b });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().worktree, join(s.project, ".claude/worktrees/feat-x"));
  const named = s.cli(["worker", "y", "--branch", "feat/y", "--project", b, "--json"], { cwd: b });
  assert.equal(named.code, 0, named.err);
  assert.equal(named.json().worktree, join(b, ".claude/worktrees/feat-y"), "--project wins when it defines the bot");
});

test("worker: a pre-ledger pane (bot= label only) working outside its project is told to attach; then it starts", (t) => {
  const s = scene(t);
  // t1: Dev's label, launched and working outside the project, a codex pane; no attach.jsonl yet.
  const st = s.hcState();
  Object.assign(st.terminals.find((x) => x.address === "t1"), { cwd: s.root, foreground: { argv: ["codex"], cwd: s.root, pid: 4000 },
    status: { app: "codex", state: "idle" } });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["worker", "fix it", "--branch", "feat/x"], { cwd: s.root });
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`t1 isn't a bot's pane \\(the attach ledger ties no bot to it\\)\\. Its bot=${ID.dev} label is from before `
    + `the ledger.*Tie it: am attach ${ID.dev} t1 --project <its project>\\..*am start ${ID.dev} --project`));
  assert.equal(s.runs().length, 0);
  assert.equal(existsSync(join(s.app, "automagik-herdr/attach.jsonl")), false);
  // The advice works even though the lookup found no binding to import.
  assert.equal(s.cli(["attach", ID.dev, "t1", "--project", s.project], { from: null, cwd: s.root }).code, 0);
  const w = s.cli(["worker", "fix it", "--branch", "feat/x", "--json"], { cwd: s.root });
  assert.equal(w.code, 0, w.err);
  assert.equal(w.json().worktree, join(s.project, ".claude/worktrees/feat-x"));
});

test("worker: --project locates a pre-ledger caller without importing; a Claude pane outside is refused attach", (t) => {
  const s = scene(t);
  moveForeground(s, "t1", s.root);
  const st = s.hcState();
  st.terminals.find((x) => x.address === "t1").cwd = s.root;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  // With no attach.jsonl, the read-only view can still resolve the caller in the named project.
  const w = s.cli(["worker", "fix it", "--branch", "feat/x", "--project", s.project, "--json"], { cwd: s.root });
  assert.equal(w.code, 0, w.err);
  assert.equal(w.json().worktree, join(s.project, ".claude/worktrees/feat-x"));
  assert.equal(existsSync(join(s.app, "automagik-herdr/attach.jsonl")), false);
  // A Claude session outside the project can't be attached (attachRefusal): start is the way.
  const attach = s.cli(["attach", ID.dev, "t1", "--project", s.project], { from: null, cwd: s.root });
  assert.equal(attach.code, 1);
  assert.match(attach.err, /Not attached: this Claude session runs in/);
});

// ---- #225: the bots file's warnings, the lock kept fresh, the check before the worktree ----

async function awaitWorkerState(predicate, what) {
  const until = Date.now() + 15000;
  while (!predicate() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(predicate(), what);
}

function observeWorker(s, args, { env, from } = {}) {
  const child = s.spawnCli(args, { env, from });
  let out = "", err = "";
  child.stdout.on("data", (data) => { out += data; });
  child.stderr.on("data", (data) => { err += data; });
  const result = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out, err }));
  });
  return { result, notice: (text) => awaitWorkerState(() => err.includes(text), text) };
}

const fastNotice = { AUTOMAGIK_HERDR_LOCK_NOTICE_MS: "40" };

test("worker #225: the calling bot's bots.json warnings go to stderr at once, refused or not; other bots' stay out", (t) => {
  const file = team();
  file.bots[2].worker = { agent: "codex", model: "-x" }; // Dev, the bot t1 plays: its worker field is dropped
  file.bots[1].rank = "boss"; // Captain: another bot's warning
  const s = scene(t, { file });
  const said = "b-cccccccccc: worker model starts with a dash (an agent would read it as an option); ignored";
  const mine = new RegExp(`am: ${said.replace(/[()]/g, "\\$&")}\n`);
  const r = s.cli(["worker", "x", "--branch", "feat/x", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, mine);
  assert.doesNotMatch(r.err, /b-bbbbbbbbbb/, "only the calling bot's warnings");
  assert.ok(r.json().warnings.includes(said), r.out);
  assert.deepEqual(freshClaude(after(s.runs()[0])), ["claude", "--permission-mode", "auto", "x"], "the defaults are dropped, as before");
  // Printed once, and before a refusal too.
  assert.equal(r.err.split("worker model starts with a dash").length, 2);
  // Refused once the bot is known (the main checkout is no task worktree): the warning comes first.
  const refused = s.cli(["worker", "y", "--worktree", s.project]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, new RegExp(`^${mine.source}am: ${s.project}.* is the project's main checkout`));
  // Captain (t4) is told about its own rank, not Dev's worker field.
  const cap = s.cli(["worker", "z", "--branch", "feat/z", "--role", "review"], { from: "t4" });
  assert.equal(cap.code, 0, cap.err);
  assert.match(cap.err, /b-bbbbbbbbbb: unknown rank "boss"; ignored/);
  assert.doesNotMatch(cap.err, /b-cccccccccc/);
});

test("worker #225: hc ls failing refuses (fail closed) before any worktree, hook or hc run", (t) => {
  const s = scene(t);
  // The first call writes the attach ledger, so only the worker's own check reads hc ls after it.
  assert.equal(s.cli(["worker", "one", "--branch", "feat/one"]).code, 0);
  const wt = join(s.project, ".claude/worktrees/feat-two");
  git(s.project, "worktree", "add", "-q", "-b", "feat/two", wt);
  const st = s.hcState();
  st.fail = ["ls"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const before = s.runs().length;
  const fresh = s.cli(["worker", "new", "--branch", "feat/new"]);
  assert.equal(fresh.code, 1);
  assert.match(fresh.err, /hc ls failed: hc: can't reach the server \(ls\)/);
  assert.equal(existsSync(join(s.project, ".claude/worktrees/feat-new")), false, "no worktree made");
  assert.equal(git(s.project, "branch", "--list", "feat/new"), "", "no branch made");
  const given = s.cli(["worker", "go", "--worktree", wt]);
  assert.equal(given.code, 1);
  assert.match(given.err, /hc ls failed/);
  assert.equal(existsSync(join(wt, ".claude/settings.local.json")), false, "no hook written");
  assert.equal(s.runs().length, before, "nothing started");
});

test("worker #225: a refused task name leaves no new worktree or hook behind", (t) => {
  const s = scene(t);
  addTerminals(s, worker("t60", s.root, {}));
  const st = s.hcState();
  st.terminals.find((x) => x.address === "t60").name = "gl-231-dev";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["worker", "go", "--task", "gl-231", "--branch", "fix/gl-231-login"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /gl-231-dev is taken by a live terminal: t60/);
  assert.equal(existsSync(join(s.project, ".claude/worktrees/fix-gl-231-login")), false);
  assert.equal(git(s.project, "branch", "--list", "fix/gl-231-login"), "");
  assert.equal(s.runs().length, 0);
});

test("worker #225: the worktree lock stays fresh while held across slow hc calls: one writer starts, never two", async (t) => {
  const { worktreeLock } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const s = scene(t);
  assert.equal(s.cli(["worker", "warm", "--branch", "feat/warm"]).code, 0, "the attach ledger written first");
  const wt = join(s.project, ".claude/worktrees/feat-slow");
  git(s.project, "worktree", "add", "-q", "-b", "feat/slow", wt);
  const lock = worktreeLock(join(s.app, "automagik-herdr"), wt);
  const barrier = workerBarrier(s, "hc", [process.execPath, FAKE_HC], 'args[0] === "run"');
  const env = { ...fastNotice, AUTOMAGIK_HERDR_LOCK_STALE_MS: "600" };
  const first = observeWorker(s, ["worker", "a", "--worktree", wt], { env });
  let second, both;
  try {
    await reachBarrier(barrier);
    const initialMtime = statSync(lock).mtimeMs;
    second = observeWorker(s, ["worker", "b", "--worktree", wt], { from: "t4", env });
    await second.notice("waiting for the worker lock");
    await awaitWorkerState(() => statSync(lock).mtimeMs > initialMtime, "the holder refreshed its lock during hc run");
  } finally {
    barrier.release();
    both = await Promise.all([first.result, second?.result]);
  }
  assert.equal(s.runs().filter((r) => r[r.indexOf("--cwd") + 1] === wt).length, 1, both.map((r) => r.err).join("\n"));
  assert.deepEqual(both.map((r) => r.code).sort(), [0, 1]);
  // The second call waited for the lock, then was refused by the check, not by the lock.
  assert.match(both.find((r) => r.code === 1).err, /already has a live writer/);
});

const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("worker #536: a wait for the worktree lock past 3 s is said once on stderr, with the lock and its holder", async (t) => {
  const { lockNoticeDelay, worktreeLock } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  assert.equal(lockNoticeDelay(undefined), 3000);
  const s = scene(t);
  const wt = join(s.project, ".claude/worktrees/feat-wait");
  git(s.project, "worktree", "add", "-q", "-b", "feat/wait", wt);
  const lockDir = join(s.app, "automagik-herdr");
  mkdirSync(lockDir, { recursive: true });
  // Startup is not contention: keep our holder fresh until the complete wait notice arrives.
  const lock = worktreeLock(lockDir, wt);
  const holder = `${process.pid} held-by-the-test`;
  writeFileSync(lock, holder);
  const ownsLock = () => {
    try { return readFileSync(lock, "utf8") === holder; }
    catch (e) { if (e.code === "ENOENT") return false; throw e; }
  };
  const notice = new RegExp(`^am: waiting for the worker lock on ${reEsc(wt)} \\(${reEsc(lock)}\\), `
    + `held by pid ${process.pid}; up to 75 s in all\\.\\n`, "m");
  let child, fresh, watchdog;
  let closed = false;
  let released = false;
  let terminal = false;
  let out = "", err = "";
  let close;
  try {
    child = s.spawnCli(["worker", "go", "--worktree", wt], { env: fastNotice });
    let finish;
    const result = new Promise((resolve) => { finish = resolve; });
    close = new Promise((resolve) => child.once("close", (code, signal) => {
      terminal = true;
      closed = true;
      resolve();
      finish({ code, signal });
    }));
    const fail = (why) => { terminal = true; finish({ failure: why }); };
    child.on("error", (e) => fail(`scratch CLI error: ${e.message}`));
    child.stdout.on("error", (e) => fail(`stdout error: ${e.message}`));
    child.stderr.on("error", (e) => fail(`stderr error: ${e.message}`));
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => {
      err += d;
      if (terminal || released || !notice.test(err)) return;
      released = true; // Accumulated stderr keeps matching; never remove a successor's lock.
      clearInterval(fresh);
      clearTimeout(watchdog);
      try {
        assert.ok(ownsLock(), "fixture holder lost before its wait notice");
        rmSync(lock);
      } catch (e) { fail(e.message); return; }
      watchdog = setTimeout(() => fail("scratch CLI did not close within 30 s after its notice"), 30_000);
    });
    fresh = setInterval(() => {
      try {
        assert.ok(ownsLock(), "fixture holder lost while waiting for its notice");
        const now = new Date();
        utimesSync(lock, now, now);
      } catch (e) { clearInterval(fresh); fail(e.message); }
    }, 200);
    watchdog = setTimeout(() => fail("no complete wait notice within 30 s"), 30_000);
    const r = await result;
    const diagnostic = `${r.failure || "scratch CLI closed"}\nstdout: ${out}\nstderr: ${err}`;
    assert.equal(r.failure, undefined, diagnostic);
    assert.equal(r.signal, null, diagnostic);
    assert.equal(r.code, 0, diagnostic);
    assert.match(err, notice);
    assert.equal(err.split("waiting for").length, 2, "said once");
    assert.equal(s.runs().length, 1);
  } finally {
    terminal = true; // Keep draining late output without releasing or rearming during teardown.
    clearInterval(fresh);
    clearTimeout(watchdog);
    try {
      if (child && !closed) {
        // Only this scratch child; wait for pipe closure before scene's after-hook removes it.
        const waitClose = async (ms) => {
          let timer;
          try { await Promise.race([close, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]); }
          finally { clearTimeout(timer); }
        };
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        await waitClose(2000);
        if (!closed) {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await waitClose(3000);
        }
        assert.ok(closed, `scratch CLI did not close after termination\nstdout: ${out}\nstderr: ${err}`);
      }
    } finally {
      clearInterval(fresh);
      clearTimeout(watchdog);
      if (ownsLock()) rmSync(lock);
    }
  }
});

test("worker #536: two calls on one new branch at once, a writer and a reviewer: one makes the worktree, the other finds it", async (t) => {
  const s = scene(t);
  assert.equal(s.cli(["worker", "warm", "--branch", "feat/warm"]).code, 0, "the attach ledger written first");
  const barrier = workerBarrier(s, "git", [gitBin], 'args[0] === "worktree" && args[1] === "add"');
  const first = observeWorker(s, ["worker", "w", "--branch", "feat/new", "--json"], { env: fastNotice });
  let second, both;
  try {
    await reachBarrier(barrier);
    second = observeWorker(s, ["worker", "r", "--branch", "feat/new", "--role", "review", "--json"], { from: "t4", env: fastNotice });
    await second.notice("waiting for the worker lock");
  } finally {
    barrier.release();
    both = await Promise.all([first.result, second?.result]);
  }
  for (const r of both) assert.equal(r.code, 0, r.err);
  const out = both.map((r) => JSON.parse(r.out));
  const wt = join(s.project, ".claude/worktrees/feat-new");
  assert.deepEqual(out.map((o) => o.worktree), [wt, wt]);
  assert.deepEqual(out.map((o) => o.created).sort(), [false, true], "made once");
  assert.equal(s.runs().filter((r) => r[r.indexOf("--cwd") + 1] === wt).length, 2);
});

test("worker #536: an hc get that fails for a live terminal in the worktree refuses (fails closed), before any hook or run", (t) => {
  const s = scene(t);
  const wt = join(s.project, ".claude/worktrees/feat-get");
  git(s.project, "worktree", "add", "-q", "-b", "feat/get", wt);
  addTerminals(s, worker("t70", wt, { "worker.of": ID.cap, "worker.role": "dev" }));
  const st = s.hcState();
  st.failGet = ["t70"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["worker", "go", "--worktree", wt]);
  assert.equal(r.code, 1);
  assert.match(r.err, /t70 is live in .*feat-get, but whether it's a worker can't be told: hc get t70 failed: hc: server error reading t70\. Not started\. Try again, or check it with hc get t70\.\n$/);
  assert.equal(s.runs().length, 0);
  assert.equal(existsSync(join(wt, ".claude/settings.local.json")), false, "no hook written");
});

test("worker #538: one --task on two branches at once: one starts; the other waits, is refused by name and makes nothing", async (t) => {
  const { taskLock } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const s = scene(t);
  assert.equal(s.cli(["worker", "warm", "--branch", "feat/warm"]).code, 0, "the attach ledger written first");
  const before = s.runs().length;
  const branches = ["fix/gl-231-a", "fix/gl-231-b"];
  const barrier = workerBarrier(s, "hc", [process.execPath, FAKE_HC], 'args[0] === "run"');
  const args = (branch) => ["worker", "go", "--task", "gl-231", "--branch", branch];
  const first = observeWorker(s, args(branches[0]), { env: fastNotice });
  let second, both;
  try {
    await reachBarrier(barrier);
    second = observeWorker(s, args(branches[1]), { from: "t4", env: fastNotice });
    await second.notice("waiting for the task name");
  } finally {
    barrier.release();
    both = await Promise.all([first.result, second?.result]);
  }
  const why = both.map((r) => r.err).join("\n");
  assert.deepEqual(both.map((r) => r.code).sort(), [0, 1], why);
  const runs = s.runs().slice(before);
  assert.equal(runs.length, 1, why);
  assert.equal(runs[0][runs[0].indexOf("--name") + 1], "gl-231-dev");
  const won = both.findIndex((r) => r.code === 0);
  const lost = 1 - won;
  const address = both[won].out.split("\n")[0];
  assert.match(both[lost].err, new RegExp(`gl-231-dev is taken by a live terminal: ${reEsc(address)}\\. A task's worker is named exactly <id>-<role>`));
  const folder = (b) => join(s.project, ".claude/worktrees", b.replace(/\//g, "-"));
  assert.equal(existsSync(folder(branches[won])), true);
  assert.equal(existsSync(folder(branches[lost])), false, "no worktree made");
  assert.equal(existsSync(join(folder(branches[lost]), ".claude/settings.local.json")), false, "no hook written");
  assert.equal(git(s.project, "branch", "--list", branches[lost]), "", "no branch made");
  // One lock per name, in the worktree locks' folder; let go once the start is done.
  const lockDir = join(s.app, "automagik-herdr");
  assert.match(taskLock(lockDir, "gl-231-dev"), new RegExp(`^${reEsc(lockDir)}/task-[0-9a-f]{16}\\.lock$`));
  assert.notEqual(taskLock(lockDir, "gl-231-dev"), taskLock(lockDir, "gl-231-review"));
  assert.equal(existsSync(taskLock(lockDir, "gl-231-dev")), false, "dropped after the start");
});

test("worker #552: a task's name lock stays fresh while its call waits for the worktree lock; a second call can't take it", async (t) => {
  const { taskLock, worktreeLock } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const s = scene(t);
  assert.equal(s.cli(["worker", "warm", "--branch", "feat/warm"]).code, 0, "the attach ledger written first");
  const before = s.runs().length;
  const env = { ...fastNotice, AUTOMAGIK_HERDR_LOCK_STALE_MS: "1200" };
  const lockDir = join(s.app, "automagik-herdr");
  mkdirSync(lockDir, { recursive: true });
  const held = worktreeLock(lockDir, join(s.project, ".claude/worktrees/fix-gl-231-a"));
  const name = taskLock(lockDir, "gl-231-dev");
  writeFileSync(held, `${process.pid} held-by-the-test`);
  const fresh = setInterval(() => { const now = new Date(); utimesSync(held, now, now); }, 100);
  const args = (suffix) => ["worker", "go", "--task", "gl-231", "--branch", `fix/gl-231-${suffix}`];
  const a = observeWorker(s, args("a"), { env });
  let c, ra, rc;
  try {
    await a.notice("waiting for the worker lock");
    const initialMtime = statSync(name).mtimeMs;
    c = observeWorker(s, args("b"), { from: "t4", env });
    await c.notice("waiting for the task name");
    await awaitWorkerState(() => statSync(name).mtimeMs > initialMtime, "the task lock was refreshed while waiting for the worktree lock");
  } finally {
    clearInterval(fresh);
    rmSync(held, { force: true });
    [ra, rc] = await Promise.all([a.result, c?.result]);
  }
  const why = `A: ${ra.err}\nC: ${rc.err}`;
  const runs = s.runs().slice(before);
  assert.equal(runs.length, 1, why);
  assert.equal(ra.code, 0, why);
  assert.equal(rc.code, 1, why);
  const address = ra.out.split("\n")[0];
  assert.match(rc.err, new RegExp(`gl-231-dev is taken by a live terminal: ${reEsc(address)}\\.`));
  assert.equal(existsSync(join(s.project, ".claude/worktrees/fix-gl-231-b")), false, "no worktree made");
  assert.equal(git(s.project, "branch", "--list", "fix/gl-231-b"), "", "no branch made");
});

test("worker #552: the name lock's wait and the worktree lock's share one deadline; a refusal names what it waited for", async (t) => {
  const { taskLock, worktreeLock } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const s = scene(t);
  assert.equal(s.cli(["worker", "warm", "--branch", "feat/warm"]).code, 0, "the attach ledger written first");
  const lockDir = join(s.app, "automagik-herdr");
  mkdirSync(lockDir, { recursive: true });
  const name = taskLock(lockDir, "gl-231-dev");
  const wt = worktreeLock(lockDir, join(s.project, ".claude/worktrees/fix-gl-231-a"));
  writeFileSync(name, `${process.pid} held-by-the-test`);
  writeFileSync(wt, `${process.pid} held-by-the-test`);
  t.after(() => { rmSync(name, { force: true }); rmSync(wt, { force: true }); });
  const clock = join(s.root, "lock-clock.mjs"), advance = join(s.root, "lock-clock-advance");
  writeFileSync(clock, `
import { existsSync } from "node:fs";
const now = Date.now.bind(Date);
Date.now = () => now() + (existsSync(${JSON.stringify(advance)}) ? 3500 : 0);
`);
  const child = s.spawnCli(["worker", "go", "--task", "gl-231", "--branch", "fix/gl-231-a"], {
    env: { AUTOMAGIK_HERDR_WORKER_WAIT_MS: "4000", AUTOMAGIK_HERDR_LOCK_NOTICE_MS: "350", NODE_OPTIONS: `--import=${clock}` },
  });
  let err = "";
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  // Once the name wait is reported, leave less than one notice interval for the worktree.
  child.stderr.on("data", (d) => {
    err += d;
    if (/waiting for the task name/.test(err) && !existsSync(advance)) {
      writeFileSync(advance, "");
      rmSync(name);
    }
  });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 1, err + out);
  assert.match(err, new RegExp(`am: waiting for the task name gl-231-dev \\(${reEsc(name)}\\), held by pid ${process.pid}; up to 4 s in all\\.`));
  assert.doesNotMatch(err, /waiting for the worker lock/, "the worktree lock's wait is what the deadline leaves");
  assert.match(err, new RegExp(`the worker lock on \\S*fix-gl-231-a \\(${reEsc(wt)}\\) is held by another am \\(pid ${process.pid}\\)\\n`));
  assert.equal(existsSync(join(s.project, ".claude/worktrees/fix-gl-231-a")), false, "nothing made");
  assert.equal(s.runs().length, 1, "only the warm-up ran");
});

test("workerWait #552: AUTOMAGIK_HERDR_WORKER_WAIT_MS clamped to 100 ms..75 s; unset or not a number is 75 s", async () => {
  const { workerWait } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  assert.deepEqual([undefined, "", " ", "x", "NaN", "Infinity"].map(workerWait), Array(6).fill(75_000));
  assert.deepEqual(["1", "0", "-5", "100", "5500", "75000", "75001", "1e10"].map(workerWait), [100, 100, 100, 100, 5500, 75_000, 75_000, 75_000]);
});

test("staleLimit #536: AUTOMAGIK_HERDR_LOCK_STALE_MS clamped to 100 ms..60 s; unset or not a number is 10 s", async () => {
  const { staleLimit } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  assert.deepEqual([undefined, "", " ", "x", "NaN", "Infinity"].map(staleLimit), [10_000, 10_000, 10_000, 10_000, 10_000, 10_000]);
  assert.deepEqual(["1", "0", "-5", "100", "400", "60000", "60001", "1e10"].map(staleLimit), [100, 100, 100, 100, 400, 60_000, 60_000, 60_000]);
});

// ---- #567: a finished worker's created worktree is removed ----

/** The scene's project with a bare origin (a scratch folder) that has main, so a clean new worktree has nothing unpushed. */
function withOrigin(s) {
  const origin = join(s.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git(s.project, "remote", "add", "origin", origin);
  git(s.project, "push", "-q", "origin", "main");
  git(s.project, "fetch", "-q", "origin");
  return origin;
}
/** The fake hc, run as the CLI runs it (no HC_TERMINAL_ID: killing the caller isn't wanted here). */
const fakeHc = (s, ...args) => execFileSync(join(s.root, "bin/hc"), args,
  { env: { ...process.env, PATH: s.path, HC_FAKE_STATE: join(s.root, "hc.json"), HC_FAKE_LOG: join(s.root, "hc.log"), HC_TERMINAL_ID: "" }, encoding: "utf8" });
const reapFile = (s) => { const p = join(s.app, "automagik-herdr/worker-reap.jsonl"); return existsSync(p) ? readLedger(readFileSync(p, "utf8")) : []; };
const worktreesOf = (s) => parseWorktrees(git(s.project, "worktree", "list", "--porcelain")).map((w) => w.path);

// #1135: every destructive git call is observed, including a prune that removes no file.
function watchReapGit(s, { count = null } = {}) {
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const log = join(s.root, "destructive-git.log");
  const quote = (word) => `'${word.replaceAll("'", "'\\''")}'`;
  writeFileSync(log, "");
  exe(join(s.root, "bin/git"), "#!/bin/sh\n"
    + 'if [ "$1" = worktree ] && { [ "$2" = remove ] || [ "$2" = prune ]; }; then\n'
    // The full argv too (#1143): a test can say the remove it saw carried no --force.
    + `  printf '%s\\t%s\\t%s\\n' "$PWD" "$2" "$*" >> ${quote(log)}\nfi\n`
    + (count === null ? "" : 'if [ "$1" = rev-list ] && [ "$2" = --count ]; then\n'
      + `  printf '%s' ${quote(count)}\n  exit 0\nfi\n`)
    + `exec ${quote(realGit)} "$@"\n`);
  return () => readFileSync(log, "utf8").split("\n").filter(Boolean);
}

function foreignReapProject(s) {
  const project = scratchProject(s.root, "foreign", { branch: "main", commit: true });
  const root = join(s.root, "foreign-origin");
  mkdirSync(root);
  withOrigin({ root, project });
  return project;
}

function seedReapTree(s, { project = s.project, owner = project, name = "candidate" } = {}) {
  const worktree = join(s.root, name), branch = `fix/${name}`;
  git(project, "worktree", "add", "-q", "-b", branch, worktree, "origin/main");
  const row = startRow({ kind: "worker", terminal: `ended-${name}`, botId: ID.dev,
    project: owner, worktree, branch, created: true });
  const file = join(s.app, "automagik-herdr/workers.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: LEDGER_MODE });
  return { worktree, branch, row, file };
}

// ---- #1278: a finished worker's terminal, worktree and branch go without the owner ----

test("worker #1278 cause 1: a worker whose branch's PR merged is ended by the sweep, with an end row", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "merge it", "--branch", "fix/merged", "--json"]).json();
  // Its turn is over (hc shows idle), but the terminal is still live, as a finished worker's is.
  const state = s.hcState();
  Object.assign(state.terminals.find((x) => x.address === w.terminal).status, { state: "idle" });
  state.terminals.push(
    { ...term("t501", { cwd: w.worktree }), parent: w.terminal, die_with_parent: true },
    { ...term("t502", { cwd: w.worktree }), parent: w.terminal, die_with_parent: true,
      labels: { [WORKER_OF_LABEL]: ID.cap } },
  );
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const head = git(w.worktree, "rev-parse", "HEAD").trim();
  writeFileSync(join(s.root, "gh.json"), JSON.stringify([{
    number: 9, state: "MERGED", headRefOid: head,
    createdAt: new Date(Date.now() - 17 * 60_000).toISOString(),
    mergedAt: new Date(Date.now() - 16 * 60_000).toISOString(),
  }]));
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().ended, [w.terminal], "the finished worker's terminal is ended");
  assert.equal(s.hcState().terminals.some((x) => [w.terminal, "t501"].includes(x.address)), false);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t502")?.state, "finished");
  assert.match(r.err, /t502 was left listed because it belongs to a bot/);
  assert.equal(r.json().waiting, 1, "a worktree waits even after the terminal was removed in this sweep");
  assert.equal(s.cli(["reap", "--json"], { from: null }).json().waiting, 1, "the next sweep reads the finish time from the ledger");
  assert.ok(s.calls().some((c) => c[0] === "kill" && c[1] === w.terminal), "hc kill was called");
  const end = s.ledger().find((x) => x.event === "end" && x.terminal === w.terminal);
  assert.ok(end, "the end event is written");
  assert.equal(end.reason, "finished");
  assert.equal(end.hc_reason, "killed");
  // A listed, older finish from a different launch using the same address cannot replace this end.
  const reused = s.hcState();
  reused.terminals.push({ ...term(w.terminal, { cwd: s.project }), state: "finished",
    created_ms: end.created_ms + 1, finished_ms: Date.now() - 16 * 60_000 });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(reused));
  assert.equal(s.cli(["reap", "--json"], { from: null }).json().waiting, 1);
  const aged = s.ledger().map((row) => row.event === "end" && row.terminal === w.terminal
    ? { ...row, at: new Date(Date.now() - 16 * 60_000).toISOString() } : row);
  writeFileSync(join(s.app, "automagik-herdr/workers.jsonl"), aged.map((row) => JSON.stringify(row)).join("\n") + "\n");
  assert.deepEqual(s.cli(["reap", "--json"], { from: null }).json().removed, [w.worktree]);
});

test("reap rechecks a merged worker after the forge replies", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(w.code, 0, w.err);
  const { terminal } = w.json();
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === terminal).status = { state: "idle" };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  writeFileSync(join(s.root, "gh.json"), JSON.stringify([{
    number: 9, state: "MERGED", mergedAt: new Date(Date.now() - 16 * 60_000).toISOString(),
  }]));
  const change = patchWorkerPaneCommand(s, terminal, { status: { state: "working" } });
  writeFileSync(join(s.root, "gh-hook.sh"), change + "\n");
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().ended, []);
  assert.equal(s.calls().some(([verb]) => verb === "kill"), false);
  const pane = s.hcState().terminals.find((x) => x.address === terminal);
  assert.deepEqual([pane.state, pane.status.state], ["live", "working"]);
});

test("worker kill leaves its finish in hc when the ledger save fails, so reap waits", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(w.code, 0, w.err);
  const { terminal, worktree } = w.json();
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === terminal).status = { state: "idle" };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  // The start row remains readable, but the ledger writer refuses to follow the link.
  const ledger = join(s.app, "automagik-herdr/workers.jsonl");
  const readable = join(s.root, "readable-ledger.jsonl");
  renameSync(ledger, readable);
  symlinkSync(readable, ledger);
  const r = s.cli(["worker", "kill", terminal]);
  assert.equal(r.code, 0, r.err);
  const reap = s.cli(["reap", "--json"], { from: null });
  assert.equal(reap.code, 0, reap.err);
  assert.equal(reap.json().waiting, 1, reap.out);
  assert.equal(existsSync(worktree), true);
  assert.equal(s.ledger().some((row) => row.event === "end"), false);
  assert.equal(s.hcState().terminals.find((pane) => pane.address === terminal)?.state, "finished");
  assert.equal(s.calls().some(([verb]) => verb === "rm"), false);
  assert.match(r.err, /left listed/);
});

test("reap waits on a recently removed terminal before marking its checkout gone", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(w.code, 0, w.err);
  const { terminal, worktree } = w.json();
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === terminal).status = { state: "idle" };
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  const killed = s.cli(["worker", "kill", terminal]);
  assert.equal(killed.code, 0, killed.err);
  assert.equal(s.hcState().terminals.some((pane) => pane.address === terminal), false);
  git(s.project, "worktree", "remove", worktree);
  const first = s.cli(["reap", "--json"], { from: null });
  assert.equal(first.code, 0, first.err);
  assert.deepEqual(first.json().gone, []);
  assert.equal(first.json().waiting, 1);
  assert.deepEqual(reapFile(s), []);
  const old = new Date(Date.now() - 16 * 60_000).toISOString();
  const rows = s.ledger().map((row) => row.event === "end" ? { ...row, at: old } : row);
  writeFileSync(join(s.app, "automagik-herdr/workers.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const second = s.cli(["reap", "--json"], { from: null });
  assert.equal(second.code, 0, second.err);
  assert.deepEqual(second.json().gone, [worktree]);
});

test("reap rechecks the settling hold just before worktree removal", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(w.code, 0, w.err);
  const { terminal, worktree } = w.json();
  const start = s.ledger().find((row) => row.event === "start" && row.terminal === terminal);
  const state = s.hcState();
  state.terminals = state.terminals.filter((pane) => pane.address !== terminal);
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  // The initial sweep knows no finish. A record from another observer arrives under the lock.
  const ledger = join(s.app, "automagik-herdr/workers.jsonl");
  const late = join(s.root, "late-end.jsonl");
  writeFileSync(late, JSON.stringify(endRow({
    kind: "worker", terminal, core: start.core, createdMs: start.created_ms, reason: "finished",
  })) + "\n");
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1" = ls ] && [ "$2" != --all ] && [ -f "${late}" ]; then
  cat "${late}" >> "${ledger}"
  rm "${late}"
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().waiting, 1, r.out);
  assert.deepEqual(r.json().removed, []);
  assert.equal(existsSync(worktree), true);
  assert.equal(s.ledger().some((row) => row.event === "end" && row.terminal === terminal), true);
});

test("worker #1278 cause 2: reap lists a worktree no worker row created, and never removes it", (t) => {
  const s = scene(t);
  withOrigin(s);
  // A project the ledger knows (a worker started there), plus a worktree someone else made.
  assert.equal(s.cli(["worker", "one", "--branch", "fix/one"]).code, 0);
  const hand = join(s.project, ".claude/worktrees/hand-made");
  git(s.project, "worktree", "add", "-q", "-b", "hand/made", hand, "origin/main");
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().unowned.map((x) => x.worktree), [hand], "every worktree is seen");
  assert.match(r.json().unowned[0].why, /not created by a worker/);
  assert.equal(existsSync(hand), true, "never touched: no worker made it");
});

test("worker #1278 cause 3: a GitLab remote asks glab, and its merged MR proves the worktree safe", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "gitlab work", "--branch", "gl-231-fix", "--task", "gl-231", "--json"]).json();
  git(w.worktree, "commit", "-q", "--allow-empty", "-m", "work");
  const head = git(w.worktree, "rev-parse", "HEAD").trim();
  git(s.project, "remote", "set-url", "origin", "https://gitlab.com/group/proj.git");
  s.finish(w.terminal);
  writeFileSync(join(s.root, "glab.json"), JSON.stringify([{
    iid: 7, state: "merged", sha: head, target_branch: "dev",
    created_at: new Date(Date.now() - 17 * 60_000).toISOString(),
    merged_at: new Date(Date.now() - 16 * 60_000).toISOString(),
  }]));
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().removed, [w.worktree], "the merged MR proves its HEAD preserved");
  assert.equal(existsSync(w.worktree), false);
  assert.match(readFileSync(join(s.root, "glab.log"), "utf8"), /--source-branch gl-231-fix/);
  const ghLog = existsSync(join(s.root, "gh.log")) ? readFileSync(join(s.root, "gh.log"), "utf8") : "";
  assert.doesNotMatch(ghLog, /gl-231-fix/, "a GitLab remote is never asked of gh");
});

test("worker #1278 cause 4: a worker's merged branch with no worktree is deleted after a sweep", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "done", "--branch", "fix/done", "--json"]).json();
  git(w.worktree, "commit", "-q", "--allow-empty", "-m", "work");
  git(w.worktree, "push", "-q", "origin", "fix/done");
  git(s.project, "merge", "-q", "--no-ff", "fix/done", "-m", "merge fix/done");
  git(s.project, "push", "-q", "origin", "main");
  s.finish(w.terminal);
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(w.worktree), false, "the worktree goes first");
  assert.deepEqual(r.json().branches, ["fix/done"], "its local branch goes with it");
  assert.equal(git(s.project, "branch", "--list", "fix/done").trim(), "");
});

test("worker #1278 cause 4: a hand-made merged branch and an unmerged worker branch are kept", (t) => {
  const s = scene(t);
  withOrigin(s);
  git(s.project, "branch", "hand/made");
  const w = s.cli(["worker", "unmerged", "--branch", "fix/unmerged", "--json"]).json();
  git(w.worktree, "commit", "-q", "--allow-empty", "-m", "work");
  s.finish(w.terminal);
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().branches, [], "neither is a merged branch a worker made");
  assert.match(git(s.project, "branch", "--list", "hand/made"), /hand\/made/);
  assert.match(git(s.project, "branch", "--list", "fix/unmerged"), /fix\/unmerged/);
});

test("worker #1278 cause 5: a worker's task prompt sends it back with a clean worktree", (t) => {
  const s = scene(t);
  const r = s.cli(["worker", "do it", "--branch", "fix/clean", "--json"]);
  assert.equal(r.code, 0, r.err);
  const words = s.runs().at(-1);
  assert.match(words.at(-1), /Before you report done: commit or discard/);
  assert.match(words.at(-1), /git status --porcelain/);
});

// ---- #2057: the needs-owner Question chip in every worker's task ----

/** The tail a worker task ends with (#2057): the owner line, then the done line, last. */
const OWNER_TAIL = `\n\n${OWNER_LINE}\n\n${DONE_LINE}`;
/** A Hermes worker's tail (#1747, the lead's ruling Q-1): the done line only. */
const DONE_TAIL = `\n\n${DONE_LINE}`;

const SKILL_HEADING = "Your skills (load one with: am skill <name>):";
const SKILL_DESCRIPTION = "Use the team's notes format.";
const SKILL_MARKER = "MARK-NOTES-7f3a";
const TEAM_BOT = "session-11111111-1111-4111-8111-111111111111";
const skillUnavailable = name => `No skill named ${name} is available to this worker's Bot.`;
const digestSkill = bytes => createHash("sha256").update(bytes).digest("hex");

function skillRecord(name, content, description = SKILL_DESCRIPTION, frontmatter) {
  const quoted = JSON.stringify(description).replace(/[\u2028\u2029\ufeff]/g, char => "\\u" + char.charCodeAt(0).toString(16));
  const bytes = Buffer.from(frontmatter ?? `---\nname: ${name}\ndescription: ${quoted}\n---\n\n${content}\n`);
  const hash = digestSkill(JSON.stringify(["SKILL.md", bytes.length, digestSkill(bytes)]) + "\n");
  return { name, description, content, hash, source: frontmatter === undefined ? { kind: "text" } : { kind: "file", fileName: "SKILL.md" },
    ...(frontmatter === undefined ? {} : { frontmatter }), review: { status: "done", hash, findings: [] },
    reviewSeal: "a".repeat(64), check: { verdict: "pass" }, workerRevision: "private-revision" };
}

function publishSkills(s, { botId = ID.dev, home = join(s.env.HOME, ".automagik/desktop/bots"),
  records = [skillRecord("notes", SKILL_MARKER), skillRecord("memo", "manual text"), skillRecord("ghost", "unassigned text")],
  assignment = [{ name: "notes", mode: "automatic" }, { name: "memo", mode: "manual" }] } = {}) {
  const snapshots = join(home, "skills/.bots");
  const library = join(home, "skill-library/library.json");
  const snapshot = join(snapshots, botId + ".json");
  mkdirSync(join(home, "skills"), { recursive: true, mode: 0o700 });
  mkdirSync(snapshots, { mode: 0o700 });
  mkdirSync(dirname(library), { mode: 0o700 });
  const data = { version: 1, skills: Object.fromEntries(records.map(record => [record.name, record])),
    active: { [botId]: assignment.map(item => ({ ...item, assignment: "private-assignment" })) }, reviewBlocks: {} };
  const pairs = assignment.map(({ name, mode }) => {
    const { hash, description } = data.skills[name];
    return { name, mode, hash, ...(mode === "automatic" ? { description } : {}) };
  });
  const key = join(home, "skill-review.key");
  writeFileSync(key, Buffer.alloc(32), { mode: 0o600 });
  const putLibrary = (value = data) => writeFileSync(library, JSON.stringify(value) + "\n", { mode: 0o600 });
  putLibrary();
  const putSnapshot = (id = botId) => {
    rmSync(snapshot, { force: true });
    writeFileSync(snapshot, JSON.stringify({ version: 1, botId: id, skills: pairs }, null, 2) + "\n", { mode: 0o444 });
  };
  putSnapshot();
  for (let attempt = 0; statSync(snapshot, { bigint: true }).ctimeNs <= statSync(key, { bigint: true }).ctimeNs; attempt++) {
    assert.ok(attempt < 50, "snapshot follows the synthetic key");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    putSnapshot();
  }
  return { data, home, library, snapshot, putLibrary, putSnapshot };
}

// Hold hc's real reply until the fake agent's CLI reads the ledger before its own row exists.
// The scripts are written into this scene only. No model or installed am sees the task.
function holdSkillLaunch(s, { neverLog = false } = {}) {
  const bin = join(s.root, "bin"), prefix = join(s.root, "skill-agent");
  const probe = prefix + "-probe.mjs", agent = prefix + ".mjs", wrapper = prefix + "-hc.mjs";
  const ledger = join(s.app, "automagik-herdr/workers.jsonl");
  writeFileSync(probe, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readFileSync;
    fs.readFileSync = function (path, ...args) {
      if (path === ${JSON.stringify(ledger)} && !fs.existsSync(process.env.SKILL_FIRST_READ)) {
        const pane = JSON.parse(read(process.env.HC_FAKE_STATE)).terminals.find(row => row.address === process.env.HC_TERMINAL_ID);
        let before, error;
        try { before = read(path, ...args); } catch (e) { if (e.code !== "ENOENT") throw e; error = e; }
        fs.writeFileSync(process.env.SKILL_FIRST_READ, JSON.stringify({ address: pane.address, created: pane.created_ms,
          bound: String(before ?? "").split("\\n").filter(Boolean).map(JSON.parse).some(row => row.event === "start" && row.terminal === pane.address) }));
        if (error) throw error;
        return before;
      }
      return read(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  writeFileSync(agent, `
    import { spawnSync } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const [result, prompt] = process.argv.slice(2);
    const row = prompt.split("\\n").findIndex(line => line === ${JSON.stringify(SKILL_HEADING)});
    const name = row < 0 ? null : /^([a-z0-9-]+): /.exec(prompt.split("\\n")[row + 1])?.[1];
    let outcome = { state: "no-catalog" };
    if (name) {
      const load = name => {
        const r = spawnSync(process.execPath, ["--import", ${JSON.stringify(probe)}, ${JSON.stringify(CLI)}, "skill", name],
          { encoding: "utf8", timeout: 40000 });
        return { code: r.status, out: r.stdout, err: r.stderr };
      };
      outcome = { state: "loaded", name, load: load(name), manual: load("memo") };
    }
    writeFileSync(result, JSON.stringify(outcome));
  `);
  writeFileSync(wrapper, `
    import { spawn, spawnSync } from "node:child_process";
    import { existsSync, readFileSync } from "node:fs";
    const args = process.argv.slice(2);
    const r = spawnSync(process.execPath, [${JSON.stringify(FAKE_HC)}, ...args], { encoding: "utf8" });
    if (args[0] === "run" && r.status === 0) {
      const answer = JSON.parse(r.stdout);
      const prompt = args.at(-1);
      const result = ${JSON.stringify(prefix)} + "-" + answer.address + ".json";
      const first = result + ".first-read";
      const child = spawn(process.execPath, [${JSON.stringify(agent)}, result, prompt], {
        env: { ...process.env, HC_TERMINAL_ID: answer.address, SKILL_FIRST_READ: first }, detached: true, stdio: "ignore" });
      child.unref();
      const deadline = Date.now() + 6000;
      const signal = prompt.includes(${JSON.stringify(SKILL_HEADING)}) ? first : result;
      while (!existsSync(signal) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      if (!existsSync(signal)) throw new Error("fake worker did not reach the held reply");
      if (${neverLog}) process.kill(process.ppid, "SIGKILL");
      answer.created_ms = JSON.parse(readFileSync(process.env.HC_FAKE_STATE)).terminals.find(row => row.address === answer.address).created_ms;
      r.stdout = JSON.stringify(answer);
    }
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    process.exitCode = r.status;
  `);
  exe(join(bin, "hc"), `#!/bin/sh\n# delegates to ${FAKE_HC}\nexec "${process.execPath}" "${wrapper}" "$@"\n`);
  return async terminal => {
    const path = `${prefix}-${terminal}.json`;
    for (let i = 0; !existsSync(path) && i < 800; i++) await new Promise(resolve => setTimeout(resolve, 50));
    const result = JSON.parse(readFileSync(path, "utf8"));
    if (existsSync(path + ".first-read")) result.first = JSON.parse(readFileSync(path + ".first-read", "utf8"));
    return result;
  };
}

test("#2085 C1/C6/C7 fake worker reaches its final result from the first prompt", async t => {
  const file = team();
  file.bots.find(row => row.id === ID.dev).id = TEAM_BOT;
  const s = scene(t, { file, templates: [...TEMPLATES, { name: "herm", command: "hermes" }] });
  bindIn(s, "t1", TEAM_BOT, s.project);
  const publication = publishSkills(s, { botId: TEAM_BOT });
  const resultOf = holdSkillLaunch(s);
  const direct = s.cli(["worker", "do it", "--branch", "fix/skills", "--json"]);
  assert.equal(direct.code, 0, direct.err);
  const first = direct.json().terminal;
  const result = await resultOf(first);
  const expected = `do it\n\n${SKILL_HEADING}\nnotes: ${SKILL_DESCRIPTION}${OWNER_TAIL}`;
  assert.deepEqual({ word: s.runs()[0].at(-1), state: result.state }, { word: expected, state: "loaded" },
    "first prompt carries the Automatic catalog and the fake agent finds it");
  const checkResult = (terminal, result) => {
    const pane = s.hcState().terminals.find(row => row.address === terminal);
    const row = s.ledger().find(row => row.event === "start" && row.terminal === terminal);
    assert.deepEqual(result.first, { address: terminal, created: pane.created_ms, bound: false });
    assert.equal(row.core, "fakecore0000");
    assert.equal(row.created_ms, pane.created_ms);
    assert.equal(row.botId, TEAM_BOT);
    assert.equal(row.skillTeam.path, publication.home);
    assert.deepEqual(result.load, { code: 0, out: SKILL_MARKER + "\n", err: "" });
    assert.deepEqual(result.manual, { code: 1, out: "", err: "am: " + skillUnavailable("memo") + "\n" });
    t.diagnostic(JSON.stringify({ terminal, core: row.core, created: row.created_ms, final: result }));
  };
  checkResult(first, result);
  const template = s.cli(["worker", "do it", "--branch", "fix/template", "--template", "dev-sol", "--json"]);
  assert.equal(template.code, 0, template.err);
  assert.equal(s.runs().at(-1).includes("--"), false);
  assert.deepEqual(s.runs().at(-1).slice(-2), ["dev-sol", expected]);
  checkResult(template.json().terminal, await resultOf(template.json().terminal));
  const hermes = s.cli(["worker", "do it", "--branch", "fix/hermes", "--template", "herm", "--json"]);
  assert.equal(hermes.code, 0, hermes.err);
  assert.deepEqual(s.runs().at(-1).slice(-2), ["herm", "do it" + DONE_TAIL]);
  assert.equal((await resultOf(hermes.json().terminal)).state, "no-catalog");
  assert.equal(Object.hasOwn(s.ledger().find(row => row.terminal === hermes.json().terminal), "skillTeam"), false);
  assert.match(s.cli(["skill", "notes"], { from: hermes.json().terminal }).err, /was not started with its Bot's skills/);
});

test("worker #2057: every worker's task teaches the needs-owner Question chip, before the clean-worktree line", (t) => {
  // The worker line is the bot line (briefingText.mjs) with exactly the two added sentences.
  const S1 = "For each new question, set it again with the new paraphrase. ";
  const S2 = "A question your lead bot can answer: ask it in your reply, without the label. ";
  assert.equal(OWNER_QUESTION_LINE.split("ship?'`. ").length, 2);
  assert.equal(OWNER_QUESTION_LINE.split("withdrawn. ").length, 2);
  assert.equal(OWNER_QUESTION_LINE.replace("ship?'`. ", `ship?'\`. ${S1}`).replace("withdrawn. ", `withdrawn. ${S2}`),
    OWNER_LINE, "the worker line is the bot line plus the two sentences");
  assert.equal(OWNER_LINE.includes("\n"), false, "one line");
  // Its only two apostrophes are the single quotes around the example's text.
  assert.equal(OWNER_LINE.split("'").length - 1, 2);
  assert.equal(/'([^']*)'/.exec(OWNER_LINE)[1], `${NEEDS_OWNER_LABEL}=Which release should ship?`);
  const keys = [...OWNER_LINE.matchAll(/hc label "\$HC_TERMINAL_ID" '?([^='\s]+)=/g)].map((m) => m[1]);
  assert.equal(keys.length, 2, "one set, one clear");
  for (const key of keys) {
    assert.equal(key, NEEDS_OWNER_LABEL, "the key the sidebar reads (tidy.js)");
    assert.equal(key, OWNER_QUESTION_LABEL, "the one key the hc guard lets a caller set on its own pane");
  }
  const s = scene(t);
  for (const [args, what] of [[[], "the default agent"], [["--template", "dev-sol"], "a codex template"],
    [["--template", "opus-rev"], "a Claude template"]]) {
    const r = s.cli(["worker", "do it", "--branch", `fix/owner-${s.runs().length}`, ...args, "--json"]);
    assert.equal(r.code, 0, `${what}: ${r.err}`);
    const word = s.runs().at(-1).at(-1);
    assert.equal(word, `do it${OWNER_TAIL}`, what);
    assert.equal(word.endsWith(`\n\n${DONE_LINE}`), true, `${what}: the done line stays last`);
  }
});

test("worker #2057: every agent's worker task carries the SAME tail", async (t) => {
  const TASK = "review the login form";
  const stub = (s, ...names) => { for (const n of names) exe(join(s.root, "bin", n), "#!/bin/sh\nexit 0\n"); };
  const withWorker = (worker, extra = {}) => {
    const file = team();
    Object.assign(file.bots[2], extra);
    if (worker === null) delete file.bots[2].worker;
    else if (worker !== undefined) file.bots[2].worker = worker;
    return file;
  };
  /** An hc run started by the CLI: its words, and the sends hc saw (none for an argv route). */
  const started = async (s, args, { env = {}, real = false } = {}) => {
    const run = real ? s.cli : s.dispatch;
    const r = await run(["worker", TASK, ...args, "--json"], { env });
    assert.equal(r.code, 0, r.err);
    return { words: s.runs().at(-1), sends: (s.hcState().sent ?? []).map((m) => m.text) };
  };
  // One table: every route that hands a task to an agent. `before` is the word the prompt
  // follows on its route; `hermes` rows carry the done line only (#1747, ruling Q-1).
  const ROUTES = [
    { row: "1a plain claude, fresh with --session-id", run: (s) => started(s, ["--branch", "r/1a", "--agent", "claude"], { real: true }) },
    { row: "1b plain codex, with grants", run: (s) => started(s, ["--branch", "r/1b", "--agent", "codex"]) },
    { row: "1c plain omp", run: (s) => { stub(s, "omp"); return started(s, ["--branch", "r/1c", "--agent", "omp"]); } },
    { row: "1d plain hermes", hermes: true,
      run: (s) => { stub(s, "hermes"); return started(s, ["--branch", "r/1d", "--agent", "hermes"]); } },
    { row: "1e template form, a template running hermes in a shell", hermes: true, templateForm: true,
      templates: [...TEMPLATES, { name: "herm", command: "bash -lc 'hermes'" }],
      run: (s) => started(s, ["--branch", "r/1e", "--template", "herm"], { real: true }) },
    { row: "1f plain, a programs.json agent running hermes", hermes: true,
      run: (s) => {
        stub(s, "hermes");
        writeFileSync(join(s.app, "programs.json"), JSON.stringify({ programs: { "my-hermes": { run: ["hermes"] } } }));
        return started(s, ["--branch", "r/1f", "--agent", "my-hermes"]);
      } },
    { row: "1g plain, a programs.json agent running hermes-agent through uvx (QS-1)", hermes: true,
      run: (s) => {
        stub(s, "uvx");
        writeFileSync(join(s.app, "programs.json"), JSON.stringify({ programs: { "my-hermes": { run: ["uvx", "hermes-agent"] } } }));
        return started(s, ["--branch", "r/1g", "--agent", "my-hermes"]);
      } },
    { row: "1i plain, an alias of an overridden hermes program (agentKeyOfArgv)", hermes: true,
      run: (s) => {
        stub(s, "hermes-cli");
        writeFileSync(join(s.app, "programs.json"), JSON.stringify({ programs: { hermes: { run: ["hermes-cli"] }, "my-h": { run: ["hermes-cli"] } } }));
        return started(s, ["--branch", "r/1i", "--agent", "my-h"]);
      } },
    { row: "1j template form, hermes redirected in a shell (QS-2)", hermes: true, templateForm: true,
      templates: [...TEMPLATES, { name: "herm-log", command: "bash -lc 'hermes>log'" }],
      run: (s) => started(s, ["--branch", "r/1j", "--template", "herm-log"]) },
    { row: "1k template form, hermes in a shell's backticks (QS-2)", hermes: true, templateForm: true,
      templates: [...TEMPLATES, { name: "herm-tick", command: "bash -lc '`hermes`'" }],
      run: (s) => started(s, ["--branch", "r/1k", "--template", "herm-tick"]) },
    { row: "2 plain antigravity", before: "-i", run: (s) => started(s, ["--branch", "r/2", "--agent", "antigravity"]) },
    { row: "3 plain dsh-tui", before: "--",
      run: (s) => { stub(s, "dsh-tui"); return started(s, ["--branch", "r/3", "--agent", "dsh-tui"], { real: true }); } },
    { row: "4 dsh-tui, proxy off (paneArgs)", before: "--", file: withWorker(null, { agent: "dsh-tui", hcProxy: false }),
      run: (s) => {
        stub(s, "dsh-tui");
        return started(s, ["--branch", "r/4"], { env: { PATH: `${s.root}/bin:/usr/bin:/bin`, AM_HC_PROXY: "1" } });
      } },
    { row: "5 template form, a codex template", templateForm: true, run: (s) => started(s, ["--branch", "r/5", "--template", "dev-sol"], { real: true }) },
    { row: "5b template form, a template whose agent can't be told", templateForm: true,
      templates: [...TEMPLATES, { name: "shell-codex", command: "bash -lc 'codex'" }],
      run: (s) => started(s, ["--branch", "r/5b", "--template", "shell-codex"]) },
    { row: "6 template form, an agy template that can't take words", templateForm: true,
      file: withWorker({ template: "agy-stuck" }), templates: [...TEMPLATES, { name: "agy-stuck", command: "agy --mode auto; # no words" }],
      run: (s) => started(s, ["--branch", "r/6"]) },
    { row: "7 Claude template", before: "sh", run: (s) => started(s, ["--branch", "r/7", "--template", "opus-rev"], { real: true }) },
    { row: "8 agy template, after its --settings", file: withWorker({ template: "agy-work" }),
      templates: [...TEMPLATES, { name: "agy-work", command: "agy --mode auto" }],
      run: async (s) => {
        const got = await started(s, ["--branch", "r/8"]);
        assert.equal(got.words.at(-3), "--settings", "the task follows the permission list");
        return got;
      } },
    { row: "9 plain kimi, its first message", send: true,
      run: (s) => { stub(s, "kimi"); return started(s, ["--branch", "r/9", "--agent", "kimi"], { real: true }); } },
    { row: "10 proxied kimi, its first message through the proxy", send: true, proxied: true,
      run: async (t2) => {
        const { s, env, fake, proxy, closeAll } = await proxyWorkerCli(t2, { file: withWorker({ agent: "kimi" }) });
        try {
          stub(s, "kimi");
          const r = await s.cliAsync(["worker", TASK, "--branch", "r/10", "--json"], { env: { ...env, HC_SOCKET: proxy.socket } });
          assert.equal(r.code, 0, r.err);
          return { words: fake.calls("terminal.run")[0].params.argv, sends: fake.calls("terminal.send").map(({ params }) => params.text) };
        } finally {
          await closeAll();
        }
      } },
    { row: "10b proxied Claude template", before: "sh", proxied: true,
      run: async (t2) => {
        // The proxy starts only the bot's approved worker, so the roster names the template.
        const { s, env, fake, proxy, closeAll } = await proxyWorkerCli(t2, { file: withWorker({ template: "opus-rev" }) });
        try {
          const r = await s.cliAsync(["worker", TASK, "--branch", "r/10b", "--json"],
            { env: { ...env, HC_SOCKET: proxy.socket } });
          assert.equal(r.code, 0, r.err);
          return { words: fake.calls("terminal.run")[0].params.argv, sends: fake.calls("terminal.send").map(({ params }) => params.text) };
        } finally {
          await closeAll();
        }
      } },
  ];
  const tails = [];
  // One subtest per route: each scene's fake core ends with its row, and every row reports.
  for (const route of ROUTES) await t.test(route.row, async (t2) => {
    const got = route.proxied ? await route.run(t2)
      : await route.run(scene(t2, { ...(route.file ? { file: route.file } : {}), ...(route.templates ? { templates: route.templates } : {}) }));
    const { words, sends } = got;
    let text;
    if (route.send) {
      // (a) one delivery: no word of the start carries the task; exactly one message does.
      assert.equal(words.some((w) => String(w).includes(TASK)), false, `no task word in ${JSON.stringify(words)}`);
      assert.equal(sends.length, 1, "one first message");
      text = sends[0];
    } else {
      // (a) one delivery: exactly one word carries the done line, and it is the prompt's place.
      assert.equal(words.filter((w) => String(w).includes(DONE_LINE)).length, 1, JSON.stringify(words));
      assert.deepEqual(sends, [], "no message sent");
      text = words.at(-1);
      if (route.before) assert.equal(words.at(-2), route.before);
      if (route.templateForm) assert.equal(words.includes("--"), false, "hc's template form");
    }
    // (b) the task as given, then exactly the route's tail.
    assert.equal(text.startsWith(TASK), true);
    assert.equal(text.slice(TASK.length), route.hermes ? DONE_TAIL : OWNER_TAIL);
    if (!route.hermes) tails.push([route.row, text.slice(TASK.length)]);
  });
  // (c) every non-Hermes route's tail is the same.
  assert.equal(tails.length, ROUTES.filter((r) => !r.hermes).length);
  assert.deepEqual([...new Set(tails.map(([, tail]) => tail))], [OWNER_TAIL], JSON.stringify(tails.map(([row]) => row)));
});

test("worker #1135: launch never removes or prunes another repository's ended worktree", (t) => {
  const s = scene(t);
  withOrigin(s);
  const foreign = foreignReapProject(s);
  const w = seedReapTree(s, { project: foreign });
  const calls = watchReapGit(s);
  const before = git(foreign, "worktree", "list", "--porcelain");
  const r = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(w.worktree), true);
  assert.equal(git(foreign, "worktree", "list", "--porcelain"), before);
  assert.deepEqual(calls(), [], "no foreign remove or prune was even attempted");
  assert.deepEqual(reapFile(s), [], "foreign candidates never enter cleanup outcomes");
});

test("worker #1135: ownership backup rejects a foreign launcher at its own boundary", (t) => {
  const s = scene(t);
  withOrigin(s);
  const foreign = foreignReapProject(s);
  const w = seedReapTree(s, { project: foreign });
  const calls = watchReapGit(s);
  // Exercise the scene's isolation preflight before importing the helper in this same env.
  const ready = s.cli(["--help"]);
  assert.equal(ready.code, 0, ready.err);
  assertScratchProject(foreign, { ceiling: s.root, env: s.env });
  const target = new URL("../mods/am-sidebar/bin/automagik-herdr.mjs", import.meta.url).href;
  const hook = join(s.root, "ownership-hook.mjs");
  const child = join(s.root, "ownership-child.mjs");
  // Add only a test-process export to the real module; its main guard remains off.
  writeFileSync(hook, 'import { registerHooks } from "node:module";\n'
    + `const target = ${JSON.stringify(target)};\n`
    + 'registerHooks({ load(url, context, nextLoad) {\n'
    + '  const loaded = nextLoad(url, context);\n'
    + '  return url === target\n'
    + '    ? { ...loaded, source: String(loaded.source) + "\\nexport { reapOwnership };\\n" }\n'
    + '    : loaded;\n'
    + '} });\n');
  writeFileSync(child, `const { reapOwnership } = await import(${JSON.stringify(target)});\n`
    + `const candidate = ${JSON.stringify(w.row)};\n`
    + `const own = await reapOwnership(candidate, ${JSON.stringify(foreign)});\n`
    + `const other = await reapOwnership(candidate, ${JSON.stringify(s.project)});\n`
    + 'console.log(JSON.stringify({ own, other }));\n');
  const result = spawnSync(process.execPath,
    ["--max-old-space-size=2048", "--import", hook, child], {
      cwd: s.project, env: { ...s.env, NODE_OPTIONS: "--max-old-space-size=2048" },
      encoding: "utf8",
    });
  assert.equal(result.status, 0, result.stderr);
  const proof = JSON.parse(result.stdout);
  assert.equal(proof.own, null, "the same candidate is valid in its recorded repository");
  assert.equal(proof.other, "worktree belongs to another launching repository");
  assert.deepEqual(calls(), [], "the helper only observes repository ownership");
});

test("worker #1135: a gone foreign checkout is not pruned by another project's launch", (t) => {
  const s = scene(t);
  withOrigin(s);
  const foreign = foreignReapProject(s);
  const w = seedReapTree(s, { project: foreign });
  rmSync(w.worktree, { recursive: true });
  const before = git(foreign, "worktree", "list", "--porcelain");
  const calls = watchReapGit(s);
  const r = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(git(foreign, "worktree", "list", "--porcelain"), before);
  assert.deepEqual(calls(), []);
});

for (const ownership of ["missing", "mismatched", "conflicting", "gone"]) {
  test(`worker #1135: ${ownership} ownership retains without remove or prune`, (t) => {
    const s = scene(t);
    withOrigin(s);
    const other = foreignReapProject(s);
    const w = seedReapTree(s, {
      project: ownership === "mismatched" ? other : s.project,
      owner: ownership === "missing" ? null : s.project,
    });
    if (ownership === "conflicting") appendFileSync(w.file, `${JSON.stringify({
      ...w.row, created: false, terminal: "later-ended", project: other,
    })}\n`);
    if (ownership === "gone") rmSync(w.worktree, { recursive: true });
    const calls = watchReapGit(s);
    const r = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(calls(), []);
    if (ownership !== "gone") assert.equal(existsSync(w.worktree), true);
  });
}

test("worker #1143: a missing checkout its repository no longer lists is gone, never kept forever", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = seedReapTree(s);
  rmSync(w.worktree, { recursive: true });
  // Somebody else pruned the registration (a person's git worktree prune): the cleanup only reads.
  git(s.project, "worktree", "prune");
  assert.equal(worktreesOf(s).includes(w.worktree), false);
  const calls = watchReapGit(s);
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().gone, [w.worktree]);
  assert.deepEqual(r.json().kept, []);
  assert.deepEqual(calls(), [], "no remove and no prune: the repository already forgot it");
  assert.deepEqual(reapFile(s).map((x) => [x.worktree, x.result, x.why]), [[w.worktree, "gone", null]]);
  assert.equal(s.cli(["reap"], { from: null }).out.trim(), "No finished worker's worktree to remove.",
    "a gone checkout is not looked at again");
});

test("worker #1143: a clean checkout's git-ignored files are named, then removed with it", (t) => {
  const s = scene(t);
  withOrigin(s);
  writeFileSync(join(s.project, ".gitignore"), "*.local\nbuild/\n");
  git(s.project, "add", ".gitignore");
  git(s.project, "commit", "-q", "-m", "ignore local files");
  git(s.project, "push", "-q", "origin", "main");
  const w = seedReapTree(s);
  writeFileSync(join(w.worktree, "secrets.local"), "not committed\n");
  mkdirSync(join(w.worktree, "build"));
  writeFileSync(join(w.worktree, "build/out.log"), "ignored too\n");
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().removed, [w.worktree]);
  const row = reapFile(s).find((x) => x.worktree === w.worktree);
  assert.equal(row.result, "removed");
  assert.match(row.why, /git-ignored files removed too/);
  assert.match(row.why, /secrets\.local/);
  assert.match(row.why, /build\//);
  assert.equal(existsSync(join(w.worktree, "secrets.local")), false);
});

test("worker #567: git worktree remove is called without --force", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = seedReapTree(s);
  const calls = watchReapGit(s);
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().removed, [w.worktree]);
  const remove = calls().find((line) => line.split("\t")[1] === "remove");
  assert.equal(remove, `${s.project}\tremove\tworktree remove ${w.worktree}`, "no --force: git itself refuses a tree that changed");
});

test("worker #1135: canonical owner aliases allow pushed same-project work", (t) => {
  const s = scene(t);
  withOrigin(s);
  const alias = join(s.root, "alias");
  symlinkSync(s.project, alias, "dir");
  const w = seedReapTree(s, { owner: alias });
  appendFileSync(w.file, `${JSON.stringify({ ...w.row, created: false,
    terminal: "later-ended", project: s.project })}\n`);
  const calls = watchReapGit(s);
  const r = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(w.worktree), false, r.out);
  assert.ok(calls().some((line) => line.split("\t")[1] === "remove"));
});

for (const ownership of ["foreign", "unknown"]) {
  test(`worker #1135: global completion records ${ownership} owner without cleanup`, (t) => {
    const s = scene(t);
    withOrigin(s);
    const project = ownership === "foreign" ? foreignReapProject(s) : s.project;
    const w = seedReapTree(s, { project, owner: ownership === "foreign" ? project : null });
    const row = { ...w.row, terminal: "t90", core: "fakecore0000", created_ms: 90 };
    writeFileSync(w.file, `${JSON.stringify(row)}\n`, { mode: LEDGER_MODE });
    const ended = Date.now() - 16 * 60_000;
    const state = s.hcState();
    state.terminals.push({ ...term("t90", { cwd: w.worktree }), created_ms: 90,
      state: "finished", finished_ms: ended, reason: "exited", exit_code: 0 });
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const calls = watchReapGit(s);
    for (const branch of ["fix/one", "fix/two"]) {
      const r = s.cli(["worker", "one", "--branch", branch, "--json"]);
      assert.equal(r.code, 0, r.err);
      assert.equal(existsSync(w.worktree), true);
      assert.deepEqual(calls(), []);
      assert.deepEqual(s.ledger().filter((r) => r.event === "end" && r.terminal === "t90"), [{
        event: "end", kind: "worker", terminal: "t90", core: "fakecore0000", created_ms: 90,
        reason: "finished", hc_reason: "exited", exit_code: 0, at: new Date(ended).toISOString(),
      }], "completion is recorded exactly once, independently of cleanup eligibility");
    }
  });
}

for (const proof of ["closed", "older merge", "unknown", "missing head"]) {
  test(`worker #1135: ${proof} PR proof retains unpushed current HEAD`, (t) => {
    const s = scene(t);
    withOrigin(s);
    const w = seedReapTree(s);
    const older = git(w.worktree, "rev-parse", "HEAD").trim();
    git(w.worktree, "commit", "-q", "--allow-empty", "-m", "new work");
    const head = git(w.worktree, "rev-parse", "HEAD").trim();
    const pr = { number: 1, state: proof === "closed" ? "CLOSED" :
      proof === "unknown" ? "UNKNOWN" : "MERGED", headRefOid: head };
    if (proof === "older merge") pr.headRefOid = older;
    if (proof === "missing head") delete pr.headRefOid;
    writeFileSync(join(s.root, "gh.json"), JSON.stringify([pr]));
    const calls = watchReapGit(s);
    const r = s.cli(["reap", "--json"], { from: null });
    assert.equal(r.code, 0, r.err);
    assert.equal(existsSync(w.worktree), true, r.out);
    assert.deepEqual(calls(), []);
    assert.equal(r.json().kept.length, 1);
  });
}

for (const count of ["", " ", "invalid", "-1", "9007199254740992"]) {
  test(`worker #1135: malformed remote count ${JSON.stringify(count)} retains`, (t) => {
    const s = scene(t);
    withOrigin(s);
    const w = seedReapTree(s);
    const calls = watchReapGit(s, { count });
    const r = s.cli(["reap", "--json"], { from: null });
    assert.equal(r.code, 0, r.err);
    assert.equal(existsSync(w.worktree), true);
    assert.deepEqual(calls(), []);
    assert.equal(r.json().kept.length, 1);
    assert.match(r.json().kept[0].why, /git rev-list failed/);
  });
}

test("worker #1135: exact merged HEAD permits squash-merged same-project cleanup", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = seedReapTree(s);
  writeFileSync(join(w.worktree, "work.txt"), "complete\n");
  git(w.worktree, "add", "work.txt");
  git(w.worktree, "commit", "-q", "-m", "work");
  const head = git(w.worktree, "rev-parse", "HEAD").trim();
  git(s.project, "merge", "--squash", w.branch);
  git(s.project, "commit", "-q", "-m", "squash");
  git(s.project, "push", "-q", "origin", "main");
  assert.equal(git(w.worktree, "rev-list", "--count", "HEAD", "--not", "--remotes").trim(), "1");
  writeFileSync(join(s.root, "gh.json"), JSON.stringify([
    { number: 1, state: "MERGED", headRefOid: head },
  ]));
  const r = s.cli(["reap", "--json"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().removed, [w.worktree]);
  assert.equal(existsSync(w.worktree), false);
});

for (const change of ["head", "branch", "owner", "repository"]) {
  test(`worker #1135: ${change} changing during proof retains the checkout`, (t) => {
    const s = scene(t);
    withOrigin(s);
    const w = seedReapTree(s);
    git(w.worktree, "commit", "-q", "--allow-empty", "-m", "work");
    const head = git(w.worktree, "rev-parse", "HEAD").trim();
    writeFileSync(join(s.root, "gh.json"), JSON.stringify([
      { number: 1, state: "MERGED", headRefOid: head },
    ]));
    const quote = (word) => `'${word.replaceAll("'", "'\\''")}'`;
    let hook = change === "head"
      ? `git -C ${quote(w.worktree)} -c user.name=t -c user.email=t@t `
        + "commit -q --allow-empty -m late\n"
      : change === "branch" ? `git -C ${quote(w.worktree)} checkout -q -b changed\n`
        : `printf '%s\\n' ${quote(JSON.stringify({ ...w.row, created: false,
          terminal: "late-owner", project: null }))} >> ${quote(w.file)}\n`;
    if (change === "repository") {
      const other = foreignReapProject(s);
      git(other, "fetch", "-q", s.project, w.branch);
      git(other, "checkout", "-q", "-b", w.branch, "FETCH_HEAD");
      assert.equal(git(other, "rev-parse", "HEAD").trim(), head);
      hook = `printf '%s\\n' ${quote(`gitdir: ${join(other, ".git")}`)} `
        + `> ${quote(join(w.worktree, ".git"))}\n`;
    }
    writeFileSync(join(s.root, "gh-hook.sh"), hook);
    const calls = watchReapGit(s);
    const r = s.cli(["reap", "--json"], { from: null });
    assert.equal(r.code, 0, r.err);
    assert.equal(existsSync(w.worktree), true, r.out);
    assert.deepEqual(calls(), []);
  });
}

test("worker #567 (fail-before): an ended worker's created worktree is gone at the next worker call; the new one is kept", (t) => {
  const s = scene(t);
  withOrigin(s);
  const first = s.cli(["worker", "one", "--branch", "fix/one", "--json"]);
  assert.equal(first.code, 0, first.err);
  const one = first.json();
  assert.equal(one.created, true);
  assert.equal(existsSync(one.worktree), true);
  s.finish(one.terminal);
  const second = s.cli(["worker", "two", "--branch", "fix/two", "--json"]);
  assert.equal(second.code, 0, second.err);
  const two = second.json();
  assert.equal(existsSync(one.worktree), false, "the ended worker's worktree is removed");
  assert.equal(worktreesOf(s).includes(one.worktree), false, "and pruned from git's list");
  assert.equal(existsSync(two.worktree), true, "the worker just started keeps its own");
  assert.ok(two.warnings.includes(`removed ${one.worktree}: its workers ended`), JSON.stringify(two.warnings));
  assert.match(second.err, new RegExp(`am: removed ${reEsc(one.worktree)}: its workers ended`));
  assert.deepEqual(reapFile(s).map((r) => [r.worktree, r.result, r.why]), [[one.worktree, "removed", null]]);
  // The ledger gets no cleanup rows; the sweep found the first worker finished: its end row (RFC 0021 (f) 4), once.
  const firstRow = s.ledger().find((r) => r.event === "start" && r.terminal === one.terminal);
  assert.deepEqual(s.ledger().filter((r) => r.event !== "start").map((r) => [r.event, r.kind, r.terminal, r.core, r.created_ms, r.reason]),
    [["end", "worker", one.terminal, "fakecore0000", firstRow.created_ms, "finished"]]);
  const again = s.cli(["reap"], { from: null });
  assert.equal(again.code, 0, again.err);
  assert.equal(again.out.trim(), "No finished worker's worktree to remove.", "a removed worktree is done with");
});

test("worker #567: a killed worker's created worktree is removed by reap 15 min after it ended; a live one is left alone", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  const live = s.cli(["reap", "--json"], { from: null });
  assert.equal(live.code, 0, live.err);
  assert.deepEqual(live.json(), { removed: [], gone: [], kept: [], failed: [], ended: [], unowned: [], branches: [],
    waiting: 1, more: 0 }, "a live worker's worktree waits");
  assert.equal(existsSync(w.worktree), true);
  fakeHc(s, "kill", w.terminal);
  // Within 15 min of its end (restart --tree runs its workers again there, without the lock): waits.
  assert.equal(s.cli(["reap", "--json"], { from: null }).json().waiting, 1, "just ended: not yet");
  assert.equal(existsSync(w.worktree), true);
  s.finish(w.terminal, 14 * 60_000);
  assert.equal(s.cli(["reap", "--json"], { from: null }).json().waiting, 1, "14 min: not yet");
  s.finish(w.terminal, 15 * 60_000 + 1000);
  const r = s.cli(["reap"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), `removed ${w.worktree}: its workers ended\nremoved branch fix/one: merged into main`);
  assert.equal(existsSync(w.worktree), false);
});

test("worker #567: unpushed commits keep the worktree with one line; a later worker call doesn't repeat it", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  git(w.worktree, "commit", "-q", "--allow-empty", "-m", "work");
  s.finish(w.terminal);
  const r = s.cli(["reap"], { from: null });
  assert.equal(r.code, 0, r.err);
  const line = `kept ${w.worktree}: 1 commit on no remote; `
    + "gh couldn't prove fix/one's current HEAD is merged";
  assert.equal(r.out.trim(), line, "a gh error keeps it (fails closed)");
  assert.equal(existsSync(w.worktree), true);
  assert.ok(readFileSync(join(s.root, "gh.log"), "utf8").includes(
    "--json number,state,createdAt,mergedAt,closedAt,baseRefName,headRefOid --limit 20"));
  const next = s.cli(["worker", "two", "--branch", "fix/two", "--json"]);
  assert.equal(next.code, 0, next.err);
  assert.equal(next.json().warnings.some((x) => x.includes(w.worktree)), false, "the same reason isn't said again");
  assert.equal(s.cli(["reap"], { from: null }).out.trim(), line, "reap by hand says it every time");
  assert.deepEqual(reapFile(s).map((x) => x.result), ["kept"], "one row while the reason stays");
  writeFileSync(join(s.root, "gh.json"), JSON.stringify([{ number: 7, state: "OPEN" }]));
  assert.equal(s.cli(["reap"], { from: null }).out.trim(), `kept ${w.worktree}: `
    + "1 commit on no remote; no merged pull request proves fix/one's current HEAD is preserved");
});

test("worker #567: unpushed commits with the exact current HEAD merged: removed", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  git(w.worktree, "commit", "-q", "--allow-empty", "-m", "squashed upstream");
  writeFileSync(join(s.root, "gh.json"), JSON.stringify([
    { number: 5, state: "MERGED", headRefOid: git(w.worktree, "rev-parse", "HEAD").trim() },
    { number: 3, state: "CLOSED" },
  ]));
  s.finish(w.terminal);
  const r = s.cli(["reap"], { from: null });
  assert.equal(r.out.trim(), `removed ${w.worktree}: its workers ended`, r.err);
  assert.equal(existsSync(w.worktree), false);
});

test("worker #567: uncommitted changes keep it whatever gh says", (t) => {
  const s = scene(t);
  withOrigin(s);
  writeFileSync(join(s.root, "gh.json"), JSON.stringify([{ number: 5, state: "MERGED" }]));
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  writeFileSync(join(w.worktree, "notes.txt"), "half done\n");
  s.finish(w.terminal);
  assert.equal(s.cli(["reap"], { from: null }).out.trim(), `kept ${w.worktree}: uncommitted changes`);
  assert.equal(existsSync(join(w.worktree, "notes.txt")), true);
});

test("worker #567: a worktree only given to a worker (--worktree, a branch's existing one) is never removed", (t) => {
  const s = scene(t);
  withOrigin(s);
  const pre = join(s.root, "pre");
  git(s.project, "worktree", "add", "-q", "-b", "fix/pre", pre, "origin/main");
  const a = s.cli(["worker", "one", "--worktree", pre, "--json"]);
  assert.equal(a.code, 0, a.err);
  assert.equal(a.json().created, false);
  s.finish(a.json().terminal);
  const b = s.cli(["worker", "two", "--branch", "fix/pre", "--json"]);
  assert.equal(b.code, 0, b.err);
  assert.equal(b.json().created, false, "--branch found the existing worktree");
  s.finish(b.json().terminal);
  const r = s.cli(["reap"], { from: null });
  assert.equal(r.out.trim(), `kept ${pre}: not created by a worker (no start row); left alone`, r.err);
  assert.equal(existsSync(pre), true, "clean, pushed and ended, but not made by a worker call");
  assert.deepEqual(reapFile(s), []);
});

test("worker #567: a live terminal working in it, or a restart's live pane on it, keeps it; hc failing skips the sweep", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  s.finish(w.terminal);
  const st = s.hcState();
  st.terminals.find((x) => x.address === "t2").cwd = join(w.worktree, "sub");
  mkdirSync(join(w.worktree, "sub"));
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.deepEqual(s.cli(["reap", "--json"], { from: null }).json().waiting, 1);
  assert.equal(existsSync(w.worktree), true, "a shell in it");
  st.terminals.find((x) => x.address === "t2").cwd = s.project;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  // A restart's row: the same worktree, created false, a live terminal.
  appendFileSync(join(s.app, "automagik-herdr/workers.jsonl"), `${JSON.stringify(startRow({ kind: "worker", terminal: "t3", botId: ID.dev,
    project: s.project, worktree: w.worktree, created: false }))}\n`);
  assert.equal(s.cli(["reap", "--json"], { from: null }).json().waiting, 1);
  assert.equal(existsSync(w.worktree), true, "its restarted worker runs");
  s.finish("t3");
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), fail: ["ls"] }));
  const r = s.cli(["reap"], { from: null });
  assert.equal(r.out.trim(), "worktree cleanup skipped: hc ls --all failed");
  assert.equal(existsSync(w.worktree), true);
});

test("reapCandidates/workLeft #567: created rows only, newest first, every later terminal, the newest outcome; what keeps a tree", () => {
  const start = (terminal, worktree, created, at, kind = "worker") => ({ event: "start", kind, terminal, worktree, created, at, project: "/p", branch: "b" });
  const old = { event: "start", kind: "worker", terminal: "t7", worktree: "/w/old", created: true, at: "0", task: "fix/old" };
  const rows = [old, start("t1", "/w/given", false, "1"), start("t2", "/w/a", true, "2"), start("t3", "/w/a", false, "3"), { event: "session", terminal: "t2" },
    start("t4", "/w/b", true, "4"), start("t5", "/w/c", true, "5"), start("t6", "/w/c", true, "7")];
  const reaps = [{ worktree: "/w/b", result: "removed", at: "6" }, { worktree: "/w/c", result: "kept", why: "x", at: "6" },
    { worktree: "/w/a", result: "kept", why: "y", at: "8" }];
  assert.deepEqual(reapCandidates(rows, reaps), [
    { worktree: "/w/c", project: "/p", branch: "b", terminals: ["t6"], last: null },
    { worktree: "/w/a", project: "/p", branch: "b", terminals: ["t2", "t3"], last: { result: "kept", why: "y", at: "8" } },
    { worktree: "/w/old", project: null, branch: "fix/old", terminals: ["t7"], last: null },
  ], "/w/given never; /w/b done; /w/c made again after its kept row, so newest; a row before the task contract keeps its branch in task");
  const ok = { changes: 0, unpushed: 0, branch: "b", expected: "b", head: "a".repeat(40) };
  assert.equal(workLeft(ok), null);
  assert.equal(workLeft({ ...ok, changes: 2, prs: [{ state: "MERGED" }] }), "uncommitted changes");
  assert.equal(workLeft({ ...ok, unpushed: 2, prs: [
    { state: "MERGED", headRefOid: ok.head }, { state: "CLOSED" },
  ] }), null);
  assert.equal(workLeft({ ...ok, unpushed: 2, prs: [{ state: "MERGED" }, { state: "OPEN" }] }),
    "2 commits on no remote; no merged pull request proves b's current HEAD is preserved");
  assert.equal(workLeft({ ...ok, unpushed: 1, prs: [] }), "1 commit on no remote; b has no pull request");
  assert.equal(workLeft({ ...ok, unpushed: 1, prs: null }),
    "1 commit on no remote; gh couldn't prove b's current HEAD is merged");
  assert.equal(workLeft({ ...ok, branch: "other", prs: [{ state: "MERGED" }] }), "on other, not the worker's branch b");
  assert.equal(workLeft({ ...ok, expected: null }), "on b, and the workers ledger names no branch for it");
  assert.equal(workLeft({ ...ok, branch: null }), "HEAD is detached, not on the worker's branch b");
  assert.equal(workLeft({ ...ok, branch: null, unpushed: 3, prs: [{ state: "MERGED" }] }), "HEAD is detached with 3 commits on no remote");
});

test("worker #567 F1: a worktree removed while a call waits for its lock: --worktree is refused, --branch makes it again", async (t) => {
  const { worktreeLock } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  s.finish(w.terminal);
  const lock = worktreeLock(join(s.app, "automagik-herdr"), w.worktree);
  t.after(() => rmSync(lock, { force: true }));
  /** One call while the test holds W's lock: once it says it waits, W is removed (as a sweep would) and the lock let go. */
  const whileRemoved = async (args) => {
    writeFileSync(lock, `${process.pid} held-by-the-test`);
    const child = s.spawnCli(args, { env: fastNotice });
    let err = "";
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => {
      err += d;
      if (/waiting for the worker lock/.test(err) && existsSync(lock)) { git(s.project, "worktree", "remove", w.worktree); rmSync(lock, { force: true }); }
    });
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { code, err, out };
  };
  const given = await whileRemoved(["worker", "two", "--worktree", w.worktree]);
  assert.equal(given.code, 1, given.err + given.out);
  assert.match(given.err, new RegExp(`${reEsc(w.worktree)} is no longer a worktree of ${reEsc(s.project)}: it was removed while this call waited for its lock\\. `
    + "Not started; pass --branch fix/one to make it again\\."));
  assert.equal(existsSync(w.worktree), false, "never made again as a plain folder");
  assert.equal(s.runs().length, 1, "not started");
  git(s.project, "worktree", "add", "-q", w.worktree, "fix/one");
  const branch = await whileRemoved(["worker", "three", "--branch", "fix/one", "--json"]);
  assert.equal(branch.code, 0, branch.err);
  const out = JSON.parse(branch.out);
  assert.equal(out.created, true, "made again by the normal path");
  assert.equal(worktreesOf(s).includes(w.worktree), true, "a real worktree, listed by git");
  assert.equal(s.runs().length, 2);
});

test("worker #567 F2: a change landing between the check and the remove keeps the tree (no --force); a pane started there waits", (t) => {
  const s = scene(t);
  withOrigin(s);
  writeFileSync(join(s.root, "gh.json"), JSON.stringify([{ number: 5, state: "MERGED" }]));
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  git(w.worktree, "commit", "-q", "--allow-empty", "-m", "squashed upstream");
  writeFileSync(join(s.root, "gh.json"), JSON.stringify([
    { number: 5, state: "MERGED", headRefOid: git(w.worktree, "rev-parse", "HEAD").trim() },
  ]));
  s.finish(w.terminal);
  // gh is asked after git status: a file written then is in the tree when the remove runs.
  writeFileSync(join(s.root, "gh-hook.sh"), `echo late > "${join(w.worktree, "late.txt")}"\n`);
  const r = s.cli(["reap"], { from: null });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), `kept ${w.worktree}: uncommitted changes`);
  assert.equal(readFileSync(join(w.worktree, "late.txt"), "utf8"), "late\n", "the late file is still there");
  rmSync(join(w.worktree, "late.txt"));
  // Now a pane starts in it (no worktree lock) between the check and the remove.
  writeFileSync(join(s.root, "gh-hook.mjs"), `import { readFileSync, writeFileSync } from "node:fs";
const p = ${JSON.stringify(join(s.root, "hc.json"))};
const st = JSON.parse(readFileSync(p, "utf8"));
st.terminals.find((x) => x.address === "t2").cwd = ${JSON.stringify(w.worktree)};
writeFileSync(p, JSON.stringify(st));
`);
  writeFileSync(join(s.root, "gh-hook.sh"), `"${process.execPath}" "${join(s.root, "gh-hook.mjs")}"\n`);
  const live = s.cli(["reap", "--json"], { from: null });
  assert.equal(live.code, 0, live.err);
  assert.deepEqual(live.json(), { removed: [], gone: [], kept: [], failed: [], ended: [], unowned: [], branches: [],
    waiting: 1, more: 0 });
  assert.equal(existsSync(w.worktree), true);
});

test("worker #567 F6/F7: a worktree on another branch, or a detached HEAD with commits on no remote, is kept", (t) => {
  const s = scene(t);
  withOrigin(s);
  writeFileSync(join(s.root, "gh.json"), JSON.stringify([{ number: 5, state: "MERGED" }]));
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  s.finish(w.terminal);
  git(w.worktree, "checkout", "-q", "-b", "other");
  assert.equal(s.cli(["reap"], { from: null }).out.trim(),
    `kept ${w.worktree}: on other, not the worker's branch fix/one\nremoved branch fix/one: merged into main`);
  git(w.worktree, "checkout", "-q", "--detach");
  git(w.worktree, "commit", "-q", "--allow-empty", "-m", "on no branch");
  assert.equal(s.cli(["reap"], { from: null }).out.trim(), `kept ${w.worktree}: HEAD is detached with 1 commit on no remote`, "whatever gh says");
  assert.equal(existsSync(w.worktree), true);
});

test("worker #567 F4: a worker call's sweep skips a kept worktree whose reason is a day old; reap still checks it", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  git(w.worktree, "commit", "-q", "--allow-empty", "-m", "work");
  s.finish(w.terminal);
  assert.match(s.cli(["reap"], { from: null }).out, /^kept /);
  const file = join(s.app, "automagik-herdr/worker-reap.jsonl");
  const row = JSON.parse(readFileSync(file, "utf8").trim());
  writeFileSync(file, `${JSON.stringify({ ...row, at: new Date(Date.now() - 25 * 3600_000).toISOString() })}\n`);
  // Its created row ages with it: a kept row counts only from the worktree's newest created row on.
  const ledgerFile = join(s.app, "automagik-herdr/workers.jsonl");
  writeFileSync(ledgerFile, readFileSync(ledgerFile, "utf8").split("\n").filter(Boolean)
    .map((l) => { const r = JSON.parse(l); return JSON.stringify(r.terminal === w.terminal ? { ...r, at: new Date(Date.now() - 26 * 3600_000).toISOString() } : r); })
    .join("\n") + "\n");
  const asked = () => readFileSync(join(s.root, "gh.log"), "utf8").split("\n").filter(Boolean).length;
  // Its pull requests were asked for a moment ago (#899): what is counted here is the cleanup's own look.
  writeFileSync(prChecksPath(s.app), prChecksText(new Map([[prBranchKey({ project: s.project, branch: "fix/one" }), Date.now()]]), [{ project: s.project, branch: "fix/one" }]));
  const before = asked();
  const next = s.cli(["worker", "two", "--branch", "fix/two", "--json"]);
  assert.equal(next.code, 0, next.err);
  assert.equal(asked(), before, "not looked at by the worker call");
  assert.match(s.cli(["reap"], { from: null }).out.trim(), new RegExp(`^kept ${reEsc(w.worktree)}: 1 commit on no remote`));
  assert.equal(asked(), before + 1, "reap looks at it");
});

// ---- #899: how a terminal ended on its end row, and the pull requests' `pr` rows ----

/** usagemeter's end_word (hc.rs): the only `hc_reason` and signal names it reads. */
const METER_END_WORD = /^[A-Za-z0-9_-]{1,32}$/;
const T0 = "1970-01-01T00:00:00.000Z";

test("endRow #899: hc's reason, exit code and signal are copied; a row hc said nothing for keeps its shape", () => {
  const key = { kind: "worker", terminal: "t5", core: "core-1", createdMs: 9, reason: "finished", at: 0 };
  const legacy = { event: "end", kind: "worker", terminal: "t5", core: "core-1", created_ms: 9, reason: "finished", at: T0 };
  assert.deepEqual(endRow(key), legacy);
  assert.deepEqual(Object.keys(endRow(key)), ["event", "kind", "terminal", "core", "created_ms", "reason", "at"], "no new key, and none as null");
  assert.deepEqual(endRow({ ...key, hcReason: null, exitCode: null, signal: null }), legacy, "hc's nulls are left out");
  assert.deepEqual(endRow({ ...key, hcReason: "exited", exitCode: 3, signal: null }), { ...legacy, hc_reason: "exited", exit_code: 3, at: T0 });
  assert.deepEqual(Object.keys(endRow({ ...key, hcReason: "exited", exitCode: 0, signal: 15 })),
    ["event", "kind", "terminal", "core", "created_ms", "reason", "hc_reason", "exit_code", "signal", "at"]);
  assert.deepEqual(endRow({ ...key, hcReason: "exited", exitCode: 0 }).exit_code, 0, "a clean exit is said too");
  assert.deepEqual(endRow({ ...key, hcReason: "killed", signal: 9 }), { ...legacy, hc_reason: "killed", signal: 9, at: T0 });
  assert.deepEqual(endRow({ ...key, hcReason: "killed", signal: "SIGKILL" }).signal, "SIGKILL");
  assert.deepEqual(endRow({ ...key, hcReason: "stopped_by_restart" }), { ...legacy, hc_reason: "stopped_by_restart", at: T0 });
  // What usagemeter can't read is left out, never cut: a status that isn't an integer, a signal that isn't a number or a word.
  for (const exitCode of [1.5, "1", NaN, 2 ** 60, {}]) assert.equal("exit_code" in endRow({ ...key, hcReason: "exited", exitCode }), false, String(exitCode));
  for (const signal of ["", "two words", "x".repeat(33), 1.5, {}, true]) assert.equal("signal" in endRow({ ...key, hcReason: "exited", signal }), false, String(signal));
});

test("endRow #899 (PR 1027 F5): never an exit code or a signal without an hc_reason usagemeter reads", () => {
  // usagemeter counts an end row with a status or a signal and no reason as a failed run
  // (outcomes.rs end_of): a kill or a restart must never reach it that way.
  const key = { kind: "worker", terminal: "t5", core: "core-1", createdMs: 9, reason: "finished", at: 0 };
  const noReason = [undefined, null, "", 7, {}, ["exited"], "two words", "exited\n", "x".repeat(33), "saída"];
  for (const hcReason of noReason) {
    for (const how of [{ exitCode: 1 }, { signal: 9 }, { signal: "SIGTERM" }, { exitCode: 137, signal: 9 }]) {
      const row = endRow({ ...key, hcReason, ...how });
      assert.deepEqual(Object.keys(row), ["event", "kind", "terminal", "core", "created_ms", "reason", "at"], `${JSON.stringify(hcReason)} ${JSON.stringify(how)}`);
    }
  }
  // And every row that does hold one names a reason usagemeter reads.
  for (const hcReason of [...noReason, "exited", "killed", "stopped_by_restart", "a-b_c9"]) {
    const row = endRow({ ...key, hcReason, exitCode: 1, signal: 9 });
    if ("exit_code" in row || "signal" in row) assert.match(row.hc_reason, METER_END_WORD);
  }
  assert.deepEqual(endRow({ ...key, hcReason: "a-b_c9", exitCode: 1 }).hc_reason, "a-b_c9");
});

test("finishedEnds #899: the sweep's end row copies how hc says the terminal ended", () => {
  const start = (terminal, createdMs) => startRow({ kind: "worker", terminal, botId: ID.dev, worktree: `/w/${terminal}`, created: true, core: "core-1", createdMs, at: 1000 });
  const rows = [start("t1", 10), start("t2", 20), start("t3", 30), start("t4", 40)];
  const gets = new Map([
    ["t1", { created_ms: 10, finished_ms: 15, reason: "exited", exit_code: 2, signal: null }],
    ["t2", { created_ms: 20, finished_ms: 25, reason: "killed", exit_code: null, signal: 9 }],
    ["t3", { created_ms: 30, finished_ms: 35 }],
    // hc gave a status and no reason: the row says only that it ended.
    ["t4", { created_ms: 40, finished_ms: 45, exit_code: 1, signal: 15 }],
  ]);
  const base = (terminal, created_ms, at) => ({ event: "end", kind: "worker", terminal, core: "core-1", created_ms, reason: "finished", at });
  assert.deepEqual(finishedEnds(rows, gets, "core-1"), [
    { ...base("t1", 10), hc_reason: "exited", exit_code: 2, at: "1970-01-01T00:00:00.015Z" },
    { ...base("t2", 20), hc_reason: "killed", signal: 9, at: "1970-01-01T00:00:00.025Z" },
    base("t3", 30, "1970-01-01T00:00:00.035Z"),
    base("t4", 40, "1970-01-01T00:00:00.045Z"),
  ]);
});

const PR = { project: "/p", branch: "fix/one", pr: 7, state: "OPEN", at: 0 };

test("prRow #899: gh's state in lower case, its times as the ledger writes them, in usagemeter's key order", () => {
  const row = prRow({ ...PR, task: "gh-899", firstCommitAt: "2026-01-02T03:04:05+01:00", openedAt: "2026-01-02T04:00:00Z", mergedAt: null, closedAt: null, core: "core-1" });
  assert.deepEqual(row, { event: "pr", project: "/p", branch: "fix/one", task: "gh-899", pr: 7, state: "open", first_commit_at: "2026-01-02T02:04:05.000Z",
    opened_at: "2026-01-02T04:00:00.000Z", merged_at: null, closed_at: null, core: "core-1", at: T0 });
  assert.deepEqual(Object.keys(row), ["event", "project", "branch", "task", "pr", "state", "first_commit_at", "opened_at", "merged_at", "closed_at", "core", "at"]);
  assert.deepEqual(Object.keys(prRow(PR)), ["event", "project", "branch", "pr", "state", "first_commit_at", "opened_at", "merged_at", "closed_at", "at"], "no task, no core: left out");
  assert.deepEqual(PR_STATES, ["open", "merged", "closed"]);
  assert.deepEqual(["OPEN", "MERGED", "CLOSED", "open", "merged", "closed"].map((state) => prRow({ ...PR, state, mergedAt: "2026-01-03T00:00:00Z" })?.state),
    ["open", "merged", "closed", "open", "merged", "closed"]);
  // A merged row says when; a time that is missing or can't be read is null, never a guess.
  assert.equal(prRow({ ...PR, state: "MERGED" }), null);
  assert.equal(prRow({ ...PR, state: "MERGED", mergedAt: "soon" }), null);
  assert.equal(prRow({ ...PR, state: "MERGED", mergedAt: "2026-01-03T00:00:00Z" }).merged_at, "2026-01-03T00:00:00.000Z");
  assert.deepEqual([undefined, null, "", "soon", {}, NaN, "1999-12-31T23:59:59Z", "2100-01-01T00:00:00Z"].map(prTime), Array(8).fill(null));
  assert.deepEqual([prTime("2000-01-01T00:00:00Z"), prTime(Date.UTC(2026, 0, 2)), prTime(new Date(Date.UTC(2026, 0, 2)))],
    ["2000-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z"]);
  assert.equal(prRow({ ...PR, openedAt: "soon", closedAt: "1999-01-01T00:00:00Z" }).opened_at, null);
});

test("prRow #899: a row usagemeter would refuse is not written; a task it wouldn't keep is left out", () => {
  for (const bad of [{ project: "" }, { project: null }, { project: "/p\n" }, { project: `/${"p".repeat(1024)}` }, { branch: "" }, { branch: 7 }, { branch: "a\u0085b" },
    { branch: "b".repeat(256) }, { branch: "é".repeat(128) }, { pr: 0 }, { pr: -1 }, { pr: 1.5 }, { pr: "7" }, { pr: null }, { state: "DRAFT" }, { state: "" }, { state: null }]) {
    assert.equal(prRow({ ...PR, ...bad }), null, JSON.stringify(bad));
  }
  assert.equal(prRow({ ...PR, project: `/${"p".repeat(1023)}`, branch: "é".repeat(127) }).branch.length, 127, "its bounds are in bytes");
  for (const task of ["gh-899", "fix/x", "t".repeat(64)]) assert.equal(prRow({ ...PR, task }).task, task);
  for (const task of [undefined, null, "", 7, "t".repeat(65), "a:b", "a;b", "a\nb", "\u{1F600}".repeat(25)]) assert.equal("task" in prRow({ ...PR, task }), false, String(task));
});

test("prRow and prRowsFor #899: nothing of a pull request but its number, state and times is kept", () => {
  const secret = { title: "TITLE-MARK", author: { login: "AUTHOR-MARK" }, body: "BODY-MARK", url: "https://example.invalid/URL-MARK", headRefOid: "SHA-MARK", headRefName: "HEAD-MARK",
    baseRefName: "BASE-MARK" };
  const keys = ["event", "project", "branch", "pr", "state", "first_commit_at", "opened_at", "merged_at", "closed_at", "at"];
  assert.deepEqual(Object.keys(prRow({ ...PR, ...secret })), keys);
  const [row] = prRowsFor({ project: "/p", branch: "fix/one", list: [{ number: 7, state: "OPEN", createdAt: "2026-01-02T04:00:00Z", ...secret }], rows: [], at: 0 });
  assert.deepEqual(Object.keys(row), keys);
  assert.doesNotMatch(JSON.stringify(row), /MARK/);
});

test("prRowsFor #899: a row for a pull request that is new or changed, none when nothing did", () => {
  const open = { number: 7, state: "OPEN", createdAt: "2026-01-02T04:00:00Z", mergedAt: null, closedAt: null, firstCommitAt: "2026-01-02T03:00:00Z" };
  const ask = (list, rows, extra = {}) => prRowsFor({ project: "/p", branch: "fix/one", task: "gh-899", list, rows, core: "core-1", at: 0, ...extra });
  const first = ask([open], []);
  assert.deepEqual(first, [{ event: "pr", project: "/p", branch: "fix/one", task: "gh-899", pr: 7, state: "open", first_commit_at: "2026-01-02T03:00:00.000Z",
    opened_at: "2026-01-02T04:00:00.000Z", merged_at: null, closed_at: null, core: "core-1", at: T0 }]);
  assert.deepEqual(ask([open], first), [], "seen again as it was");
  assert.deepEqual(ask([open, open], []).length, 1, "listed twice: one row");
  // The same number on another branch or in another project is another pull request.
  assert.equal(ask([open], [{ ...first[0], branch: "fix/two" }, { ...first[0], project: "/q" }]).length, 1);
  const merged = { ...open, state: "MERGED", mergedAt: "2026-01-03T00:00:00Z", closedAt: "2026-01-03T00:00:00Z" };
  const second = ask([merged], first);
  assert.deepEqual(second.map((r) => [r.pr, r.state, r.merged_at, r.closed_at]), [[7, "merged", "2026-01-03T00:00:00.000Z", "2026-01-03T00:00:00.000Z"]]);
  assert.deepEqual(ask([merged], [...first, ...second]), [], "the newest row is the one compared");
  assert.equal(ask([open], [...first, ...second]).length, 1, "reopened: a change again");
  // A time alone changing is a change; the same time written another way is not.
  assert.equal(ask([{ ...open, createdAt: "2026-01-02T04:00:01Z" }], first).length, 1);
  assert.deepEqual(ask([open], [{ ...first[0], opened_at: "2026-01-02T05:00:00+01:00" }]), []);
  // A merged pull request gh gives no merge time for is not written, and is asked for again later.
  assert.deepEqual(ask([{ ...merged, mergedAt: null }], first), []);
  assert.deepEqual(ask([null, 7, { number: "7", state: "OPEN" }, { number: 8, state: "DRAFT" }], []), []);
  assert.deepEqual(ask(null, []), []);
  // Several pull requests of one branch: each its own row.
  assert.deepEqual(ask([open, { ...merged, number: 3 }], first).map((r) => r.pr), [3]);
});

test("prRowsFor #899: the first commit is git's while git can tell, then the one a row recorded", () => {
  const open = { number: 7, state: "OPEN", createdAt: "2026-01-02T04:00:00Z" };
  const ask = (list, rows) => prRowsFor({ project: "/p", branch: "fix/one", list, rows, at: 0 });
  const seen = ask([{ ...open, firstCommitAt: "2026-01-02T03:00:00Z" }], []);
  assert.equal(seen[0].first_commit_at, "2026-01-02T03:00:00.000Z");
  // The branch is gone (git says nothing): no change, so no row; and a later change keeps the recorded time.
  assert.deepEqual(ask([{ ...open, firstCommitAt: null }], seen), []);
  const merged = ask([{ ...open, state: "MERGED", mergedAt: "2026-01-03T00:00:00Z", firstCommitAt: null }], seen);
  assert.deepEqual(merged.map((r) => [r.state, r.first_commit_at]), [["merged", "2026-01-02T03:00:00.000Z"]]);
  // Never recorded and git can't tell: null, which usagemeter counts as no first commit.
  assert.equal(ask([open], [])[0].first_commit_at, null);
  // git's reading wins over a recorded one (an amended first commit), as a change.
  assert.deepEqual(ask([{ ...open, firstCommitAt: "2026-01-02T02:00:00Z" }], seen).map((r) => r.first_commit_at), ["2026-01-02T02:00:00.000Z"]);
  // A first commit after the pull request opened is another pull request's (the branch name used again): not this one's.
  assert.equal(ask([{ ...open, firstCommitAt: "2026-01-02T04:00:01Z" }], [])[0].first_commit_at, null);
  assert.deepEqual(ask([{ ...open, firstCommitAt: "2026-01-02T04:00:01Z" }], seen), [], "the recorded one stays");
  assert.equal(ask([{ ...open, firstCommitAt: "2026-01-02T04:00:00Z" }], [])[0].first_commit_at, "2026-01-02T04:00:00.000Z", "the same second is fine");
  assert.equal(ask([{ number: 7, state: "OPEN", firstCommitAt: "2026-01-02T03:00:00Z" }], [])[0].first_commit_at, "2026-01-02T03:00:00.000Z", "no opening time to hold it against");
});

test("prBranches #899: which worker branches a sweep still asks gh about", () => {
  const now = Date.UTC(2026, 5, 1);
  const iso = (ago) => new Date(now - ago).toISOString();
  const HOUR = 3600_000, DAY = 24 * HOUR;
  const start = (branch, ago, extra = {}) => startRow({ kind: "worker", terminal: "t9", botId: ID.dev, project: "/p", branch, worktree: `/w/${branch}`, at: now - ago, ...extra });
  const pr = (branch, n, state, ago) => ({ event: "pr", project: "/p", branch, pr: n, state, at: iso(ago) });
  const rows = [
    start("no-pr", 2 * HOUR, { task: "gh-1", base: "aaaaaaa", created: true }),
    start("no-pr", HOUR, { task: "gh-2", base: "bbbbbbb" }), // a restart's row: the newest task, not its base
    start("open", 5 * DAY), pr("open", 7, "open", 4 * DAY),
    start("done", 5 * DAY), pr("done", 8, "open", 4 * DAY), pr("done", 8, "merged", 3 * DAY),
    start("again", 5 * DAY), pr("again", 9, "closed", 3 * DAY), start("again", 2 * DAY),
    start("two", 5 * DAY), pr("two", 10, "merged", 3 * DAY), pr("two", 11, "open", 3 * DAY),
    start("old", 31 * DAY),
    start("old-open", 40 * DAY), pr("old-open", 12, "open", 31 * DAY),
    startRow({ kind: "seat", terminal: "t1", botId: ID.cap, project: "/p", branch: "seat", at: now }),
    startRow({ kind: "worker", terminal: "t2", botId: ID.dev, branch: "no-project", at: now }),
    { event: "start", kind: "worker", terminal: "t3", project: "/p", task: "fix/before-contract", base: "ccccccc", at: iso(HOUR) },
    pr("stray", 13, "open", 0), // a pr row no worker start names
  ];
  const all = prBranches(rows, now);
  const by = Object.fromEntries(all.map((w) => [w.branch, w]));
  assert.deepEqual(Object.keys(by).sort(), ["again", "done", "fix/before-contract", "no-pr", "old", "old-open", "open", "two"]);
  assert.deepEqual(Object.fromEntries(all.map((w) => [w.branch, w.followed])),
    { "no-pr": true, "fix/before-contract": true, again: true, open: true, two: true, done: false, old: false, "old-open": false });
  assert.deepEqual(by["no-pr"], { project: "/p", branch: "no-pr", task: "gh-2", base: "aaaaaaa", started: now - HOUR, last: now - HOUR, open: false, recorded: false, followed: true });
  assert.deepEqual([by.open.open, by.open.recorded, by.open.last], [true, true, now - 4 * DAY]);
  assert.deepEqual([by.done.open, by.done.recorded], [false, true], "its newest row is the one read");
  assert.deepEqual([by.again.open, by.again.recorded, by.again.last], [false, true, now - 2 * DAY], "a worker started on it after its pull request closed");
  assert.deepEqual([by.two.open, by.two.recorded], [true, true]);
  assert.deepEqual([by["fix/before-contract"].task, by["fix/before-contract"].base], [null, "ccccccc"], "a row from before the task contract holds its branch in task");
  assert.deepEqual(all.map((w) => w.last), [...all.map((w) => w.last)].sort((a, b) => b - a), "most recently active first");
  assert.deepEqual(prWatch(rows, now).map((w) => w.branch).sort(), ["again", "fix/before-contract", "no-pr", "open", "two"]);
  assert.equal(PR_WATCH_MS, 30 * DAY);
});

test("prAskDue #899: likely news is asked for often while fresh, a branch never pushed rarely and not for long", () => {
  const now = Date.UTC(2026, 5, 1);
  const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  const w = (ago, extra = {}) => ({ project: "/p", branch: "b", started: now - ago, last: now - ago, open: false, recorded: false, ...extra });
  assert.deepEqual([PR_ASK_MIN_MS, PR_ASK_MAX_MS, PR_QUIET_FIRST_MS, PR_QUIET_EVERY_MS, PR_QUIET_WATCH_MS], [10 * MIN, 6 * HOUR, HOUR, DAY, 3 * DAY]);
  // Likely: an open pull request, or a pushed branch with none recorded yet.
  assert.equal(prLikely(w(0, { open: true, recorded: true }), false), true);
  assert.equal(prLikely(w(0), true), true);
  assert.equal(prLikely(w(0), false), false);
  assert.equal(prLikely(w(0, { recorded: true }), true), false, "its pull requests all ended: pushed says nothing new");
  const due = (x, opts) => prAskDue(x, { now, ...opts }) - now;
  // Just pushed: first asked 10 min after its last activity, then a quarter of its idle time after each ask.
  assert.equal(due(w(0), { pushed: true }), 10 * MIN);
  assert.equal(due(w(20 * MIN), { pushed: true }), -10 * MIN, "due since");
  assert.equal(due(w(20 * MIN), { pushed: true, checked: now - MIN }), 9 * MIN);
  assert.equal(due(w(4 * HOUR), { pushed: true, checked: now - MIN }), HOUR - MIN);
  assert.equal(due(w(10 * DAY, { open: true, recorded: true }), { checked: now - MIN }), 6 * HOUR - MIN, "at most 6 h apart");
  assert.equal(due(w(10 * MIN, { open: true, recorded: true }), { checked: now - HOUR }), 0, "activity since the last ask: counted from the activity");
  assert.equal(due(w(HOUR), { pushed: true, checked: now + DAY }), 15 * MIN, "a time ahead of the clock counts as now");
  // Not pushed: an hour after its last worker start, then daily, for three days.
  assert.equal(due(w(0)), HOUR);
  assert.equal(due(w(2 * HOUR)), -HOUR);
  assert.equal(due(w(2 * HOUR), { checked: now - MIN }), DAY - MIN);
  assert.equal(due(w(2 * HOUR), { checked: now - 3 * HOUR }), -HOUR, "asked before its last worker start: as never");
  assert.equal(prAskDue(w(3 * DAY + 1), { now }), Infinity);
  assert.equal(prAskDue(w(3 * DAY + 1), { now, pushed: true }) < Infinity, true, "a pushed one is followed on");
  // A worker started again after its pull requests ended: the rare schedule, whatever git shows.
  assert.equal(due(w(2 * HOUR, { recorded: true }), { pushed: true }), -HOUR);
});

test("readPrChecks and prChecksText #899: when each followed branch was asked, and nothing of a branch no longer followed", () => {
  const a = { project: "/p", branch: "fix/a" }, b = { project: "/p", branch: "fix/b" }, c = { project: "/q", branch: "fix/a" };
  const checked = new Map([[prBranchKey(a), 5], [prBranchKey(b), 6], [prBranchKey(c), 7]]);
  const text = prChecksText(checked, [a, c, { project: "/p", branch: "never-asked" }]);
  assert.deepEqual(JSON.parse(text), { v: 1, checked: [{ project: "/p", branch: "fix/a", at: 5 }, { project: "/q", branch: "fix/a", at: 7 }] });
  assert.deepEqual([...readPrChecks(text)], [[prBranchKey(a), 5], [prBranchKey(c), 7]]);
  for (const bad of [null, "", "{", "[]", '{"v":2,"checked":[]}', '{"v":1,"checked":{}}', '{"v":1,"checked":[null,{"project":"/p"},{"project":"/p","branch":"b","at":"5"}]}']) {
    assert.deepEqual([...readPrChecks(bad)], [], String(bad));
  }
});

/** The scene's ledger rows of one event. */
const rowsOf = (s, event) => s.ledger().filter((r) => r.event === event);
const ghAsked = (s) => (existsSync(join(s.root, "gh.log")) ? readFileSync(join(s.root, "gh.log"), "utf8").split("\n").filter(Boolean) : []);
const ghAnswer = (s, list) => writeFileSync(join(s.root, "gh.json"), JSON.stringify(list));
/** What gh says of a pull request, with the fields no row may keep. */
const ghPr = (number, state, extra = {}) => ({ number, state, createdAt: "2026-01-02T04:00:00Z", mergedAt: null, closedAt: null, baseRefName: "main",
  title: "TITLE-MARK", author: { login: "AUTHOR-MARK" }, url: "https://example.invalid/URL-MARK", ...extra });
/** A commit in `cwd` whose author date is `date`. */
const commitAt = (cwd, date, message = "work") => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message],
  { cwd, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });

test("worker #899: the sweep's end row says how hc saw the terminal end; a status with no reason is left out", (t) => {
  const s = scene(t);
  withOrigin(s);
  const one = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  const two = s.cli(["worker", "two", "--branch", "fix/two", "--json"]).json();
  const st = s.hcState();
  const ended = Date.now() - 16 * 60_000;
  Object.assign(st.terminals.find((x) => x.address === one.terminal), { state: "finished", finished_ms: ended, reason: "exited", exit_code: 3, signal: null });
  Object.assign(st.terminals.find((x) => x.address === two.terminal), { state: "finished", finished_ms: ended, exit_code: 1, signal: 9 });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["reap"], { from: null });
  assert.equal(r.code, 0, r.err);
  const ends = Object.fromEntries(rowsOf(s, "end").map((row) => [row.terminal, row]));
  const key = (w) => ({ event: "end", kind: "worker", terminal: w.terminal, core: "fakecore0000", created_ms: s.ledger().find((x) => x.event === "start" && x.terminal === w.terminal).created_ms,
    reason: "finished" });
  assert.deepEqual(ends[one.terminal], { ...key(one), hc_reason: "exited", exit_code: 3, at: new Date(ended).toISOString() });
  assert.deepEqual(ends[two.terminal], { ...key(two), at: new Date(ended).toISOString() }, "no reason from hc: neither its status nor its signal");
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.equal(rowsOf(s, "end").length, 2, "once each");
});

test("worker #899: a pushed worker branch's pull request gets a pr row; only a change adds another; an ended one is asked for no more", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--task", "gh-899", "--branch", "fix/gh-899-one", "--json"]);
  assert.equal(w.code, 0, w.err);
  const { worktree, terminal } = w.json();
  commitAt(worktree, "2026-01-02T03:04:05Z");
  commitAt(worktree, "2026-01-02T03:30:00Z", "more");
  assert.deepEqual(ghAsked(s), [], "a worker call asks nothing of the branch it just started");
  git(worktree, "push", "-q", "origin", "fix/gh-899-one");
  // Pushed, no pull request yet: reap asks, and gh lists none.
  ghAnswer(s, []);
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.deepEqual(ghAsked(s), ["pr list --head fix/gh-899-one --state all --json number,state,createdAt,mergedAt,closedAt,baseRefName --limit 20"]);
  assert.deepEqual(rowsOf(s, "pr"), []);
  ghAnswer(s, [ghPr(7, "OPEN")]);
  const opened = s.cli(["reap"], { from: null });
  assert.equal(opened.code, 0, opened.err);
  assert.equal(opened.out.trim(), "No finished worker's worktree to remove.", "the pull request rows are said nowhere");
  assert.equal(opened.err, "");
  const [row, ...more] = rowsOf(s, "pr");
  assert.deepEqual(more, []);
  assert.match(row.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(row, { event: "pr", project: s.project, branch: "fix/gh-899-one", task: "gh-899", pr: 7, state: "open", first_commit_at: "2026-01-02T03:04:05.000Z",
    opened_at: "2026-01-02T04:00:00.000Z", merged_at: null, closed_at: null, core: "fakecore0000", at: row.at });
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.equal(ghAsked(s).length, 3, "an open pull request is asked for again");
  assert.equal(rowsOf(s, "pr").length, 1, "and nothing changed: no row");
  // It merges; its worker ends, and its worktree goes. Then the branch is deleted: git can no longer tell its first commit.
  s.finish(terminal);
  assert.match(s.cli(["reap"], { from: null }).out, /^removed /);
  git(s.project, "branch", "-q", "-D", "fix/gh-899-one");
  ghAnswer(s, [ghPr(7, "MERGED", { mergedAt: "2026-01-03T05:00:00Z", closedAt: "2026-01-03T05:00:00Z" })]);
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.deepEqual(rowsOf(s, "pr").map((x) => [x.pr, x.state, x.first_commit_at, x.opened_at, x.merged_at, x.closed_at]), [
    [7, "open", "2026-01-02T03:04:05.000Z", "2026-01-02T04:00:00.000Z", null, null],
    [7, "merged", "2026-01-02T03:04:05.000Z", "2026-01-02T04:00:00.000Z", "2026-01-03T05:00:00.000Z", "2026-01-03T05:00:00.000Z"],
  ]);
  const asked = ghAsked(s).length;
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.equal(ghAsked(s).length, asked, "merged, and no worker on it since: done with");
  // Nothing of the pull request but its number, state and times, in the ledger or in what was printed.
  assert.doesNotMatch(readFileSync(join(s.app, "automagik-herdr/workers.jsonl"), "utf8"), /MARK/);
  // When each branch was last asked: the owner's file.
  const checks = prChecksPath(s.app);
  assert.equal(statSync(checks).mode & 0o777, 0o600);
  const file = JSON.parse(readFileSync(checks, "utf8"));
  assert.deepEqual([file.v, file.checked.map((c) => [c.project, c.branch, Number.isSafeInteger(c.at)])], [1, [[s.project, "fix/gh-899-one", true]]]);
});

test("worker #899: the first commit is the worker's own after a rebase on the branch its pull request targets", (t) => {
  const s = scene(t);
  withOrigin(s);
  const { worktree } = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  commitAt(worktree, "2026-01-02T03:04:05Z");
  // main moves on (an older commit, landed after the worktree was made), and the worker rebases on it.
  commitAt(s.project, "2026-01-01T00:00:00Z", "someone else's");
  git(s.project, "push", "-q", "origin", "main");
  git(worktree, "rebase", "-q", "origin/main");
  git(worktree, "push", "-q", "origin", "fix/one");
  ghAnswer(s, [ghPr(7, "OPEN")]);
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.deepEqual(rowsOf(s, "pr").map((x) => x.first_commit_at), ["2026-01-02T03:04:05.000Z"], "not the commit main gained");
});

test("worker #899: what gh told the cleanup is used for the pr rows, with no second call", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  commitAt(w.worktree, "2026-01-02T03:04:05Z", "squashed upstream");
  ghAnswer(s, [ghPr(5, "MERGED", { mergedAt: "2026-01-03T05:00:00Z",
    closedAt: "2026-01-03T05:00:00Z", headRefOid: git(w.worktree, "rev-parse", "HEAD").trim() }),
  ghPr(3, "CLOSED", { createdAt: "2026-01-01T00:00:00Z", closedAt: "2026-01-01T01:00:00Z" })]);
  s.finish(w.terminal);
  const r = s.cli(["reap"], { from: null });
  assert.equal(r.out.trim(), `removed ${w.worktree}: its workers ended`, r.err);
  assert.equal(ghAsked(s).length, 1, "asked once, by the cleanup's check of the commits on no remote");
  // Pull request 3 opened before the branch's first commit here: that commit isn't its own.
  assert.deepEqual(rowsOf(s, "pr").map((x) => [x.pr, x.state, x.first_commit_at, x.merged_at, x.closed_at]), [
    [5, "merged", "2026-01-02T03:04:05.000Z", "2026-01-03T05:00:00.000Z", "2026-01-03T05:00:00.000Z"],
    [3, "closed", null, null, "2026-01-01T01:00:00.000Z"],
  ]);
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.equal(ghAsked(s).length, 1, "both ended: not asked again");
  assert.equal(rowsOf(s, "pr").length, 2);
});

test("worker #899: a worker call asks gh for three branches at most, the next call for the next ones, and none before it is due", (t) => {
  const s = scene(t);
  withOrigin(s);
  // Five worker branches pushed two hours ago, none with a pull request; and one never pushed, started just now.
  const names = [1, 2, 3, 4, 5].map((n) => `fix/b${n}`);
  for (const name of names) git(s.project, "push", "-q", "origin", `main:refs/heads/${name}`);
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(join(s.app, "automagik-herdr/workers.jsonl"), names.map((branch, i) => `${JSON.stringify(startRow({ kind: "worker", terminal: `t${50 + i}`, botId: ID.dev,
    project: s.project, branch, worktree: join(s.root, "gone", String(i)), at: Date.now() - 2 * 3600_000 - i * 1000 }))}\n`).join(""), { mode: 0o600 });
  ghAnswer(s, []);
  const heads = () => ghAsked(s).map((l) => l.split(" ")[3]);
  assert.equal(s.cli(["worker", "one", "--branch", "fix/one", "--json"]).code, 0);
  assert.deepEqual(heads(), ["fix/b5", "fix/b4", "fix/b3"], "the cap, the longest due first");
  assert.equal(s.cli(["worker", "two", "--branch", "fix/two", "--json"]).code, 0);
  assert.deepEqual(heads().slice(3), ["fix/b2", "fix/b1"], "the rest; the first three were asked a moment ago");
  assert.equal(s.cli(["worker", "three", "--branch", "fix/three", "--json"]).code, 0);
  assert.equal(heads().length, 5, "none is due, and a branch never pushed isn't asked about in its first hour");
  assert.deepEqual(JSON.parse(readFileSync(prChecksPath(s.app), "utf8")).checked.map((c) => c.branch).sort(), names);
  // reap asks for every pushed branch now, due or not; still not for the ones never pushed.
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.deepEqual(heads().slice(5).sort(), names);
  assert.deepEqual(rowsOf(s, "pr"), []);
});

test("worker #899: a branch never pushed is asked about an hour after its worker started; gh failing writes nothing and isn't run again at once", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.deepEqual(ghAsked(s), [], "not pushed, started just now");
  const ledgerFile = join(s.app, "automagik-herdr/workers.jsonl");
  const aged = (ms) => writeFileSync(ledgerFile, s.ledger().map((r) => `${JSON.stringify(r.terminal === w.terminal ? { ...r, at: new Date(Date.now() - ms).toISOString() } : r)}\n`).join(""));
  aged(61 * 60_000);
  // No gh.json: the fake gh fails.
  const failed = s.cli(["reap"], { from: null });
  assert.equal(failed.code, 0, failed.err);
  assert.equal(failed.err, "");
  assert.equal(ghAsked(s).length, 1);
  assert.deepEqual(rowsOf(s, "pr"), []);
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.equal(ghAsked(s).length, 1, "asked a moment ago: next in a day");
  aged(4 * 24 * 3600_000);
  rmSync(prChecksPath(s.app));
  assert.equal(s.cli(["reap"], { from: null }).code, 0);
  assert.equal(ghAsked(s).length, 1, "three days on with no push: no longer asked about");
});

test("worker #899: a pr row that can't be written is said as what it is", (t) => {
  const s = scene(t);
  withOrigin(s);
  const w = s.cli(["worker", "one", "--branch", "fix/one", "--json"]).json();
  git(w.worktree, "push", "-q", "origin", "fix/one");
  ghAnswer(s, [ghPr(7, "OPEN")]);
  const ledgerFile = join(s.app, "automagik-herdr/workers.jsonl");
  // The ledger can be read and not appended to (a file given away): the row is lost, and the line says which.
  chmodSync(ledgerFile, 0o400);
  let r;
  try { r = s.cli(["reap"], { from: null }); } finally { chmodSync(ledgerFile, 0o600); }
  assert.equal(r.code, 0, r.err);
  if (process.getuid?.() === 0) return; // root appends anyway
  assert.match(r.out, /^fix\/one's pull request 7 isn't in automagik-herdr\/workers\.jsonl, so usagemeter won't see it: /m);
  assert.doesNotMatch(r.out, /undefined/);
});

// Refs #631: the real PATH guard plus a fake hc that forwards worker operations to the fixture proxy.
async function proxyWorkerCli(t, { file } = {}) {
  const s = scene(t, file ? { file } : {});
  const shortDir = shortSocketDir(t, "hw-");
  const runtime = join(shortDir, "r"), paneTmp = join(s.root, "pane-tmp");
  const stableRoot = join(s.env.XDG_DATA_HOME, "automagik-herdr", "dsh-sandbox");
  for (const dir of [runtime, paneTmp, join(stableRoot, "guard"), join(stableRoot, "bin"),
    join(s.env.HOME, ".local", "bin")]) mkdirSync(dir, { recursive: true });
  chmodSync(runtime, 0o700);
  exe(join(stableRoot, "bin", "run.sh"), stableRunnerText(process.execPath));
  writeFileSync(join(stableRoot, "hcPane.mjs"), "// fixture helper\n");
  const env = { ...s.env, PATH: `${GUARD_DIR}:${s.env.PATH}`, XDG_RUNTIME_DIR: runtime,
    AUTOMAGIK_HERDR_TEST_ROOTS: `${s.env.AUTOMAGIK_HERDR_TEST_ROOTS}:${shortDir}`,
    TMPDIR: paneTmp, HC_FAKE_PROXY_RUN: "1", TERM: "xterm-256color", COLORTERM: "truecolor",
    TERM_PROGRAM: "fixture", TERM_PROGRAM_VERSION: "1.0", AUTOMAGIK_HERDR_TAB_WAIT_MS: "0" };
  let fake = null;
  let proxy = null;
  const openSockets = new Set();
  const closeAll = async () => {
    for (const sock of openSockets) sock.destroy();
    openSockets.clear();
    try { await proxy?.close(); } catch { /* already closed */ }
    proxy = null;
    try { await fake?.close(); } catch { /* already closed */ }
    fake = null;
  };
  t.after(closeAll);
  try {
    fake = await startFakeCore({ socket: join(shortDir, "f.sock"), terminals: [
      { address: "t1", labels: { bot: ID.dev }, cwd: s.project, state: "live" },
    ] });
    fake.state.trackRuns = true;
    fake.state.templates = TEMPLATES;
    s.approve();
    proxy = await startProxy({ terminal: "t1", upstream: fake.socket, appHome: s.app, env,
      caller: { bot: ID.dev, project: s.project }, bound: true,
      forbiddenRoots: [["project", s.project], ["app home", s.app], ["temp", paneTmp], ["runtime", runtime]] });
    proxy.server.unref?.();
    const transportRequests = [];
    proxy.server.on("connection", (socket) => {
      socket.unref?.();
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
      socket.on("error", () => { openSockets.delete(socket); socket.destroy(); });
      socket.on("data", (data) => {
        for (const line of data.toString().trim().split("\n")) {
          if (JSON.parse(line).method === "proxy.workerTransport") transportRequests.push(line);
        }
      });
    });
    // A proxied start must obtain core identity from that same reply, without server.status.
    const state = s.hcState(); state.fail = ["server"];
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    return { s, env, fake, proxy, transportRequests, closeAll };
  } catch (err) {
    await closeAll();
    throw err;
  }
}

async function runProxiedWorkerSuccess(t) {
  const { s, env, fake, proxy, transportRequests, closeAll } = await proxyWorkerCli(t);
  try {
    const r = await s.cliAsync(["worker", "do the task", "--branch", "feat/proxied", "--json"],
      { env: { ...env, HC_SOCKET: proxy.socket } });
    assert.equal(r.code, 0, r.err);
    assert.equal(fake.calls("terminal.run").length, 1, "spawn reached the proxy then fake core");
    assert.equal(transportRequests.length, 1, "one reply supplies core id and route identity");
    assert.equal(s.calls().filter((args) => args[0] === "server").length, 0);
    const params = fake.calls("terminal.run")[0].params;
    assert.equal(params.caller, "t1");
    assert.equal(params.parent, "t1");
    assert.equal(params.labels[WORKER_OF_LABEL], ID.dev);
    assert.deepEqual(params.env, { TERM: "xterm-256color", COLORTERM: "truecolor",
      TERM_PROGRAM: "fixture", TERM_PROGRAM_VERSION: "1.0" });
  } finally {
    await closeAll();
  }
}

async function runProxiedWorkerUnapprovedRefusal(t) {
  const { s, env, fake, proxy, closeAll } = await proxyWorkerCli(t);
  try {
    const r = await s.cliAsync(["worker", "do the task", "--branch", "feat/unapproved",
      "--agent", "claude", "--json"], { env: { ...env, HC_SOCKET: proxy.socket } });
    assert.notEqual(r.code, 0);
    assert.match(r.err, /hc-proxy: terminal.run: approved worker/);
    assert.equal(fake.calls("terminal.run").length, 0);
  } finally {
    await closeAll();
  }
}

test("proxied worker CLI skips the guard only for the actual proxy transport", async (t) => {
  await runProxiedWorkerSuccess(t);
});

test("proxied worker CLI #1032: an approved Kimi worker starts bare through the proxy, and its task is sent past the pane's guard", async (t) => {
  const TASK = "review the login form";
  const file = team();
  file.bots[2].worker = { agent: "kimi" };
  const { s, env, fake, proxy, closeAll } = await proxyWorkerCli(t, { file });
  try {
    exe(join(s.root, "bin", "kimi"), "#!/bin/sh\nexit 0\n");
    let firstGet = true;
    fake.state.reply = ({ id, method, params }) => {
      if (!firstGet || method !== "terminal.get" || params.terminal !== "t200") return undefined;
      firstGet = false;
      return { jsonrpc: "2.0", id, error: { code: -32000, message: "the first observation is unavailable" } };
    };
    const r = await s.cliAsync(["worker", TASK, "--branch", "feat/proxied-kimi", "--json"], { env: { ...env, HC_SOCKET: proxy.socket } });
    assert.equal(r.code, 0, r.err);
    const out = JSON.parse(r.out);
    assert.equal(out.terminal, "t200");
    const argv = fake.calls("terminal.run")[0].params.argv;
    assert.equal(argv.at(-1), "kimi", `the proxy approved an argv with no task word: ${JSON.stringify(argv)}`);
    assert.equal(argv.includes(TASK), false);
    assert.deepEqual(fake.calls("terminal.send").map(({ params }) => [params.terminal, params.text]),
      [["t200", `${TASK}\n\n${TAIL}`]], r.err);
    assert.ok(fake.calls("terminal.get").some(({ params }) => params.terminal === "t200"));
    assert.deepEqual(fake.log.filter(({ method }) => ["terminal.wait", "terminal.read", "terminal.send"].includes(method))
      .map(({ method }) => method), ["terminal.wait", "terminal.read", "terminal.send"]);
    assert.deepEqual(out.warnings, [], r.err);
  } finally {
    await closeAll();
  }
});

test("proxied worker CLI gets an unapproved agent refusal from the proxy", async (t) => {
  await runProxiedWorkerUnapprovedRefusal(t);
});

test("#858: proxied worker CLI rows pass and exit cleanly when TMPDIR is over 80 characters", async (t) => {
  const base = scratchRoot(t, "hb-long-");
  const longTmp = join(base, "long-tmpdir-segment-".repeat(5));
  mkdirSync(longTmp, { recursive: true });
  assert.ok(longTmp.length > 80, `expected longTmp > 80 chars, got ${longTmp.length}`);
  const prevTmp = process.env.TMPDIR;
  try {
    process.env.TMPDIR = longTmp;
    await runProxiedWorkerSuccess(t);
    await runProxiedWorkerUnapprovedRefusal(t);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }
});

test("unproxied worker CLI stays on the guard path with switch off and forged env markers", async (t) => {
  const s = scene(t);
  bindIn(s, "t1", ID.dev, s.project);
  const r = await s.cliAsync(["worker", "do the task", "--branch", "feat/plain", "--json"],
    { env: { PATH: `${GUARD_DIR}:${s.env.PATH}`, HC_SOCKET: "",
      AM_HC_PROXY: "1", AM_HC_PROXY_SOCKET: join(s.root, "missing.sock"), DSH_SANDBOX_MASK: "1" } });
  assert.equal(r.code, 0, r.err);
  // #1011: the full guard accepts the pack's own worker shape for every agent it launches, so
  // the run reaches hc once through the pane's guarded PATH; no forged switch chose the proxy.
  const runs = s.runs();
  assert.equal(runs.length, 1, "one run, through the pane's guard");
  assert.ok(runs[0].some((w) => w.startsWith("PATH=") && w.includes(GUARD_DIR)), runs[0].join(" "));
  assert.equal(s.calls().filter((args) => args[0] === "server").length, 1,
    "an unproxied pane retains server.status for core id");
});

async function startOneShotTransportServer(t, socketPath, result, {
  status = { core: { id: "fakecore0000" } }, proxyStatus,
} = {}) {
  const requests = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    socket.unref();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => { sockets.delete(socket); socket.destroy(); });
    let input = "";
    socket.on("data", (chunk) => {
      input += chunk;
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      const { id, method } = JSON.parse(input.slice(0, newline));
      requests.push(method);
      const answer = method === "server.status" && status ? { result: status }
        : method === "proxy.status" && proxyStatus ? { result: proxyStatus }
        : method === "proxy.workerTransport" && result ? { result } : { error: { code: -32601, message: "unknown method" } };
      socket.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }) + "\n");
    });
  });
  server.unref();
  let closed = false;
  const closeServer = async () => {
    if (closed) return;
    closed = true;
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    await new Promise((done) => server.close(() => done()));
  };
  t.after(closeServer);
  await new Promise((resolve, reject) => {
    const onError = (err) => { closeServer().finally(() => reject(err)); };
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.off("error", onError);
      resolve();
    });
  });
  return { calls: (method) => requests.filter((request) => request === method).length, closeServer };
}

test("worker done names the per-pane proxy's missing exec route", async (t) => {
  const s = doneScene(t);
  const dir = shortSocketDir(t, "hw-");
  const socket = join(dir, "proxy.sock");
  const proxy = await startOneShotTransportServer(t, socket, null, {
    proxyStatus: { v: 1, terminal: s.terminal },
  });
  const r = await s.cliAsync(["worker", "done", "--report", s.input], { from: s.terminal, env: {
    HC_SOCKET: socket, HC_TERMINAL_SOCKET: socket, AM_HOME: s.amHome,
    AUTOMAGIK_HERDR_TEST_ROOTS: `${s.env.AUTOMAGIK_HERDR_TEST_ROOTS}:${dir}`,
  } });
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /per-pane hc proxy cannot start.*am worker kill/);
  assert.equal(proxy.calls("proxy.status"), 1);
  assert.equal(s.calls().some(([verb]) => verb === "exec"), false);
  assert.equal(s.pane().state, "live");
  assert.equal(existsSync(s.report), false);
});

test("worker transport rejects a mismatched terminal for core id and routing", async (t) => {
  const s = scene(t);
  bindIn(s, "t1", ID.dev, s.project);
  const dir = shortSocketDir(t, "hw-");
  const socketPath = join(dir, "wrong-terminal.sock");
  const srv = await startOneShotTransportServer(t, socketPath, { v: 1, terminal: "t999", core: { id: "wrong-core" } });
  try {
    const r = await s.cliAsync(["worker", "do the task", "--branch", "feat/wrong-terminal", "--json"],
      { env: { PATH: `${GUARD_DIR}:${s.env.PATH}`, HC_SOCKET: socketPath,
        AUTOMAGIK_HERDR_TEST_ROOTS: `${s.env.AUTOMAGIK_HERDR_TEST_ROOTS}:${dir}` } });
    assert.equal(srv.calls("server.status"), 1,
      "a failed terminal check must ignore the reply's core id");
    assert.equal(srv.calls("proxy.workerTransport"), 1);
    // The rejected reply means an ordinary unproxied run, which #1011's guard now allows.
    assert.equal(r.code, 0, r.err);
    assert.equal(s.runs().length, 1);
    assert.equal(s.ledger().find((row) => row.event === "start")?.core, "fakecore0000");
  } finally {
    await srv.closeServer();
  }
});

test("unset caller terminal keeps server.status and the guard route", async (t) => {
  const s = scene(t);
  const dir = shortSocketDir(t, "hw-");
  const socketPath = join(dir, "missing-terminal.sock");
  const srv = await startOneShotTransportServer(t, socketPath);
  try {
    const env = { ...s.env, PATH: `${GUARD_DIR}:${s.env.PATH}`, HC_SOCKET: socketPath,
      AUTOMAGIK_HERDR_TEST_ROOTS: `${s.env.AUTOMAGIK_HERDR_TEST_ROOTS}:${dir}` };
    delete env.HC_TERMINAL_ID;
    const result = await new Promise((done) => execFile(process.execPath,
      [CLI, "whois", "t1", "--json"], { cwd: s.project, env, encoding: "utf8" },
      (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr })));
    assert.equal(srv.calls("server.status"), 1,
      "an unset caller terminal must keep the server.status core-id lookup");
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /hc guard: refused a command without HC_TERMINAL_ID/);
    assert.equal(s.runs().length, 0, "no unguarded worker route is selected");
    assert.equal(srv.calls("proxy.workerTransport"), 0, "an unset expected terminal skips the transport probe");
  } finally {
    await srv.closeServer();
  }
});

// RFC 0021 (f) 2: a new Claude worker runs on a session id Herdr chose; its row names it, output never.
test("worker: a new Claude worker's --session-id is its label and its start row's session; --json and text show ***", (t) => {
  const file = team();
  delete file.bots[2].worker;
  const s = scene(t, { file });
  const r = s.cli(["worker", "write the parser", "--branch", "feat/parser", "--json"]);
  assert.equal(r.code, 0, r.err);
  const run = s.runs()[0];
  const words = after(run);
  const sid = words[words.indexOf("--session-id") + 1];
  assert.match(sid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.ok(labelsOf(run).includes(`agent.session=${sid}`));
  const row = s.ledger().find((x) => x.event === "start" && x.terminal === r.json().terminal);
  assert.equal(row.session, sid);
  assert.deepEqual(r.json().argv, ["claude", "--settings", CLAUDE_PERSON_SETTINGS, "--permission-mode", "auto", "--session-id", "***"]);
  assert.equal(`${r.out}${r.err}`.includes(sid), false, "never printed");
  // A codex worker: no session id, none in its row.
  const text = s.cli(["worker", "review it", "--branch", "feat/other", "--agent", "codex"]);
  assert.equal(text.code, 0, text.err);
  assert.equal(after(s.runs()[1]).includes("--session-id"), false);
  assert.equal(s.ledger().filter((x) => x.event === "start").at(-1).session, null);
  for (const id of s.ledger().map((x) => x.session).filter(Boolean)) assert.equal(`${text.out}${text.err}`.includes(id), false);
});

// #1411: the seat's own effort and tier are the seat's; a worker's come from its worker defaults
// or a template, never from the seat's record, so a worker can't inherit Fast by accident.
test("#1411: a worker never inherits its seat's own reasoning effort or service tier", (t) => {
  const file = team();
  file.bots[0] = { ...file.bots[0], agent: "codex", effort: "high", tier: "fast" };
  const s = scene(t, { file });
  // A pane of the main bot: the seat the record's values belong to.
  const st = s.hcState();
  st.terminals.push({ ...st.terminals[1], address: "t5", name: "t5", labels: { bot: ID.main } });
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(st));
  const r = s.cli(["worker", "do the task", "--branch", "feat/fast", "--json"], { from: "t5" });
  assert.equal(r.code, 0, r.err);
  const words = after(s.runs()[0]);
  assert.equal(words[0], "codex");
  assert.equal(words.some((w) => w.startsWith("model_reasoning_effort=")), false, words.join(" "));
  assert.equal(words.some((w) => w.startsWith("service_tier=")), false, words.join(" "));
});

// ---- #1420: a Codex worker's folder trust, per launch ----

/** The `-c projects=…` words a worker's argv carries (any of them), as written. */
const trustWords = (words) => words.filter((w, i) => words[i - 1] === "-c" && w.startsWith("projects="));
/** The person's Codex config in a scene's home (or `dir`), as TOML text. */
const codexConfig = (s, text, dir = join(s.root, "home", ".codex")) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), text);
};

test("Codex worker tier is stored, shown with its source, edited, and cleared", (t) => {
  const s = scene(t);
  const global = 'service_tier = "priority"\n';
  codexConfig(s, global);
  const created = s.cli(["create", "--name", "Tier Bot", "--agent", "claude", "--worker-agent", "codex",
    "--worker-tier", "fast", "--json"], { from: null });
  assert.equal(created.code, 0, created.err);
  assert.deepEqual(created.json().bot.worker, { agent: "codex", tier: "fast" });
  function verifyTier(value, source) {
    const shown = s.cli(["show", "Tier Bot", "--json"], { from: null });
    assert.equal(shown.code, 0, shown.err);
    assert.deepEqual([shown.json().workerTier, shown.json().workerTierSource], [value, source]);
  }
  verifyTier("fast", "roster");
  const editTier = (...args) => s.cli(["edit", "Tier Bot", ...args], { from: null });
  assert.equal(editTier("--worker-tier", "standard").code, 0);
  verifyTier("standard", "roster");
  assert.equal(editTier("--worker-tier", "flex").code, 2);
  assert.equal(editTier("--worker-agent", "claude", "--worker-tier", "fast").code, 2);
  assert.equal(editTier("--worker-template", "dev-sol", "--worker-tier", "fast").code, 2);
  verifyTier("standard", "roster");
  assert.equal(editTier("--worker-tier=").code, 0);
  assert.deepEqual(s.bots().bots.find((b) => b.name === "Tier Bot").worker, { agent: "codex" });
  verifyTier("fast", "global");
});

test("show ignores empty and relative Codex worker homes", (t) => {
  const file = team();
  file.bots[2].worker.agentHome = "";
  const relativeHome = { ...bot(ID.stray, "member", { name: "Other" }),
    worker: { agent: "codex", agentHome: "relative" } };
  file.bots.push(relativeHome);
  const s = scene(t, { file });
  codexConfig(s, 'service_tier = "priority"\n', s.project);
  codexConfig(s, 'service_tier = "priority"\n', join(s.project, "relative"));
  codexConfig(s, 'service_tier = "default"\n');
  const cases = [["Captain", ""], ["Captain", "relative"], ["Dev", undefined], ["Other", undefined]];
  const shown = cases.map(([name, CODEX_HOME]) => {
    const result = s.cli(["show", name, "--json"], { from: null, env: { CODEX_HOME } });
    assert.equal(result.code, 0, result.err);
    const { workerTier, workerTierSource } = result.json();
    return [name, CODEX_HOME, workerTier, workerTierSource];
  });
  assert.deepEqual(shown, cases.map(([name, dir]) => [name, dir, "standard", "global"]));
});

test("edit clears the worker tier when inherited workers stop running Codex", (t) => {
  const file = team();
  file.bots[1].worker = { tier: "fast" };
  const s = scene(t, { file });
  const edit = s.cli(["edit", "Captain", "--agent", "claude", "--json"], { from: null });
  assert.equal(edit.code, 0, edit.err);
  assert.match(edit.err, /worker service tier was cleared/);
  assert.equal(edit.json().bot.worker, undefined);
  const saved = s.bots().bots.find((b) => b.id === ID.cap);
  assert.equal(saved.agent, "claude");
  assert.equal(saved.worker, undefined);
});

test("edit resets a changed Codex worker model to standard unless a tier was given", (t) => {
  const file = team();
  file.bots[2].worker = { agent: "codex", model: "gpt-6.2-sol", tier: "fast" };
  const s = scene(t, { file });
  const edit = (...args) => s.cli(["edit", "Dev", "--worker-model", ...args], { from: null });
  const same = edit("gpt-6.2-sol");
  assert.equal(same.code, 0, same.err);
  assert.equal(s.bots().bots[2].worker.tier, "fast");
  const changed = edit("gpt-6.2-astra");
  assert.equal(changed.code, 0, changed.err);
  assert.deepEqual(s.bots().bots[2].worker, { agent: "codex", model: "gpt-6.2-astra", tier: "standard" });
  assert.match(changed.err, /worker service tier.*runs standard/);
  const explicit = edit("gpt-6.2-sol", "--worker-tier", "fast");
  assert.equal(explicit.code, 0, explicit.err);
  assert.equal(s.bots().bots[2].worker.tier, "fast");
  const cleared = edit("gpt-6.2-astra", "--worker-tier=");
  assert.equal(cleared.code, 0, cleared.err);
  assert.equal(s.bots().bots[2].worker.tier, undefined);
});

test("invalid roster worker tiers warn on read and are refused by the planner", () => {
  for (const tier of [null, "flex"]) {
    const file = team();
    file.bots[2].worker.tier = tier;
    const parsed = parseBots(JSON.stringify(file));
    const dev = parsed.file.bots.find((b) => b.id === ID.dev);
    assert.equal(dev.worker.tier, tier);
    assert.deepEqual({
      warned: parsed.warnings.some((w) => w.startsWith(`${ID.dev}: worker.tier:`)),
      refused: /^--worker-tier: service tier/.test(workerPlan(dev).error ?? ""),
    }, { warned: true, refused: true }, `worker.tier = ${JSON.stringify(tier)}`);
  }
});

test("Codex worker launch passes its tier, with explicit tier winning over the pin and model change", (t) => {
  const file = team();
  file.bots[2].worker = { agent: "codex", model: "gpt-6.2-sol", tier: "fast" };
  const s = scene(t, { file });
  const global = 'service_tier = "default"\n';
  codexConfig(s, global);
  const launches = [
    { args: ["--model", "gpt-6.2-sol"], tier: "fast", id: "fast", source: "roster" },
    { args: ["--tier", "standard"], tier: "standard", id: "default", source: "override" },
    { args: ["--model", "gpt-6.2-astra", "--tier", "fast"], tier: "fast", id: "fast", source: "override" },
  ];
  for (const [i, { args, tier, id, source }] of launches.entries()) {
    const r = s.cli(["worker", "review", "--branch", `feat/tier-${i}`, "--json", ...args]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([r.json().tier, r.json().tierSource], [tier, source]);
    const words = after(s.runs()[i]);
    const at = words.indexOf(`service_tier=${id}`);
    assert.ok(at > 0 && words[at - 1] === "-c", words.join(" "));
  }
  assert.equal(readFileSync(join(s.root, "home", ".codex", "config.toml"), "utf8"), global);
});

test("Codex worker model change resets Fast to standard and prints the tier", (t) => {
  const file = team();
  file.bots[2].worker = { agent: "codex", model: "gpt-6.2-sol", tier: "fast" };
  const s = scene(t, { file });
  codexConfig(s, 'service_tier = "fast"\n');
  const r = s.cli(["worker", "review", "--branch", "feat/astra", "--model", "gpt-6.2-astra"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^  tier +standard$/m);
  const words = after(s.runs()[0]);
  assert.deepEqual(words.filter((word) => word.startsWith("service_tier=")), ["service_tier=default"]);
});

test("worker refuses a tier on a non-Codex agent or an invalid explicit tier before launch", (t) => {
  const file = team();
  file.bots[2].worker.tier = "fast";
  const s = scene(t, { file });
  const args = ["worker", "review", "--branch", "feat/no-tier"];
  const claude = s.cli([...args, "--agent", "claude", "--tier", "fast"]);
  assert.equal(claude.code, 2, claude.err);
  assert.match(claude.err, /--tier is for Codex workers; this worker runs claude/);
  for (const tier of ["--tier=", "--tier=flex"]) {
    const invalid = s.cli([...args, tier]);
    assert.equal(invalid.code, 2, invalid.err);
    assert.match(invalid.err, /--tier: service tier .* isn't fast or standard/);
  }
  assert.equal(s.runs().length, 0);
  assert.equal(existsSync(join(s.project, ".claude/worktrees/feat-no-tier")), false);
  const plainClaude = s.cli([...args, "--agent", "claude", "--json"]);
  assert.equal(plainClaude.code, 0, plainClaude.err);
  assert.equal(plainClaude.json().tier, null);
  assert.equal(after(s.runs()[0]).some((word) => word.startsWith("service_tier=")), false);
});

const untrustedToml = (path) => `[projects.${JSON.stringify(path)}]\ntrust_level = "untrusted"\n`;
const TRUST_LOST = /Dev's Codex worker: (.+), so its folder wasn't pre-trusted and Codex may stop at its folder-trust prompt until a person answers it in the worker's pane\./;

test("worker #1420: a Codex worker pre-trusts exactly its own worktree, never the repository root, and writes no Codex setting", (t) => {
  const s = scene(t);
  const r = s.cli(["worker", "fix it", "--branch", "feat/trust", "--json"]);
  assert.equal(r.code, 0, r.err);
  const wt = r.json().worktree;
  assert.equal(wt, realpathSync(wt), "the resolved worktree");
  const words = grantsApart(after(s.runs()[0])).words;
  assert.deepEqual(words.slice(0, 1 + CODEX_MODE.length + 2), ["codex", ...CODEX_MODE, ...TRUST(wt)]);
  assert.deepEqual(trustWords(words), [`projects={"${wt}"={trust_level="trusted"}}`], "one word, the worktree's only");
  assert.ok(r.json().argv.includes(`projects={"${wt}"={trust_level="trusted"}}`), "--json's argv shows it");
  assert.doesNotMatch(r.err, /pre-trusted/);
  assert.equal(existsSync(join(s.root, "home", ".codex")), false, "nothing written in the person's Codex home");
  // A trusted entry of the person's own, and another project's refusal, change nothing.
  codexConfig(s, `[projects.${JSON.stringify(realpathSync(s.project))}]\ntrust_level = "trusted"\n${untrustedToml("/elsewhere/repo")}`);
  const o = s.cli(["worker", "again", "--branch", "feat/trust2", "--json"]);
  assert.equal(o.code, 0, o.err);
  assert.deepEqual(trustWords(after(s.runs()[1])), [`projects={"${o.json().worktree}"={trust_level="trusted"}}`]);
});

test("worker #1420: --worktree gets the word too; the person's untrusted worktree or repository withholds it with a warning", (t) => {
  const s = scene(t);
  const first = s.cli(["worker", "build it", "--branch", "feat/held", "--json"]);
  assert.equal(first.code, 0, first.err);
  const wt = first.json().worktree;
  // A reviewer on the same worktree (--worktree): the word, as a branch start gets it.
  const review = s.cli(["worker", "review it", "--worktree", wt, "--role", "review", "--json"]);
  assert.equal(review.code, 0, review.err);
  assert.deepEqual(trustWords(after(s.runs()[1])), [`projects={"${wt}"={trust_level="trusted"}}`]);
  // The person marks that worktree untrusted: another bot's reviewer there runs without the word.
  codexConfig(s, untrustedToml(wt));
  const held = s.cli(["worker", "review it too", "--worktree", wt, "--role", "review", "--json"], { from: "t4" });
  assert.equal(held.code, 0, held.err);
  assert.deepEqual(trustWords(after(s.runs()[2])), []);
  assert.match(held.err, /Captain's Codex worker: settings mark the worktree or its repository untrusted, so its folder wasn't pre-trusted/);
  assert.ok(held.json().warnings.some((w) => /wasn't pre-trusted/.test(w)), "--json lists it for the bot");
  assert.doesNotMatch(held.err, /trust_level/, "no config text printed");
  // The repository root marked untrusted (the main checkout, the common dir's parent): withheld for a new branch too.
  codexConfig(s, untrustedToml(realpathSync(s.project)));
  const root = s.cli(["worker", "next", "--branch", "feat/held2", "--json"]);
  assert.equal(root.code, 0, root.err);
  assert.deepEqual(trustWords(after(s.runs()[3])), []);
  assert.match(root.err, TRUST_LOST);
  assert.match(root.err.match(TRUST_LOST)[1], /settings mark the worktree or its repository untrusted/);
});

test("#1509 Codex trust uses the reader's home instead of the caller's", (t) => {
  const s = scene(t);
  const login = loginFixture(t, join(s.root, "acp", "cli-homes"), "codex");
  const empty = join(s.root, "caller-codex");
  mkdirSync(empty);
  codexConfig(s, untrustedToml(realpathSync(s.project)), login.dir);
  const r = s.cli(["worker", "task", "--agent", "codex", "--branch", "feat/login-trust"], { env: { ...login.env, CODEX_HOME: empty } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(trustWords(afterLogin(s.runs()[0])), []);
  assert.match(r.err, /settings mark the worktree or its repository untrusted/);
});

test("worker #1420: CODEX_HOME's config is the one read; an unreadable config or a relative CODEX_HOME withholds the word", (t) => {
  const s = scene(t);
  const other = join(s.root, "other-codex");
  codexConfig(s, untrustedToml(realpathSync(s.project)), other);
  // ~/.codex marks the root untrusted, but CODEX_HOME names an empty folder: its (missing) config is the one Codex reads.
  codexConfig(s, untrustedToml(realpathSync(s.project)));
  const empty = join(s.root, "empty-codex");
  mkdirSync(empty);
  const a = s.cli(["worker", "a", "--branch", "feat/ch-a", "--json"], { env: { CODEX_HOME: empty } });
  assert.equal(a.code, 0, a.err);
  assert.equal(trustWords(after(s.runs()[0])).length, 1);
  rmSync(join(s.root, "home", ".codex"), { recursive: true });
  const b = s.cli(["worker", "b", "--branch", "feat/ch-b", "--json"], { env: { CODEX_HOME: other } });
  assert.equal(b.code, 0, b.err);
  assert.deepEqual(trustWords(after(s.runs()[1])), []);
  assert.match(b.err, /settings mark the worktree or its repository untrusted/);
  // config.toml that can't be read (a folder): withheld.
  mkdirSync(join(s.root, "home", ".codex", "config.toml"), { recursive: true });
  const c = s.cli(["worker", "c", "--branch", "feat/ch-c", "--json"]);
  assert.equal(c.code, 0, c.err);
  assert.deepEqual(trustWords(after(s.runs()[2])), []);
  assert.match(c.err, /Codex's settings can't be read, so its folder wasn't pre-trusted/);
  const d = s.cli(["worker", "d", "--branch", "feat/ch-d", "--json"], { env: { CODEX_HOME: "rel/codex" } });
  assert.equal(d.code, 0, d.err);
  assert.deepEqual(trustWords(after(s.runs()[3])), []);
  assert.match(d.err, /Codex's settings can't be read/);
  // A config the narrow reader can't prove (a whole inline projects table): withheld.
  rmSync(join(s.root, "home", ".codex"), { recursive: true });
  codexConfig(s, "projects = { \"/x\" = { trust_level = \"trusted\" } }\n");
  const e = s.cli(["worker", "e", "--branch", "feat/ch-e", "--json"]);
  assert.equal(e.code, 0, e.err);
  assert.deepEqual(trustWords(after(s.runs()[4])), []);
  assert.match(e.err, /project trust settings can't be understood safely/);
});

test("worker #1420: a git dir kept elsewhere still finds the repository's refusal (common dir's parent and the main checkout)", (t) => {
  for (const inside of [true, false]) {
    const s = scene(t);
    const meta = inside ? join(s.project, "git-meta") : join(s.root, "meta.git");
    execFileSync("git", ["init", "-q", "--separate-git-dir", meta], { cwd: s.project, env: s.env });
    if (inside) appendFileSync(join(meta, "info", "exclude"), "git-meta\n");
    codexConfig(s, untrustedToml(realpathSync(s.project)));
    const r = s.cli(["worker", "x", "--branch", "feat/sep", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(trustWords(after(s.runs()[0])), [], inside ? "git-meta inside" : "meta.git outside");
    assert.match(r.err, /settings mark the worktree or its repository untrusted/);
  }
});

test("worker #1420: programs.json's Codex command that picks its own folder or projects gets no word, with a warning", (t) => {
  for (const [run, why] of [[["codex", "-C", "/tmp"], /picks its own folder, profile or projects/],
    [["codex", "-c", 'projects={"/x"={trust_level="untrusted"}}'], /picks its own folder, profile or projects/],
    [["codex", "--profile", "restricted"], /picks its own folder, profile or projects/]]) {
    const s = scene(t);
    writeFileSync(join(s.app, "programs.json"), JSON.stringify({ programs: { codex: { run } } }));
    const r = s.cli(["worker", "x", "--branch", "feat/own", "--json"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(trustWords(after(s.runs()[0])).filter((w) => w.includes("trusted\"}}") && !w.includes("untrusted")), [], JSON.stringify(run));
    assert.match(r.err, why);
  }
});

test("worker #1420: Claude and Antigravity workers are unchanged; a Codex template worker keeps its command, with a warning", (t) => {
  const s = scene(t);
  const claude = s.cli(["worker", "review it", "--branch", "feat/c", "--agent", "claude", "--json"]);
  assert.equal(claude.code, 0, claude.err);
  assert.equal(after(s.runs()[0]).some((w) => w.startsWith("projects=")), false);
  assert.doesNotMatch(claude.err, /pre-trusted/);
  const agy = s.cli(["worker", "look", "--branch", "feat/g", "--agent", "antigravity", "--json"]);
  assert.equal(agy.code, 0, agy.err);
  assert.equal(after(s.runs()[1]).some((w) => w.startsWith("projects=")), false);
  assert.doesNotMatch(agy.err, /pre-trusted/);
  const tpl = s.cli(["worker", "fix it", "--branch", "feat/t", "--template", "dev-sol", "--json"]);
  assert.equal(tpl.code, 0, tpl.err);
  assert.deepEqual(templateArgv(s.runs()[2]), ["dev-sol", "fix it"], "the template's own form, nothing added");
  assert.match(tpl.err, /Dev's Codex worker: template dev-sol owns its command, so its folder wasn't pre-trusted and Codex may stop/);
});

test("proxied worker CLI #1420: a Codex worker through the hc proxy gets no trust word and says so", async (t) => {
  const { s, env, fake, proxy, closeAll } = await proxyWorkerCli(t);
  try {
    const r = await s.cliAsync(["worker", "do the task", "--branch", "feat/proxied-trust", "--json"],
      { env: { ...env, HC_SOCKET: proxy.socket } });
    assert.equal(r.code, 0, r.err);
    assert.equal(fake.calls("terminal.run").length, 1);
    assert.equal(JSON.stringify(fake.calls("terminal.run")[0].params).includes("trust_level"), false);
    assert.match(r.err, /Dev's Codex worker: starts through the hc proxy, so its folder wasn't pre-trusted and Codex may stop/);
  } finally {
    await closeAll();
  }
});

/** A loadable #1728 shim with the entry of this release and different hcGuard.mjs bytes. */
function skewedKillShim(parent) {
  cpSync(dirname(KILL_GUARD_DIR), parent, { recursive: true });
  appendFileSync(join(parent, "hcGuard.mjs"), "\n// A different release for #1728.\n");
  return join(parent, "hc-kill");
}

/** The scene's fake hc must follow every #1728 fixture shim on PATH. */
function skewedWorkerEnv(s, dirs) {
  const env = { ...s.env, AM_HOME: join(s.env.HOME, ".automagik"), HC_TERMINAL_ID: "t1",
    PATH: [...dirs, s.path].join(":") };
  assertScratchProject(s.project, { ceiling: s.root, env });
  const fake = join(s.root, "bin", "hc");
  const expected = [...dirs.map((dir) => join(dir, "hc")), fake];
  const entries = env.PATH.split(":").slice(0, expected.length).map((dir) => join(dir, "hc"));
  assert.deepEqual(entries, expected);
  for (const file of entries) {
    const stat = statSync(file);
    assert.ok(stat.isFile() && (stat.mode & 0o111) !== 0, file);
  }
  assert.ok(readFileSync(fake, "utf8").includes(FAKE_HC));
  const current = readFileSync(join(KILL_GUARD_DIR, "..", "hcGuard.mjs"));
  for (const dir of dirs) {
    const real = realpathSync(dir);
    assert.ok(real.startsWith(`${s.root}/`) && real.endsWith("/hc-kill"), real);
    assert.notDeepEqual(readFileSync(join(dirname(real), "hcGuard.mjs")), current);
  }
  return env;
}

/** A member's direct kill through each copied shim still hits the shim's own policy. */
function assertSkewedShimRefuses(s, dirs, terminal, env) {
  for (const dir of dirs) {
    const r = spawnSync(join(dir, "hc"), ["kill", terminal], { cwd: s.project, env, encoding: "utf8" });
    assert.equal(r.status, 2, r.error?.message ?? r.stderr);
    assert.match(r.stderr, /hc kill shim: refused .*main bot only/);
  }
  assert.deepEqual(s.calls().filter((call) => call[0] === "kill"), []);
}

/** Start a worker and let its turn finish before the #1728 kill checks. */
function idleSkewWorker(s) {
  bindIn(s, "t1", ID.dev, s.project);
  const started = s.cli(["worker", "fix it", "--branch", "feat/skew", "--json"]);
  assert.equal(started.code, 0, started.err);
  const { terminal } = started.json();
  const state = s.hcState();
  state.terminals.find((pane) => pane.address === terminal).status.state = "idle";
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  return terminal;
}

for (const location of ["am part", "pack mod", "am part before pack mod"]) {
  test(`#1728 worker kill skips a skewed ${location} shim on PATH`, (t) => {
    const s = scene(t);
    const terminal = idleSkewWorker(s);
    const dirs = [];
    if (location !== "pack mod") dirs.push(skewedKillShim(join(s.env.HOME, ".automagik", "parts", "automagik.am", "3.158.1")));
    if (location !== "am part") dirs.push(skewedKillShim(join(s.app, "mods", "am-sidebar")));
    const env = skewedWorkerEnv(s, dirs);
    assertSkewedShimRefuses(s, dirs, terminal, env);

    const r = spawnSync(process.execPath, [CLI, "worker", "kill", terminal, "--json"], { cwd: s.project, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.error?.message ?? r.stderr);
    assert.equal(JSON.parse(r.stdout).ended, true);
    assert.deepEqual(s.calls().filter((call) => call[0] === "kill"), [["kill", terminal, "--json"]]);
  });
}

for (const alias of [false, true]) {
  test(`#1728 worker kill explains a refusal from a planted shim${alias ? " reached through an alias" : ""}`, (t) => {
    const s = scene(t);
    const terminal = idleSkewWorker(s);
    const shim = skewedKillShim(join(s.root, "planted"));
    const dir = alias ? join(s.root, "pane-tools") : shim;
    if (alias) symlinkSync(shim, dir);
    const env = skewedWorkerEnv(s, [dir]);
    assertSkewedShimRefuses(s, [dir], terminal, env);

    const r = spawnSync(process.execPath, [CLI, "worker", "kill", terminal], { cwd: s.project, env, encoding: "utf8" });
    assert.equal(r.status, 1, r.error?.message ?? r.stderr);
    const folder = alias ? `${dir} (${realpathSync(shim)})` : dir;
    assert.ok(r.stderr.includes(`hc kill ${terminal} failed: the first hc on this pane's PATH is in ${folder},`), r.stderr);
    assert.match(r.stderr, /one version/);
    assert.match(r.stderr, /restart this pane/);
    assert.doesNotMatch(r.stderr, /hc kill shim: refused/);
    assert.deepEqual(s.calls().filter((call) => call[0] === "kill"), []);
  });
}

test("#1728 a main bot's worker kill still succeeds through an unvouched shim", (t) => {
  const s = scene(t, { file: team({ bots: [bot(ID.dev, "main", { name: "Dev" })] }) });
  const terminal = idleSkewWorker(s);
  const dir = skewedKillShim(join(s.root, "planted"));
  const env = skewedWorkerEnv(s, [dir]);

  const r = spawnSync(process.execPath, [CLI, "worker", "kill", terminal, "--json"], { cwd: s.project, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.error?.message ?? r.stderr);
  assert.equal(JSON.parse(r.stdout).ended, true);
  assert.deepEqual(s.calls().filter((call) => call[0] === "kill"), [["kill", terminal, "--json"]]);
});

// ---- #1208: an ordinary seat start that times out never binds a chosen-home worker that took its name ----

test("#1208 a timed-out seat start whose name a chosen-home worker took (or one still starting) binds and ends nothing", (t) => {
  const chosen = ["/usr/bin/env", ...envWords(["PATH=/bin"], chosenHomeWords("codex", "/homes/b", "0f0e0d0c-0b0a-4908-8706-050403020100")), "codex"];
  for (const [what, reply, intent] of [["chosen", { argv: chosen }, false], ["still starting", {}, true]]) {
    const s = scene(t);
    hcStateExtra(s, { getReply: { genie: { address: "t55", name: "genie", state: "live", created_ms: 3, labels: {}, ...reply } } });
    if (intent) {
      mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
      appendFileSync(join(s.app, "automagik-herdr/workers.jsonl"), `${JSON.stringify({ event: "intent", kind: "worker",
        launch: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", name: "genie", project: s.project, worktree: s.project, agent: "codex",
        agentHome: "/homes/b", at: Date.now() })}\n`);
    }
    const r = s.cli(["start", "Genie"], { from: null, env: { AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "800",
      ...runClock(join(s.root, "run-timeout"), 1000, { timeout: true }) } });
    assert.equal(r.code, 1, `${what}: ${r.err}`);
    assert.match(r.err, /genie was taken by a worker (on|that may be starting on) a chosen agent home \(t55\) before hc run answered; nothing was attached/);
    assert.equal(s.calls().some((c) => c[0] === "kill"), false, `${what}: nothing ended`);
    assert.equal(s.ledger().some((x) => x.kind === "seat"), false, `${what}: no seat row`);
    const whois = s.cli(["whois", "--bot", ID.main, "--json"], { from: null });
    assert.notEqual(whois.json().terminal, "t55", `${what}: not bound`);
  }
});

test("#1208 a normal seat reply to a reused address binds neither a chosen nor an unresolved worker", (t) => {
  const launch = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const argv = ["/usr/bin/env", ...envWords(["PATH=/bin"], chosenHomeWords("codex", "/homes/b", launch)), "codex"];
  for (const unresolved of [false, true]) {
    const s = scene(t);
    hcStateExtra(s, { getReply: { t100: { address: "t100", name: "worker-reusing-address", state: "live", created_ms: 3,
      labels: {}, argv: unresolved ? ["codex"] : argv } } });
    if (unresolved) {
      const ledger = join(s.app, "automagik-herdr/workers.jsonl");
      mkdirSync(dirname(ledger), { recursive: true });
      appendFileSync(ledger, JSON.stringify({ event: "unresolved", terminal: "t100", core: "fakecore0000", created_ms: 3, launch }) + "\n");
    }
    const r = s.cli(["start", "Genie"], { from: null });
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /t100 (is|may be) a worker .*on a chosen agent home/);
    assert.equal(s.calls().some((c) => c[0] === "kill" || c[0] === "label"), false);
    assert.equal(s.ledger().some((row) => row.kind === "seat"), false);
    assert.notEqual(s.cli(["whois", "--bot", ID.main, "--json"], { from: null }).json().terminal, "t100");
  }
});

// #1509's identity row, isolated: the panel is acp-dsh's own CliHomes on a scratch data folder,
// "signing in" writes a fake account file into the config folder the panel launches its CLI with,
// and the identity read is a stand-in vendor CLI that prints the account its CLAUDE_CONFIG_DIR
// holds. The worker is the real `am worker` under the image's export contract (the pointer under
// the panel's root, the required marker and both installation homes), its launch
// recorded by the fake hc and then run as the pane would run it. No real login, account or hc.
test("#1509 identity row: a native worker reads the panel's account before and after a generation switch", async (t) => {
  const s = scene(t);
  const { installationCliHome, installationIdentity } = await import("../../apps/acp-dsh/src/host/installation.js");
  const { CliHomes } = await import("../../apps/acp-dsh/src/host/cli-homes.js");
  const data = join(s.root, "data"), acp = join(data, "acp"), dsh = join(data, "dsh");
  mkdirSync(dsh, { recursive: true });
  const identityPath = installationIdentity(dsh);
  const { root } = installationCliHome(acp, dsh, { identity: identityPath });
  const panel = new CliHomes(root, { acpHome: acp, identity: identityPath,
    onRecordError: () => { throw new Error("record not saved"); } });
  t.after(() => panel.dispose());
  panel.startup("claude");
  panel.publishSelection();
  const identityCli = join(s.root, "bin", "claude");
  exe(identityCli, `#!${process.execPath}
const { readFileSync } = require("node:fs");
const argv = process.argv.slice(2);
const settingsAt = argv.indexOf("--settings");
process.stdout.write(JSON.stringify({
  account: readFileSync(process.env.CLAUDE_CONFIG_DIR + "/fake-account", "utf8"),
  storage: process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
  inherited: process.env.IDENTITY_INHERITED,
  authOverride: process.env.ANTHROPIC_API_KEY ?? null,
  settings: settingsAt < 0 ? null : argv[settingsAt + 1],
  task: argv.at(-1),
}));
`);
  const identity = ([program, ...args], env) => {
    const r = spawnSync(program, args, { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.error?.message ?? r.stderr);
    return JSON.parse(r.stdout);
  };
  const paneEnv = { ...s.env, IDENTITY_INHERITED: "preserved", ANTHROPIC_API_KEY: "fixture-override" };
  const signIn = (account) => {
    const env = panel.environment("claude", paneEnv);
    writeFileSync(join(env.CLAUDE_CONFIG_DIR, "fake-account"), account, { mode: 0o600 });
    panel.resume("claude");
    return env;
  };
  const boundary = panel.environment("claude");
  const exported = { [POINTER_VAR]: boundary[POINTER_VAR], [REQUIRED_VAR]: "required",
    DSH_HOME: boundary.DSH_HOME, AUTOMAGIK_HOME: boundary.AUTOMAGIK_HOME };
  let n = 0;
  const recordPath = join(root, "current", "generation.json");
  const starts = () => s.ledger().filter((row) => row.event === "start");
  const workerLaunch = (pair) => {
    const before = starts();
    n += 1;
    const r = s.cli(["worker", `identity task ${n}`, "--branch", `feat/identity-${n}`, "--agent", "claude", "--json"], { env: exported });
    assert.equal(r.code, 0, r.err);
    const rows = starts();
    const row = rows.at(-1);
    assert.deepEqual(rows.slice(0, -1), before, "the new launch leaves the earlier rows alone");
    assert.deepEqual([row.terminal, row.generation, row.sequence], [r.json().terminal, ...pair]);
    const run = s.runs().at(-1);
    return run.slice(run.indexOf("--") + 1);
  };
  const panelPair = () => {
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    return [record.claude.generation, record.sequence];
  };
  const checkWorker = (launch, signedIn, account, task) => {
    assert.equal(identity([identityCli], signedIn).account, account);
    assert.deepEqual(identity(launch, paneEnv), { account, storage: signedIn.CLAUDE_CONFIG_DIR,
      inherited: "preserved", authOverride: null, settings: CLAUDE_PERSON_SETTINGS, task: `identity task ${task}\n\n${TAIL}` });
  };

  // Before any switch: the panel's first sign-in, a login from before any generation.
  const panelA = signIn("account-a");
  const workerA = workerLaunch([null, null]);
  checkWorker(workerA, panelA, "account-a", 1);

  // The panel switches the Bot account: a new generation, signed in to another account.
  panel.reset("claude");
  const panelB = signIn("account-b");
  assert.notEqual(panelB.CLAUDE_CONFIG_DIR, panelA.CLAUDE_CONFIG_DIR);
  const pairB = panelPair();
  checkWorker(workerLaunch(pairB), panelB, "account-b", 2);
  checkWorker(workerA, panelA, "account-a", 1);

  // And from one generation to the next.
  panel.reset("claude");
  const panelC = signIn("account-c");
  const pairC = panelPair();
  assert.notEqual(pairC[0], pairB[0]);
  assert.ok(pairC[1] > pairB[1]);
  checkWorker(workerLaunch(pairC), panelC, "account-c", 3);
});

// #2085 controls use only the local synthetic core, even when the launch row is absent.
function skillClock(s) {
  const preload = join(s.root, "skill-clock.mjs");
  writeFileSync(preload, `
    if (process.argv[2] === "skill") {
      const now = Date.now.bind(Date);
      const start = now();
      Date.now = () => start + (now() - start) * 25;
    }
  `);
  return { NODE_OPTIONS: "--import=" + preload, AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "100" };
}

function skillRefusal(s, name, terminal, message, code = 1, env = {}) {
  const r = s.cli(["skill", name], { from: terminal, env });
  assert.equal(r.code, code, r.err);
  assert.equal(r.out, "");
  assert.match(r.err, message);
}

function startForSkills(s, branch, options = [], env = {}, from = "t1") {
  const result = s.cli(["worker", "do it", "--branch", branch, ...options, "--json"], { from, env });
  assert.equal(result.code, 0, result.err);
  return { ...result.json(), stderr: result.err };
}

test("#2085 C2/C3/C4: refuse a seat, reused address, stale core and ambiguous or ended row", async t => {
  const cases = [
    { label: "C2 seat", terminal: "t1", kind: "seat", core: "fakecore0000", createdMs: 1 },
    { label: "C3 reused", terminal: "t100", kind: "worker", core: "fakecore0000", createdMs: 1 },
    { label: "C4 stale core", terminal: "t100", kind: "worker", core: "oldcore", createdMs: 2 },
    { label: "C4 duplicate", terminal: "t100", kind: "worker", core: "fakecore0000", createdMs: 2, duplicate: true },
    { label: "C4 ended", terminal: "t100", kind: "worker", core: "fakecore0000", createdMs: 2, ended: true },
  ];
  for (const { label, duplicate, ended, ...identity } of cases) await t.test(label, sub => {
    const s = scene(sub);
    const p = publishSkills(s);
    const { terminal } = identity;
    const st = s.hcState();
    st.terminals.push({ ...term("t100", { cwd: s.project }), created_ms: 2 });
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
    const file = join(s.app, "automagik-herdr/workers.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const teamInfo = statSync(p.home, { bigint: true });
    const row = startRow({ ...identity, botId: ID.dev, skillTeam: { path: p.home, dev: String(teamInfo.dev), ino: String(teamInfo.ino) } });
    writeFileSync(file, JSON.stringify(row) + "\n", { mode: LEDGER_MODE });
    if (duplicate) appendFileSync(file, JSON.stringify(row) + "\n");
    if (ended) appendFileSync(file, JSON.stringify(endRow({ ...identity, reason: "finished" })) + "\n");
    chmodSync(p.home, 0o000);
    try {
      const selfOnly = /Only a verified live local worker/;
      const env = skillClock(s);
      skillRefusal(s, "notes", terminal, selfOnly, 2, env);
      const list = s.cli(["skill"], { from: terminal, env });
      assert.equal(list.code, 2, list.err);
      assert.equal(list.out, "");
      assert.match(list.err, selfOnly);
      assert.doesNotMatch(list.err, /Bot skills at|Permission denied/);
      if (label === "C3 reused" || label === "C4 stale core") {
        assert.ok(s.calls().filter(args => args[0] === "get" && args[1] === terminal).length >= 4, "both calls rechecked the pane");
      }
    } finally { chmodSync(p.home, 0o755); }
  });
});

test("#2085 C5/C6: direct Hermes and unknown templates get no catalog or binding", t => {
  const s = scene(t);
  publishSkills(s);
  exe(join(s.root, "bin", "hermes"), "#!/bin/sh\nexit 0\n");
  for (const [label, options, tail] of [["hermes", ["--agent", "hermes"], DONE_TAIL],
    ["unknown", ["--template", "mystery"], OWNER_TAIL]]) {
    const r = startForSkills(s, "fix/" + label, options);
    assert.equal(s.runs().at(-1).at(-1), "do it" + tail);
    assert.equal(Object.hasOwn(s.ledger().find(row => row.terminal === r.terminal), "skillTeam"), false);
    if (label === "unknown") assert.equal(r.warnings.filter(line => line.includes("won't receive its Bot's skills")).length, 1);
    skillRefusal(s, "notes", r.terminal, /was not started with its Bot's skills/, 2);
  }
});

test("#2085 C7: the first prompt refuses at its deadline when the held start row never lands", async t => {
  const s = scene(t);
  publishSkills(s);
  const resultOf = holdSkillLaunch(s, { neverLog: true });
  const launch = s.cli(["worker", "do it", "--branch", "fix/unlogged", "--json"], { env: {
    ...skillClock(s), AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: "10000",
  } });
  assert.equal(launch.code, null, launch.err);
  const result = await resultOf("t100");
  assert.deepEqual(result.first, { address: "t100", created: s.hcState().terminals.find(pane => pane.address === "t100").created_ms, bound: false });
  assert.equal(s.ledger().length, 0);
  assert.equal(result.load.code, 2, result.load.err);
  assert.equal(result.load.out, "");
  assert.match(result.load.err, /Only a verified live local worker/);
});

test("#2085 C8/C9/C10: explicit, empty and moved teams never fall back on load", t => {
  const s = scene(t);
  const a = publishSkills(s, { home: join(s.root, "team-a"), records: [skillRecord("notes", "MARK-A")],
    assignment: [{ name: "notes", mode: "automatic" }] });
  const b = publishSkills(s, { records: [skillRecord("notes", "MARK-B")], assignment: [{ name: "notes", mode: "automatic" }] });
  const from = startForSkills(s, "fix/team-a", [], { AUTOMAGIK_BOTS_HOME: a.home }).terminal;
  assert.equal(s.ledger().find(row => row.terminal === from).skillTeam.path, a.home);
  assert.equal(s.cli(["skill", "notes"], { from }).out, "MARK-A\n");
  const different = spawnSync(process.execPath, [CLI, "skill", "notes"], { cwd: s.project, encoding: "utf8",
    env: { ...s.env, HOME: b.home, AUTOMAGIK_BOTS_HOME: b.home, HC_TERMINAL_ID: from } });
  assert.equal(different.status, 0, different.stderr);
  assert.equal(different.stdout, "MARK-A\n");
  rmSync(a.snapshot);
  const empty = s.cli(["skill"], { from, env: { AUTOMAGIK_BOTS_HOME: b.home } });
  assert.equal(empty.code, 0, empty.err);
  assert.equal(empty.out, "");
  skillRefusal(s, "notes", from, /No skill named notes/);
  const second = startForSkills(s, "fix/empty-a", [], { AUTOMAGIK_BOTS_HOME: a.home }).terminal;
  assert.equal(s.runs().at(-1).at(-1), "do it" + OWNER_TAIL);
  assert.equal(s.ledger().find(row => row.terminal === second).skillTeam.path, a.home);
  skillRefusal(s, "notes", second, /No skill named notes/);

  renameSync(a.home, a.home + ".moved");
  publishSkills(s, { home: a.home, records: [skillRecord("notes", "MARK-REPLACEMENT")], assignment: [{ name: "notes", mode: "automatic" }] });
  skillRefusal(s, "notes", from, /team is no longer where this worker started/);
  const moved = s.cli(["skill"], { from });
  assert.equal(moved.code, 1);
  assert.equal(moved.out, "");
});

test("#2085 C12: exact stdout for typed, empty, JSON and reviewed imported bodies", t => {
  const s = scene(t);
  const content = "literal body 😀\nsecond line\n";
  const imported = "---\r\n# comment\r\nname: imported\r\ndescription: >\r\n  Folded\r\n  description\r\nlicense: MIT\r\n---\r\n\r\nimported body\r\n";
  const p = publishSkills(s, { records: [skillRecord("notes", content), skillRecord("empty", ""),
    skillRecord("imported", "imported body", "Folded description", imported)],
  assignment: ["notes", "empty", "imported"].map(name => ({ name, mode: "automatic" })) });
  const from = startForSkills(s, "fix/exact-body").terminal;
  const checks = [
    [["skill", "notes"], content + "\n"],
    [["skill", "empty"], "\n"],
    [["skill", "imported"], "imported body\n"],
    [["skill", "notes", "--json"], JSON.stringify({ name: "notes", content }, null, 2) + "\n"],
    [["skill", "empty", "--json"], JSON.stringify({ name: "empty", content: "" }, null, 2) + "\n"],
  ];
  for (const [args, expected] of checks) {
    const r = s.cli(args, { from });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(Buffer.from(r.out), Buffer.from(expected));
  }
  p.data.skills.imported.content = "changed";
  p.putLibrary();
  skillRefusal(s, "imported", from, /imported changed since its Bot's skills were published/);
});

test("#2085 C1 readiness: stale assignment and durable block suppress prompt, list and body", t => {
  const s = scene(t);
  const p = publishSkills(s);
  const from = startForSkills(s, "fix/current").terminal;
  const original = readFileSync(p.library);
  const check = (label, mutate) => {
    mutate(JSON.parse(original));
    startForSkills(s, "fix/" + label);
    assert.equal(s.runs().at(-1).at(-1), "do it" + OWNER_TAIL);
    const list = s.cli(["skill"], { from });
    assert.deepEqual([list.code, list.out, list.err], [0, "", ""]);
    skillRefusal(s, "notes", from, /No skill named notes/);
  };
  check("removed", data => { data.active[ID.dev].shift(); p.putLibrary(data); });
  check("blocked", data => { data.reviewBlocks[data.skills.notes.hash] = {}; p.putLibrary(data); });
  check("duplicate", data => { data.active[ID.dev].push(data.active[ID.dev][0]); p.putLibrary(data); });
  check("invalid-source", data => { data.skills.notes.source.kind = "unknown"; p.putLibrary(data); });
  const changed = JSON.parse(original);
  writeFileSync(p.library, original);
  assert.equal(s.cli(["skill", "notes"], { from }).out, SKILL_MARKER + "\n");
  changed.skills.notes.content = "edited body with original hash";
  p.putLibrary(changed);
  skillRefusal(s, "notes", from, /notes changed since its Bot's skills were published/);
  rmSync(p.snapshot);
  startForSkills(s, "fix/no-snapshot");
  assert.equal(s.runs().at(-1).at(-1), "do it" + OWNER_TAIL);
  startForSkills(s, "fix/another-bot", [], {}, "t4");
  assert.equal(s.runs().at(-1).at(-1), "do it" + OWNER_TAIL);
  p.putSnapshot(ID.cap);
  const badId = startForSkills(s, "fix/foreign-publication");
  assert.equal(s.runs().at(-1).at(-1), "do it" + OWNER_TAIL);
  assert.equal(badId.warnings.filter(line => line.includes(p.snapshot)).length, 1);
  assert.equal(badId.stderr.split("\n").filter(line => line.includes(p.snapshot)).length, 1);
});

function workerBarrier(s, command, program, condition) {
  const path = join(s.root, command + "-barrier.mjs");
  const entered = path + ".entered", release = path + ".release";
  writeFileSync(path, `
    import { spawnSync } from "node:child_process";
    import { existsSync, writeFileSync } from "node:fs";
    const args = process.argv.slice(2);
    if (${condition}) {
      writeFileSync(${JSON.stringify(entered)}, JSON.stringify(args));
      const deadline = Date.now() + 8000;
      while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      if (!existsSync(${JSON.stringify(release)})) throw new Error("barrier never released");
    }
    const r = spawnSync(${JSON.stringify(program[0])}, [...${JSON.stringify(program.slice(1))}, ...args], { stdio: "inherit" });
    process.exitCode = r.status ?? 1;
  `);
  exe(join(s.root, "bin", command), `#!/bin/sh\n# wraps ${program.join(" ")}\nexec "${process.execPath}" "${path}" "$@"\n`);
  return { entered, release: () => writeFileSync(release, "") };
}

async function reachBarrier(barrier) {
  for (let i = 0; i < 160 && !existsSync(barrier.entered); i++) await new Promise(resolve => setTimeout(resolve, 50));
  return JSON.parse(readFileSync(barrier.entered, "utf8"));
}

test("#2085 source round 1 P1: revive carries only an exact unended worker's team", async t => {
  for (const scenario of ["exact worker", "reused address", "foreign core", "duplicate start", "pre-ended", "different Bot", "label only"]) {
    await t.test(scenario, sub => {
      const s = scene(sub);
      bindIn(s, "t1", ID.dev, s.project);
      publishSkills(s);
      const { terminal } = startForSkills(s, "fix/revive-skills");
      const [source] = s.ledger();
      assert.equal(source.botId, ID.dev);
      assert.ok(source.skillTeam);
      const state = s.hcState();
      const parent = state.terminals.find(pane => pane.address === "t1");
      const worker = state.terminals.find(pane => pane.address === terminal);
      parent.foreground.argv = ["zsh"];
      worker.status.state = "idle";
      worker.screen = "> ";
      const unrelated = { ...term("t80", { cwd: s.project }), argv: ["claude"], parent: "t1", die_with_parent: true,
        labels: { "agent.session": "99999999-9999-4999-8999-999999999999" }, screen: "> " };
      state.terminals.push(unrelated);
      if (scenario === "reused address") worker.created_ms += 1;
      const rows = scenario === "label only" ? [] : [{ ...source }];
      if (scenario === "foreign core") rows[0].core = "foreign-core";
      if (scenario === "duplicate start") rows.push(source);
      if (scenario === "pre-ended") rows.push(endRow({ kind: "worker", terminal, core: source.core,
        createdMs: source.created_ms, reason: "finished" }));
      if (scenario === "different Bot") rows[0].botId = ID.cap;
      writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
      writeFileSync(join(s.app, "automagik-herdr/workers.jsonl"), rows.map(row => JSON.stringify(row) + "\n").join(""));

      const revived = s.cli(["revive", "--json"], { from: null, env: { AUTOMAGIK_HERDR_RESTART_STABLE_MS: "200" } });
      assert.equal(revived.code, 0, revived.err + revived.out);
      const result = revived.json().projects[0].results.find(row => row.bot === ID.dev);
      assert.equal(result.helpers.length, 2);
      const newPanes = s.hcState().terminals.filter(pane => pane.state === "live" && pane.parent === result.terminal);
      const replacement = newPanes.find(pane => pane.cwd === worker.cwd);
      assert.ok(replacement, "the worker-shaped helper was started again");
      assert.ok(newPanes.some(pane => pane.name === unrelated.name), "the unrelated helper was started again");
      const row = s.ledger().find(row => row.event === "start" && row.terminal === replacement.address);
      if (scenario !== "label only") assert.ok(row, "the existing worker ledger entry is still written");
      const load = s.cli(["skill", "notes"], { from: replacement.address, env: skillClock(s) });
      sub.diagnostic(JSON.stringify({ source: [source.core, terminal, worker.created_ms],
        replacement: [row?.core, replacement.address, replacement.created_ms], bound: Boolean(row?.skillTeam), load }));
      if (scenario === "exact worker") {
        assert.deepEqual([row.core, row.created_ms, row.botId, row.skillTeam],
          [source.core, replacement.created_ms, ID.dev, source.skillTeam]);
        assert.deepEqual([load.code, load.out], [0, SKILL_MARKER + "\n"], load.err);
      } else {
        assert.equal(row?.skillTeam, undefined, "the replacement must not acquire a skillTeam");
        assert.deepEqual([load.code, load.out], [2, ""]);
      }
    });
  }
});

test("#2085 source round 1 P2: a delayed start requires fresh status on the pinned socket", async t => {
  for (const [scenario, name] of [["unchanged core", "notes"], ["changed core, list", null],
    ["changed core, load", "notes"], ["cached proxy", "notes"]]) {
    await t.test(scenario, async sub => {
      const s = scene(sub);
      const publication = publishSkills(s);
      const terminal = "t100", createdMs = 42;
      const state = s.hcState();
      state.terminals.push({ ...term(terminal, { cwd: s.project }), created_ms: createdMs });
      writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
      const ledger = join(s.app, "automagik-herdr/workers.jsonl");
      mkdirSync(dirname(ledger), { recursive: true });
      writeFileSync(ledger, "", { mode: LEDGER_MODE });
      const info = statSync(publication.home, { bigint: true });
      const row = startRow({ kind: "worker", terminal, core: "fakecore0000", createdMs, botId: ID.dev,
        skillTeam: { path: publication.home, dev: String(info.dev), ino: String(info.ino) } });

      const preload = join(s.root, "delayed-skill.mjs");
      const observed = preload + ".observed", release = preload + ".release", teamRead = preload + ".team-read";
      const rpcLog = preload + ".rpc";
      writeFileSync(preload, `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const read = fs.readFileSync, lstat = fs.lstatSync;
        fs.readFileSync = function(path, ...args) {
          const value = read(path, ...args);
          if (path === ${JSON.stringify(ledger)} && !fs.existsSync(${JSON.stringify(observed)})) {
            fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify(String(value)));
            const deadline = Date.now() + 8000;
            while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < deadline) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            }
            if (!fs.existsSync(${JSON.stringify(release)})) throw new Error("start row was never released");
          }
          return value;
        };
        fs.lstatSync = function(path, ...args) {
          if (typeof path === "string" && path.startsWith(${JSON.stringify(publication.home)})) {
            fs.writeFileSync(${JSON.stringify(teamRead)}, "team was inspected");
          }
          return lstat(path, ...args);
        };
        syncBuiltinESMExports();
      `);
      const env = { NODE_OPTIONS: "--import=" + preload, HC_FAKE_RPC_LOG: rpcLog };
      let proxy;
      if (scenario === "cached proxy") {
        const dir = shortSocketDir(sub, "skill-proxy-");
        env.HC_SOCKET = join(dir, "proxy.sock");
        env.HC_TERMINAL_SOCKET = env.HC_SOCKET;
        env.AUTOMAGIK_HERDR_TEST_ROOTS = s.env.AUTOMAGIK_HERDR_TEST_ROOTS + ":" + dir;
        proxy = await startOneShotTransportServer(sub, env.HC_SOCKET, { v: 1, terminal, core: { id: row.core } }, { status: null });
      }
      const pending = s.cliAsync(["skill", ...(name ? [name] : [])], { from: terminal, env });
      try {
        assert.equal(await reachBarrier({ entered: observed }), "", "first read observed an empty ledger");
        if (proxy) assert.equal(proxy.calls("proxy.workerTransport"), 1);
        else assert.deepEqual(readJsonLines(rpcLog).filter(call => call.method === "server.status").map(call => call.socket), [s.env.HC_SOCKET]);
        state.core = { id: scenario.startsWith("changed") ? "replacement-core" : row.core };
        writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
        writeFileSync(ledger, JSON.stringify(row) + "\n");
      } finally { writeFileSync(release, ""); }
      const result = await pending;
      const statusSockets = proxy ? null : readJsonLines(rpcLog).filter(call => call.method === "server.status").map(call => call.socket);
      const readTeam = existsSync(teamRead);
      sub.diagnostic(JSON.stringify({ terminal, createdMs, initialCore: row.core, currentCore: state.core.id,
        statusProbes: statusSockets?.length ?? proxy.calls("server.status"), readTeam, result }));
      if (scenario === "unchanged core") {
        assert.deepEqual(result, { code: 0, out: SKILL_MARKER + "\n", err: "" });
        assert.equal(readTeam, true);
      } else {
        assert.deepEqual([result.code, result.out, readTeam], [2, "", false]);
        assert.match(result.err, /Only a verified live local worker/);
        if (statusSockets) assert.ok(statusSockets.length >= 2 && statusSockets.every(socket => socket === s.env.HC_SOCKET));
        else assert.equal(proxy.calls("proxy.workerTransport"), 1, "the cached identification was only used at startup");
      }
    });
  }
});

// Vary only the fake hc replies for this helper, keeping the scene's socket and other calls.
function reviveDestination(s, worker, scenario) {
  const preload = join(s.root, "revive-destination.mjs");
  const trace = join(s.root, "revive-destination.json");
  writeFileSync(preload, `
    import fs from "node:fs";
    if (process.argv[1] === ${JSON.stringify(FAKE_HC)}) {
      const [verb, address] = process.argv.slice(2);
      const scenario = ${JSON.stringify(scenario)};
      const trace = ${JSON.stringify(trace)};
      const name = ${JSON.stringify(worker.name)};
      const nameAt = process.argv.indexOf("--name");
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = function (text, ...args) {
        if (verb === "run" && nameAt >= 0 && process.argv[nameAt + 1] === name) {
          const reply = JSON.parse(text);
          const pane = JSON.parse(fs.readFileSync(process.env.HC_FAKE_STATE, "utf8")).terminals
            .find(pane => pane.address === reply.address);
          if (!scenario.startsWith("omitted")) reply.created_ms = pane.created_ms;
          fs.writeFileSync(trace, JSON.stringify({ reply, generation: pane.created_ms, gets: 0 }));
          return write(JSON.stringify(reply) + "\\n", ...args);
        }
        if (verb === "get" && fs.existsSync(trace)) {
          const record = JSON.parse(fs.readFileSync(trace, "utf8"));
          if (address === record.reply.address) {
            const pane = JSON.parse(text);
            record.gets++;
            if (scenario.endsWith("readiness") && record.gets >= 2) pane.created_ms++;
            if (scenario === "omitted unverified first lookup" && record.gets === 1) delete pane.created_ms;
            if (scenario === "wrong owner") pane.labels[${JSON.stringify(WORKER_OF_LABEL)}] = ${JSON.stringify(ID.cap)};
            if (scenario === "wrong parent") pane.parent = "t4";
            if (scenario === "wrong worktree") pane.cwd = ${JSON.stringify(s.project)};
            if (scenario === "wrong name") pane.name = "other-name";
            record.lastGeneration = pane.created_ms;
            fs.writeFileSync(trace, JSON.stringify(record));
            return write(JSON.stringify(pane) + "\\n", ...args);
          }
        }
        return write(text, ...args);
      };
    }
  `);
  return { preload: "--import=" + preload, observed: () => JSON.parse(readFileSync(trace, "utf8")) };
}

test("#2085 source exception P1: revive grants skills only to the intended destination", async t => {
  for (const scenario of ["reported exact", "omitted exact", "reported changed during readiness", "omitted changed during readiness",
    "omitted unverified first lookup", "wrong owner", "wrong parent", "wrong worktree", "wrong name"]) {
    await t.test(scenario, sub => {
      const s = scene(sub);
      bindIn(s, "t1", ID.dev, s.project);
      const { terminal } = startForSkills(s, "fix/revive-destination");
      const [source] = s.ledger();
      // This binding is a synthetic ledger value. The fixture has no team folder or body.
      const skillTeam = { path: join(s.root, "synthetic-team"), dev: "1", ino: "2" };
      writeFileSync(join(s.app, "automagik-herdr/workers.jsonl"), JSON.stringify({ ...source, skillTeam }) + "\n");
      const state = s.hcState();
      const parent = state.terminals.find(pane => pane.address === "t1");
      const worker = state.terminals.find(pane => pane.address === terminal);
      parent.foreground.argv = ["zsh"];
      worker.status.state = "idle";
      worker.screen = "> ";
      writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));

      const fixture = reviveDestination(s, worker, scenario);
      const revived = s.cli(["revive", "--json"], { from: null, env: {
        NODE_OPTIONS: fixture.preload, AUTOMAGIK_HERDR_RESTART_STABLE_MS: "200",
      } });
      assert.equal(revived.code, 0, revived.err + revived.out);
      const result = revived.json().projects[0].results.find(row => row.bot === ID.dev);
      const helper = result.helpers.find(helper => helper.name === worker.name);
      assert.equal(helper?.outcome, "fresh", revived.out);
      const observed = fixture.observed();
      const replacement = s.hcState().terminals.find(pane => pane.address === observed.reply.address);
      assert.equal(replacement?.parent, result.terminal);
      assert.equal(replacement.state, "live");
      const row = s.ledger().find(row => row.event === "start" && row.terminal === replacement.address);
      assert.deepEqual([row.kind, row.botId, row.core, row.project, row.worktree, row.branch, row.agent],
        [source.kind, source.botId, source.core, source.project, source.worktree, source.branch, source.agent]);
      const changedDuring = scenario.includes("during readiness");
      assert.equal(row.created_ms, observed.generation + Number(changedDuring));
      sub.diagnostic(JSON.stringify({ ...observed, ledgerGeneration: row.created_ms, bound: Boolean(row.skillTeam) }));
      if (scenario.endsWith("exact")) {
        assert.deepEqual(row.skillTeam, skillTeam);
      } else {
        // The matched baseline stops at this assertion before any list or load.
        assert.equal(row.skillTeam, undefined, "only the intended replacement may get the synthetic binding");
        if (changedDuring) {
          const env = { NODE_OPTIONS: fixture.preload };
          for (const args of [["skill"], ["skill", "notes"]]) {
            const refused = s.cli(args, { from: replacement.address, env });
            assert.deepEqual([refused.code, refused.out], [2, ""], refused.err);
            assert.match(refused.err, /was not started with its Bot's skills/);
          }
        }
      }
    });
  }
});

test("#2085 source exception P2: only omitted or live pane state is compatible", async t => {
  for (const [label, state, finished, generation] of [
    ["omitted", undefined, undefined, 1],
    ["live", "live", undefined, 1],
    ["nonlive", "finished", undefined, 1],
    ["finished marker", undefined, 2, 1],
    ["other generation", undefined, undefined, 2],
  ]) await t.test(label, sub => {
    const s = scene(sub);
    publishSkills(s);
    const { terminal } = startForSkills(s, "fix/pane-state");
    assert.ok(s.ledger().find(row => row.terminal === terminal).skillTeam);
    const current = s.hcState();
    const pane = current.terminals.find(pane => pane.address === terminal);
    Object.assign(pane, { state, finished_ms: finished, created_ms: pane.created_ms + generation - 1 });
    writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(current));
    const results = [["skill"], ["skill", "notes"]]
      .map(args => s.cli(args, { from: terminal, env: skillClock(s) }))
      .map(({ code, out, err }) => ({ code, out, err }));
    sub.diagnostic(JSON.stringify({ state: state ?? "omitted", finished, generationMatches: generation === 1, results }));
    if (label === "omitted" || label === "live") {
      assert.deepEqual(results, [
        { code: 0, out: `notes: ${SKILL_DESCRIPTION}\n`, err: "" },
        { code: 0, out: SKILL_MARKER + "\n", err: "" },
      ]);
    } else {
      for (const { code, out, err } of results) {
        assert.deepEqual([code, out], [2, ""]);
        assert.match(err, /Only a verified live local worker/);
      }
    }
  });
});

test("#2085 readiness note 3: revoke before the run handoff while worktree setup holds the lock", async t => {
  for (const template of [null, "dev-sol"]) await t.test(template ?? "direct", async sub => {
    const s = scene(sub);
    const p = publishSkills(s);
    const gitPath = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const barrier = workerBarrier(s, "git", [gitPath], 'args[0] === "worktree" && args[1] === "add"');
    const args = ["worker", "do it", "--branch", "fix/revoked", "--json", ...(template ? ["--template", template] : [])];
    const launch = s.cliAsync(args);
    try {
      await reachBarrier(barrier);
      assert.equal(s.runs().length, 0);
      assert.ok(readdirSync(join(s.app, "automagik-herdr")).some(name => /^worktree-.*\.lock$/.test(name)));
      p.data.active[ID.dev].shift();
      p.putLibrary();
    } finally { barrier.release(); }
    const started = await launch;
    assert.equal(started.code, 0, started.err);
    const run = s.runs().at(-1);
    assert.equal(run.at(-1), "do it" + OWNER_TAIL);
    if (template) assert.deepEqual(run.slice(-2), [template, "do it" + OWNER_TAIL]);
  });
});

test("#2085 readiness note 3: first-message delivery rechecks the pane and revocable publication", async t => {
  for (const change of ["valid", "remove", "generation", "core"]) await t.test(change, async sub => {
    const s = scene(sub);
    const p = publishSkills(s);
    exe(join(s.root, "bin", "kimi"), "#!/bin/sh\nexit 0\n");
    const barrier = workerBarrier(s, "hc", [process.execPath, FAKE_HC], 'args[0] === "wait" && args[1] === "t100"');
    const launch = s.cliAsync(["worker", "do it", "--agent", "kimi", "--branch", "fix/message", "--json"]);
    try {
      await reachBarrier(barrier);
      const row = s.ledger().find(row => row.terminal === "t100");
      assert.equal(row.skillTeam.path, p.home);
      assert.equal(row.core, "fakecore0000");
      const state = s.hcState();
      const pane = state.terminals.find(row => row.address === "t100");
      assert.equal(row.created_ms, pane.created_ms);
      assert.equal(s.runs()[0].at(-1), "kimi");
      assert.equal(state.sent, undefined);
      if (change === "remove") {
        p.data.active[ID.dev].shift();
        p.putLibrary();
      } else if (change === "generation") {
        pane.created_ms += 1;
        writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
      } else if (change === "core") {
        writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...state, core: { id: "othercore" } }));
      }
    } finally { barrier.release(); }
    const result = await launch;
    assert.equal(result.code, 0, result.err);
    const sent = s.calls().filter(args => args[0] === "send");
    if (change === "generation" || change === "core") {
      assert.deepEqual(sent, []);
      assert.match(result.err, /started without its task.*Could not (identify|verify)/);
    } else {
      const block = change === "valid" ? `\n\n${SKILL_HEADING}\nnotes: ${SKILL_DESCRIPTION}` : "";
      assert.deepEqual(sent, [["send", "t100", "do it" + block + OWNER_TAIL]]);
    }
  });
});

const C11_HEAD = "Your skills: run am skill to list them.";
const C11_DESCRIPTION = "x".repeat(180);
const c11Names = ["skill00", "skill01", "skill02", "skill03"];
const c11Line = name => `${name}: ${C11_DESCRIPTION}`;
const c11Catalog = count => count === 0 ? C11_HEAD : [SKILL_HEADING, ...c11Names.slice(0, count).map(c11Line),
  ...(count === 4 ? [] : [`${4 - count} more: run am skill to list them all.`])].join("\n");
const c11Word = (task, count) => task + (count < 0 ? "" : "\n\n" + c11Catalog(count)) + OWNER_TAIL;

function c11Scene(t) {
  const s = scene(t);
  publishSkills(s, { records: c11Names.map(name => skillRecord(name, "body of " + name, C11_DESCRIPTION)),
    assignment: c11Names.map(name => ({ name, mode: "automatic" })) });
  const budget = join(s.root, "arg-max"), audit = join(s.root, "exec-audit.jsonl");
  writeFileSync(budget, "2097152\n");
  exe(join(s.root, "bin", "getconf"), `#!/bin/sh\ncase "$1" in ARG_MAX) cat "${budget}";; PAGESIZE) printf '4096\\n';; *) exit 1;; esac\n`);
  const preload = join(s.root, "exec-audit.mjs");
  writeFileSync(preload, `
    import cp from "node:child_process";
    import fs from "node:fs";
    import { basename } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const original = cp.execFile;
    const rename = fs.renameSync;
    const log = value => fs.appendFileSync(${JSON.stringify(audit)}, JSON.stringify(value) + "\\n");
    if (process.argv[1] === ${JSON.stringify(CLI)}) {
      cp.execFile = function (command, args, opts, callback) {
        if (basename(command) === "git" && args[0] === "worktree" && args[1] === "add") log({ setup: "worktree" });
        if (basename(command) === "hc" && args[0] === "run") {
          const env = Object.entries(opts.env).filter(([, value]) => value !== undefined);
          const bytes = value => Buffer.byteLength(value) + 1;
          const frame = 2048 + bytes(command) * 2 + 8 * (env.length + 3)
            + env.reduce((sum, [key, value]) => sum + bytes(key + "=" + value), 0)
            + args.reduce((sum, word) => sum + bytes(word) + 8, 0);
          log({ args, frame, maxWord: Math.max(...args.map(bytes), ...env.map(([key, value]) => bytes(key + "=" + value))) });
          if (process.env.SKILL_SPAWN_MODE === "size" && args.at(-1).includes(${JSON.stringify(SKILL_HEADING)})) {
            throw Object.assign(new Error("spawn E2BIG"), { code: "E2BIG", errno: -7, syscall: "spawn" });
          }
        }
        return original(command, args, opts, callback);
      };
      fs.renameSync = function (from, to) {
        if (typeof to === "string" && to.endsWith("/.claude/settings.local.json")) log({ setup: "hook" });
        return rename(from, to);
      };
      syncBuiltinESMExports();
    }
  `);
  return { s, budget, audit, env: { NODE_OPTIONS: "--import=" + preload } };
}

test("#2085 C11: fit the full, shortened, compact and original serialized argv", async t => {
  if (process.platform !== "linux") return t.skip("Linux per-word limit");
  const { s, env } = c11Scene(t);
  const cases = [[900, 4], [500, 2], [240, 0], [40, -1]];
  assert.deepEqual([4, 3, 2, 1, 0].map(n => Buffer.byteLength(c11Word("x", n)) - Buffer.byteLength(c11Word("x", -1))),
    [807, 656, 466, 276, 41]);
  for (const [margin, tier] of cases) await t.test("margin " + margin, () => {
    const available = 131071 - margin - Buffer.byteLength(OWNER_TAIL);
    const task = "界".repeat(Math.floor(available / 3)) + "x".repeat(available % 3);
    const original = c11Word(task, -1);
    assert.equal(Buffer.byteLength(original), 131071 - margin);
    const result = s.cli(["worker", task, "--branch", "fix/fit-" + margin, "--json"], { env });
    assert.equal(result.code, 0, result.err);
    const frame = s.runs().at(-1);
    assert.ok(frame.slice(frame.indexOf("--") + 1).find(word => word.startsWith("PATH=")).includes(KILL_GUARD_DIR));
    assert.equal(frame.at(-1), c11Word(task, tier));
    for (const larger of [4, 3, 2, 1, 0].filter(n => n > tier)) assert.ok(Buffer.byteLength(c11Word(task, larger)) > 131071);
    const list = s.cli(["skill"], { from: result.json().terminal });
    assert.equal(list.code, 0, list.err);
    assert.equal(list.out, c11Names.map(c11Line).join("\n") + "\n");
  });
});

test("#2085 C11: aggregate-only pressure applies to the actual serialized argv and environment", t => {
  const { s, budget, audit, env } = c11Scene(t);
  writeFileSync(budget, "unavailable\n");
  startForSkills(s, "fix/base-z", [], env);
  const original = readJsonLines(audit).filter(row => row.args).at(-1);
  assert.equal(original.args.at(-1), c11Word("do it", -1));
  const max = original.frame + 500;
  writeFileSync(budget, max + "\n");
  startForSkills(s, "fix/case-z", [], env);
  const selected = readJsonLines(audit).filter(row => row.args).at(-1);
  assert.equal(selected.args.at(-1), c11Word("do it", 2));
  assert.equal(selected.frame - original.frame, 466);
  assert.ok(selected.frame <= max && original.frame + 656 > max && original.frame + 807 > max);
  assert.ok(selected.maxWord < 4096, "per-word fit has excess room");
});

test("#2085 C11: only definite pre-spawn E2BIG retries exact original argv after one setup", async t => {
  for (const mode of ["size", "child", "timeout"]) await t.test(mode, sub => {
    const { s, audit, env } = c11Scene(sub);
    if (mode === "child") {
      exe(join(s.root, "bin/hc"), `#!/bin/sh\n# ${FAKE_HC}\nif [ "$1" = run ]; then printf 'spawn E2BIG\\n' >&2; exit 1; fi\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
    } else if (mode === "timeout") {
      writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), runDelayBeforeMs: 900 }));
    }
    const r = s.cli(["worker", "do it", "--agent", "claude", "--branch", "fix/spawn", "--json"], {
      env: { ...env, SKILL_SPAWN_MODE: mode, AUTOMAGIK_HERDR_HC_RUN_TIMEOUT_MS: mode === "timeout" ? "200" : "30000" },
    });
    const events = readJsonLines(audit);
    const attempts = events.filter(event => event.args).map(event => event.args);
    assert.deepEqual(events.filter(event => event.setup).map(event => event.setup), ["worktree", "hook"]);
    assert.equal(attempts[0].at(-1), c11Word("do it", 4));
    if (mode === "size") {
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(attempts, [attempts[0], [...attempts[0].slice(0, -1), c11Word("do it", -1)]]);
      assert.deepEqual(s.runs(), attempts.slice(1));
      assert.equal(s.ledger().filter(row => row.event === "start").length, 1);
    } else {
      assert.equal(r.code, 1, r.err);
      assert.equal(attempts.length, 1);
      assert.match(r.err, mode === "child" ? /spawn E2BIG/ : /didn't answer within/);
      assert.equal(s.ledger().filter(row => row.event === "start").length, 0);
    }
  });
});
