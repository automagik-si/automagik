// scripts/privacy-check.mjs: the rules, the hashed deny list, the allowlist, image metadata,
// the scan root, the pending folders and a clean tree. Every name here is made up and its hash
// is injected by the test; fixtures that would trip the checker are built at run time, so this
// file passes the checker like any other.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import {
  checkList, fileText, hashTerm, LIST_FILE, loadList, pendingFolders, repoRoot, scan,
} from "../scripts/privacy-check.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/privacy-check.mjs", import.meta.url));
const MAC = "/" + "Users/", LINUX = "/" + "home/", WIN = "C:" + "\\Users\\";
const mail = (user, domain) => user + "@" + domain;
const DENY = [
  { sha256: hashTerm("quokkanet"), kind: "machine" },
  { sha256: hashTerm("tapir-lab"), kind: "machine" },
  { sha256: hashTerm("zq470"), kind: "machine" },
  { sha256: hashTerm("mango.wombat.io"), kind: "host" },          // joined forms only:
  { sha256: hashTerm("model_provider=mango"), kind: "host" },     // "mango" alone is a word
  { sha256: hashTerm("kestrel"), kind: "machine", exact: true, lowercaseOnly: true },
  { sha256: hashTerm("q7"), kind: "machine", exact: true, lowercaseOnly: true },
];
const rules = (file, text, list = {}) => scan(file, text, { deny: DENY, ...list }).map((h) => `${h.rule}:${h.match}`);

const FAKE = "quokka" + "net"; // the denied term, built at run time like every other fixture
const FAKE_LIST = { deny: [{ sha256: hashTerm(FAKE), kind: "machine" }] };

/** A temp git repository with the checker and its list at `at`, holding `files` (path → text). */
function fixtureRepo({ at = "herdr/scripts", list = {}, files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "privacy-repo-"));
  mkdirSync(join(root, at), { recursive: true });
  copyFileSync(SCRIPT, join(root, at, "privacy-check.mjs"));
  writeFileSync(join(root, at, "privacy-list.json"), JSON.stringify(list));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  return { root, script: join(root, at, "privacy-check.mjs") };
}

/** Run the checker as its CLI; its exit status and both streams. */
function runCheck(script, cwd) {
  try {
    return { status: 0, output: execFileSync(process.execPath, [script], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (error) {
    return { status: error.status, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

/**
 * A clean copy of the tracked tree (HEAD) of the repository at `root` in a temp folder, with the
 * checker and its list beside each other and its own git repository. It scans its own root, so a
 * parallel test's untracked scratch folder at the repository root can never reach it.
 *
 * It is `git archive HEAD`: the committed tree. An edit that is not committed yet, staged or not,
 * is not in it, so this copy cannot fail on one. The working tree is scanned by the checker
 * itself, `node scripts/privacy-check.mjs`, which the gate and CI's `privacy` job run.
 */
function cleanTree(t, root = repoRoot(), script = SCRIPT) {
  const copy = mkdtempSync(join(tmpdir(), "privacy-tree-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  const archive = execFileSync("git", ["archive", "--format=tar", "HEAD"], { cwd: root, maxBuffer: 1 << 29 });
  execFileSync("tar", ["-x", "-C", copy], { input: archive });
  execFileSync("git", ["init", "-q"], { cwd: copy });
  execFileSync("git", ["add", "-A", "--force"], { cwd: copy });
  return { copy, script: join(copy, relative(root, script)) };
}

/**
 * The folders the list may still name as pending. The list only shrinks: when a folder is
 * cleaned, take it out of the list and out of here. Never add one: a new folder with hits is
 * cleaned, or its fixtures are allowed line by line, before it merges.
 */
const PENDING_CEILING = ["apps/bots-dsh", "apps/desktop"];

test("absolute home paths are hits unless the user is a placeholder", () => {
  assert.deepEqual(rules("a.md", `see ${MAC}zorblax/work and ${LINUX}bob/x`),
    [`home-path:${MAC}zorblax`, `home-path:${LINUX}bob`]);
  assert.deepEqual(rules("a.md", `${WIN}bob\\x`), [`home-path:${WIN}bob`]);
  assert.deepEqual(rules("a.md", `${MAC}x/brain-v3 and ${LINUX}someone`, { users: ["x", "someone"] }), []);
  assert.deepEqual(rules("a.md", "~/workspace and $HOME/.config and /home is a word"), []);
});

test("deny-listed names match by hash in every joined form and in any case", () => {
  const forms = (text) => rules("a.md", text).map((r) => r.replace("private-name:", ""));
  for (const form of ["tapir-lab", "tapir_lab", "tapir lab", "tapir.lab", "TapirLab", "Tapir - Lab", "TAPIR\tLAB"])
    assert.deepEqual(forms(`on ${form}/t2`), [form], form);
  for (const form of ["zq470", "zq-470", "zq 470", "ZQ_470", "zq.470", "Zq470"]) assert.deepEqual(forms(`${form}/t18`), [form], form);
  for (const form of ["quokkanet", "QuokkaNet", "quokka net", "quokka-net"]) assert.deepEqual(forms(form), [form], form);
  assert.deepEqual(forms("a run of five: x tapir y lab z, and tapir/lab"), [], "not adjacent, or joined by a non-separator");
});

test("a name listed only in joined form leaves the plain word alone; the longest hit wins", () => {
  assert.deepEqual(rules("a.md", "url: https://mango.wombat.io/v1"), ["private-name:mango.wombat.io"]);
  assert.deepEqual(rules("a.md", "-c model_provider=mango, or model-provider = Mango"),
    ["private-name:model_provider=mango", "private-name:model-provider = Mango"]);
  assert.deepEqual(rules("a.md", "orange mango, a mango box, wombat.io"), []);
});

test("an exact, lowercase-only name matches only that word as written", () => {
  assert.deepEqual(rules("a.md", "kestrel/t3 and q7/t8 and hx_q7"), ["private-name:kestrel", "private-name:q7", "private-name:q7"]);
  assert.deepEqual(rules("a.md", "a Kestrel 9 CPU, KESTREL, kes trel, kes-trel, Q7, q 7, q-7, e.g. 7, xq7"), []);
});

test("the deny list in the tree holds hashes only", () => {
  const list = JSON.parse(readFileSync(`${ROOT}/${LIST_FILE}`, "utf8"));
  assert.ok(list.deny.length > 0);
  for (const d of list.deny) {
    assert.match(d.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(d).filter((k) => !["sha256", "kind", "exact", "lowercaseOnly"].includes(k)), []);
  }
});

test("emails are hits outside reserved example domains", () => {
  assert.deepEqual(rules("a.md", `mail ${mail("bob", "corp.com")}`), [`email:${mail("bob", "corp.com")}`]);
  assert.deepEqual(rules("a.md", "a@example.com b@proxy.example c@x.test u@users.noreply.github.com"), []);
  assert.deepEqual(rules("a.md", `mail ${mail("bob", "corp.com")}`, { emails: [mail("bob", "corp.com")] }), []);
});

test("credentials and local database files are hits", () => {
  assert.deepEqual(rules("a.md", `token ghp_${"a".repeat(36)}`), ["secret:ghp_aaaa…"]);
  assert.deepEqual(rules("a.md", "-----BEGIN OPENSSH " + "PRIVATE KEY-----"), ["secret:-----BEG…"]);
  assert.deepEqual(rules(".genie/genie.db", ""), ["db-file:.genie/genie.db"]);
  assert.deepEqual(rules("data/x.sqlite3", ""), ["db-file:data/x.sqlite3"]);
  assert.deepEqual(rules("src/db.js", "const db = 1"), []);
});

test("an allowed text is cut out of the line; the rest of the line is still scanned", () => {
  const list = { lines: [{ file: "w.md", text: "`wish/bots-q7`" }] };
  assert.deepEqual(rules("w.md", "- **Branch:** `wish/bots-q7`", list), []);
  assert.deepEqual(rules("w.md", "branch `wish/bots-q7` ran on q7/t8", list), ["private-name:q7"]);
  assert.deepEqual(rules("w.md", `\`wish/bots-q7\` in ${MAC}zorblax`, list), [`home-path:${MAC}zorblax`]);
  assert.deepEqual(rules("other.md", "`wish/bots-q7`", list), ["private-name:q7"]);
  assert.deepEqual(rules(LIST_FILE, '"text": "`wish/bots-q7`"', list), [], "the list may name what it allows");
});

test("an allowed path fragment is cut only where its user name ends: a longer path is still a hit (#819)", () => {
  const brain = `${LINUX}brain`;
  const list = { lines: [{ file: "t.kt", text: brain, why: "a fixture path" }] };
  for (const after of ['"', "'", "`", "/src", " ", ",", ")", ""]) {
    assert.deepEqual(rules("t.kt", `git("${brain}${after}`, list), [], `the fixture itself, then ${JSON.stringify(after)}`);
  }
  for (const more of ["storm", "2", ".old", "-x", "_y"]) {
    assert.deepEqual(rules("t.kt", `at ${brain}${more}/notes`, list), [`home-path:${brain}${more}`], `${more} makes another user`);
  }
  assert.deepEqual(rules("t.kt", `${brain}/a and ${brain}storm/b and "${brain}"`, list), [`home-path:${brain}storm`],
    "each place is judged on its own: the fixture is cut, the longer path between them is not");
  // Every home-path form, and a text that goes on past the user name, which nothing can extend.
  for (const home of [`${MAC}ana`, `${WIN}ana`]) {
    const allow = { lines: [{ file: "t.kt", text: home, why: "a fixture path" }] };
    assert.deepEqual(rules("t.kt", `x ${home} y`, allow), []);
    assert.deepEqual(rules("t.kt", `x ${home}bel y`, allow), [`home-path:${home}bel`]);
  }
  const anchored = { lines: [{ file: "t.kt", text: `${brain}/`, why: "a fixture path" }] };
  assert.deepEqual(rules("t.kt", `${brain}/src and ${brain}storm/src`, anchored), [`home-path:${brain}storm`]);
  // A text that is no home path is cut wherever it is, as before.
  const branch = { lines: [{ file: "t.kt", text: "wish/bots-q7", why: "a branch" }] };
  assert.deepEqual(rules("t.kt", "wish/bots-q7x and `wish/bots-q7`", branch), []);
});

test("every home-path entry of the list: a longer path in its file is still a hit (#819)", () => {
  const list = loadList();
  const home = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[A-Za-z0-9._-]+/g;
  let probed = 0;
  list.lines.forEach((entry, i) => {
    for (const m of entry.text.matchAll(home)) {
      const end = m.index + m[0].length;
      const longer = `${entry.text.slice(0, end)}zz${entry.text.slice(end)}`;
      const hits = scan(entry.file, longer, list).filter((h) => h.rule === "home-path");
      assert.equal(hits.length, 1, `lines[${i}] hides a longer path in ${entry.file}`);
      probed += 1;
    }
  });
  assert.ok(probed >= 20, `probed only ${probed} entries: the home-path entries were not found`);
});

test("the list holds one entry per file and text: a repeat is refused (#819)", () => {
  const entry = { file: "a.md", text: "x", why: "a fixture" };
  assert.throws(() => checkList({ lines: [entry, { ...entry, file: "b.md" }, { ...entry, why: "again" }] }),
    { message: "privacy-list: lines[2] repeats lines[0]: one entry per file and text" });
  assert.doesNotThrow(() => checkList({ lines: [entry, { ...entry, file: "b.md" }, { ...entry, text: "y" }] }));
  const lines = loadList().lines;
  assert.equal(new Set(lines.map((l) => JSON.stringify([l.file, l.text]))).size, lines.length);
});

test("the list is exempt at whatever path the chosen root gives it", () => {
  const list = { deny: DENY, lines: [{ file: "w.md", text: "`wish/bots-q7`" }] };
  const text = '"text": "`wish/bots-q7`"';
  for (const listFile of [LIST_FILE, "herdr/scripts/privacy-list.json"])
    assert.deepEqual(scan(listFile, text, list, undefined, listFile), [], `${listFile} may name what it allows`);
  assert.deepEqual(scan("other.md", text, list, undefined, "herdr/scripts/privacy-list.json").map((h) => h.rule),
    ["private-name"], "outside the list, the same text is still a hit");
});

// A PNG with the given chunks (no CRC check: the checker does not verify them).
function png(chunks) {
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  for (const [type, data] of chunks) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    parts.push(len, Buffer.from(type, "latin1"), data, Buffer.alloc(4));
  }
  return Buffer.concat(parts);
}

test("PNG text chunks and other metadata are scanned; pixel data is not", () => {
  const home = `${MAC}zorblax/shot.png`;
  const image = png([
    ["IHDR", Buffer.alloc(13)],
    ["tEXt", Buffer.from(`Source\0${home}`, "latin1")],
    ["zTXt", Buffer.concat([Buffer.from("Comment\0\0", "latin1"), deflateSync(Buffer.from("made on quokkanet"))])],
    ["iTXt", Buffer.concat([Buffer.from("XML:com.adobe.xmp\0\x01\0en\0\0", "latin1"), deflateSync(Buffer.from(mail("bob", "corp.com")))])],
    ["eXIf", Buffer.from("\0\0Artist\0tapir-lab\0", "latin1")],
    ["IDAT", Buffer.from(`${MAC}hidden in pixels`, "latin1")],
    ["IEND", Buffer.alloc(0)],
  ]);
  assert.deepEqual(rules("shot.png", fileText(image)),
    [`home-path:${MAC}zorblax`, "private-name:quokkanet", `email:${mail("bob", "corp.com")}`, "private-name:tapir-lab"]);
  assert.deepEqual(rules("plain.png", fileText(png([["IHDR", Buffer.alloc(13)], ["pHYs", Buffer.alloc(9)], ["IEND", Buffer.alloc(0)]]))), []);
});

test("other binary files are scanned by their readable strings", () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0, 0]), Buffer.from(`Exif\0Artist ${MAC}zorblax\0`, "latin1")]);
  assert.deepEqual(rules("photo.jpg", fileText(jpeg)), [`home-path:${MAC}zorblax`]);
});

test("the scan root is the repository's top level: a hit outside herdr/ fails the check", () => {
  const { root, script } = fixtureRepo({ list: FAKE_LIST, files: { "docs/note.md": `on ${FAKE}/t2\n` } });
  const fromRoot = runCheck(script, root);
  assert.equal(fromRoot.status, 1);
  assert.match(fromRoot.output, /docs\/note\.md:1: private-name:/);
  const fromHerdr = runCheck(script, join(root, "herdr"));
  assert.equal(fromHerdr.status, 1, "run from herdr/: the git top level is still the repository root");
  assert.match(fromHerdr.output, /docs\/note\.md:1: private-name:/);
});

test("the privacy gate rejects a 1Password service-account token without logging it", (t) => {
  const file = "docs/probe.txt";
  const canary = "ops" + "_" + "eyJ" + "A".repeat(200);
  const { root, script } = fixtureRepo({ files: { [file]: `fixture\n${canary}\n` } });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = runCheck(script, join(root, "herdr"));
  assert.equal(run.status, 1);
  assert.ok(!run.output.includes(canary), "the CLI output must redact the canary");
  assert.ok(run.output.split("\n").includes(`${file}:2: secret: ops_…`), "the CLI must report the redacted finding");
});

test("the standalone pack scans from its own root, script and list beside each other", () => {
  const { root, script } = fixtureRepo({ at: "scripts", list: FAKE_LIST, files: { "docs/note.md": `on ${FAKE}\n` } });
  const run = runCheck(script, join(root, "docs"));
  assert.equal(run.status, 1);
  assert.match(run.output, /docs\/note\.md:1: private-name:/);
});

test("an allow-listed line passes, and the list itself may name it", () => {
  const allowed = "`wish/" + FAKE + "`";
  const list = { ...FAKE_LIST, lines: [{ file: "docs/ok.md", text: allowed, why: "a branch name in the fixture" }] };
  const { root, script } = fixtureRepo({ list, files: { "docs/ok.md": `- **Branch:** ${allowed}\n` } });
  const run = runCheck(script, root);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /privacy-check: clean/);
});

test("a pending folder is skipped until its issue cleans it, top-level or one part of apps/", () => {
  const { root, script } = fixtureRepo({
    list: { ...FAKE_LIST, pending: [{ folder: "docs", issue: "#795" }, { folder: "apps/pocket", issue: "#795" }] },
    files: { "docs/note.md": `on ${FAKE}\n`, "apps/pocket/note.md": `on ${FAKE}\n` },
  });
  const clean = runCheck(script, root);
  assert.equal(clean.status, 0, clean.output);
  assert.match(clean.output, /2 folder\(s\) pending #795: docs, apps\/pocket/);
  mkdirSync(join(root, "apps", "other"), { recursive: true });
  writeFileSync(join(root, "apps", "other", "note.md"), `on ${FAKE}\n`);
  const dirty = runCheck(script, root);
  assert.equal(dirty.status, 1);
  assert.match(dirty.output, /apps\/other\/note\.md:1: private-name:/);
});

test("a pending folder skips only itself, not a sibling sharing its prefix", () => {
  const { root, script } = fixtureRepo({
    list: { ...FAKE_LIST, pending: [{ folder: "apps/pocket", issue: "#795" }] },
    files: { "apps/pocket/note.md": `on ${FAKE}\n`, "apps/pocket-x/note.md": `on ${FAKE}\n` },
  });
  const run = runCheck(script, root);
  assert.equal(run.status, 1, "the sibling is still scanned");
  assert.match(run.output, /apps\/pocket-x\/note\.md:1: private-name:/);
  assert.doesNotMatch(run.output, /apps\/pocket\/note\.md/);
});

test("a pending folder skips only its own path, not the same name nested elsewhere", () => {
  const { root, script } = fixtureRepo({
    list: { ...FAKE_LIST, pending: [{ folder: ".genie", issue: "#795" }] },
    files: { ".genie/note.md": `on ${FAKE}\n`, "herdr/.genie/note.md": `on ${FAKE}\n` },
  });
  const run = runCheck(script, root);
  assert.equal(run.status, 1, "the nested folder is still scanned");
  assert.match(run.output, /herdr\/\.genie\/note\.md:1: private-name:/);
  assert.doesNotMatch(run.output, /^\.genie\/note\.md/m);
});

test("the pending entries are one folder each, with their issue", () => {
  const pending = pendingFolders(loadList());
  const folders = new Set();
  for (const { folder, issue } of pending) {
    assert.match(folder, /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/, `${folder} is repo-relative`);
    assert.ok(!folder.split("/").some((part) => part === "." || part === ".."), `${folder} stays in the tree`);
    assert.match(issue, /^#\d+$/);
    assert.ok(!folders.has(folder), `${folder} appears once`);
    folders.add(folder);
  }
  assert.throws(() => pendingFolders({ pending: [{ folder: "apps/../docs", issue: "#795" }] }), /folder path/);
  assert.throws(() => pendingFolders({ pending: [{ folder: "/apps", issue: "#795" }] }), /folder path/);
  assert.throws(() => pendingFolders({ pending: [{ folder: "apps" }] }), /folder path/);
  assert.throws(() => pendingFolders({ pending: [{ folder: "apps", issue: "#795" }, { folder: "apps", issue: "#796" }] }),
    /duplicate/);
});

test("the pending list only shrinks: it names exactly the folders still waiting, never a new one", () => {
  const folders = pendingFolders(loadList()).map((entry) => entry.folder).sort();
  const added = folders.filter((folder) => !PENDING_CEILING.includes(folder));
  assert.deepEqual(added, [], "a pending folder was added: clean it or allow its fixtures instead");
  assert.deepEqual(folders, [...PENDING_CEILING].sort(),
    "a pending folder was cleaned: take it out of PENDING_CEILING too, so it cannot come back");
});

test("in the standalone pack a pending folder is a path from the pack's root, never re-based", () => {
  // The monorepo's entries name folders the pack does not have, so they skip nothing there; a
  // monorepo path to one of the pack's own folders (herdr/docs) does not skip the pack's docs/.
  const { root, script } = fixtureRepo({
    at: "scripts",
    list: { ...FAKE_LIST, pending: [{ folder: "apps/desktop", issue: "#795" }, { folder: "herdr/docs", issue: "#795" }] },
    files: { "docs/note.md": `on ${FAKE}\n`, "mods/note.md": "nothing private\n" },
  });
  const run = runCheck(script, root);
  assert.equal(run.status, 1, "the pack's own docs/ is still scanned");
  assert.match(run.output, /^docs\/note\.md:1: private-name:/m);
  assert.match(run.output, /2 folder\(s\) pending #795: apps\/desktop, herdr\/docs/, "the entries are still named");
  rmSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "apps", "desktop"), { recursive: true });
  writeFileSync(join(root, "apps", "desktop", "note.md"), `on ${FAKE}\n`);
  const skipped = runCheck(script, root);
  assert.equal(skipped.status, 0, `a folder the root has at that same path is skipped: ${skipped.output}`);
});

test("the list's shape is checked: every key has its type, and an unknown key is refused", () => {
  const sha256 = hashTerm(FAKE);
  const good = {
    deny: [{ sha256, kind: "machine" }, { sha256, kind: "machine", exact: true, lowercaseOnly: false }],
    users: ["you"], emails: [mail("bob", "corp.com")],
    lines: [{ file: "a.md", text: "x", why: "a fixture" }],
    pending: [{ folder: "docs", issue: "#1" }],
  };
  assert.equal(checkList(good), good);
  assert.equal(checkList({}).deny, undefined, "every key is optional");
  assert.doesNotThrow(() => loadList(), "the list in the tree passes its own check");
  const refused = (list, message) => assert.throws(() => checkList(list), { message });
  for (const list of [null, [], "x", 3]) refused(list, "privacy-list: the list must be an object");
  refused({ ...good, pendng: [] }, /^privacy-list: unknown key "pendng" \(known: deny, users, emails, lines, pending\)$/);
  for (const key of ["deny", "users", "emails", "lines", "pending"]) {
    refused({ ...good, [key]: {} }, `privacy-list: ${key} must be an array`);
    refused({ ...good, [key]: "x" }, `privacy-list: ${key} must be an array`);
  }
  refused({ users: ["you", ""] }, "privacy-list: users[1] must be a non-empty string");
  refused({ emails: [7] }, "privacy-list: emails[0] must be a non-empty string");
  refused({ deny: ["x"] }, "privacy-list: deny[0] must be an object");
  refused({ deny: [{ kind: "machine" }] }, "privacy-list: deny[0] has no sha256");
  refused({ deny: [{ sha256 }] }, "privacy-list: deny[0] has no kind");
  refused({ deny: [{ sha256: sha256.toUpperCase(), kind: "machine" }] }, "privacy-list: deny[0].sha256 must be a sha256 in lowercase hex");
  refused({ deny: [{ sha256: sha256.slice(1), kind: "machine" }] }, "privacy-list: deny[0].sha256 must be a sha256 in lowercase hex");
  refused({ deny: [{ sha256, kind: "" }] }, "privacy-list: deny[0].kind must be a non-empty string");
  refused({ deny: [{ sha256, kind: "machine", exact: "true" }] }, "privacy-list: deny[0].exact must be true or false");
  refused({ deny: [{ sha256, kind: "machine", lowercaseOnly: 1 }] }, "privacy-list: deny[0].lowercaseOnly must be true or false");
  refused({ deny: [good.deny[0], { sha256, kind: "machine", name: "x" }] },
    /^privacy-list: deny\[1\] has the unknown key "name" \(known: sha256, kind, exact, lowercaseOnly\)$/);
  for (const key of ["file", "text", "why"]) {
    const { [key]: _gone, ...rest } = good.lines[0];
    refused({ lines: [rest] }, `privacy-list: lines[0] has no ${key}`);
    refused({ lines: [{ ...good.lines[0], [key]: "" }] }, `privacy-list: lines[0].${key} must be a non-empty string`);
    refused({ lines: [{ ...good.lines[0], [key]: ["x"] }] }, `privacy-list: lines[0].${key} must be a non-empty string`);
  }
  refused({ lines: [{ ...good.lines[0], line: 3 }] }, /^privacy-list: lines\[0\] has the unknown key "line" /);
  refused({ pending: [{ folder: "docs" }] }, "privacy-list: pending[0] has no issue");
  refused({ pending: [{ folder: 3, issue: "#1" }] }, "privacy-list: pending[0].folder must be a non-empty string");
  refused({ pending: [{ folder: "docs", issue: "#1", owner: "x" }] }, /^privacy-list: pending\[0\] has the unknown key "owner" /);
});

test("the checker refuses a malformed list in one line, exit 2, and scans nothing", () => {
  const { root, script } = fixtureRepo({
    list: { ...FAKE_LIST, allow: [] },
    files: { "docs/note.md": `on ${FAKE}\n` },
  });
  const run = runCheck(script, root);
  assert.equal(run.status, 2, run.output);
  assert.match(run.output, /^privacy-list: unknown key "allow" /);
  assert.doesNotMatch(run.output, /note\.md|clean/);
});

test("a clean copy of the tracked tree is clean, the checker and this test included", (t) => {
  const { copy, script } = cleanTree(t);
  const run = runCheck(script, copy);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /privacy-check: clean/);
});

test("an untracked scratch folder at the repository root, as parallel tests leave, cannot fail it", (t) => {
  // Planted in a repository made for this test, under the temp folder, never at this checkout's
  // root: a run killed here leaves a temp folder behind, not a fake hit the real check then reports.
  const { root, script } = fixtureRepo({ list: FAKE_LIST, files: { "docs/note.md": "nothing private\n" } });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root });
  git("add", "-A");
  git("commit", "-q", "-m", "a clean tree");
  const scratch = mkdtempSync(join(root, "privacy-scratch-"));
  writeFileSync(join(scratch, "note.md"), `on ${MAC}scratchuser\n`);
  const dirty = runCheck(script, root);
  assert.equal(dirty.status, 1, "the working-tree check does see the scratch folder");
  assert.match(dirty.output, /^privacy-scratch-[^/]+\/note\.md:1: home-path:/m);
  const { copy, script: copied } = cleanTree(t, root, script);
  const run = runCheck(copied, copy);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /privacy-check: clean/);
});
