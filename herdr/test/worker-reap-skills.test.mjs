// `automagik-herdr worker` tests: worktree reap/cleanup (#567/#1278), needs-owner chip (#2057), chosen-home protection (#1208) and worker skills (#2085).
import { runClock } from "./hc-run-clock.mjs";
import { test } from "node:test";
import { once } from "node:events";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { CLAUDE_PERSON_SETTINGS } from "../mods/am-sidebar/models.js";
import { WORKER_OF_LABEL, parseWorktrees, readLedger, reapCandidates, workLeft, startRow, KILL_GUARD_DIR, endRow, prBranchKey, prChecksPath, prChecksText } from "../mods/am-sidebar/workers.js";
import { POINTER_VAR, REQUIRED_VAR } from "../mods/am-sidebar/loginRecord.js";
import { OWNER_QUESTION_LABEL } from "../mods/am-sidebar/hcGuard.mjs";
import { NEEDS_OWNER_LABEL } from "../mods/am-sidebar/tidy.js";
import { OWNER_QUESTION_LINE } from "../mods/am-sidebar/briefingText.mjs";
import { readJsonLines } from "./log-lines.mjs";
import { chosenHomeWords } from "../mods/am-sidebar/agentHome.js";
import { envWords } from "../mods/am-sidebar/logins.js";
import { main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { assertScratchProject, scratchProject, shortSocketDir } from "./scratch-project.mjs";
import {
  CLI, FAKE_HC, ID, git, exe, LEDGER_MODE, bot, team, term, scene, TEMPLATES, DONE_LINE, OWNER_LINE, TAIL, after, patchWorkerPaneCommand, hcStateExtra, worker, bindIn, fastNotice, reEsc, withOrigin, PR, proxyWorkerCli, startOneShotTransportServer, workerBarrier, reachBarrier,
} from "./worker-test-helpers.mjs";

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
