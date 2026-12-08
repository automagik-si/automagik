// Shared helpers and scratch scenes for the automagik-herdr CLI test suites.
import { inProcessCommand } from "./in-process-command.mjs";
import { startFakeCore } from "./fake-core.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { ledgerPath, readLedger } from "../mods/am-sidebar/workers.js";
import { CLAUDE_PERSON_SETTINGS, withoutBriefing } from "../mods/am-sidebar/models.js";
import { claudeSlug } from "../mods/am-sidebar/restart.js";
import { loginFixture } from "./login-fixture.mjs";
import { attachPath as attachFile, readAttach as readRows } from "../mods/am-sidebar/attach.js";
import { readJsonLines } from "./log-lines.mjs";
import { scratchProject, scratchRoot } from "./scratch-project.mjs";
import { chosenHomeWords } from "../mods/am-sidebar/agentHome.js";
import { envWords } from "../mods/am-sidebar/logins.js";

// ---- restart ----

// The replacement must keep its agent in front this long before the old pane ends (5s live).
process.env.AUTOMAGIK_HERDR_RESTART_STABLE_MS = "25";

// Start and Restart put each bot's briefing in its agent's command (models.js withBriefing);
// the tests on the rest of the command compare it with those words out.
export const strip = (words) => withoutBriefing("antigravity", withoutBriefing("codex", withoutBriefing("claude", words)));

// #1558: a Claude launch's person-feature settings are pinned by person-features.test.mjs; the
// tests here compare the other words, so this takes that one pair out (never another --settings).
export const withoutPerson = (words) => {
  const i = words.indexOf("--settings");
  return i < 0 || words[i + 1] !== CLAUDE_PERSON_SETTINGS ? words : [...words.slice(0, i), ...words.slice(i + 2)];
};

export const plain = (argv) => {
  const i = argv.indexOf("--");
  return withoutPerson(i < 0 ? strip(argv) : [...argv.slice(0, i + 1), ...strip(argv.slice(i + 1))]);
};

// #1125: Codex's launch mode, spelled out, and a Codex run's --add-dir grants taken apart from its
// other words (the tool-cache grants follow the runner's environment, so tests compare the words).
export const CODEX_MODE = ["--approve-for-me", "--disable", "hooks", "--no-daemon", "-c", "sandbox_workspace_write.network_access=true",
  "-c", "allow_login_shell=false"];

export const grantsApart = (words) => {
  const rest = [];
  const dirs = [];
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === "--add-dir") dirs.push(words[++i]);
    else rest.push(words[i]);
  }
  return { words: rest, dirs };
};

export const codexWords = (words) => grantsApart(words).words;

// #823: an Antigravity launch's own permission file, and its words without those two.
export const agySettingsPath = (s, botId, tail = "seat") => join(s.app, "automagik-herdr/agy-settings", `${botId}-${tail}.json`);

export const agyLaunchSettings = (words) => JSON.parse(readFileSync(words[words.indexOf("--settings") + 1], "utf8"));

export const withoutSettings = (words) => {
  const i = words.indexOf("--settings");
  return i < 0 ? words : [...words.slice(0, i), ...words.slice(i + 2)];
};

/**
 * A fresh Claude command's words with the `--session-id <uuid>` RFC 0021 adds checked and taken
 * out (exactly one, a UUID, last); any other command as it is.
 */
export const SID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const freshClaude = (words) => {
  const i = words.indexOf("--session-id");
  if (i < 0) return words;
  assert.match(words[i + 1] ?? "", SID_SHAPE);
  assert.equal(words.lastIndexOf("--session-id"), i, "one --session-id");
  return [...words.slice(0, i), ...words.slice(i + 2)];
};

export const CLI = new URL("../mods/am-sidebar/bin/automagik-herdr.mjs", import.meta.url).pathname;

// AUTOMAGIK_HERDR_TEST_RUNTIME=<bun or node path> runs the CLI with that runtime instead.
export const RUNTIME = process.env.AUTOMAGIK_HERDR_TEST_RUNTIME || process.execPath;

export const FAKE_HC = new URL("./fake-hc.mjs", import.meta.url).pathname;

export const FAKE_APP = new URL("./fake-herdr-app.mjs", import.meta.url).pathname;

export const FAKE_PGREP = new URL("./fake-pgrep.mjs", import.meta.url).pathname;

export const FAKE_AGY = new URL("./fake-agy.mjs", import.meta.url).pathname;

export const FAKE_GIT = new URL("./fake-git-trim.mjs", import.meta.url).pathname;

export const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

export const ID = { main: "b-aaaaaaaaaa", cap: "b-bbbbbbbbbb", dev: "b-cccccccccc", plan: "b-eeeeeeeeee" };

export const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

export const exe = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); };

/** A scratch world: a git project, a fake hc, a fake home and app home. `trimsGit`: a git whose
 * stdout is trimmed, as a Herdr exec would answer the rule (#626, #665). */
export function scene(t, { terminals = [], briefing = true, amPart = false, window = { down: true }, trimsGit = false, isGit = true } = {}) {
  const root = scratchRoot(t, "hb-cli-");
  const project = scratchProject(root, "proj", { isGit, commit: isGit });
  const bin = join(root, "bin");
  mkdirSync(bin);
  exe(join(bin, "hc"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  exe(join(bin, "herdr-app"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_APP}" "$@"\n`);
  // The spare shell's children: never the host's processes.
  exe(join(bin, "pgrep"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_PGREP}" "$@"\n`);
  if (trimsGit) exe(join(bin, "git"), `#!/bin/sh\nREAL_GIT="${REAL_GIT}" exec "${process.execPath}" "${FAKE_GIT}" "$@"\n`);
  exe(join(bin, "claude"), "#!/bin/sh\nexit 0\n");
  exe(join(bin, "codex"), "#!/bin/sh\nexit 0\n");
  // A stand-in agy (#793): its model table comes from the 1.5.3 fixture, never the host's CLI.
  exe(join(bin, "agy"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`);
  const agyLog = join(root, "agy.log");
  writeFileSync(agyLog, "");
  const home = join(root, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".config/herdr-app"), { recursive: true });
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ model: "sonnet" }));
  // The am part's installed store (RFC 0012), for a CLI-only host: no pack under the app home.
  if (amPart) {
    const store = join(home, ".automagik", "parts", "automagik.am", "current");
    mkdirSync(join(store, "bin"), { recursive: true });
    writeFileSync(join(store, "bin", "run.sh"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(store, "briefingEntry.mjs"), "// am's entry\n");
    writeFileSync(join(store, "briefing.mjs"), "// am's briefing\n");
  }
  const app = join(root, "app");
  mkdirSync(join(app, "mods/am-sidebar"), { recursive: true });
  if (briefing) writeFileSync(join(app, "mods/am-sidebar/briefing.mjs"), "// stand-in\n");
  const statePath = join(root, "hc.json");
  const logPath = join(root, "hc.log");
  writeFileSync(statePath, JSON.stringify({ terminals, next: 100 }));
  writeFileSync(logPath, "");
  const appState = join(root, "herdr-app.json"), appLog = join(root, "herdr-app.log");
  writeFileSync(appState, JSON.stringify(window));
  writeFileSync(appLog, "");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, HERDR_APP_HOME: app, HC_FAKE_STATE: statePath, HC_FAKE_LOG: logPath,
    HERDR_APP_FAKE_STATE: appState, HERDR_APP_FAKE_LOG: appLog, AUTOMAGIK_HERDR_TAB_WAIT_MS: "300", AGY_FAKE_LOG: agyLog, GIT_CEILING_DIRECTORIES: root };
  delete env.HC_TERMINAL_ID;
  const core = startFakeCore(t, { ...env, AUTOMAGIK_HERDR_TEST_ROOTS: root });
  Object.assign(env, { ...core.env });
  Object.assign(env, { HC_SOCKET: "", HC_SESSION: "" });
  delete env.HERMES_HOME; // a runner's own hermes home must not decide the hermes tests
  const cli = (args, { cwd = project, input, env: extra = {} } = {}) => {
    core.control({ ...env, ...extra });
    const r = spawnSync(RUNTIME, [CLI, ...args], { cwd, env: { ...env, ...extra }, input, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };
  const dispatch = async (args) => {
    core.control(env);
    const { code, stdout: out, stderr: err } = await inProcessCommand(() => main(args), { cwd: project, env });
    return { code, out, err, json: () => JSON.parse(out) };
  };
  const startCli = (args, { env: extra = {} } = {}) => {
    core.control({ ...env, ...extra });
    let child;
    const result = new Promise((resolve) => {
      child = execFile(RUNTIME, [CLI, ...args], { cwd: project, env: { ...env, ...extra }, encoding: "utf8" },
        (e, out, err) => resolve({ code: e ? e.code : 0, signal: e?.signal, out, err }));
    });
    return { child, result };
  };
  const cliAsync = (...args) => startCli(...args).result;
  const calls = () => readJsonLines(logPath);
  const agyCalls = () => readFileSync(agyLog, "utf8").split("\n").filter(Boolean);
  const hcState = () => JSON.parse(readFileSync(statePath, "utf8"));
  const appCalls = () => readJsonLines(appLog);
  const windowNow = () => JSON.parse(readFileSync(appState, "utf8"));
  const botsPath = join(project, ".herdr/bots.json");
  const bots = () => JSON.parse(readFileSync(botsPath, "utf8"));
  const seed = (file) => { mkdirSync(join(project, ".herdr"), { recursive: true }); writeFileSync(botsPath, `${JSON.stringify(file, null, 2)}\n`); };
  return { root, project, app, home, env, cli, dispatch, cliAsync, startCli, calls, agyCalls, hcState, appCalls, windowNow, bots, botsPath, seed };
}

export const bot = (id, kind, extra = {}) => ({ id, name: `Bot ${id.slice(2, 4)}`, kind, look: { character: "star", colour: "blue" }, role: "r", instructions: "i", agent: "claude", ...extra });

export const team = (extra = {}) => ({
  version: 1,
  categories: [{ id: "eng", title: "Engineering" }],
  bots: [
    bot(ID.main, "main", { name: "Genie" }),
    bot(ID.cap, "member", { name: "Captain", category: "eng" }),
    bot(ID.dev, "member", { name: "Dev", lead: ID.cap }),
    bot(ID.plan, "member", { name: "Studio", agent: undefined, planned: { wave: 3, note: "later" } }),
  ],
  ...extra,
});

/** An `hc get` answer for a terminal. */
export const term = (address, { bot: b, argv = ["claude"], cwd = "/x", app = "claude-code", state = "live", created = 1, parent = null, msg, status = "idle" } = {}) => ({
  address, name: address, cwd, state, parent, created_ms: created, labels: b ? { bot: b } : {},
  foreground: { argv, cwd }, status: { app, state: status, ...(msg ? { msg } : {}) },
});

export const runCall = (calls) => calls.find((c) => c[0] === "run");

/**
 * What an hc run call runs: the words after `--`, past the `/usr/bin/env PATH=…` every pane gets
 * (#213), a Claude pane's `-u CLAUDE_CONFIG_DIR` before it (the default login, #453) and every
 * other env word after PATH (a Hermes briefing's, the CLI's HERDR_APP_HOME, #650). `prefix` is
 * `/usr/bin/env` and that login pair when it is there, `env` the NAME=value words and `words` the
 * program on. A row that cares about an env word asserts `env`, so a lost or leaked one fails.
 */
export const agentParts = (run) => {
  const w = run.slice(run.indexOf("--") + 1);
  const at = w[1] === "-u" && w[2] === "CLAUDE_CONFIG_DIR" ? 3 : 1;
  if (w[0] !== "/usr/bin/env" || !w[at]?.startsWith("PATH=")) return { prefix: [], env: [], words: w };
  let i = at;
  while (i < w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i])) i += 1;
  // A sandboxed dsh-tui pane runs through the per-pane hc helper (#631 PR B): the agent's words
  // are after the helper's own `--`.
  let words = w.slice(i);
  const helper = words.findIndex((word) => /\/hcPane\.mjs$/.test(word));
  if (helper >= 0) {
    const cut = words.indexOf("--", helper);
    words = cut < 0 ? [] : words.slice(cut + 1);
  }
  return { prefix: w.slice(0, at), env: w.slice(at, i), words };
};

export const agentWords = (run) => agentParts(run).words;

export const labelCalls = (calls) => calls.filter((c) => c[0] === "label");

// ---- A16: pane labels ----
export const labelsIn = (s) => Object.fromEntries(s.hcState().terminals.map((x) => [x.address, x.labels]));

export const SID = "0f3c2a4e-1b2d-4c5e-9f60-718293a4b5c6";

export const SID2 = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

export const ledgerOf = (s) => readLedger(existsSync(ledgerPath(s.app)) ? readFileSync(ledgerPath(s.app), "utf8") : "");

export const attachOf = (s) => readRows(existsSync(attachFile(s.app)) ? readFileSync(attachFile(s.app), "utf8") : "").rows;

/** Genie's live pane t5 in the project, placed in sp9/tb3, with a Claude session and a squad. */
export function restartScene(t, { status = "idle", extra = [], session = SID, runAs, runScreen, paneArgv = null,
  window = { down: true }, placed = true } = {}) {
  const s = scene(t, { window });
  s.seed(team());
  const old = term("t5", { bot: ID.main, cwd: s.project, status });
  old.foreground.cwd = s.project;
  // A pane started with words the bot's definition may no longer name (hc get's launch argv).
  if (paneArgv) { old.argv = paneArgv; old.foreground.argv = paneArgv; }
  old.labels = { ...old.labels, role: "main", ...(placed ? { "herdr.space": "sp9", "herdr.tab": "tb3" } : {}),
    squad: "core", ...(session ? { "agent.session": session } : {}) };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [old, ...extra], next: 100, ...(runAs ? { runAs } : {}), ...(runScreen ? { runScreen } : {}) }));
  return s;
}

export const at = (calls, word, target) => calls.findIndex((c) => c[0] === word && (target === undefined || c[1] === target));

// #413: what codex leaves on its screen when a thread's model provider is gone.
export const CODEX_GONE = "Error: model provider example-proxy is no longer configured (modelProviderNotConfigured)";

export const CODEX_SCREEN = `$ codex resume 019a\n\x1b[31m${CODEX_GONE}\x1b[0m\n\n\u2500\u2500\u2500\u2500\n% \n`;

// ---- #328: two bots on one agent in one folder ----

/**
 * Genie (t5) and Captain (t9) on `agent` in the project folder; `labels`: each pane's agent.session
 * (null: none); `captain`: over Captain's hc get, null for no pane at all; `extra`: more terminals.
 */
export function shareScene(t, agent, { labels = [null, null], ledger = [], captain = {}, extra = [] } = {}) {
  const s = scene(t);
  const program = agent === "antigravity" ? "agy" : agent;
  if (agent !== "claude" && agent !== "codex") exe(join(s.root, "bin", program), "#!/bin/sh\nexit 0\n");
  const f = team();
  f.bots[0].agent = agent;
  f.bots[1].agent = agent;
  s.seed(f);
  const pane = (address, b, label, over = {}) => {
    const x = term(address, { bot: b, argv: [program], app: agent, cwd: s.project, ...over });
    if (label) x.labels = { ...x.labels, "agent.session": label };
    return x;
  };
  const terminals = [pane("t5", ID.main, labels[0]), ...(captain === null ? [] : [pane("t9", ID.cap, labels[1], captain)]), ...extra];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals, next: 100 }));
  if (ledger.length) {
    mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
    writeFileSync(ledgerPath(s.app), ledger.map((x) => `${JSON.stringify(x)}\n`).join(""));
  }
  return s;
}

/** A run's agent words without the briefing omp and its kin get at launch (models.js BRIEFING). */
export const ownWords = (run) => codexWords(plain(agentWords(run))).filter((w) => !w.includes("<herdr-bot>"));

/** Genie's restart in `s`: fresh, no --continue; its note. */
export const freshNote = (s) => {
  const r = s.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().mode, "fresh", r.err);
  assert.deepEqual(ownWords(runCall(s.calls())), ["omp"], "no --continue");
  return r.json().note;
};

export const fresh = freshNote;

// ---- restart #213: the old pane's folder, command and session; PATH; --tree ----

/** Captain on `agent` in pane t6 (hc get fields `over`), in project folder `cwd`, with an `omp` on PATH. */
export function captainScene(t, { agent = "omp", over = {}, extra = [], templates = null } = {}) {
  const s = scene(t);
  const f = team();
  f.bots[1].agent = agent;
  s.seed(f);
  exe(join(s.root, "bin", "omp"), "#!/bin/sh\nexit 0\n");
  const old = { ...term("t6", { bot: ID.cap, app: agent }), ...over };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [old, ...extra], next: 100, ...(templates ? { templates } : {}) }));
  return s;
}

export const runs = (s) => s.calls().filter((c) => c[0] === "run");

/** Genie in t5 with two helpers that end with it (a worker on omp, a template on omp) and a member bot that outlives it. */
export const SID3 = "3c3c3c3c-1b2d-4c5e-9f60-718293a4b5c6";

/** treeScene with `third`: a codex helper t10 ("probe", session SID3) in a third folder, after t7 and t8. */
export function treeScene(t, { workerStatus = "idle", third = false } = {}) {
  const s = restartScene(t);
  exe(join(s.root, "bin", "omp"), "#!/bin/sh\nexit 0\n");
  const wt1 = join(s.root, "proj.worktrees", "fix-213"), wt2 = join(s.root, "proj.worktrees", "review");
  mkdirSync(wt1, { recursive: true });
  mkdirSync(wt2, { recursive: true });
  const worker = { ...term("t7", { argv: ["bun", "/h/.bun/bin/omp", "--model=kimi/k3", "--thinking=high", "do the task"], app: "omp", cwd: wt1, parent: "t5", status: workerStatus }),
    name: "fix-213-dev", die_with_parent: true, argv: ["/usr/bin/env", "PATH=/x", "omp", "--model=kimi/k3", "--thinking=high", "do the task"],
    labels: { "worker.of": ID.main, branch: "fix/213", "worker.role": "dev", "worker.model": "kimi/k3", "worker.effort": "high" } };
  const reviewer = { ...term("t8", { argv: ["omp", "--auto-approve", "--model", "deepseek/flash"], app: "omp", cwd: wt2, parent: "t5" }),
    name: "rev-1", die_with_parent: true, argv: ["sh", "-c", "omp --auto-approve --model deepseek/flash"], template: "reviewer-flash",
    labels: { where: "Brain / review", "revive.agent": "omp", "revive.session": SID2 } };
  const member = { ...term("t9", { bot: ID.cap, parent: "t5" }), die_with_parent: false };
  const st = s.hcState();
  st.terminals.push(worker, reviewer, member);
  const wt3 = join(s.root, "proj.worktrees", "probe");
  if (third) {
    mkdirSync(wt3, { recursive: true });
    st.terminals.push({ ...term("t10", { argv: ["codex", "-m", "gpt-a"], app: "codex", cwd: wt3, parent: "t5" }), name: "probe", die_with_parent: true,
      argv: ["codex", "-m", "gpt-a"], labels: { "agent.session": SID3 } });
  }
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(ledgerPath(s.app), `${JSON.stringify({ event: "start", kind: "worker", terminal: "t7", pid: 1, botId: ID.main, task: "fix-213", branch: "fix/213",
    project: s.project, lead: ID.main, worktree: wt1, agent: "omp", model: "kimi/k3", effort: "high", template: null, role: "dev" })}\n`);
  return { s, wt1, wt2, wt3 };
}

export function managedTree(t, launch = ["codex"], status = "idle") {
  const s = restartScene(t, { status });
  const root = join(s.root, "acp", "cli-homes");
  const claude = loginFixture(t, root, "claude");
  const codex = loginFixture(t, root, "codex");
  const work = join(s.root, "reader-helper");
  mkdirSync(work);
  const state = s.hcState();
  state.terminals.push({ ...term("t8", { parent: "t5", cwd: work, argv: ["codex"], app: "codex" }),
    name: "reader-helper", die_with_parent: true, argv: launch });
  const save = () => writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  save();
  return { s, env: claude.env, claude, codex, state, save };
}

// ---- import (#232): a running hc team as bots ----

/** A seat: a live pane with an hc name, a squad label and an agent in front, run in `cwd`. */
export const seat = (address, name, squad, { argv = ["claude"], app = "claude-code", labels = {}, ...rest } = {}) => {
  const x = term(address, { argv, app, ...rest });
  x.name = name;
  x.labels = { ...(squad ? { squad } : {}), ...labels };
  return x;
};

/** Two squads, a pane with no agent in front, a worker, a finished pane and an unlabelled one. */
export const hcTeam = () => [
  term("t1", { bot: ID.main }),
  seat("t7", "runtime-cap", "runtime"),
  seat("t8", "runtime-dev", "runtime", { argv: ["codex"], app: "codex" }),
  seat("t9", "runtime-test", "runtime"),
  seat("t10", "infra-lead", "infra", { labels: { role: "captain" } }),
  seat("t11", "infra-review", "infra", { argv: ["codex"], app: "codex" }),
  seat("t12", "runtime-shell", "runtime", { argv: ["zsh"], app: null }),
  seat("t13", "runtime-helper", "runtime", { labels: { "worker.of": ID.main } }),
  seat("t14", "runtime-gone", "runtime", { state: "finished" }),
  seat("t20", "elsewhere", null),
];

/** A scene whose panes run in its project (a Claude seat's session must be the project's). */
export function importScene(t, terminals = hcTeam(), file = { version: 1, categories: [], bots: [bot(ID.main, "main", { name: "Genie" })] }) {
  const s = scene(t, { terminals });
  const st = s.hcState();
  for (const x of st.terminals) { x.cwd = s.project; x.foreground.cwd = s.project; }
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  s.seed(file);
  return s;
}

/** The scene's hc state, changed by `edit` and written back; a pane added runs in the project. */
export const hcEdit = (s, edit) => {
  const st = s.hcState();
  edit(st.terminals, (x) => st.terminals.find((y) => y.address === x));
  for (const x of st.terminals) { x.cwd = s.project; x.foreground.cwd = s.project; }
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
};

// ---- RFC 0021 delivery 3: the rows meter attribution needs (synthetic ids only) ----
export const rowsOf_ = (s, event) => ledgerOf(s).filter((x) => x.event === event);

export const seatRows = (s) => ledgerOf(s).filter((x) => x.event === "start" && x.kind === "seat");

// ---- #1411: a Codex bot's own reasoning effort and service tier ----

/** The fake home's Codex model list (what `--model` pins from), and its global config when given. */
export function codexHome(s, text = null) {
  mkdirSync(join(s.home, ".codex"), { recursive: true });
  writeFileSync(join(s.home, ".codex/models_cache.json"),
    JSON.stringify({ models: [{ slug: "gpt-6.1-sol" }, { slug: "gpt-6.1-terra" }, { slug: "gpt-6-astra" }] }));
  const config = join(s.home, ".codex/config.toml");
  if (text !== null) writeFileSync(config, text);
  return config;
}

// ---- #1556: restart a seat from a handoff at a context threshold ----

/** A Claude Code session log for `sid` in `cwd` under the scratch home's default login. */
export function seatTranscript(s, sid, messages, cwd = s.project) {
  const dir = join(s.home, ".claude/projects", claudeSlug(cwd));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sid}.jsonl`);
  writeFileSync(path, `${messages.map((m) => JSON.stringify(m)).join("\n")}\n`);
  return path;
}

export const assistantUsage = (input, read = 0, created = 0) => ({ type: "assistant",
  message: { role: "assistant", usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: created, output_tokens: 5 } } });

export const attachSeat = (s, name, terminal) => {
  const r = s.cli(["attach", name, terminal]);
  assert.equal(r.code, 0, r.err);
};

export async function waitUntil(what, fn, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const handoffFile = (s, botId) => join(s.app, "automagik-herdr/handoff", createHash("sha256").update(s.project).digest("hex"), `${botId}.md`);

/**
 * Replaces a file a running CLI pass may read at the same moment: a file of its own beside it,
 * renamed over it, so the pass reads the old bytes or the new ones, never a truncated half.
 */
export const writeWhole = (file, text, options) => {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, options);
  renameSync(tmp, file);
};

/**
 * The fake `hc run --bg` records the watcher's launch but never spawns it, so a detached
 * watcher's timeout is otherwise only code-read. This starts the very argv that call recorded
 * (past hc's `/bin/sh -c ... sh K=V ...` wrapper), detached, keeping the fake's own env words.
 */
export function startRecordedWatcher(s, run, extraEnv = {}) {
  const words = run.slice(run.indexOf("--") + 1);
  let i = words.indexOf("sh", 3) + 1;
  const env = {};
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
    const eq = words[i].indexOf("=");
    env[words[i].slice(0, eq)] = words[i].slice(eq + 1);
    i += 1;
  }
  assert.ok(i < words.length, `the watcher's argv is in ${JSON.stringify(run)}`);
  return spawn(words[i], words.slice(i + 1), { cwd: s.project, env: { ...s.env, ...env, ...extraEnv },
    detached: true, stdio: "ignore" });
}

export const deliveredHandoff = (text) => `Handoff from your previous session, written by you before the restart:\n${text}`;

// ---- #1557: a seat on the rate-limit dialog is parked or switched, and the person told once ----

/** The dialog's screen text with a reset line (`reset` is the dialog's own sentence). */
export const rateDialog = (reset = "Your limit resets in 2 hours 30 minutes.") => [
  "  ⎿  Rate limit reached", "", "  You have reached your Claude usage limit.", `  ${reset}`, "",
  "  ❯ 1. Wait until it resets", "    2. Upgrade your plan", "    3. Switch accounts", "",
].join("\n");

export const setScreen = (s, address, text) => {
  const state = s.hcState();
  const t = state.terminals.find((x) => x.address === address);
  t.screen = text;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
};

export const queueFileOf = (s) => join(s.app, "automagik-herdr/queued-restarts.json");

export const attentionFileOf = (s) => join(s.app, "automagik-herdr/attention.json");

export const attentionItems = (s) => {
  const text = (() => { try { return readFileSync(attentionFileOf(s), "utf8"); } catch { return null; } })();
  return text === null ? [] : JSON.parse(text).items;
};

export const openItems = (s) => attentionItems(s).filter((row) => row.open === true);

// ---- #1208: a worker on a chosen agent home is never a seat, never ended with its lead ----
export const CHOSEN_LAUNCH = "0f0e0d0c-0b0a-4908-8706-050403020100";

/** A chosen-home worker's launch argv, as hc get reports it (agentHome.js chosenHomeOfArgv reads it). */
export const chosenPaneArgv = (agent, home = "/homes/b") => ["/usr/bin/env", ...envWords(["PATH=/bin"], chosenHomeWords(agent, home, CHOSEN_LAUNCH)), agent];

/** A chosen-home worker under `parent`, as hc get answers for it. */
export const chosenWorker = (address, { agent = "codex", parent = "t5", die = false, created = 2 } = {}) => ({
  ...term(address, { argv: chosenPaneArgv(agent), app: agent === "claude" ? "claude-code" : agent, parent, created }),
  name: `${address}-w`, argv: chosenPaneArgv(agent), labels: { "worker.of": ID.main, branch: "e2e/x", "worker.role": "dev" },
  ...(die === "missing" ? {} : { die_with_parent: die }) });

export const savedRateQueue = (s) => JSON.parse(readFileSync(queueFileOf(s), "utf8"));

export const watcherRuns = (s) => s.calls().filter(c => c[0] === "run" && c.includes("--run-queued"));

export const saveRateState = (s, state) => writeWhole(s.env.HC_FAKE_STATE, JSON.stringify(state));
