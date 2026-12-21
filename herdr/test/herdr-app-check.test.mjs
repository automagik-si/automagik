// #682: .github/scripts/herdr-app-check.mjs keeps "verified bad" (herdr-app ran and a pack mod
// failed to load: always fail, with the app's own output) apart from "could not verify" (the
// pinned build could not be downloaded or started: warn in PR CI, fail with --strict). A sha256
// mismatch stays loud in both modes. Two builds are pinned, the 0.1.13 floor and 0.1.21, and every
// run judges both. The app and the pack here are fakes built in a temp folder: no network, no
// herdr-app, no release.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PINS, run } from "../../.github/scripts/herdr-app-check.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { PACK_MODS } = await import(pathToFileURL(join(REPO, "herdr", "mods", "am-sidebar", "release.js")).href);
const urlOf = (version) => `https://releases.herdr.dev/app/${version}/herdr-app-linux-x86_64.tar.gz`;
const [FLOOR, NEXT] = ["0.1.13", "0.1.21"];
/** The floor's pin alone, for the rows about one build; the two-build rows are at the end. */
const floorOnly = (sha256) => [{ version: FLOOR, sha256, url: urlOf(FLOOR) }];
const skip = process.platform !== "linux" || process.arch !== "x64"
  ? "the pinned herdr-app build is linux-x86_64" : false;
const symlinkSkip = process.platform === "win32" ? "a directory symlink needs extra privilege on Windows" : false;

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "herdr-app-check-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tarball(dir, name, top, entries) {
  const file = join(dir, `${name}.tgz`);
  const r = spawnSync("tar", ["-czf", file, "-C", top, ...entries], { encoding: "utf8" });
  assert.equal(r.status, 0, `tar could not make ${name}: ${r.stderr}`);
  return file;
}

/** The pack's shape: every PACK_MODS folder with the mod.json the check asks for. */
function packTarball(dir) {
  const top = join(dir, "pack");
  for (const mod of PACK_MODS) {
    mkdirSync(join(top, mod), { recursive: true });
    writeFileSync(join(top, mod, "mod.json"), "{}\n");
  }
  return tarball(dir, "pack", top, PACK_MODS);
}

/** A fake herdr-app: it answers --version and check like the pinned one, except when told to fail. */
function appTarball(dir, { failMod = null, exitsOnVersion = 0, versionLine = "herdr-app 0.1.13", log = null } = {}) {
  const top = join(dir, "app");
  mkdirSync(join(top, "herdr-app"), { recursive: true });
  const lines = ["#!/bin/sh", 'if [ "$1" = "--version" ]; then', `  echo "${versionLine}"`, `  exit ${exitsOnVersion}`, "fi",
    'if [ "$1" = "check" ]; then'];
  // One line per check: the version, the pack folder and the app home it was given.
  if (log) lines.push(`  printf '%s\\t%s\\t%s\\n' "${versionLine.split(" ").at(-1)}" "$(dirname "$2")" "$HERDR_APP_HOME" >> "${log}"`);
  if (failMod) {
    lines.push('  case "$2" in', `    */${failMod}) echo "cannot resolve module node:url" >&2; exit 9 ;;`, "  esac");
  }
  lines.push('  echo "check passed: $2"', "  exit 0", "fi", "exit 64");
  const bin = join(top, "herdr-app", "herdr-app");
  writeFileSync(bin, `${lines.join("\n")}\n`);
  chmodSync(bin, 0o755);
  return tarball(dir, "app", top, ["herdr-app"]);
}

const sha256Of = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** The pinned URL served from a local tarball; nothing leaves the machine. */
const serve = (file) => async () => {
  const bytes = readFileSync(file);
  return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(bytes).buffer };
};

async function invoke(args, deps) {
  const out = [];
  const err = [];
  const code = await run(args, { ...deps, out: (text) => out.push(text), err: (text) => err.push(text) });
  return { code, out: out.join(""), err: err.join("") };
}

test("a pack mod that fails to load is verified bad and fails in both modes", { skip }, async (t) => {
  const dir = scratch(t);
  const pack = packTarball(dir);
  const app = appTarball(dir, { failMod: "am-footer" });
  const deps = { fetchImpl: serve(app), pins: floorOnly(sha256Of(app)) };
  for (const strict of [false, true]) {
    const label = strict ? "--strict" : "default";
    const r = await invoke(["--pack", pack, ...(strict ? ["--strict"] : [])], deps);
    assert.equal(r.code, 1, `${label}: a mod that does not load fails the step`);
    assert.match(`${r.out}${r.err}`, /herdr-app check am-footer: FAILED/);
    assert.match(`${r.out}${r.err}`, /cannot resolve module node:url/, `${label}: herdr-app's own output is shown`);
  }
});

test("a download failure warns and exits 0 by default, and fails with --strict", { skip }, async (t) => {
  const dir = scratch(t);
  const pack = packTarball(dir);
  const deps = {
    fetchImpl: async () => { throw new Error("getaddrinfo ENOTFOUND releases.herdr.dev"); },
    pins: floorOnly("0".repeat(64)),
  };
  const relaxed = await invoke(["--pack", pack], deps);
  assert.equal(relaxed.code, 0, "PR CI does not block on an unreachable release feed");
  assert.match(relaxed.out, /::warning::/);
  assert.match(relaxed.out, /https:\/\/releases\.herdr\.dev\/app\/0\.1\.13\/herdr-app-linux-x86_64\.tar\.gz/);
  assert.match(relaxed.out, /ENOTFOUND/, "the warning names the cause");
  const strict = await invoke(["--pack", pack, "--strict"], deps);
  assert.equal(strict.code, 1, "the release cut still fails");
  assert.match(strict.err, /could not be downloaded from/);
  assert.match(strict.err, /::error::herdr-app check failed/);
});

test("a download body that aborts mid-read is could-not-verify", { skip }, async (t) => {
  const dir = scratch(t);
  const pack = packTarball(dir);
  const deps = {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => { throw new Error("terminated: other side closed"); },
    }),
    pins: floorOnly("0".repeat(64)),
  };
  const relaxed = await invoke(["--pack", pack], deps);
  assert.equal(relaxed.code, 0, "a body cut mid-read is still a failed download, not verified bad");
  assert.match(relaxed.out, /::warning::/);
  assert.match(relaxed.out, /could not be downloaded from/);
  assert.match(relaxed.out, /terminated: other side closed/, "the warning names the cause");
  const strict = await invoke(["--pack", pack, "--strict"], deps);
  assert.equal(strict.code, 1, "the release cut still fails");
  assert.match(strict.err, /terminated: other side closed/);
});

test("a sha256 mismatch fails loudly in both modes", { skip }, async (t) => {
  const dir = scratch(t);
  const pack = packTarball(dir);
  const app = appTarball(dir);
  const deps = { fetchImpl: serve(app), pins: floorOnly("0".repeat(64)) };
  for (const strict of [false, true]) {
    const label = strict ? "--strict" : "default";
    const r = await invoke(["--pack", pack, ...(strict ? ["--strict"] : [])], deps);
    assert.equal(r.code, 1, `${label}: a changed pin is a failure`);
    assert.match(r.err, /does not match its pinned sha256/);
    assert.doesNotMatch(r.out, /::warning::/, `${label}: a sha256 mismatch is never could-not-verify`);
  }
});

test("an app that cannot start warns by default and fails with --strict", { skip }, async (t) => {
  const dir = scratch(t);
  const pack = packTarball(dir);
  const app = appTarball(dir, { exitsOnVersion: 7 });
  const deps = { fetchImpl: serve(app), pins: floorOnly(sha256Of(app)) };
  const relaxed = await invoke(["--pack", pack], deps);
  assert.equal(relaxed.code, 0);
  assert.match(relaxed.out, /::warning::/);
  assert.match(relaxed.out, /could not start/);
  assert.match(relaxed.out, /exit 7/, "the warning names the cause");
  const strict = await invoke(["--pack", pack, "--strict"], deps);
  assert.equal(strict.code, 1);
  assert.match(strict.err, /could not start/);
});

test("a --version text mismatch is hard in both modes", { skip }, async (t) => {
  const dir = scratch(t);
  const pack = packTarball(dir);
  const app = appTarball(dir, { versionLine: "herdr-app 0.1.12" });
  const deps = { fetchImpl: serve(app), pins: floorOnly(sha256Of(app)) };
  for (const strict of [false, true]) {
    const label = strict ? "--strict" : "default";
    const r = await invoke(["--pack", pack, ...(strict ? ["--strict"] : [])], deps);
    assert.equal(r.code, 1, `${label}: a different version string is a failure`);
    assert.match(r.err, /herdr-app --version said "herdr-app 0\.1\.12"/);
    assert.doesNotMatch(r.out, /::warning::/, `${label}: a version mismatch is never could-not-verify`);
  }
});

test("a clean pack passes with no warning", { skip }, async (t) => {
  const dir = scratch(t);
  const pack = packTarball(dir);
  const app = appTarball(dir);
  const deps = { fetchImpl: serve(app), pins: floorOnly(sha256Of(app)) };
  const r = await invoke(["--pack", pack], deps);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`herdr-app check: ${PACK_MODS.length} pack mods loaded`));
  assert.match(r.out, /sha256 [0-9a-f]{64} verified/);
  assert.doesNotMatch(`${r.out}${r.err}`, /::warning::/);
});

const runFolders = (runs) => readdirSync(runs).sort();

test("--keep-app keeps only the verified pinned app and names it in GITHUB_OUTPUT", { skip }, async (t) => {
  const dir = scratch(t);
  const runs = join(dir, "runs");
  mkdirSync(runs);
  const pack = packTarball(dir);
  const app = appTarball(dir);
  const outFile = join(dir, "out");
  writeFileSync(outFile, "");
  const r = await invoke(["--pack", pack, "--keep-app"], {
    fetchImpl: serve(app), pins: floorOnly(sha256Of(app)), githubOutput: outFile, tmpRoot: runs,
  });
  assert.equal(r.code, 0, r.err);
  const folders = runFolders(runs);
  assert.equal(folders.length, 1);
  const [kept] = folders;
  assert.match(kept, /^herdr-app-check-/);
  const bin = join(runs, kept, "app", "herdr-app", "herdr-app");
  assert.equal(readFileSync(outFile, "utf8"), `outcome=verified\nbin=${bin}\n`);
  assert.deepEqual(readdirSync(join(runs, kept)), ["app"]);
  const v = spawnSync(bin, ["--version"], { encoding: "utf8" });
  assert.equal(v.status, 0, v.stderr);
  assert.equal(v.stdout.trim(), "herdr-app 0.1.13");
  assert.match(r.out, /herdr-app kept for the tests: /);
  assert.ok(existsSync(pack));
  assert.ok(existsSync(join(dir, "app")));
});

test("--keep-app keeps nothing when the run could not verify or a mod failed", { skip }, async (t) => {
  const dir = scratch(t);
  const pack = packTarball(dir);
  const cases = [
    { name: "download failure", code: 0, warning: /::warning::/, output: "outcome=unverified\n" },
    { name: "cannot start", app: { exitsOnVersion: 7 }, code: 0, warning: /could not start/, output: "outcome=unverified\n" },
    { name: "mod failure", app: { failMod: "am-footer" }, code: 1, output: "" },
  ];
  for (const [i, row] of cases.entries()) {
    const c = join(dir, `c${i + 1}`);
    const runs = join(c, "runs");
    mkdirSync(runs, { recursive: true });
    const app = appTarball(c, row.app);
    const outFile = join(c, "out");
    writeFileSync(outFile, "");
    const fetchImpl = row.app ? serve(app) : async () => { throw new Error("download failed"); };
    const r = await invoke(["--pack", pack, "--keep-app"], {
      fetchImpl, pins: floorOnly(sha256Of(app)), githubOutput: outFile, tmpRoot: runs,
    });
    assert.equal(r.code, row.code, row.name);
    if (row.warning) assert.match(r.out, row.warning, row.name);
    assert.equal(readFileSync(outFile, "utf8"), row.output, row.name);
    assert.deepEqual(runFolders(runs), [], row.name);
    assert.ok(existsSync(c));
    assert.ok(existsSync(pack));
  }
});

test("without --keep-app nothing is kept or written, even with GITHUB_OUTPUT set", { skip }, async (t) => {
  const dir = scratch(t);
  const runs = join(dir, "runs");
  mkdirSync(runs);
  const pack = packTarball(dir);
  const app = appTarball(dir);
  const outFile = join(dir, "out");
  writeFileSync(outFile, "");
  const r = await invoke(["--pack", pack], {
    fetchImpl: serve(app), pins: floorOnly(sha256Of(app)), githubOutput: outFile, tmpRoot: runs,
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(outFile, "utf8"), "");
  assert.deepEqual(runFolders(runs), []);
});

test("the pins are the 0.1.13 floor, first, and 0.1.21, each with the feed's url and sha256", () => {
  assert.deepEqual(PINS, [
    { version: "0.1.13", sha256: "77b0be72a46ca14bb367365a04164641f914b3a69712bac391d39c56a959bef4", url: urlOf("0.1.13") },
    { version: "0.1.21", sha256: "bcd5055b2309268cdd9e7fa4b6ddfa3e3abc5c6ffb133dcbe61cea44a4a51d35", url: urlOf("0.1.21") },
  ]);
});

/**
 * Both builds as fakes, each told how to behave: `appTarball` options, plus `down` (the download
 * fails) and `badPin` (the pin names another sha256). `asked` collects the urls fetched, in order.
 */
function twoBuilds(dir, { floor = {}, next = {} } = {}) {
  const asked = [];
  const files = new Map();
  const pins = [[FLOOR, floor], [NEXT, next]].map(([version, { down, badPin, ...app }]) => {
    const own = join(dir, version);
    mkdirSync(own);
    const file = appTarball(own, { versionLine: `herdr-app ${version}`, ...app });
    files.set(urlOf(version), down ? null : file);
    return { version, sha256: badPin ? "0".repeat(64) : sha256Of(file), url: urlOf(version) };
  });
  const fetchImpl = async (url) => {
    asked.push(url);
    if (!files.get(url)) throw new Error("getaddrinfo ENOTFOUND releases.herdr.dev");
    return serve(files.get(url))();
  };
  return { asked, deps: { pins, fetchImpl } };
}

test("both builds are judged on every run, whatever the first one's result", { skip }, async (t) => {
  const failMod = "am-footer";
  // name, the two builds, exit code by default and with --strict, the line that names each result
  const rows = [
    ["both load", {}, 0, 0, `${FLOOR} passed, ${NEXT} passed`],
    ["only 0.1.21 refuses a mod", { next: { failMod } }, 1, 1, `${FLOOR} passed, ${NEXT} FAILED`],
    ["only the floor refuses a mod", { floor: { failMod } }, 1, 1, `${FLOOR} FAILED, ${NEXT} passed`],
    ["the floor is unreachable and 0.1.21 refuses a mod", { floor: { down: true }, next: { failMod } }, 1, 1, `${FLOOR} NOT VERIFIED, ${NEXT} FAILED`],
    ["the floor refuses a mod and 0.1.21 is unreachable", { floor: { failMod }, next: { down: true } }, 1, 1, `${FLOOR} FAILED, ${NEXT} NOT VERIFIED`],
    ["only 0.1.21 is unreachable", { next: { down: true } }, 0, 1, `${FLOOR} passed, ${NEXT} NOT VERIFIED`],
    ["only the floor is unreachable", { floor: { down: true } }, 0, 1, `${FLOOR} NOT VERIFIED, ${NEXT} passed`],
    ["0.1.21 is not the pinned bytes", { next: { badPin: true } }, 1, 1, `${FLOOR} passed, ${NEXT} FAILED`],
    ["0.1.21's tarball holds the floor", { next: { versionLine: `herdr-app ${FLOOR}` } }, 1, 1, `${FLOOR} passed, ${NEXT} FAILED`],
  ];
  const pack = packTarball(scratch(t));
  for (const [name, builds, relaxed, strict, line] of rows) {
    const { asked, deps } = twoBuilds(scratch(t), builds);
    for (const [args, code] of [[[], relaxed], [["--strict"], strict]]) {
      const label = `${name}${args.length ? ", --strict" : ""}`;
      asked.length = 0;
      const r = await invoke(["--pack", pack, ...args], deps);
      assert.equal(r.code, code, `${label}: ${r.err}`);
      assert.deepEqual(asked, [urlOf(FLOOR), urlOf(NEXT)], `${label}: both builds are asked for`);
      assert.ok(r.out.includes(`herdr-app check: ${line}\n`), `${label}: ${r.out}`);
      for (const [version, build] of [[FLOOR, builds.floor], [NEXT, builds.next]]) {
        if (!build?.down) continue;
        const said = args.length ? `herdr-app check: herdr-app ${version}` : `::warning::herdr-app ${version}`;
        assert.ok(`${r.out}${r.err}`.includes(`${said} could not be downloaded from ${urlOf(version)}`), label);
      }
      assert.equal(r.err.includes("::error::herdr-app check failed"), code === 1, label);
    }
  }
});

test("with no pins handed in, a run asks for both real builds and --strict fails on them", { skip }, async (t) => {
  const pack = packTarball(scratch(t));
  for (const [args, code] of [[[], 0], [["--strict"], 1]]) {
    const asked = [];
    const r = await invoke(["--pack", pack, ...args], {
      fetchImpl: async (url) => { asked.push(url); return { ok: false, status: 503 }; },
    });
    assert.equal(r.code, code, r.err);
    assert.deepEqual(asked, PINS.map((p) => p.url));
    assert.match(r.out, /herdr-app check: 0\.1\.13 NOT VERIFIED, 0\.1\.21 NOT VERIFIED\n/);
  }
});

test("each build gets its own app home and its own copy of the pack", { skip }, async (t) => {
  const dir = scratch(t);
  const log = join(dir, "log");
  const { deps } = twoBuilds(dir, { floor: { log }, next: { log } });
  const r = await invoke(["--pack", packTarball(dir)], deps);
  assert.equal(r.code, 0, r.err);
  const seen = readFileSync(log, "utf8").trim().split("\n").map((line) => line.split("\t"));
  assert.equal(seen.length, 2 * PACK_MODS.length);
  const of = (version, column) => new Set(seen.filter((row) => row[0] === version).map((row) => row[column]));
  for (const column of [1, 2]) { // the pack folder, then the app home
    const [floor, next] = [of(FLOOR, column), of(NEXT, column)];
    assert.equal(floor.size, 1);
    assert.equal(next.size, 1);
    assert.notDeepEqual(floor, next);
  }
});

test("--keep-app keeps the floor, never 0.1.21, and only when no build failed", { skip }, async (t) => {
  const pack = packTarball(scratch(t));
  const rows = [
    ["both load", {}, 0, "floor"],
    ["0.1.21 is unreachable", { next: { down: true } }, 0, "floor"],
    ["the floor is unreachable", { floor: { down: true } }, 0, "unverified"],
    ["0.1.21 refuses a mod", { next: { failMod: "am-footer" } }, 1, "nothing"],
  ];
  for (const [name, builds, code, keeps] of rows) {
    const dir = scratch(t);
    const runs = join(dir, "runs");
    mkdirSync(runs);
    const outFile = join(dir, "out");
    writeFileSync(outFile, "");
    const r = await invoke(["--pack", pack, "--keep-app"], { ...twoBuilds(dir, builds).deps, githubOutput: outFile, tmpRoot: runs });
    assert.equal(r.code, code, `${name}: ${r.err}`);
    const folders = runFolders(runs);
    const written = readFileSync(outFile, "utf8");
    if (keeps !== "floor") {
      assert.deepEqual(folders, [], name);
      assert.equal(written, keeps === "unverified" ? "outcome=unverified\n" : "", name);
      continue;
    }
    assert.equal(folders.length, 1, name);
    assert.deepEqual(readdirSync(join(runs, folders[0])), ["app"], name);
    const bin = join(runs, folders[0], "app", "herdr-app", "herdr-app");
    assert.equal(written, `outcome=verified\nbin=${bin}\n`, name);
    assert.equal(spawnSync(bin, ["--version"], { encoding: "utf8" }).stdout.trim(), `herdr-app ${FLOOR}`, name);
  }
});

test("a symlinked invocation still runs the entry guard", { skip: symlinkSkip }, (t) => {
  const dir = scratch(t);
  symlinkSync(join(REPO, ".github"), join(dir, ".github"), "dir");
  const linked = join(dir, ".github", "scripts", "herdr-app-check.mjs");
  const r = spawnSync(process.execPath, [linked, "--bogus"], { encoding: "utf8" });
  assert.equal(r.status, 1, `the guard must run the check through a symlink, not exit 0: ${r.stderr}`);
  assert.match(r.stderr, /usage: node \.github\/scripts\/herdr-app-check\.mjs/);
});

test("release preflight runs the strict app gate; PR CI keeps the default", () => {
  const step = (workflow, name) => {
    const text = readFileSync(join(REPO, ".github", "workflows", workflow), "utf8");
    const start = text.indexOf(`- name: ${name}`);
    assert.notEqual(start, -1, `${workflow} has the ${name} step`);
    const end = text.indexOf("\n\n", start);
    return text.slice(start, end === -1 ? undefined : end);
  };
  assert.match(step("release-verify.yml", "Verified on "), /run: node scripts\/release-verification\.mjs verify "\$GATE" "\$KEY"/);
  const verifier = readFileSync(join(REPO, "scripts", "release-verification.mjs"), "utf8");
  assert.match(verifier, /if \(gate === 'herdr-static'\) \{[^}]*run\('bash', \['scripts\/release-gates\.sh', 'herdr-app'\]\)/);
  const gates = readFileSync(join(REPO, "scripts", "release-gates.sh"), "utf8");
  // The dispatch calls the gate function, and the function holds the command: a case label run as
  // a command (#1653) fails the dispatch test in scripts/release-cut.test.ts.
  assert.match(gates, /\n  herdr-app\) gate_herdr_app ;;/);
  assert.match(gates, /\n    gate_herdr_app\n/);
  const fn = gates.slice(gates.indexOf("\ngate_herdr_app() {"), gates.indexOf("\ngate_herdr_key() {"));
  assert.match(fn, /node \.github\/scripts\/herdr-app-check\.mjs --strict/);
  assert.match(step("ci.yml", "Every pack mod loads in herdr-app"),
    /^        run: node \.github\/scripts\/herdr-app-check\.mjs --keep-app$/m);
  assert.doesNotMatch(step("ci.yml", "Every pack mod loads in herdr-app"), /--strict/);
});

test("CI hands the standalone check the kept herdr-app on the release Node leg only; the release does not opt in", () => {
  const text = readFileSync(join(REPO, ".github", "workflows", "ci.yml"), "utf8");
  const job = text.slice(text.indexOf("\n  herdr:\n"), text.indexOf("\n  scheduler:\n"));
  const step = (name) => {
    const start = job.indexOf(`- name: ${name}\n`);
    assert.notEqual(start, -1, name);
    return job.slice(start, job.indexOf("\n\n", start));
  };
  const app = step("Every pack mod loads in herdr-app");
  assert.match(app, /^        id: app$/m);
  assert.match(app, /^        if: matrix\.node == needs\.nodes\.outputs\.release && matrix\.shard == 1$/m);
  const tests = step("Tests");
  assert.ok(tests.includes("AUTOMAGIK_HERDR_APP_CHECK: >-\n"
    + "            ${{ matrix.node == needs.nodes.outputs.release && matrix.shard == 1 &&\n"
    + "                steps.app.outputs.outcome != 'unverified' && '1' || '' }}"));
  assert.ok(tests.includes("HERDR_APP_BIN: ${{ steps.app.outputs.bin }}"));
  for (const file of [".github/workflows/release.yml", ".github/workflows/release-verify.yml", "scripts/release-verification.mjs", "scripts/release-gates.sh"]) {
    assert.doesNotMatch(readFileSync(join(REPO, file), "utf8"), /AUTOMAGIK_HERDR_APP_CHECK|--keep-app/, file);
  }
});
