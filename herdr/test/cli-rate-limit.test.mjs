// automagik-herdr CLI tests: rate-limit parking/switching (#1557) and chosen-home worker protection (#1208).
import { runClock } from "./hc-run-clock.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PROJECTS_FILE } from "../mods/am-sidebar/model.js";
import { main } from "../mods/am-sidebar/bin/automagik-herdr.mjs";
import { KILL_GUARD_DIR, ledgerPath, workerIntent } from "../mods/am-sidebar/workers.js";
import { loginFixture } from "./login-fixture.mjs";
import { attachPath as attachFile } from "../mods/am-sidebar/attach.js";
import { scratchProject, scratchRoot } from "./scratch-project.mjs";
import {
  plain, CLI, RUNTIME, FAKE_HC, REAL_GIT, ID, exe, scene, bot, team, term, labelCalls, SID, SID2, ledgerOf, attachOf, restartScene, at, fresh, captainScene, runs, treeScene, managedTree, seat, importScene, seatTranscript, assistantUsage, attachSeat, waitUntil, handoffFile, writeWhole, startRecordedWatcher, deliveredHandoff, rateDialog, setScreen, queueFileOf, attentionFileOf, attentionItems, openItems, CHOSEN_LAUNCH, chosenPaneArgv, chosenWorker, savedRateQueue, watcherRuns, saveRateState,
} from "./cli-test-helpers.mjs";

/** A second signed-in login with a meter reading; `used` is its five-hour use (100: no headroom). */
const secondLogin = (s, { used = 10, ts = new Date().toISOString() } = {}) => {
  const dir = join(s.root, "login2");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "uuid-login-2" } }));
  writeFileSync(join(s.app, "claude-logins.json"), JSON.stringify({ use: "default", logins: [{ id: "l2", dir }] }));
  const account = createHash("sha256").update("uuid-login-2").digest("hex").slice(0, 16);
  mkdirSync(join(s.home, ".automagik/meter"), { recursive: true });
  writeFileSync(join(s.home, ".automagik/meter/claude-limits.jsonl"),
    `${JSON.stringify({ ts, account, five_hour: { used_percentage: used }, seven_day: { used_percentage: 20 } })}\n`);
  return dir;
};

/** The conversation file a switched login must already hold to resume `session` in `cwd`. */
const seedTranscript = (dir, cwd, session) => {
  const file = join(dir, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${session}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 1 } } })}\n`);
};

test("#1557 scheduled detection and automatic delivery share the evidence for an idle seat", (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog());
  const status = () => s.cli(["delivery-status", "t5", "--json"]);
  const preview = s.cli(["restart", "--due", "--dry-run", "--json"]);
  assert.equal(preview.code, 0, preview.err);
  assert.ok(preview.json().rate_limited.some(seat => seat.terminal === "t5"));
  assert.equal(preview.json().rate_limited.find(seat => seat.terminal === "t5").action, "park");
  assert.deepEqual(status().json(), { terminal: "t5", held: true });
  assert.ok(!existsSync(queueFileOf(s)), "both reads leave the queue alone");
  setScreen(s, "t5", "Ready for work");
  assert.deepEqual(status().json(), { terminal: "t5", held: false });
  assert.equal(s.cli(["delivery-status", "t999", "--json"]).code, 1);
});

test("#1557 a seat showing the rate-limit dialog reports rate-limited in ls and show, with its reset time", (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog());
  const ls = s.cli(["ls", "--json"]);
  assert.equal(ls.code, 0, ls.err);
  const genie = ls.json().projects[0].bots.find((b) => b.id === ID.main);
  assert.equal(genie.status, "rate-limited");
  assert.equal(genie.core_status, "idle", "the core status stays beside the added word");
  assert.equal(genie.terminal, "t5");
  const delta = Date.parse(genie.rate_limited.resets_at) - Date.now();
  assert.ok(delta > 2 * 3_600_000 && delta < 2.75 * 3_600_000, genie.rate_limited.resets_at);
  assert.match(genie.rate_limited.question, /usage limit|rate limit/i);
  assert.match(s.cli(["ls"]).out, /rate-limited \(resets 20\d\d-\d\d-\d\dT/);
  const show = s.cli(["show", "Genie", "--json"]).json();
  assert.equal(show.status, "rate-limited");
  assert.ok(Math.abs(Date.parse(show.rate_limited.resets_at) - Date.parse(genie.rate_limited.resets_at)) < 5_000);
  assert.match(s.cli(["show", "Genie"]).out, /rate limit {3}until .*Herdr never answers it/);
  // The dialog names no time: the field is omitted, never guessed.
  setScreen(s, "t5", rateDialog("Try again later."));
  const noTime = s.cli(["ls", "--json"]).json().projects[0].bots.find((b) => b.id === ID.main);
  assert.equal(noTime.status, "rate-limited");
  assert.equal("resets_at" in noTime.rate_limited, false);
  // Detection only reads: it never types into the dialog.
  assert.equal(s.calls().some((c) => ["send", "keys"].includes(c[0])), false);
});

test("#1557 park queues the seat one minute after its reset, tells once, and the queued wake keeps the parent and late helper alive", async (t) => {
  const s = restartScene(t);
  s.seed(team({ onRateLimit: "park" }));
  setScreen(s, "t5", rateDialog("Your limit resets in 1 second."));
  const sweep = s.cli(["rate-limit", "--json"], { env: { AUTOMAGIK_HERDR_RATE_LIMIT_GRACE_MS: "0" } });
  assert.equal(sweep.code, 0, sweep.err);
  const parked = sweep.json().parked[0];
  assert.equal(parked.id, ID.main);
  assert.ok(Date.parse(parked.wake_at) - Date.now() < 5_000, parked.wake_at);
  assert.equal(sweep.json().attention.length, 1);
  assert.match(sweep.json().attention[0].text, /Genie is rate-limited until .*; parked/);
  // `restart --queued` lists the seat with its wake time and the reset it recorded.
  const queued = s.cli(["restart", "--queued", "--json"]).json().queued;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].botId, ID.main);
  assert.equal(queued[0].reason, "rate-limited");
  assert.equal(queued[0].wake_at, parked.wake_at);
  assert.equal(queued[0].resets_at, parked.resets_at);
  assert.match(s.cli(["restart", "--queued"]).out, /rate-limited until .*wake at /);
  // One attention item per episode: a second sweep, and a scheduled pass, add none.
  const again = s.cli(["rate-limit", "--json"], { env: { AUTOMAGIK_HERDR_RATE_LIMIT_GRACE_MS: "0" } });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(again.json().attention, []);
  const due = s.cli(["restart", "--due", "--json"], { env: { AUTOMAGIK_HERDR_RATE_LIMIT_GRACE_MS: "0" } });
  assert.equal(due.code, 0, due.err);
  assert.ok(due.json().notes.some((n) => /parked on the rate-limit dialog/.test(n)));
  assert.equal(s.cli(["restart", "--queued", "--json"]).json().queued.length, 1, "no second entry");
  assert.equal(openItems(s).length, 1);
  assert.match(s.cli(["ls"]).out, /! Genie is rate-limited until .*; parked/);
  // A helper was born after the sweep. A previously saved forced queue entry
  // must still keep that helper and its parent at wake time.
  const [entry] = JSON.parse(readFileSync(queueFileOf(s), "utf8"));
  entry.wake_at = new Date(Date.now() - 301_000).toISOString();
  entry.options.force = true;
  writeFileSync(queueFileOf(s), JSON.stringify([entry]));
  const state = s.hcState();
  state.terminals.push({ ...term("t8", { parent: "t5", status: "working" }), die_with_parent: true });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const run = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"],
    { env: { AUTOMAGIK_HERDR_RATE_LIMIT_POLL_MS: "40", AUTOMAGIK_HERDR_QUEUE_MAX_MS: "1000" } });
  assert.equal(run.code, 0, run.err);
  for (const addr of ["t5", "t8"]) assert.equal(s.hcState().terminals.find(p => p.address === addr).state, "live");
  assert.equal(s.calls().some(c => ["send", "keys", "kill"].includes(c[0])), false);
  assert.equal(s.calls().some(c => c[0] === "run" && !c.includes("--run-queued")), false);
  const episode = openItems(s)[0];
  assert.equal(episode.terminal, "t5");
  const next = s.cli(["rate-limit", "--json"]);
  assert.equal(next.code, 0, next.err);
  assert.deepEqual(next.json().attention, [], "a watcher expiring does not reopen the same episode");
  assert.equal(openItems(s)[0].id, episode.id);
});

test("#1557 a proposed switch keeps the seat and workers even with a matching transcript on disk", (t) => {
  const worker = { ...term("t8", { parent: "t5", status: "working" }), die_with_parent: true };
  const s = restartScene(t, { extra: [worker] });
  s.seed(team({ onRateLimit: "switch" }));
  seedTranscript(secondLogin(s), s.project, SID);
  setScreen(s, "t5", rateDialog());
  const sweep = s.cli(["rate-limit", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().switched, []);
  assert.equal(sweep.json().parked.length, 1);
  assert.equal(s.calls().some(c => c[0] === "run" && !c.includes("--run-queued")), false);
  assert.equal(s.calls().some(c => ["kill", "keys", "send"].includes(c[0])), false);
  for (const addr of ["t5", "t8"]) assert.equal(s.hcState().terminals.find(p => p.address === addr).state, "live");
  assert.equal(openItems(s)[0].terminal, "t5");
  assert.match(openItems(s)[0].text, /parked; resume in t5 when the provider allows it/);
});

test("#1557 switch leaves the original pane for the person; a recovered seat gets no item", (t) => {
  const s = restartScene(t);
  s.seed(team({ onRateLimit: "switch" }));
  secondLogin(s, { used: 100 });
  setScreen(s, "t5", rateDialog());
  const sweep = s.cli(["rate-limit", "--json"], { env: { AUTOMAGIK_HERDR_RATE_LIMIT_GRACE_MS: "0" } });
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().switched, []);
  assert.equal(sweep.json().parked.length, 1);
  assert.match(sweep.json().attention[0].text, /resume in t5/);
  // A seat healthy at the sweep has no episode at all: none for a seat that recovers by itself.
  assert.equal(openItems(s).length, 1);
  setScreen(s, "t5", "❯ ");
  const healthy = s.cli(["rate-limit", "--json"]);
  assert.equal(healthy.code, 0, healthy.err);
  assert.deepEqual(healthy.json().attention, []);
  assert.equal(openItems(s).length, 0, "a recovered seat closes its episode");
  // A fresh project seat never on the dialog creates nothing.
  const clean = restartScene(t);
  clean.seed(team());
  setScreen(clean, "t5", "❯ ");
  assert.equal(clean.cli(["rate-limit", "--json"]).code, 0);
  assert.equal(openItems(clean).length, 0);
});

// The review's false positive: a healthy idle seat's last turn is a report that mentions the
// limit and shows a markdown numbered list. It is not the dialog and must not restart anything.
const rateReport = [
  "I checked the rate limit path in the restart queue.",
  "",
  "Findings:",
  "1. The retry loop waits, but no reset is recorded.",
  "2. `am ls` reports a rate-limit status.",
  "3. No test covers the parser.",
].join("\n");

test("#1557 a report mentioning the rate limit is not the dialog: no status, park, item or restart", (t) => {
  const s = restartScene(t);
  s.seed(team());
  setScreen(s, "t5", rateReport);
  const ls = s.cli(["ls", "--json"]);
  assert.equal(ls.code, 0, ls.err);
  const genie = ls.json().projects[0].bots.find((b) => b.id === ID.main);
  assert.equal(genie.status, "idle", "the seat keeps its core status");
  assert.equal("rate_limited" in genie, false);
  assert.equal("core_status" in genie, false);
  assert.equal(s.cli(["show", "Genie", "--json"]).json().status, "idle");
  const sweep = s.cli(["rate-limit", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().rate_limited, []);
  assert.deepEqual(sweep.json().parked, []);
  assert.deepEqual(sweep.json().attention, []);
  assert.deepEqual(s.cli(["restart", "--queued", "--json"]).json().queued, []);
  assert.equal(existsSync(attentionFileOf(s)), false, "no attention item");
  assert.equal(s.calls().some((c) => ["send", "keys"].includes(c[0])), false);
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "nothing was restarted");
});

test("#1557 a permission dialog after a limit sentence parks nothing, reports nothing and sends no key", (t) => {
  // The HIGH: the repo's own permission dialog, preceded by a sentence about the limit. The
  // cue was read from the sentence, so this seat was reported rate-limited and parked at the
  // sentence's time. It is the owner's permission question; nothing may be queued or said.
  const s = restartScene(t);
  s.seed(team());
  setScreen(s, "t5", "I checked the rate limit path; the limit resets at 3:00 PM.\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n");
  const sweep = s.cli(["rate-limit", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().rate_limited, []);
  assert.deepEqual(sweep.json().parked, []);
  assert.deepEqual(sweep.json().attention, []);
  assert.deepEqual(s.cli(["restart", "--queued", "--json"]).json().queued, [], "no queue entry for a dialog nobody detected");
  assert.equal(existsSync(attentionFileOf(s)), false, "no attention item");
  assert.equal(s.calls().some((c) => ["send", "keys"].includes(c[0])), false, "zero keys ever");
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "nothing was restarted");
  const ls = s.cli(["ls", "--json"]);
  assert.equal(ls.code, 0, ls.err);
  const genie = ls.json().projects[0].bots.find((b) => b.id === ID.main);
  assert.equal(genie.status, "idle", "the permission dialog is not a rate-limit status");
  assert.equal("rate_limited" in genie, false);
  assert.equal("core_status" in genie, false);
});

test("#1557 a past timestamp is unknown and a dialog with no reset parks with no invented wake", async (t) => {
  // An ISO timestamp already gone proves nothing: no resets_at, no wake_at, no restart now.
  const past = restartScene(t);
  past.seed(team());
  setScreen(past, "t5", rateDialog("Your limit reset at 2020-01-01T00:00:00Z."));
  const pastSweep = past.cli(["rate-limit", "--json"]);
  assert.equal(pastSweep.code, 0, pastSweep.err);
  assert.equal("resets_at" in pastSweep.json().rate_limited[0], false);
  assert.equal("wake_at" in pastSweep.json().parked[0], false);
  const pastQueue = JSON.parse(readFileSync(queueFileOf(past), "utf8"));
  assert.equal("wake_at" in pastQueue[0], false);
  assert.equal("resets_at" in pastQueue[0], false);
  // No reset sentence at all: the same, never the old guessed 15 minutes.
  const none = restartScene(t);
  none.seed(team());
  setScreen(none, "t5", rateDialog("Try again later."));
  const noneSweep = none.cli(["rate-limit", "--json"]);
  assert.equal(noneSweep.code, 0, noneSweep.err);
  assert.equal(noneSweep.json().parked.length, 1);
  assert.equal("wake_at" in noneSweep.json().parked[0], false);
  const entry = JSON.parse(readFileSync(queueFileOf(none), "utf8"))[0];
  assert.equal("wake_at" in entry, false);
  // The watcher polls and never fires at a guessed time; only its own expiry ends the wait.
  const run = await none.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"],
    { env: { AUTOMAGIK_HERDR_RATE_LIMIT_POLL_MS: "20", AUTOMAGIK_HERDR_QUEUE_MAX_MS: "300" } });
  assert.equal(run.code, 0, run.err);
  assert.equal(none.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "nothing restarted on a guess");
});

test("#1557 a parked restart is dropped when the dialog is gone; a report mention does not keep it alive", async (t) => {
  const s = restartScene(t);
  s.seed(team());
  setScreen(s, "t5", rateDialog("Your limit resets in 2 hours."));
  assert.equal(s.cli(["rate-limit", "--json"]).json().parked.length, 1);
  const entry = JSON.parse(readFileSync(queueFileOf(s), "utf8"))[0];
  // The seat is healthy again: its last turn mentions the limit, but the dialog is not there.
  setScreen(s, "t5", rateReport);
  const run = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"],
    { env: { AUTOMAGIK_HERDR_RATE_LIMIT_POLL_MS: "20", AUTOMAGIK_HERDR_QUEUE_MAX_MS: "500" } });
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(JSON.parse(readFileSync(queueFileOf(s), "utf8")), [], "the queued restart was dropped");
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "the healthy seat was not restarted");
  // The pane back at its prompt with no dialog drops it too.
  const prompt = restartScene(t);
  prompt.seed(team());
  setScreen(prompt, "t5", rateDialog("Your limit resets in 2 hours."));
  assert.equal(prompt.cli(["rate-limit", "--json"]).json().parked.length, 1);
  const promptEntry = JSON.parse(readFileSync(queueFileOf(prompt), "utf8"))[0];
  setScreen(prompt, "t5", "❯ ");
  const gone = await prompt.cliAsync(["restart", ID.main, "--run-queued", promptEntry.id, "--json"],
    { env: { AUTOMAGIK_HERDR_RATE_LIMIT_POLL_MS: "20", AUTOMAGIK_HERDR_QUEUE_MAX_MS: "500" } });
  assert.equal(gone.code, 0, gone.err);
  assert.deepEqual(JSON.parse(readFileSync(queueFileOf(prompt), "utf8")), []);
  assert.equal(prompt.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false);
});

test("#1557 an empty or blank terminal keeps the episode held through a sweep and watcher check", async (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog("Try again later."));
  const issue = s.cli(["rate-limit", "--json"]).json().attention[0];
  const [entry] = JSON.parse(readFileSync(queueFileOf(s), "utf8"));
  for (const blank of ["", "  \n", "\u001b[32m\u001b[0m"]) {
    setScreen(s, "t5", blank);
    assert.equal(s.cli(["rate-limit", "--json"]).json().attention.length, 0);
    assert.equal(openItems(s)[0]?.id, issue.id);
    assert.deepEqual(s.cli(["delivery-status", "t5", "--json"]).json(), { terminal: "t5", held: true });
  }
  const watcher = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"],
    { env: { AUTOMAGIK_HERDR_RATE_LIMIT_POLL_MS: "40", AUTOMAGIK_HERDR_QUEUE_MAX_MS: "1000" } });
  assert.equal(watcher.code, 0, watcher.err);
  assert.equal(openItems(s)[0]?.id, issue.id);
  assert.equal(s.calls().some(words => ["kill", "send", "keys"].includes(words[0])), false);
});

test("#1557 an unreadable sweep keeps its episode open and never writes a second item", (t) => {
  const s = restartScene(t);
  s.seed(team());
  setScreen(s, "t5", rateDialog());
  assert.equal(s.cli(["rate-limit", "--json"]).json().attention.length, 1);
  const first = openItems(s)[0].id;
  assert.equal(attentionItems(s).length, 1);
  // hc can't answer read: the sweep knows nothing about the screen, so it must not heal.
  const state = s.hcState();
  state.fail = ["read"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const blind = s.cli(["rate-limit", "--json"]);
  assert.equal(blind.code, 0, blind.err);
  assert.match(blind.json().notes.join("\n"), /couldn't be read.*left open/);
  // An unreadable tail is never a match in `am ls` either.
  const blindLs = s.cli(["ls", "--json"]);
  assert.equal(blindLs.code, 0, blindLs.err);
  assert.notEqual(blindLs.json().projects[0].bots.find((b) => b.id === ID.main).status, "rate-limited");
  assert.equal(openItems(s).length, 1, "the episode survives an unreadable sweep");
  assert.equal(openItems(s)[0].id, first, "the same episode");
  // Readable again: the same open episode, never a second item.
  const again = s.hcState();
  delete again.fail;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(again));
  assert.equal(s.cli(["rate-limit", "--json"]).json().attention.length, 0);
  assert.equal(attentionItems(s).length, 1);
  assert.equal(openItems(s).length, 1);
  assert.equal(openItems(s)[0].id, first);
});

test("#1557 switch without the conversation in the second login parks and says why", (t) => {
  const s = restartScene(t);
  s.seed(team({ onRateLimit: "switch" }));
  secondLogin(s); // headroom, but no projects/<slug>/<session>.jsonl there
  setScreen(s, "t5", rateDialog());
  const sweep = s.cli(["rate-limit", "--json"], { env: { AUTOMAGIK_HERDR_RATE_LIMIT_GRACE_MS: "0" } });
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().switched, []);
  assert.equal(sweep.json().parked.length, 1);
  assert.match(sweep.json().attention[0].text, /resume in t5/);
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "nothing switched");
});

test("#1557 a ledger id without a provider receipt cannot establish a switch", (t) => {
  const s = restartScene(t, { session: null });
  s.seed(team({ onRateLimit: "switch" }));
  const dir = secondLogin(s);
  seedTranscript(dir, s.project, SID);
  // The pane lost its agent.session label; the hook's ledger row still names the conversation.
  mkdirSync(dirname(ledgerPath(s.app)), { recursive: true });
  writeFileSync(ledgerPath(s.app), `${JSON.stringify({ event: "session", terminal: "t5", agent: "claude", session: SID, at: new Date().toISOString() })}\n`);
  setScreen(s, "t5", rateDialog());
  const sweep = s.cli(["rate-limit", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().switched, []);
  assert.equal(sweep.json().parked[0].terminal, "t5");
  assert.equal(s.calls().some(c => c[0] === "run" && !c.includes("--run-queued")), false);
});

test("#1557 a stale meter reading does not prove headroom for switch", (t) => {
  const s = restartScene(t);
  s.seed(team({ onRateLimit: "switch" }));
  const dir = secondLogin(s, { ts: new Date(Date.now() - 2 * 60 * 60_000).toISOString() });
  seedTranscript(dir, s.project, SID);
  setScreen(s, "t5", rateDialog());
  const sweep = s.cli(["rate-limit", "--json"], { env: { AUTOMAGIK_HERDR_RATE_LIMIT_GRACE_MS: "0" } });
  assert.equal(sweep.code, 0, sweep.err);
  assert.deepEqual(sweep.json().switched, []);
  assert.equal(sweep.json().parked.length, 1);
  assert.equal(s.calls().some((c) => c[0] === "run" && !c.includes("--run-queued")), false, "a two-hour-old reading proves nothing");
});

test("#1728 restart from a skewed member pane ends the member seat it replaces", (t) => {
  const s = captainScene(t, { agent: "codex", extra: [term("t8", { bot: ID.dev })] });
  const state = s.hcState();
  for (const pane of state.terminals) pane.cwd = pane.foreground.cwd = s.project;
  state.terminals.find((pane) => pane.address === "t8").argv = ["/usr/bin/env", `HERDR_APP_HOME=${s.app}`, "codex"];
  writeFileSync(s.env.HC_FAKE_STATE, JSON.stringify(state));
  attachSeat(s, "Dev", "t8");
  const bin = join(s.root, "bin");
  const pack = join(s.app, "mods", "am-sidebar");
  cpSync(dirname(KILL_GUARD_DIR), pack, { recursive: true });
  appendFileSync(join(pack, "hcGuard.mjs"), "\n// A different release for #1728.\n");
  const shim = join(pack, "hc-kill");
  assert.ok(readFileSync(join(bin, "hc"), "utf8").includes(FAKE_HC));
  const env = { PATH: `${shim}:${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HC_TERMINAL_ID: "t8" };
  const direct = spawnSync(join(shim, "hc"), ["kill", "t6"], { cwd: s.project, env: { ...s.env, ...env }, encoding: "utf8" });
  assert.equal(direct.status, 2, direct.error?.message ?? direct.stderr);
  assert.match(direct.stderr, /hc kill shim: refused .*main bot only/);
  assert.deepEqual(s.calls().filter((call) => call[0] === "kill"), []);

  const r = s.cli(["restart", "Captain", "--json"], { env });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().replaced, "t6");
  assert.deepEqual(s.calls().filter((call) => call[0] === "kill"), [["kill", "t6", "--json"]]);
  assert.equal(s.hcState().terminals.some((pane) => pane.address === "t6"), false);
});

test("#1557 park adopts a subsequently announced reset without replacing its watcher or notifying twice", (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog("Try again later."));
  const first = s.cli(["rate-limit", "--json"]);
  assert.equal(first.code, 0, first.err);
  const [before] = JSON.parse(readFileSync(queueFileOf(s), "utf8"));
  assert.equal(before.wake_at, undefined);
  setScreen(s, "t5", rateDialog());
  const later = s.cli(["rate-limit", "--json"]);
  assert.equal(later.code, 0, later.err);
  const [after] = JSON.parse(readFileSync(queueFileOf(s), "utf8"));
  assert.equal(after.id, before.id);
  assert.equal(after.watcher, before.watcher);
  assert.equal(Date.parse(after.wake_at) - Date.parse(after.resets_at), 60_000);
  assert.equal(after.episode, openItems(s)[0].id);
  assert.equal(openItems(s)[0].resets_at, after.resets_at);
  assert.deepEqual(later.json().attention, []);
});

test("#1557 a parked seat keeps a pending handoff and a clone's independent queue row", (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog());
  const file = queueFileOf(s);
  mkdirSync(dirname(file), { recursive: true });
  const handoff = { id: "original-handoff", project: s.project, botId: ID.main, botName: "Genie", terminal: "t5",
    created_ms: 1, reason: "due", options: { handoff: true }, watcher: null };
  const clone = { ...handoff, id: "clone-handoff", project: join(s.root, "clone") };
  writeFileSync(file, JSON.stringify([clone, handoff]));
  const sweep = s.cli(["rate-limit", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  const [untouched, held] = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(untouched, clone);
  assert.equal(held.id, handoff.id);
  assert.equal(held.episode, sweep.json().attention[0].id);
  assert.match(sweep.json().notes.join(" "), /handoff/);
  assert.equal(sweep.json().attention.length, 1);
  assert.equal(s.calls().filter(words => words.includes("--run-queued")).length, 1);
  setScreen(s, "t5", "Claude is ready");
  assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
  const [sameClone, resumed] = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(sameClone, clone);
  assert.equal(resumed.id, handoff.id);
  assert.equal(resumed.watcher, held.watcher);
  assert.equal(resumed.episode, undefined);
});

test("#1557 a queue entry in a different clone cannot absorb this seat's park", (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog());
  const file = queueFileOf(s);
  mkdirSync(dirname(file), { recursive: true });
  const clone = { id: "another-park", project: join(s.root, "clone"), botId: ID.main, botName: "Genie",
    terminal: "t19", created_ms: 20, options: { rateLimit: true }, watcher: null };
  writeFileSync(file, JSON.stringify([clone]));
  const sweep = s.cli(["rate-limit", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  const rows = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], clone);
  assert.equal(rows[1].project, s.project);
  assert.equal(rows[1].terminal, "t5");
});

test("#1557 a recovered project park is listed and woken from the owning app home", async (t) => {
  const s = scene(t);
  s.seed(team());
  const owner = join(s.project, ".herdr/app-home");
  const context = { HERDR_APP_HOME: owner };
  mkdirSync(join(owner, "mods/am-sidebar"), { recursive: true });
  writeFileSync(join(owner, "mods/am-sidebar/briefing.mjs"), "// stand-in\n");
  const launch = s.cli(["start", "Genie", "--json"], { env: context });
  assert.equal(launch.code, 0, launch.err);
  const pane = launch.json().terminal;
  const state = s.hcState();
  const live = state.terminals.find(row => row.address === pane);
  live.status = { state: "idle" };
  live.screen = rateDialog();
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const implicit = { HERDR_APP_HOME: "" };
  const sweep = s.cli(["rate-limit", "--json"], { env: implicit });
  assert.equal(sweep.code, 0, sweep.err);
  const path = join(owner, "automagik-herdr/queued-restarts.json");
  const [entry] = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(entry.ownerHome, owner);
  assert.equal(entry.terminal, pane);
  assert.ok(s.calls().find(words => words.includes("--run-queued") && words.includes(`HERDR_APP_HOME=${owner}`)));
  const queued = s.cli(["restart", "--queued", "--json"], { env: implicit });
  assert.equal(queued.code, 0, queued.err);
  assert.deepEqual(queued.json().queued.map(row => row.id), [entry.id]);
  assert.equal(s.cli(["show", "Genie", "--json"], { env: implicit }).json().attention[0].id, entry.episode);
  entry.wake_at = new Date(Date.now() - 1000).toISOString();
  writeFileSync(path, JSON.stringify([entry]));
  setScreen(s, pane, "❯ ");
  const fired = await s.cliAsync(["restart", ID.main, "--run-queued", entry.id, "--json"], { env: context });
  assert.equal(fired.code, 0, fired.err);
  assert.equal(s.hcState().terminals.find(row => row.address === pane).state, "live");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), []);
  assert.equal(existsSync(join(s.home, ".config/herdr-app/automagik-herdr/queued-restarts.json"))
    && JSON.parse(readFileSync(join(s.home, ".config/herdr-app/automagik-herdr/queued-restarts.json"), "utf8")).length > 0, false);
});

test("#1557 a persisted hold is read for the exact pane in its home, including legacy records", async (t) => {
  const { hasRateLimitHold } = await import("../mods/am-sidebar/bin/automagik-herdr.mjs");
  const dir = scratchRoot(t, "hb-hold-");
  const store = join(dir, "automagik-herdr");
  assert.equal(hasRateLimitHold(dir, "t5", 1), false);
  assert.equal(existsSync(store), false);
  mkdirSync(store);
  const queue = join(store, "queued-restarts.json");
  const row = { project: "/fixture", botId: "test", terminal: "t5", created_ms: 1, options: { rateLimit: true } };
  const original = JSON.stringify([row]);
  writeFileSync(queue, original);
  assert.equal(hasRateLimitHold(dir, "t5", 1), true);
  assert.equal(hasRateLimitHold(dir, "t5", 2), false);
  assert.equal(readFileSync(queue, "utf8"), original);
  writeFileSync(queue, "[]");
  const attention = join(store, "attention.json");
  writeFileSync(attention, JSON.stringify({ items: [{ ...row, kind: "rate-limit", open: true }] }));
  assert.equal(hasRateLimitHold(dir, "t5", 1), true);
  assert.equal(hasRateLimitHold(dir, "t5", 2), false);
  writeFileSync(attention, "incomplete");
  assert.throws(() => hasRateLimitHold(dir, "t5", 1), /invalid attention/);
  writeFileSync(queue, "incomplete");
  assert.throws(() => hasRateLimitHold(dir, "t5", 1), /invalid restart queue/);
});

test("#1557 concurrent park sweeps share one watcher and one attention episode", async (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog("Try again later."));
  assert.equal(s.cli(["ls", "--json"]).code, 0);
  const sweeps = await Promise.all([s.cliAsync(["rate-limit", "--json"]), s.cliAsync(["rate-limit", "--json"])]);
  for (const sweep of sweeps) assert.equal(sweep.code, 0, sweep.err);
  assert.equal(sweeps.flatMap((r) => JSON.parse(r.out).attention).length, 1);
  const queue = JSON.parse(readFileSync(queueFileOf(s), "utf8"));
  assert.equal(queue.length, 1);
  assert.equal(openItems(s).length, 1);
  assert.equal(openItems(s)[0].id, queue[0].episode);
  assert.equal(s.calls().filter((call) => call.includes("--run-queued")).length, 1);
});

test("#1557 delivery checks a parked seat in its project home from a nested cwd", (t) => {
  const s = restartScene(t);
  const dir = join(s.project, ".herdr/app-home/automagik-herdr");
  const nested = join(s.project, "nested");
  mkdirSync(dir, { recursive: true });
  mkdirSync(nested);
  const st = s.hcState();
  const pane = st.terminals.find(row => row.address === "t5");
  pane.cwd = pane.foreground.cwd = nested;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const item = { kind: "rate-limit", open: true, terminal: "t5", created_ms: pane.created_ms };
  const record = join(dir, "attention.json");
  const put = row => writeFileSync(record, JSON.stringify({ items: [row] }));
  const status = () => s.cli(["delivery-status", "t5", "--json"], { env: { HERDR_APP_HOME: "" } });
  put(item);
  assert.deepEqual(status().json(), { terminal: "t5", held: true });
  put({ ...item, open: false });
  assert.deepEqual(status().json(), { terminal: "t5", held: false });
  put({ ...item, created_ms: pane.created_ms - 1 });
  assert.deepEqual(status().json(), { terminal: "t5", held: false });
  assert.equal(s.calls().some(words => words[0] === "send"), false);
});

test("#1208 restart --tree: a chosen-home worker that outlives the bot is not planned, not ended, and still runs (both agents)", (t) => {
  for (const agent of ["claude", "codex"]) {
    const s = restartScene(t, { extra: [chosenWorker("t7", { agent })] });
    const r = s.cli(["restart", "Genie", "--tree", "--json"]);
    assert.equal(r.code, 0, `${agent}: ${r.err}`);
    assert.deepEqual(r.json().helpers, [], `${agent}: nothing planned`);
    assert.equal(at(s.calls(), "kill", "t7"), -1, `${agent}: never ended`);
    assert.equal(runs(s).length, 1, `${agent}: only the bot's own replacement`);
    assert.deepEqual(["t5", "t7"].map((x) => s.hcState().terminals.find((y) => y.address === x)?.state), [undefined, "live"]);
  }
});

test("#1208 a chosen-home worker hc says would end with the bot refuses every restart before anything, --force and --tree included", (t) => {
  for (const die of [true, "missing"]) {
    for (const flags of [[], ["--force"], ["--tree"], ["--tree", "--force"]]) {
      const s = restartScene(t, { extra: [chosenWorker("t7", { die })] });
      const r = s.cli(["restart", "Genie", ...flags]);
      assert.equal(r.code, 1, `${die} ${flags}: ${r.err}`);
      assert.match(r.err, die === true ? /t7 is a worker on a chosen agent home that would end with its parent \(under t5\)\. Nothing was started or ended, --force included: end it with am worker kill t7 first/
        : /hc doesn't say whether t7, a worker on a chosen agent home, ends with its parent/);
      assert.deepEqual(runs(s), [], "nothing started");
      assert.equal(s.calls().some((c) => c[0] === "kill"), false, "nothing ended");
    }
  }
});

test("#1208 the walk goes to every depth: a chosen-home worker under a helper that ends with the bot refuses a plain --force", (t) => {
  const helper = { ...term("t7", { argv: ["codex"], app: "codex", parent: "t5", created: 2 }), die_with_parent: true };
  const s = restartScene(t, { extra: [helper, chosenWorker("t8", { parent: "t7", die: true, created: 3 })] });
  const r = s.cli(["restart", "Genie", "--force"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /t8 is a worker on a chosen agent home that would end with its parent \(under t5\)/);
  assert.deepEqual(runs(s), []);
  // One that outlives its own parent is no reason: the helper ends with the bot, the worker stays.
  const ok = restartScene(t, { extra: [helper, chosenWorker("t8", { parent: "t7", die: false, created: 3 })] });
  const done = ok.cli(["restart", "Genie", "--force"]);
  assert.equal(done.code, 0, done.err);
  assert.equal(ok.hcState().terminals.find((x) => x.address === "t8").state, "live");
});

test("#1208 a failed get of an intermediate helper still exposes its chosen descendants", (t) => {
  const helper = (address, parent) => ({ ...term(address, { argv: ["codex"], app: "codex", parent, created: 2 }), die_with_parent: true });
  for (const unreadable of ["t7", "t8"]) {
    for (const failure of [
      { failGet: [unreadable] },
      { failGet: [unreadable], failGetExit: 3 },
      { getReply: { [unreadable]: null } },
      { getReply: { [unreadable]: {} } },
    ]) {
      const s = restartScene(t, { extra: [helper("t7", "t5"), helper("t8", "t7"), chosenWorker("t9", { parent: "t8", die: true })] });
      writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), ...failure }));
      const r = s.cli(["restart", "Genie", "--force"]);
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, /t9 is a worker on a chosen agent home that would end with its parent \(under t5\)/);
      assert.equal(s.calls().some((c) => c[0] === "run" || c[0] === "kill"), false);
    }
  }
});

test("#1208 an address-only helper reply still exposes its chosen descendants", (t) => {
  const helper = (address, parent) => ({ ...term(address, { parent }), die_with_parent: true });
  for (const address of ["t7", "t8"]) {
    const s = restartScene(t, { extra: [helper("t7", "t5"), helper("t8", "t7"), chosenWorker("t9", { parent: "t8", die: true })] });
    writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), getReply: { [address]: { address } } }));
    const r = s.cli(["restart", "Genie", "--force"]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /t9 is a worker on a chosen agent home that would end with its parent \(under t5\)/);
    assert.equal(s.calls().some(([verb]) => verb === "run" || verb === "kill"), false);
  }
});

test("#1208 an incomplete descendant reply still protects the worker named by its argv", (t) => {
  for (const missingAddress of [false, true]) {
    const helper = { ...term("t7", { parent: "t5" }), die_with_parent: true };
    const worker = chosenWorker("t8", { parent: "t7", die: true });
    const s = restartScene(t, { extra: [helper, worker] });
    const get = { ...(missingAddress ? {} : { address: "t8" }), argv: worker.argv, die_with_parent: true };
    writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), getReply: { t8: get } }));
    const r = s.cli(["restart", "Genie", "--force"]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /t8 is a worker on a chosen agent home that would end with its parent \(under t5\)/);
    assert.equal(s.calls().some(([verb]) => verb === "run" || verb === "kill"), false);
  }
});

test("#1208 an ordinary forced restart makes one helper list call even when a direct helper is unreadable", (t) => {
  const s = restartScene(t, { extra: [{ ...term("t7", { parent: "t5" }), die_with_parent: true }] });
  const marker = join(s.root, "helper-looked-up");
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), failGet: ["t7"] }));
  // Fail an extra list between the helper get and the normal target recheck.
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1 $2" = "get t7" ]; then : > "${marker}"; fi
if [ "$1 $2" = "ls --label" ]; then rm -f "${marker}"; fi
if [ "$1 $2" = "ls --json" ] && [ -f "${marker}" ]; then echo "extra list" >&2; exit 1; fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.cli(["restart", "Genie", "--force", "--fresh", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  const calls = s.calls();
  const read = at(calls, "read", "t5");
  const recheck = calls.findIndex(([verb, opt], i) => i > read && verb === "ls" && opt === "--label");
  assert.ok(read >= 0 && recheck > read, JSON.stringify(calls));
  assert.equal(calls.slice(read, recheck).filter(([verb, opt]) => verb === "ls" && opt === "--json").length, 1);
  assert.equal(calls.slice(read, recheck).filter(([verb, address]) => verb === "get" && address === "t7").length, 1);
  assert.equal(s.hcState().terminals.some((x) => x.address === "t5"), false);
});

test("#1208 ordinary restart --tree omits a listed helper whose get returns JSON null", (t) => {
  const s = restartScene(t, { extra: [{ ...term("t7", { parent: "t5" }), die_with_parent: true }] });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), getReply: { t7: null } }));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.deepEqual(r.json().helpers, []);
  assert.equal(runs(s).length, 1);
  assert.deepEqual(s.calls().filter(([verb]) => verb === "kill"), [["kill", "t5", "--json"]]);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t7").state, "finished");
});

test("#1208 ordinary restart --tree omits a listed helper whose get exits 3 with internal", (t) => {
  const s = restartScene(t, { extra: [{ ...term("t7", { parent: "t5" }), die_with_parent: true }] });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), failGet: ["t7"], failGetExit: 3 }));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().terminal, "t100");
  assert.deepEqual(r.json().helpers, []);
  assert.equal(runs(s).length, 1);
  assert.deepEqual(s.calls().filter(([verb]) => verb === "kill"), [["kill", "t5", "--json"]]);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t7").state, "finished");
});

test("#1208 forced restart promotes an unresolved descendant and keeps refusing after its name changes", (t) => {
  const helper = { ...term("t7", { parent: "t5", created: 2 }), die_with_parent: true };
  const child = { ...term("t8", { parent: "t7", created: 3 }), name: "pending-worker", die_with_parent: true };
  const s = restartScene(t, { extra: [helper, child] });
  const intent = workerIntent({ launch: CHOSEN_LAUNCH, name: child.name, project: s.project, worktree: s.project,
    agent: "claude", agentHome: "/homes/b", at: Date.now() - 11 * 60_000 });
  const unresolved = { event: "unresolved", terminal: child.address, core: "fakecore0000", created_ms: null, launch: intent.launch };
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(ledgerPath(s.app), [intent, unresolved].map((row) => JSON.stringify(row) + "\n").join(""));
  const promoted = { ...unresolved, created_ms: child.created_ms };
  for (const name of [child.name, "renamed-worker"]) {
    const state = s.hcState();
    state.terminals.find((x) => x.address === child.address).name = name;
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const r = s.cli(["restart", "Genie", "--force"]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /t8 may be a worker still starting on a chosen agent home \(under t5\)/);
    assert.deepEqual(ledgerOf(s), [intent, unresolved, promoted]);
  }
  assert.equal(s.calls().some(([verb]) => verb === "run" || verb === "kill"), false);
});

test("#1208 a child hc can't read that this computer's ledger records as a chosen-home worker refuses the restart", (t) => {
  const s = restartScene(t, { extra: [{ ...term("t7", { argv: ["codex"], app: "codex", parent: "t5", created: 2 }), die_with_parent: true }] });
  const st = s.hcState();
  st.getReply = { t7: { address: "t7", created_ms: 2 } };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  writeFileSync(ledgerPath(s.app), `${JSON.stringify({ event: "start", kind: "worker", terminal: "t7", botId: ID.main, agent: "codex",
    created_ms: 2, core: "fakecore0000", agentHome: "/homes/b", launch: CHOSEN_LAUNCH })}\n`);
  const r = s.cli(["restart", "Genie", "--force"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /hc can't read t7, which this computer's ledger records as a worker on a chosen agent home/);
  assert.deepEqual(runs(s), []);
});

test("#1208 restart never replaces a pane that is a chosen-home worker, however it came to hold the bot", (t) => {
  for (const agent of ["claude", "codex"]) {
    const s = restartScene(t, { paneArgv: chosenPaneArgv(agent) });
    const r = s.cli(["restart", "Genie", "--fresh"]);
    assert.equal(r.code, 1, `${agent}: ${r.err}`);
    assert.match(r.err, /t5 is a worker on a chosen agent home; it can't be a Bot's seat\. Nothing was attached or started\./);
    assert.deepEqual(runs(s), []);
    assert.equal(s.calls().some((c) => c[0] === "kill"), false);
  }
});

test("#1208 local restart leaves a chosen worker found during readiness alone", (t) => {
  const s = restartScene(t);
  assert.equal(s.cli(["whois", "--bot", ID.main, "--json"]).code, 0);
  const before = readFileSync(attachFile(s.app), "utf8");
  const first = join(s.root, "initial-get");
  const chosen = join(s.root, "chosen-get.json");
  writeFileSync(first, "");
  writeFileSync(chosen, JSON.stringify({ ...term("t100", { cwd: s.project, created: 100 }), argv: chosenPaneArgv("claude") }));
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1 $2" = "get t100" ]; then
  if [ -f "${first}" ]; then rm -f "${first}"
  else
    "${process.execPath}" "${FAKE_HC}" "$@" >/dev/null || exit $?
    exec cat "${chosen}"
  fi
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const r = s.cli(["restart", "Genie", "--fresh"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /t100 is a worker on a chosen agent home; it can't be a Bot's seat/);
  assert.equal(readFileSync(attachFile(s.app), "utf8"), before);
  assert.deepEqual(ledgerOf(s), []);
  assert.equal(at(s.calls(), "kill"), -1);
  assert.deepEqual(s.hcState().terminals.map((x) => [x.address, x.state]), [["t5", "live"], ["t100", "live"]]);
});

test("#1208 restart --tree reports an ordinary live helper without created_ms as up", (t) => {
  const s = restartScene(t);
  const wt = join(s.root, "proj.worktrees", "dev");
  mkdirSync(wt, { recursive: true });
  const st = s.hcState();
  st.terminals.push({ ...term("t8", { bot: ID.dev, parent: "t5", cwd: wt }), die_with_parent: true, argv: ["claude"] });
  st.noCreated = ["t8"];
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.equal(s.cli(["whois", "--bot", ID.dev, "--json"]).json().terminal, "t8");

  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 1, r.err);
  const [helper] = r.json().helpers;
  assert.deepEqual([helper.bot, helper.terminal, helper.up, helper.error], [ID.dev, "t101", true,
    "its attach row wasn't written (hc get gave no created_ms for t101)"]);
  assert.equal(s.hcState().terminals.find((x) => x.address === "t101").state, "live");
  assert.equal(attachOf(s).some((row) => row.terminal === "t101"), false);
});

test("#1208 helper reruns read a replacement's project-home ledger at launch and during readiness", (t) => {
  for (const phase of ["launch", "poll"]) {
    const s = restartScene(t);
    const state = s.hcState();
    state.terminals.push({ ...term("t7", { cwd: s.project, parent: "t5", created: 2 }),
      labels: { bot: ID.cap, "agent.session": SID2 }, argv: ["claude"], die_with_parent: true });
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const latest = join(s.root, "helper-first-get");
    if (phase === "poll") writeFileSync(latest, "");
    const ledger = ledgerPath(join(s.project, ".herdr/app-home"));
    mkdirSync(dirname(ledger), { recursive: true });
    const reply = term("t101", { cwd: s.project, created: 3 });
    const ordinary = join(s.root, "helper-ordinary.json"), replacement = join(s.root, "helper-replacement.json");
    writeFileSync(ordinary, JSON.stringify({ ...reply, argv: ["claude"] }));
    writeFileSync(replacement, JSON.stringify(reply));
    const chosen = join(s.root, "helper-chosen.jsonl");
    writeFileSync(chosen, `${JSON.stringify({ event: "start", kind: "worker", terminal: "t101", core: "fakecore0000",
      created_ms: 3, agentHome: "/homes/b" })}\n`);
    exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1 $2" = "get t101" ]; then
  "${process.execPath}" "${FAKE_HC}" "$@" >/dev/null || exit $?
  if [ -f "${latest}" ]; then rm -f "${latest}"; exec cat "${ordinary}"; fi
  cp "${chosen}" "${ledger}"
  exec cat "${replacement}"
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
    const r = s.cli(["restart", "Genie", "--tree", "--json"]);
    assert.equal(r.code, 1, r.err);
    const [helper] = r.json().helpers;
    assert.equal(helper.bot, ID.cap);
    assert.equal(helper.up, false);
    assert.match(helper.error, /t101 is a worker on a chosen agent home/);
    assert.equal(at(s.calls(), "kill", "t101"), -1);
    assert.equal(s.hcState().terminals.find((pane) => pane.address === "t101").state, "live");
    assert.equal(attachOf(s).some((row) => row.terminal === "t101"), false);
  }
});

test("#1208 the one-time label import and restart's adoption never take a chosen-home worker as a bot's seat", (t) => {
  // The import: an ordinary labelled pane is imported, a chosen-home worker carrying a label isn't.
  const s = scene(t, { terminals: [] });
  s.seed(team());
  const st = s.hcState();
  st.terminals.push({ ...chosenWorker("t7", { parent: null }), labels: { bot: ID.main }, cwd: s.project, foreground: { argv: chosenPaneArgv("codex"), cwd: s.project } },
    { ...term("t6", { bot: ID.cap, cwd: s.project }), foreground: { argv: ["claude"], cwd: s.project } });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  assert.equal(s.cli(["ls"]).code, 0);
  const imported = attachOf(s);
  assert.deepEqual(imported.map((x) => [x.bot, x.terminal]), [[ID.cap, "t6"]]);
  // Adoption: a labelled pane no ledger proves is the bot, unless it is a chosen-home worker.
  const r = s.cli(["restart", "Genie", "--fresh"]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /t7 is a worker on a chosen agent home; it can't be a Bot's seat/);
  assert.deepEqual(attachOf(s), imported, "no row written");
  assert.deepEqual(runs(s), []);
});

test("#1208 label import leaves the bot unbound when its newest candidate has chosen proof", (t) => {
  const s = scene(t);
  s.seed(team());
  const ordinary = term("t6", { bot: ID.main, cwd: s.project, created: 6 });
  const chosen = term("t7", { bot: ID.main, cwd: s.project, created: 7 });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), terminals: [ordinary, chosen] }));
  const ledger = ledgerPath(join(s.project, ".herdr/app-home"));
  mkdirSync(dirname(ledger), { recursive: true });
  writeFileSync(ledger, `${JSON.stringify({ event: "start", kind: "worker", terminal: "t7", core: "fakecore0000",
    created_ms: 7, agentHome: "/homes/b" })}\n`, { mode: 0o600 });

  const r = s.cli(["ls"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(attachOf(s).map((row) => [row.bot, row.terminal]), []);
});

test("#1208 label import picks the newest ordinary pane before checking for a project", (t) => {
  const s = scene(t);
  s.seed(team());
  const unrelated = join(s.root, "unrelated");
  mkdirSync(unrelated);
  const other = scratchProject(unrelated, "other", { isGit: true, commit: true,
    bots: { version: 1, categories: [], bots: [bot(ID.cap, "main", { name: "Other" })] } });
  const older = term("t6", { bot: ID.main, cwd: s.project, created: 6 });
  const newer = term("t7", { bot: ID.main, cwd: other, created: 7 });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify({ ...s.hcState(), terminals: [older, newer] }));

  const r = s.cli(["ls", "--json"], { cwd: other });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(attachOf(s), []);
});

test("#1208 squad import dry-run leaves a pending worker's ledger byte-identical", (t) => {
  const pending = { ...term("t7", { bot: ID.main, created: 7 }), name: "pending-w", argv: chosenPaneArgv("claude") };
  const s = importScene(t, [pending]);
  const path = ledgerPath(s.app);
  const intent = workerIntent({ launch: CHOSEN_LAUNCH, name: pending.name, project: s.project, worktree: s.project,
    agent: "claude", agentHome: "/homes/b" });
  const before = `${JSON.stringify(intent)}\n`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, before, { mode: 0o600 });

  const r = s.cli(["import", "--from-hc", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json().dryRun, true);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(existsSync(attachFile(s.app)), false);

  const applied = s.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(applied.code, 0, applied.err);
  assert.deepEqual(attachOf(s), []);
  assert.deepEqual(ledgerOf(s), [intent, { event: "unresolved", terminal: "t7", core: "fakecore0000",
    created_ms: 7, launch: intent.launch }]);
});

test("#1208 squad import refuses a chosen pane before writing a new bot", (t) => {
  const chosen = { ...seat("t7", "runtime-cap", "runtime"), argv: chosenPaneArgv("claude") };
  const s = importScene(t, [chosen]);
  const before = readFileSync(s.botsPath, "utf8");

  const r = s.cli(["import", "--from-hc", "--apply", "--json"]);
  assert.equal(r.code, 1, r.err);
  assert.ok(r.json().conflicts.some((line) => /t7 .* is a worker on a chosen agent home/.test(line)));
  assert.deepEqual(r.json().attached, []);
  assert.equal(readFileSync(s.botsPath, "utf8"), before);
  assert.deepEqual(attachOf(s), []);
  assert.deepEqual(labelCalls(s.calls()), []);
});

test("#1208 the label import leaves out an argv-less labelled pane whose name a launch reserved minutes ago", (t) => {
  const s = scene(t, { terminals: [] });
  s.seed(team());
  const st = s.hcState();
  st.terminals.push({ ...term("t7", { bot: ID.main, cwd: s.project }), name: "pending-w" },
    { ...term("t6", { bot: ID.cap, cwd: s.project }), name: "old-w" });
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  mkdirSync(join(s.app, "automagik-herdr"), { recursive: true });
  const intent = (launch, name, at) => JSON.stringify({ event: "intent", kind: "worker", launch, name, project: s.project,
    worktree: s.project, agent: "claude", agentHome: "/homes/b", at });
  writeFileSync(ledgerPath(s.app), `${intent(CHOSEN_LAUNCH, "pending-w", Date.now() - 60_000)}\n`
    + `${intent("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "old-w", Date.now() - 11 * 60_000)}\n`);
  assert.equal(s.cli(["ls"]).code, 0);
  assert.deepEqual(attachOf(s).map((x) => [x.bot, x.terminal]), [[ID.cap, "t6"]], "the reservation older than ten minutes proves nothing");
});

test("#1208 replacing a stale park protects a watcher only with chosen-home evidence", (t) => {
  for (const identity of ["chosen", "another queue", "original"]) {
    const s = restartScene(t);
    setScreen(s, "t5", rateDialog("Try again later."));
    const first = s.cli(["rate-limit", "--json"]);
    assert.equal(first.code, 0, first.err);
    const file = queueFileOf(s);
    const [saved] = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify([{ ...saved, created_ms: 0 }]));
    const state = s.hcState();
    const watcher = state.terminals.find((x) => x.address === saved.watcher);
    if (identity === "chosen") watcher.argv = [...chosenPaneArgv("claude"), "--run-queued", saved.id];
    if (identity === "another queue") watcher.argv[watcher.argv.length - 1] = CHOSEN_LAUNCH;
    writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
    const r = s.cli(["rate-limit", "--json"]);
    assert.equal(r.code, 0, r.err);
    const [park] = JSON.parse(readFileSync(file, "utf8"));
    assert.notEqual(park.id, saved.id);
    assert.notEqual(park.watcher, saved.watcher);
    assert.equal(at(s.calls(), "kill", saved.watcher) >= 0, identity !== "chosen");
    assert.equal(s.hcState().terminals.find((x) => x.address === saved.watcher)?.state,
      identity === "chosen" ? "live" : undefined);
    if (identity === "chosen") assert.match(r.err, /Queued watcher .* was left as it is: it is a worker on a chosen agent home/);
  }
});

test("#1208 cancel ends an ordinary watcher with its label when hc omits argv", (t) => {
  const s = restartScene(t, { status: "working" });
  const queued = s.cli(["restart", "Genie", "--json"]);
  assert.equal(queued.code, 0, queued.err);
  const { watcher } = queued.json();
  const st = s.hcState();
  const pane = st.terminals.find((x) => x.address === watcher);
  assert.equal(pane.labels["herdr.queued-restart"], ID.main);
  delete pane.argv;
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));

  const canceled = s.cli(["restart", "--cancel", ID.main, "--json"]);
  assert.equal(canceled.code, 0, canceled.err);
  assert.deepEqual(canceled.json(), { id: ID.main, canceled: true, terminal: "t5" });
  assert.deepEqual(JSON.parse(readFileSync(queueFileOf(s), "utf8")), []);
  assert.deepEqual(s.calls().filter(([verb]) => verb === "kill"), [["kill", watcher, "--json"]]);
  assert.equal(s.hcState().terminals.some((x) => x.address === watcher), false);
  assert.doesNotMatch(canceled.err, /Queued watcher/);
});

test("#1208 --tree cleanup: a helper whose address now holds a chosen worker is treated as ended, never killed", (t) => {
  const { s } = treeScene(t);
  assert.equal(s.cli(["whois", "--bot", ID.main, "--json"]).code, 0, "the label import, done first");
  const first = join(s.root, "read-old-helper");
  const chosen = join(s.root, "chosen-helper.json");
  writeFileSync(first, "");
  writeFileSync(chosen, JSON.stringify({ ...term("t7", { cwd: s.project, created: 99 }), argv: chosenPaneArgv("claude") }));
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1 $2" = "get t7" ]; then
  if [ -f "${first}" ]; then rm -f "${first}"
  else
    "${process.execPath}" "${FAKE_HC}" "$@" >/dev/null || exit $?
    exec cat "${chosen}"
  fi
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const st = s.hcState();
  st.surviveParent = ["t7"];
  // t7 is read once as the tree's helper; every later look finds another terminal at its address.
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(st));
  const r = s.cli(["restart", "Genie", "--tree", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(at(s.calls(), "kill", "t7"), -1, "the pane at t7 now is not the helper: never killed");
  assert.equal(s.hcState().terminals.find((x) => x.address === "t7").state, "live");
  assert.deepEqual(r.json().helpers.map((h) => [h.replaced, h.up]), [["t7", true], ["t8", true]]);
});

test("restart --tree rechecks a surviving helper just before its fallback kill", (t) => {
  const { s } = treeScene(t);
  const state = s.hcState();
  state.surviveParent = ["t7"];
  state.afterKill = { terminal: "t7", patch: { reuseAfterGets: 1, reuseCreated: 99 } };
  writeFileSync(join(s.root, "hc.json"), JSON.stringify(state));
  const wait = join(s.root, "delay-first-helper-read");
  exe(join(s.root, "bin/hc"), `#!/bin/sh
if [ "$1 $2" = "kill t5" ]; then
  "${process.execPath}" "${FAKE_HC}" "$@" || exit $?
  touch "${wait}"
  exit
fi
exec "${process.execPath}" "${FAKE_HC}" "$@"
`);
  const checked = join(s.root, "helper-checked");
  const r = s.cli(["restart", "Genie", "--tree", "--fresh", "--json"], {
    env: runClock(checked, 5100, { args: ["get", "t7"], advance: true, after: wait }),
  });
  assert.ok(existsSync(checked));
  assert.equal(r.code, 0, r.err);
  const calls = s.calls();
  const killed = at(calls, "kill", "t5");
  assert.ok(killed >= 0);
  assert.equal(at(calls, "kill", "t7"), -1, "the new occupant of t7 must never be killed");
  const reads = calls.slice(killed + 1).filter(([op, pane]) => op === "get" && pane === "t7");
  assert.ok(reads.length > 1);
  const t7 = s.hcState().terminals.find((p) => p.address === "t7");
  assert.deepEqual([t7.state, t7.created_ms], ["live", 99]);
});

test("#1557 a managed Claude login can park without planning any replacement", (t) => {
  const { s, env } = managedTree(t, ["opaque-helper"]);
  setScreen(s, "t5", rateDialog());
  const sweep = s.cli(["rate-limit", "--json"], { env });
  assert.equal(sweep.code, 0, sweep.err);
  assert.equal(sweep.json().parked.length, 1);
  assert.equal(sweep.json().attention.length, 1);
  assert.equal(s.calls().filter(c => c[0] === "run").length, 1);
  assert.ok(s.calls().find(c => c[0] === "run").includes("--run-queued"));
  assert.deepEqual(s.calls().filter(c => c[0] === "kill" || c[0] === "send"), []);
});

function rateDueFixture(s) {
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"]).code, 0);
  seatTranscript(s, SID, [assistantUsage(5000)]);
}

const handoffAsks = (s) => s.calls().filter(c => c[0] === "send" && /^Context handoff /.test(c[2]));

test("#1557 an active watcher keeps its acknowledged ask through an unreadable tail and a blocked pane", async (t) => {
  const s = restartScene(t, { status: "working" });
  rateDueFixture(s);
  assert.equal(s.cli(["restart", "--due", "--json"]).json().queued.length, 1);
  const [queued] = savedRateQueue(s);
  const observe = (status, screen) => {
    const state = s.hcState();
    Object.assign(state.terminals[0], { status: { state: status }, screen });
    saveRateState(s, state);
  };
  observe("idle", "❯ ");
  const jump = join(s.root, "advance-handoff"), advanced = jump + ".applied";
  const clock = join(s.root, "handoff-clock.mjs");
  writeFileSync(clock, `
import { existsSync, writeFileSync } from "node:fs";
const now = Date.now.bind(Date);
if (process.argv[1] === ${JSON.stringify(CLI)}) {
  Date.now = () => {
    if (!existsSync(${JSON.stringify(jump)})) return now();
    if (!existsSync(${JSON.stringify(advanced)})) writeFileSync(${JSON.stringify(advanced)}, "");
    return now() + 2600;
  };
}
`);
  const running = s.cliAsync(["restart", ID.main, "--run-queued", queued.id, "--json"], {
    env: { AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "2500", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "15",
      AUTOMAGIK_HERDR_RATE_LIMIT_POLL_MS: "25", NODE_OPTIONS: `--import=${clock}` },
  });
  await waitUntil("the acknowledged ask", () => savedRateQueue(s)[0]?.handoffAsk);
  const [asked] = savedRateQueue(s);
  observe("idle", "");
  await waitUntil("an unreadable tail pausing the wait", () => savedRateQueue(s)[0]?.handoffAsk?.pausedAt);
  observe("blocked", rateDialog());
  await waitUntil("the blocked pane opening an episode", () => savedRateQueue(s)[0]?.episode);
  writeFileSync(jump, "");
  await waitUntil("the watcher passes the original ask deadline", () => existsSync(advanced));
  assert.equal(savedRateQueue(s)[0].handoffAsk.since, asked.handoffAsk.since);
  assert.equal(openItems(s).length, 1);
  assert.equal(handoffAsks(s).length, 1);
  writeWhole(queued.handoffFile, "Finish the acknowledged handoff.\n");
  observe("idle", "❯ ");
  const result = await running;
  assert.equal(result.code, 0, result.err);
  assert.equal(handoffAsks(s).length, 1);
  assert.deepEqual(savedRateQueue(s), []);
  assert.deepEqual(openItems(s), []);
  assert.ok(s.calls().some(c => c[0] === "send" && c[1] === JSON.parse(result.out).terminal && /acknowledged handoff/.test(c.at(-1))));
});

for (const status of ["working", "idle"]) {
  test(`#1557 a managed due ${status} seat stays on the measured project-home core despite a linked holder binding`, (t) => {
    const s = restartScene(t, { status });
    const owner = join(s.project, ".herdr/app-home");
    const localCtx = { HERDR_APP_HOME: owner };
    mkdirSync(join(owner, "mods/am-sidebar"), { recursive: true });
    writeFileSync(join(owner, "mods/am-sidebar/briefing.mjs"), "// fixture\n");
    assert.equal(s.cli(["attach", "Genie", "t5"], { env: localCtx }).code, 0);
    assert.equal(s.cli(["edit", "Genie", "--restart-at", "1000"], { env: localCtx }).code, 0);
    seatTranscript(s, SID, [assistantUsage(5000)]);
    const home = join(s.home, ".config/herdr-app");
    mkdirSync(dirname(attachFile(home)), { recursive: true });
    writeFileSync(attachFile(home), JSON.stringify({
      v: 1, event: "attach", bot: ID.main, project: s.project, terminal: "t23", core: "holder-core",
      machine: "h2", created_ms: 23, at: new Date().toISOString(), by: "start",
    }) + "\n");
    writeFileSync(join(home, "automagik-herdr/holders.json"), JSON.stringify({ holders: ["h2"] }));
    const state = s.hcState();
    state.machines = [{ id: "holder-core", name: "h2", state: "connected" }];
    state.terminals.push({ ...term("h2/t23", { bot: ID.main, cwd: s.project }), created_ms: 23 });
    const path = handoffFile({ ...s, app: owner }, ID.main);
    state.onSendWrite = { terminal: "t5", path, text: "Keep this handoff on its own core.\n" };
    saveRateState(s, state);
    const { env } = loginFixture(t, join(s.root, "acp", "cli-homes"), "claude");
    const result = s.cli(["restart", "--due", "--json"], { env: { ...env, HERDR_APP_HOME: "" } });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(result.json().failed, []);
    const calls = s.calls();
    assert.ok(calls.some(c => c[0] === "get" && c[1] === "h2/t23"), "the default view observed the other holder");
    assert.deepEqual(calls.filter(c => ["run", "kill", "exec", "send"].includes(c[0]) && (c.includes("--on") || c.includes("h2/t23"))), []);
    if (status === "working") {
      assert.equal(result.json().queued[0].terminal, "t5");
      assert.ok(watcherRuns(s)[0].includes(`HERDR_APP_HOME=${owner}`));
      assert.deepEqual(handoffAsks(s), []);
    } else {
      assert.equal(handoffAsks(s).length, 1);
      assert.equal(handoffAsks(s)[0][1], "t5");
      assert.ok(result.json().restarted[0].terminal);
    }
  });
}

test("#1557 a reused watcher address cannot keep a hold unwatched or be retired as its watcher", (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog());
  assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
  const [old] = savedRateQueue(s);
  const state = s.hcState();
  const reused = state.terminals.find(pane => pane.address === old.watcher);
  assert.equal(reused.created_ms, old.watcherCreatedMs);
  // Even a pane with the same label and name is a different launch.
  reused.created_ms += 1;
  saveRateState(s, state);
  assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
  const [current] = savedRateQueue(s);
  assert.equal(current.episode, old.episode);
  assert.notEqual(current.watcher, old.watcher);
  assert.equal(watcherRuns(s).length, 2);
  assert.equal(s.cli(["restart", "--cancel", ID.main, "--json"]).code, 0);
  assert.deepEqual(s.calls().filter(c => c[0] === "kill"), [["kill", current.watcher, "--json"]]);
  assert.equal(s.hcState().terminals.find(pane => pane.address === old.watcher).state, "live");
});

test("#1557 a live legacy handoff watcher is retired with its existing ask and file intact", async (t) => {
  const s = restartScene(t);
  rateDueFixture(s);
  const file = join(s.app, "automagik-herdr/handoff", `${ID.main}.md`);
  mkdirSync(dirname(file), { recursive: true });
  const legacy = { id: "legacy-live", botId: ID.main, botName: "Genie", project: s.project, terminal: "t5",
    created_ms: 1, reason: "due", options: { handoff: true, fresh: true, tree: true },
    watcher: "t88", at: new Date(Date.now() - 1000).toISOString() };
  writeWhole(queueFileOf(s), JSON.stringify([legacy]));
  const state = s.hcState();
  state.terminals.push({ address: "t88", state: "live", created_ms: 88, cwd: s.project,
    labels: { "herdr.queued-restart": ID.main },
    argv: [RUNTIME, CLI, "restart", ID.main, "--project", s.project, "--run-queued", legacy.id] });
  saveRateState(s, state);
  execFileSync(process.execPath, [FAKE_HC, "send", "t5", `Context handoff for Genie: write ${file}`], { env: s.env });
  writeFileSync(file, "Complete the legacy request.\n");
  setScreen(s, "t5", rateDialog());
  const sweep = s.cli(["rate-limit", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  const [successor] = savedRateQueue(s);
  assert.notEqual(successor.id, legacy.id, "the old watcher's cleanup only knows its previous id");
  assert.notEqual(successor.watcher, legacy.watcher);
  assert.equal(successor.handoffFile, file);
  assert.ok(successor.handoffAsk.pausedAt);
  assert.equal(s.hcState().terminals.some(pane => pane.address === legacy.watcher), false);
  setScreen(s, "t5", "❯ ");
  const result = await s.cliAsync(["restart", ID.main, "--run-queued", successor.id, "--json"]);
  assert.equal(result.code, 0, result.err);
  assert.equal(handoffAsks(s).length, 1);
  assert.ok(s.calls().some(c => c[0] === "send" && c[1] === JSON.parse(result.out).terminal && /legacy request/.test(c.at(-1))));
});

test("#1557 preview and execution both ask immediately for a recovered plain park", (t) => {
  const s = restartScene(t);
  rateDueFixture(s);
  setScreen(s, "t5", rateDialog());
  assert.equal(s.cli(["rate-limit", "--json"]).json().parked.length, 1);
  const bytes = readFileSync(queueFileOf(s));
  setScreen(s, "t5", "❯ ");
  const state = s.hcState();
  state.onSendWrite = { terminal: "t5", path: handoffFile(s, ID.main), text: "The recovered park can restart.\n" };
  saveRateState(s, state);
  const preview = s.cli(["restart", "--due", "--dry-run", "--json"]);
  assert.equal(preview.code, 0, preview.err);
  assert.equal(preview.json().due[0].action, "ask");
  assert.deepEqual(readFileSync(queueFileOf(s)), bytes);
  assert.deepEqual(handoffAsks(s), []);
  const active = s.cli(["restart", "--due", "--json"]);
  assert.equal(active.code, 0, active.err);
  assert.equal(active.json().restarted.length, 1);
  assert.deepEqual(active.json().queued, []);
  assert.equal(handoffAsks(s).length, 1);
});

for (const queueHome of ["default", "project"]) {
  test(`#1557 a forced restart closes the superseded episode from the ${queueHome} queue`, (t) => {
    // The recovered home also selects the default login. The old launch must prove that match.
    const s = restartScene(t, { paneArgv: ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR", "claude"] });
    const owner = join(s.project, ".herdr/app-home");
    const projectCtx = { HERDR_APP_HOME: owner };
    const implicit = { HERDR_APP_HOME: "" };
    const defaultHome = join(s.home, ".config/herdr-app");
    mkdirSync(join(owner, "mods/am-sidebar"), { recursive: true });
    writeFileSync(join(owner, "mods/am-sidebar/briefing.mjs"), "// fixture\n");
    assert.equal(s.cli(["attach", "Genie", "t5"], { env: projectCtx }).code, 0);
    const dir = queueHome === "default" ? defaultHome : owner;
    const store = join(dir, "automagik-herdr");
    const queue = join(store, "queued-restarts.json");
    if (queueHome === "default") {
      mkdirSync(store, { recursive: true });
      writeFileSync(queue, JSON.stringify([{ id: "legacy-default-park", botId: ID.main, project: s.project,
        botName: "Genie", terminal: "t5", created_ms: 1, watcher: null, options: { rateLimit: true } }]));
    }
    setScreen(s, "t5", rateDialog());
    const sweep = s.cli(["rate-limit", "--json"], { env: implicit });
    assert.equal(sweep.code, 0, sweep.err);
    const [park] = JSON.parse(readFileSync(queue, "utf8"));
    const result = s.cli(["restart", "Genie", "--force", "--json"], { env: implicit });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(JSON.parse(readFileSync(queue, "utf8")), []);
    const [item] = JSON.parse(readFileSync(join(store, "attention.json"), "utf8")).items;
    assert.equal(item.id, park.episode);
    assert.equal(item.open, false);
    for (const env of [implicit, projectCtx]) {
      const listed = s.cli(["ls", "--json"], { env });
      assert.equal(listed.code, 0, listed.err);
      assert.ok(!listed.out.includes(park.episode), "the superseded attention is absent");
    }
  });
}

test("#1557 a timed first read survives the untimed confirmation in the queue, attention and sweep", (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog());
  const state = s.hcState();
  state.onRead = { terminal: "t5", nth: 1, screen: rateDialog("Try again later.") };
  saveRateState(s, state);
  const result = s.cli(["rate-limit", "--json"]);
  assert.equal(result.code, 0, result.err);
  const [seen] = result.json().rate_limited;
  const [entry] = savedRateQueue(s);
  const [item] = openItems(s);
  assert.ok(seen.resets_at);
  assert.equal(entry.resets_at, seen.resets_at);
  assert.equal(item.resets_at, entry.resets_at);
  assert.ok(entry.wake_at);
  assert.equal(item.wake_at, entry.wake_at);
});

test("#1557 help and the pack README direct operators to the printed project-scoped handoff", (t) => {
  const s = restartScene(t);
  const help = s.cli(["restart", "--help"]);
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /the printed path under <app home>\/automagik-herdr\/handoff\/\s*<project hash>\/<bot>\.md/);
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /exact path printed by the command, under\s*`<app home>\/automagik-herdr\/handoff\/<project hash>\/<bot>\.md`/);
});

for (const first of ["handoff", "park"]) {
  test(`#1557 ${first}-first uses the same watcher through the replacement's first message`, async (t) => {
    const s = restartScene(t, { status: first === "handoff" ? "working" : "idle" });
    rateDueFixture(s);
    if (first === "handoff") {
      assert.equal(s.cli(["restart", "--due", "--json"]).json().queued.length, 1);
      const state = s.hcState();
      state.terminals[0].status = { state: "idle" };
      state.terminals[0].screen = rateDialog();
      saveRateState(s, state);
    } else {
      setScreen(s, "t5", rateDialog());
      assert.equal(s.cli(["rate-limit", "--json"]).json().parked.length, 1);
    }
    const [initial] = savedRateQueue(s);
    const next = first === "handoff" ? s.cli(["rate-limit", "--json"]) : s.cli(["restart", "--due", "--json"]);
    assert.equal(next.code, 0, next.err);
    const [held] = savedRateQueue(s);
    assert.equal(savedRateQueue(s).length, 1);
    assert.equal(held.id, initial.id);
    assert.equal(held.watcher, initial.watcher);
    assert.equal(held.options.handoff, true);
    assert.equal(held.episode, openItems(s)[0].id);
    assert.ok(held.wake_at);
    assert.deepEqual(handoffAsks(s), []);
    assert.equal(watcherRuns(s).length, 1);
    const readsBefore = s.calls().filter(c => c[0] === "read" && c[1] === "t5").length;
    const active = s.cliAsync(["restart", ID.main, "--run-queued", held.id, "--json"], {
      env: { AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "20000", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "15",
        AUTOMAGIK_HERDR_RATE_LIMIT_POLL_MS: "25" },
    });
    await waitUntil("the running watcher reads the dialog",
      () => s.calls().filter(c => c[0] === "read" && c[1] === "t5").length > readsBefore);
    assert.deepEqual(handoffAsks(s), []);
    setScreen(s, "t5", "❯ ");
    await waitUntil("the recovered seat's ask", () => handoffAsks(s).length === 1);
    writeWhole(held.handoffFile, "Finish the original handoff.\n");
    const result = await active;
    assert.equal(result.code, 0, result.err);
    assert.equal(handoffAsks(s).length, 1);
    assert.deepEqual(openItems(s), []);
    assert.deepEqual(savedRateQueue(s), []);
    assert.ok(s.calls().some(c => c[0] === "send" && c[1] === JSON.parse(result.out).terminal && /original handoff/.test(c.at(-1))));
  });
}

for (const afterReady of [false, true]) {
  test(`#1557 a dialog after the ${afterReady ? "handoff is ready" : "foreground ask"} preserves the ask and file`, async (t) => {
    const s = restartScene(t);
    rateDueFixture(s);
    const state = s.hcState();
    const path = handoffFile(s, ID.main);
    const text = "The first ask's response survives.\n";
    state.onSendWrite = { terminal: "t5", path, text };
    state.onRead = { terminal: "t5", afterSend: true, nth: 1, screen: rateDialog() };
    // In this case the foreground waiter sees the dialog before it has any file to accept.
    if (!afterReady) delete state.onSendWrite;
    saveRateState(s, state);
    const ran = s.cli(["restart", "--due", "--json"], {
      env: { AUTOMAGIK_HERDR_HANDOFF_WAIT_MS: "1200", AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "15" },
    });
    assert.equal(ran.code, 0, ran.err);
    assert.equal(ran.json().queued.length, 1);
    const [held] = savedRateQueue(s);
    assert.equal(held.handoffFile, path);
    assert.ok(held.handoffAsk.since);
    assert.ok(held.handoffAsk.pausedAt);
    assert.equal(handoffAsks(s).length, 1);
    assert.equal(watcherRuns(s).length, 1);
    assert.deepEqual(s.calls().filter(c => c[0] === "kill" || (c[0] === "run" && !c.includes("--run-queued"))), []);
    if (!afterReady) writeWhole(path, text);
    const clock = join(s.root, "handoff-clock.mjs");
    writeFileSync(clock, `const now = Date.now.bind(Date); Date.now = () => now() + 1250;\n`);
    assert.equal(s.calls().filter(c => c[0] === "send").length, 1, "no paste during the hold");
    setScreen(s, "t5", "❯ ");
    const active = await s.cliAsync(["restart", ID.main, "--run-queued", held.id, "--json"],
      { env: { AUTOMAGIK_HERDR_HANDOFF_POLL_MS: "15", NODE_OPTIONS: `--import=${clock}` } });
    assert.equal(active.code, 0, active.err);
    assert.equal(handoffAsks(s).length, 1);
    assert.ok(s.calls().some(c => c[0] === "send" && c[1] === JSON.parse(active.out).terminal && c.at(-1) === deliveredHandoff(text)));
  });
}

test("#1557 a legacy default-home queue keeps its row while its project-home owner has no launch-home word", async (t) => {
  const s = restartScene(t, { paneArgv: ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR", "claude"] });
  const owner = join(s.project, ".herdr/app-home");
  mkdirSync(owner, { recursive: true });
  const selected = { HERDR_APP_HOME: owner };
  assert.equal(s.cli(["attach", "Genie", "t5", "--json"], { env: selected }).code, 0);
  assert.ok(!s.hcState().terminals.find(row => row.address === "t5").argv?.some(word => word.startsWith("HERDR_APP_HOME=")));
  const implicit = { HERDR_APP_HOME: "" };
  const defaultHome = join(s.home, ".config/herdr-app");
  const queue = join(defaultHome, "automagik-herdr/queued-restarts.json");
  mkdirSync(dirname(queue), { recursive: true });
  const legacy = { id: "legacy-queue", botId: ID.main, botName: "Genie", project: s.project,
    terminal: "t5", created_ms: 1, reason: "working", options: { fresh: true }, watcher: null };
  writeFileSync(queue, JSON.stringify([legacy]));
  setScreen(s, "t5", rateDialog());
  const sweep = s.cli(["rate-limit", "--json"], { env: implicit });
  assert.equal(sweep.code, 0, sweep.err);
  const [held] = JSON.parse(readFileSync(queue, "utf8"));
  assert.equal(held.id, legacy.id);
  assert.equal(held.ownerHome, owner);
  assert.ok(held.episode);
  assert.equal(existsSync(join(owner, "automagik-herdr/queued-restarts.json")), false);
  const [run] = watcherRuns(s);
  assert.ok(run.includes(`HERDR_APP_HOME=${defaultHome}`));
  assert.deepEqual(s.cli(["restart", "--queued", "--json"], { env: implicit }).json().queued.map(row => row.id), [legacy.id]);
  const oldBytes = readFileSync(queue, "utf8");
  const state = s.hcState();
  state.failGet = ["t5"];
  saveRateState(s, state);
  assert.equal(s.cli(["rate-limit", "--json"], { env: implicit }).code, 0);
  assert.equal(readFileSync(queue, "utf8"), oldBytes);
  delete state.failGet;
  state.terminals[0].screen = "❯ ";
  saveRateState(s, state);
  const active = startRecordedWatcher(s, run);
  const code = await new Promise((done, reject) => {
    active.once("exit", done);
    active.once("error", reject);
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(readFileSync(queue, "utf8")), []);
  assert.equal(s.hcState().terminals.some(row => row.address === "t5"), false);
});

test("#1557 public previews retain the same handoff without repairing, pruning, logging or relabeling", (t) => {
  const s = restartScene(t);
  rateDueFixture(s);
  const file = queueFileOf(s);
  const entry = { id: "stale-handoff", botId: ID.main, botName: "Genie", project: s.project,
    terminal: "t5", created_ms: 1, watcher: "t999", reason: "due", options: { handoff: true } };
  writeFileSync(file, JSON.stringify([entry]));
  const bin = join(s.home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  const link = join(bin, "am");
  if (existsSync(link)) rmSync(link);
  const staleLink = join(s.app, "mods/am-sidebar/bin/automagik-herdr.mjs");
  mkdirSync(dirname(staleLink), { recursive: true });
  writeFileSync(staleLink, "// stale link target");
  writeFileSync(join(dirname(staleLink), "automagik-herdr"), "#!/bin/sh\nexit 0\n");
  symlinkSync(staleLink, link);
  const state = s.hcState();
  state.terminals[0].labels.role = "wrong-role";
  saveRateState(s, state);
  const watch = [file, join(s.app, "automagik-herdr/attach.jsonl"), attentionFileOf(s),
    ledgerPath(s.app), join(s.app, "automagik-herdr/actions.log")];
  const snapshot = () => watch.map(path => existsSync(path) ? readFileSync(path, "utf8") : null);
  const before = snapshot();
  const at = s.calls().length;
  for (const json of [false, true]) {
    const preview = s.cli(["restart", "--due", "--dry-run", ...(json ? ["--json"] : [])]);
    assert.equal(preview.code, 0, preview.err);
    if (json) assert.equal(preview.json().due[0].action, "retain-handoff");
    else assert.match(preview.out, /already queued for a handoff restart/);
  }
  setScreen(s, "t5", rateDialog());
  const rate = s.cli(["rate-limit", "--dry-run", "--json"]);
  assert.equal(rate.json().rate_limited[0].action, "retain-handoff");
  assert.match(s.cli(["rate-limit", "--dry-run"]).out, /would retain its recheck/);
  assert.equal(s.cli(["restart", "--due", "--dry-run", "--tree"]).code, 2);
  const failedRead = s.hcState();
  failedRead.fail = ["read"];
  saveRateState(s, failedRead);
  const failed = s.cli(["rate-limit", "--dry-run", "--json"]);
  assert.match(failed.json().notes.join(" "), /couldn't be read/);
  const dueFailedRead = s.cli(["restart", "--due", "--dry-run", "--json"]);
  assert.equal(dueFailedRead.code, 0, dueFailedRead.err);
  assert.match(dueFailedRead.json().notes.join(" "), /couldn't be read/);
  assert.equal(dueFailedRead.json().due[0].action, "retain-handoff");
  assert.deepEqual(snapshot(), before);
  assert.equal(realpathSync(link), staleLink);
  assert.deepEqual(s.calls().slice(at).filter(c => ["label", "send", "run", "kill", "keys", "attach"].includes(c[0])), []);
});

test("#1557 the watcher learns and rechecks the first deadline, then expiry retains one hold", async (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog("Try again later."));
  assert.equal(s.cli(["rate-limit", "--json"], { env: { AUTOMAGIK_HERDR_RATE_LIMIT_GRACE_MS: "0" } }).code, 0);
  const [initial] = savedRateQueue(s);
  setScreen(s, "t5", rateDialog("Your limit resets in 1 second."));
  const before = s.calls().length;
  const run = s.cliAsync(["restart", ID.main, "--run-queued", initial.id, "--json"], { env: {
    AUTOMAGIK_HERDR_RATE_LIMIT_GRACE_MS: "0", AUTOMAGIK_HERDR_RATE_LIMIT_POLL_MS: "50",
    AUTOMAGIK_HERDR_QUEUE_MAX_MS: "1000",
  } });
  await waitUntil("the watcher learns the reset", () => savedRateQueue(s)[0]?.wake_at && openItems(s)[0]?.wake_at);
  const learned = savedRateQueue(s)[0];
  assert.equal(openItems(s)[0].resets_at, learned.resets_at);
  assert.equal(openItems(s)[0].wake_at, learned.wake_at);
  const count = () => s.calls().slice(before).filter(c => c[0] === "read" && c[1] === "t5").length;
  await waitUntil("the wake time", () => Date.now() >= Date.parse(learned.wake_at));
  const previous = count();
  await waitUntil("a watcher read at the wake", () => count() > previous);
  const admitted = savedRateQueue(s)[0];
  admitted.wake_at = new Date(Date.now() - 121_000).toISOString();
  writeWhole(queueFileOf(s), JSON.stringify([admitted]));
  assert.equal((await run).code, 0);
  assert.equal(savedRateQueue(s)[0].episode, initial.episode);
  assert.equal(savedRateQueue(s)[0].watcher, null);
  assert.equal(s.cli(["restart", "--queued", "--json"]).json().queued.length, 1);
  setScreen(s, "t5", rateDialog("Your limit resets in 3 hours."));
  const scans = await Promise.all([s.cliAsync(["rate-limit", "--json"]), s.cliAsync(["rate-limit", "--json"])]);
  assert.ok(scans.every(r => r.code === 0));
  const [recoveredWatcher] = savedRateQueue(s);
  assert.equal(recoveredWatcher.episode, initial.episode);
  assert.equal(recoveredWatcher.resets_at, learned.resets_at);
  assert.equal(watcherRuns(s).length, 2);
  const previousInvocation = { AUTOMAGIK_HERDR_QUEUE_INVOCATION: initial.invocation };
  assert.equal(s.cli(["restart", ID.main, "--run-queued", initial.id], { env: previousInvocation }).code, 0);
  assert.deepEqual(savedRateQueue(s), [recoveredWatcher]);
  const ls = s.cli(["ls", "--json"]).json().projects[0].bots.find(row => row.id === ID.main);
  const show = s.cli(["show", "Genie", "--json"]).json();
  assert.equal(ls.rate_limited.resets_at, learned.resets_at);
  assert.equal(show.rate_limited.resets_at, learned.resets_at);
  assert.ok(scans.every(r => JSON.parse(r.out).rate_limited[0].resets_at === learned.resets_at));
});

test("#1557 a healthy sweep retires episode A before B and a late positive cannot recreate it", (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog("Your limit resets in 1 hour."));
  assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
  const [a] = savedRateQueue(s);
  setScreen(s, "t5", "❯ ");
  assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
  assert.deepEqual(savedRateQueue(s), []);
  const state = s.hcState();
  state.terminals[0].screen = rateDialog();
  state.onRead = { terminal: "t5", nth: 1, screen: "❯ " };
  saveRateState(s, state);
  assert.equal(s.cli(["rate-limit", "--json"]).json().parked.length, 0);
  assert.deepEqual(savedRateQueue(s), []);
  setScreen(s, "t5", rateDialog("Your limit resets in 3 hours."));
  assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
  const [b] = savedRateQueue(s);
  assert.notEqual(b.episode, a.episode);
  assert.notEqual(b.wake_at, a.wake_at);
  assert.deepEqual(attentionItems(s).map(row => [row.id, row.open]), [[a.episode, false], [b.episode, true]]);
  assert.equal(s.cli(["restart", ID.main, "--run-queued", a.id]).code, 0);
  assert.deepEqual(savedRateQueue(s), [b]);
  assert.equal(s.cli(["restart", "--cancel", ID.main]).code, 0);
  assert.deepEqual(openItems(s), []);
});

test("#1557 a delayed healthy response for A cannot close B", async (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog("Your limit resets in 1 hour."));
  assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
  const [a] = savedRateQueue(s);
  const release = join(s.root, "release-healthy-read");
  const state = s.hcState();
  state.terminals[0].screen = "❯ ";
  state.pauseReadReply = { terminal: "t5", release };
  saveRateState(s, state);
  const stale = s.cliAsync(["rate-limit", "--json"]);
  let b;
  try {
    await waitUntil("the delayed read", () => existsSync(`${release}.ready`));
    assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
    setScreen(s, "t5", rateDialog("Your limit resets in 3 hours."));
    assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
    [b] = savedRateQueue(s);
    assert.notEqual(a.episode, b.episode);
  } finally {
    writeFileSync(release, "");
    assert.equal((await stale).code, 0);
  }
  assert.deepEqual(savedRateQueue(s), [b]);
  assert.equal(openItems(s)[0].id, b.episode);
});

test("#1557 a missing watcher reply retains the hold and a later sweep attaches only once", (t) => {
  const s = restartScene(t);
  setScreen(s, "t5", rateDialog());
  const state = s.hcState();
  // The fake saves a launched pane but drops the RPC address. A named watcher can be recovered.
  state.runNoAddress = true;
  saveRateState(s, state);
  const first = s.cli(["rate-limit", "--json"]);
  assert.equal(first.code, 0, first.err);
  const [row] = savedRateQueue(s);
  assert.ok(row.episode);
  assert.equal(openItems(s)[0].id, row.episode);
  assert.equal(s.cli(["rate-limit", "--json"]).code, 0);
  assert.equal(watcherRuns(s).length, 1);
  assert.equal(savedRateQueue(s)[0].episode, row.episode);
});

test("#1557 two real clone projects retain their own handoff paths, queues and failure rows", (t) => {
  const s = restartScene(t);
  const checkout = join(s.root, "clone");
  execFileSync(REAL_GIT, ["clone", "--quiet", s.project, checkout]);
  mkdirSync(join(checkout, ".herdr"), { recursive: true });
  writeFileSync(join(checkout, ".herdr/bots.json"), readFileSync(s.botsPath));
  const defaultHome = join(s.home, ".config/herdr-app");
  const owner = join(checkout, ".herdr/app-home");
  const implicit = { HERDR_APP_HOME: "" };
  const clone = { HERDR_APP_HOME: owner };
  mkdirSync(join(owner, "automagik-herdr"), { recursive: true });
  writeFileSync(join(owner, "automagik-herdr/attach.jsonl"), "");
  const state = s.hcState();
  state.terminals.push(term("t6", { bot: ID.main, cwd: checkout, status: "idle" }));
  state.terminals[1].foreground.cwd = checkout;
  state.terminals[1].labels["agent.session"] = SID;
  saveRateState(s, state);
  const attach = (project, terminal, env) => s.cli(["attach", "Genie", terminal, "--project", project], { env });
  for (const [project, terminal, env] of [[s.project, "t5", implicit], [checkout, "t6", clone]]) {
    const attached = attach(project, terminal, env);
    assert.equal(attached.code, 0, attached.err);
  }
  writeFileSync(join(defaultHome, PROJECTS_FILE), JSON.stringify([s.project, checkout]));
  for (const [project, env] of [[s.project, implicit], [checkout, clone]]) {
    const edited = s.cli(["edit", "Genie", "--restart-at", "1000", "--project", project], { env });
    assert.equal(edited.code, 0, edited.err);
  }
  seatTranscript(s, SID, [assistantUsage(5000)]);
  seatTranscript({ ...s, project: checkout }, SID, [assistantUsage(5000)]);
  const paths = [defaultHome, owner].map((app, i) => handoffFile({ ...s, app, project: i === 0 ? s.project : checkout }, ID.main));
  for (const path of paths) mkdirSync(path, { recursive: true }); // Each project fails to open only its own path.
  const due = s.cli(["restart", "--due", "--all", "--json"], { env: implicit });
  assert.equal(due.code, 1, due.err);
  assert.equal(due.json().failed.length, 2);
  const failures = s.cli(["restart", "--queued", "--json"], { env: implicit }).json().handoff_failures;
  assert.deepEqual(failures.map(row => row.handoff).sort(), paths.sort());
  assert.deepEqual(new Set(failures.map(row => row.project)), new Set([s.project, checkout]));
  // Only the first checkout can park. Text must still mention the clone retaining its operation.
  const cloneQueue = join(owner, "automagik-herdr/queued-restarts.json");
  writeFileSync(cloneQueue, JSON.stringify([{ id: "clone-handoff", project: checkout, botId: ID.main, botName: "Genie",
    terminal: "t6", created_ms: state.terminals[1].created_ms, reason: "due", options: { handoff: true }, watcher: null }]));
  setScreen(s, "t5", rateDialog());
  setScreen(s, "t6", rateDialog());
  const rate = s.cli(["rate-limit", "--all"], { env: implicit });
  assert.equal(rate.code, 0, rate.err);
  assert.match(rate.out, /Genie .* at t6: blocked on the rate-limit dialog/);
  assert.match(rate.out, /Genie: parked/);
  assert.equal(s.cli(["restart", "--cancel", ID.main, "--project", checkout], { env: implicit }).code, 0);
  const still = s.cli(["restart", "--queued", "--json"], { env: implicit }).json().queued;
  assert.deepEqual(still.map(row => row.project), [s.project]);
});

test("#1557 ambiguous label-only ownership creates no park or attention", (t) => {
  const s = restartScene(t);
  const state = s.hcState();
  state.terminals.push(term("t6", { bot: ID.main, cwd: s.project, created: 2 }));
  for (const pane of state.terminals) pane.screen = rateDialog();
  saveRateState(s, state);
  const result = s.cli(["rate-limit", "--json"]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.json().notes.join(" "), /duplicate live labels/);
  assert.equal(existsSync(queueFileOf(s)), false);
  assert.equal(existsSync(attentionFileOf(s)), false);
  assert.deepEqual(watcherRuns(s), []);
});

test("#1557 a held restart keeps its operation through helper contention after recovery", async (t) => {
  const s = restartScene(t, { status: "working" });
  attachSeat(s, "Genie", "t5");
  assert.equal(s.cli(["restart", "Genie", "--json"]).json().queued, true);
  const state = s.hcState();
  state.terminals[0].screen = rateDialog();
  state.terminals[0].status = { state: "idle" };
  saveRateState(s, state);
  const sweep = s.cli(["rate-limit", "--json"]);
  assert.equal(sweep.code, 0, sweep.err);
  const [held] = savedRateQueue(s);
  assert.ok(held.episode);
  const recovered = s.hcState();
  recovered.terminals[0].screen = "❯ ";
  recovered.terminals.push({ ...term("t8", { parent: "t5", cwd: s.project }), die_with_parent: true });
  saveRateState(s, recovered);
  const helperWaitMs = 50;
  let earlyExit;
  const run = s.cliAsync(["restart", ID.main, "--run-queued", held.id, "--json"], {
    env: { AUTOMAGIK_HERDR_QUEUE_POLL_MS: String(2 * helperWaitMs),
      AUTOMAGIK_HERDR_QUEUE_HELPER_WAIT_MS: String(helperWaitMs) },
  });
  run.then((result) => { earlyExit = result; });
  await waitUntil("the watcher closes its hold", () => !openItems(s).length);
  // The second check follows a poll longer than the helper limit. The third proves the
  // watcher completed that check and kept waiting while the helper was still live.
  await waitUntil("the watcher keeps polling the live helper past its wait limit", () =>
    earlyExit || s.calls().filter(([verb, target]) => verb === "get" && target === "t8").length >= 3);
  assert.equal(earlyExit, undefined, earlyExit?.err);
  assert.equal(savedRateQueue(s)[0].id, held.id);
  assert.equal(s.calls().some(args => args[0] === "run" && !args.includes("--run-queued")), false);
  const unblocked = s.hcState();
  unblocked.terminals.find(pane => pane.address === "t8").state = "finished";
  saveRateState(s, unblocked);
  const result = await run;
  assert.equal(result.code, 0, result.err);
  assert.equal(JSON.parse(result.out).replaced, "t5");
  assert.deepEqual(savedRateQueue(s), []);
});
