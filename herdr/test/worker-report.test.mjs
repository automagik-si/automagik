// `automagik-herdr worker` tests: `worker done` and report helper lifecycle, submodules, barriers, confirmation and cleanup.
import { runClock } from "./hc-run-clock.mjs";
import net from "node:net";
import { test } from "node:test";
import { once } from "node:events";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { WORKER_OF_LABEL } from "../mods/am-sidebar/workers.js";
import { main, workerCallerProven } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { scratchProject } from "./scratch-project.mjs";
import {
  CLI, FAKE_REPORT_PS, FAKE_HC, ID, git, gitBin, exe, bot, team, term, scene, freshClaude, after, labelsOf, doneScene, patchWorkerPaneCommand, hcStateExtra, worker, bindIn, awaitWorkerState, withOrigin, PR,
} from "./worker-test-helpers.mjs";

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
