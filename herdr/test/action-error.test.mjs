import { test } from "node:test";
import assert from "node:assert/strict";
import { actionError } from "../mods/am-sidebar/actionError.js";
import { restartAnswer } from "../mods/am-sidebar/restart.js";

const stack = "am: Error: launch failed\n    at launchRun (models.js:508:3)\n    at main (cli.mjs:42:1)";
test("a bot refusal keeps its recovery instructions across sentences", () => {
  const refusal = "This bot is already running. Open its pane before trying again.";
  assert.equal(actionError(`am: ${refusal}\n    at launchRun (models.js:508:3)`), refusal);
  assert.equal(actionError(refusal.replace(" Open", "\nOpen")), refusal.replace(" Open", "\nOpen"));
});

test("bot action errors show the diagnostic without a stack frame or a fictional log", () => {
  for (const error of [stack, new Error("launch failed"), "TypeError: launch failed\n    at main (cli.mjs:42:1)"]) {
    const message = actionError(error, "Restart");
    assert.equal(message, "launch failed.");
    assert.equal(actionError(message, "Restart"), message);
  }
  assert.equal(restartAnswer({ code: 1, err: stack }).refused, "launch failed.");
  assert.equal(actionError("\n    at main (cli.mjs:42:1)", "Start"), "Start failed.");
  assert.equal(actionError("The command selects a different Hermes profile; match --profile to the bot's pairing."),
    "The command selects a different Hermes profile; match --profile to the bot's pairing.");
  assert.equal(actionError("Hermes isn't installed on this computer."), "Hermes isn't installed on this computer.");
});
