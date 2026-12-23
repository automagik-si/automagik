// The agent row's menu as data (rowMenu.js): its rows for every kind of row and status, the one
// question before anything that costs something, the popup's height and the keyboard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MENU_PADDING, ROW_HEIGHT, RULE_HEIGHT, REMOTE_PIN, UPDATES, answerFlags, askable, firstRow, itemsHeight, manageItems, menuHeight, menuItems,
  menuKey, questionItems, questionText, stepItems, textLines, updateItems } from "../mods/am-sidebar/rowMenu.js";

const shape = (items) => items.map((i) => (i.rule ? "-" : i.text !== undefined ? `"${i.text}"` : i.label));
const ids = (items) => items.filter((i) => i.id).map((i) => i.id);
const agent = { kind: "agent", terminal: "t9", name: "fix-login", agent: "claude", status: "idle", tab: true, folder: "/work/app", finder: "Reveal in Finder" };
const bot = { ...agent, kind: "bot", name: "Reviewer", bound: true };
const lab = { machine: "build-box", terminal: "build-box/t4", folder: null };

const SAFE = { working: "cancel", unknown: "cancel", blocked: "show" };

test("a pure file: it imports nothing", () => {
  assert.doesNotMatch(readFileSync(new URL("../mods/am-sidebar/rowMenu.js", import.meta.url), "utf8"), /^import /m);
});

for (const [name, row, expected] of [
  ["a plain local agent", agent, ["Restart", "Update Claude Code…", "-", "Mark as unread", "Pin to the top", "Rename tab", "-",
    "Copy address", "Open in VS Code", "Reveal in Finder", "-", "Link as bot…", "-", "Close"]],
  ["a linked bot", bot, ["Restart", "Update Claude Code…", "-", "Mark as unread", "Pin to the top", "Rename tab", "-",
    "Copy address", "Open in VS Code", "Reveal in Finder", "-", "Manage bot…", "-", "Stop bot"]],
  ["a bot whose restart is queued", { ...bot, queued: true, status: "working" }, ["Cancel queued restart", "Update Claude Code…", "-", "Pin to the top", "Rename tab", "-",
    "Copy address", "Open in VS Code", "Reveal in Finder", "-", "Manage bot…", "-", "Stop bot"]],
  ["a stopped bot", { kind: "stopped", name: "Reviewer", agent: "claude" }, ["Start", "-", "Manage bot…"]],
  ["a stopped bot beside a pane it can take", { kind: "stopped", name: "Reviewer", linkable: true }, ["Start", "-", "Manage bot…", "-", "Link focused pane"]],
  ["a planned bot", { kind: "stopped", name: "Later", planned: true, linkable: true }, ["Manage bot…"]],
  ["a remote agent", { ...agent, ...lab }, ["Restart", "Update Claude Code…", "-", "Mark as unread", "Pin to the top", "Rename tab", "-",
    "Copy address", "-", "Close"]],
  ["a remote bot", { ...bot, ...lab }, ["Restart", "Update Claude Code…", "-", "Mark as unread", "Pin to the top", "Rename tab", "-",
    "Copy address", "-", "Manage bot…", "-", "Stop bot"]],
  ["an agent on an offline machine", { ...agent, ...lab, offline: true }, ['"build-box is offline"', "-", "Copy address", "Pin to the top"]],
  ["a bot on an offline machine", { ...bot, ...lab, offline: true, pinned: true }, ['"build-box is offline"', "-", "Copy address", "Unpin", "-", "Manage bot…"]],
  ["a helper", { kind: "helper", terminal: "t1b", name: "tests", agent: "codex", status: "working" }, ["Show", "Restart", "-", "Copy address", "-", "Close"]],
  ["an agent with no update command, no tab and no folder", { ...agent, agent: "hermes", tab: false, folder: null },
    ["Restart", "-", "Mark as unread", "Pin to the top", "-", "Copy address", "-", "Link as bot…", "-", "Close"]],
]) test(`the menu of ${name}`, () => assert.deepEqual(shape(menuItems(row)), expected));

test("read, unread and pin follow the row's own state; only an idle agent can be marked", () => {
  const has = (row, id) => ids(menuItems({ ...agent, ...row })).includes(id);
  assert.ok(has({ status: "done" }, "unread"));
  for (const status of ["working", "blocked", "unknown", null]) assert.ok(!has({ status }, "unread"), String(status));
  assert.ok(has({ unread: true, status: "working" }, "read"));
  assert.ok(has({ pinned: true }, "unpin") && !has({ pinned: true }, "pin"));
  assert.equal(has({ ...lab }, "pin"), REMOTE_PIN);
  assert.ok(!has({ ...lab, pinnable: false }, "pin"), "a place that takes no pin offers none");
});

test("the copied address is short here and names its machine elsewhere", () => {
  const copy = (row) => menuItems(row).find((i) => i.id === "copy");
  assert.equal(copy(agent).hint, "t9");
  assert.equal(copy({ ...agent, ...lab }).hint, "", "build-box/t4 is too long for a hint; the row copies it whole");
});

test("Update names each agent that has a command of its own, and no other", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(UPDATES).map(([k, u]) => [k, u.command.join(" ")])),
    { claude: "claude update", codex: "codex update", antigravity: "agy update", grok: "grok update", omp: "omp update", kimi: "kimi upgrade" });
  for (const key of Object.keys(UPDATES)) assert.ok(ids(menuItems({ ...agent, agent: key })).includes("update"), key);
  for (const key of [null, "toString", "dsh-tui"]) assert.ok(!ids(menuItems({ ...agent, agent: key })).includes("update"), String(key));
});

test("Manage bot…: a second step, without what cannot apply", () => {
  assert.deepEqual(shape(manageItems(bot)), ["Reviewer", "-", "New conversation", "Switch agent or model…", "Edit bot…", "History…", "-", "Unlink pane", "Delete bot…"]);
  assert.deepEqual(shape(manageItems({ ...bot, kind: "stopped", bound: false })), ["Reviewer", "-", "Switch agent or model…", "Edit bot…", "History…", "-", "Delete bot…"]);
  assert.deepEqual(shape(manageItems({ ...bot, paired: true })), ["Reviewer", "-", "Edit bot…", "History…", "-", "Unlink pane", "Delete bot…"]);
  assert.deepEqual(shape(manageItems({ ...bot, ...lab, offline: true })), ["Reviewer", "-", "History…"]);
});

test("N4: a busy terminal is asked about once, the safe row first and preselected", () => {
  for (const what of ["restart", "close", "stop"]) for (const [status, code] of [["working", "working"], ["blocked", "blocked"], ["unknown", "status-unknown"]]) {
    const row = what === "stop" ? bot : agent;
    const items = questionItems(what, row, { reasons: [code] });
    assert.equal(items[firstRow(items)].id, SAFE[status], `${what} ${status}`);
    assert.equal(items.filter((i) => i.text !== undefined).length, 1, "one question");
    assert.equal(ids(items).filter((id) => id === "now").length, 1);
    assert.ok(ids(items).includes("cancel"));
  }
});

test("the questions' words", () => {
  const at = (what, facts, row = agent) => shape(questionItems(what, row, facts));
  assert.deepEqual(at("restart", { reasons: ["working"] }, bot),
    ["Restart Reviewer?", '"It is working. Restarting now cuts its turn."', "-", "When it is idle", "Restart now", "Cancel"]);
  assert.deepEqual(at("restart", { reasons: ["blocked"] }),
    ["Restart fix-login?", '"It is waiting for your answer. The question is lost."', "-", "Show the question", "Restart now", "Cancel"]);
  assert.deepEqual(at("restart", { reasons: ["working"] }),
    ["Restart fix-login?", '"It is working. Restarting now cuts its turn."', "-", "Cancel", "Restart now"], "only a bot's restart has a queue");
  assert.deepEqual(at("close", { reasons: ["shell-has-children"], program: "npm" }),
    ["Close fix-login?", '"npm is still running here."', "-", "Cancel", "Close now"]);
  assert.equal(questionText("restart", { reasons: ["no-session"] }), "This agent cannot resume. Restart starts a new conversation.");
  assert.equal(questionText("stop", { reasons: ["helpers"], helpers: 2 }), "2 helpers will end too.");
  assert.equal(questionText("close", { reasons: ["helpers", "working"], helpers: 1 }), "It is working. Closing now cuts its turn. 1 helper will end too.");
  assert.ok(!ids(questionItems("restart", bot, { reasons: ["working", "helpers"], helpers: 1 })).includes("when-idle"), "the queue would wait on the helpers for good");
});

test("the answer passes on exactly what was asked about", () => {
  assert.deepEqual(answerFlags({ reasons: ["working", "helpers"], helpers: 2 }), { force: true, fresh: false, helpers: 2 });
  assert.deepEqual(answerFlags({ reasons: ["no-session"] }), { force: false, fresh: true, helpers: 0 });
  assert.deepEqual(answerFlags({ reasons: ["pinned"] }), { force: false, fresh: false, helpers: 0 });
  assert.ok(askable(["working", "no-session"]));
  for (const reasons of [[], ["pane-changed"], ["working", "start-failed"]]) assert.ok(!askable(reasons), reasons.join());
});

test("Update's step says it changes the program, not one conversation", () => {
  assert.deepEqual(shape(updateItems({ ...agent, computer: "on this Mac" }, "2.4.1")),
    ["Update Claude Code", '"2.4.1 on this Mac. Running agents keep it until they restart."', "-", "Update", "Update, then restart this one"]);
  assert.match(shape(updateItems({ ...agent, ...lab }, "2.4.1"))[1], /^"2\.4\.1 on build-box\./);
  assert.match(shape(updateItems(agent, null))[1], /^"Reading the version/);
  assert.match(shape(updateItems(agent, ""))[1], /could not be read\./);
});

test("the popup opens at the height of its tallest step, so no step needs it to grow", () => {
  assert.equal(itemsHeight(menuItems(agent)), MENU_PADDING + ROW_HEIGHT * 10 + RULE_HEIGHT * 4);
  assert.equal(itemsHeight(manageItems(bot)), 10 + 31 * 7 + 9 * 2);
  for (const row of [agent, bot, { ...bot, queued: true }, { ...agent, ...lab }, { ...agent, ...lab, offline: true }, { kind: "stopped", name: "Reviewer" },
    { kind: "helper", terminal: "t1", name: "tests" }]) {
    const tallest = menuHeight(row);
    for (const items of [menuItems(row), manageItems(row), updateItems(row, "2.4.1"), stepItems("menu", row, { say: "Nothing was done. The Automagik sidebar is not on screen." }),
      ...["restart", "close", "stop"].flatMap((what) => [["working", "helpers"], ["blocked", "helpers"], ["no-session"], ["shell-has-children", "pinned"]]
        .map((reasons) => stepItems(what, row, { facts: { reasons, helpers: 12, program: "npm" } })))]) {
      assert.ok(itemsHeight(items) <= tallest, `${row.kind}: ${shape(items)[0]} ${itemsHeight(items)} > ${tallest}`);
    }
  }
  assert.equal(textLines("one"), 1);
  assert.ok(textLines("It is working. Restarting now cuts its turn.") >= 2);
});

test("the keyboard: ↑ and ↓ wrap past rules and text, Enter runs, Esc goes back and then closes", () => {
  const items = menuItems(agent), last = items.length - 1;
  assert.equal(firstRow(items), 0);
  assert.deepEqual(menuKey("down", items, 1), { at: 3 }, "past the rule");
  assert.deepEqual(menuKey("down", items, last), { at: 0 });
  assert.deepEqual(menuKey("up", items, 0), { at: last });
  assert.deepEqual(menuKey("enter", items, 1), { run: "update" });
  assert.deepEqual(menuKey("escape", items, 0, true), { close: true });
  const manage = manageItems(bot);
  assert.equal(manage[firstRow(manage)].id, "fresh", "a step opens on its first action, not on the way back");
  assert.deepEqual(menuKey("escape", manage, 2, false), { back: true });
  assert.deepEqual(menuKey("up", manage, 2), { at: 0 });
  assert.equal(menuKey("a", items, 0), null);
  assert.equal(menuKey("enter", [{ text: "x" }], 0), null);
});
