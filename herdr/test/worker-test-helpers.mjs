// Shared helpers and scratch scenes for the automagik-herdr worker test suites.
import { startFakeCore as startStatusCore } from "./fake-core.mjs";
import net from "node:net";
import { once } from "node:events";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { CLAUDE_PERSON_SETTINGS } from "../mods/am-sidebar/models.js";
import { GUARD_DIR, readLedger, KILL_GUARD_DIR } from "../mods/am-sidebar/workers.js";
import { approveProject } from "../mods/am-sidebar/approved.js";
import { stableRunnerText } from "../mods/am-sidebar/dshTui.mjs";
import { privateFixtureHome } from "./login-fixture.mjs";
import { startProxy } from "../mods/am-sidebar/hcProxy.mjs";
import { inProcessCommand } from "./in-process-command.mjs";
import { startFakeCore } from "./fake-hc-core.mjs";
import { readJsonLines } from "./log-lines.mjs";
import { main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { assertScratchProject, scratchProject, scratchRoot, shortSocketDir } from "./scratch-project.mjs";

export const createHashOf = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export const CLI = new URL("../mods/am-sidebar/bin/automagik-herdr.mjs", import.meta.url).pathname;

export const FAKE_REPORT_PS = new URL("./worker-report-processes.mjs", import.meta.url).href;

export const FAKE_HC = new URL("./fake-hc.mjs", import.meta.url).pathname;

export const FAKE_APP = new URL("./fake-herdr-app.mjs", import.meta.url).pathname;

export const ID = { main: "b-aaaaaaaaaa", cap: "b-bbbbbbbbbb", dev: "b-cccccccccc", stray: "b-zzzzzzzzzz" };

// Bot login generations as ACP writes them (#1527): v4 UUIDs, one per vendor generation.
export const GEN = {
  claude1: "11111111-1111-4111-8111-111111111111",
  codex1: "22222222-2222-4222-8222-222222222222",
  codex2: "44444444-4444-4444-8444-444444444444",
};

export const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

export const gitBin = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

export const exe = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); };

/**
 * The attach ledger a test writes by hand is the owner's alone, as attach writes it: set here, not
 * left to the umask, or a umask-002 host makes it 0664 and the worker refuses it (#578).
 */
export const LEDGER_MODE = 0o600;

export const bot = (id, kind, extra = {}) => ({ id, name: `Bot ${id.slice(2, 4)}`, kind, look: { character: "star", colour: "blue" }, role: "r", instructions: "i", agent: "claude", ...extra });

export const team = (extra = {}) => ({
  version: 1,
  categories: [],
  bots: [
    bot(ID.main, "main", { name: "Genie" }),
    bot(ID.cap, "member", { name: "Captain", agent: "codex", worker: { model: "gpt-5.5", effort: "high" } }),
    bot(ID.dev, "member", { name: "Dev", worker: { agent: "codex", model: "gpt-5.5", effort: "medium" } }),
  ],
  ...extra,
});

export const term = (address, { bot: b, cwd }) => ({ address, name: address, cwd, state: "live", parent: null, created_ms: 1,
  labels: b ? { bot: b } : {}, foreground: { argv: ["claude"], cwd, pid: 4000 }, status: { app: "claude-code", state: "idle" } });

/**
 * ACP's generation record for a scratch scene (#1527): `generation.json` beside a pointer, with
 * both vendors' generations and one sequence. The launch's pointer only needs its folder.
 */
export function generationRecord(root, { sequence, claude = null, codex = null }) {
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
export function scene(t, { file = team(), branch = "main", briefing = true, templates = TEMPLATES } = {}) {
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
export const TEMPLATES = [
  { name: "dev-sol", command: 'env PATH="$HOME/.bun/bin:$PATH" codex -c model_provider=proxy -m gpt-6.1-sol -c model_reasoning_effort=high' },
  { name: "opus-rev", command: "claude --dangerously-skip-permissions --model claude-opus-5-5" },
  { name: "mystery", command: "./run-something.sh" },
];

/** What `hc run` runs after `--`, as raw words. */
export const runArgv = (args) => withoutDone(args.slice(args.indexOf("--") + 1));

/** A template run: no `--`; the template and the task follow the last option (`--parent P`). */
export const templateArgv = (args) => {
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
export const freshClaude = (words) => {
  const i = words.indexOf("--session-id");
  if (i < 0) return words;
  assert.match(words[i + 1] ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(words.lastIndexOf("--session-id"), i, "one --session-id");
  return [...words.slice(0, i), ...words.slice(i + 2)];
};

// #1558: a Claude launch's person-feature settings are pinned by person-features.test.mjs; the
// worker tests compare the rest of the launch.
export const withoutPerson = (words) => {
  const i = words.indexOf("--settings");
  return i < 0 || words[i + 1] !== CLAUDE_PERSON_SETTINGS ? words : [...words.slice(0, i), ...words.slice(i + 2)];
};

export const DONE_LINE = "Before you report done: commit or discard every change you made and leave the worktree "
  + "clean (`git status --porcelain` prints nothing).\n"
  + "Write your final report to a .md file in the system temp folder, then run "
  + "`am worker done --report <file>`.\n"
  + "If you cannot finish, write what is blocking you and run "
  + "`am worker done --report <file> --state blocked`.";

// #2057: the needs-owner rule every non-Hermes worker task carries before the done line,
// written out (never imported), so a wording change shows here.
export const OWNER_LINE = "Waiting on the person: when you end your turn because only the person can unblock you (a "
  + "question or a choice, not a permission prompt), ask it in your reply and also mark your own "
  + "pane so the Herdr sidebar shows a Question, with a short paraphrase in single quotes and no "
  + "apostrophe, e.g. `hc label \"$HC_TERMINAL_ID\" 'automagik-herdr.needs-owner=Which release should "
  + "ship?'`. For each new question, set it again with the new paraphrase. Clear it with `hc label "
  + "\"$HC_TERMINAL_ID\" automagik-herdr.needs-owner=` as soon as you work again or the question is "
  + "withdrawn. A question your lead bot can answer: ask it in your reply, without the label. If "
  + "HC_TERMINAL_ID is unset or hc refuses, just ask in your reply.";

export const TAIL = `${OWNER_LINE}\n\n${DONE_LINE}`;

export const withoutDone = (words) => words.map((w) => typeof w === "string" && w.endsWith(`\n\n${TAIL}`)
  ? w.slice(0, -(TAIL.length + 2)) : w);

export const after = (args) => {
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
export const afterLogin = (args) => {
  const argv = runArgv(args);
  assert.equal(argv[0], "/usr/bin/env", JSON.stringify(argv));
  let i = 1;
  while (i < argv.length && (argv[i] === "-u" || /^[A-Z_][A-Z0-9_]*=/.test(argv[i]))) i += argv[i] === "-u" ? 2 : 1;
  return withoutPerson(argv.slice(i));
};

export const labelsOf = (args) => args.flatMap((a, i) => (args[i - 1] === "--label" ? [a] : []));

/** A window whose space sp-bot shows a shell (t2, tab tb-a), the bot's pane (t1, tab tb-bot) and t3 (tab tb-c). */
export const botWindow = (extra = {}) => ({ spaces: [{ id: "sp-bot", name: "proj", folder: "/p", machine: null, active: true, tabs: [
  { id: "tb-a", name: "1", active: false, terminals: [{ terminal: "t2", pane: "p2" }] },
  { id: "tb-bot", name: "Dev", active: true, terminals: [{ terminal: "t1", pane: "p1" }] },
  { id: "tb-c", name: "3", active: false, terminals: [{ terminal: "t3", pane: "p3" }] }] }], ...extra });

export const labelBot = (s, labels) => {
  const st = s.hcState();
  Object.assign(st.terminals.find((x) => x.address === "t1").labels, labels);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
};

export function doneScene(t, { file, branch: startBranch = "fix/report", task } = {}) {
  const s = scene(t, file ? { file } : {});
  // The retirement helper requires the core's durable bindings.
  bindIn(s, "t1", ID.dev, s.project);
  bindIn(s, "t4", ID.cap, s.project);
  const start = s.cli(["worker", "finish", "--branch", startBranch, ...(task ? ["--task", task] : []), "--json"]);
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

/** The ae/2 facts in an app home (RFC 0055 (b)), every day file's lines in order, each with its file's name. */
export function readFacts(app) {
  const dir = join(app, "automagik-herdr", "facts");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean)
    .map((line) => ({ file, ...JSON.parse(line) })));
}

export function patchWorkerPaneCommand(s, terminal, patch) {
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

// ---- #1262: hc's first-status wait outlasts the old 15 s program timeout ----

/** Puts `fields` on the scene's fake-hc state (a template that reports no status, say). */
export const hcStateExtra = (s, fields) => {
  const st = s.hcState();
  Object.assign(st, fields);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
};

export const worker = (address, cwd, labels) => ({ ...term(address, { cwd }), labels });

/** Ties a scene terminal to a bot in the attach ledger, as attach writes it (#57's row shape). */
export function bindIn(s, terminal, botId, project) {
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  const row = { v: 1, event: "attach", bot: botId, project, terminal, core: "fakecore0000", created_ms: 1,
    machine: null, at: new Date().toISOString(), by: "attach" };
  appendFileSync(join(s.app, "automagik-herdr/attach.jsonl"), `${JSON.stringify(row)}\n`, { mode: LEDGER_MODE });
}

// ---- #225: the bots file's warnings, the lock kept fresh, the check before the worktree ----
export async function awaitWorkerState(predicate, what) {
  const until = Date.now() + 15000;
  while (!predicate() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(predicate(), what);
}

export const fastNotice = { AUTOMAGIK_HERDR_LOCK_NOTICE_MS: "40" };

export const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- #567: a finished worker's created worktree is removed ----

/** The scene's project with a bare origin (a scratch folder) that has main, so a clean new worktree has nothing unpushed. */
export function withOrigin(s) {
  const origin = join(s.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git(s.project, "remote", "add", "origin", origin);
  git(s.project, "push", "-q", "origin", "main");
  git(s.project, "fetch", "-q", "origin");
  return origin;
}

export const PR = { project: "/p", branch: "fix/one", pr: 7, state: "OPEN", at: 0 };

// Refs #631: the real PATH guard plus a fake hc that forwards worker operations to the fixture proxy.
export async function proxyWorkerCli(t, { file } = {}) {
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

export async function startOneShotTransportServer(t, socketPath, result, {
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

export function workerBarrier(s, command, program, condition) {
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

export async function reachBarrier(barrier) {
  for (let i = 0; i < 160 && !existsSync(barrier.entered); i++) await new Promise(resolve => setTimeout(resolve, 50));
  return JSON.parse(readFileSync(barrier.entered, "utf8"));
}
