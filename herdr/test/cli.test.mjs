// automagik-herdr CLI tests: create, edit/rm/category, ls/show, forget, start, attach/detach, brief, labels, import, meter attribution, agent options and main handover.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rmdirSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkBots, MAX_INSTRUCTIONS, parseBots, PROJECTS_FILE } from "../mods/am-sidebar/model.js";
import { writeBotsFile, findBot, CliError, listProject, main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { GUARD_DIR, ledgerPath, readLedger } from "../mods/am-sidebar/workers.js";
import { AGY_FIXED_DENY, AGY_KILL_DENY, AGY_MERGE_DENY, AGY_SHELL_READ, agySettingsDir, agySettingsFile } from "../mods/am-sidebar/models.js";
import { amPartHookCommand, launchBriefingText } from "../mods/am-sidebar/briefingText.mjs";
import { loginFixture } from "./login-fixture.mjs";
import { attachPath as attachFile, foldAttach as foldRows, readAttach as readRows } from "../mods/am-sidebar/attach.js";
import { assertScratchProject, scratchProject, scratchRoot, warnTmpdir } from "./scratch-project.mjs";
import {
  plain, grantsApart, codexWords, agySettingsPath, agyLaunchSettings, SID_SHAPE, CLI, FAKE_HC, ID, git, exe, scene, bot, team, term, runCall, agentParts, agentWords, labelCalls, labelsIn, SID, SID2, ledgerOf, attachOf, restartScene, at, CODEX_SCREEN, fresh, captainScene, runs, treeScene, seat, hcTeam, importScene, hcEdit, rowsOf_, seatRows, codexHome, waitUntil,
} from "./cli-test-helpers.mjs";

test("Hermes pairing CLI persists explicit identity, rejects duplicates and unpairs without deleting the Bot", (t) => {
  const s = scene(t);
  const made = s.cli(["create", "--name", "Research", "--agent", "hermes", "--hermes-home", "/srv/sample-hermes", "--hermes-profile", "research", "--json"]);
  assert.equal(made.code, 0, made.err);
  const file = JSON.parse(readFileSync(join(s.project, ".herdr/bots.json"), "utf8"));
  const bot = file.bots[0];
  assert.deepEqual(bot.hermes, { home: "/srv/sample-hermes", profile: "research" });
  const duplicate = s.cli(["create", "--name", "Twin", "--agent", "hermes", "--hermes-home", "/srv/sample-hermes", "--hermes-profile", "research"]);
  assert.notEqual(duplicate.code, 0);
  assert.match(duplicate.err, /already paired/);
  const cleared = s.cli(["edit", bot.id, "--no-hermes"]);
  assert.equal(cleared.code, 0, cleared.err);
  const after = JSON.parse(readFileSync(join(s.project, ".herdr/bots.json"), "utf8"));
  assert.equal(after.bots.length, 1);
  assert.equal(after.bots[0].hermes, undefined);
});

// ---- create ----
test("paired Hermes restart resumes when stopped or beside a different paired bot", (t) => {
  for (const live of [false, true]) {
    const s = scene(t);
    exe(join(s.root, "bin/hermes"), "#!/bin/sh\nexit 0\n");
    s.seed(team({ bots: [
      bot(ID.main, "main", { name: "Research", agent: "hermes", hermes: { home: "/srv/research", profile: "default" } }),
      bot(ID.cap, "member", { name: "Other", agent: "hermes", hermes: { home: "/srv/other", profile: "default" } }),
    ] }));
    const terminals = [term("t2", { bot: ID.cap, argv: ["hermes"], cwd: s.project, app: "hermes" }),
      ...(live ? [term("t1", { bot: ID.main, argv: ["hermes"], cwd: s.project, app: "hermes" })] : [])];
    writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify({ terminals, next: 100 }));
    const result = s.cli(["restart", "Research", "--json"]);
    assert.equal(result.code, 0, result.err);
    const launch = runCall(s.calls());
    assert.deepEqual(agentWords(launch), ["hermes", "--profile", "default", "--tui", "--continue", "Bot Chat"]);
    assert.ok(agentParts(launch).env.includes("HERMES_HOME=/srv/research"));
    assert.doesNotMatch(result.err, /latest conversation|restart again with --fresh/);
  }
});

test("create: the first bot must be main; then the main bot is written with an id, a default look and the agent", (t) => {
  const s = scene(t);
  const refused = s.cli(["create", "--name", "Dev", "--agent", "claude", "--kind", "member"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /first bot in a project must be its main bot/);
  assert.equal(existsSync(s.botsPath), false, "nothing written");
  const made = s.cli(["create", "--name", "Genie", "--agent", "claude", "--role", "runs the team"]);
  assert.equal(made.code, 0, made.err);
  const id = made.out.trim();
  assert.match(id, /^b-[a-z2-7]{10}$/);
  const file = s.bots();
  assert.deepEqual(checkBots(file), []);
  assert.equal(file.bots[0].id, id);
  assert.equal(file.bots[0].kind, "main");
  assert.equal(file.bots[0].role, "runs the team");
  assert.equal(file.bots[0].instructions, "");
  assert.ok(file.bots[0].look.character && file.bots[0].look.colour);
  // A second bot defaults to member; a second main is refused.
  assert.equal(s.cli(["create", "--name", "Two", "--agent", "codex"]).code, 0);
  assert.equal(s.bots().bots[1].kind, "member");
  const twoMains = s.cli(["create", "--name", "Three", "--agent", "claude", "--kind", "main"]);
  assert.equal(twoMains.code, 1);
  assert.match(twoMains.err, /already has a main bot, Genie/);
});

// #234, RFC 0014 Q16: an edit made from a worktree is written in that worktree, so the main
// checkout stays clean for the merge's git pull; reads (ls, the project key) stay on the main checkout.
test("create and edit from a worktree write that worktree's file; the main checkout stays clean and is still what ls reads", (t) => {
  const s = scene(t);
  s.seed(team());
  git(s.project, "add", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "bots");
  const mainText = readFileSync(s.botsPath, "utf8");
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", wt);
  const wtPath = join(wt, ".herdr/bots.json");
  const wtBots = () => JSON.parse(readFileSync(wtPath, "utf8")).bots;
  // From the worktree's folder (a subfolder of it too): its file, the project still the main checkout.
  mkdirSync(join(wt, "src"));
  const r = s.cli(["create", "--name", "Scout", "--agent", "claude", "--lead", ID.cap, "--json"], { cwd: join(wt, "src") });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().project, s.project);
  assert.match(r.err, new RegExp(`saved in ${wtPath}.*read ${s.botsPath}`));
  const scout = r.json().id;
  assert.deepEqual(wtBots().map((b) => b.name), ["Genie", "Captain", "Dev", "Studio", "Scout"]);
  assert.equal(readFileSync(s.botsPath, "utf8"), mainText, "the main checkout's file is untouched");
  assert.equal(git(s.project, "status", "--porcelain"), "", "the main checkout stays clean for git pull");
  // Reads stay on the main checkout: ls from the worktree shows its file, without Scout.
  const ls = s.cli(["ls", "--json"], { cwd: wt }).json().projects[0];
  assert.equal(ls.project, s.project);
  assert.ok(!ls.bots.some((b) => b.id === scout));
  // show and start read the main checkout, which hasn't Scout yet: the refusal names both files.
  for (const cmd of ["show", "start"]) {
    const no = s.cli([cmd, scout], { cwd: wt });
    assert.equal(no.code, 1, `${cmd}: ${no.err}`);
    assert.match(no.err, new RegExp(`No bot "${scout}" in ${s.botsPath}, which this command reads; it is in ${wtPath} \\(this worktree\\)`));
  }
  assert.equal(git(s.project, "status", "--porcelain"), "", "the main checkout stays clean");
  // A second edit from the same worktree starts from (and checks) the worktree's file: Scout is kept.
  const e = s.cli(["edit", scout, "--role", "scouting"], { cwd: wt });
  assert.equal(e.code, 0, e.err);
  const again = s.cli(["create", "--name", "Ranger", "--agent", "claude", "--lead", ID.cap], { cwd: wt });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(wtBots().map((b) => b.name), ["Genie", "Captain", "Dev", "Studio", "Scout", "Ranger"], "both worktree edits kept");
  assert.equal(wtBots().find((b) => b.id === scout).role, "scouting");
  // --project <worktree>, run from elsewhere: the worktree's file too.
  const named = s.cli(["category", "add", "ops", "--title", "Ops", "--project", wt], { cwd: s.root });
  assert.equal(named.code, 0, named.err);
  assert.ok(JSON.parse(readFileSync(wtPath, "utf8")).categories.some((c) => c.title === "Ops"));
  assert.equal(readFileSync(s.botsPath, "utf8"), mainText);
  assert.equal(git(s.project, "status", "--porcelain"), "");
  // From the main checkout: its own file, as before, with no note.
  const home = s.cli(["edit", ID.dev, "--role", "builds"]);
  assert.equal(home.code, 0, home.err);
  assert.doesNotMatch(home.err, /saved in/);
  assert.equal(s.bots().bots.find((b) => b.id === ID.dev).role, "builds");
  assert.ok(!wtBots().some((b) => b.id === ID.dev && b.role === "builds"), "the worktree's file is left alone");
});

test("a worktree with no bots.json of its own: the first edit starts from the main checkout's, written whole in the worktree", (t) => {
  const s = scene(t);
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", wt);
  s.seed(team()); // the main checkout's file, not committed: the worktree has none
  const mainText = readFileSync(s.botsPath, "utf8");
  const wtPath = join(wt, ".herdr/bots.json");
  const r = s.cli(["create", "--name", "Scout", "--agent", "claude", "--lead", ID.cap, "--project", wt, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().project, s.project);
  const written = readFileSync(wtPath, "utf8");
  assert.deepEqual(JSON.parse(written).bots.map((b) => b.name), ["Genie", "Captain", "Dev", "Studio", "Scout"]);
  assert.deepEqual(JSON.parse(written).categories, team().categories);
  assert.equal(written, `${JSON.stringify(JSON.parse(written), null, 2)}\n`, "the same format as any save");
  assert.equal(readFileSync(s.botsPath, "utf8"), mainText);
  // The main checkout's file was never committed: the note says its pull would stop on it.
  assert.match(r.err, new RegExp(`${s.botsPath} isn't committed: commit or remove it before pulling, or the pull stops on it`));
  // The second edit's guard checks the worktree's file (now there), not the main checkout's text.
  const e = s.cli(["edit", r.json().id, "--role", "scouting"], { cwd: wt });
  assert.equal(e.code, 0, e.err);
  assert.equal(JSON.parse(readFileSync(wtPath, "utf8")).bots.find((b) => b.name === "Scout").role, "scouting");
  assert.equal(readFileSync(s.botsPath, "utf8"), mainText);
  // The worktree's change merged: as warned, git stops on the untracked file; removed first, it goes in.
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "bots");
  assert.throws(() => execFileSync("git", ["merge", "-q", "wt"], { cwd: s.project, encoding: "utf8", stdio: "pipe" }),
    (err) => /untracked working tree files would be overwritten/.test(String(err.stderr)));
  rmSync(s.botsPath);
  git(s.project, "merge", "-q", "wt");
  assert.equal(git(s.project, "status", "--porcelain"), "");
  assert.equal(JSON.parse(readFileSync(s.botsPath, "utf8")).bots.find((b) => b.name === "Scout").role, "scouting");
  // Committed, the main checkout's file draws no warning.
  const after = s.cli(["edit", r.json().id, "--role", "ranging"], { cwd: wt });
  assert.equal(after.code, 0, after.err);
  assert.match(after.err, /saved in /);
  assert.doesNotMatch(after.err, /isn't committed/);
});

// #332, a follow-up to #234: a pull stops on the main checkout's committed bots.json too once
// it has local changes, not only on an untracked one; the note warns for either.
test("a worktree edit warns when the main checkout's bots.json has local changes, and the pull stops on it", (t) => {
  const s = scene(t);
  s.seed(team());
  git(s.project, "add", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "bots");
  const committed = readFileSync(s.botsPath, "utf8");
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", wt);
  // An edit made on the main checkout (allowed by design), not committed: the file is tracked.
  const file = JSON.parse(committed);
  file.bots.find((b) => b.id === ID.dev).role = "local edit";
  writeFileSync(s.botsPath, `${JSON.stringify(file, null, 2)}\n`);
  assert.match(git(s.project, "status", "--porcelain"), /^ M \.herdr\/bots\.json$/m);
  // An edit from the worktree warns: a pull bringing it home stops on the main checkout's changes.
  const r = s.cli(["create", "--name", "Scout", "--agent", "claude", "--lead", ID.cap], { cwd: wt });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`${s.botsPath} has local changes: commit or discard them before pulling, or the pull stops on it`));
  assert.doesNotMatch(r.err, /isn't committed/);
  // The worktree's change merged: git stops on the local changes; discarded, it goes in.
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "scout");
  assert.throws(() => execFileSync("git", ["merge", "-q", "wt"], { cwd: s.project, encoding: "utf8", stdio: "pipe" }),
    (err) => /Your local changes to the following files would be overwritten/.test(String(err.stderr)));
  writeFileSync(s.botsPath, committed);
  git(s.project, "merge", "-q", "wt");
  assert.equal(git(s.project, "status", "--porcelain"), "");
  assert.ok(s.bots().bots.some((b) => b.name === "Scout"));
  // Committed and clean, the main checkout's file draws no warning.
  const after = s.cli(["edit", ID.dev, "--role", "ranging"], { cwd: wt });
  assert.equal(after.code, 0, after.err);
  assert.match(after.err, /saved in /);
  assert.doesNotMatch(after.err, /isn't committed|has local changes/);
});

// #332 low: a committed bots.json deleted in the main checkout's working tree without staging
// (` D`) is not "local changes" and the pull does not stop: it restores the file with the
// worktree's version. Only the unstaged deletion gets this state.
test("a worktree edit says the main checkout's bots.json is deleted, and the pull restores it with the worktree's version", (t) => {
  const s = scene(t);
  s.seed(team());
  git(s.project, "add", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "bots");
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", wt);
  const wtPath = join(wt, ".herdr/bots.json");
  rmSync(s.botsPath);
  assert.equal(git(s.project, "status", "--porcelain"), " D .herdr/bots.json\n");
  // An edit from the worktree warns that the file is deleted, not that it has local changes.
  const r = s.cli(["create", "--name", "Scout", "--agent", "claude", "--lead", ID.cap], { cwd: wt });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`saved in ${wtPath} \\(this worktree\\); ls, whois and the sidebar read ${s.botsPath} until that change is merged there`));
  assert.match(r.err, new RegExp(`${s.botsPath} is deleted: `));
  assert.match(r.err, /brings it back with this worktree's version/);
  assert.doesNotMatch(r.err, /modified|has local changes|isn't committed|stops on it/);
  // The worktree's change merged: no stop; the main checkout's file comes back with its version.
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "scout");
  git(s.project, "merge", "-q", "wt");
  assert.equal(git(s.project, "status", "--porcelain"), "");
  assert.equal(readFileSync(s.botsPath, "utf8"), readFileSync(join(wt, ".herdr/bots.json"), "utf8"));
  assert.ok(s.bots().bots.some((b) => b.name === "Scout"));
});

// #665: a Herdr whose exec trims stdout gives the rule " D" without its leading space. The
// CLI's runProgram does not trim, so this feeds it a git that does: porcelain v2's explicit
// state field keeps the deletion deleted (a v1 two-byte read would say modified).
test("a trimmed git status answer still reads the main checkout's deleted bots.json (porcelain v2)", (t) => {
  const s = scene(t, { trimsGit: true });
  s.seed(team());
  git(s.project, "add", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "bots");
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", "-b", "wt", wt);
  rmSync(s.botsPath);
  assert.equal(git(s.project, "status", "--porcelain"), " D .herdr/bots.json\n", "the real answer has the leading space a trim eats");
  const r = s.cli(["create", "--name", "Scout", "--agent", "claude", "--lead", ID.cap], { cwd: wt });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`${s.botsPath} is deleted: `));
  assert.match(r.err, /a merge pull brings it back with this worktree's version/);
  assert.doesNotMatch(r.err, /has local changes|isn't committed/);
});

// #626: the deleted note assumed a merge pull. With pull.rebase=true git refuses an unstaged
// deletion instead, so the note names both modes; #665: with rebase.autoStash off it says that.
test("a worktree edit names the rebase pull mode for the main checkout's deleted bots.json (rebase.autoStash off)", (t) => {
  const s = scene(t);
  s.seed(team());
  git(s.project, "add", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "bots");
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", "-b", "wt", wt);
  git(s.project, "config", "pull.rebase", "true");
  git(s.project, "config", "rebase.autoStash", "false");
  rmSync(s.botsPath);
  assert.equal(git(s.project, "status", "--porcelain"), " D .herdr/bots.json\n");
  const r = s.cli(["create", "--name", "Scout", "--agent", "claude", "--lead", ID.cap], { cwd: wt });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`${s.botsPath} is deleted: a merge pull brings it back with this worktree's version`));
  assert.match(r.err, /pull\.rebase=true refuses the pull until the deletion is committed or discarded/);
  assert.doesNotMatch(r.err, /autoStash/);
  assert.doesNotMatch(r.err, /a pull here brings it back/);
  // As the note says: the rebase pull refuses while the deletion is unstaged, the file stays gone.
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "scout");
  assert.throws(() => git(s.project, "pull", ".", "wt"),
    (err) => /cannot pull with rebase: You have unstaged changes/.test(String(err.stderr)));
  assert.equal(existsSync(s.botsPath), false);
  // And as it says of a merge pull: that one brings the file back with the worktree's version.
  git(s.project, "pull", "-q", "--no-rebase", ".", "wt");
  assert.equal(git(s.project, "status", "--porcelain"), "");
  assert.ok(s.bots().bots.some((b) => b.name === "Scout"));
});

// #665: with rebase.autoStash=true git stashes the unstaged deletion and lets the rebase pull
// through; the stash apply then conflicts (UD), so the note says that instead of "refuses".
test("a worktree edit says rebase.autoStash stashes the deleted bots.json and the stash apply conflicts", (t) => {
  const s = scene(t);
  s.seed(team());
  git(s.project, "add", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "bots");
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", "-b", "wt", wt);
  // The worktree commits an edit of the same file; main deletes it, unstaged.
  const wtPath = join(wt, ".herdr/bots.json");
  const file = JSON.parse(readFileSync(wtPath, "utf8"));
  file.bots.find((b) => b.id === ID.dev).role = "worktree edit";
  writeFileSync(wtPath, `${JSON.stringify(file, null, 2)}\n`);
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "worktree bots");
  git(s.project, "config", "pull.rebase", "true");
  git(s.project, "config", "rebase.autoStash", "true");
  rmSync(s.botsPath);
  assert.equal(git(s.project, "status", "--porcelain"), " D .herdr/bots.json\n");
  const r = s.cli(["edit", ID.dev, "--role", "ranging"], { cwd: wt });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`${s.botsPath} is deleted: `));
  assert.match(r.err, /pull\.rebase=true with rebase\.autoStash=true stashes the deletion and lets the pull through/);
  assert.match(r.err, /then the stash apply conflicts \(UD\)/);
  assert.doesNotMatch(r.err, /refuses the pull until/);
  // As the note says: the pull goes through, and its autostash apply conflicts (UD).
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "ranging");
  git(s.project, "pull", ".", "wt");
  assert.match(git(s.project, "status", "--porcelain=v2"), /^u UD /m);
  assert.equal(existsSync(s.botsPath), true, "the pull brought the file back before the stash apply");
});

// #665: a staged deletion ("1 D.") read as "modified", whose "commit or discard" advice could
// commit the deletion and hit modify/delete. It has its own state and wording instead.
test("a worktree edit gives a staged bots.json deletion its own note, and the pull refuses it", (t) => {
  const s = scene(t);
  s.seed(team());
  git(s.project, "add", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "bots");
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", "-b", "wt", wt);
  git(s.project, "rm", "-q", ".herdr/bots.json");
  assert.match(git(s.project, "status", "--porcelain=v2"), /^1 D\. /m);
  const r = s.cli(["create", "--name", "Scout", "--agent", "claude", "--lead", ID.cap], { cwd: wt });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`${s.botsPath} has a staged deletion: restore and commit the file, or unstage the deletion, before pulling`));
  assert.match(r.err, /committing the deletion ends the pull in a modify\/delete conflict/);
  assert.doesNotMatch(r.err, /has local changes|isn't committed|is deleted:/);
  // As the note says: the staged deletion stops the pull (committed, it would conflict instead).
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "scout");
  assert.throws(() => git(s.project, "pull", "--no-rebase", ".", "wt"),
    (err) => /Your local changes to the following files would be overwritten/.test(String(err.stderr)));
  // Unstaging it leaves an unstaged deletion, which the merge pull restores.
  git(s.project, "restore", "--staged", ".herdr/bots.json");
  assert.match(git(s.project, "status", "--porcelain=v2"), /^1 \.D /m);
  git(s.project, "pull", "-q", "--no-rebase", ".", "wt");
  assert.equal(git(s.project, "status", "--porcelain"), "");
  assert.equal(readFileSync(s.botsPath, "utf8"), readFileSync(join(wt, ".herdr/bots.json"), "utf8"));
});

// #626: a committed deletion leaves porcelain empty, so the old note was silent, yet the pull
// ends in a modify/delete conflict. HEAD:path against the worktree's view now warns.
test("a worktree edit warns when the main checkout has committed its bots.json deletion", (t) => {
  const s = scene(t);
  s.seed(team());
  git(s.project, "add", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "bots");
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", "-b", "wt", wt);
  // The worktree commits its change; main commits the deletion of the same file.
  const wtPath = join(wt, ".herdr/bots.json");
  const file = JSON.parse(readFileSync(wtPath, "utf8"));
  file.bots.find((b) => b.id === ID.dev).role = "worktree edit";
  writeFileSync(wtPath, `${JSON.stringify(file, null, 2)}\n`);
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "worktree bots");
  git(s.project, "rm", "-q", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "delete bots");
  assert.equal(git(s.project, "status", "--porcelain"), "");
  const r = s.cli(["edit", ID.dev, "--role", "ranging"], { cwd: wt });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`${s.botsPath} has a committed deletion: a pull that brings this worktree's version ends in a modify/delete conflict`));
  assert.match(r.err, /restore and commit the file before pulling, or resolve the conflict after/);
  assert.doesNotMatch(r.err, /isn't committed|has local changes|is deleted: a merge pull/);
  // As the note says, the pull ends in a modify/delete conflict.
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "ranging");
  assert.throws(() => git(s.project, "merge", "-q", "wt"),
    (err) => /CONFLICT \(modify\/delete\)/.test(`${err.stdout}${err.stderr}`));
});

// #626: a main checkout that never had .herdr/bots.json is not a committed deletion: the pull
// only adds the worktree's file, so no warning.
test("a worktree edit does not warn when the main checkout never had a bots.json", (t) => {
  const s = scene(t);
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", "-b", "wt", wt);
  assert.equal(git(s.project, "status", "--porcelain"), "");
  const made = s.cli(["create", "--name", "Genie", "--agent", "claude"], { cwd: wt });
  assert.equal(made.code, 0, made.err);
  assert.match(made.err, new RegExp(`saved in ${join(wt, ".herdr/bots.json")} \\(this worktree\\)`));
  assert.doesNotMatch(made.err, /committed deletion|modify\/delete|isn't committed|has local changes|is deleted/);
  // HEAD has no file there, and no commit ever touched the path: the pull only adds it.
  assert.equal(git(s.project, "status", "--porcelain"), "");
  assert.throws(() => git(s.project, "show", "HEAD:.herdr/bots.json"));
  assert.equal(git(s.project, "log", "-1", "--format=%H", "HEAD", "--", ".herdr/bots.json"), "");
});

// #626 F1: a deletion committed before the worktree branched is not a modify/delete: the merge
// base has no file, so the pull only adds the worktree's file — no warning, and a clean merge.
test("a worktree edit does not warn when main deleted bots.json before the worktree branched", (t) => {
  const s = scene(t);
  s.seed(team());
  git(s.project, "add", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "bots");
  git(s.project, "rm", "-q", ".herdr/bots.json");
  git(s.project, "commit", "-q", "-m", "delete bots");
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", "-b", "wt", wt);
  assert.throws(() => git(s.project, "show", "HEAD:.herdr/bots.json"));
  const made = s.cli(["create", "--name", "Genie", "--agent", "claude"], { cwd: wt });
  assert.equal(made.code, 0, made.err);
  assert.doesNotMatch(made.err, /committed deletion|modify\/delete/);
  // The worktree's commit merges cleanly: the file is added, not a modify/delete conflict.
  git(wt, "add", ".herdr/bots.json");
  git(wt, "commit", "-q", "-m", "genie");
  git(s.project, "merge", "-q", "wt");
  assert.equal(git(s.project, "status", "--porcelain"), "");
  assert.ok(s.bots().bots.some((b) => b.name === "Genie"));
});

test("from a worktree branched before a bot was added: edit names both files, restart --save says why nothing was saved", (t) => {
  const s = restartScene(t);
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", wt);
  // The worktree's own file, from before Genie: another main bot only.
  const wtText = `${JSON.stringify({ version: 1, categories: [], bots: [bot(ID.plan, "main", { name: "Old" })] }, null, 2)}\n`;
  mkdirSync(join(wt, ".herdr"), { recursive: true });
  writeFileSync(join(wt, ".herdr/bots.json"), wtText);
  const mainText = readFileSync(s.botsPath, "utf8");
  const e = s.cli(["edit", "Genie", "--role", "x"], { cwd: wt });
  assert.equal(e.code, 1, e.err);
  assert.match(e.err, new RegExp(`No bot "Genie" in ${join(wt, ".herdr/bots.json")}, this worktree's file, which edits change; ${s.botsPath} has it`));
  const r = s.cli(["restart", "Genie", "--agent", "codex", "--save", "--force", "--json"], { cwd: wt });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().saved, false);
  assert.match(r.err, /--save: .*wt\/\.herdr\/bots\.json, this worktree's file, has no Genie \(b-aaaaaaaaaa\), so codex wasn't saved/);
  assert.equal(readFileSync(join(wt, ".herdr/bots.json"), "utf8"), wtText);
  assert.equal(readFileSync(s.botsPath, "utf8"), mainText);
});

test("rm of the last bot from a worktree with no bots.json of its own is refused, and nothing is written", (t) => {
  const s = scene(t);
  const wt = join(s.root, "wt");
  git(s.project, "worktree", "add", "-q", wt);
  s.seed({ version: 1, categories: [], bots: [bot(ID.main, "main", { name: "Genie" })] });
  const mainText = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["rm", ID.main], { cwd: wt });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /last bot and .*wt\/\.herdr\/bots\.json isn't there, so nothing was removed/);
  assert.equal(existsSync(join(wt, ".herdr")), false);
  assert.equal(readFileSync(s.botsPath, "utf8"), mainText);
});

test("outside git, --project names the folder written, as before", (t) => {
  const s = scene(t);
  const other = join(s.root, "plain");
  mkdirSync(other);
  assert.equal(s.cli(["create", "--name", "Solo", "--agent", "claude", "--project", other]).code, 0);
  assert.ok(existsSync(join(other, ".herdr/bots.json")));
});

test("create --project names the project itself outside git, never the parent project above it", (t) => {
  const s = scene(t);
  // The owner's case: repos (no git) holds another project's bots.json; child under it has none.
  const repos = join(s.root, "repos");
  const child = join(repos, "child");
  mkdirSync(join(repos, ".herdr"), { recursive: true });
  mkdirSync(child);
  const parentText = `${JSON.stringify(team(), null, 2)}\n`;
  writeFileSync(join(repos, ".herdr/bots.json"), parentText);
  const r = s.cli(["create", "--name", "Child", "--agent", "claude", "--project", child, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().project, child);
  const own = JSON.parse(readFileSync(join(child, ".herdr/bots.json"), "utf8"));
  assert.deepEqual(own.bots.map((b) => [b.name, b.kind]), [["Child", "main"]]);
  assert.equal(readFileSync(join(repos, ".herdr/bots.json"), "utf8"), parentText, "the parent's file is untouched");
  // Run from inside child with no --project, the walk-up now finds child's own file first.
  assert.equal(s.cli(["ls", "--json"], { cwd: child }).json().projects[0].project, child);
  // A folder that isn't there is refused, not made.
  const gone = s.cli(["create", "--name", "X", "--agent", "claude", "--project", join(repos, "nope")]);
  assert.equal(gone.code, 2);
  assert.match(gone.err, /is not a folder/);
  assert.equal(existsSync(join(repos, "nope")), false);
});

test("create refuses instructions over the limit, from the flag, a file or stdin", (t) => {
  const s = scene(t);
  const long = "x".repeat(MAX_INSTRUCTIONS + 1);
  const r = s.cli(["create", "--name", "Genie", "--agent", "claude", "--instructions", long]);
  assert.equal(r.code, 1);
  assert.ok(r.err.includes(`${long.length} characters; the limit is ${MAX_INSTRUCTIONS}`), r.err);
  assert.equal(existsSync(s.botsPath), false);
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "claude", "--instructions-file", "-"], { input: long }).code, 1);
  const ok = s.cli(["create", "--name", "Genie", "--agent", "claude", "--instructions-file", "-"], { input: `${"y".repeat(MAX_INSTRUCTIONS)}\n` });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(s.bots().bots[0].instructions.length, MAX_INSTRUCTIONS);
});

test("create: lead, category, planned, look, model pin from the agent's list only", (t) => {
  const s = scene(t);
  s.seed(team());
  const bad = s.cli(["create", "--name", "Tess", "--agent", "claude", "--model", "gpt-free-text"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /isn't a known claude model. Pick one of: .*claude-opus-5-6/);
  const unknownAgent = s.cli(["create", "--name", "Tess", "--agent", "nope"]);
  assert.match(unknownAgent.err, /isn't a coding agent Herdr knows/);
  const catUnderCaptain = s.cli(["create", "--name", "Tess", "--agent", "claude", "--lead", "Captain", "--category", "eng"]);
  assert.match(catUnderCaptain.err, /category goes only on a member that reports to the main bot/);
  const leadPlanned = s.cli(["create", "--name", "Tess", "--agent", "claude", "--lead", "Studio"]);
  assert.match(leadPlanned.err, /Studio is planned/);
  const dupName = s.cli(["create", "--name", "dev", "--agent", "claude"]);
  assert.match(dupName.err, /already named "Dev"/);

  const r = s.cli(["create", "--name", "Tess", "--agent", "claude", "--lead", "Captain", "--model", "claude-opus-5-5", "--character", "gem", "--colour", "rose", "--json"]);
  assert.equal(r.code, 0, r.err);
  const made = s.bots().bots.find((b) => b.id === r.json().id);
  assert.equal(made.lead, ID.cap);
  assert.equal(made.model, "claude-opus-5-5");
  assert.deepEqual(made.look, { character: "gem", colour: "rose" });
  const omni = s.cli(["create", "--name", "Octo", "--agent", "codex", "--category", "Engineering", "--omni", "--json"]);
  const o = s.bots().bots.find((b) => b.id === omni.json().id);
  assert.deepEqual(o.look, { character: "octopus", colour: "deepseek" });
  assert.equal(o.category, "eng");
  assert.equal(o.lead, undefined);
  const planned = s.cli(["create", "--name", "Later", "--planned-wave", "2", "--planned-note", "after auth", "--json"]);
  assert.equal(planned.code, 0, planned.err);
  const p = s.bots().bots.find((b) => b.id === planned.json().id);
  assert.deepEqual(p.planned, { wave: 2, note: "after auth" });
  assert.equal(p.agent, undefined);
  assert.equal(s.cli(["create", "--name", "Nobody"]).code, 2, "no agent and not planned");
  assert.deepEqual(checkBots(s.bots()), []);
});

test("Antigravity (#793): a pin comes from `agy models`, cached once; the settings label is refused", (t) => {
  const s = scene(t);
  s.seed(team());
  const cache = join(s.app, "automagik-herdr/antigravity-models.json");
  assert.equal(existsSync(cache), false);
  const made = s.cli(["create", "--name", "Ag", "--agent", "antigravity", "--model", "gemini-4-argon-high", "--json"]);
  assert.equal(made.code, 0, made.err);
  assert.equal(s.bots().bots.find((b) => b.id === made.json().id).model, "gemini-4-argon-high");
  assert.deepEqual(s.agyCalls(), ["models"], "one refresh wrote the cache");
  const written = JSON.parse(readFileSync(cache, "utf8"));
  assert.ok(written.models.some((m) => m.id === "claude-sonnet-5-5-high"), "the fixture table is cached");
  assert.deepEqual(readdirSync(join(s.app, "automagik-herdr")).filter((n) => n.startsWith("antigravity-models.json")),
    ["antigravity-models.json"], "the temp file was renamed into place");
  // The cache is fresh: a second CLI run reads it and never runs agy.
  const second = s.cli(["create", "--name", "Ag2", "--agent", "antigravity", "--model", "claude-sonnet-5-5-high", "--json"]);
  assert.equal(second.code, 0, second.err);
  assert.deepEqual(s.agyCalls(), ["models"], "no second `agy models`");
  // The settings.json label is not a --model value; the refusal lists the ids it may take.
  const label = s.cli(["create", "--name", "Ag3", "--agent", "antigravity", "--model", "Gemini 4 Argon (High)"]);
  assert.equal(label.code, 1);
  assert.match(label.err, /isn't a known antigravity model\. Pick one of: .*gemini-4-argon-high/);
  assert.match(label.err, /claude-sonnet-5-5-high/, "Sonnet is offered too");
  // Editing a bot onto antigravity keeps or replaces its pin only from that list.
  const edit = s.cli(["edit", "Genie", "--agent", "antigravity"]);
  assert.equal(edit.code, 0, edit.err);
  assert.equal(s.bots().bots[0].agent, "antigravity");
});

test("#2413 refuses Antigravity Opus in create, edit, start and restart before saving or launching", (t) => {
  const s = scene(t);
  const file = team();
  Object.assign(file.bots[0], { agent: "antigravity", worker: { agent: "claude", model: "opus" } });
  Object.assign(file.bots[1], { model: "claude-opus-5-5", worker: { model: "opus" } });
  s.seed(file);
  const before = readFileSync(s.botsPath, "utf8");
  const opus = "claude-opus-5-5-medium";
  for (const args of [
    ["create", "--name", "New", "--agent", "antigravity", "--model", opus],
    ["create", "--name", "New", "--agent", "claude", "--worker-agent", "antigravity", "--worker-model", opus],
    ["edit", "Genie", "--model", "Claude Opus 5.5 (High)"],
    ["edit", "Captain", "--agent", "antigravity"],
    ["edit", "Genie", "--worker-agent", "agy"],
    ["edit", "Genie", "--worker-agent="],
    ["edit", "Captain", "--agent", "antigravity", "--no-model"],
    ["edit", "Genie", "--worker-agent", "antigravity", "--worker-model", opus],
    ["start", "Genie", "--model", opus],
    ["start", "Genie", "--agent", "claude", "--model", opus],
    ["restart", "Genie", "--model", opus, "--save"],
    ["restart", "Captain", "--agent", "antigravity", "--model", opus],
  ]) {
    const r = s.cli([...args, "--json"]);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.equal(r.json().refused, "opus-via-antigravity", args.join(" "));
    assert.match(r.err, /Use --agent claude --model claude-opus-5-6\./);
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  }
  assert.deepEqual(s.agyCalls(), [], "refusal does not refresh the model cache");
  assert.equal(s.calls().some(([verb]) => ["run", "kill"].includes(verb)), false);
  const allowed = s.cli(["start", "Captain", "--agent", "antigravity", "--model", opus, "--json"]);
  assert.equal(allowed.code, 0, allowed.err);
  const words = agentWords(runCall(s.calls()));
  assert.equal(words[0], "claude");
  assert.ok(words.includes("claude-opus-5-5"));
});

test("#2413 refuses a configured Opus default and keeps explicit launch pins", (t) => {
  const s = scene(t);
  const file = team();
  file.bots[0].agent = "antigravity";
  s.seed(file);
  const before = readFileSync(s.botsPath, "utf8");
  const settings = join(s.home, ".gemini/antigravity-cli");
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, "settings.json"), JSON.stringify({ model: "Claude Opus 5.5 (High)" }));
  for (const args of [["start", "Genie"], ["restart", "Genie"], ["edit", "Genie", "--role", "new role", "--start"]]) {
    const r = s.cli([...args, "--json"]);
    assert.equal(r.code, 1, args.join(" "));
    assert.equal(r.json().refused, "opus-via-antigravity");
  }
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.equal(s.calls().some(([verb]) => ["run", "kill"].includes(verb)), false);
  const sonnet = "claude-sonnet-5-5-high";
  const r = s.cli(["restart", "Genie", "--model", sonnet, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(agentWords(runCall(s.calls())).includes(sonnet));
});

test("#2413 restart checks the Antigravity default in the seat's recorded home", (t) => {
  const s = scene(t);
  const file = team();
  file.bots[0].agent = "antigravity";
  s.seed(file);
  const callerHome = join(s.root, "caller");
  const setDefault = (home, model) => {
    const path = join(home, ".gemini/antigravity-cli/settings.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ model }));
  };
  const sonnet = "Claude Sonnet 5.5 (High)", opus = "Claude Opus 5.5 (High)";
  setDefault(s.home, sonnet);
  setDefault(callerHome, opus);
  const started = s.cli(["start", "Genie", "--json"]);
  assert.equal(started.code, 0, started.err);

  const restart = () => s.cli(["restart", "Genie", "--force", "--json"], { env: { HOME: callerHome } });
  const allowed = restart();
  assert.equal(allowed.code, 0, allowed.err);
  const replacement = s.calls().filter(([verb]) => verb === "run")[1];
  assert.ok(agentParts(replacement).env.includes(`HOME=${s.home}`));
  assert.ok(!agentWords(replacement).includes("--model"));

  setDefault(s.home, opus);
  setDefault(callerHome, sonnet);
  const from = s.calls().length;
  const refused = restart();
  assert.equal(refused.code, 1, refused.err);
  assert.equal(refused.json().refused, "opus-via-antigravity");
  assert.equal(s.calls().slice(from).some(([verb]) => ["run", "kill"].includes(verb)), false);
});

test("#2413 warns about stored Opus pins and omits them from the Antigravity model list", (t) => {
  const s = scene(t);
  const file = team();
  Object.assign(file.bots[0], { agent: "antigravity", model: "claude-opus-5-5-high", worker: { model: "opus" } });
  s.seed(file);
  const before = readFileSync(s.botsPath, "utf8");
  const shown = s.cli(["show", "Genie", "--json"]);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.err, /Genie.*model pin.*Claude Opus/);
  assert.match(shown.err, /Genie.*worker default.*Claude Opus/);
  for (const args of [["start", "Genie"], ["restart", "Genie"], ["edit", "Genie", "--start", "--role", "new role"]]) {
    const r = s.cli([...args, "--json"]);
    assert.notEqual(r.code, 0);
    assert.equal(r.json().refused, "opus-via-antigravity");
  }
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.equal(s.calls().some(([verb]) => ["run", "kill"].includes(verb)), false);
  const dir = join(s.app, "automagik-herdr");
  mkdirSync(dir, { recursive: true });
  const allowed = ["gemini-4-argon-high", "claude-sonnet-5-5-high"];
  writeFileSync(join(dir, "antigravity-models.json"), JSON.stringify({ models: [...allowed, file.bots[0].model] }));
  const settings = join(s.home, ".gemini/antigravity-cli");
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, "settings.json"), JSON.stringify({ model: "Claude Opus 5.5 (High)" }));
  const listed = s.cli(["models", "--agent", "antigravity", "--json"]);
  assert.deepEqual(listed.json(), { def: null, models: allowed, accepted: allowed });
  const edited = s.cli(["edit", "Genie", "--role", "new role"]);
  assert.equal(edited.code, 0, edited.err);
  assert.equal(s.bots().bots[0].model, file.bots[0].model);
  assert.deepEqual(s.bots().bots[0].worker, file.bots[0].worker);
});

test("#2413 a temporary Gemini restart keeps the roster's Claude worker defaults", (t) => {
  const s = scene(t);
  const file = team();
  file.bots[0].worker = { model: "opus" };
  s.seed(file);
  const before = readFileSync(s.botsPath, "utf8");
  const args = ["restart", "Genie", "--agent", "antigravity", "--model", "gemini-4-argon-high", "--json"];
  const saved = s.cli([...args, "--save"]);
  assert.notEqual(saved.code, 0);
  assert.equal(saved.json().refused, "opus-via-antigravity");
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.equal(runCall(s.calls()), undefined);
  assert.deepEqual(s.agyCalls(), []);
  const temporary = s.cli(args);
  assert.equal(temporary.code, 0, temporary.err);
  assert.ok(agentWords(runCall(s.calls())).includes("gemini-4-argon-high"));
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
});

test("#2451 start reads the Antigravity default in the home the configured launch sets", (t) => {
  const sonnet = "Claude Sonnet 5.5 (High)";
  const opus = "Claude Opus 5.5 (High)";
  const setDefault = (home, model) => {
    const path = join(home, ".gemini/antigravity-cli/settings.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ model }));
  };
  const homes = scratchRoot(t, "hb-agy-homes-");
  const sonnetEnv = `HOME=${join(homes, "sonnet")}`;
  const opusEnv = `HOME=${join(homes, "opus")}`;
  setDefault(join(homes, "sonnet"), sonnet);
  setDefault(join(homes, "opus"), opus);

  for (const [callerModel, envArgs, code] of [
    [opus, [sonnetEnv], 0],
    [sonnet, [opusEnv], 1],
    [opus, ["-i", sonnetEnv], 0],
    [sonnet, ["-i", opusEnv], 1],
    [sonnet, [sonnetEnv, opusEnv], 1],
    [opus, [opusEnv, sonnetEnv], 0],
    [sonnet, [sonnetEnv, "/usr/bin/env", opusEnv], 1],
    [opus, ["HOME=seat"], 1],
    [opus, ["HOME=~/seat"], 1],
    [opus, ["-i"], 1],
    [opus, ["-u", "HOME"], 1],
    [opus, [sonnetEnv, "/usr/bin/env", "-u", "HOME"], 1],
  ]) {
    const s = scene(t);
    const file = team();
    file.bots[0].agent = "antigravity";
    s.seed(file);
    setDefault(s.home, callerModel);
    const run = ["/usr/bin/env", ...envArgs, "agy"];
    writeFileSync(join(s.app, "programs.json"), JSON.stringify({
      programs: { antigravity: { run } },
    }));

    const before = readFileSync(s.botsPath);
    const r = s.cli(["start", "Genie", "--json"]);
    assert.equal(r.code, code, `${run.join(" ")} with ${callerModel}: ${r.err}`);
    if (code === 0) {
      assert.deepEqual(agentWords(runCall(s.calls())).slice(0, run.length), run);
    } else {
      assert.equal(r.json().refused, "opus-via-antigravity");
      assert.equal(s.calls().some(([verb]) => ["run", "kill"].includes(verb)), false);
      assert.deepEqual(readFileSync(s.botsPath), before);
    }
  }
});

test("Antigravity (#793): a pin already in the cache starts without running agy, even when the cache is old", (t) => {
  const s = scene(t);
  const f = team();
  f.bots[0].agent = "antigravity";
  f.bots[0].model = "gemini-4-argon-high";
  s.seed(f);
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(join(s.app, "automagik-herdr/antigravity-models.json"), JSON.stringify({
    version: 1, source: "agy models", at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    models: [{ id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" }],
  }));
  const r = s.cli(["start", "Genie"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.agyCalls(), [], "a cached pin never refreshes, old cache and all");
  assert.deepEqual(plain(agentWords(runCall(s.calls()))),
    ["agy", "--settings", agySettingsPath(s, ID.main), "--dangerously-skip-permissions", "--mode", "auto", "--model", "gemini-4-argon-high"]);
  // The pin is not in the old cache: one refresh, then the refusal names the list it found.
  const s2 = scene(t);
  const f2 = team();
  f2.bots[0].agent = "antigravity";
  f2.bots[0].model = "gemini-9-nope";
  s2.seed(f2);
  mkdirSync(join(s2.app, "automagik-herdr"), { recursive: true });
  writeFileSync(join(s2.app, "automagik-herdr/antigravity-models.json"), JSON.stringify({
    version: 1, source: "agy models", at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    models: [{ id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" }],
  }));
  const refused = s2.cli(["start", "Genie"]);
  assert.equal(refused.code, 1);
  assert.deepEqual(s2.agyCalls(), ["models"], "an unlisted pin refreshes once");
  assert.match(refused.err, /pinned to "gemini-9-nope"/);
});

test("Antigravity (#793): agy missing means no list, a clear refusal, and nothing started or written", (t) => {
  const s = scene(t);
  s.seed(team());
  rmSync(join(s.root, "bin", "agy"));
  const before = readFileSync(s.botsPath, "utf8");
  const env = { PATH: `${join(s.root, "bin")}:/usr/bin:/bin` };
  const r = s.cli(["create", "--name", "Ag", "--agent", "antigravity", "--model", "gemini-4-argon-high"], { env });
  assert.equal(r.code, 1);
  assert.match(r.err, /There is no list of antigravity models to pin from \(agy models has listed none: agy may not be installed, signed in, or cached yet\)/);
  assert.equal(existsSync(join(s.app, "automagik-herdr/antigravity-models.json")), false);
  assert.equal(readFileSync(s.botsPath, "utf8"), before, "nothing was written");
});

test("Antigravity #812: start and restart pass --mode auto by default and the chosen agyMode; an unknown mode is refused in one line", (t) => {
  const auto = scene(t);
  const plainBot = team();
  plainBot.bots[0].agent = "antigravity";
  auto.seed(plainBot);
  const started = auto.cli(["start", "Genie"]);
  assert.equal(started.code, 0, started.err);
  assert.deepEqual(plain(agentWords(runCall(auto.calls()))), ["agy", "--settings", agySettingsPath(auto, ID.main), "--dangerously-skip-permissions", "--mode", "auto"]);

  const s = scene(t);
  const chosen = team();
  chosen.bots[0].agent = "antigravity";
  chosen.bots[0].agyMode = "plan";
  s.seed(chosen);
  assert.equal(s.cli(["start", "Genie"]).code, 0);
  assert.deepEqual(plain(agentWords(runCall(s.calls()))), ["agy", "--settings", agySettingsPath(s, ID.main), "--dangerously-skip-permissions", "--mode", "plan"]);
  const restarted = s.cli(["restart", "Genie", "--force", "--json"]);
  assert.equal(restarted.code, 0, restarted.err);
  const second = s.calls().filter((c) => c[0] === "run")[1];
  assert.deepEqual(plain(agentWords(second)), ["agy", "--settings", agySettingsPath(s, ID.main), "--dangerously-skip-permissions", "--mode", "plan", "--continue"]);
  assert.deepEqual([restarted.json().mode, restarted.json().note], ["resume", null]);

  const bad = scene(t);
  const broken = team();
  broken.bots[0].agent = "antigravity";
  broken.bots[0].agyMode = "yolo";
  bad.seed(broken);
  const refused = bad.cli(["start", "Genie"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /Genie: Antigravity mode "yolo" isn't one of accept-edits, auto, plan\. Fix it with am edit /);
  assert.equal(refused.err.split("\n").filter((line) => line.includes('Antigravity mode "yolo"')).length, 1, "one clear line");
  assert.equal(bad.calls().filter((c) => c[0] === "run").length, 0, "nothing started");
});

test("Antigravity #2314: start and both kinds of restart refresh a private rule alongside the person's rules", (t) => {
  const s = scene(t);
  const f = team();
  Object.assign(f.bots[0], { agent: "antigravity", instructions: "Keep the cockpit log." });
  Object.assign(f.bots[2], { agent: "antigravity", instructions: "Inventory the cargo." });
  s.seed(f);
  const owner = join(s.project, "AGENTS.md");
  writeFileSync(owner, "Personal rules.\n");
  const ownerSettings = join(s.home, ".gemini/antigravity-cli/settings.json");
  const savedSettings = JSON.stringify({ trustedWorkspaces: [join(s.root, "personal-workspace")] });
  mkdirSync(dirname(ownerSettings), { recursive: true });
  writeFileSync(ownerSettings, savedSettings);

  const launch = (args) => {
    const r = s.cli([...args, "--json"]);
    assert.equal(r.code, 0, r.err);
    const words = r.json().argv;
    const dirs = grantsApart(words).dirs;
    assert.equal(dirs.length, 1);
    const path = join(dirs[0], "AGENTS.md");
    assert.ok(path.startsWith(join(s.app, "automagik-herdr/agy-briefings/")));
    assert.deepEqual(agyLaunchSettings(words).trustedWorkspaces, [s.project, dirs[0]]);
    assert.ok(!words.includes("--prompt-interactive") && !words.includes("-i"));
    return { path, mode: r.json().mode, text: readFileSync(path, "utf8") };
  };
  const first = launch(["start", "Genie"]);
  assert.match(first.text, /^<!-- Managed by am: Antigravity bot briefing -->\n<herdr-bot>/);
  assert.match(first.text, /Keep the cockpit log\./);
  assert.equal(statSync(first.path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(first.path)).mode & 0o777, 0o700);
  for (const [mode, flags] of [["fresh", ["--fresh"]], ["resume", []]]) {
    f.bots[0].instructions = `Check the ${mode} briefing.`;
    s.seed(f);
    const again = launch(["restart", "Genie", "--force", ...flags]);
    assert.equal(again.path, first.path);
    assert.match(again.text, new RegExp(`Check the ${mode} briefing\\.`));
    assert.equal(again.mode, mode);
  }
  const other = launch(["start", "Dev"]);
  assert.notEqual(other.path, first.path);
  assert.match(other.text, /Inventory the cargo\./);
  assert.doesNotMatch(other.text, /Check the resume briefing\./);
  assert.match(readFileSync(first.path, "utf8"), /Check the resume briefing\./);
  assert.equal(readFileSync(owner, "utf8"), "Personal rules.\n");
  assert.match(s.cli(["show", "Genie"]).out, /briefing +always-on Antigravity workspace rule.*--add-dir/);
  assert.match(s.cli(["show", "Genie", "--json"]).json().briefing, /AGENTS\.md/);

  writeFileSync(first.path, "A rule written by the person.\n");
  const r = s.cli(["restart", "Genie", "--force", "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /without its Antigravity workspace briefing/);
  assert.deepEqual(grantsApart(r.json().argv).dirs, []);
  assert.deepEqual(agyLaunchSettings(r.json().argv).trustedWorkspaces, [s.project]);
  assert.equal(readFileSync(first.path, "utf8"), "A rule written by the person.\n");
  assert.equal(readFileSync(ownerSettings, "utf8"), savedSettings);
});

test("Antigravity #2314: a failed briefing write warns and leaves out the briefing folder", (t) => {
  const s = scene(t);
  const file = team();
  file.bots[0].agent = "antigravity";
  s.seed(file);
  exe(join(s.root, "bin", "mktemp"), "#!/bin/sh\necho 'could not create the temporary rule file' >&2\nexit 1\n");

  const started = s.cli(["start", "Genie", "--json"]);
  assert.equal(started.code, 0, started.err);
  assert.match(started.err, /without its Antigravity workspace briefing.*could not create the temporary rule file/);
  const words = started.json().argv;
  assert.deepEqual(grantsApart(words).dirs, []);
  assert.deepEqual(agyLaunchSettings(words).trustedWorkspaces, [s.project]);
});

for (const symlinked of ["rule", "folder"]) {
  test(`Antigravity #2314: refuses a symlinked briefing ${symlinked} and leaves its target intact`, (t) => {
    const s = scene(t);
    const file = team();
    file.bots[0].agent = "antigravity";
    s.seed(file);
    const start = s.cli(["start", "Genie", "--json"]);
    assert.equal(start.code, 0, start.err);
    const [dir] = grantsApart(start.json().argv).dirs;
    const path = join(dir, "AGENTS.md");
    const targetDir = join(s.root, "other-rules");
    const target = join(targetDir, "AGENTS.md");
    // Keep the ownership mark so a writer following the link could replace the rule.
    const before = readFileSync(path);
    mkdirSync(targetDir);
    renameSync(path, target);
    const link = symlinked === "rule" ? path : dir;
    if (symlinked === "folder") rmdirSync(dir);
    symlinkSync(symlinked === "rule" ? target : targetDir, link);
    file.bots[0].instructions = "Refresh the briefing.";
    s.seed(file);

    const restart = s.cli(["restart", "Genie", "--force", "--fresh", "--json"]);
    assert.equal(restart.code, 0, restart.err);
    assert.match(restart.err, /the rule or its folder is not owned by am/);
    assert.deepEqual(grantsApart(restart.json().argv).dirs, []);
    assert.deepEqual(agyLaunchSettings(restart.json().argv).trustedWorkspaces, [s.project]);
    assert.deepEqual(readFileSync(target), before);
    assert.deepEqual(readdirSync(targetDir), ["AGENTS.md"]);
    assert.equal(realpathSync(link), symlinked === "rule" ? target : targetDir);
  });
}

test("Antigravity #2314: two projects with the same bot id get separate briefing folders", (t) => {
  const s = scene(t);
  const file = team();
  Object.assign(file.bots[0], { agent: "antigravity", instructions: "Log the first project." });
  s.seed(file);
  file.bots[0].instructions = "Log the second project.";
  const other = scratchProject(s.root, "other-project", { isGit: true, commit: true, bots: file });
  const start = (cwd) => {
    const r = s.cli(["start", "Genie", "--json"], { cwd });
    assert.equal(r.code, 0, r.err);
    const result = r.json();
    assert.ok(result.argv, r.out);
    const [dir] = grantsApart(result.argv).dirs;
    return join(dir, "AGENTS.md");
  };
  const first = start(s.project);
  const stopped = s.cli(["stop", "Genie", "--force"]);
  assert.equal(stopped.code, 0, stopped.err);
  const second = start(other);
  assert.notEqual(first, second);
  assert.match(readFileSync(first, "utf8"), /Log the first project\./);
  assert.match(readFileSync(second, "utf8"), /Log the second project\./);
});

test("Antigravity #2314: writes hostile briefing text byte for byte", (t) => {
  const s = scene(t);
  const file = team();
  const marker = join(s.root, "expanded");
  const instructions = [String.raw`Keep \n \t \c, %s %b, "double" and 'single' quotes.`,
    "```sh", '$(touch "' + marker + '")', "```", "Résumé."].join("\n");
  Object.assign(file.bots[0], { agent: "antigravity", instructions });
  s.seed(file);

  const r = s.cli(["start", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  const [dir] = grantsApart(r.json().argv).dirs;
  const expected = launchBriefingText({ self: file.bots[0], file, project: s.project });
  assert.ok(expected.includes(instructions));
  assert.deepEqual(readFileSync(join(dir, "AGENTS.md")), Buffer.from(
    `<!-- Managed by am: Antigravity bot briefing -->\n${expected}\n`));
  assert.equal(existsSync(marker), false);
});

test("Antigravity #812: create/edit set agyMode (auto clears), show, ls and doctor print it; a bad one is refused", (t) => {
  const s = scene(t);
  s.seed(team());
  const made = s.cli(["create", "--name", "Ag", "--agent", "antigravity", "--agy-mode", "plan", "--json"]);
  assert.equal(made.code, 0, made.err);
  assert.equal(made.json().bot.agyMode, "plan");
  const saved = s.bots().bots.find((b) => b.name === "Ag");
  assert.equal(saved.agyMode, "plan");
  assert.match(s.cli(["show", "Ag"]).out, /agy mode     plan/);
  assert.match(s.cli(["ls"]).out, /agy-mode plan/);
  const bad = s.cli(["create", "--name", "Nope", "--agent", "antigravity", "--agy-mode", "yolo"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--agy-mode: Antigravity mode "yolo" isn't one of accept-edits, auto, plan\./);
  assert.equal(s.cli(["edit", "Ag", "--agy-mode", "auto"]).code, 0);
  assert.equal(s.bots().bots.find((b) => b.name === "Ag").agyMode, undefined, "auto is the default, so it clears");
  assert.match(s.cli(["show", "Ag"]).out, /agy mode     auto/);
  const doctor = s.cli(["dsh-tui", "doctor", "--json"]);
  const row = doctor.json().checks.find((c) => c.check === `hc-proxy:${saved.id}`);
  assert.match(row.detail, /Ag: agy mode auto; agy trusted .*; agy allow /);
  assert.match(row.detail, new RegExp(`agy trusted ${s.project};`), "the seat's own folder is named (#879)");
  assert.match(row.detail, /agy deny .*command\(git push --force\)/);
});

test("mode #821: editing another agent warns that agy-mode only applies to Antigravity", (t) => {
  const s = scene(t);
  s.seed(team());
  const edited = s.cli(["edit", "Genie", "--agy-mode", "plan"]);
  assert.equal(edited.code, 0, edited.err);
  assert.match(edited.err, /--agy-mode only applies to Antigravity/);
  assert.equal(s.bots().bots[0].agyMode, "plan");
});

test("mode #821: empty modes read as auto in show, ls and doctor and clear on edit", (t) => {
  const s = scene(t);
  const file = team();
  Object.assign(file.bots[0], { agent: "antigravity", agyMode: "", worker: { agent: "antigravity", agyMode: "" } });
  s.seed(file);
  const shown = s.cli(["show", "Genie", "--json"]);
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.json().agyMode, "auto");
  assert.equal(shown.json().worker.agyMode, "auto");
  assert.doesNotMatch(shown.err, /agyMode/);
  assert.match(s.cli(["ls"]).out, /agy-mode auto/);
  const doctor = s.cli(["dsh-tui", "doctor", "--json"]);
  const row = doctor.json().checks.find((c) => c.check === `hc-proxy:${ID.main}`);
  assert.match(row.detail, /agy mode auto/);
  const edited = s.cli(["edit", "Genie", "--agy-mode=", "--worker-agy-mode="]);
  assert.equal(edited.code, 0, edited.err);
  assert.equal(s.bots().bots[0].agyMode, undefined);
  assert.deepEqual(s.bots().bots[0].worker, { agent: "antigravity" });
});

test("Antigravity #823: start and restart write a private permission file and pass --settings; the roster adds rules", (t) => {
  const s = scene(t);
  const f = team();
  f.bots[0].agent = "antigravity";
  f.bots[0].agyPermissions = { allow: ["command(npm publish)"], deny: ["command(git stash)"] };
  s.seed(f);
  const started = s.cli(["start", "Genie"]);
  assert.equal(started.code, 0, started.err);
  const path = agySettingsPath(s, ID.main);
  assert.deepEqual(plain(agentWords(runCall(s.calls()))), ["agy", "--settings", path, "--dangerously-skip-permissions", "--mode", "auto"]);
  assert.equal(statSync(path).mode & 0o777, 0o600, "the launch's file is private");
  assert.equal(statSync(join(s.app, "automagik-herdr/agy-settings")).mode & 0o777, 0o700, "in a private folder");
  const data = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(data.permissions.allow.includes("command(hc)"));
  for (const rule of ["command(mkdir)", "command(chmod)", "command(rg)", "command(sort)", "command(uniq)", "command(sed -n)"]) {
    assert.ok(data.permissions.allow.includes(rule), `writer seat allow ${rule}`);
  }
  for (const tool of AGY_SHELL_READ) {
    assert.ok(data.permissions.allow.includes(`command(${tool})`), `seat allow command(${tool})`);
  }
  for (const bad of ["command(bash)", "command(sh)", "command(env)", "command(xargs)",
    "command(find)", "command(awk)", "command(tee)", "command(sed)"]) {
    assert.equal(data.permissions.allow.includes(bad), false, `seat never allows ${bad}`);
  }
  assert.ok(data.permissions.allow.includes("command(npm publish)"), "the roster's allow is added");
  assert.ok(data.permissions.allow.includes(`write_file(${s.project})`), "a bot writes in its project");
  for (const rule of ["command(gh pr create)", "command(gh pr edit)", "command(gh pr comment)"]) {
    assert.ok(data.permissions.allow.includes(rule), `a writer opens and updates its PR: ${rule}`);
  }
  assert.equal(data.permissions.allow.includes("command(gh release view)"), false,
    "the fixed gh release deny would shadow it");
  for (const rule of AGY_FIXED_DENY) assert.equal(data.permissions.allow.includes(rule), false);
  assert.equal(data.permissions.allow.some((r) => r.startsWith("write_file(") && !r.endsWith(`${s.project})`)), false,
    "and nowhere else");
  for (const rule of AGY_FIXED_DENY) assert.ok(data.permissions.deny.includes(rule), `fixed deny ${rule}`);
  assert.ok(data.permissions.deny.includes("command(git stash)"), "the roster's deny is added");
  // Restart: the same file, rewritten from the source as it is now, and resumed with it.
  f.bots[0].agyPermissions = { allow: ["command(npm publish)", "command(bun publish)"], deny: [] };
  f.bots[2].agent = "antigravity";
  f.bots[2].rank = "reviewer";
  s.seed(f);
  const restarted = s.cli(["restart", "Genie", "--force", "--json"]);
  assert.equal(restarted.code, 0, restarted.err);
  assert.deepEqual([restarted.json().mode, restarted.json().note], ["resume", null]);
  const second = s.calls().filter((c) => c[0] === "run")[1];
  assert.deepEqual(plain(agentWords(second)), ["agy", "--settings", path, "--dangerously-skip-permissions", "--mode", "auto", "--continue"]);
  const again = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(again.permissions.allow.includes("command(bun publish)"));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  for (const rule of AGY_FIXED_DENY) assert.ok(again.permissions.deny.includes(rule));
  // A reviewer seat (#840) gets all 24 read-only shell tools, no write_file, no writer-only tools, no launchers.
  const revStarted = s.cli(["start", "Dev"]);
  assert.equal(revStarted.code, 0, revStarted.err);
  const revData = JSON.parse(readFileSync(agySettingsPath(s, ID.dev), "utf8"));
  for (const rule of ["command(hc ls)", "command(hc get)", "command(hc read)", "command(hc wait)", "command(hc send)"]) {
    assert.ok(revData.permissions.allow.includes(rule), `reviewer seat allow ${rule}`);
  }
  for (const rule of ["command(hc)", "command(hc run)", "command(hc exec)"]) {
    assert.equal(revData.permissions.allow.includes(rule), false, `reviewer seat excludes ${rule}`);
  }
  for (const tool of AGY_SHELL_READ) {
    assert.ok(revData.permissions.allow.includes(`command(${tool})`), `reviewer seat allow command(${tool})`);
  }
  assert.equal(revData.permissions.allow.some((r) => r.startsWith("write_file(")), false);
  for (const rule of ["command(mkdir)", "command(chmod)", "command(rg)", "command(sort)", "command(uniq)", "command(sed -n)"]) {
    assert.equal(revData.permissions.allow.includes(rule), false, `reviewer seat excludes ${rule}`);
  }
  for (const bad of ["command(bash)", "command(sh)", "command(env)", "command(xargs)",
    "command(find)", "command(awk)", "command(tee)", "command(sed)"]) {
    assert.equal(revData.permissions.allow.includes(bad), false, `reviewer seat never allows ${bad}`);
  }
});

test("Antigravity #823: a symlinked permission folder or file is refused, never followed", (t) => {
  // A symlinked folder: the writer refuses and writes nothing through it.
  const s = scene(t);
  const f = team();
  f.bots[0].agent = "antigravity";
  s.seed(f);
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  const elsewhere = join(s.root, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(s.app, "automagik-herdr/agy-settings"));
  const folder = s.cli(["start", "Genie"]);
  assert.equal(folder.code, 1);
  assert.match(folder.err, /is a symlink/);
  assert.deepEqual(readdirSync(elsewhere), [], "nothing written through the link");
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 0, "nothing started");
  // A symlinked file: refused too, and its target is untouched.
  const s2 = scene(t);
  const f2 = team();
  f2.bots[0].agent = "antigravity";
  s2.seed(f2);
  mkdirSync(join(s2.app, "automagik-herdr/agy-settings"), { recursive: true });
  const target = join(s2.root, "target.json");
  writeFileSync(target, "{}\n");
  symlinkSync(target, agySettingsPath(s2, ID.main));
  const file = s2.cli(["start", "Genie"]);
  assert.equal(file.code, 1);
  assert.match(file.err, /is a symlink/);
  assert.equal(readFileSync(target, "utf8"), "{}\n", "the link's target is untouched");
});

test("Antigravity deny profile: create, inspect, override, reset and clear individual lists", (t) => {
  const s = scene(t);
  const merge = "command(gh pr merge)", stash = "command(git stash)", rebase = "command(git rebase)";
  const saved = () => s.bots().bots[0];
  const edit = (...args) => {
    const r = s.cli(["edit", "Genie", ...args]);
    assert.equal(r.code, 0, r.err);
  };
  const help = s.cli(["--help"]).out;
  assert.match(help, /--agy-deny-profile strict\|lead/);
  assert.match(help, /--agy-drop-deny RULE/);
  assert.match(help, /non-reviewer main, captain or integrator/);
  const made = s.cli(["create", "--name", "Genie", "--agent", "antigravity", "--agy-deny-profile", "lead",
    "--agy-deny", rebase, "--agy-drop-deny", stash, "--agy-drop-deny", rebase, "--json"]);
  assert.equal(made.code, 0, made.err);
  assert.equal(saved().agyDenyProfile, "lead");
  assert.deepEqual(saved().agyPermissions, { allow: [], deny: [rebase], dropDeny: [stash, rebase] });
  const human = s.cli(["show", "Genie"]).out;
  assert.match(human, /agy deny profile +lead/);
  assert.match(human, /worker agy deny .*command\(gh pr merge\)/);
  assert.match(s.cli(["ls"]).out, /agy-deny-profile lead/);
  const doctor = s.cli(["dsh-tui", "doctor", "--json"]).json();
  const check = doctor.checks.find((c) => c.check === `hc-proxy:${made.json().id}`);
  assert.match(check.detail, /agy deny profile lead/);
  const show = () => s.cli(["show", "Genie", "--json"]).json();
  for (const row of [show(), doctor.bots[0], check]) {
    assert.equal(row.agyDenyProfile, "lead");
    assert.ok(row.agyPermissions.allow.includes(merge));
    assert.ok(!row.agyPermissions.deny.includes(merge));
    assert.ok(row.agyPermissions.allow.includes(stash));
    assert.ok(!row.agyPermissions.deny.includes(stash));
    assert.ok(row.agyPermissions.deny.includes(rebase));
    assert.ok(!row.agyPermissions.allow.includes(rebase));
    assert.deepEqual(row.workerAgyPermissions.deny, [...AGY_FIXED_DENY, ...AGY_MERGE_DENY, ...AGY_KILL_DENY]);
    assert.equal(row.workerAgyPermissions.allow.includes(merge), false);
  }
  edit("--agy-deny-profile=", "--agy-drop-deny", stash, "--agy-drop-deny", stash, "--agy-deny=");
  assert.equal(saved().agyDenyProfile, undefined);
  assert.deepEqual(saved().agyPermissions, { allow: [], deny: [], dropDeny: [stash] });
  assert.deepEqual(show().agyPermissions.deny, AGY_FIXED_DENY.filter((r) => r !== stash));
  assert.ok(show().agyPermissions.allow.includes(merge));
  edit("--agy-allow", "command(npm publish)");
  assert.deepEqual(saved().agyPermissions.dropDeny, [stash]);
  edit("--agy-drop-deny=");
  assert.deepEqual(saved().agyPermissions, { allow: ["command(npm publish)"], deny: [] });
  edit("--agy-deny-profile", "lead", "--agy-drop-deny", rebase, "--agy-deny", merge);
  assert.ok(show().agyPermissions.deny.includes(merge));
  assert.equal(show().agyPermissions.allow.includes(merge), false);
  edit("--no-agy-permissions");
  assert.equal(saved().agyPermissions, undefined);
  assert.equal(saved().agyDenyProfile, "lead");
  edit("--agy-deny-profile", "strict");
  assert.equal(saved().agyDenyProfile, undefined);
  assert.equal(show().agyDenyProfile, "strict");
  assert.deepEqual(show().agyPermissions.deny, AGY_FIXED_DENY);
  assert.ok(show().agyPermissions.allow.includes(merge));
  assert.doesNotMatch(s.cli(["ls"]).out, /agy-deny-profile/);
});

test("Antigravity deny profile: captain/integrator seats opt in; invalid settings, plain members and reviewers fail before save", (t) => {
  const s = scene(t);
  s.seed(team());
  const merge = "command(gh pr merge)", stash = "command(git stash)";
  const refused = (args, pattern) => {
    const before = s.bots();
    const result = s.cli(args);
    assert.equal(result.code, 2, result.err);
    assert.match(result.err, pattern);
    assert.deepEqual(s.bots(), before);
  };
  for (const args of [["--agy-deny-profile", "lead"], ["--agy-drop-deny", stash]]) {
    refused(["create", "--name", "Member", "--agent", "antigravity", ...args], /non-reviewer main, captain or integrator bot seat/);
    refused(["create", "--name", "DevSeat", "--agent", "antigravity", "--rank", "dev", ...args], /non-reviewer main, captain or integrator bot seat/);
    refused(["edit", "Captain", ...args], /non-reviewer main, captain or integrator bot seat/);
    refused(["edit", "Genie", "--rank", "reviewer", ...args], /non-reviewer main, captain or integrator bot seat/);
  }
  for (const rank of ["captain", "integrator"]) {
    const made = s.cli(["create", "--name", `Lead-${rank}`, "--agent", "antigravity", "--rank", rank,
      "--agy-deny-profile", "lead", "--agy-drop-deny", stash, "--json"]);
    assert.equal(made.code, 0, made.err);
    const info = s.cli(["show", `Lead-${rank}`, "--json"]).json();
    assert.equal(info.agyDenyProfile, "lead");
    assert.ok(info.agyPermissions.allow.includes(merge));
    assert.ok(!info.agyPermissions.deny.includes(merge));
    assert.ok(!info.agyPermissions.deny.includes(stash));
    assert.deepEqual(info.workerAgyPermissions.deny, [...AGY_FIXED_DENY, ...AGY_MERGE_DENY, ...AGY_KILL_DENY]);
  }
  refused(["edit", "Genie", "--agy-deny-profile", "other"], /strict, lead/);
  refused(["edit", "Genie", "--agy-drop-deny", "bad"], /isn't a rule/);
  refused(["edit", "Genie", "--agy-drop-deny=", "--no-agy-permissions"], /--no-agy-permissions.*--agy-drop-deny/);
  for (const cmd of ["gh pr merge", "rm -rf", "git push --force", "git reset --hard", "am edit", "gh release", "hc keys"]) {
    refused(["edit", "Genie", "--agy-drop-deny", `command(${cmd})`], /lead-workflow.*git stash/);
  }
  const warned = s.cli(["edit", "Genie", "--agy-deny-profile", "lead", "--agy-drop-deny", stash]);
  assert.equal(warned.code, 0, warned.err);
  assert.match(warned.err, /--agy-deny-profile only applies to Antigravity/);
  const reviewer = ["edit", "Genie", "--rank", "reviewer"];
  refused([...reviewer, "--agy-deny-profile="], /--agy-drop-deny=/);
  refused([...reviewer, "--agy-drop-deny="], /--agy-deny-profile=/);
  const clear = s.cli([...reviewer, "--agy-deny-profile=", "--agy-drop-deny="]);
  assert.equal(clear.code, 0, clear.err);
  assert.equal(s.bots().bots[0].rank, "reviewer");
  assert.deepEqual(checkBots(s.bots()), []);
});

test("Antigravity deny profile: main handover removes exceptions only when the demoted bot cannot keep them", (t) => {
  const stash = "command(git stash)";
  for (const keep of [undefined, { allow: ["command(npm publish)"], deny: ["command(git rebase)"] }]) {
    const s = scene(t);
    const file = team();
    Object.assign(file.bots[0], { agent: "antigravity", agyDenyProfile: "lead",
      agyPermissions: { allow: [], deny: [], ...keep, dropDeny: [stash] } });
    s.seed(file);
    const r = s.cli(["main", "Captain", "--json"]);
    assert.equal(r.code, 0, r.err);
    const old = s.bots().bots[0];
    assert.equal(old.kind, "member");
    assert.equal(old.agyDenyProfile, undefined);
    assert.deepEqual(old.agyPermissions, keep);
    assert.deepEqual(checkBots(s.bots()), []);
  }
  for (const rank of ["captain", "integrator"]) {
    const s = scene(t);
    const file = team();
    Object.assign(file.bots[0], { agent: "antigravity", rank, agyDenyProfile: "lead",
      agyPermissions: { allow: [], deny: [], dropDeny: [stash] } });
    s.seed(file);
    const r = s.cli(["main", "Captain", "--json"]);
    assert.equal(r.code, 0, r.err);
    const old = s.bots().bots[0];
    assert.equal(old.kind, "member");
    assert.equal(old.agyDenyProfile, "lead");
    assert.deepEqual(old.agyPermissions, { allow: [], deny: [], dropDeny: [stash] });
    assert.deepEqual(checkBots(s.bots()), []);
  }
});

test("Antigravity #823: --agy-allow/--agy-deny add rules, clear with one empty value, and show, ls and doctor print the lists", (t) => {
  const s = scene(t);
  s.seed(team());
  const made = s.cli(["create", "--name", "Ag", "--agent", "antigravity", "--agy-allow", "command(npm publish)",
    "--agy-allow", "command(hc)", "--agy-deny", "command(git stash)", "--json"]);
  assert.equal(made.code, 0, made.err);
  const saved = s.bots().bots.find((b) => b.id === made.json().id);
  assert.deepEqual(saved.agyPermissions, { allow: ["command(npm publish)", "command(hc)"], deny: ["command(git stash)"] });
  const show = s.cli(["show", "Ag"]).out;
  assert.match(show, new RegExp(`  agy trusted  ${s.project}`), "the seat trusts its project");
  assert.match(show, /agy allow .*command\(hc\)/);
  assert.match(show, /agy allow .*command\(npm publish\)/);
  assert.match(show, /agy deny .*command\(git stash\)/);
  assert.match(show, /agy deny .*command\(git push --force\)/, "the fixed denies are shown too");
  assert.match(s.cli(["ls"]).out, /agy-allow \d+ deny \d+/);
  // Given values replace that list; one empty value clears it.
  assert.equal(s.cli(["edit", "Ag", "--agy-allow", "command(bun)"]).code, 0);
  assert.deepEqual(s.bots().bots.find((b) => b.name === "Ag").agyPermissions.allow, ["command(bun)"]);
  assert.equal(s.cli(["edit", "Ag", "--agy-deny="]).code, 0);
  assert.deepEqual(s.bots().bots.find((b) => b.name === "Ag").agyPermissions, { allow: ["command(bun)"], deny: [] });
  assert.equal(s.cli(["edit", "Ag", "--no-agy-permissions"]).code, 0);
  assert.equal(s.bots().bots.find((b) => b.name === "Ag").agyPermissions, undefined);
  // Junk is refused by name, and nothing is saved.
  const before = readFileSync(s.botsPath, "utf8");
  const bad = s.cli(["edit", "Ag", "--agy-allow", "nope"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--agy-allow: "nope" isn't a rule \(command\(\.\.\.\) or write_file\(\.\.\.\)\)/);
  assert.equal(readFileSync(s.botsPath, "utf8"), before, "nothing was saved");
  assert.equal(s.cli(["edit", "Ag", "--agy-allow", "write_file(rel)"]).code, 2);
  // Doctor: the effective lists per bot, and the host's sandbox row.
  assert.equal(s.cli(["edit", "Ag", "--agy-allow", "command(npm publish)"]).code, 0);
  const doctor = s.cli(["dsh-tui", "doctor", "--json"]).json();
  const row = doctor.checks.find((c) => c.check === `hc-proxy:${saved.id}`);
  assert.ok(row.agyPermissions.allow.includes("command(npm publish)"));
  assert.ok(row.agyPermissions.allow.includes(`write_file(${s.project})`));
  for (const rule of AGY_FIXED_DENY) assert.ok(row.agyPermissions.deny.includes(rule));
  // #879: the seat's own project folder, never its parent or the home; a worker's worktree is
  // only known at launch, so the plan names it as such.
  assert.deepEqual(row.agyPermissions.trustedWorkspaces, [s.project]);
  for (const wrong of [dirname(s.project), s.home, "/"]) {
    assert.equal(row.agyPermissions.trustedWorkspaces.includes(wrong), false, `never ${wrong}`);
  }
  assert.deepEqual(row.workerAgyPermissions.trustedWorkspaces, ["<worktree>"]);
  const doctorText = s.cli(["dsh-tui", "doctor"]).out;
  assert.match(doctorText, new RegExp(`agy trusted ${s.project}`));
  assert.match(doctorText, /worker agy trusted <worktree>/);
  const sandbox = doctor.checks.find((c) => c.check === "agy-sandbox");
  assert.ok(sandbox, "a host-level sandbox row when a bot runs agy");
  assert.equal(sandbox.ok, true);
  if (process.platform !== "linux" && process.platform !== "darwin") assert.match(sandbox.detail, /isn't one agy's terminal sandbox is known on/);
  assert.equal(doctor.checks.filter((c) => c.check === "agy-sandbox").length, 1, "one host-level row, not one per bot");
});

test("Antigravity #1046: every launch, review included, trusts its own folder; review stays read-only", (t) => {
  const s = scene(t);
  const f = team();
  f.bots[0].agent = "antigravity";
  f.bots[0].rank = "reviewer";
  f.bots[0].worker = { agent: "antigravity" };
  f.bots[1].agent = "antigravity";
  f.bots[1].rank = "dev";
  f.bots[1].worker = { agent: "antigravity" };
  s.seed(f);
  const doctor = s.cli(["dsh-tui", "doctor", "--json"]).json();
  const reviewer = doctor.checks.find((c) => c.check === `hc-proxy:${ID.main}`);
  assert.deepEqual(reviewer.agyPermissions.trustedWorkspaces, [s.project], "the reviewer seat trusts its project");
  assert.deepEqual(reviewer.workerAgyPermissions.trustedWorkspaces, ["<worktree>"], "its review worker trusts its worktree at launch");
  assert.equal(reviewer.agyPermissions.allow.some((rule) => rule.startsWith("write_file(")), false, "the reviewer seat stays read-only");
  assert.equal(reviewer.workerAgyPermissions.allow.some((rule) => rule.startsWith("write_file(")), false, "its review worker stays read-only");
  const text = s.cli(["dsh-tui", "doctor"]).out;
  assert.match(text, new RegExp(`agy trusted ${s.project}; agy allow `), "the reviewer seat prints its trusted folder");
  assert.match(text, /worker agy trusted <worktree>; worker agy allow /, "the review worker prints its worktree");
  // A writer seat and its writer worker: the project, and (at launch) its worktree.
  const writer = doctor.checks.find((c) => c.check === `hc-proxy:${ID.cap}`);
  assert.deepEqual(writer.agyPermissions.trustedWorkspaces, [s.project]);
  assert.deepEqual(writer.workerAgyPermissions.trustedWorkspaces, ["<worktree>"]);
  assert.match(text, new RegExp(`agy trusted ${s.project}; agy allow `));
  assert.match(text, /worker agy trusted <worktree>; worker agy allow /);
  // show carries the same effective rows as ls and doctor (botRow's JSON).
  const show = s.cli(["show", "Genie", "--json"]).json();
  assert.deepEqual(show.agyPermissions.trustedWorkspaces, [s.project]);
  assert.deepEqual(show.workerAgyPermissions.trustedWorkspaces, ["<worktree>"]);
  assert.match(s.cli(["show", "Genie"]).out, new RegExp(`agy trusted  ${s.project}`));
  const cap = s.cli(["show", "Captain", "--json"]).json();
  assert.deepEqual(cap.agyPermissions.trustedWorkspaces, [s.project]);
  assert.deepEqual(cap.workerAgyPermissions.trustedWorkspaces, ["<worktree>"]);
  // #884 Low B: plain show names the worker default's trusted folder too: the worktree
  // placeholder for every role, review included.
  assert.match(s.cli(["show", "Genie"]).out, new RegExp(`worker agy trusted  <worktree>`));
  assert.match(s.cli(["show", "Captain"]).out, /worker agy trusted  <worktree>/);
  // The reviewer seat trusts both folders and keeps its read-only allow list.
  const started = s.cli(["start", "Genie", "--json"]);
  assert.equal(started.code, 0, started.err);
  const words = started.json().argv;
  const seatFile = agyLaunchSettings(words);
  assert.deepEqual(seatFile.trustedWorkspaces, [s.project, ...grantsApart(words).dirs]);
  assert.equal(seatFile.permissions.allow.some((rule) => rule.startsWith("write_file(")), false, "and writes nothing");
});

test("Antigravity #884 Low A: a project at the home folder trusts nothing and leaves the key out", (t) => {
  const s = scene(t);
  // The home folder is itself the project: its key resolves to HOME, which agy must never trust.
  git(s.home, "init", "-q");
  git(s.home, "commit", "-q", "--allow-empty", "-m", "start");
  const f = team();
  f.bots[0].agent = "antigravity";
  mkdirSync(join(s.home, ".herdr"), { recursive: true });
  writeFileSync(join(s.home, ".herdr/bots.json"), `${JSON.stringify(f, null, 2)}\n`);
  const show = s.cli(["show", "Genie", "--json"], { cwd: s.home }).json();
  assert.deepEqual(show.agyPermissions.trustedWorkspaces, [], "the home folder is never trusted");
  assert.match(s.cli(["show", "Genie"], { cwd: s.home }).out, /agy trusted  -/);
  const started = s.cli(["start", "Genie", "--json"], { cwd: s.home });
  assert.equal(started.code, 0, started.err);
  const words = started.json().argv;
  const dirs = grantsApart(words).dirs;
  assert.equal(dirs.length, 1, "the launch still passes the briefing through --add-dir");
  assert.match(readFileSync(join(dirs[0], "AGENTS.md"), "utf8"), /^<!-- Managed by am: Antigravity bot briefing -->/);
  const data = agyLaunchSettings(words);
  assert.equal("trustedWorkspaces" in data, false, "the file leaves the key out");
  assert.ok(data.permissions.allow.includes(`write_file(${s.home})`), "the writer rule still names the project");
});

test("Antigravity #884: restart --cwd writes DIR into the seat's permission file, never the project", (t) => {
  const s = scene(t);
  const f = team();
  f.bots[0].agent = "antigravity";
  s.seed(f);
  const old = term("t5", { bot: ID.main, cwd: s.project, argv: ["agy", "--mode", "auto"], app: "antigravity" });
  old.foreground.cwd = s.project;
  old.labels = { ...old.labels, role: "main", "agent.session": SID };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [old], next: 100 }));
  const dir = join(s.root, "moved");
  mkdirSync(dir);
  assert.equal(s.cli(["restart", "Genie", "--cwd", dir, "--json"]).code, 0);
  const path = agySettingsPath(s, ID.main);
  assert.deepEqual(plain(agentWords(runCall(s.calls()))), ["agy", "--settings", path, "--dangerously-skip-permissions", "--mode", "auto", "--conversation", SID]);
  // #884 M1/Low 2: --cwd DIR makes DIR the working folder trusted alongside the briefing.
  const data = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(data.trustedWorkspaces, [dir, ...grantsApart(agentWords(runCall(s.calls()))).dirs]);
  assert.ok(data.permissions.allow.includes(`write_file(${dir})`), "write_file names DIR");
  assert.equal(data.permissions.allow.includes(`write_file(${s.project})`), false, "never the project");
  assert.equal(data.trustedWorkspaces.includes(s.project), false, "the project isn't trusted");
  assert.equal(runCall(s.calls())[runCall(s.calls()).indexOf("--cwd") + 1], dir, "the pane runs in DIR");
});

test("Antigravity #823: restart --tree writes the permission file of a worker helper and resumes it with it", (t) => {
  const s = scene(t);
  const f = team();
  f.bots[0].agent = "antigravity";
  s.seed(f);
  const old = term("t5", { bot: ID.main, cwd: s.project, argv: ["agy"], app: "antigravity" });
  old.foreground = { argv: ["agy", "--mode", "auto"], cwd: s.project, pid: 1 };
  old.labels = { ...old.labels, role: "main", "agent.session": SID };
  const wt = join(s.root, "proj.worktrees", "fix-823");
  mkdirSync(wt, { recursive: true });
  const worker = { ...term("t7", { argv: ["agy", "--mode", "auto", "-i", "do the task"], app: "antigravity", cwd: wt, parent: "t5" }),
    name: "fix-823-dev", die_with_parent: true,
    argv: ["agy", "--mode", "auto", "-i", "do the task"],
    labels: { "worker.of": ID.main, branch: "fix/823", "worker.role": "dev" } };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [old, worker], next: 100 }));
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(ledgerPath(s.app), `${JSON.stringify({ event: "start", kind: "worker", terminal: "t7", pid: 1, botId: ID.main,
    task: "fix-823", branch: "fix/823", project: s.project, lead: ID.main, worktree: wt, agent: "antigravity", role: "dev" })}\n`);
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  const runs = s.calls().filter((c) => c[0] === "run");
  assert.equal(runs.length, 2, "the bot and its helper");
  const seatPath = agySettingsPath(s, ID.main);
  const helperPath = agySettingsFile(agySettingsDir(s.app), ID.main, "worker", "dev", wt);
  assert.deepEqual(plain(agentWords(runs[0])), ["agy", "--settings", seatPath, "--dangerously-skip-permissions", "--mode", "auto", "--conversation", SID]);
  assert.deepEqual(plain(agentWords(runs[1])), ["agy", "--dangerously-skip-permissions", "--mode", "auto", "--settings", helperPath, "--continue"]);
  assert.equal(statSync(helperPath).mode & 0o777, 0o600);
  // #879: the seat trusts its project and briefing. The helper trusts its worktree.
  const seat = JSON.parse(readFileSync(seatPath, "utf8"));
  assert.deepEqual(seat.trustedWorkspaces, [s.project, ...grantsApart(agentWords(runs[0])).dirs]);
  for (const wrong of [dirname(s.project), s.home, "/"]) {
    assert.equal(seat.trustedWorkspaces.includes(wrong), false, `the seat never trusts ${wrong}`);
  }
  const data = JSON.parse(readFileSync(helperPath, "utf8"));
  assert.deepEqual(data.trustedWorkspaces, [wt], "the helper trusts only its worktree");
  assert.equal(data.trustedWorkspaces.includes(s.project), false, "not the project");
  assert.equal(data.trustedWorkspaces.includes(dirname(wt)), false, "not the worktrees' parent");
  assert.ok(data.permissions.allow.includes(`write_file(${wt})`), "the helper writes in its worktree");
  assert.ok(!data.permissions.allow.includes(`write_file(${s.project})`), "not in the project");
  for (const rule of AGY_FIXED_DENY) assert.ok(data.permissions.deny.includes(rule));
});

// ---- edit, rm, category ----
test("#730 local save: two planned leads warn without blocking an unrelated edit", (t) => {
  const s = scene(t);
  const file = team();
  const lead = ID.plan;
  for (const b of file.bots.slice(1, 3)) b.lead = lead;
  s.seed(file);
  const saved = s.cli(["edit", "Genie", "--role", "updated"]);
  assert.equal(saved.code, 0, saved.err);
  assert.equal(s.bots().bots[0].role, "updated");
  for (const id of [ID.cap, ID.dev]) {
    assert.ok(saved.err.includes(`Warning: ${id}: lead ${lead} is planned; reports to the main bot`), saved.err);
    assert.equal(s.bots().bots.find((b) => b.id === id).lead, lead);
    assert.equal(s.cli(["show", id, "--json"]).json().lead, ID.main);
  }
});

test("#730 local save: explicitly choosing a planned lead still refuses create and edit", (t) => {
  const s = scene(t);
  s.seed(team());
  const before = readFileSync(s.botsPath, "utf8");
  for (const args of [["edit", "Dev"], ["create", "--name", "New", "--agent", "claude"]]) {
    const refused = s.cli([...args, "--lead", "Studio"]);
    assert.equal(refused.code, 1, refused.err);
    assert.match(refused.err, /Studio is planned, so it can't lead a bot yet\./);
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  }
});

test("#730 an unrelated edit refuses a malformed roster and keeps its exact bytes", async (t) => {
  const s = scene(t);
  const rows = [
    ["unknown lead", (f) => { f.bots[2].lead = "b-zzzzzzzzzz"; }, /lead b-zzzzzzzzzz is missing/],
    ["empty lead", (f) => { f.bots[2].lead = ""; }, /lead  is missing/],
    ["non-text number lead", (f) => { f.bots[2].lead = 42; }, /lead 42 is missing/],
    ["non-text boolean lead", (f) => { f.bots[2].lead = false; }, /lead false is missing/],
    ["non-text object lead", (f) => { f.bots[2].lead = {}; }, /lead \[object Object\] is missing/],
    ["non-text array lead", (f) => { f.bots[2].lead = []; }, /lead  is missing/],
    ["duplicate ids", (f) => f.bots.push({ ...f.bots[2] }), /id used twice/],
    ["self lead", (f) => { f.bots[2].lead = ID.dev; }, /leads back to this bot/],
    ["lead cycle", (f) => { f.bots[1].lead = ID.dev; f.bots[2].lead = ID.cap; }, /leads back to this bot/],
    ["unknown main kind", (f) => { f.bots[0].kind = "unknown"; }, /unknown kind/],
  ];
  for (const [name, breakFile, why] of rows) {
    const file = team();
    breakFile(file);
    s.seed(file);
    const before = readFileSync(s.botsPath, "utf8");
    const run = name === "unknown lead" ? s.cli : s.dispatch;
    const refused = await run(["edit", "Studio", "--role", "updated"]);
    assert.equal(refused.code, 1, `${name}: ${refused.err}`);
    assert.match(refused.err, why, name);
    assert.equal(readFileSync(s.botsPath, "utf8"), before, name);
  }
});

test("edit: partial changes keep the rest; --unplanned, --no-model; a lead cycle is refused", (t) => {
  const s = scene(t);
  const f = team();
  f.bots[1].model = "opus";
  f.bots[1].extra = "kept";
  s.seed(f);
  assert.equal(s.cli(["edit", "Captain", "--role", "leads eng", "--no-model"]).code, 0);
  let cap = s.bots().bots.find((b) => b.id === ID.cap);
  assert.equal(cap.role, "leads eng");
  assert.equal(cap.model, undefined);
  assert.equal(cap.extra, "kept");
  assert.equal(cap.category, "eng");
  assert.equal(cap.instructions, "i");
  const cycle = s.cli(["edit", "Captain", "--lead", "Dev"]);
  assert.equal(cycle.code, 1);
  assert.match(cycle.err, /Dev reports to Captain, so it can't be its lead/);
  const unplan = s.cli(["edit", ID.plan, "--unplanned"]);
  assert.match(unplan.err, /needs a coding agent/);
  assert.equal(s.cli(["edit", ID.plan, "--unplanned", "--agent", "codex"]).code, 0);
  assert.equal(s.bots().bots.find((b) => b.id === ID.plan).planned, undefined);
  assert.equal(s.cli(["edit", "Dev", "--lead", "Genie"]).code, 0);
  assert.equal(s.bots().bots.find((b) => b.id === ID.dev).lead, undefined, "the main bot as lead is stored as no lead");
  const json = s.cli(["edit", "Dev", "--name", "Developer", "--json"]).json();
  assert.equal(json.id, ID.dev);
  assert.equal(json.bot.name, "Developer");
  cap = s.bots().bots.find((b) => b.id === ID.cap);
  assert.equal(cap.name, "Captain");
});

test("edit saves instructions at the limit and leaves the roster intact on refusal", (t) => {
  const s = scene(t);
  s.seed(team());
  const atLimit = "x".repeat(MAX_INSTRUCTIONS);
  const saved = s.cli(["edit", "Captain", "--instructions-file", "-"], { input: `${atLimit}\n` });
  assert.equal(saved.code, 0, saved.err);
  assert.equal(s.bots().bots.find((b) => b.id === ID.cap).instructions, atLimit);

  const before = readFileSync(s.botsPath);
  const overLimit = atLimit + "y";
  const refused = s.cli(["edit", "Captain", "--instructions-file", "-"], { input: `${overLimit}\n` });
  assert.equal(refused.code, 1);
  assert.ok(refused.err.includes(`Instructions are ${overLimit.length} characters; the limit is ${MAX_INSTRUCTIONS}. Nothing was saved.`),
    refused.err);
  assert.deepEqual(readFileSync(s.botsPath), before);
});

test("rm: a main bot with members and a lead with members are refused; a member goes; the last bot deletes the file", (t) => {
  const s = scene(t);
  s.seed(team());
  const main = s.cli(["rm", "Genie"]);
  assert.equal(main.code, 1);
  assert.match(main.err, /main bot and its project still has 3 other bots/);
  const lead = s.cli(["rm", "Captain"]);
  assert.equal(lead.code, 1);
  assert.match(lead.err, /Captain leads Dev/);
  assert.equal(s.bots().bots.length, 4, "nothing written");
  for (const b of ["Dev", "Captain", "Studio"]) assert.equal(s.cli(["rm", b]).code, 0);
  const last = s.cli(["rm", "Genie", "--json"]);
  assert.equal(last.code, 0, last.err);
  assert.equal(last.json().deletedFile, true);
  assert.equal(existsSync(s.botsPath), false);
});

test("category add, edit, order, rm (refused while used); ls --json lists them", (t) => {
  const s = scene(t);
  s.seed(team());
  assert.equal(s.cli(["category", "add", "--title", "Quality", "--sub", "tests"]).out.trim(), "quality");
  assert.equal(s.cli(["category", "add", "--title", "Shared"]).out.trim(), "shared");
  assert.equal(s.cli(["category", "edit", "quality", "--sub", ""]).code, 0);
  assert.equal(s.bots().categories.find((c) => c.id === "quality").sub, undefined);
  assert.equal(s.cli(["category", "order", "shared", "quality"]).code, 0);
  assert.deepEqual(s.bots().categories.map((c) => c.id), ["shared", "quality", "eng"]);
  const used = s.cli(["category", "rm", "eng"]);
  assert.equal(used.code, 1);
  assert.match(used.err, /Captain is in eng/);
  assert.equal(s.cli(["category", "rm", "Shared"]).code, 0);
  const ls = s.cli(["category", "ls", "--json"]).json();
  assert.deepEqual(ls.categories.map((c) => [c.id, c.bots]), [["quality", []], ["eng", [ID.cap]]]);
});

// ---- the stale-snapshot rule ----
const instructionsDigest = (text) => createHash("sha256").update(text).digest("hex");

test("am edit checks the instructions SHA-256 against the UTF-8 text am show reported", (t) => {
  const s = scene(t);
  const file = team();
  file.bots[2].instructions = "  Review café 🧪\r\nKeep the whitespace.\n\n";
  s.seed(file);
  const show = s.cli(["show", "Dev", "--json"]);
  assert.equal(show.code, 0, show.err);
  assert.equal(show.json().instructions, file.bots[2].instructions);
  const args = ["edit", "Dev", "--expect-instructions-sha256", instructionsDigest(show.json().instructions).toUpperCase(),
    "--instructions-file", "-", "--json"];
  const saved = s.cli(args, { input: "New instructions.\n" });
  assert.equal(saved.code, 0, saved.err);
  assert.equal(s.bots().bots[2].instructions, "New instructions.");
  const before = readFileSync(s.botsPath);
  const stale = s.cli(args, { input: "Stale replacement.\n" });
  assert.equal(stale.code, 1, stale.err);
  assert.equal(stale.json().refused, "instructions-changed");
  assert.deepEqual(readFileSync(s.botsPath), before);
});

test("am edit can populate absent instructions with the empty-string SHA-256", (t) => {
  const s = scene(t);
  const file = team();
  delete file.bots[2].instructions;
  s.seed(file);
  const show = s.cli(["show", "Dev", "--json"]);
  assert.equal(show.code, 0, show.err);
  assert.equal(show.json().instructions, "");
  const saved = s.cli(["edit", "Dev", "--expect-instructions-sha256", instructionsDigest(""),
    "--instructions", "First instructions.", "--expect-no-pane", "--json"]);
  assert.equal(saved.code, 0, saved.err);
  assert.equal(s.bots().bots[2].instructions, "First instructions.");
});

test("am edit rejects invalid instructions SHA-256 usage and refuses linked edits before contacting the target", (t) => {
  const s = scene(t);
  s.seed(team());
  const before = readFileSync(s.botsPath);
  const flag = "--expect-instructions-sha256";
  const hash = instructionsDigest("i");
  for (const args of [
    ["edit", "Dev", flag, hash, "--role", "changed"],
    ["edit", "Dev", flag, hash.slice(1), "--instructions", ""],
    ["edit", "Dev", flag, "g".repeat(64), "--instructions", ""],
    ["edit", "Dev", flag, "", "--instructions", ""],
    ["create", "--name", "New", "--agent", "claude", flag, hash, "--instructions", ""],
  ]) {
    const r = s.cli(args);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /--expect-instructions-sha256/);
  }
  const linked = s.cli(["edit", "Dev", flag, hash, "--instructions", "", "--machine", "linked", "--project", s.project, "--json"]);
  assert.equal(linked.code, 2, linked.err);
  assert.equal(linked.json().refused, "machine-unsupported");
  assert.deepEqual(readFileSync(s.botsPath), before);
  assert.deepEqual(s.calls(), []);
});

for (const inherited of [false, true]) {
  test(`am edit checks the instructions SHA-256 on the final ${inherited ? "inherited roster" : "roster"} read`, (t) => {
    const s = scene(t);
    const cwd = inherited ? join(s.root, "wt") : s.project;
    if (inherited) git(s.project, "worktree", "add", "-q", cwd);
    s.seed(team());
    const updated = team();
    updated.bots[2].instructions = "A concurrent edit.";
    const theirs = `${JSON.stringify(updated, null, 2)}\n`;
    const hook = join(s.root, "change-instructions.mjs");
    writeFileSync(hook, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
let reads = 0;
fs.readFileSync = (path, ...args) => {
  if (path === ${JSON.stringify(s.botsPath)} && ++reads === 2) fs.writeFileSync(path, ${JSON.stringify(theirs)});
  return read(path, ...args);
};
syncBuiltinESMExports();
`);
    const r = s.cli(["edit", "Dev", "--expect-instructions-sha256", instructionsDigest("i"),
      "--instructions", "Replacement.", "--json"], { cwd, env: { NODE_OPTIONS: `--import=${hook}` } });
    assert.equal(r.code, 1, r.err);
    assert.equal(r.json().refused, "instructions-changed");
    assert.equal(readFileSync(s.botsPath, "utf8"), theirs);
    if (inherited) assert.equal(existsSync(join(cwd, ".herdr/bots.json")), false);
  });
}

test("writeBotsFile refuses a stale snapshot and a file that appeared, writing nothing", (t) => {
  const s = scene(t);
  s.seed(team());
  const read = readFileSync(s.botsPath, "utf8");
  const raw = parseBots(read).raw;
  raw.bots[0].role = "changed";
  // Someone else's edit lands between the read and the write.
  const theirs = read.replace('"role": "r"', '"role": "theirs"');
  writeFileSync(s.botsPath, theirs);
  assert.throws(() => writeBotsFile(s.project, raw, read), (e) => e instanceof CliError && /changed since it was read/.test(e.message));
  assert.equal(readFileSync(s.botsPath, "utf8"), theirs);
  // A new file written by someone else after we saw none.
  const fresh = join(s.root, "fresh");
  mkdirSync(join(fresh, ".herdr"), { recursive: true });
  writeFileSync(join(fresh, ".herdr/bots.json"), "{}");
  assert.throws(() => writeBotsFile(fresh, team(), null), /changed since it was read/);
  // A write that would break the schema is refused before any read.
  assert.throws(() => writeBotsFile(s.project, { version: 1, categories: [], bots: [] }, theirs), /0 main bots/);
  // Through the injected file access: the re-read differs, so neither write runs.
  const io = { read: () => "y", mkdir() { throw new Error("no"); }, create() { throw new Error("no"); }, replace() { throw new Error("no"); } };
  assert.throws(() => writeBotsFile(s.project, team(), "x", io), /changed since/);
});

// ---- ls, show, model ----
test("ls --json: kind, lead, category, planned, agent, model detected → pinned → default, terminal, status", (t) => {
  const f = team();
  f.bots[2].model = "claude-opus-5-5";
  const s = scene(t, { terminals: [term("t5", { bot: ID.cap, argv: ["claude", "--dangerously-skip-permissions", "--model", "claude-opus-5-5"], status: "working" })] });
  s.seed(f);
  const r = s.cli(["ls", "--json"]);
  assert.equal(r.code, 0, r.err);
  const [p] = r.json().projects;
  assert.equal(p.project, s.project);
  assert.deepEqual(p.categories, [{ id: "eng", title: "Engineering" }]);
  const by = Object.fromEntries(p.bots.map((b) => [b.name, b]));
  assert.deepEqual(Object.keys(by), ["Genie", "Captain", "Dev", "Studio"]);
  assert.equal(by.Genie.kind, "main");
  assert.equal(by.Genie.lead, null);
  assert.deepEqual([by.Genie.model, by.Genie.modelSource, by.Genie.status, by.Genie.terminal], ["sonnet", "default", "not running", null]);
  assert.deepEqual([by.Captain.lead, by.Captain.category, by.Captain.model, by.Captain.modelSource, by.Captain.terminal, by.Captain.status],
    [ID.main, "eng", "claude-opus-5-5", "detected", "t5", "working"]);
  assert.deepEqual([by.Dev.lead, by.Dev.leadName, by.Dev.model, by.Dev.modelSource], [ID.cap, "Captain", "claude-opus-5-5", "pinned"]);
  assert.deepEqual(by.Studio.planned, { wave: 3, note: "later" });
  assert.equal(by.Studio.status, "planned");
  for (const key of ["id", "name", "kind", "lead", "category", "code", "planned", "agent", "model", "modelSource", "terminal", "status", "duplicate"]) assert.ok(key in by.Dev, key);
  assert.equal(by.Dev.code, true);
  const text = s.cli(["ls"]);
  assert.match(text.out, /Captain {2}→ Genie \[eng\] {2}claude {2}claude-opus-5-5 \(detected\) {2}working in t5/);
  const show = s.cli(["show", "dev", "--json"]).json();
  assert.equal(show.id, ID.dev);
  assert.equal(show.code, true);
  assert.equal(show.instructions, "i");
  assert.match(s.cli(["show", "Captain"]).out, /model {8}claude-opus-5-5 \(detected\)/);
  assert.match(s.cli(["show", "Captain"]).out, /code {9}true/);
  assert.match(s.cli(["show", "nobody"]).err, /No bot "nobody"/);
});

test("ls by the ledger: a shell pane shows no agent in front; the import takes the newest agent pane; --all adds remembered projects", (t) => {
  const s = scene(t, { terminals: [
    term("t1", { bot: ID.main, argv: ["zsh"] }),
    term("t2", { bot: ID.cap, created: 5 }), term("t3", { bot: ID.cap, created: 9, argv: ["claude", "--model", "opus"] }),
  ] });
  s.seed(team());
  const other = join(s.root, "other");
  mkdirSync(join(other, ".herdr"), { recursive: true });
  writeFileSync(join(other, ".herdr/bots.json"), JSON.stringify({ version: 1, categories: [], bots: [bot("b-dddddddddd", "main", { name: "Solo" })] }));
  writeFileSync(join(s.app, "shared.json"), JSON.stringify({ "spaces-agents.projects": [{ key: other, machine: null }, { key: join(s.root, "gone"), machine: null }, { key: "/r", machine: "vps" }] }));
  const by = Object.fromEntries(s.cli(["ls", "--json"]).json().projects[0].bots.map((b) => [b.name, b]));
  // The first run imports the labels: Genie's only pane, though a shell is in front; of
  // Captain's two, the newest with an agent in front. The ledger then ties one pane each; the
  // second live label is still reported (#1195), and whois keeps naming the imported pane.
  assert.deepEqual([by.Genie.terminal, by.Genie.status], ["t1", "no agent in front"]);
  assert.deepEqual([by.Captain.terminal, by.Captain.duplicate, by.Captain.model], ["t3", true, "opus"]);
  assert.equal(by.Genie.duplicate, false);
  assert.equal(s.cli(["whois", "--bot", ID.cap, "--json"]).json().terminal, "t3");
  const all = s.cli(["ls", "--all", "--json"]).json().projects;
  assert.deepEqual(all.map((p) => p.project), [s.project, other]);
});

// automagik#227 (RFC 0014 Q16): a clone carries the main checkout's bot ids; a pane counts for
// its own project only, and an older ledger row with no project still counts by id alone.
test("ls and show (#227): the main checkout's pane is not the clone's; a row with no project counts by id", (t) => {
  const s = scene(t);
  // The pane runs in the main checkout (scene() makes the folder, so the terminal comes after).
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(),
    terminals: [term("t5", { bot: ID.cap, cwd: s.project, created: 7, status: "working" })] }));
  s.seed(team());
  const rows = () => readRows(readFileSync(attachFile(s.app), "utf8")).rows;
  const clone = join(s.root, "proj-clone");
  git(s.root, "clone", "-q", s.project, clone);
  mkdirSync(join(clone, ".herdr"), { recursive: true });
  writeFileSync(join(clone, ".herdr/bots.json"), readFileSync(s.botsPath, "utf8"));
  const captain = (cwd) => s.cli(["ls", "--json"], { cwd }).json().projects[0].bots.find((b) => b.id === ID.cap);
  // The first ls imports t5 into the ledger, bound to the main checkout that defines the bot.
  assert.deepEqual([captain(s.project).terminal, captain(s.project).status], ["t5", "working"]);
  assert.equal(rows().at(-1).project, s.project);
  assert.deepEqual([captain(clone).terminal, captain(clone).status], [null, "not running"]);
  const show = s.cli(["show", "Captain", "--json"], { cwd: clone }).json();
  assert.deepEqual([show.terminal, show.status], [null, "not running"]);
  assert.match(s.cli(["show", "Captain"], { cwd: s.project }).out, /t5/);
  // Start in the clone still refuses a second pane (the fold binds a bot once here) and says whose it is.
  const start = s.cli(["start", "Captain"], { cwd: clone });
  assert.equal(start.code, 0, start.err);
  assert.equal(start.out.trim(), `Captain is already running in t5, for ${s.project}.`);
  assert.equal(s.cli(["start", "Captain"], { cwd: s.project }).out.trim(), "Captain is already running in t5.");
  // An older row with no project: the pane counts for both checkouts, as before.
  writeFileSync(attachFile(s.app), `${JSON.stringify({ ...rows().at(-1), project: null })}\n`);
  assert.deepEqual([captain(clone).terminal, captain(clone).status], ["t5", "working"]);
  assert.deepEqual([captain(s.project).terminal, captain(s.project).status], ["t5", "working"]);
});

test("create, edit, category, start and attach list their project for the sidebar; ls --all reads the list", (t) => {
  const s = scene(t, { terminals: [term("t9", { cwd: "/x" })] });
  const list = join(s.app, "am-sidebar-projects.json");
  const listed = () => JSON.parse(readFileSync(list, "utf8"));
  // A folder that is there: start, attach and create take a gone one off the list (tidy).
  const elsewhere = join(s.root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(list, JSON.stringify([elsewhere]));
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "claude"]).code, 0);
  assert.deepEqual(listed(), [elsewhere, s.project]);
  // Once each, the newest last.
  writeFileSync(list, JSON.stringify([s.project, elsewhere]));
  assert.equal(s.cli(["edit", "Genie", "--role", "lead"]).code, 0);
  assert.deepEqual(listed(), [elsewhere, s.project]);
  writeFileSync(list, "[]");
  assert.equal(s.cli(["category", "add", "--title", "Eng"]).code, 0);
  assert.deepEqual(listed(), [s.project]);
  writeFileSync(list, "[]");
  assert.equal(s.cli(["start", "Genie"]).code, 0);
  assert.deepEqual(listed(), [s.project]);
  // ls --all adds a listed project the sidebar never remembered.
  const other = scratchProject(s.root, "other", { bots: { version: 1, categories: [], bots: [bot("b-dddddddddd", "main", { name: "Solo" })] } });
  writeFileSync(list, JSON.stringify([other]));
  assert.deepEqual(s.cli(["ls", "--all", "--json"]).json().projects.map((p) => p.project), [s.project, other]);
  // Reading leaves the list alone; a read-only command adds nothing.
  assert.equal(s.cli(["show", "Genie"]).code, 0);
  assert.deepEqual(listed(), [other]);
});

test("six CLI processes listing projects at once lose none of them", async (t) => {
  const app = scratchRoot(t, "hb-list-");
  const writer = `import { listProject } from ${JSON.stringify(CLI)};\nprocess.exitCode = listProject(process.argv[1], process.argv[2]) ? 0 : 1;`;
  const keys = Array.from({ length: 6 }, (_, i) => `/p/${i}`);
  const codes = await Promise.all(keys.map((key) => new Promise((done) => {
    execFile(process.execPath, ["--input-type=module", "-e", writer, key, app], (err) => done(err ? err.code ?? 1 : 0));
  })));
  assert.deepEqual(codes, keys.map(() => 0));
  const listed = JSON.parse(readFileSync(join(app, "am-sidebar-projects.json"), "utf8"));
  assert.deepEqual([...listed].sort(), [...keys].sort());
  assert.equal(existsSync(join(app, "am-sidebar-projects.json.lock")), false);
});

test("a stale project-list lock (a CLI killed mid-write) is taken over, and nothing is left behind", (t) => {
  const app = scratchRoot(t, "hb-lock-");
  const lock = join(app, "am-sidebar-projects.json.lock");
  writeFileSync(lock, "999999 someone-else");
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  assert.equal(listProject("/p/a", app), true);
  assert.deepEqual(JSON.parse(readFileSync(join(app, "am-sidebar-projects.json"), "utf8")), ["/p/a"]);
  assert.deepEqual(readdirSync(app), ["am-sidebar-projects.json"]);
});

test("with no app home, nothing is listed and the command still succeeds; an unwritable list only warns", (t) => {
  const s = scene(t);
  rmSync(s.app, { recursive: true, force: true });
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "claude"]).code, 0);
  assert.equal(existsSync(s.app), false);
  mkdirSync(join(s.app, "am-sidebar-projects.json"), { recursive: true }); // a folder where the file goes
  const r = s.cli(["edit", "Genie", "--role", "lead"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /couldn't list .* so the sidebar shows it only once a space is open on it/);
});

// ---- forget (#229) ----
test("forget takes one project off the list, under its lock, and touches no folder, bots file or pane", (t) => {
  const s = scene(t, { terminals: [term("t9", { cwd: "/x" })] });
  s.seed(team());
  const list = join(s.app, "am-sidebar-projects.json");
  const gone = join(s.root, "gone"), other = join(s.root, "other");
  mkdirSync(other);
  writeFileSync(list, JSON.stringify([gone, s.project, other]));
  const bots = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["forget", s.project]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${s.project} forgotten: off ${list}.\n`);
  assert.equal(r.err, "");
  assert.deepEqual(JSON.parse(readFileSync(list, "utf8")), [gone, other], "only that entry; a gone one is left to tidy");
  assert.equal(readFileSync(s.botsPath, "utf8"), bots, "its folder and bots file stay");
  assert.deepEqual(readdirSync(s.app).sort(), ["am-sidebar-projects.json", "mods"], "no lock left behind");
  assert.deepEqual(s.calls(), [], "never asks hc: no pane is touched");
  assert.deepEqual(s.appCalls(), [], "never asks the window");
  // A gone folder by a relative path with a trailing slash, from its parent; --json.
  const json = s.cli(["forget", "gone/", "--json"], { cwd: s.root });
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(json.json(), { forgotten: gone, list, sidebar_remembers: false });
  assert.deepEqual(JSON.parse(readFileSync(list, "utf8")), [other]);
});

test("forget refuses a project that isn't on the list, the list unchanged; --json says so on stdout", (t) => {
  const s = scene(t);
  const list = join(s.app, "am-sidebar-projects.json");
  const listed = JSON.stringify([join(s.root, "other")]);
  writeFileSync(list, listed);
  const r = s.cli(["forget", s.project]);
  assert.equal(r.code, 1);
  assert.equal(r.out, "");
  assert.equal(r.err, `am: ${s.project} isn't on the project list (${list}); am ls --all shows the projects there.\n`);
  assert.equal(readFileSync(list, "utf8"), listed, "byte for byte");
  const json = s.cli(["forget", s.project, "--json"]);
  assert.equal(json.code, 1);
  assert.deepEqual(json.json(), { error: r.err.slice("am: ".length, -1), project: s.project, forgotten: false });
  // One only the sidebar remembers: named as the sidebar's, and shared.json is never written.
  const shared = JSON.stringify({ "am.sidebar.projects": [{ key: s.project, machine: null }] });
  writeFileSync(join(s.app, "shared.json"), shared);
  const side = s.cli(["forget", s.project]);
  assert.equal(side.code, 1);
  assert.match(side.err, /isn't on this CLI's project list \(.*\); the sidebar remembers it on its own and forgets it once its \.herdr\/bots\.json is gone, so ls --all and the sidebar still show it until then\.\n$/);
  assert.equal(readFileSync(join(s.app, "shared.json"), "utf8"), shared);
  assert.equal(readFileSync(list, "utf8"), listed);
  // Usage: a project is needed, as the argument.
  assert.equal(s.cli(["forget"]).code, 2);
  assert.equal(s.cli(["forget", "--project", s.project]).code, 2);
  assert.equal(s.cli(["forget", s.project, "--machine", "build-box"]).code, 2);
  // No app home: nothing is listed, so it is refused, and no app home is made.
  rmSync(s.app, { recursive: true, force: true });
  assert.equal(s.cli(["forget", s.project]).code, 1);
  assert.equal(existsSync(s.app), false);
});

test("forget on both lists: off this CLI's, and it says the sidebar still shows it (review Medium 2)", (t) => {
  const s = scene(t);
  const list = join(s.app, "am-sidebar-projects.json"), other = join(s.root, "other");
  writeFileSync(list, JSON.stringify([s.project, other]));
  const shared = JSON.stringify({ "am.sidebar.projects": [{ key: s.project, machine: null }, { key: other, machine: "build-box" }] });
  writeFileSync(join(s.app, "shared.json"), shared);
  const r = s.cli(["forget", s.project]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${s.project} forgotten: off ${list}.\n`);
  assert.equal(r.err, `am: ${s.project} is off this CLI's project list, but the sidebar remembers it on its own and forgets `
    + "it once its .herdr/bots.json is gone, so ls --all and the sidebar still show it until then.\n");
  assert.deepEqual(JSON.parse(readFileSync(list, "utf8")), [other]);
  assert.equal(readFileSync(join(s.app, "shared.json"), "utf8"), shared, "the sidebar's file is never written");
  // --json: true here; false for one only this CLI listed (another machine's sidebar entry doesn't count).
  writeFileSync(list, JSON.stringify([s.project, other]));
  assert.deepEqual(s.cli(["forget", s.project, "--json"]).json(), { forgotten: s.project, list, sidebar_remembers: true });
  const alone = s.cli(["forget", other, "--json"]);
  assert.equal(alone.err, "");
  assert.deepEqual(alone.json(), { forgotten: other, list, sidebar_remembers: false });
});

test("forget with the list's lock held: one refusal line, no stack, --json body; the list unchanged (review Low 3)", (t) => {
  const s = scene(t);
  const list = join(s.app, "am-sidebar-projects.json"), lock = `${list}.lock`;
  const listed = JSON.stringify([s.project]);
  writeFileSync(list, listed);
  writeFileSync(lock, `${process.pid} someone-else`); // fresh, and its holder alive: never taken over
  const r = s.cli(["forget", s.project, "--json"]);
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.err, /^\s+at /m, "no stack trace");
  const last = r.err.trim().split("\n").at(-1);
  assert.equal(last, `am: ${s.project} wasn't taken off ${list}: ${lock} is held by another am (pid ${process.pid})`);
  assert.deepEqual(r.json(), { error: last.slice("am: ".length), project: s.project, forgotten: false });
  assert.equal(readFileSync(list, "utf8"), listed);
  assert.equal(readFileSync(lock, "utf8"), `${process.pid} someone-else`, "another's lock is left alone");
});

test("forget takes over a stale project-list lock (a CLI killed mid-write) and leaves none", (t) => {
  const s = scene(t);
  const list = join(s.app, "am-sidebar-projects.json"), lock = `${list}.lock`;
  writeFileSync(list, JSON.stringify([s.project]));
  writeFileSync(lock, "999999 someone-else");
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  const r = s.cli(["forget", s.project]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(readFileSync(list, "utf8")), []);
  assert.equal(existsSync(lock), false);
});

// ---- start ----
test("start a main bot: hc run --bg with the label, name, cwd, --no-parent, the pinned model; never --no-notify; the hook written and excluded", (t) => {
  const f = team();
  f.bots[0].model = "claude-opus-5-5";
  const s = scene(t);
  s.seed(f);
  const r = s.cli(["start", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  const run = runCall(s.calls());
  // Every seat runs as /usr/bin/env PATH=<this PATH> <agent>, as a worker does (#213): without it
  // the pane would get herdr-core's PATH, which may have no node for an npm agent.
  // RFC 0021 (f) 2: a fresh Claude start runs on a session id Herdr chose, labelled on the pane.
  const sid = run.find((w) => w.startsWith("agent.session="))?.slice("agent.session=".length);
  assert.match(sid ?? "", SID_SHAPE);
  assert.deepEqual(run.slice(0, run.indexOf("--") + 2), ["run", "--bg", "--json", "--name", "genie", "--cwd", s.project, "--label", `bot=${ID.main}`, "--label", "role=main",
    "--label", `agent.session=${sid}`, "--no-parent", "--", "/usr/bin/env"]);
  // No claude-logins.json: the default login, the variable unset before PATH (#453).
  assert.deepEqual(run.slice(run.indexOf("--") + 2, run.indexOf("--") + 4), ["-u", "CLAUDE_CONFIG_DIR"], run.join(" "));
  assert.ok(run[run.indexOf("--") + 4].startsWith("PATH="), run.join(" "));
  assert.deepEqual(plain(agentWords(run)), ["claude", "--permission-mode", "auto", "--model", "claude-opus-5-5", "--session-id", sid]);
  const words = agentWords(run);
  assert.equal(words[1], "--append-system-prompt-file", "the briefing in its system prompt, right after the executable");
  // The seat row names the same session; output never shows it (RFC 0021).
  const seatRow = readLedger(readFileSync(join(s.app, "automagik-herdr/workers.jsonl"), "utf8")).find((x) => x.event === "start");
  assert.equal(seatRow.session, sid);
  assert.equal(r.out.includes(sid), false, "the --json answer masks it");
  assert.deepEqual(r.json().argv.slice(-2), ["--session-id", "***"]);
  assert.equal(r.json().labels["agent.session"], "***");
  assert.match(readFileSync(words[2], "utf8"), /^<herdr-bot>\nAutomagik Herdr briefing, written from \.herdr\/bots\.json/);
  assert.equal(run.includes("--no-notify"), false);
  assert.equal(run.some((a) => a.startsWith("herdr.space=") || a.startsWith("herdr.tab=")), false, "no placement labels unless asked");
  const settings = JSON.parse(readFileSync(join(s.project, ".claude/settings.local.json"), "utf8"));
  assert.match(settings.hooks.UserPromptSubmit[0].hooks[0].command, new RegExp(`${s.app}/mods/am-sidebar/briefing.mjs`));
  assert.match(readFileSync(join(s.project, ".git/info/exclude"), "utf8"), /\*\*\/\.claude\/settings\.local\.json/);
  assert.equal(git(s.project, "status", "--porcelain", "--", ".claude"), "");
  // Started: the next start reports the running pane and runs nothing.
  const again = s.cli(["start", "Genie"]);
  assert.equal(again.code, 0);
  assert.match(again.out, /already running in t100/);
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 1);
});

test("start (#56) lands in the project's space, a project terminal's only when it shows the project; in a tab of its own", (t) => {
  // The window: the caller's space on another folder, and the project's, its second tab selected.
  const startIn = (callerLabels, { projectSpace = true } = {}) => {
    const s = scene(t);
    const spaces = [{ id: "sp-caller", folder: "/", machine: null, active: true, tabs: [{ id: "tb-c", active: true, terminals: [] }] }];
    if (projectSpace) {
      spaces.push({ id: "sp-proj", folder: s.project, machine: null, active: false,
        tabs: [{ id: "tb-a", active: false, terminals: [] }, { id: "tb-b", active: true, terminals: [] }] });
    }
    writeFileSync(join(s.root, "herdr-app.json"), JSON.stringify({ spaces }));
    s.seed(team());
    const caller = term("t20", { cwd: s.project, argv: ["claude"] }); // e.g. an orchestrator working in the project
    caller.labels = callerLabels;
    writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [caller], next: 100 }));
    const r = s.cli(["start", "Genie", "--json"]);
    assert.equal(r.code, 0, r.err);
    r.appCalls = s.appCalls();
    r.calls = s.calls();
    return r;
  };
  // The caller's tab is in another space: the bot goes to the project's space, never its selected
  // tab, with one herdr-app ls for the whole start (placementOf and windowPlace share it).
  const away = startIn({ "herdr.space": "sp-caller", "herdr.tab": "tb-c" });
  assert.deepEqual([away.json().space, away.json().tab], ["sp-proj", null]);
  assert.deepEqual(away.appCalls, [["ls"]]);
  // The caller's tab is in the project's space: its space takes the bot, never its tab (an
  // orchestrator's), so Herdr opens the bot in a tab of its own.
  const home = startIn({ "herdr.space": "sp-proj", "herdr.tab": "tb-a" });
  assert.deepEqual([home.json().space, home.json().tab], ["sp-proj", null]);
  const labels = runCall(home.calls);
  assert.ok(labels.includes("herdr.space=sp-proj"), labels.join(" "));
  assert.equal(labels.some((a) => a.startsWith("herdr.tab=")), false, labels.join(" "));
  // No space shows the project: never the caller's tab; a new space on the project is opened (#71).
  const none = startIn({ "herdr.space": "sp-caller", "herdr.tab": "tb-c" }, { projectSpace: false });
  assert.deepEqual([none.json().space, none.json().tab], ["sp-new1", null]);
  assert.deepEqual(none.appCalls.slice(0, 3).map((c) => c.slice(0, 2)), [["ls"], ["do", "space.new"], ["ls"]]);
  // Then only looks at the window (for the bot's tab, to close the new space's spare shell's):
  // this fake window never shows the bot, so nothing is closed.
  assert.deepEqual([...new Set(none.appCalls.slice(3).map((c) => c[0]))], none.appCalls.length > 3 ? ["ls"] : []);
});

test("start a member: parent is its lead's live terminal, outliving it; else --no-parent; --space/--tab add placement labels", (t) => {
  const s = scene(t, { terminals: [term("t7", { bot: ID.cap, cwd: "/p" }), term("t8", { bot: ID.main, argv: ["bash"] })] });
  s.seed(team());
  assert.equal(s.cli(["start", "Dev", "--space", "sp1", "--tab", "tb2"]).code, 0);
  const run = runCall(s.calls());
  assert.deepEqual(run.slice(run.indexOf("--parent"), run.indexOf("--")), ["--parent", "t7", "--outlive-parent"]);
  assert.ok(run.includes("herdr.space=sp1") && run.includes("herdr.tab=tb2"));
  // Captain is attached to t7 (imported from its label): reported, not started twice. So is
  // Genie in t8, a shell in front or not: the ledger ties it. Detached, Genie starts, with no parent.
  assert.match(s.cli(["start", "Captain"]).out, /already running in t7/);
  assert.match(s.cli(["start", "Genie"]).out, /already running in t8/);
  assert.equal(s.cli(["detach", "Genie"]).code, 0);
  assert.equal(s.cli(["start", "Genie"]).code, 0);
  const runs = s.calls().filter((c) => c[0] === "run");
  assert.equal(runs.length, 2);
  assert.ok(runs[1].includes("--no-parent"));
});

test("start: --tab without --space is a usage mistake (exit 2), nothing started", (t) => {
  const s = scene(t);
  s.seed(team());
  const r = s.cli(["start", "Genie", "--tab", "tb2"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /--tab needs --space/);
  assert.equal(runCall(s.calls()), undefined);
});

test("start: the main bot not live gives --no-parent; planned and agentless bots are refused; a missing briefing script only warns", (t) => {
  const s = scene(t, { briefing: false });
  s.seed(team());
  const r = s.cli(["start", "Captain"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /gets no per-turn briefing: .*briefing\.mjs isn't there/);
  assert.equal(existsSync(join(s.project, ".claude/settings.local.json")), false);
  const run = runCall(s.calls());
  assert.ok(run.includes("--no-parent"));
  assert.equal(run.includes("--parent"), false);
  const planned = s.cli(["start", "Studio"]);
  assert.equal(planned.code, 1);
  assert.match(planned.err, /Studio is planned \(wave 3\)/);
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 1);
});

test("start on a CLI-only host (no pack, the am part installed) writes am's entry hook, never the pack's", (t) => {
  const s = scene(t, { briefing: false, amPart: true });
  s.seed(team());
  const r = s.cli(["start", "Genie"]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /gets no per-turn briefing/, "the am part's briefing is there: no warning");
  const settings = JSON.parse(readFileSync(join(s.project, ".claude/settings.local.json"), "utf8"));
  const store = join(s.home, ".automagik", "parts", "automagik.am");
  assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].command, amPartHookCommand(s.app, store));
  assert.ok(!settings.hooks.UserPromptSubmit[0].hooks[0].command.includes(join(s.app, "mods")), "never a pack path");
});

// ---- attach, detach ----
test("attach refuses a Claude pane whose session runs outside the project, naming both folders; nothing written", (t) => {
  const s = scene(t, { terminals: [term("t9", { cwd: "/elsewhere" })] });
  s.seed(team());
  const outside = scratchProject(s.root, "outside");
  const st = s.hcState();
  st.terminals[0].foreground.cwd = outside;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["attach", "Genie", "t9"]);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`runs in ${outside}.*not to Genie's project ${s.project}`));
  assert.deepEqual(labelCalls(s.calls()), []);
  assert.equal(existsSync(join(outside, ".claude")), false);
  assert.deepEqual(s.hcState().terminals[0].labels, {});
});

test("attach refuses another bot's pane and a pane that isn't live; a planned bot is refused", (t) => {
  const s = scene(t, { terminals: [term("t4", { bot: ID.cap }), term("t5", { state: "finished" })] });
  s.seed(team());
  assert.match(s.cli(["attach", "Genie", "t4"]).err, /t4 already plays Captain \(b-bbbbbbbbbb\)/);
  assert.match(s.cli(["attach", "Genie", "t5"]).err, /t5 isn't a live terminal/);
  assert.match(s.cli(["attach", "Studio", "t4"]).err, /Studio is planned/);
  assert.match(s.cli(["attach", "Genie", "vps/t4"]).err, /vps\/t4 is on vps; name the bot's project there: --machine vps/);
  assert.deepEqual(labelCalls(s.calls()), []);
});

test("attach of a bot attached elsewhere is refused, naming the holder; --move moves it, labels following", (t) => {
  const s = scene(t);
  const sub = join(s.project, "pkg");
  mkdirSync(sub);
  const st = { terminals: [term("t1", { bot: ID.main, cwd: s.project }), term("t2", { cwd: sub })], next: 100 };
  st.terminals[1].foreground.cwd = sub;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  s.seed(team());
  const bare = s.cli(["attach", "Genie", "t2"]);
  assert.equal(bare.code, 1);
  assert.match(bare.err, /Genie \(b-aaaaaaaaaa\) is attached to t1 \(since .*\); nothing was attached\. Move it with: am attach b-aaaaaaaaaa t2 --move/);
  assert.deepEqual(labelCalls(s.calls()), []);
  const r = s.cli(["attach", "Genie", "t2", "--move", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().movedFrom, ["t1"]);
  assert.deepEqual(labelCalls(s.calls()), [["label", "t1", "bot="], ["label", "t2", `bot=${ID.main}`], ["label", "t2", "role=main"]]);
  const labels = Object.fromEntries(s.hcState().terminals.map((x) => [x.address, x.labels]));
  assert.deepEqual(labels, { t1: {}, t2: { bot: ID.main, role: "main" } });
  assert.ok(existsSync(join(sub, ".claude/settings.local.json")));
  assert.match(r.err, /no briefing, restart the bot: am restart b-[a-z2-7]{10} \(or the bot row's Restart\)/);
});

test("attach: a label write that fails only warns: the ledger has the move", (t) => {
  const s = scene(t);
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [term("t1", { bot: ID.dev, app: "codex", argv: ["codex"] }), term("t2", { app: "codex", argv: ["codex"] })], failLabel: "t2" }));
  s.seed(team());
  const r = s.cli(["attach", "Dev", "t2", "--move"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /the ledger has it, but hc label t2 bot=b-cccccccccc failed/);
  assert.equal(s.cli(["whois", "t2", "--json"]).json().bot, ID.dev);
  assert.equal(s.cli(["whois", "t1", "--json"]).json().bot, null);

  // When bot= is already present, Attach first tries role= and tidy retries it.
  // Both failed writes are one warning, with the first reason retained.
  const duplicate = scene(t, { terminals: [term("t8", { bot: ID.dev, app: "codex", argv: ["codex"] })] });
  const ranked = team();
  ranked.bots.find((bot) => bot.id === ID.dev).rank = "tester";
  delete ranked.bots.find((bot) => bot.id === ID.cap).category;
  duplicate.seed(ranked);
  const state = duplicate.hcState();
  state.failLabel = "t8";
  state.failLabelReasons = { t8: ["initial refusal", "tidy retry refusal"] };
  writeFileSync(join(duplicate.root, "hc.json"), JSON.stringify(state));
  const attached = duplicate.cli(["attach", "Dev", "t8", "--json"]);
  assert.equal(attached.code, 0, attached.err);
  assert.equal(attached.json().terminal, "t8");
  assert.equal(duplicate.cli(["whois", "t8", "--json"]).json().bot, ID.dev);
  const relabels = labelCalls(duplicate.calls()).filter((call) => call[1] === "t8");
  assert.equal(relabels.length, 2, JSON.stringify(relabels));
  assert.deepEqual(relabels, [["label", "t8", "role=tester"], ["label", "t8", "role=tester"]]);
  assert.equal(attached.json().warnings.filter((warning) => warning.includes("hc label t8")).length, 1, attached.out);
  const warning = attached.json().warnings.find((line) => line.includes("hc label t8"));
  assert.match(warning, /initial refusal \(exit 1\)$/);
  assert.doesNotMatch(`${attached.out}\n${attached.err}`, /tidy retry refusal/);
  assert.equal(attached.err.split("\n").filter((line) => line === `am: ${warning}`).length, 1, attached.err);
});

test("detach unties the bot from its ledger pane and takes the label off every local pane carrying it", (t) => {
  const s = scene(t, { terminals: [term("t1", { bot: ID.cap }), term("t2", { bot: ID.cap, argv: ["zsh"] })] });
  s.seed(team());
  const r = s.cli(["detach", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), { id: ID.cap, defined: true, detached: ["t1"], labelsCleared: ["t1", "t2"] });
  assert.deepEqual(s.hcState().terminals.map((x) => x.labels), [{}, {}]);
  assert.match(s.cli(["detach", "Captain"]).out, /no pane on this computer/);
});

test("tidy ledger: a pane relabelled after start still gets the started bot's role and category", (t) => {
  const s = scene(t, { window: {} });
  const file = team();
  file.bots.find((b) => b.id === ID.dev).rank = "tester";
  s.seed(file);
  const started = s.cli(["start", "Dev", "--json"]);
  assert.equal(started.code, 0, started.err);
  const { terminal } = started.json();
  const rows = readRows(readFileSync(attachFile(s.app), "utf8")).rows;
  assert.equal(foldRows(rows).byBot.get(ID.dev)?.terminal, terminal);
  const state = s.hcState();
  const pane = state.terminals.find((p) => p.address === terminal);
  Object.assign(pane.labels, { bot: ID.main, role: "main" });
  delete pane.labels.category;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["tidy", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().filter((a) => a.terminal === terminal && a.kind === "relabel" && !a.visual).map((a) => a.set),
    [{ role: "tester", category: "eng" }]);
});

test("tidy ledger: attach --move attempts the tidy relabel only on the new holder in the same run", (t) => {
  const s = scene(t);
  const old = term("t1", { bot: ID.dev, cwd: s.project, app: "codex", argv: ["codex"] });
  const next = term("t2", { cwd: s.project, app: "codex", argv: ["codex"] });
  // Attach also tries to clear this copied squad, making its label write distinct from tidy's.
  next.labels = { squad: "old", "automagik-herdr.squad": "old" };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [old, next], failLabels: ["t1", "t2"] }));
  const file = team();
  file.bots.find((b) => b.id === ID.dev).rank = "tester";
  s.seed(file);
  const r = s.cli(["attach", "Dev", "t2", "--move", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().movedFrom, ["t1"]);
  assert.match(r.err, /the ledger has it, but hc label t2 bot=b-cccccccccc failed/);
  assert.match(r.err, /tidy: t2's labels role=tester category=eng weren't set: label refused on t2/);
  assert.doesNotMatch(r.err, /tidy: t1's labels/);
  assert.deepEqual(labelCalls(s.calls()), [["label", "t1", "bot="], ["label", "t2", `bot=${ID.dev}`],
    ["label", "t2", "role=tester", "category=eng", "squad=", "automagik-herdr.squad="], ["label", "t2", "role=tester", "category=eng"]]);
});

test("tidy ledger: a label left after detach does not revive the pane's bot identity", (t) => {
  const s = scene(t, { window: {} });
  s.seed(team());
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [term("t1", { bot: ID.cap, cwd: s.project })], failLabel: "t1" }));
  const detached = s.cli(["detach", "Captain", "--json"]);
  assert.equal(detached.code, 0, detached.err);
  assert.deepEqual(detached.json().detached, ["t1"]);
  assert.match(detached.err, /Captain is detached, but hc label t1 bot= failed/);
  assert.equal(s.hcState().terminals[0].labels.bot, ID.cap);
  const r = s.cli(["tidy", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), []);
});

test("tidy ledger: a failed get on the holder does not let a second pane claim its bot", (t) => {
  const s = scene(t, { window: {} });
  s.seed(team());
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [term("t1", { cwd: s.project, app: "codex", argv: ["codex"] })] }));
  const attached = s.cli(["attach", "Captain", "t1"]);
  assert.equal(attached.code, 0, attached.err);
  const state = s.hcState();
  state.terminals.push(term("t2", { bot: ID.cap, cwd: s.project }));
  state.failGet = ["t1"];
  const path = attachFile(s.app);
  const before = readFileSync(path, "utf8");
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const r = s.cli(["tidy", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), []);
  assert.equal(readFileSync(path, "utf8"), before);

  state.fail = ["server"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const refused = s.cli(["tidy", "--json"]);
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /Can't plan: hc server status failed: hc: can't reach the server/);
});

test("tidy ledger: mode 0664 refuses a plan and warns once after a successful create", (t) => {
  const s = scene(t, { window: {} });
  s.seed(team());
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [term("t1", { bot: ID.cap, cwd: s.project })] }));
  const path = attachFile(s.app);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  chmodSync(path, 0o664);
  const r = s.cli(["tidy", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /Can't plan: .*mode 664.*chmod 600/);
  assert.equal(r.out, "");

  const made = s.cli(["create", "--name", "Helper", "--agent", "codex", "--json"]);
  assert.equal(made.code, 0, made.err);
  assert.equal(made.json().bot.name, "Helper");
  const warnings = made.err.split("\n").filter((line) => line.startsWith("am: tidy:"));
  assert.equal(warnings.length, 1, made.err);
  assert.match(warnings[0], /mode 664.*chmod 600/);
  assert.deepEqual(labelCalls(s.calls()), []);
});

test("tidy ledger: an absent or empty file gives the label plan without writing or asking for the core", (t) => {
  const s = scene(t, { window: {} });
  s.seed(team());
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [term("t1", { bot: ID.cap, cwd: s.project })], fail: ["server"] }));
  const path = attachFile(s.app);
  const absent = s.cli(["tidy", "--json"]);
  assert.equal(absent.code, 0, absent.err);
  assert.deepEqual(absent.json().filter((a) => a.kind === "relabel").map((a) => [a.terminal, a.set]), [["t1", { role: "captain", category: "eng" }]]);
  assert.equal(existsSync(path), false);

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "", { mode: 0o600 });
  const empty = s.cli(["tidy", "--json"]);
  assert.equal(empty.code, 0, empty.err);
  assert.deepEqual(empty.json(), absent.json());
  assert.equal(readFileSync(path, "utf8"), "");
  assert.equal(s.calls().some((c) => c[0] === "server"), false);
});

// ---- brief, errors ----
test("brief: a member blocked on a permission reads 'stuck (waiting for a permission answer)'", (t) => {
  const t3 = term("t3", { bot: ID.dev, status: "blocked" });
  t3.status.kind = "permission";
  const s = scene(t, { terminals: [t3, term("t2", { bot: ID.cap })] });
  s.seed(team());
  const r = s.cli(["brief", "Captain"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^- Dev .*: stuck \(needs a person to answer a permission\) at t3\.$/m);
});

test("brief prints the bot's briefing: a lead sees its members' status and reports; planned bots get none", (t) => {
  const s = scene(t, { terminals: [term("t3", { bot: ID.dev, status: "blocked", msg: "waiting on the schema" }), term("t2", { bot: ID.cap })] });
  s.seed(team());
  const r = s.cli(["brief", "Captain"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Captain/);
  assert.match(r.out, /Dev/);
  assert.match(r.out, /waiting on the schema/);
  const dev = s.cli(["brief", "Dev", "--json"]).json();
  assert.match(dev.briefing, /t2/, "a member is told its lead's terminal");
  assert.equal(s.cli(["brief", "Studio", "--json"]).json().briefing, null);
});

test("errors: stderr and a non-zero exit; unknown commands and options are usage errors; names must be unique", (t) => {
  const s = scene(t);
  s.seed(team());
  const unknown = s.cli(["frob"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /unknown command "frob"/);
  assert.equal(s.cli(["ls", "--bogus"]).code, 2);
  assert.equal(s.cli(["show"]).code, 2);
  assert.equal(s.cli(["--help"]).code, 0);
  const f = team();
  assert.throws(() => findBot({ ...f, bots: [...f.bots, bot("b-ffffffffff", "member", { name: "Dev" })] }, "Dev"), /2 bots are named "Dev"/);
  assert.equal(findBot(f, "genie").id, ID.main);
  const broken = s.botsPath;
  writeFileSync(broken, "{nope");
  const r = s.cli(["ls"]);
  assert.match(r.out, /not valid JSON|Unexpected token|Expected property name|JSON Parse error/);
});

// ---- review fixes ----
test("rm never deletes a file that still holds bots: members with no main bot are refused, file intact", (t) => {
  const s = scene(t);
  const f = team();
  f.bots = f.bots.filter((b) => b.kind !== "main"); // parseBots only warns about this
  s.seed(f);
  const before = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["rm", "Studio"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Not saved: .*0 main bots/);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
});

test("rm of the main bot counts entries parseBots left out as other bots", (t) => {
  const s = scene(t);
  s.seed({ version: 1, categories: [], bots: [bot(ID.main, "main", { name: "Genie" }), { id: ID.dev, kind: "member" }] });
  const r = s.cli(["rm", "Genie"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /still has 1 other bot/);
  assert.ok(existsSync(s.botsPath));
});

test("start places the pane in the space of a live terminal in the project; with none it warns the pane is unseen", (t) => {
  const s = scene(t);
  s.seed(team());
  const sub = join(s.project, "pkg");
  mkdirSync(sub);
  const placed = term("t20", { cwd: sub, argv: ["zsh"], app: "zsh" });
  placed.labels = { "herdr.space": "sp9", "herdr.tab": "tb3" };
  const elsewhere = term("t21", { cwd: s.root, argv: ["zsh"], app: "zsh" });
  elsewhere.labels = { "herdr.space": "sp-other" };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [elsewhere, placed], next: 100 }));
  const r = s.cli(["start", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().space, r.json().tab], ["sp9", null]);
  const run = runCall(s.calls());
  assert.ok(run.includes("herdr.space=sp9") && !run.some((a) => a.startsWith("herdr.tab=")), run.join(" "));
  assert.doesNotMatch(r.err, /unseen/);
  // No terminal of the project carries a space and no window answers: started, with the warning.
  const s2 = scene(t);
  s2.seed(team());
  const r2 = s2.cli(["start", "Genie"]);
  assert.equal(r2.code, 0, r2.err);
  assert.match(r2.err, /No open Herdr space shows .*, so Herdr gives t100 no pane: it runs, unseen\. Watch it with hc attach t100/);
});

test("start with no space showing the project opens one on its folder and starts the bot in it; an open one is used", (t) => {
  const s = scene(t, { window: { spaces: [{ id: "sp1", name: "Other", folder: "/elsewhere", machine: null, active: true,
    tabs: [{ id: "tb1", name: "1", active: true, terminals: [] }] }] } });
  s.seed(team());
  const r = s.cli(["start", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  const made = s.appCalls().find((c) => c[0] === "do");
  assert.deepEqual(made && [made[1], JSON.parse(made[2])], ["space.new", { name: "proj", folder: s.project, machine: "" }]);
  assert.deepEqual([r.json().space, r.json().tab], ["sp-new1", null]);
  const run = runCall(s.calls());
  assert.ok(run.includes("herdr.space=sp-new1") && !run.some((a) => a.startsWith("herdr.tab=")), run.join(" "));
  assert.doesNotMatch(r.err, /unseen/);
  // That space is open now: the next bot starts in it, and no second space is made.
  assert.equal(s.cli(["start", "Captain"]).code, 0);
  assert.equal(s.appCalls().filter((c) => c[0] === "do").length, 1);
  assert.equal(s.windowNow().spaces.length, 2);
  assert.ok(runCall(s.calls().filter((c) => c.includes("bot=" + ID.cap))).includes("herdr.space=sp-new1"));
  // A project terminal still labelled with a space the window no longer shows (its last
  // pane closed): that label is passed over and a space is opened.
  const s3 = scene(t, { window: { spaces: [] } });
  s3.seed(team());
  const stale = term("t20", { cwd: s3.project, argv: ["zsh"], app: "zsh" });
  stale.labels = { "herdr.space": "sp9", "herdr.tab": "tb3" };
  writeFileSync(join(s3.root, "hc.json"), JSON.stringify({ terminals: [stale], next: 100 }));
  const r3 = s3.cli(["start", "Genie", "--json"]);
  assert.equal(r3.code, 0, r3.err);
  assert.deepEqual([r3.json().space, r3.json().tab], ["sp-new1", null]);
  // Another start opened a space on the folder at the same time: the first one is used and
  // the space this start opened is closed, so one space shows the project.
  const s4 = scene(t, { window: { spaces: [], rival: true } });
  s4.seed(team());
  const r4 = s4.cli(["start", "Genie", "--json"]);
  assert.equal(r4.code, 0, r4.err);
  assert.equal(r4.json().space, "sp-rival");
  assert.deepEqual(s4.appCalls().filter((c) => c[0] === "do").map((c) => [c[1], JSON.parse(c[2]).id ?? null]),
    [["space.new", null], ["space.close", "sp-new1"]]);
  assert.deepEqual(s4.windowNow().spaces.map((x) => x.id), ["sp-rival"]);
  // --space still picks the place: the window isn't asked.
  const s2 = scene(t, { window: { spaces: [] } });
  s2.seed(team());
  assert.equal(s2.cli(["start", "Genie", "--space", "sp7"]).code, 0);
  assert.deepEqual(s2.appCalls(), []);
});

test("start in a space it opened closes its lone shell tab only while it is the fresh shell space.new made, bare and idle", (t) => {
  // Herdr's real ls shape (no pane count): the shell (t-sh1) seen right after space.new as the
  // space's one tab and that tab's one terminal, idle with no child; Herdr shows the bot (t100) in tb-t100.
  const s = scene(t, { window: { spaces: [], place: true } });
  s.seed(team());
  const r = s.cli(["start", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.json().space, r.json().tab], ["sp-new1", null]);
  // Never `confirmed`: Herdr asks the person only before closing a space's last tab.
  assert.deepEqual(s.appCalls().filter((c) => c[0] === "do").map((c) => [c[1], JSON.parse(c[2])]),
    [["space.new", { name: "proj", folder: s.project, machine: "" }], ["tab.close", { id: "tb-new1" }]]);
  assert.deepEqual(s.windowNow().spaces.map((x) => [x.id, x.tabs.map((tb) => tb.id)]), [["sp-new1", ["tb-t100"]]]);
  // The next bot starts in that space: nothing else is closed.
  assert.equal(s.cli(["start", "Captain"]).code, 0);
  assert.equal(s.appCalls().filter((c) => c[0] === "do").length, 2);
  // An ls that counts one pane there closes it too.
  const c = scene(t, { window: { spaces: [], place: true, paneCounts: true } });
  c.seed(team());
  assert.equal(c.cli(["start", "Genie"]).code, 0);
  assert.deepEqual(c.windowNow().spaces[0].tabs.map((tb) => tb.id), ["tb-t100"]);
  // Kept: a counted mod pane beside the shell; vim in front of the shell; the shell at its
  // prompt with a job left running (`sleep 99 &`: a child pgrep finds); its children unknown
  // (pgrep failing with exit 3 or with exit 1 and an error, or killed before it exits, as at its timeout).
  for (const extra of [{ paneCounts: true, modInSpare: true }, { shellBusy: true }, { shellJob: true }, { shellUnknown: true },
    { shellPgrepError: true }, { shellPgrepKilled: true }]) {
    const k = scene(t, { window: { spaces: [], place: true, ...extra } });
    k.seed(team());
    assert.equal(k.cli(["start", "Genie"]).code, 0);
    assert.deepEqual(k.appCalls().filter((c) => c[0] === "do").map((c) => c[1]), ["space.new"], JSON.stringify(extra));
    assert.deepEqual(k.windowNow().spaces[0].tabs.map((tb) => tb.id), ["tb-new1", "tb-t100"], JSON.stringify(extra));
  }
  // A bot Herdr doesn't show in time: the shell's tab is the space's only one, kept.
  const n = scene(t, { window: { spaces: [] } });
  n.seed(team());
  assert.equal(n.cli(["start", "Genie"]).code, 0);
  assert.deepEqual(n.appCalls().filter((c) => c[0] === "do").map((c) => c[1]), ["space.new"]);
  assert.deepEqual(n.windowNow().spaces[0].tabs.map((tb) => tb.id), ["tb-new1"]);
  // A space that was open already is never this start's: its tabs are left as they are.
  const o = scene(t, { window: { place: true, spaces: [{ id: "sp1", name: "proj", folder: "", machine: null, active: true,
    tabs: [{ id: "tb1", name: "1", active: true, terminals: [{ terminal: "t-sh9", pane: "p9" }] }] }] } });
  o.seed(team());
  const open = JSON.parse(readFileSync(join(o.root, "herdr-app.json"), "utf8"));
  open.spaces[0].folder = o.project;
  writeFileSync(join(o.root, "herdr-app.json"), JSON.stringify(open));
  assert.equal(o.cli(["start", "Genie"]).code, 0);
  assert.deepEqual(o.appCalls().filter((c) => c[0] === "do"), []);
  // (No spare to close, so the window isn't read again: the fake never adds the bot's tab.)
  assert.deepEqual(o.windowNow().spaces[0].tabs.map((tb) => tb.id), ["tb1"]);
  // AUTOMAGIK_HERDR_TAB_WAIT_MS=0 turns it off: no wait for the bot's tab, nothing closed.
  const off = scene(t, { window: { spaces: [], place: true } });
  off.seed(team());
  assert.equal(off.cli(["start", "Genie"], { env: { AUTOMAGIK_HERDR_TAB_WAIT_MS: "0" } }).code, 0);
  assert.deepEqual(off.appCalls().map((c) => c.slice(0, 2)), [["ls"], ["do", "space.new"], ["ls"]]);
});

test("start refuses an old free-text model pin, naming the fix; a pane started under a minute ago counts as running", (t) => {
  const f = team();
  f.bots[0].model = "Opus 5.5";
  const s = scene(t, { terminals: [term("t30", { bot: ID.cap, argv: ["sh", "-c", "claude"], app: "sh", created: Date.now() })] });
  s.seed(f);
  const r = s.cli(["start", "Genie"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /pinned to "Opus 5\.5", which isn't a claude model this computer lists\. Pick one with am edit b-aaaaaaaaaa --model/);
  const young = s.cli(["start", "Captain"]);
  assert.equal(young.code, 0);
  assert.match(young.out, /already running in t30/);
  assert.equal(s.calls().some((c) => c[0] === "run"), false);
});

test("a failing hc never reads as 'no pane': start, attach and detach refuse; ls and show say hc is unavailable", (t) => {
  const s = scene(t);
  s.seed(team());
  const st = { terminals: [term("t1", { bot: ID.main, cwd: s.project })], fail: ["server"] };
  st.terminals[0].foreground.cwd = s.project;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  for (const args of [["start", "Genie"], ["attach", "Genie", "t1"], ["detach", "Genie"]]) {
    const r = s.cli(args);
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.err, /hc server status failed: hc: can't reach the server/);
  }
  assert.equal(s.calls().some((c) => c[0] === "run" || c[0] === "label"), false);
  const ls = s.cli(["ls", "--json"]);
  assert.equal(ls.code, 0, ls.err);
  const genie = ls.json().projects[0].bots[0];
  assert.equal(genie.status, "hc unavailable");
  assert.match(genie.hcError, /can't reach the server/);
  assert.match(s.cli(["ls"]).out, /panes unknown: hc server status/);
  assert.equal(s.cli(["show", "Genie", "--json"]).json().status, "hc unavailable");
  assert.equal(s.cli(["brief", "Genie"]).code, 0, "the briefing still prints, members unreachable");
});

test("the CLI's own hc resolution skips guard folders it can vouch for: pack, am copy, stub once", (t) => {
  const s = scene(t);
  s.seed(team());
  const meter = { tasks: { "gl-1": { usd: 1.25, work_min: 30, lead_min: 4 } } };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [], next: 100, docs: { "herdr-meter": { value: meter, version: 7 } } }));
  const am = join(s.root, "am"), amGuard = join(am, "guard"), amRan = join(s.root, "am-guard-ran");
  mkdirSync(amGuard, { recursive: true });
  copyFileSync(join(GUARD_DIR, "..", "hcGuard.mjs"), join(am, "hcGuard.mjs"));
  writeFileSync(join(amGuard, "hc"), `#!/bin/sh\n: > "${amRan}"\nexit 9\n`);
  chmodSync(join(amGuard, "hc"), 0o755);
  const bin = join(s.root, "bin");
  const r = s.cli(["doc", "get", "herdr-meter"], { env: { PATH: `${GUARD_DIR}:${amGuard}:${bin}` } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), meter);
  assert.deepEqual(s.calls(), [["connect"]], "the stub hc was reached exactly once");
  assert.equal(existsSync(amRan), false, "the am guard copy was skipped, not run");
});

test("a planted hcGuard.mjs does not hide a folder from the CLI's own hc resolution", (t) => {
  const s = scene(t);
  s.seed(team());
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ terminals: [], next: 100 }));
  const planted = join(s.root, "planted"), plantedGuard = join(planted, "guard"), ran = join(s.root, "planted-ran");
  mkdirSync(plantedGuard, { recursive: true });
  writeFileSync(join(planted, "hcGuard.mjs"), "// planted, not a guard\n");
  writeFileSync(join(plantedGuard, "hc"), `#!/bin/sh\n: > "${ran}"\nexit 1\n`);
  chmodSync(join(plantedGuard, "hc"), 0o755);
  const r = s.cli(["ls", "--json"], { env: { PATH: `${GUARD_DIR}:${plantedGuard}:${join(s.root, "bin")}` } });
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(ran), true, "the planted hc was reached, not skipped");
  const bot = r.json().projects[0].bots[0];
  assert.equal(bot.status, "hc unavailable", "the trusted call used the planted hc, which failed");
  assert.equal(s.calls().some((c) => c[0] === "server"), false, "the stub never answered the trusted call");
});

test("an attached pane with a shell in front stays the bot's: shown as no agent in front, never as another's", (t) => {
  const s = scene(t, { terminals: [term("t1", { bot: ID.main, argv: ["zsh"], app: "zsh" }), term("t2", { bot: ID.cap })] });
  s.seed(team());
  const bots = s.cli(["ls", "--json"]).json().projects[0].bots;
  const gets = s.calls().filter((c) => c[0] === "get").map((c) => c[1]);
  assert.ok(gets.includes("t2") && gets.includes("t1"));
  assert.deepEqual([bots.find((b) => b.id === ID.main).terminal, bots.find((b) => b.id === ID.main).status], ["t1", "no agent in front"]);
  assert.equal(bots.find((b) => b.id === ID.cap).terminal, "t2");
});

test("attach: a terminal argument that looks like an option is refused; a claude wrapper counts as a Claude pane", (t) => {
  const s = scene(t, { terminals: [term("t9", { argv: ["node", "/opt/claude.js"], app: "agent", cwd: "/elsewhere" })] });
  s.seed(team());
  const opt = s.cli(["attach", "Genie", "--", "--all"]);
  assert.equal(opt.code, 2);
  assert.match(opt.err, /"--all" isn't a terminal/);
  const outside = scratchProject(s.root, "outside");
  const st = s.hcState();
  st.terminals[0].foreground.cwd = outside;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["attach", "Genie", "t9"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Not attached: this Claude session runs in/);
  assert.deepEqual(labelCalls(s.calls()), []);
});

test("ls over more bots than the eight-process cap completes, each live pane found", (t) => {
  const ids = Array.from({ length: 12 }, (_, i) => `b-${"abcdefghijkl"[i].repeat(10)}`);
  const s = scene(t, { terminals: ids.map((id, i) => term(`t${i + 1}`, { bot: id })) });
  s.seed({ version: 1, categories: [], bots: ids.map((id, i) => bot(id, i === 0 ? "main" : "member", { name: `B${i}` })) });
  const r = s.cli(["ls", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().projects[0].bots.map((b) => b.terminal), ids.map((_, i) => `t${i + 1}`));
});

test("detach takes a removed bot's label off by its bare id; an unknown name is still refused", (t) => {
  const s = scene(t, { terminals: [term("t1", { bot: ID.dev }), term("t2", { bot: ID.dev, argv: ["zsh"], app: "zsh" })] });
  s.seed(team());
  assert.equal(s.cli(["whois", "--bot", ID.dev]).code, 0);
  s.seed(team({ bots: team().bots.filter((b) => b.id !== ID.dev) }));
  const r = s.cli(["detach", ID.dev, "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), { id: ID.dev, defined: false, detached: ["t1"], labelsCleared: ["t1", "t2"] });
  assert.deepEqual(s.hcState().terminals.map((x) => x.labels), [{}, {}]);
  assert.match(s.cli(["detach", "Ghost"]).err, /No bot "Ghost"/);
  // No bots.json at all: a bare id still works.
  rmSync(s.botsPath);
  assert.equal(s.cli(["detach", ID.dev]).code, 0);
});

test("--rank on create and edit: checked against the set, '' clears it; show and ls --json carry it", (t) => {
  const s = scene(t);
  s.seed(team());
  const bad = s.cli(["edit", "Dev", "--rank", "boss"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--rank is one of captain, dev, tester, reviewer, fixer, integrator, pm, owner/);
  assert.equal(s.cli(["create", "--name", "Ana", "--agent", "claude", "--rank", "tester"]).code, 0);
  assert.equal(s.bots().bots.find((b) => b.name === "Ana").rank, "tester");
  assert.equal(s.cli(["edit", "Dev", "--rank", "reviewer"]).code, 0);
  assert.equal(s.cli(["show", "Dev", "--json"]).json().rank, "reviewer");
  assert.match(s.cli(["show", "Dev"]).out, /rank\s+reviewer/);
  assert.equal(s.cli(["ls", "--json"]).json().projects[0].bots.find((b) => b.name === "Dev").rank, "reviewer");
  assert.equal(s.cli(["edit", "Dev", "--rank", ""]).code, 0);
  assert.equal("rank" in s.bots().bots.find((b) => b.name === "Dev"), false);
  assert.equal(s.cli(["show", "Dev", "--json"]).json().rank, null);
});

test("start labels the pane: role from rank or captaincy, category, and the lead pane's squad, marked", (t) => {
  const lead = term("t7", { bot: ID.cap });
  lead.labels.squad = "memory";
  const s = scene(t, { terminals: [lead] });
  const f = team();
  f.bots.find((b) => b.id === ID.dev).rank = "dev";
  s.seed(f);
  assert.equal(s.cli(["start", "Dev"]).code, 0);
  const run = runCall(s.calls());
  const labels = run.flatMap((w, i) => (run[i - 1] === "--label" ? [w] : []));
  assert.deepEqual(labels.slice(0, 5), [`bot=${ID.dev}`, "role=dev", "category=eng", "squad=memory", "automagik-herdr.squad=memory"]);
  assert.match(labels[5] ?? "", /^agent\.session=[0-9a-f-]{36}$/, "a Claude start's chosen session (RFC 0021)");
  assert.equal(labels.length, 6);
});

test("attach labels the pane and keeps its own squad; detach takes off bot, role, category and only a copied squad", (t) => {
  const lead = term("t7", { bot: ID.cap });
  lead.labels.squad = "memory";
  const own = term("t8", { cwd: "/x" });
  own.labels.squad = "infra";
  const s = scene(t, { terminals: [lead, own, term("t9", { cwd: "/x" })] });
  const f = team();
  f.bots.find((b) => b.id === ID.dev).rank = "tester";
  s.seed(f);
  for (const [address] of [["t8"], ["t9"]]) {
    const st = s.hcState();
    st.terminals.find((x) => x.address === address).foreground.cwd = s.project;
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  }
  assert.equal(s.cli(["attach", "Dev", "t8"]).code, 0);
  assert.deepEqual(labelsIn(s).t8, { squad: "infra", bot: ID.dev, role: "tester", category: "eng" });
  // Moved to t9: t8 loses what Detach takes off, keeping its own squad; t9 copies the lead's.
  assert.equal(s.cli(["attach", "Dev", "t9", "--move"]).code, 0);
  assert.deepEqual(labelsIn(s).t8, { squad: "infra" });
  assert.deepEqual(labelsIn(s).t9, { bot: ID.dev, role: "tester", category: "eng", squad: "memory", "automagik-herdr.squad": "memory" });
  assert.equal(s.cli(["detach", "Dev"]).code, 0);
  assert.deepEqual(labelsIn(s).t9, {});
  // The captain's own squad stays on detach: this pack didn't put it there.
  assert.equal(s.cli(["detach", "Captain"]).code, 0);
  assert.deepEqual(labelsIn(s).t7, { squad: "memory" });
});

test("an edit relabels the live local panes it changes, the old and new leads included; a remote pane is never touched", (t) => {
  const s = scene(t, { terminals: [
    term("t1", { bot: ID.main }), term("t7", { bot: ID.cap }), term("t8", { bot: ID.dev }), term("far/t9", { bot: ID.dev }),
  ] });
  const f = team();
  f.bots.find((b) => b.id === ID.cap).rank = "integrator";
  s.seed(f);
  // Labels as Start would have set them.
  const st = s.hcState();
  Object.assign(st.terminals.find((x) => x.address === "t7").labels, { role: "captain", category: "eng" });
  Object.assign(st.terminals.find((x) => x.address === "t8").labels, { category: "eng" });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  // Dev moves to the main bot, no category, rank dev: the captain leads nobody now.
  const r = s.cli(["edit", "Dev", "--lead", "Genie", "--rank", "dev", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().relabelled.sort(), ["t7", "t8"]);
  const labels = labelsIn(s);
  assert.deepEqual(labels.t7, { bot: ID.cap, role: "integrator", category: "eng" });
  assert.deepEqual(labels.t8, { bot: ID.dev, role: "dev" });
  assert.deepEqual(labels["far/t9"], { bot: ID.dev });
  assert.equal(labelCalls(s.calls()).some((c) => c[1].includes("/")), false);
  assert.equal(existsSync(attachFile(s.app)), false, "relabel does not import the pre-ledger panes");
  // A change that moves no label: no label call.
  const before = labelCalls(s.calls()).length;
  assert.equal(s.cli(["edit", "Dev", "--role", "writes code"]).code, 0);
  assert.equal(labelCalls(s.calls()).length, before);
});

test("category add --id takes slug ids only; a hand-written non-slug id stays usable, with no category label", (t) => {
  const s = scene(t, { terminals: [term("t8", { bot: ID.dev })] });
  s.seed(team());
  const bad = s.cli(["category", "add", "--title", "Quality", "--id", "Quality Gate"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--id "Quality Gate" isn't a category id: a lowercase slug/);
  assert.equal(s.cli(["category", "add", "--title", "Quality Gate!"]).code, 0);
  assert.ok(s.bots().categories.some((c) => c.id === "quality-gate"));
  // brain-v3 style: "Knowledge" written by hand. Edits of the file still work.
  const f = team();
  f.categories.push({ id: "Knowledge", title: "Knowledge" });
  s.seed(f);
  const r = s.cli(["edit", "Dev", "--lead", "Genie", "--category", "Knowledge", "--rank", "dev"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(s.bots().bots.find((b) => b.id === ID.dev).category, "Knowledge");
  assert.equal(s.cli(["edit", "Captain", "--role", "still editable"]).code, 0);
  // Its pane gets a role but no category= label.
  assert.deepEqual(labelsIn(s).t8, { bot: ID.dev, role: "dev" });
});

test("a lead change moves the squad copied from the old lead, and leaves a pane's own squad", (t) => {
  const cap = term("t7", { bot: ID.cap });
  cap.labels.squad = "memory";
  const main = term("t1", { bot: ID.main });
  main.labels.squad = "core";
  const dev = term("t8", { bot: ID.dev });
  Object.assign(dev.labels, { squad: "memory", "automagik-herdr.squad": "memory" });
  const s = scene(t, { terminals: [main, cap, dev] });
  s.seed(team());
  assert.equal(s.cli(["edit", "Dev", "--lead", "Genie"]).code, 0);
  assert.deepEqual([labelsIn(s).t8.squad, labelsIn(s).t8["automagik-herdr.squad"]], ["core", "core"]);
  // Its own squad (set after the copy) stays when the lead changes again.
  const st = s.hcState();
  st.terminals.find((x) => x.address === "t8").labels.squad = "ops";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.equal(s.cli(["edit", "Dev", "--lead", "Captain"]).code, 0);
  assert.equal(labelsIn(s).t8.squad, "ops");
  // Detach keeps that squad and takes the mark off.
  assert.equal(s.cli(["detach", "Dev"]).code, 0);
  assert.deepEqual(labelsIn(s).t8, { squad: "ops" });
});

test("attach leaves the pane matching the bot: a stale role or category from its last bot comes off; an unmarked squad stays", (t) => {
  const pane = term("t8", { cwd: "/x" });
  Object.assign(pane.labels, { role: "captain", category: "old", squad: "ops" });
  const s = scene(t, { terminals: [pane] });
  s.seed(team()); // Dev: no rank, under the captain (category eng)
  const st = s.hcState();
  st.terminals[0].foreground.cwd = s.project;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.equal(s.cli(["attach", "Dev", "t8"]).code, 0);
  assert.deepEqual(labelsIn(s).t8, { squad: "ops", bot: ID.dev, category: "eng" });
});

test("start: an edit landing during hc run relabels the new pane; a failed relabel reaches stderr", (t) => {
  const s = scene(t);
  s.seed(team());
  const edited = team();
  edited.bots.find((b) => b.id === ID.dev).rank = "tester";
  const st = s.hcState();
  st.onRunWrite = { path: s.botsPath, text: `${JSON.stringify(edited, null, 2)}\n` };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const ok = s.cli(["start", "Dev"]);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(labelsIn(s).t100.role, "tester");
  // Again, with the new pane refusing the label.
  s.seed(team());
  const st2 = s.hcState();
  st2.terminals = [];
  st2.failLabel = "t101";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st2));
  const r = s.cli(["start", "Dev"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /t101's labels role=tester weren't set\./);
  // #223: hc's reason, said once; the pane stays Dev's seat with the labels it started with.
  assert.deepEqual(r.err.split("\n").filter((l) => l.startsWith("am: t101's labels role=tester weren't set.")),
    ["am: t101's labels role=tester weren't set. label refused on t101 (exit 1)"], r.err);
  const seatKept = (address) => {
    const pane = s.hcState().terminals.find((x) => x.address === address);
    assert.equal(pane?.state, "live", JSON.stringify(pane));
    assert.equal(pane.labels.bot, ID.dev);
    assert.equal(pane.labels.category, "eng");
    assert.equal(pane.labels.role, undefined, JSON.stringify(pane.labels));
  };
  seatKept("t101");
  // #223: with --json, an hc gone from PATH for the relabel (exit 127, so hc() throws): one
  // warning that says so, exit 0, the seat kept.
  s.seed(team());
  const st3 = s.hcState();
  st3.terminals = [];
  st3.failLabel = "t102";
  st3.failLabelExit = 127;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st3));
  const j = s.cli(["start", "Dev", "--json"]);
  assert.equal(j.code, 0, j.err);
  assert.equal(j.json().terminal, "t102", j.out);
  assert.deepEqual(j.json().warnings.filter((w) => w.startsWith("t102's labels")),
    ["t102's labels role=tester weren't set. hc (herdr-core) is not on PATH."], j.out);
  seatKept("t102");

  // Start's failed write and tidy's retry get different reasons; the first survives once.
  // A second pane's distinct failed relabel still gets its own warning.
  s.seed(team());
  const st4 = s.hcState();
  st4.terminals = [term("t9", { bot: ID.cap, cwd: s.project })];
  st4.failLabelExit = 1;
  st4.failLabels = ["t103", "t9"];
  st4.failLabelReasons = { t103: [`first ${"x".repeat(330)}\nignored second line`, "retry reason"], t9: ["other pane\nignored line"] };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st4));
  const distinct = s.cli(["start", "Dev", "--json"]);
  assert.equal(distinct.code, 0, distinct.err);
  assert.equal(distinct.json().terminal, "t103");
  const warnings = distinct.json().warnings.filter((line) => /^(?:t103's labels|tidy: t9's labels)/.test(line));
  assert.equal(warnings.length, 2, distinct.out);
  const first = warnings.find((line) => line.startsWith("t103's labels"));
  assert.match(first, /role=tester weren't set\. first /);
  assert.equal(first.split("weren't set. ")[1].length, 300, first);
  assert.match(warnings.find((line) => line.includes("t9's labels")), /other pane \(exit 1\)$/);
  assert.doesNotMatch(`${distinct.out}\n${distinct.err}`, /retry reason|ignored second line|ignored line/);
  for (const warning of warnings) {
    assert.equal(distinct.err.split("\n").filter((line) => line === `am: ${warning}`).length, 1, distinct.err);
  }
  seatKept("t103");

  const midLaunch = scene(t);
  midLaunch.seed(team());
  edited.bots.find((b) => b.id === ID.dev).rank = "reviewer";
  writeFileSync(join(midLaunch.root, "hc.json"), JSON.stringify({ ...midLaunch.hcState(),
    onRunWrite: { path: midLaunch.botsPath, text: JSON.stringify(edited) } }));
  const deferred = midLaunch.cli(["start", "Dev"]);
  assert.equal(deferred.code, 0, deferred.err);
  assert.equal(labelsIn(midLaunch).t100.role, undefined);
  assert.ok(labelCalls(midLaunch.calls()).every((words) => !words.includes("role=reviewer")));
});

const ledgerText = (s) => (existsSync(attachFile(s.app)) ? readFileSync(attachFile(s.app), "utf8") : "");

// The calls that would start, move, end or type into a pane: the import never makes one.
const paneMoves = (s) => s.calls().filter((c) => ["run", "kill", "send", "keys", "move", "interrupt"].includes(c[0]));

test("import --from-hc: the dry run prints the plan, captains first, and changes nothing", (t) => {
  const s = importScene(t);
  const before = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["import", "--from-hc"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\(dry run: nothing is changed\)/);
  assert.match(r.out, /squad infra\n {4}t10 {2}create infra-lead \(captain by role=captain, reports to Genie, claude\), then attach\n {4}t11 {2}create infra-review \(member, lead infra-lead, rank reviewer, codex\)/);
  assert.match(r.out, /squad runtime\n {4}t7 {2}create runtime-cap \(captain by name, reports to Genie, claude\), then attach\n {4}t8 {2}create runtime-dev \(member, lead runtime-cap, rank dev, codex\)/);
  assert.match(r.out, /t9 {2}create runtime-test \(member, lead runtime-cap, rank tester, claude\)/);
  assert.match(r.out, /skipped t12 \(runtime-shell\): no coding agent in front/);
  assert.match(r.out, /skipped t13 \(runtime-helper\): a worker/);
  assert.doesNotMatch(r.out, /runtime-gone|elsewhere/);
  assert.match(r.out, /Run it with --apply: 5 seat\(s\) to import\./);
  assert.equal(readFileSync(s.botsPath, "utf8"), before, "bots.json untouched");
  // #486 L1: not even the attach ledger's one-time import (t1's bot= label) is written.
  assert.equal(existsSync(attachFile(s.app)), false, "no attach ledger made");
  assert.deepEqual(labelCalls(s.calls()), [], "no label");
  assert.deepEqual(paneMoves(s), []);
  const j = s.cli(["import", "--from-hc", "--json"]);
  assert.equal(j.code, 0, j.err);
  const plan = j.json();
  assert.equal(plan.dryRun, true);
  assert.deepEqual(plan.seats.map((x) => [x.terminal, x.name, x.action, x.captain, x.lead, x.rank, x.agent, x.id]), [
    ["t10", "infra-lead", "create", true, "Genie", "captain", "claude", null],
    ["t11", "infra-review", "create", false, "infra-lead", "reviewer", "codex", null],
    ["t7", "runtime-cap", "create", true, "Genie", "captain", "claude", null],
    ["t8", "runtime-dev", "create", false, "runtime-cap", "dev", "codex", null],
    ["t9", "runtime-test", "create", false, "runtime-cap", "tester", "claude", null],
  ]);
  assert.deepEqual(plan.seats.filter((x) => x.captain).map((x) => [x.name, x.captainBy]), [["infra-lead", "role"], ["runtime-cap", "name"]]);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.equal(existsSync(attachFile(s.app)), false);
});

test("import --from-hc --apply creates and attaches every seat; a second run changes nothing", (t) => {
  const s = importScene(t);
  const r = s.cli(["import", "--from-hc", "--apply"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Import of the panes labelled squad= into .*:\n {2}squad infra/);
  assert.match(r.out, /runtime-dev \(b-[a-z2-7]{10}\) is now t8, created\./);
  const file = s.bots();
  assert.deepEqual(checkBots(file), []);
  const by = (n) => file.bots.find((b) => b.name === n);
  for (const n of ["runtime-cap", "infra-lead"]) assert.deepEqual([by(n).kind, by(n).lead, by(n).rank], ["member", undefined, "captain"]);
  assert.equal(by("runtime-dev").lead, by("runtime-cap").id);
  assert.equal(by("runtime-dev").agent, "codex");
  assert.equal(by("runtime-test").lead, by("runtime-cap").id);
  assert.equal(by("infra-review").lead, by("infra-lead").id);
  assert.equal(file.bots.length, 6);
  // The ledger: one attach per seat, by attach, none moved; whois answers by it.
  const rows = attachOf(s).filter((x) => x.by !== "import");
  assert.deepEqual(rows.map((x) => [x.event, x.terminal, x.bot, x.reason ?? null]).sort(), [
    ["attach", "t10", by("infra-lead").id, null], ["attach", "t11", by("infra-review").id, null],
    ["attach", "t7", by("runtime-cap").id, null], ["attach", "t8", by("runtime-dev").id, null],
    ["attach", "t9", by("runtime-test").id, null],
  ]);
  const whois = s.cli(["whois", "t8", "--json"]).json();
  assert.equal(whois.bot, by("runtime-dev").id);
  assert.deepEqual(Object.keys(whois).sort(), ["bot", "core", "created_ms", "project", "since", "terminal"], "bots.whois-json@1's keys");
  assert.equal(labelsIn(s).t8.bot, by("runtime-dev").id);
  assert.equal(labelsIn(s).t12.bot, undefined, "a skipped pane is left as it is");
  assert.deepEqual(paneMoves(s), [], "no pane started, moved or ended");
  // Again: the same plan, every seat already plays its bot; no file, ledger or label changes.
  const botsBefore = readFileSync(s.botsPath, "utf8");
  const ledgerBefore = ledgerText(s);
  const labelsBefore = labelCalls(s.calls()).length;
  const again = s.cli(["import", "--from-hc", "--apply"]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /t8 {2}runtime-dev \(b-[a-z2-7]{10}\) already plays it: nothing to do/);
  assert.match(again.out, /Nothing to do: every seat already plays its bot\./);
  assert.equal(readFileSync(s.botsPath, "utf8"), botsBefore);
  assert.equal(ledgerText(s), ledgerBefore);
  assert.equal(labelCalls(s.calls()).length, labelsBefore);
  assert.deepEqual(paneMoves(s), []);
  // A run cut short leaves a bot defined but attached nowhere: the next run only attaches it.
  assert.equal(s.cli(["detach", "runtime-dev"]).code, 0);
  const resume = s.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(resume.code, 0, resume.err);
  const out = resume.json();
  assert.deepEqual(out.seats.filter((x) => x.action !== "already").map((x) => [x.terminal, x.action, x.id]), [["t8", "attach", by("runtime-dev").id]]);
  assert.deepEqual(out.attached.map((x) => [x.terminal, x.created]), [["t8", false]]);
  assert.equal(s.bots().bots.length, 6, "nothing created twice");
  assert.equal(s.cli(["whois", "t8", "--json"]).json().bot, by("runtime-dev").id);
});

test("import refuses the whole run on a conflict with an existing bot; nothing is written", (t) => {
  const taken = term("t30", { bot: ID.dev });
  const terminals = [...hcTeam(), taken, seat("t31", "loose-a", "loose"), seat("t32", "loose-b", "loose")];
  const s = importScene(t, terminals, { version: 1, categories: [], bots: [
    bot(ID.main, "main", { name: "Genie" }),
    // runtime-dev plays t30, so its seat t8 can't be it; Genie's pane carries a squad label.
    bot(ID.dev, "member", { name: "runtime-dev" }),
    bot(ID.cap, "member", { name: "Spare" }),
  ] });
  // The ledger first (its one-time import from labels), then a bot= label on t11 by hand.
  assert.equal(s.cli(["whois", "t30", "--json"]).json().bot, ID.dev);
  const st = s.hcState();
  st.terminals.find((x) => x.address === "t1").labels.squad = "runtime";
  st.terminals.find((x) => x.address === "t11").labels.bot = ID.cap;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const before = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["import", "--from-hc", "--apply"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /import refused, nothing was changed: 4 conflict\(s\)/);
  assert.match(r.out, /conflict: t1 already plays Genie \(b-aaaaaaaaaa\); the import never takes another bot's pane/);
  assert.match(r.out, /conflict: runtime-dev \(b-cccccccccc\) already plays t30, not t8; the import never moves a bot/);
  assert.match(r.out, /conflict: t11 \(infra-review\) is labelled bot=b-bbbbbbbbbb, Spare \(b-bbbbbbbbbb\)/);
  assert.match(r.out, /conflict: Squad loose has no captain/);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.deepEqual(attachOf(s).filter((x) => x.by !== "import"), []);
  assert.deepEqual(labelCalls(s.calls()), []);
  assert.deepEqual(paneMoves(s), []);
  // The dry run says the same and exits 1 too.
  assert.equal(s.cli(["import", "--from-hc"]).code, 1);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
});

test("import: needs --from-hc, works on this computer only, and refuses with no main bot", (t) => {
  const s = importScene(t, hcTeam(), { version: 1, categories: [], bots: [] });
  assert.equal(s.cli(["import"]).code, 2);
  assert.match(s.cli(["import", "--from-hc", "--machine", "vps"]).err, /import works on this computer only/);
  const r = s.cli(["import", "--from-hc", "--apply"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /has no main bot; the import makes captains and members under it/);
  assert.deepEqual(paneMoves(s), []);
});

test("import's dry run (#486 L1) sees the ledger's one-time import and ended panes, and writes neither", (t) => {
  // t1 plays Genie by its bot= label only (no ledger yet), and carries a squad label.
  const terminals = hcTeam();
  terminals[0].labels = { ...terminals[0].labels, squad: "runtime" };
  const s = importScene(t, terminals);
  const r = s.cli(["import", "--from-hc"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /conflict: t1 already plays Genie \(b-aaaaaaaaaa\)/);
  assert.equal(existsSync(attachFile(s.app)), false, "the one-time import is worked out, not written");
  hcEdit(s, (_, at) => { delete at("t1").labels.squad; });
  assert.equal(s.cli(["import", "--from-hc", "--apply"]).code, 0);
  // A seat hc no longer confirms: the dry run leaves its end row to a command that writes.
  hcEdit(s, (_, at) => { at("t9").state = "finished"; });
  const ledger = ledgerText(s);
  const d = s.cli(["import", "--from-hc"]);
  assert.equal(d.code, 0, d.err);
  assert.equal(ledgerText(s), ledger, "no end row from the dry run");
  s.cli(["whois", "t9", "--json"]);
  assert.ok(attachOf(s).some((x) => x.event === "end" && x.terminal === "t9" && x.by === "sweep"), "whois writes it");
});

test("import refuses a defined bot of another agent than its pane, naming both (#486 L2)", (t) => {
  const defined = (agent) => ({ version: 1, categories: [], bots: [bot(ID.main, "main", { name: "Genie" }), bot(ID.cap, "member", { name: "runtime-cap", agent })] });
  const s = importScene(t, hcTeam(), defined("codex"));
  const before = readFileSync(s.botsPath, "utf8");
  const r = s.cli(["import", "--from-hc", "--apply"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /import refused, nothing was changed: 2 conflict\(s\)/);
  assert.match(r.out, /conflict: t7 \(runtime-cap\) runs claude, and runtime-cap \(b-bbbbbbbbbb\) is defined with agent codex; the import never attaches a bot to another agent's pane\. Edit it first \(am edit b-bbbbbbbbbb --agent claude\)/);
  assert.match(r.out, /conflict: Squad runtime has no captain/, "its seat is out of the plan");
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.deepEqual(attachOf(s).filter((x) => x.by !== "import"), []);
  assert.deepEqual(labelCalls(s.calls()), []);
  // The pane's agent: the bot is attached, the others made under it.
  s.seed(defined("claude"));
  const ok = s.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(ok.json().attached.filter((x) => x.terminal === "t7").map((x) => [x.id, x.created]), [[ID.cap, false]]);
  assert.equal(s.bots().bots.find((b) => b.name === "runtime-dev").lead, ID.cap);
  assert.deepEqual(paneMoves(s), []);
});

test("import's captain by name is the squad's name then -cap or -captain (#486 L3)", (t) => {
  const s = importScene(t, [
    term("t1", { bot: ID.main }),
    seat("t7", "web-lead", "web"),
    seat("t8", "escape-cap", "web"),
    seat("t9", "cap", "web"),
    seat("t10", "web-cap", "web", { labels: { role: "dev" } }),
  ]);
  const none = s.cli(["import", "--from-hc"]);
  assert.equal(none.code, 1);
  assert.match(none.out, /conflict: Squad web has no captain/);
  hcEdit(s, (all) => { all.push(seat("t11", "Web_Captain", "web")); });
  const byName = s.cli(["import", "--from-hc", "--json"]);
  assert.equal(byName.code, 0, byName.err);
  assert.deepEqual(byName.json().seats.map((x) => [x.terminal, x.captain, x.captainBy, x.lead, x.rank]), [
    ["t11", true, "name", "Genie", "captain"],
    ["t7", false, null, "Web_Captain", null],
    ["t8", false, null, "Web_Captain", null],
    ["t9", false, null, "Web_Captain", null],
    ["t10", false, null, "Web_Captain", "dev"],
  ]);
  assert.match(s.cli(["import", "--from-hc"]).out, /t11 {2}create Web_Captain \(captain by name, reports to Genie, claude\)/);
  hcEdit(s, (_, at) => { at("t11").name = "web-two"; at("t11").template = "web-cap"; });
  const byTemplate = s.cli(["import", "--from-hc", "--json"]).json();
  assert.deepEqual(byTemplate.seats.filter((x) => x.captain).map((x) => [x.terminal, x.captainBy]), [["t11", "template"]]);
  assert.equal(existsSync(attachFile(s.app)), false);
});

test("import gives a seat already playing its bot its lost labels back, with no ledger row (#486 L5)", (t) => {
  const s = importScene(t);
  assert.equal(s.cli(["import", "--from-hc", "--apply"]).code, 0);
  const want = labelsIn(s).t8;
  hcEdit(s, (_, at) => { delete at("t8").labels.bot; delete at("t8").labels.role; });
  const botsBefore = readFileSync(s.botsPath, "utf8");
  const ledgerBefore = ledgerText(s);
  const workersBefore = readFileSync(ledgerPath(s.app), "utf8");
  const labelsBefore = labelCalls(s.calls()).length;
  const dry = s.cli(["import", "--from-hc"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /t8 {2}runtime-dev \(b-[a-z2-7]{10}\) already plays it: its lost labels go back \(bot=b-[a-z2-7]{10} role=/);
  assert.match(dry.out, /t9 {2}runtime-test \(b-[a-z2-7]{10}\) already plays it: nothing to do/);
  assert.match(dry.out, /Run it with --apply: 1 seat\(s\) to import\./);
  assert.equal(labelCalls(s.calls()).length, labelsBefore, "the dry run labels nothing");
  const r = s.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json().attached.map((x) => [x.terminal, x.created, x.already]), [["t8", false, true]]);
  assert.deepEqual(labelsIn(s).t8, want);
  assert.equal(readFileSync(s.botsPath, "utf8"), botsBefore);
  assert.equal(ledgerText(s), ledgerBefore, "no attach row");
  assert.equal(readFileSync(ledgerPath(s.app), "utf8"), workersBefore, "no workers-ledger row");
  assert.match(s.cli(["import", "--from-hc"]).out, /Nothing to do: every seat already plays its bot\./);
  assert.deepEqual(paneMoves(s), []);
});

test("launch-path #453: where a launch finds a program and the PATH its pane gets; nulls when none has it", (t) => {
  const s = scene(t);
  const r = s.cli(["launch-path", "claude"]);
  assert.equal(r.code, 0, r.err);
  const { program, path } = r.json();
  assert.equal(program, join(s.root, "bin", "claude"), "the stand-in, found by PATH as a launch finds it");
  assert.ok(path.split(":").includes(join(s.root, "bin")) && path.split(":").includes("/usr/bin"), path);
  assert.deepEqual(s.cli(["launch-path", "no-such-agent-453"]).json(), { program: null, path: null });
  assert.equal(s.cli(["launch-path"]).code, 2);
  assert.equal(s.cli(["launch-path", "-x"]).code, 2);
});

test("start #225/#223: the ledger lock stays fresh across a slow hc run, so two starts at once start the bot once", async (t) => {
  const s = scene(t);
  s.seed(team());
  const release = join(s.root, "release-seat-run");
  const ready = release + ".ready";
  exe(join(s.root, "bin", "hc"), `#!/bin/sh
if [ "$1" = run ] && [ ! -f "${release}" ]; then
  touch "${ready}"
  for i in $(seq 1 1000); do [ ! -f "${release}" ] || break; sleep 0.01; done
  [ -f "${release}" ] || exit 98
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const env = { AUTOMAGIK_HERDR_LOCK_STALE_MS: "900" };
  const first = s.cliAsync(["start", "Genie"], { env });
  let second, both;
  try {
    await waitUntil("the first start holding its hc run", () => existsSync(ready));
    const lock = `${attachFile(s.app)}.lock`;
    const initialMtime = statSync(lock).mtimeMs;
    const before = s.calls().length;
    second = s.cliAsync(["start", "Genie"], { env });
    await waitUntil("the contender and the live holder's heartbeat",
      () => s.calls().length > before && statSync(lock).mtimeMs > initialMtime);
  } finally {
    writeFileSync(release, "");
    both = await Promise.all([first, second]);
  }
  assert.equal(s.calls().filter((c) => c[0] === "run").length, 1, both.map((r) => r.err).join("\n"));
  assert.deepEqual(both.map((r) => r.code), [0, 0], both.map((r) => r.err).join("\n"));
  assert.ok(both.some((r) => /Genie is already running in t100\./.test(r.out)), both.map((r) => r.out).join("\n"));
});

const modeOf = (path) => statSync(path).mode & 0o777;

const createdOf = (s, address) => s.hcState().terminals.find((x) => x.address === address).created_ms;

test("RFC 0021: a seat start row carries core, created_ms, role, lead and squad; the ledger is 0600, made or appended", (t) => {
  const s = scene(t);
  const f = team();
  f.bots.find((b) => b.id === ID.dev).rank = "dev";
  s.seed(f);
  // An existing ledger made under umask 002 (0664): the next append makes it the owner's alone.
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(ledgerPath(s.app), "");
  chmodSync(ledgerPath(s.app), 0o664);
  assert.equal(s.cli(["start", "Captain"]).code, 0);
  assert.equal(modeOf(ledgerPath(s.app)), 0o600, "set to 0600 on append");
  assert.equal(s.cli(["start", "Dev"]).code, 0);
  const [cap, dev] = seatRows(s);
  // Captain reports to the main bot and leads Dev: its own squad. Dev's squad is its captain's.
  assert.deepEqual([cap.terminal, cap.core, cap.created_ms, cap.role, cap.lead, cap.squad], ["t100", "fakecore0000", createdOf(s, "t100"), "captain", ID.main, ID.cap]);
  assert.deepEqual([dev.terminal, dev.core, dev.created_ms, dev.role, dev.lead, dev.squad], ["t101", "fakecore0000", createdOf(s, "t101"), "dev", ID.cap, ID.cap]);
  assert.ok(Number.isSafeInteger(cap.created_ms));
  // A new ledger: 0600 from the start.
  const fresh = scene(t);
  fresh.seed(team());
  assert.equal(fresh.cli(["start", "Genie"]).code, 0);
  assert.equal(modeOf(ledgerPath(fresh.app)), 0o600);
  const main = seatRows(fresh)[0];
  assert.deepEqual([main.role, main.lead, main.squad], ["main", null, null], "the main bot heads no squad");
  // #883: a symlink at the ledger's path is not followed: the file behind it keeps its bytes and
  // its mode, and the start goes on with a warning.
  const linked = scene(t);
  linked.seed(team());
  const behind = join(linked.root, "behind.jsonl");
  writeFileSync(behind, "keep\n");
  chmodSync(behind, 0o644);
  mkdirSync(dirname(ledgerPath(linked.app)), { recursive: true });
  symlinkSync(behind, ledgerPath(linked.app));
  const viaLink = linked.cli(["start", "Genie"]);
  assert.equal(viaLink.code, 0, viaLink.err);
  assert.match(viaLink.err, /isn't in automagik-herdr\/workers\.jsonl, so its usage won't be tied to it: ELOOP/);
  assert.equal(readFileSync(behind, "utf8"), "keep\n");
  assert.equal(modeOf(behind), 0o644);
});

test("#1532 a worker starts on its resolved login when the ledger cannot be opened", (t) => {
  const s = restartScene(t);
  const login = loginFixture(t, join(s.root, "acp", "cli-homes"), "claude");
  const path = ledgerPath(s.app);
  const behind = join(s.root, "behind.jsonl");
  const before = Buffer.from("keep\n");
  writeFileSync(behind, before);
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(behind, path);
  const r = s.cli(["worker", "fix it", "--branch", "feat/logging", "--agent", "claude", "--json"],
    { env: { ...login.env, HC_TERMINAL_ID: "t5" } });
  assert.equal(r.code, 0, r.err);
  const { terminal } = r.json();
  const run = runCall(s.calls());
  assert.ok(run.includes(`CLAUDE_CONFIG_DIR=${login.dir}`));
  assert.ok(s.hcState().terminals.some((pane) => pane.address === terminal && pane.state === "live"));
  assert.ok(r.err.includes(`${terminal} runs, but it isn't in automagik-herdr/workers.jsonl, so its usage won't be tied to it: ELOOP`), r.err);
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(rowsOf_(s, "start"), []);
});

test("#1532 a short ledger write warns that the ledger may be incomplete", (t) => {
  const root = scratchRoot(t, "hb-short-ledger-");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
import fs from "node:fs";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
const write = fs.writeSync;
fs.writeSync = (fd, ...args) => {
  const [line] = args;
  return Buffer.isBuffer(line) && line.toString().startsWith('{"event":"start"')
    ? write(fd, line.subarray(0, line.length - 1)) : write(fd, ...args);
};
syncBuiltinESMExports();
const { appendLedger } = await import(${JSON.stringify(CLI)});
assert.equal(appendLedger({ event: "start", terminal: "t100" }, process.argv[1]),
  "t100 runs, but it isn't in automagik-herdr/workers.jsonl, so its usage won't be tied to it: short write, ledger may be incomplete");
`, root], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(readFileSync(ledgerPath(root), "utf8"), '{"event":"start","terminal":"t100"}');
});

test("RFC 0021: core comes from hc server status, created_ms from hc get", (t) => {
  const s = scene(t);
  s.seed(team());
  const st = s.hcState();
  st.core = { id: "core-synthetic-1", name: "fake" };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.equal(s.cli(["start", "Genie"]).code, 0);
  const row = seatRows(s)[0];
  assert.deepEqual([row.core, row.created_ms], ["core-synthetic-1", createdOf(s, "t100")]);
  assert.ok(s.calls().some((c) => c[0] === "server" && c[1] === "status"), "asked hc server status");
});

test("RFC 0021: a fresh Claude launch gets a new id; restart resumes that id; --fresh gets another; each replaced launch gets its end row", (t) => {
  const s = scene(t);
  s.seed(team());
  assert.equal(s.cli(["start", "Genie"]).code, 0);
  const first = seatRows(s)[0];
  assert.match(first.session, SID_SHAPE);
  const label = (address) => s.hcState().terminals.find((x) => x.address === address).labels["agent.session"];
  assert.equal(label("t100"), first.session, "labelled with the same id");
  // A restart resumes it: --resume <that id>, never a new --session-id.
  const r = s.cli(["restart", "Genie", "--force", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().mode, "resume");
  const resumed = s.calls().filter((c) => c[0] === "run")[1];
  assert.deepEqual(plain(agentWords(resumed)), ["claude", "--permission-mode", "auto", "--resume", first.session]);
  assert.equal(resumed.includes("--session-id"), false);
  assert.equal(r.out.includes(first.session), false, "--json shows no session id");
  assert.equal(r.json().session, "***");
  const second = seatRows(s)[1];
  assert.deepEqual([second.terminal, second.session], ["t101", first.session]);
  // The old launch ended only once its kill succeeded: its end row, keyed by core, terminal, created_ms.
  assert.deepEqual(rowsOf_(s, "end").map((x) =>
    [x.kind, x.terminal, x.core, x.created_ms, x.reason, x.hc_reason]),
    [["seat", "t100", "fakecore0000", first.created_ms, "replaced", "killed"]]);
  // --fresh: a new id, not the old one.
  const f = s.cli(["restart", "Genie", "--fresh", "--force", "--json"]);
  assert.equal(f.code, 0, f.err);
  const third = seatRows(s)[2];
  assert.match(third.session, SID_SHAPE);
  assert.notEqual(third.session, first.session);
  const freshRun = s.calls().filter((c) => c[0] === "run")[2];
  assert.deepEqual(plain(agentWords(freshRun)).slice(-2), ["--session-id", third.session]);
  assert.equal(label("t102"), third.session);
  assert.equal(f.out.includes(third.session), false);
  assert.deepEqual(f.json().argv.slice(-2), ["--session-id", "***"]);
  assert.deepEqual(rowsOf_(s, "end").map((x) => x.terminal), ["t100", "t101"]);
});

test("RFC 0021: a restart whose kill of the old pane fails writes no end row", (t) => {
  const s = restartScene(t);
  const st = s.hcState();
  st.failKill = "t5";
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["restart", "Genie"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /t5 wasn't ended/);
  assert.deepEqual(rowsOf_(s, "end"), []);
  // The new seat row names the resumed session; the old pane's own id goes nowhere else.
  assert.deepEqual(seatRows(s).map((x) => [x.terminal, x.session]), [["t100", SID]]);
});

test("RFC 0021: a command that picks its own session gets no --session-id", (t) => {
  const s = scene(t);
  s.seed(team());
  const own = "11111111-2222-4333-8444-555555555555";
  writeFileSync(join(s.app, "programs.json"), `${JSON.stringify({ programs: { claude: { run: [join(s.root, "bin", "claude"), "--session-id", own] } } })}\n`);
  assert.equal(s.cli(["start", "Genie"]).code, 0);
  const run = runCall(s.calls());
  assert.equal(run.filter((w) => w === "--session-id").length, 1, "the person's own, alone");
  assert.equal(run[run.indexOf("--session-id") + 1], own);
  assert.equal(run.some((w) => w.startsWith("agent.session=")), false);
  assert.equal(seatRows(s)[0].session, null, "no id Herdr didn't choose");
});

test("RFC 0021: attach writes a seat row with role, lead, squad, core and created_ms", (t) => {
  const pane = term("t7", { cwd: "/x", created: 4242 });
  const s = scene(t, { terminals: [pane] });
  s.seed(team());
  const st = s.hcState();
  st.terminals[0].cwd = s.project;
  st.terminals[0].foreground.cwd = s.project;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const login = loginFixture(t, join(s.root, "acp", "cli-homes"), "claude");
  const args = ["attach", "Captain", "t7"];
  const r = s.cli(args, { env: login.env });
  assert.equal(r.code, 0, r.err);
  const row = seatRows(s)[0];
  assert.deepEqual([row.terminal, row.core, row.created_ms, row.role, row.lead, row.squad], ["t7", "fakecore0000", 4242, "captain", ID.main, ID.cap]);
  assert.deepEqual([row.generation, row.sequence], [null, null]);
  const again = s.cli(args, { env: login.env });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(seatRows(s), [row], "attaching the same pane again leaves its row alone");
});

test("#1418: attach records the trimmed native template or the pane's template label", (t) => {
  const s = scene(t);
  s.seed(team());
  const terminals = [
    { ...term("t7", { cwd: s.project }), template: " native ", labels: { "worker.template": "older" } },
    { ...term("t8", { cwd: s.project }), template: " ", labels: { "worker.template": " carried " } },
  ];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), terminals }));
  for (const [bot, address] of [["Captain", "t7"], ["Dev", "t8"]]) {
    const r = s.cli(["attach", bot, address]);
    assert.equal(r.code, 0, r.err);
  }
  assert.deepEqual(seatRows(s).map((row) => [row.terminal, row.botId, row.template]), [["t7", ID.cap, "native"], ["t8", ID.dev, "carried"]]);
  assert.equal(s.calls().some((c) => c[0] === "templates"), false);
});

test("#1418: a plain start has no template label and writes a null seat template", (t) => {
  const s = scene(t);
  s.seed(team());
  const r = s.cli(["start", "Genie", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(agentWords(runCall(s.calls()))[0], "claude");
  assert.equal(s.hcState().terminals.find((p) => p.address === "t100").labels["worker.template"], undefined);
  assert.deepEqual(seatRows(s).map((row) => [row.terminal, row.botId, row.template]), [["t100", ID.main, null]]);
});

test("RFC 0021: restart --tree ends the replaced launches, keeps a worker's frozen squad, tags the seat", (t) => {
  const { s } = treeScene(t);
  // The worker's row froze its squad at launch; the registry has changed since (Genie heads none).
  const rows = ledgerOf(s).map((x) => (x.terminal === "t7" ? { ...x, squad: ID.cap, core: "fakecore0000", created_ms: 1 } : x));
  writeFileSync(ledgerPath(s.app), rows.map((x) => `${JSON.stringify(x)}\n`).join(""));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  const worker = ledgerOf(s).find((x) => x.event === "start" && x.terminal === "t101");
  assert.deepEqual([worker.kind, worker.squad, worker.lead, worker.role, worker.core, worker.created_ms],
    ["worker", ID.cap, ID.main, "dev", "fakecore0000", createdOf(s, "t101")], "copied, not recomputed");
  const seat = seatRows(s).find((x) => x.terminal === "t100");
  assert.deepEqual([seat.role, seat.lead, seat.squad, seat.session], ["main", null, null, SID]);
  // The bot's old pane and the logged worker ended: end rows; the template helper has no row to end.
  assert.deepEqual(rowsOf_(s, "end").map((x) => [x.kind, x.terminal, x.created_ms, x.reason]).sort(),
    [["seat", "t5", 1, "replaced"], ["worker", "t7", 1, "replaced"]]);
  assert.equal(r.out.includes(SID2), false, "a helper's session isn't printed");
});

/** A scene whose app home is inside the project (a project app home, `.herdr/app-home`). */
function projectHomeScene(t, { ignore = null } = {}) {
  const s = scene(t);
  s.seed(team());
  if (ignore !== null) { writeFileSync(join(s.project, ".gitignore"), ignore); git(s.project, "add", ".gitignore"); git(s.project, "commit", "-qm", "ignore"); }
  const app = join(s.project, ".herdr/app-home");
  mkdirSync(join(app, "mods/am-sidebar"), { recursive: true });
  writeFileSync(join(app, "mods/am-sidebar/briefing.mjs"), "// stand-in\n");
  return { s, app, exclude: join(s.project, ".git/info/exclude") };
}

test("RFC 0021: a project app home git doesn't ignore goes in the clone's exclude file once, with one warning", (t) => {
  const { s, app, exclude } = projectHomeScene(t);
  const before = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  const r = s.cli(["start", "Genie"], { env: { HERDR_APP_HOME: app } });
  assert.equal(r.code, 0, r.err);
  const lines = readFileSync(exclude, "utf8").split("\n");
  assert.equal(lines.filter((l) => l === "/.herdr/app-home/").length, 1);
  assert.equal(r.err.split("\n").filter((l) => l.includes("didn't ignore it")).length, 1, r.err);
  assert.equal(git(s.project, "check-ignore", "-q", "--no-index", ".herdr/app-home/automagik-herdr/workers.jsonl"), "");
  assert.equal(readFileSync(exclude, "utf8").startsWith(before), true, "only added to");
  // The next run: ignored now, nothing added, nothing said.
  const again = s.cli(["start", "Captain"], { env: { HERDR_APP_HOME: app } });
  assert.equal(again.code, 0, again.err);
  assert.equal(readFileSync(exclude, "utf8").split("\n").filter((l) => l === "/.herdr/app-home/").length, 1);
  assert.equal(again.err.includes("ignore"), false, again.err);
  assert.equal(git(s.project, "status", "--porcelain", "--", ".gitignore"), "", "no tracked file touched");
});

test("RFC 0021: a project app home already ignored adds nothing to the exclude file", (t) => {
  const { s, app, exclude } = projectHomeScene(t, { ignore: ".herdr/app-home/\n" });
  const r = s.cli(["start", "Genie"], { env: { HERDR_APP_HOME: app } });
  assert.equal(r.code, 0, r.err);
  // (The briefing hook adds its own settings.local.json line there, as always; nothing for the app home.)
  assert.equal((existsSync(exclude) ? readFileSync(exclude, "utf8") : "").includes(".herdr/app-home"), false);
  assert.equal(r.err.includes("ignore"), false, r.err);
});

// ---- RFC 0021 delivery 3, review round: the Fixer's and the Herdr Captain's items ----
test("RFC 0021: a ledger git tracks under a project app home is detected and said, with what to do", (t) => {
  const { s, app, exclude } = projectHomeScene(t);
  mkdirSync(join(app, "automagik-herdr"), { recursive: true });
  writeFileSync(join(app, "automagik-herdr/workers.jsonl"), "");
  git(s.project, "add", "-f", ".herdr/app-home/automagik-herdr/workers.jsonl");
  git(s.project, "commit", "-qm", "a ledger committed by mistake");
  const r = s.cli(["start", "Genie"], { env: { HERDR_APP_HOME: app } });
  assert.equal(r.code, 0, r.err);
  const said = r.err.split("\n").filter((l) => l.includes("is tracked by git"));
  assert.equal(said.length, 1, r.err);
  assert.match(said[0], /\.herdr\/app-home\/automagik-herdr\/workers\.jsonl is tracked by git in .*: an exclude can't untrack a file, so it stays in git until you run git rm --cached \.herdr\/app-home\/automagik-herdr\/workers\.jsonl there and commit that/);
  // The line goes in anyway, once, so the file stays out once untracked.
  assert.equal(readFileSync(exclude, "utf8").split("\n").filter((l) => l === "/.herdr/app-home/").length, 1);
  assert.equal(git(s.project, "ls-files", ".herdr/app-home/automagik-herdr/workers.jsonl").trim(), ".herdr/app-home/automagik-herdr/workers.jsonl",
    "the CLI untracks nothing itself");
});

test("RFC 0021: an app home at a work tree's root excludes only its ledger folder, never the whole tree", (t) => {
  const s = scene(t);
  s.seed(team());
  mkdirSync(join(s.project, "mods/am-sidebar"), { recursive: true });
  writeFileSync(join(s.project, "mods/am-sidebar/briefing.mjs"), "// stand-in\n");
  const r = s.cli(["start", "Genie"], { env: { HERDR_APP_HOME: s.project } });
  assert.equal(r.code, 0, r.err);
  const lines = readFileSync(join(s.project, ".git/info/exclude"), "utf8").split("\n");
  assert.equal(lines.includes("/*"), false);
  assert.equal(lines.filter((l) => l === "/automagik-herdr/").length, 1);
  assert.equal(git(s.project, "check-ignore", "-q", "automagik-herdr/workers.jsonl"), "");
});

test("RFC 0021: one end row per launch: restart --tree and the worktree sweep both see the helper end", (t) => {
  const { s } = treeScene(t);
  // t7's worker made its worktree and its row has the launch key, so the sweep looks at it too.
  const rows = ledgerOf(s).map((x) => (x.terminal === "t7" ? { ...x, created: true, core: "fakecore0000", created_ms: 1 } : x));
  writeFileSync(ledgerPath(s.app), rows.map((x) => `${JSON.stringify(x)}\n`).join(""));
  assert.equal(s.cli(["restart", "Genie", "--tree"]).code, 0);
  // Its replacement ends too; both finished long enough ago for the sweep to look.
  const st = s.hcState();
  for (const x of st.terminals) if (["t7", "t101"].includes(x.address)) Object.assign(x, { state: "finished", finished_ms: Date.now() - 20 * 60_000 });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  for (let i = 0; i < 2; i += 1) assert.equal(s.cli(["reap"]).code, 0);
  const ends = (terminal) => ledgerOf(s).filter((x) => x.event === "end" && x.terminal === terminal).map((x) => x.reason);
  assert.deepEqual(ends("t7"), ["replaced"], "the sweep adds none for a launch --tree ended");
  assert.deepEqual(ends("t101"), ["finished"], "the replacement's own, once, though the sweep ran twice");
  assert.deepEqual(ends("t5"), ["replaced"]);
});

test("reap #899: a finished launch's end row and its branch's pr rows reach workers.jsonl, with no worktree left to remove", (t) => {
  const ended = Date.now() - 20 * 60_000;
  const s = scene(t, { terminals: [{ ...term("t7", { state: "finished", created: 5 }), finished_ms: ended, reason: "exited", exit_code: 2, signal: null }] });
  // A stand-in gh: what it was asked, and gh.json as its answer. The real one is never run.
  const ghLog = join(s.root, "gh.log"), ghJson = join(s.root, "gh.json");
  exe(join(s.root, "bin", "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${ghLog}"\ncat "${ghJson}"\n`);
  const pr = (state, extra = {}) => [{ number: 12, state, createdAt: "2026-02-03T05:00:00Z", mergedAt: null, closedAt: null, baseRefName: "main",
    title: "TITLE-MARK", author: { login: "AUTHOR-MARK" }, url: "https://example.invalid/URL-MARK", headRefOid: "SHA-MARK", ...extra }];
  writeFileSync(ghJson, JSON.stringify(pr("OPEN")));
  // The worker's branch: one commit on top of where its worktree started. The worktree itself is gone already.
  const base = git(s.project, "rev-parse", "HEAD").trim();
  git(s.project, "branch", "-q", "fix/213");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", "-m", "work", "-p", base, `${base}^{tree}`],
    { cwd: s.project, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: "2026-02-03T04:05:06Z", GIT_COMMITTER_DATE: "2026-02-03T04:05:06Z" } })
    .trim().split("\n").forEach((sha) => git(s.project, "update-ref", "refs/heads/fix/213", sha));
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  const start = { event: "start", kind: "worker", terminal: "t7", pid: 1, botId: ID.main, task: "gh-213", branch: "fix/213", project: s.project, lead: ID.main,
    worktree: join(s.root, "wt-gone"), base, created: true, core: "fakecore0000", created_ms: 5, at: new Date(Date.now() - 2 * 3600_000).toISOString() };
  writeFileSync(ledgerPath(s.app), `${JSON.stringify(start)}\n`, { mode: 0o600 });
  const first = s.cli(["reap"]);
  assert.equal(first.code, 0, first.err);
  assert.equal(first.out.trim(), `gone ${start.worktree}: its repository no longer lists it`,
    "a checkout the repository forgot is gone, never kept forever (#1143)");
  const open = { event: "pr", project: s.project, branch: "fix/213", task: "gh-213", pr: 12, state: "open", first_commit_at: "2026-02-03T04:05:06.000Z",
    opened_at: "2026-02-03T05:00:00.000Z", merged_at: null, closed_at: null, core: "fakecore0000" };
  const at = (rows) => rows.map(({ at: _at, ...row }) => row);
  assert.deepEqual(ledgerOf(s).slice(1).map(({ at: when, ...row }) => (row.event === "end" ? { ...row, at: when } : row)), [
    { event: "end", kind: "worker", terminal: "t7", core: "fakecore0000", created_ms: 5, reason: "finished", hc_reason: "exited", exit_code: 2, at: new Date(ended).toISOString() },
    open,
  ]);
  // The pull request merges: one more row, and then it is asked for no more.
  writeFileSync(ghJson, JSON.stringify(pr("MERGED", { mergedAt: "2026-02-04T00:00:00Z", closedAt: "2026-02-04T00:00:00Z" })));
  for (let i = 0; i < 3; i += 1) assert.equal(s.cli(["reap"]).code, 0);
  assert.deepEqual(at(ledgerOf(s).filter((x) => x.event === "pr")), [open,
    { ...open, state: "merged", merged_at: "2026-02-04T00:00:00.000Z", closed_at: "2026-02-04T00:00:00.000Z" }]);
  assert.equal(ledgerOf(s).filter((x) => x.event === "end").length, 1);
  assert.deepEqual(readFileSync(ghLog, "utf8").trim().split("\n"),
    Array(2).fill("pr list --head fix/213 --state all --json number,state,createdAt,mergedAt,closedAt,baseRefName --limit 20"));
  const text = readFileSync(ledgerPath(s.app), "utf8");
  assert.doesNotMatch(text, /MARK/, "no title, author, address or commit of the pull request");
  assert.equal(statSync(ledgerPath(s.app)).mode & 0o777, 0o600);
  // Every row is one usagemeter's reader takes (ledger.rs parse_pr): its keys, and no other.
  for (const row of ledgerOf(s).filter((x) => x.event === "pr")) {
    assert.deepEqual(Object.keys(row), ["event", "project", "branch", "task", "pr", "state", "first_commit_at", "opened_at", "merged_at", "closed_at", "core", "at"]);
  }
});

/** Every session id the scene's ledger and hc labels hold. */
const heldSessions = (s) => new Set([...ledgerOf(s).map((x) => x.session),
  ...s.hcState().terminals.flatMap((x) => [x.labels?.["agent.session"], x.labels?.["revive.session"]])].filter((x) => typeof x === "string" && x.length >= 6));

/** Asserts no output `r` (stdout and stderr) holds any of `ids`. */
const noIdIn = (ids, r, what) => { for (const id of ids) assert.equal(`${r.out}${r.err}`.includes(id), false, `${what} printed a session id: ${r.out}${r.err}`); };

test("RFC 0021: no session id in any output: start, restart (resume, --fresh, --tree, a by-hand line, a refusal), history, worker", (t) => {
  // start and restart, --json and text.
  const s = scene(t);
  s.seed(team());
  const outs = [];
  outs.push(["start --json", s.cli(["start", "Genie", "--json"])]);
  outs.push(["restart --json", s.cli(["restart", "Genie", "--force", "--json"])]);
  outs.push(["restart", s.cli(["restart", "Genie", "--force"])]);
  outs.push(["restart --fresh", s.cli(["restart", "Genie", "--fresh", "--force"])]);
  outs.push(["history --json", s.cli(["history", "Genie", "--json"])]);
  outs.push(["history", s.cli(["history", "Genie"])]);
  for (const [what, r] of outs) { assert.equal(r.code, 0, `${what}: ${r.err}`); noIdIn(heldSessions(s), r, what); }
  assert.ok(heldSessions(s).size >= 2, "the sweep had ids to look for");
  // --tree, text and --json, a helper resumed by its revive.session id.
  const tree = treeScene(t).s;
  const tj = tree.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(tj.code, 0, tj.err);
  noIdIn(heldSessions(tree), tj, "restart --tree --json");
  const tt = treeScene(t).s;
  const tx = tt.cli(["restart", "Genie", "--tree"]);
  noIdIn(heldSessions(tt), tx, "restart --tree");
  // A helper that can't run again: its by-hand line, --json and text.
  for (const json of [true, false]) {
    const hs = treeScene(t).s;
    const st = hs.hcState();
    st.failRun = ["rev-1"];
    writeFileSync(join(hs.root, "hc.json"), JSON.stringify(st));
    const r = hs.cli(["restart", "Genie", "--tree", ...(json ? ["--json"] : [])]);
    if (json) assert.ok(r.json().helpers.some((h) => h.by_hand), r.out);
    assert.match(r.err, /to run it again by hand/);
    assert.match(r.err, /put the id where \*\*\* stands/);
    noIdIn(heldSessions(hs), r, `a by-hand line${json ? " (--json)" : ""}`);
  }
  // A refusal naming two runs on one session.
  const twice = treeScene(t).s;
  const ts = twice.hcState();
  ts.terminals.find((x) => x.address === "t8").labels["revive.session"] = SID;
  writeFileSync(join(twice.root, "hc.json"), JSON.stringify(ts));
  const refused = twice.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /would all resume one session \(\*\*\*\)/);
  noIdIn(heldSessions(twice), refused, "the one-session refusal");
});

test("RFC 0021: an anchored ignore that already covers the ledger adds nothing to the exclude file and says nothing", (t) => {
  for (const ignore of ["/.herdr/app-home/automagik-herdr/workers.jsonl\n", "/.herdr/app-home/\n"]) {
    const { s, app, exclude } = projectHomeScene(t, { ignore });
    const r = s.cli(["start", "Genie"], { env: { HERDR_APP_HOME: app } });
    assert.equal(r.code, 0, r.err);
    assert.equal((existsSync(exclude) ? readFileSync(exclude, "utf8") : "").includes(".herdr/app-home"), false, ignore);
    assert.equal(/ignore|tracked by git/.test(r.err), false, r.err);
  }
});

test("RFC 0021: no session id in the codex provider-gone note, on stderr or in --json", (t) => {
  for (const json of [true, false]) {
    const s = captainScene(t, { agent: "codex", over: { foreground: { argv: ["codex", "resume", SID], cwd: "/p" }, argv: ["codex", "resume", SID],
      labels: { bot: ID.cap, "agent.session": SID } } });
    const st = s.hcState();
    writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...st, runQueue: [{ runAs: "exit", screen: CODEX_SCREEN }] }));
    const r = s.cli(["restart", "Captain", ...(json ? ["--json"] : [])]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /codex can't resume its thread \(\*\*\*\)/);
    noIdIn(new Set([SID]), r, `the provider-gone note${json ? " (--json)" : ""}`);
  }
});

test("cross-project lead (#850): create, edit, ls, show, brief and dsh-tui doctor support reciprocal --lead-project and --cross-member", (t) => {
  const s = scene(t);
  s.seed(team());

  // Create a second git project (spoke) under s.root.
  const spoke = join(s.root, "spoke");
  mkdirSync(spoke);
  git(spoke, "init", "-q");
  git(spoke, "commit", "-q", "--allow-empty", "-m", "start");

  // Create SpokeMain in spoke reporting to Genie in s.project via --lead and --lead-project.
  // Before Genie reciprocates with --cross-member, the CLI warns that the link is one-sided.
  const createdMain = s.cli([
    "create",
    "--project", spoke,
    "--kind", "main",
    "--name", "SpokeMain",
    "--agent", "claude",
    "--omni",
    "--lead", "Genie",
    "--lead-project", s.project,
    "--json",
  ]);
  assert.equal(createdMain.code, 0, createdMain.err);
  assert.match(createdMain.err, /is one-sided/);
  const spokeMainId = createdMain.json().id;
  assert.equal(createdMain.json().bot.lead, ID.main);
  assert.equal(createdMain.json().bot.leadProject, s.project);

  // Create SpokeMember in spoke reporting to Captain in s.project.
  const createdMem = s.cli([
    "create",
    "--project", spoke,
    "--name", "SpokeMember",
    "--agent", "claude",
    "--omni",
    "--lead", "Captain",
    "--lead-project", s.project,
    "--json",
  ]);
  assert.equal(createdMem.code, 0, createdMem.err);
  assert.match(createdMem.err, /is one-sided/);
  assert.equal(createdMem.json().bot.lead, ID.cap);
  assert.equal(createdMem.json().bot.leadProject, s.project);

  // While one-sided, dsh-tui doctor flags the lead checks as not ok (is one-sided).
  const docOneSided = s.cli(["dsh-tui", "doctor", "--project", spoke, "--json"]);
  const oneSidedChecks = docOneSided.json().checks.filter((c) => c.check.startsWith("lead:"));
  assert.equal(oneSidedChecks.length, 2);
  assert.equal(oneSidedChecks.every((c) => !c.ok && /is one-sided/.test(c.detail)), true);

  // Reciprocate from s.project on Genie and Captain via --cross-member <bot>@<dir>.
  const recGenie = s.cli(["edit", "Genie", "--project", s.project, "--cross-member", `SpokeMain@${spoke}`, "--json"]);
  assert.equal(recGenie.code, 0, recGenie.err);
  assert.equal(recGenie.err, "");
  assert.deepEqual(recGenie.json().bot.crossMembers, [{ id: spokeMainId, project: spoke }]);

  const recCap = s.cli(["edit", "Captain", "--project", s.project, "--cross-member", `SpokeMember@${spoke}`, "--json"]);
  assert.equal(recCap.code, 0, recCap.err);
  assert.equal(recCap.err, "");

  // Refusals: missing folder, folder with no .herdr/bots.json, missing bot, planned lead, or cross-project cycle.
  const missingDir = s.cli(["edit", "SpokeMember", "--project", spoke, "--lead", "Genie", "--lead-project", join(s.root, "nope")]);
  assert.equal(missingDir.code, 2);
  assert.match(missingDir.err, /is not a folder/);

  const noBotsDir = join(s.root, "empty-proj");
  mkdirSync(noBotsDir);
  const noBots = s.cli(["edit", "SpokeMember", "--project", spoke, "--lead", "Genie", "--lead-project", noBotsDir]);
  assert.equal(noBots.code, 1);
  assert.match(noBots.err, /No \.herdr\/bots\.json in/);

  const noSuchBot = s.cli(["edit", "SpokeMember", "--project", spoke, "--lead", "Nobody", "--lead-project", s.project]);
  assert.equal(noSuchBot.code, 1);
  assert.match(noSuchBot.err, /no bot "Nobody"/i);

  const plannedLead = s.cli(["edit", "SpokeMember", "--project", spoke, "--lead", "Studio", "--lead-project", s.project]);
  assert.equal(plannedLead.code, 1);
  assert.match(plannedLead.err, /planned/);

  // Cross-project cycle refusal: editing Captain in s.project to report to SpokeMember in spoke.
  const cycle = s.cli(["edit", "Captain", "--project", s.project, "--lead", "SpokeMember", "--lead-project", spoke]);
  assert.equal(cycle.code, 1);
  assert.match(cycle.err, /reports to Captain, so it can't be its lead/);

  // ls, show, brief, and dsh-tui doctor in spoke and s.project once reciprocal.
  const lsOut = s.cli(["ls", "--project", spoke]);
  assert.equal(lsOut.code, 0, lsOut.err);
  assert.match(lsOut.out, new RegExp(`main → Genie \\(${s.project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
  assert.match(lsOut.out, new RegExp(`→ Captain \\(${s.project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));

  const showJson = s.cli(["show", "SpokeMain", "--project", spoke, "--json"]);
  assert.equal(showJson.code, 0, showJson.err);
  assert.equal(showJson.json().lead, ID.main);
  assert.equal(showJson.json().leadName, "Genie");
  assert.equal(showJson.json().leadProject, s.project);
  const showText = s.cli(["show", "SpokeMain", "--project", spoke]);
  assert.equal(showText.code, 0, showText.err);
  assert.match(showText.out, new RegExp(`lead\\s+Genie \\(${ID.main}\\) in ${s.project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  const showGenie = s.cli(["show", "Genie", "--project", s.project]);
  assert.equal(showGenie.code, 0, showGenie.err);
  assert.match(showGenie.out, /cross members\s+SpokeMain/);

  const briefSpoke = s.cli(["brief", "SpokeMain", "--project", spoke]);
  assert.equal(briefSpoke.code, 0, briefSpoke.err);
  assert.match(briefSpoke.out, /Your lead: Genie \(bot b-aaaaaaaaaa\)/);

  const briefHub = s.cli(["brief", "Genie", "--project", s.project]);
  assert.equal(briefHub.code, 0, briefHub.err);
  assert.match(briefHub.out, new RegExp(`SpokeMain \\(bot ${spokeMainId}`));

  const doc = s.cli(["dsh-tui", "doctor", "--project", spoke, "--json"]);
  const docChecks = doc.json().checks.filter((c) => c.check.startsWith("lead:"));
  assert.equal(docChecks.length, 2);
  assert.equal(docChecks.every((c) => c.ok), true);

  // Clearing with --no-lead-project, --lead-project="", and --no-cross-members.
  const clearMain = s.cli(["edit", "SpokeMain", "--project", spoke, "--no-lead-project", "--json"]);
  assert.equal(clearMain.code, 0, clearMain.err);
  assert.equal(clearMain.json().bot.lead, undefined);
  assert.equal(clearMain.json().bot.leadProject, undefined);

  const clearMem = s.cli(["edit", "SpokeMember", "--project", spoke, "--lead-project=", "--json"]);
  assert.equal(clearMem.code, 0, clearMem.err);
  assert.equal(clearMem.json().bot.lead, undefined);
  assert.equal(clearMem.json().bot.leadProject, undefined);

  const clearGenieCm = s.cli(["edit", "Genie", "--project", s.project, "--no-cross-members", "--json"]);
  assert.equal(clearGenieCm.code, 0, clearGenieCm.err);
  assert.equal(clearGenieCm.json().bot.crossMembers, undefined);
});

test("#858: scratch helpers isolate TMPDIR inside a project with .git and .herdr/bots.json, warn once, and fail loudly on an unisolated folder", (t) => {
  const box = scratchRoot(t, "hb-858-");
  const outer = join(box, "outer");
  const nestedTmp = join(outer, ".tmp");
  mkdirSync(join(outer, ".herdr"), { recursive: true });
  mkdirSync(nestedTmp, { recursive: true });
  git(outer, "init", "-q");
  git(outer, "commit", "-q", "--allow-empty", "-m", "init");
  const outerBotsPath = join(outer, ".herdr/bots.json");
  const outerBefore = `${JSON.stringify({ version: 1, categories: [], bots: [bot(ID.main, "main", { name: "Outer" })] }, null, 2)}\n`;
  writeFileSync(outerBotsPath, outerBefore);

  const herdrOnly = join(box, "herdr-only");
  mkdirSync(join(herdrOnly, ".herdr"), { recursive: true });
  mkdirSync(join(herdrOnly, "tmp"), { recursive: true });
  writeFileSync(join(herdrOnly, ".herdr/bots.json"), outerBefore);

  const linkToNested = join(box, "linked-tmp");
  symlinkSync(nestedTmp, linkToNested);

  for (const [unsafeTmp, expectedOuter] of [[nestedTmp, outer], [join(herdrOnly, "tmp"), herdrOnly], [linkToNested, outer]]) {
    const lines = [];
    const line = warnTmpdir(unsafeTmp, { once: false, write: (s) => lines.push(s) });
    assert.equal(lines.length, 1);
    assert.equal(line.trim().split("\n").length, 1, "one-line warning");
    assert.match(line, new RegExp(`TMPDIR .*inside project/git folder ${expectedOuter}`));
    assert.match(line, /set TMPDIR to a folder outside every project folder \(for example TMPDIR=\/tmp\)/);
  }

  const prevTmp = process.env.TMPDIR;
  try {
    process.env.TMPDIR = nestedTmp;
    const s = scene(t);
    assert.equal(s.project.startsWith(nestedTmp), true, "scratch project lives under nested TMPDIR");
    const created = s.cli(["create", "--name", "Solo", "--agent", "claude", "--json"]);
    assert.equal(created.code, 0, created.err);
    assert.equal(created.json().project, s.project);
    const edited = s.cli(["edit", "Solo", "--role", "Inner role", "--json"]);
    assert.equal(edited.code, 0, edited.err);
    assert.equal(s.bots().bots[0].role, "Inner role");

    const sPlain = scene(t, { isGit: false });
    assert.equal(sPlain.project.startsWith(nestedTmp), true);
    const createdPlain = sPlain.cli(["create", "--name", "PlainSolo", "--agent", "claude", "--json"]);
    assert.equal(createdPlain.code, 0, createdPlain.err);
    assert.equal(createdPlain.json().project, sPlain.project);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }

  const missedGit = join(nestedTmp, "missed-git");
  mkdirSync(missedGit, { recursive: true });
  assert.throws(
    () => assertScratchProject(missedGit, { ceiling: box, env: {} }),
    new RegExp(`^Error: Scratch project ${missedGit} resolved to outer project ${outer} instead of itself \\(#858\\)\\.$`),
  );

  const missedHerdr = join(herdrOnly, "tmp", "missed-herdr");
  mkdirSync(missedHerdr, { recursive: true });
  assert.throws(
    () => assertScratchProject(missedHerdr, { ceiling: join(herdrOnly, "tmp"), env: {} }),
    new RegExp(`^Error: Scratch project ${missedHerdr} resolved to outer project ${herdrOnly} instead of itself \\(#858\\)\\.$`),
  );

  assert.equal(readFileSync(outerBotsPath, "utf8"), outerBefore, "outer .herdr/bots.json is byte-identical");
  assert.equal(readFileSync(join(herdrOnly, ".herdr/bots.json"), "utf8"), outerBefore, "herdr-only .herdr/bots.json is byte-identical");
});

test("#858: non-git scratch folder stops at the scene ceiling and create --project reports a resolved parent project", (t) => {
  const s = scene(t);
  git(s.root, "init", "-q");
  const rootBotsPath = join(s.root, ".herdr/bots.json");
  const rootBefore = `${JSON.stringify({ version: 1, categories: [], bots: [bot(ID.main, "main", { name: "Outer" })] }, null, 2)}\n`;
  mkdirSync(join(s.root, ".herdr"), { recursive: true });
  writeFileSync(rootBotsPath, rootBefore);

  const plain = join(s.root, "plain");
  mkdirSync(plain);
  const solo = s.cli(["create", "--name", "Solo", "--agent", "claude", "--project", plain, "--json"]);
  assert.equal(solo.code, 0, solo.err);
  assert.equal(solo.json().project, plain);
  assert.equal(solo.err, "", "exact non-git --project emits no resolved-parent note");
  assert.equal(readFileSync(rootBotsPath, "utf8"), rootBefore, "outer root bots.json untouched");
  assert.ok(existsSync(join(plain, ".herdr/bots.json")));

  const sub = join(s.project, "sub");
  mkdirSync(sub);
  const resolved = s.cli(["create", "--name", "Genie", "--agent", "claude", "--project", sub, "--json"]);
  assert.equal(resolved.code, 0, resolved.err);
  assert.equal(resolved.json().project, s.project);
  assert.match(resolved.err, new RegExp(`saved in ${s.botsPath} \\(project ${s.project}, resolved from --project ${sub}\\)\\.`));

  const plainMode = s.cli(["create", "--name", "Member", "--agent", "claude", "--project", sub]);
  assert.equal(plainMode.code, 0, plainMode.err);
  assert.match(plainMode.out.trim(), /^b-[a-z2-7]{10}$/);
  assert.match(plainMode.err, new RegExp(`saved in ${s.botsPath} \\(project ${s.project}, resolved from --project ${sub}\\)\\.`));
});

test("#805 queued watchers stop on cancellation, replacement or a vanished/reused target", async (t) => {
  for (const change of ["cancel", "replace", "finished", "gone", "reused"]) {
    const s = restartScene(t, { status: "working" });
    assert.equal(s.cli(["restart", "Genie", "--json"]).code, 0);
    const file = join(s.app, "automagik-herdr/queued-restarts.json");
    const entry = JSON.parse(readFileSync(file))[0];
    if (["cancel", "replace"].includes(change)) {
      const running = s.cliAsync(["restart", ID.main, "--run-queued", entry.id]);
      // Wait for evidence that this watcher is polling before changing its queue.
      const until = Date.now() + 30_000;
      while (at(s.calls(), "wait", "t5") < 0 && Date.now() < until) await new Promise((done) => setTimeout(done, 20));
      assert.ok(at(s.calls(), "wait", "t5") >= 0);
      const r = s.cli(change === "cancel" ? ["restart", "--cancel", "Genie"] : ["restart", "Genie"]);
      assert.equal(r.code, 0, r.err);
      const result = await running;
      assert.equal(result.code, 0, result.err);
      assert.equal(at(s.calls(), "kill", "t5"), -1);
      assert.equal(JSON.parse(readFileSync(file)).length, change === "replace" ? 1 : 0);
    } else {
      const state = s.hcState();
      if (change === "gone") state.terminals = state.terminals.filter((p) => p.address !== "t5");
      else if (change === "finished") state.terminals[0].state = "finished";
      else state.terminals[0].created_ms += 1;
      writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
      if (change === "finished") assert.deepEqual(s.cli(["restart", "--queued", "--json"]).json(), { queued: [] });
      const r = s.cli(["restart", ID.main, "--run-queued", entry.id]);
      assert.equal(r.code, 0, r.err);
      assert.equal(at(s.calls(), "kill", "t5"), -1);
      assert.deepEqual(JSON.parse(readFileSync(file)), []);
    }
  }
});

test("#805 a busy parent's doomed helpers still refuse before queueing", (t) => {
  const worker = { ...term("t7", { parent: "t5" }), die_with_parent: true };
  const s = restartScene(t, { status: "working", extra: [worker] });
  const r = s.cli(["restart", "Genie", "--json"]);
  assert.equal(r.code, 1);
  assert.equal(r.json().refused, "helpers");
  assert.equal(runCall(s.calls()), undefined);
});

/** A Codex profile file beside that config, which `-p <name>` layers on it: the file's path. */
function codexProfile(s, name, text) {
  const path = join(s.home, `.codex/${name}.config.toml`);
  writeFileSync(path, text);
  return path;
}

const codexSeatWords = (run) => codexWords(agentWords(run));

test("#1411: create stores a Codex bot's effort and tier; start and restart pass them; show reports each with its source", (t) => {
  const s = scene(t);
  const config = codexHome(s);
  const made = s.cli(["create", "--name", "Genie", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "high", "--tier", "fast", "--json"]);
  assert.equal(made.code, 0, made.err);
  assert.deepEqual([s.bots().bots[0].effort, s.bots().bots[0].tier], ["high", "fast"], "stored on the bot's record");
  const shown = s.cli(["show", "Genie", "--json"]).json();
  assert.deepEqual([shown.effort, shown.effortSource, shown.tier, shown.tierSource, shown.pinnedEffort, shown.pinnedTier],
    ["high", "roster", "fast", "roster", "high", "fast"]);
  assert.match(s.cli(["show", "Genie"]).out, /effort {7}high \(roster\)/);
  // Start: the record's words come after the agent's own, and the global Codex config is never written.
  const started = s.cli(["start", "Genie", "--json"]);
  assert.equal(started.code, 0, started.err);
  assert.deepEqual(codexSeatWords(runCall(s.calls())).slice(-6),
    ["--model", "gpt-6.1-sol", "-c", "model_reasoning_effort=high", "-c", "service_tier=priority"]);
  assert.equal(existsSync(config), false, "no global config file was made");
  // A live pane: show reports what it really runs, detected on its command line.
  const live = s.cli(["show", "Genie", "--json"]).json();
  assert.deepEqual([live.effort, live.effortSource, live.tier, live.tierSource], ["high", "detected", "fast", "detected"]);
  // Restart keeps both, from the record.
  const restarted = s.cli(["restart", "Genie", "--force", "--json"]);
  assert.equal(restarted.code, 0, restarted.err);
  assert.deepEqual(codexSeatWords(s.calls().filter((c) => c[0] === "run").at(-1)).slice(-6),
    ["--model", "gpt-6.1-sol", "-c", "model_reasoning_effort=high", "-c", "service_tier=priority"]);
  assert.equal(existsSync(config), false);
});

test("#1411: two Codex bots on one host run different tiers; one that stores none inherits the host's config, which is never written", (t) => {
  const s = scene(t);
  const text = 'model = "gpt-6-astra"\nmodel_reasoning_effort = "low"\nservice_tier = "priority"\n';
  const config = codexHome(s, text);
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "high", "--tier", "standard", "--json"]).code, 0);
  assert.equal(s.cli(["create", "--name", "Captain", "--agent", "codex", "--model", "gpt-6.1-sol", "--json"]).code, 0);
  assert.equal(s.cli(["start", "Genie", "--json"]).code, 0);
  assert.equal(s.cli(["start", "Captain", "--json"]).code, 0);
  const [genie, captain] = s.calls().filter((c) => c[0] === "run").slice(0, 2).map(codexSeatWords);
  // The first bot's own Standard beats the host's Fast; the second adds nothing and gets the host's pair.
  assert.deepEqual(genie.slice(-6), ["--model", "gpt-6.1-sol", "-c", "model_reasoning_effort=high", "-c", "service_tier=default"]);
  assert.equal(captain.some((w) => w.startsWith("service_tier=")), false, "no tier stored: the host's config applies");
  assert.equal(captain.some((w) => w.startsWith("model_reasoning_effort=")), false);
  const shown = s.cli(["show", "Captain", "--json"]).json();
  assert.deepEqual([shown.effort, shown.effortSource, shown.tier, shown.tierSource, shown.pinnedEffort, shown.pinnedTier],
    ["low", "global", "fast", "global", null, null]);
  assert.equal(readFileSync(config, "utf8"), text, "the global Codex config is never written");
});

test("#1411: a Fast model changed to a standard one doesn't keep Fast; --tier with the model picks the new tier; empty clears", (t) => {
  const s = scene(t);
  codexHome(s);
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "high", "--tier", "fast", "--json"]).code, 0);
  // Sol -> Astra naming no tier: the stored Fast goes, and the new model runs on standard.
  const changed = s.cli(["edit", "Genie", "--model", "gpt-6-astra"]);
  assert.equal(changed.code, 0, changed.err);
  assert.match(changed.err, /service tier doesn't carry over to a new model; it runs standard unless --tier fast is passed with --model/);
  assert.deepEqual([s.bots().bots[0].model, s.bots().bots[0].tier, s.bots().bots[0].effort], ["gpt-6-astra", "standard", "high"]);
  // The launch says the default tier itself, rather than leaving it out for a host to fill in.
  assert.equal(s.cli(["start", "Genie", "--json"]).code, 0);
  assert.deepEqual(codexSeatWords(runCall(s.calls())).slice(-6),
    ["--model", "gpt-6-astra", "-c", "model_reasoning_effort=high", "-c", "service_tier=default"]);
  // Naming the tier with the model stores the new choice, and the next restart passes it.
  assert.equal(s.cli(["edit", "Genie", "--model", "gpt-6.1-terra", "--tier", "fast"]).code, 0);
  assert.deepEqual([s.bots().bots[0].model, s.bots().bots[0].tier], ["gpt-6.1-terra", "fast"]);
  assert.equal(s.cli(["restart", "Genie", "--force", "--json"]).code, 0);
  assert.deepEqual(codexSeatWords(s.calls().filter((c) => c[0] === "run").at(-1)).slice(-2), ["-c", "service_tier=priority"]);
  // An empty value clears one; a value this pack has no word for, or an effort off the shape, is a usage mistake.
  assert.equal(s.cli(["edit", "Genie", "--tier="]).code, 0);
  assert.equal(s.bots().bots[0].tier, undefined);
  assert.equal(s.cli(["edit", "Genie", "--tier", "flex"]).code, 2);
  const badEffort = s.cli(["edit", "Genie", "--effort", "banana"]);
  assert.equal(badEffort.code, 2);
  assert.match(badEffort.err, /--effort: reasoning effort "banana" isn't one of low, medium, high, xhigh, max, ultra\./);
  assert.equal(s.cli(["edit", "Genie", "--effort", "high value"]).code, 2, "an effort is one word");
  assert.equal(s.cli(["edit", "Genie", "--effort="]).code, 0);
  assert.equal(s.bots().bots[0].effort, undefined);
});

test("#1411: a model change to a Fast model with --tier fast keeps Fast on the launch", (t) => {
  const s = scene(t);
  codexHome(s);
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "high", "--tier", "fast", "--json"]).code, 0);
  // Sol -> Terra is a model change to another Fast-capable model, and the person keeps Fast in
  // the same call: the new model still runs Fast, never the default tier.
  const changed = s.cli(["edit", "Genie", "--model", "gpt-6.1-terra", "--tier", "fast"]);
  assert.equal(changed.code, 0, changed.err);
  assert.deepEqual([s.bots().bots[0].model, s.bots().bots[0].tier], ["gpt-6.1-terra", "fast"]);
  assert.equal(s.cli(["start", "Genie", "--json"]).code, 0);
  assert.deepEqual(codexSeatWords(runCall(s.calls())).slice(-4),
    ["-c", "model_reasoning_effort=high", "-c", "service_tier=priority"]);
  assert.equal(codexSeatWords(runCall(s.calls())).includes("service_tier=default"), false,
    "the default tier is for a model change that chose no tier of its own");
});

test("#1411: effort and tier are a Codex bot's: moving to another agent clears them, and another agent refuses them", (t) => {
  const s = scene(t);
  codexHome(s);
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "codex", "--effort", "high", "--tier", "fast", "--json"]).code, 0);
  const moved = s.cli(["edit", "Genie", "--agent", "claude"]);
  assert.equal(moved.code, 0, moved.err);
  assert.match(moved.err, /its reasoning effort and service tier were cleared/);
  assert.deepEqual([s.bots().bots[0].agent, s.bots().bots[0].effort, s.bots().bots[0].tier], ["claude", undefined, undefined]);
  const badTier = s.cli(["edit", "Genie", "--tier", "fast"]);
  assert.equal(badTier.code, 2);
  assert.match(badTier.err, /--effort and --tier are a Codex bot's; Genie runs claude/);
  const badEffort = s.cli(["create", "--name", "Second", "--agent", "claude", "--effort", "high"]);
  assert.equal(badEffort.code, 2);
  const unknown = s.cli(["create", "--name", "Second", "--agent", "codex", "--effort", "banana"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /--effort: reasoning effort "banana" isn't one of/);
  assert.equal(s.bots().bots.length, 1, "nothing written");
});

// ---- Remote Control on a Claude Code bot's seat ----
test("remote control: stored, shown, passed on start and restart as the bot's name, turned off, and refused on another agent", (t) => {
  const s = scene(t);
  const made = s.cli(["create", "--name", "Orchestrator", "--agent", "claude", "--remote-control", "on", "--json"]);
  assert.equal(made.code, 0, made.err);
  assert.equal(s.bots().bots[0].remoteControl, true, "stored on the bot's record");
  const shown = s.cli(["show", "Orchestrator", "--json"]).json();
  assert.deepEqual([shown.remoteControl, shown.remoteControlSource, shown.remoteControlName, shown.pinnedRemoteControl],
    [true, "roster", "Orchestrator", true]);
  assert.match(s.cli(["show", "Orchestrator"]).out, /remote ctl\s+on as Orchestrator \(roster\)/);
  const started = s.cli(["start", "Orchestrator", "--json"]);
  assert.equal(started.code, 0, started.err);
  const words = plain(agentWords(runCall(s.calls())));
  assert.equal(words[words.indexOf("--remote-control") + 1], "Orchestrator", words.join(" "));
  const live = s.cli(["show", "Orchestrator", "--json"]).json();
  assert.deepEqual([live.remoteControl, live.remoteControlSource, live.remoteControlName], [true, "detected", "Orchestrator"]);
  // Restart rebuilds it from the record.
  const restarted = s.cli(["restart", "Orchestrator", "--force", "--json"]);
  assert.equal(restarted.code, 0, restarted.err);
  const again = plain(agentWords(s.calls().filter((c) => c[0] === "run").at(-1)));
  assert.equal(again[again.indexOf("--remote-control") + 1], "Orchestrator", again.join(" "));
  // Not on or off: refused, nothing saved.
  const before = readFileSync(s.botsPath, "utf8");
  const bad = s.cli(["edit", "Orchestrator", "--remote-control", "yes"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--remote-control is on or off/);
  assert.equal(readFileSync(s.botsPath, "utf8"), before, "nothing was saved");
  // Another agent has none: refused, never dropped.
  const codex = s.cli(["create", "--name", "Coder", "--agent", "codex", "--remote-control", "on"]);
  assert.equal(codex.code, 2);
  assert.match(codex.err, /--remote-control: Remote Control is Claude Code's \(--remote-control\); this bot runs Codex/);
  assert.equal(s.bots().bots.length, 1, "nothing was written");
  // Off clears the record, and the next restart starts without it.
  assert.equal(s.cli(["edit", "Orchestrator", "--remote-control", "off"]).code, 0);
  assert.equal(s.bots().bots[0].remoteControl, undefined, "off is the default, so it is not stored");
  assert.equal(s.cli(["restart", "Orchestrator", "--force", "--json"]).code, 0);
  const back = plain(agentWords(s.calls().filter((c) => c[0] === "run").at(-1)));
  assert.equal(back.indexOf("--remote-control"), -1, back.join(" "));
  // On again, then empty clears it the same way.
  assert.equal(s.cli(["edit", "Orchestrator", "--remote-control", "on"]).code, 0);
  assert.equal(s.bots().bots[0].remoteControl, true);
  assert.equal(s.cli(["edit", "Orchestrator", "--remote-control="]).code, 0);
  assert.equal(s.bots().bots[0].remoteControl, undefined);
});

test("remote control: moving a bot off Claude Code turns it off and says so", (t) => {
  const s = scene(t);
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "claude", "--remote-control", "on", "--json"]).code, 0);
  const moved = s.cli(["edit", "Genie", "--agent", "codex"]);
  assert.equal(moved.code, 0, moved.err);
  assert.match(moved.err, /Remote Control was turned off/);
  assert.equal(s.bots().bots[0].remoteControl, undefined);
  const shown = s.cli(["show", "Genie", "--json"]).json();
  assert.deepEqual([shown.remoteControl, shown.remoteControlSource, shown.pinnedRemoteControl], [null, null, null]);
});

test("remote control: show never claims a live pane runs it when its command line names none", (t) => {
  const s = scene(t, { terminals: [term("t1", { bot: ID.main, argv: ["claude"], cwd: "/x" })] });
  s.seed(team({ bots: [bot(ID.main, "main", { name: "Orchestrator", remoteControl: true })] }));
  const info = s.cli(["show", "Orchestrator", "--json"]).json();
  assert.deepEqual([info.remoteControl, info.remoteControlSource, info.pinnedRemoteControl], [null, "live", true]);
  assert.match(s.cli(["show", "Orchestrator"]).out, /remote ctl\s+not named by its live command line \(its record turns it on at its next start\)/);
});

// ---- #1413: a Claude Code bot's own permission mode ----
test("#1413: a Claude bot's own permission mode is stored, shown, passed on start and restart, cleared, and a value Claude Code doesn't accept is refused", (t) => {
  const s = scene(t);
  const made = s.cli(["create", "--name", "Orchestrator", "--agent", "claude", "--permission-mode", "bypassPermissions", "--json"]);
  assert.equal(made.code, 0, made.err);
  assert.equal(s.bots().bots[0].permissionMode, "bypassPermissions", "stored on the bot's record");
  const shown = s.cli(["show", "Orchestrator", "--json"]).json();
  assert.deepEqual([shown.permissionMode, shown.permissionModeSource, shown.pinnedPermissionMode],
    ["bypassPermissions", "roster", "bypassPermissions"]);
  assert.match(s.cli(["show", "Orchestrator"]).out, /permission\s+bypassPermissions \(roster\)/);
  // Start: the record's mode reaches the launch instead of the pack's auto default.
  const started = s.cli(["start", "Orchestrator", "--json"]);
  assert.equal(started.code, 0, started.err);
  const words = plain(agentWords(runCall(s.calls())));
  assert.equal(words[words.indexOf("--permission-mode") + 1], "bypassPermissions");
  assert.equal(s.cli(["show", "Orchestrator", "--json"]).json().permissionModeSource, "detected",
    "a running pane reports the mode its command line runs");
  // Restart rebuilds the same words from the record.
  const restarted = s.cli(["restart", "Orchestrator", "--force", "--json"]);
  assert.equal(restarted.code, 0, restarted.err);
  const again = plain(agentWords(s.calls().filter((c) => c[0] === "run").at(-1)));
  assert.equal(again[again.indexOf("--permission-mode") + 1], "bypassPermissions");
  // A value Claude Code doesn't accept is refused by name, and nothing is saved.
  const before = readFileSync(s.botsPath, "utf8");
  const bad = s.cli(["edit", "Orchestrator", "--permission-mode", "banana"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--permission-mode: permission mode "banana" isn't one of acceptEdits, auto, bypassPermissions, manual, dontAsk, plan/);
  assert.equal(readFileSync(s.botsPath, "utf8"), before, "nothing was saved");
  // Another agent has no such mode: refused, never dropped.
  const codex = s.cli(["create", "--name", "Coder", "--agent", "codex", "--permission-mode", "auto"]);
  assert.equal(codex.code, 2);
  assert.match(codex.err, /--permission-mode: .*Claude Code.*Codex has none/);
  assert.equal(s.bots().bots.length, 1, "nothing was written");
  // Empty clears the record, and the next restart is back on the pack's auto mode.
  assert.equal(s.cli(["edit", "Orchestrator", "--permission-mode="]).code, 0);
  assert.equal(s.bots().bots[0].permissionMode, undefined);
  assert.equal(s.cli(["restart", "Orchestrator", "--force", "--json"]).code, 0);
  const back = plain(agentWords(s.calls().filter((c) => c[0] === "run").at(-1)));
  assert.equal(back[back.indexOf("--permission-mode") + 1], "auto");
  const cleared = s.cli(["show", "Orchestrator", "--json"]).json();
  assert.deepEqual([cleared.permissionMode, cleared.permissionModeSource, cleared.pinnedPermissionMode], ["auto", "detected", null]);
});

test("#1413: moving a bot off Claude Code clears its permission mode, and naming one again stores it", (t) => {
  const s = scene(t);
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "claude", "--permission-mode", "manual", "--json"]).code, 0);
  const moved = s.cli(["edit", "Genie", "--agent", "codex"]);
  assert.equal(moved.code, 0, moved.err);
  assert.match(moved.err, /its permission mode was cleared/);
  assert.equal(s.bots().bots[0].permissionMode, undefined);
  assert.equal(s.cli(["edit", "Genie", "--agent", "claude", "--permission-mode", "plan"]).code, 0);
  assert.equal(s.bots().bots[0].permissionMode, "plan");
  assert.equal(s.cli(["show", "Genie", "--json"]).json().permissionMode, "plan");
});

test("#1413 F1: show never claims a live pane runs the record's permission mode", (t) => {
  const s = scene(t, { terminals: [term("t1", { bot: ID.main, argv: ["claude"], cwd: "/x" })] });
  s.seed(team({ bots: [bot(ID.main, "main", { name: "Orchestrator", permissionMode: "bypassPermissions" })] }));
  const shown = s.cli(["show", "Orchestrator", "--json"]);
  assert.equal(shown.code, 0, shown.err);
  const info = shown.json();
  assert.equal(info.terminal, "t1", "the pane is live, so its command line is what runs");
  assert.equal(info.permissionMode, null, "a live pane that names no mode has no effective mode to report");
  assert.equal(info.permissionModeSource, "live");
  assert.equal(info.pinnedPermissionMode, "bypassPermissions", "the record still says what the next start runs");
  const text = s.cli(["show", "Orchestrator"]).out;
  assert.match(text, /permission\s+not named by its live command line/);
  assert.match(text, /its record's bypassPermissions applies to its next start/);
  assert.doesNotMatch(text, /permission\s+bypassPermissions \(roster\)/);
  assert.doesNotMatch(text, /auto mode\s+--permission-mode bypassPermissions/);
  // The same pane started with a mode of its own is reported as what it runs, never the record.
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify({ terminals: [term("t1", { bot: ID.main, argv: ["claude", "--permission-mode", "plan"] })], next: 100 }));
  const detected = s.cli(["show", "Orchestrator", "--json"]).json();
  assert.deepEqual([detected.permissionMode, detected.permissionModeSource], ["plan", "detected"]);
});

test("#1413 F3: a hand-edited bad permission mode warns on start, and the launch uses the default", (t) => {
  const s = scene(t);
  s.seed(team({ bots: [bot(ID.main, "main", { name: "Genie", permissionMode: "bypassPermission" })] }));
  const started = s.cli(["start", "Genie"]);
  assert.equal(started.code, 0, started.err);
  const warnings = started.err.split("\n").filter((l) => /permission mode/.test(l));
  assert.equal(warnings.length, 1, started.err);
  assert.match(warnings[0], /b-aaaaaaaaaa: permission mode "bypassPermission" isn't one of acceptEdits, auto, bypassPermissions, manual, dontAsk, plan; ignored/);
  const words = plain(agentWords(runCall(s.calls())));
  assert.equal(words[words.indexOf("--permission-mode") + 1], "auto", "the dropped value never reaches the launch");
  // Show reads the same record and says the same sentence, once.
  const shown = s.cli(["show", "Genie"]);
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.err.split("\n").filter((l) => /permission mode "bypassPermission"/.test(l)).length, 1, shown.err);
});

// ---- #1411 FIX-FIRST: a standard model keeps the default tier over a profile's or the host's
// Fast, and show reads the profile a launch names. ----
test("#1411: a model changed to a standard one says the default tier itself, over the host's Fast", (t) => {
  const s = scene(t);
  // The host's own Codex config asks for Fast and a low effort: neither may reach the new model.
  const text = 'model = "gpt-6-astra"\nmodel_reasoning_effort = "low"\nservice_tier = "fast"\n';
  const config = codexHome(s, text);
  assert.equal(s.cli(["create", "--name", "Genie", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "high", "--tier", "fast", "--json"]).code, 0);
  const changed = s.cli(["edit", "Genie", "--model", "gpt-6-astra"]);
  assert.equal(changed.code, 0, changed.err);
  assert.deepEqual([s.bots().bots[0].model, s.bots().bots[0].tier], ["gpt-6-astra", "standard"], "standard is stored, not left out");
  assert.equal(s.cli(["start", "Genie", "--json"]).code, 0);
  // The launch's own -c words come last and say standard; the host's Fast can't fill a gap.
  assert.deepEqual(codexSeatWords(runCall(s.calls())).slice(-4),
    ["-c", "model_reasoning_effort=high", "-c", "service_tier=default"]);
  assert.equal(readFileSync(config, "utf8"), text, "the host's Codex config is never written");
});

test("#1411: a restart through a template naming a Fast profile still runs the standard tier the record says", (t) => {
  const s = scene(t);
  codexHome(s);
  // The owner's fleet profile: Fast, high effort, for the Fast model the bot is on now.
  const profile = codexProfile(s, "sol", 'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "high"\nservice_tier = "fast"\n');
  const f = team();
  f.bots[0] = { ...f.bots[0], agent: "codex", model: "gpt-6.1-sol", effort: "high", tier: "fast" };
  s.seed(f);
  // Its pane came from a template whose command names that profile (-p sol): hc still lists it.
  const state = s.hcState();
  state.templates = [{ name: "codex-sol", command: "codex -p sol -m gpt-6.1-sol" }];
  state.terminals.push({ address: "t70", name: "t70", cwd: s.project, state: "live", created_ms: 7, labels: { bot: ID.main },
    template: "codex-sol", argv: ["sh", "-c", "codex -p sol -m gpt-6.1-sol"],
    foreground: { argv: ["codex", "-p", "sol", "-m", "gpt-6.1-sol"], cwd: s.project }, status: { app: "codex", state: "idle" } });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  // Sol -> Astra naming no tier: the new model runs standard, said after the profile's own words.
  const changed = s.cli(["edit", "Genie", "--model", "gpt-6-astra"]);
  assert.equal(changed.code, 0, changed.err);
  assert.equal(s.bots().bots[0].tier, "standard");
  const restarted = s.cli(["restart", "Genie", "--force", "--json"]);
  assert.equal(restarted.code, 0, restarted.err);
  const words = agentWords(runs(s).at(-1));
  assert.match(words[2], /-p sol/, "the template's own command still names the Fast profile");
  assert.deepEqual(words.slice(-4), ["-c", "model_reasoning_effort=high", "-c", "service_tier=default"]);
  assert.equal(readFileSync(profile, "utf8").includes("service_tier = \"fast\""), true, "the profile is read, never written");
});

test("#1411: show reads the profile a launch names for the effort and tier it states", (t) => {
  const s = scene(t);
  // The host's config says low effort and the default tier; the profile the launch names says
  // high and Fast, so the profile is what runs (Codex layers it on the host's config).
  const config = codexHome(s, 'model = "gpt-6-astra"\nmodel_reasoning_effort = "low"\nservice_tier = "default"\n');
  codexProfile(s, "sol", 'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "high"\nservice_tier = "fast"\n');
  const f = team();
  f.bots[0] = { ...f.bots[0], agent: "codex", model: "gpt-6.1-sol" };
  s.seed(f);
  const state = s.hcState();
  state.terminals.push({ address: "t70", name: "t70", cwd: s.project, state: "live", created_ms: 7, labels: { bot: ID.main },
    argv: ["sh", "-c", "codex -p sol -m gpt-6.1-sol"],
    foreground: { argv: ["codex", "-p", "sol", "-m", "gpt-6.1-sol"], cwd: s.project }, status: { app: "codex", state: "idle" } });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const shown = s.cli(["show", "Genie", "--json"]).json();
  assert.deepEqual([shown.effort, shown.effortSource, shown.tier, shown.tierSource, shown.pinnedEffort, shown.pinnedTier],
    ["high", "profile", "fast", "profile", null, null]);
  assert.match(s.cli(["show", "Genie"]).out, /effort {7}high \(profile\)/);
  assert.match(s.cli(["show", "Genie"]).out, /tier {9}fast \(profile\)/);
  // A -c word on the pane's own command line is what runs: it wins over the profile it also names.
  const now = s.hcState();
  now.terminals.find((x) => x.address === "t70").foreground.argv = ["codex", "--profile=sol", "-m", "gpt-6.1-sol", "-c", "service_tier=priority", "-c", "model_reasoning_effort=xhigh"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(now));
  const detected = s.cli(["show", "Genie", "--json"]).json();
  assert.deepEqual([detected.effort, detected.effortSource, detected.tier, detected.tierSource, detected.pinnedEffort, detected.pinnedTier],
    ["xhigh", "detected", "fast", "detected", null, null]);
  // A profile name that can't be one file's isn't read: the host's values stand, under its own name.
  const unsafe = s.hcState();
  unsafe.terminals.find((x) => x.address === "t70").foreground.argv = ["codex", "-p", "../config"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(unsafe));
  const fallback = s.cli(["show", "Genie", "--json"]).json();
  assert.deepEqual([fallback.effort, fallback.effortSource, fallback.tier, fallback.tierSource], ["low", "global", "standard", "global"]);
  // Nothing names either anywhere: no effort, and Codex's own default tier, Standard.
  rmSync(config);
  const own = s.cli(["show", "Genie", "--json"]).json();
  assert.deepEqual([own.effort, own.effortSource, own.tier, own.tierSource], [null, null, "standard", "default"]);
});

test("#1415 create records a Claude Fable 5.2 pin with an absent or differing default", (t) => {
  for (const model of [null, "claude-opus-5-5"]) {
    const s = scene(t);
    const settings = join(s.home, ".claude/settings.json");
    if (model === null) rmSync(settings);
    else writeFileSync(settings, JSON.stringify({ model }));
    const made = s.cli(["create", "--name", "Primary", "--agent", "claude", "--model", "claude-fable-5-2", "--json"]);
    assert.equal(made.code, 0, made.err);
    const saved = s.bots().bots.find((b) => b.id === made.json().id);
    assert.equal(saved.agent, "claude");
    assert.equal(saved.model, "claude-fable-5-2");
  }
});

test("#1415 edit records Claude's 1M-context Fable pin with an absent or differing default", (t) => {
  for (const model of [null, "claude-opus-5-5"]) {
    const s = scene(t);
    s.seed(team({ bots: [bot(ID.main, "main", { name: "Primary" })] }));
    const settings = join(s.home, ".claude/settings.json");
    if (model === null) rmSync(settings);
    else writeFileSync(settings, JSON.stringify({ model }));
    const edited = s.cli(["edit", ID.main, "--model", "claude-fable-5-2[1m]"]);
    assert.equal(edited.code, 0, edited.err);
    assert.equal(s.bots().bots.find((b) => b.id === ID.main).model, "claude-fable-5-2[1m]");
  }
});

test("#1415 --worker-model accepts Claude Fable 5.2 with an explicit worker agent", (t) => {
  const s = scene(t);
  s.seed(team({ bots: [bot(ID.main, "main", { name: "Primary" })] }));
  const edited = s.cli(["edit", "Primary", "--worker-agent", "claude-code", "--worker-model", "claude-fable-5-2", "--worker-effort", "high"]);
  assert.equal(edited.code, 0, edited.err);
  assert.deepEqual(s.bots().bots[0].worker, { agent: "claude", model: "claude-fable-5-2", effort: "high" });
});

test("#1415 an unknown Claude model is refused with Fable 5.2 in the choices", (t) => {
  const s = scene(t);
  const refused = s.cli(["create", "--name", "Primary", "--agent", "claude", "--model", "not-a-model"]);
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /isn't a known claude model\. Pick one of: .*claude-fable-5-2(?:,|\.)/);
  assert.equal(existsSync(s.botsPath), false, "nothing written");
});

// ---- #738 main: hand the main role over in one whole-roster save ----
const HAND = { zed: "b-ffffffffff", ops: "b-dddddddddd", aide: "b-gggggggggg" };

/** Implicit members around the participants in a non-alphabetical file order; Aide names the main bot explicitly. */
const handTeam = (edit = (f) => f) => edit(team({ bots: [
  bot(ID.main, "main", { name: "Genie", category: "eng" }),
  bot(HAND.zed, "member", { name: "Zed" }),
  bot(ID.cap, "member", { name: "Captain", category: "eng" }),
  bot(ID.dev, "member", { name: "Dev", lead: ID.cap }),
  bot(HAND.aide, "member", { name: "Aide", lead: ID.main }),
  bot(HAND.ops, "member", { name: "Ops" }),
  bot(ID.plan, "member", { name: "Studio", agent: undefined, planned: { wave: 3 } }),
] }));

const handPreview = (lead = "Captain (b-bbbbbbbbbb)") => [
  `Genie (b-aaaaaaaaaa) becomes a member reporting to ${lead}.`,
  "Captain (b-bbbbbbbbbb) becomes the main bot.",
  "Members with no stored lead that will follow Captain (b-bbbbbbbbbb):",
  "  Zed (b-ffffffffff)", "  Ops (b-dddddddddd)", "  Studio (b-eeeeeeeeee)",
];

const IMPLICIT = [{ id: HAND.zed, name: "Zed" }, { id: HAND.ops, name: "Ops" }, { id: ID.plan, name: "Studio" }];

test("#738 main: the implied lead is stored as an omission; one JSON value on stdout, the preview on stderr; read-back agrees", (t) => {
  const s = scene(t);
  const seeded = handTeam();
  s.seed(seeded);
  const r = s.cli(["main", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json(), { id: ID.cap, project: s.project, previousMain: ID.main, oldLead: ID.cap,
    implicitMembers: IMPLICIT, displacedLinks: [], saved: true, relabelled: [] });
  assert.equal(r.err, handPreview().map((l) => `am: ${l}\n`).join(""));
  const after = s.bots();
  const genie = after.bots[0], captain = after.bots[2];
  assert.equal(genie.kind, "member");
  assert.equal(Object.hasOwn(genie, "lead"), false, "the default lead is an omission, never a second spelling");
  assert.equal(genie.category, "eng", "an implied lead keeps the old main's category");
  assert.equal(captain.kind, "main");
  assert.equal(Object.hasOwn(captain, "category"), false);
  assert.deepEqual(after.bots.filter((b) => b.kind === "main").map((b) => b.id), [ID.cap]);
  // Every other row stays as it was, in place.
  for (const i of [1, 3, 4, 5, 6]) assert.deepEqual(after.bots[i], JSON.parse(JSON.stringify(seeded.bots[i])));
  assert.deepEqual(checkBots(after), []);
  assert.equal(s.cli(["show", "Genie", "--json"]).json().lead, ID.cap);
  assert.equal(s.cli(["show", "Studio", "--json"]).json().lead, ID.cap);
  assert.equal(s.cli(["show", "Aide", "--json"]).json().lead, ID.main, "an explicit lead still names the old main");
});

test("#738 main --old-lead: an alternate lead is saved explicitly, checked in the proposed graph, and read back", (t) => {
  const s = scene(t);
  s.seed(handTeam());
  // Ops reports implicitly to Genie today; after the hand-over it follows Captain, so Genie -> Ops is no cycle.
  const r = s.cli(["main", "Captain", "--old-lead", "Ops"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, [...handPreview("Ops (b-dddddddddd)"), `Main bot hand-over saved in ${s.botsPath}.`].map((l) => `${l}\n`).join(""));
  assert.equal(r.err, "");
  const genie = s.bots().bots[0];
  assert.deepEqual([genie.kind, genie.lead, Object.hasOwn(genie, "category")], ["member", HAND.ops, false]);
  assert.equal(s.cli(["show", "Genie", "--json"]).json().lead, HAND.ops);
  assert.equal(s.cli(["show", "Ops", "--json"]).json().lead, ID.cap);
});

test("#738 main refusals: self, planned, missing, ambiguous, cycle, an invalid roster, not one main; exact bytes kept", async (t) => {
  const s = scene(t, { terminals: [term("t1", { bot: ID.main }), term("t7", { bot: ID.cap })] });
  const twins = (f) => { f.bots.push(bot("b-hhhhhhhhhh", "member", { name: "Twin" }), bot("b-iiiiiiiiii", "member", { name: "Twin" })); return f; };
  const rows = [
    [handTeam(), ["Genie"], /^am: Genie is already the main bot\.\n$/],
    [handTeam(), ["Studio"], /^am: Studio is planned, so it can't be the main bot yet\.\n$/],
    [handTeam(), ["Nobody"], /No bot "Nobody" in this project\./],
    [handTeam(twins), ["Twin"], /2 bots are named "Twin" \(b-hhhhhhhhhh, b-iiiiiiiiii\); use the id\./],
    [handTeam(), ["Captain", "--old-lead", "Genie"], /^am: Genie can't lead itself\.\n$/],
    [handTeam(), ["Captain", "--old-lead", "Studio"], /^am: Studio is planned, so it can't lead a bot yet\.\n$/],
    [handTeam(), ["Captain", "--old-lead", "Nobody"], /No bot "Nobody" in this project\./],
    [handTeam(twins), ["Captain", "--old-lead", "Twin"], /2 bots are named "Twin"/],
    // Aide names Genie as its lead: Genie -> Aide -> Genie.
    [handTeam(), ["Captain", "--old-lead", "Aide"], /^am: Not saved: .*b-aaaaaaaaaa: lead b-gggggggggg leads back to this bot/],
    [handTeam((f) => { f.bots[5].lead = "b-zzzzzzzzzz"; return f; }), ["Captain"], /^am: Not saved: .*lead b-zzzzzzzzzz is missing/],
    [handTeam((f) => { f.bots[0].kind = "member"; return f; }), ["Captain"], /0 main bots; a project has exactly one/],
    [handTeam((f) => { f.bots[1].kind = "main"; return f; }), ["Captain"], /2 main bots; a project has exactly one/],
  ];
  for (const [file, args, why] of rows) {
    const run = args[0] === "Genie" ? s.cli : s.dispatch;
    s.seed(file);
    const before = readFileSync(s.botsPath, "utf8");
    const labels = labelCalls(s.calls()).length;
    for (const extra of [[], ["--dry-run"]]) {
      const r = await run(["main", ...args, ...extra]);
      const what = [...args, ...extra].join(" ");
      assert.equal(r.code, 1, `${what}: ${r.err}`);
      assert.match(r.err, why, what);
      assert.equal(r.out, "", `${what}: no preview for a refusal`);
      assert.equal(readFileSync(s.botsPath, "utf8"), before, `${what}: exact bytes kept`);
    }
    // --json: one error value on stdout, the same message on stderr.
    const j = await run(["main", ...args, "--json"]);
    assert.equal(j.code, 1);
    assert.match(j.err, why);
    assert.equal(j.json().error, j.err.replace(/^am: /, "").trimEnd());
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
    assert.equal(labelCalls(s.calls()).length, labels, `${args.join(" ")}: no relabel`);
  }
});

test("#738 main --dry-run: same preview twice, byte for byte; no save, no listing, no relabel; then the real run does both", (t) => {
  const s = scene(t, { terminals: [term("t1", { bot: ID.main }), term("t7", { bot: ID.cap }), term("t8", { bot: ID.dev })] });
  s.seed(handTeam());
  const before = readFileSync(s.botsPath, "utf8"), mtime = statSync(s.botsPath).mtimeMs;
  const listFile = join(s.app, PROJECTS_FILE);
  assert.equal(existsSync(listFile), false);
  const runs = [1, 2].map(() => s.cli(["main", "Captain", "--dry-run"]));
  for (const r of runs) assert.equal(r.code, 0, r.err);
  assert.equal(runs[0].out, handPreview().map((l) => `${l}\n`).join(""));
  assert.deepEqual([runs[1].out, runs[1].err], [runs[0].out, runs[0].err]);
  const json = [1, 2].map(() => s.cli(["main", "Captain", "--dry-run", "--json"]));
  assert.deepEqual([json[1].code, json[1].out, json[1].err], [json[0].code, json[0].out, json[0].err]);
  assert.deepEqual(json[0].json(), { id: ID.cap, project: s.project, previousMain: ID.main, oldLead: ID.cap,
    implicitMembers: IMPLICIT, displacedLinks: [], saved: false, relabelled: [] });
  assert.equal(json[0].err, handPreview().map((l) => `am: ${l}\n`).join(""));
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.equal(statSync(s.botsPath).mtimeMs, mtime);
  assert.equal(existsSync(listFile), false, "no project listing");
  assert.deepEqual(labelCalls(s.calls()), [], "no relabel");
  // The real run with the same snapshot saves, lists and relabels.
  const real = s.cli(["main", "Captain", "--json"]);
  assert.equal(real.code, 0, real.err);
  assert.notEqual(readFileSync(s.botsPath, "utf8"), before);
  assert.equal(existsSync(listFile), true, "a real save lists the project");
  assert.ok(real.json().relabelled.length > 0, JSON.stringify(real.json()));
  assert.ok(labelCalls(s.calls()).length > 0);
});

test("#738 main arguments: unrelated, empty or repeated selectors and a stray --old-lead exit 2 before any I/O", async (t) => {
  const s = scene(t);
  s.seed(handTeam());
  const before = readFileSync(s.botsPath, "utf8");
  const gone = join(s.root, "gone");
  const rows = [
    [["main"], /usage: am main <bot>/],
    [["main", "Captain", "Dev"], /usage: am main <bot>/],
    [["main", ""], /usage: am main <bot>/],
    [["main", "  "], /usage: am main <bot>/],
    [["main", "Captain", "--old-lead", ""], /--old-lead needs a value/],
    [["main", "Captain", "--old-lead=  "], /--old-lead needs a value/],
    [["main", "Captain", "--project", ""], /--project needs a value/],
    [["main", "Captain", "--old-lead", "Dev", "--old-lead", "Ops"], /Give --old-lead once/],
    [["main", "Captain", "--dry-run", "--dry-run"], /Give --dry-run once/],
    [["main", "Captain", "--project", gone, "--project", gone], /Give --project once/],
    [["main", "Captain", "--role", "x", "--project", gone], /--role isn't an option for main/],
    [["main", "Captain", "--lead", "Dev"], /--lead isn't an option for main/],
    [["main", "Captain", "--all"], /--all isn't an option for main/],
    [["edit", "Dev", "--old-lead", "Captain"], /^am: --old-lead is only for main\.\n$/],
    [["ls", "--old-lead", "Captain", "--project", gone], /^am: --old-lead is only for main\.\n$/],
    [["create", "--name", "New", "--agent", "claude", "--old-lead", "Dev"], /^am: --old-lead is only for main\.\n$/],
  ];
  for (const [args, why] of rows) {
    const r = await (args.includes("--role") ? s.cli(args) : s.dispatch(args));
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.err}`);
    assert.match(r.err, why, args.join(" "));
    assert.doesNotMatch(r.err, /is not a folder|No bot/, `${args.join(" ")}: refused before reading anything`);
    assert.equal(readFileSync(s.botsPath, "utf8"), before);
  }
  assert.deepEqual(s.calls(), [], "nothing asked of hc");
  assert.equal(existsSync(gone), false);
});

test("#738 main: displaced external leads on the two edited rows are cleared and reported; other rows and the other project stay", (t) => {
  const s = scene(t);
  const ext = join(s.root, "ext");
  mkdirSync(join(ext, ".herdr"), { recursive: true });
  const O = "b-oooooooooo", Q = "b-qqqqqqqqqq", P = "b-pppppppppp";
  const extText = `${JSON.stringify({ version: 1, categories: [], bots: [
    bot(O, "main", { name: "Hub", crossMembers: [{ id: ID.main, project: s.project }, { id: HAND.ops, project: s.project }] }),
    bot(Q, "member", { name: "Desk", crossMembers: [{ id: ID.cap, project: s.project }] }),
    bot(P, "member", { name: "Far", lead: ID.main, leadProject: s.project }),
  ] }, null, 2)}\n`;
  writeFileSync(join(ext, ".herdr/bots.json"), extText);
  const seeded = handTeam((f) => {
    Object.assign(f.bots[0], { lead: O, leadProject: ext, crossMembers: [{ id: P, project: ext }] });
    Object.assign(f.bots[2], { lead: Q, leadProject: ext });
    Object.assign(f.bots[5], { lead: O, leadProject: ext });
    return f;
  });
  s.seed(seeded);
  const r = s.cli(["main", "Captain", "--json"]);
  assert.equal(r.code, 0, r.err);
  const out = r.json();
  assert.deepEqual(out.displacedLinks, [
    { id: ID.main, name: "Genie", lead: O, leadProject: ext },
    { id: ID.cap, name: "Captain", lead: Q, leadProject: ext },
  ]);
  assert.deepEqual(out.implicitMembers, [{ id: HAND.zed, name: "Zed" }, { id: ID.plan, name: "Studio" }], "Ops has a stored lead");
  for (const [who, lead] of [["Genie", O], ["Captain", Q]]) {
    assert.ok(r.err.includes(`am: Displaced external lead: ${who} (${who === "Genie" ? ID.main : ID.cap}) → ${lead} in ${ext}. `
      + "Remove the reciprocal entry there manually.\n"), r.err);
  }
  const [genie, , captain, , , ops] = s.bots().bots;
  for (const row of [genie, captain]) {
    assert.equal(Object.hasOwn(row, "lead"), false, row.name);
    assert.equal(Object.hasOwn(row, "leadProject"), false, row.name);
  }
  assert.deepEqual(genie.crossMembers, [{ id: P, project: ext }], "crossMembers untouched");
  assert.deepEqual(ops, JSON.parse(JSON.stringify(seeded.bots[5])), "another row's external link stays");
  assert.equal(readFileSync(join(ext, ".herdr/bots.json"), "utf8"), extText, "the other project's file is never written");
});
