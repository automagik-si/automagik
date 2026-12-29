// `automagik-herdr worker` tests: worker launch, logins, worktree, spawn/ledger, templates, refusals, roles, Genie task contract, locks, end/pr rows, proxy CLI, Codex folder trust and kill shims.
import { runClock } from "./hc-run-clock.mjs";
import { test } from "node:test";
import { once } from "node:events";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { MAX_INSTRUCTIONS, applyBotEdit, checkBots, parseBots, swapProblem } from "../mods/am-sidebar/model.js";
import { AGENTS, AGY_FIXED_DENY, AGY_KILL_DENY, AGY_MERGE_DENY, AGY_SHELL_READ, CLAUDE_PERSON_SETTINGS, agySettingsDir, agySettingsFile, effortArgs, promptArgs } from "../mods/am-sidebar/models.js";
import {
  ENV, GUARD_DIR, WORKER_OF_LABEL, stableGuardDir, stableHelper, stableRunner, baseCandidates,
  hcProxyEnabled, branchNamesTask, branchSlug, parseWorktrees, readLedger, runsTemplate,
  sessionChange, startRow, swapArm, swapByte, templateAgent, templateAntigravityModels,
  KILL_GUARD_DIR, workerArgs, workerBranch, workerPlan, workerRole, workerTaskId, writesWorktree,
  PR_ASK_MAX_MS, PR_ASK_MIN_MS, PR_QUIET_EVERY_MS, PR_QUIET_FIRST_MS, PR_QUIET_WATCH_MS, PR_STATES,
  PR_WATCH_MS, endRow, finishedEnds, prAskDue, prBranchKey, prBranches, prChecksPath, prChecksText,
  prLikely, prRow, prRowsFor, prTime, prWatch, readPrChecks,
} from "../mods/am-sidebar/workers.js";
import { recordFileOf } from "../mods/am-sidebar/approved.js";
import { loginFixture, loginPointerFixture, privateFixtureHome } from "./login-fixture.mjs";
import { POINTER_VAR, REQUIRED_VAR } from "../mods/am-sidebar/loginRecord.js";
import { fixturePaneEdit } from "./fixture-pane-edit.mjs";
import { main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { assertScratchProject, scratchProject, scratchRoot, shortSocketDir } from "./scratch-project.mjs";
import {
  createHashOf, CLI, FAKE_HC, ID, GEN, git, gitBin, exe, LEDGER_MODE, bot, team, term, generationRecord, scene, TEMPLATES, runArgv, templateArgv, freshClaude, TAIL, after, afterLogin, labelsOf, botWindow, labelBot, doneScene, hcStateExtra, worker, bindIn, awaitWorkerState, fastNotice, reEsc, withOrigin, PR, proxyWorkerCli, startOneShotTransportServer, workerBarrier, reachBarrier,
} from "./worker-test-helpers.mjs";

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
    assert.match(r.err, /Use --agent claude --model claude-opus-5-6\./);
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

test("#2451 a template redirect before its pin keeps the pin and still refuses Opus", (t) => {
  const S = "claude-sonnet-5-5-high";
  const O = "claude-opus-5-5-high";
  const sonnet = "Claude Sonnet 5.5 (High)";
  const opus = "Claude Opus 5.5 (High)";
  const branch = "feat/agy-redir";
  for (const [command, model, code] of [
    [`exec agy 2>>log --model ${S}`, opus, 0],
    [`exec agy 2>>log --model ${O}`, sonnet, 1],
    [`exec agy &>>log --model ${S}`, opus, 1],
    [`bash -c 'exec agy &>>log --model ${S}'`, opus, 0],
  ]) {
    const templates = [...TEMPLATES, { name: "agy-redir", command }];
    const s = scene(t, { templates });
    const settings = join(s.env.HOME, ".gemini/antigravity-cli");
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "settings.json"), JSON.stringify({ model }));

    const args = ["worker", "do the task", "--branch", branch, "--template", "agy-redir", "--json"];
    const r = s.cli(args);
    assert.equal(r.code, code, `${command}: ${r.err}`);
    if (code === 0) {
      const run = s.runs()[0];
      const cwd = run[run.indexOf("--cwd") + 1];
      const path = agySettingsFile(agySettingsDir(s.app), ID.dev, "worker", "dev", cwd);
      assert.deepEqual(runArgv(run), ["/usr/bin/env", "sh", "-c", `${command} "$@"`, "sh", "--settings", path, "do the task"]);
    } else {
      assert.equal(r.json().refused, "opus-via-antigravity");
      assert.equal(git(s.project, "branch", "--list", branch), "");
      assert.deepEqual(s.runs(), []);
      assert.deepEqual(s.ledger(), []);
    }
  }

  for (const command of [
    `agy 2>>log --model ${S}`,
    `agy 2>log --model ${S}`,
    `agy 2>&1 --model ${S}`,
    `agy >log --model ${S}`,
    `agy >>log --model ${S}`,
    `agy < /dev/null --model ${S}`,
    `agy 2>>"a b" --model ${S}`,
    `agy>log --model ${S}`,
    `agy <<< "hi" --model ${S}`,
    `agy --prompt "a > b" --model ${S}`,
    `2>>log agy --model ${S}`,
    `bash -c 'agy &>>log --model ${S}'`,
  ]) {
    assert.deepEqual(templateAntigravityModels(command), [S], command);
  }
  for (const command of [
    `agy 2>>log --model ${O}`,
    `agy>log --model ${O}`,
    `agy >log1>log2 --model ${O}`,
    `agy 2>&1>log --model ${O}`,
    `agy <<<hi --model ${O}`,
    `agy --prompt "a > b" --model ${O}`,
    `2>>log agy --model ${O}`,
    `agy 2>>"" --model ${O}`,
    `agy --model 2>log ${O}`,
    `bash -c 'agy &>/dev/null --model ${O}'`,
    `agy &>>log --model ${O}`,
    `true &>/dev/null agy --model ${O}`,
  ]) {
    assert.ok(templateAntigravityModels(command).includes(O), command);
  }
  assert.deepEqual(templateAntigravityModels("agy 2>>log"), [null]);
  assert.ok(templateAntigravityModels(`agy &>>log --model ${S}`).includes(null));
  assert.deepEqual(templateAntigravityModels(`agy <(echo hi) --model ${S}`), [null]);
  assert.ok(templateAntigravityModels(`agy <(agy --model ${O})`).includes(O));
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

test("Antigravity worker spawned by a lead main or captain seat carries every fixed deny, merge deny and no lead grants", (t) => {
  for (const seat of [{ kind: "main" }, { kind: "member", rank: "captain" }]) {
    const file = team();
    if (seat.kind === "main") file.bots[0].kind = "member";
    Object.assign(file.bots[2], { ...seat, agent: "antigravity", worker: { agent: "antigravity" },
      agyDenyProfile: "lead", agyPermissions: { dropDeny: ["command(git stash)"], allow: ["command(npm publish)"] } });
    const s = scene(t, { file });
    const r = s.cli(["worker", "check the build", "--branch", `feat/agy-lead-${seat.rank ?? seat.kind}`, "--json"]);
    assert.equal(r.code, 0, r.err);
    const argv = after(s.runs()[0]);
    assert.ok(argv.includes("--settings"));
    const { permissions } = JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1], "utf8"));
    assert.deepEqual(permissions.deny, [...AGY_FIXED_DENY, ...AGY_MERGE_DENY, ...AGY_KILL_DENY]);
    assert.ok(permissions.allow.includes("command(npm publish)"));
    assert.equal(permissions.allow.includes("command(gh pr merge)"), false);
    assert.equal(permissions.allow.some((rule) => AGY_FIXED_DENY.includes(rule)), false);
  }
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
