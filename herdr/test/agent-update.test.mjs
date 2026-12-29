// `am agent update` (agentUpdate.mjs) and what the menu says of it (paneActions.js): an update is
// reported only when the program's version was read before and after and differs. Programs are
// stand-ins; no real update runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UPDATE_MS, lastLine, updateAgent, versionOf } from "../mods/am-sidebar/agentUpdate.mjs";
import { updateText, updateToast, versionChanged } from "../mods/am-sidebar/paneActions.js";
import { UPDATES } from "../mods/am-sidebar/rowMenu.js";
import { exe, scene } from "./cli-test-helpers.mjs";

/** A program whose `--version` answers come from `versions` in turn, and whose update answers `update`. */
function program(versions, update = {}) {
  const calls = [];
  const left = [...versions];
  return { calls, io: { run: async (argv, options) => {
    calls.push([argv.join(" "), options.timeout]);
    if (argv.at(-1) === "--version") {
      const v = left.shift();
      return v === undefined || v === null ? { code: 1, stdout: "", stderr: "no" } : typeof v === "object" ? v : { code: 0, stdout: v, stderr: "" };
    }
    if (update instanceof Error) throw update;
    return { code: 0, stdout: "", stderr: "", ...update };
  } } };
}
const ran = async (versions, update, key = "claude") => {
  const p = program(versions, update);
  const out = await updateAgent(key, p.io);
  return { out, calls: p.calls, said: updateText(UPDATES[key].name, out), toast: updateToast({ what: "update", agent: key, name: "fix-login", terminal: "t9" }, { code: out.ok ? 0 : 1, out }) };
};

test("the version changed: the only answer that says there is an update", async () => {
  const { out, calls, said } = await ran(["2.4.1 (Claude Code)", "2.4.3 (Claude Code)"], { stdout: "Successfully updated\n" });
  assert.deepEqual(calls.map((c) => c[0]), ["claude --version", "claude update", "claude --version"]);
  assert.equal(calls[1][1], UPDATE_MS);
  assert.deepEqual([out.ok, out.state, out.before, out.after], [true, "changed", "2.4.1", "2.4.3"]);
  assert.deepEqual(said, { text: "Claude Code 2.4.1 → 2.4.3. Restart agents to use it.", level: "success" });
});

test("N1: exit 0 with the same version is never reported as an update", async () => {
  const { out, said, toast } = await ran(["2.4.1", "2.4.1"], { stdout: "Checking for updates\nManaged by brew. Run brew upgrade.\n" });
  assert.deepEqual([out.ok, out.state], [true, "same"]);
  assert.deepEqual(said, { text: "Claude Code is still 2.4.1. Managed by brew. Run brew upgrade.", level: "info" });
  assert.notEqual(toast.level, "success");
  assert.doesNotMatch(said.text, /→|up to date/, "\"up to date\" only in the tool's own words");
  assert.equal((await ran(["2.4.1", "2.4.1"], { stdout: "Claude Code is up to date (2.4.1)\n" })).said.text, "Claude Code is still 2.4.1. Claude Code is up to date (2.4.1)");
  assert.equal((await ran(["2.4.1", "2.4.1"])).said.text, "Claude Code is still 2.4.1.");
  assert.equal(versionChanged({ state: "changed", before: "2.4.1", after: "2.4.1" }), false, "a state that says so without the versions to show for it");
  assert.equal(updateText("Claude Code", { state: "changed", before: "2.4.1", after: "2.4.1" }).text, "Could not confirm the update.");
});

test("N2: a failure or a timeout is never reported as success", async () => {
  const failed = await ran(["2.4.1", "2.4.1"], { code: 1, stdout: "Checking…\n", stderr: "warn: slow\nError: EACCES: permission denied\n\n" });
  assert.deepEqual([failed.out.ok, failed.out.state], [false, "failed"]);
  assert.deepEqual(failed.said, { text: "Claude Code was not updated: Error: EACCES: permission denied", level: "error" });
  const cut = await ran(["2.4.1", "2.4.3"], { code: 1, timedOut: true });
  assert.deepEqual([cut.out.ok, cut.out.state], [false, "unconfirmed"]);
  assert.deepEqual(cut.said, { text: "Could not confirm the update.", level: "warning" });
  const both = await ran(["2.4.1", "2.4.3"], { code: 1, stderr: "post-install failed" });
  assert.equal(both.said.text, "Could not confirm the update.", "an error with a new version there is neither");
  const missing = await ran([null, null], new Error("spawn claude ENOENT"));
  assert.deepEqual(missing.said, { text: "Claude Code was not updated: spawn claude ENOENT", level: "error" });
  for (const x of [failed, cut, both, missing]) assert.notEqual(x.toast.level, "success");
});

test("a version that can't be read on either side proves nothing", async () => {
  for (const versions of [[null, "2.4.3"], ["2.4.1", null], ["nonsense", "2.4.3"], ["2.4.1", { code: 0, stdout: "2.4.3", stderr: "", timedOut: true }]]) {
    const { out, said } = await ran(versions, { stdout: "Updated to 2.4.3!" });
    assert.deepEqual([out.ok, out.state, said.text], [false, "unconfirmed", "Could not confirm the update."], JSON.stringify(versions));
  }
});

test("each agent runs its own command; an unknown one runs nothing", async () => {
  for (const [key, command] of [["claude", "claude update"], ["codex", "codex update"], ["antigravity", "agy update"], ["grok", "grok update"], ["omp", "omp update"], ["kimi", "kimi upgrade"]]) {
    const { calls, said } = await ran(["1.0.0", "1.0.1"], {}, key);
    assert.deepEqual(calls.map((c) => c[0]), [`${command.split(" ")[0]} --version`, command, `${command.split(" ")[0]} --version`]);
    assert.equal(said.text, `${UPDATES[key].name} 1.0.0 → 1.0.1. Restart agents to use it.`);
  }
  for (const key of ["hermes", "constructor", "", null]) {
    const p = program(["1.0.0"]);
    assert.deepEqual([(await updateAgent(key, p.io)).refused, p.calls], ["no-update", []]);
  }
});

test("--check reads the version and updates nothing", async () => {
  const p = program(["codex-cli 0.150.0"]);
  assert.deepEqual(await updateAgent("codex", p.io, { check: true }), { ok: true, check: true, agent: "codex", name: "Codex", before: "0.150.0" });
  assert.deepEqual(p.calls.map((c) => c[0]), ["codex --version"]);
});

test("on another machine: its codes, and its name in the toast", () => {
  const r = { what: "update", agent: "codex", name: "fix-login", terminal: "build-box/t4", machine: "build-box" };
  assert.equal(updateToast(r, { code: 1, out: { ok: false, refused: "machine-offline" } }).body, "build-box is offline.");
  assert.equal(updateToast(r, { code: 1, out: { ok: false, refused: "old-automagik" } }).body, "Automagik on build-box is too old. Update it first.");
  assert.equal(updateToast(r, { code: 1, out: { ok: false, refused: "unanswered" } }).body, "Could not confirm the update.");
  assert.equal(updateToast(r, { code: 0, out: { ok: true, state: "changed", before: "1.0", after: "1.1" } }).title, "Update Codex on build-box");
});

test("versions and last lines as programs print them", () => {
  assert.deepEqual(["2.4.1 (Claude Code)", "codex-cli 0.150.0-alpha.2", "agy version v1.5.3", "omp/2026.11.9", "none"].map(versionOf),
    ["2.4.1", "0.150.0-alpha.2", "1.5.3", "2026.11.9", null]);
  assert.equal(lastLine("\u001b[32m✔ Done\u001b[0m\r\n ─────\n\n"), "✔ Done");
  assert.equal(lastLine("a".repeat(500)).length, 200);
  assert.equal(lastLine(null), "");
});

test("am agent update runs the program's own command, and its exit code never stands for a new version", (t) => {
  // The stand-in keeps its version in a file; `update` writes a new one only when told to.
  const s = scene(t);
  const version = join(s.root, "version"), log = join(s.root, "ran");
  const install = (update) => {
    writeFileSync(version, "2.1.1");
    writeFileSync(log, "");
    exe(join(s.root, "bin", "claude"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$1" in\n  --version) cat '${version}' ;;\n  update) ${update} ;;\nesac\n`);
  };
  const ask = (...more) => { const r = s.cli(["agent", "update", "claude", ...more, "--json"]); const o = r.json(); return [r.code, o.ok, o.state, o.before, o.after]; };
  const ranWords = () => readFileSync(log, "utf8").trim().split("\n");

  install(`printf 2.1.2 > '${version}'; echo done`);
  assert.deepEqual(ask(), [0, true, "changed", "2.1.1", "2.1.2"]);
  assert.deepEqual(ranWords(), ["--version", "update", "--version"]);
  install("echo Successfully updated");
  assert.deepEqual(ask(), [0, true, "same", "2.1.1", "2.1.1"]);
  install("echo no network >&2; exit 1");
  assert.deepEqual(ask().slice(0, 3), [1, false, "failed"]);
  install("exit 1");
  ask("--check");
  assert.deepEqual(ranWords(), ["--version"], "--check only reads the version");
});
