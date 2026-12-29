// The one door, checked statically (refs #431, #448, #450): a folder leaves mods/ and a file leaves
// layouts/ only through mods/am-sidebar/layoutSafe.mjs change(). Every .js and .mjs under herdr/mods
// (Pocket Link left out: it owns its folder) and am/ (its tests left out, and am/pocket/link/, the
// byte copies of Pocket Link; am/pocket/pocket.mjs, the part's manager, is scanned) is scanned for rmSync,
// renameSync, unlinkSync, cpSync, rmdirSync, layoutSafe.mjs removePath (#550: rmSync that never
// follows a link), fs.promises' rm, rename, unlink and cp, a bare
// rm/rename/unlink call (an injected one), and a program run through Herdr's io or an exec (`rm`,
// `mv`, `cp`, a `find` that deletes: mods/am-mods moves its folders that way, inside Herdr). A call outside
// layoutSafe.mjs fails unless ALLOWLIST names it, with its reason: its target is never under mods/
// or layouts/, or (am-mods, which runs inside Herdr and cannot load layoutSafe.mjs) which guard
// covers it and which matrix rows. An entry nothing matches fails too, so the list stays the
// code's. am/'s byte-equal copies (am/copies.json) share their source's entries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const DOOR = "herdr/mods/am-sidebar/layoutSafe.mjs";

const CALL = new RegExp([
  String.raw`\b(?:rmSync|renameSync|unlinkSync|cpSync|rmdirSync|removePath)\s*\(`,
  String.raw`\b(?:fs|fsp|promises)\s*\.\s*(?:rm|rename|unlink|cp|rmdir)\s*\(`,
  String.raw`(?<![\w.$])(?:rm|rename|unlink)\s*\(`,
  String.raw`\b(?:run\s*\(\s*io\s*,|(?:io\.)?exec\s*\()\s*["'\`](?:/bin/)?(?:rm|mv|cp|find|rmdir|unlink)["'\`]`,
].join("|"), "g");

/** The call starting at `at` in `text`, up to its closing parenthesis, whitespace folded. */
function callAt(text, at) {
  let depth = 0, quote = null;
  for (let i = text.indexOf("(", at); i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return text.slice(at, i + 1).replace(/\s+/g, " ");
  }
  return text.slice(at, at + 80).replace(/\s+/g, " ");
}

const files = (dir, skip) => readdirSync(dir).sort().flatMap((n) => {
  const p = join(dir, n);
  if (skip(p)) return [];
  if (statSync(p).isDirectory()) return files(p, skip);
  return /\.(m?js)$/.test(n) ? [p] : [];
});

/**
 * Every call in scope: `{ file, canonical, line, call }`, `file` a repository path and `canonical`
 * its source when it is one of am/'s copies. A function's own name (`function rename(`) and a line
 * that is a comment are not calls.
 */
export function scan(repo = REPO) {
  const copies = new Map(JSON.parse(readFileSync(join(repo, "am", "copies.json"), "utf8")).files.map((f) => [f.to, f.from]));
  const rel = (p) => relative(repo, p).split("\\").join("/");
  const inScope = [
    ...files(join(repo, "herdr", "mods"), (p) => /[/\\](pocket-link|node_modules|test)$/.test(p)),
    ...files(join(repo, "am"), (p) => /[/\\](node_modules|test)$/.test(p) || rel(p) === "am/pocket/link"),
  ];
  return inScope.flatMap((path) => {
    const file = rel(path);
    const text = readFileSync(path, "utf8");
    const found = [];
    for (const m of text.matchAll(CALL)) {
      const lineStart = text.lastIndexOf("\n", m.index) + 1;
      const before = text.slice(lineStart, m.index);
      if (/^\s*(\/\/|\*|\/\*)/.test(before) || /\bfunction\s*$/.test(before)) continue;
      const call = callAt(text, m.index);
      // A find only lists, unless it deletes or runs rm/mv on what it finds.
      if (/^\S*\(\s*(?:io\s*,\s*)?["'`]find["'`]/.test(call) && !/"-delete"|"-exec",\s*"(?:rm|mv)"/.test(call)) continue;
      found.push({ file, canonical: copies.get(file) ?? file, line: text.slice(0, m.index).split("\n").length, call });
    }
    return found;
  });
}

/**
 * The calls that stay outside layoutSafe.mjs: `[file, call, count, reason]`, `file` the source (an
 * am/ copy shares it), `call` as scan() folds it, `count` how many times each scanned copy holds it.
 */
export const ALLOWLIST = [
  ["herdr/mods/am-markdown/vendor/mermaid.min.js", "unlink(e)", 1, "the vendored mermaid library, unchanged: its linker's method on a parsed document in memory, run only in the headless browser page, no file"],
  ["herdr/mods/am-markdown/mermaid.js", "fs.unlink(`${dir}/${name}`)", 1, "prune: a drawn diagram's size file in the preview's own cache (data/am-markdown), a month old"],
  ["herdr/mods/am-markdown/mermaid.js", "fs.unlink(`${dir}/${key}.svg`)", 1, "prune: that diagram's picture in the same cache (data/am-markdown)"],
  ["herdr/mods/am-markdown/mermaid.js", "fs.unlink(sheet)", 1, "draw: the page it just wrote for the headless browser, in the same cache (data/am-markdown)"],
  ["herdr/mods/am-mods/core.js", "run(io, \"mv\", [path, to])", 1, "am-mods runs inside Herdr through its io and cannot load layoutSafe.mjs: moveAside, a package's mods/ folder or layouts/ file moved to automagik-herdr/backup (never deleted). Remove is guarded in main.js removeGuard (layoutGuard, packageLayoutGuard); an update keeps the shown layout it no longer ships (applyInstall held, #431) and a mod it no longer ships that the shown layout's blocks name (applyInstall heldMods, #490); matrix: package update and package remove rows"],
  ["herdr/mods/am-mods/core.js", "run(io, \"cp\", [\"-RP\", `${src}/.`, `${dst}/`])", 1, "carryPrivate: a mod's private paths copied into its staged folder (automagik-herdr/staging), never into mods/"],
  ["herdr/mods/am-mods/core.js", "run(io, \"rm\", [\"-rf\", dst])", 1, "carryPrivate: a path inside the staged folder (automagik-herdr/staging) replaced by the person's copy"],
  ["herdr/mods/am-mods/core.js", "run(io, \"cp\", [\"-P\", src, dst])", 1, "carryPrivate: a private file copied into the staged folder (automagik-herdr/staging)"],
  ["herdr/mods/am-mods/core.js", "run(io, \"cp\", [\"-R\", `${plan.base}/mods/${m}`, stage])", 1, "applyInstall: a package's mod copied from its fetched checkout into automagik-herdr/staging"],
  ["herdr/mods/am-mods/core.js", "io.exec(\"rm\", [\"-rf\", stage])", 2, "applyInstall: its own staged folders under automagik-herdr/staging, removed after a swap or a failure"],
  ["herdr/mods/am-mods/core.js", "run(io, \"mv\", [stage, dest])", 1, "am-mods runs inside Herdr through its io and cannot load layoutSafe.mjs: applyInstall places a staged mod into mods/ after moveAside took the old one (rolled back on failure); not a removal. Matrix: package update rows"],
  ["herdr/mods/am-mods/core.js", "run(io, \"cp\", [`${plan.base}/layouts/${l}`, to])", 1, "am-mods runs inside Herdr through its io and cannot load layoutSafe.mjs: applyInstall writes a package's layout into layouts/ (a name LAYOUT_NAME admits, never over one it did not record). Matrix: package update rows"],
  ["herdr/mods/am-mods/core.js", "io.exec(\"rm\", [\"-f\", to])", 1, "am-mods runs inside Herdr through its io and cannot load layoutSafe.mjs: applyInstall's rollback removes only the layouts/ files it placed in this run"],
  ["herdr/mods/am-mods/core.js", "io.exec(\"mv\", [live, stage])", 1, "am-mods runs inside Herdr through its io and cannot load layoutSafe.mjs: applyInstall's rollback moves the mods it placed in this run back to staging"],
  ["herdr/mods/am-mods/core.js", "io.exec(\"mv\", [to, live])", 1, "am-mods runs inside Herdr through its io and cannot load layoutSafe.mjs: applyInstall's rollback puts each folder or layout moveAside took back where it was"],
  ["herdr/mods/am-mods/core.js", "run(io, \"rm\", [where])", 1, "am-mods runs inside Herdr through its io and cannot load layoutSafe.mjs: removeLocal of a symlinked mod removes only the link in mods/ (the folder it points to stays); guarded by main.js removeGuard (layoutGuard). Matrix: package remove | symlinked mod folder"],
  ["herdr/mods/am-mods/core.js", "run(io, \"mv\", [`${appHome}/${onOff(!enabled)}/${name}`, `${appHome}/${to}/${name}`])", 1, "am-mods runs inside Herdr through its io and cannot load layoutSafe.mjs: setEnabled moves a mod between mods/ and mods-disabled/; off is guarded by main.js (layoutGuard on the shown layout, #305)"],
  ["herdr/mods/am-mods/main.js", "exec(\"find\", [cacheDir(), \"-mindepth\", \"1\", \"-maxdepth\", \"1\", \"-mmin\", \"+60\", \"-exec\", \"rm\", \"-rf\", \"{}\", \"+\"])", 1, "the mod manager's fetch cache (cacheDir, under data/am-mods), entries older than an hour"],
  ["herdr/mods/am-mods/main.js", "exec(\"rm\", [\"-rf\", this.review.fetched.dir])", 2, "a fetched package checkout in the mod manager's cache (data/am-mods)"],
  ["herdr/mods/am-mods/main.js", "exec(\"rm\", [\"-rf\", fetched.dir])", 2, "a fetched package checkout in the mod manager's cache (data/am-mods)"],
  ["herdr/mods/am-sidebar/update.mjs", "cpSync(join(modsDir, h.mod), join(next, h.mod), { recursive: true, verbatimSymlinks: true })", 1, "a held mod copied INTO the new kept set (.prev-next-), read from mods/ and never written there"],
  ["herdr/mods/am-sidebar/update.mjs", "cpSync(layoutRefOf(modsDir), join(dir, KEPT_LAYOUT))", 1, "the layout reference copied into a kept set; it reads the state folder's copy, never layouts/"],
  ["herdr/mods/am-sidebar/update.mjs", "cpSync(src, dst, { recursive: true, verbatimSymlinks: true })", 1, "carryPrivate: a private path copied into a staged folder or the kept set, never into mods/"],
  ["herdr/mods/am-sidebar/update.mjs", "removePath(dst, { recursive: true, force: true })", 1, "carryPrivate: a private path copied into a staged folder or the kept set, never into mods/"],
  ["herdr/mods/am-sidebar/update.mjs", "rename(next, prevSetOf(modsDir))", 1, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(`${path}.tmp`, path)", 1, "writeMarker: the ownership record in the state folder"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(aside, lock)", 1, "the update lock (<app home>/automagik-herdr/update.lock) and its aside/gone names, in the state folder"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(gone, lock)", 1, "the update lock (<app home>/automagik-herdr/update.lock) and its aside/gone names, in the state folder"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(lock, aside)", 1, "the update lock (<app home>/automagik-herdr/update.lock) and its aside/gone names, in the state folder"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(lock, gone)", 1, "the update lock (<app home>/automagik-herdr/update.lock) and its aside/gone names, in the state folder"],
  ["herdr/mods/am-sidebar/update.mjs", "removePath(aside, { recursive: true, force: true })", 1, "the update lock (<app home>/automagik-herdr/update.lock) and its aside/gone names, in the state folder"],
  ["herdr/mods/am-sidebar/update.mjs", "removePath(gone, { recursive: true, force: true })", 1, "the update lock (<app home>/automagik-herdr/update.lock) and its aside/gone names, in the state folder"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(join(state, old), join(backupOf(modsDir), name))", 1, "carryV1: v0.2's kept copies, from the state folder into its backup/"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(old, prevSetOf(modsDir))", 1, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(prevSetOf(modsDir), old)", 1, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(tmp, autoFileOf(modsDir))", 1, "the auto-update file (auto.json) in the state folder"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(tmp, file)", 4, "restore notification and saveHeld/saveRestore/saveCheck: held-mods.json, restored-mods.json and unchecked-mods.json in the state folder, beside the record, never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/update.mjs", "rmSync(file, { force: true })", 1, "saveHeld: held.json in the state folder"],
  ["herdr/mods/am-sidebar/update.mjs", "rmSync(join(stateDirOf(modsDir), name), { force: true })", 1, "clearNotes: a previous update's restore/check notes (restored-mods.json/unchecked-mods.json) in the state folder, never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/update.mjs", "renameSync(tmp, link)", 2, "the command link in the bin folder (~/.local/bin/automagik-herdr) and its temp link"],
  ["herdr/mods/am-sidebar/update.mjs", "removePath(tmp, { force: true })", 4, "the command link in the bin folder (~/.local/bin/automagik-herdr) and its temp link"],
  ["herdr/mods/am-sidebar/update.mjs", "removePath(keysTmp, { force: true })", 1, "writeKeys: its own temp file beside keys.json in the app home (keys.json itself goes through change()), never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/update.mjs", "rmSync(dir, { recursive: true, force: true })", 1, "a staging folder or temp file it made itself (mkdtemp in tmpdir, or staging-/tgz folders in the state folder)"],
  ["herdr/mods/am-sidebar/update.mjs", "rmSync(next, { recursive: true, force: true })", 2, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/update.mjs", "removePath(old, { recursive: true, force: true })", 1, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/update.mjs", "removePath(path, { recursive: true, force: true })", 1, "dropSet (#671): the failed release's folders in the state folder's .prev-next- and the emptied kept set (.prev/.prev-old-), beside mods/, never in it; a restore removes them so a manual rollback cannot reinstall the bad pack"],
  ["herdr/mods/am-sidebar/update.mjs", "rmSync(staging, { recursive: true, force: true })", 2, "a staging folder or temp file it made itself (mkdtemp in tmpdir, or staging-/tgz folders in the state folder)"],
  ["herdr/mods/am-sidebar/update.mjs", "rmSync(tgzDir, { recursive: true, force: true })", 2, "a staging folder or temp file it made itself (mkdtemp in tmpdir, or staging-/tgz folders in the state folder)"],
  ["herdr/mods/am-sidebar/parts.mjs", "renameSync(join(prev, m), join(next, m))", 1, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/parts.mjs", "renameSync(next, prev)", 1, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/parts.mjs", "renameSync(prev, old)", 1, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/parts.mjs", "removePath(old, { recursive: true, force: true })", 1, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/parts.mjs", "removePath(prev, { recursive: true, force: true })", 1, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/parts.mjs", "rmSync(next, { recursive: true, force: true })", 2, "the pack's state folder (<app home>/automagik-herdr: the record, held.json, the kept set .prev, its .prev-next-/.prev-old- neighbours), beside mods/, never in it"],
  ["herdr/mods/am-sidebar/parts.mjs", "rmSync(join(state, f), { force: true })", 1, "--purge: the state folder's own files (hooks journal, layout reference, held.json)"],
  ["herdr/mods/am-sidebar/parts.mjs", "rmSync(markerOf(ctx.modsDir), { force: true })", 1, "the ownership record in the state folder"],
  ["herdr/mods/am-sidebar/parts.mjs", "rmSync(stableBriefingPath(ctx.appHome))", 1, "the briefing's files under <app home>/automagik-herdr/ (briefed/, seen ledgers, its entry point)"],
  ["herdr/mods/am-sidebar/parts.mjs", "renameSync(tmp, link)", 1, "the command link in the bin folder (~/.local/bin/automagik-herdr) and its temp link"],
  ["herdr/mods/am-sidebar/parts.mjs", "removePath(tmp, { force: true })", 1, "the command link in the bin folder (~/.local/bin/automagik-herdr) and its temp link"],
  ["herdr/mods/am-sidebar/parts.mjs", "unlinkSync(link)", 1, "the command link in the bin folder (~/.local/bin/automagik-herdr) and its temp link"],
  ["herdr/mods/am-sidebar/parts.mjs", "rmSync(tmp, { recursive: true, force: true })", 1, "packSource: the temp folder (mkdtemp in tmpdir) a checkout is packed into"],
  ["herdr/mods/am-sidebar/migrateHome.mjs", "cpSync(f.file, keys ? join(backupDir, \"keys.json\") : join(backupDir, \"layouts\", basename(f.file)), { force: false, errorOnExist: true })", 1, "the migration's backup folder (<app home>/automagik-herdr/backup/<date>): its copies and journal; it reads layouts/, never writes there"],
  ["herdr/mods/am-sidebar/migrateHome.mjs", "cpSync(join(home, old), join(home, now), { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false })", 1, "migrate.js PATH_RENAMES: app-home files and data/ folders (data/mod-manager, the projects file), never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/migrateHome.mjs", "renameSync(journalPath, join(backupDir, REVERTED))", 1, "the migration's backup folder (<app home>/automagik-herdr/backup/<date>): its copies and journal"],
  ["herdr/mods/am-sidebar/migrateHooks.mjs", "renameSync(tmp, link)", 2, "an agent's settings file in a project (.claude/settings.json and the like) or the CLI link, never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/migrateHooks.mjs", "renameSync(tmp, path)", 1, "an agent's settings file in a project (.claude/settings.json and the like) or the CLI link, never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/migrateHooks.mjs", "rmSync(tmp, { force: true })", 1, "an agent's settings file in a project (.claude/settings.json and the like), never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/migrateHooks.mjs", "removePath(tmp, { force: true })", 2, "the CLI link's temp link in the bin folder (~/.local/bin), never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/briefing.mjs", "renameSync(tmp, path)", 1, "the briefing's files under <app home>/automagik-herdr/ (briefed/, seen ledgers, its entry point)"],
  ["herdr/mods/am-sidebar/briefingEntry.mjs", "renameSync(tmp, path)", 1, "the briefing's files under <app home>/automagik-herdr/ (briefed/, seen ledgers, its entry point)"],
  ["herdr/mods/am-sidebar/briefingEntry.mjs", "rmSync(path, { force: true })", 1, "the briefing's files under <app home>/automagik-herdr/ (briefed/, seen ledgers, its entry point)"],
  ["herdr/mods/am-sidebar/briefingEntry.mjs", "rmSync(tmp, { force: true })", 1, "the briefing's files under <app home>/automagik-herdr/ (briefed/, seen ledgers, its entry point)"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(lock, aside)", 1, "the CLI's own files: .herdr/bots.json in a project, its lock and temp files beside them"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(aside)", 1, "the CLI's own files: .herdr/bots.json in a project, its lock and temp files beside them"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(lock)", 1, "the CLI's own files: .herdr/bots.json in a project, its lock and temp files beside them"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(ledgerLock)", 1,
    "a linked detach removes its own attach.jsonl.lock under automagik-herdr/ after checking the holder token"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(source)", 1,
    "a copied, untracked worker report in its worktree, outside Herdr's mods/ and layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(workerReportReceiptPath(lock))", 1,
    "the worker hand-over receipt under <app home>/automagik-herdr/locks, consumed once"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(resultPath)", 1,
    "the private watcher result under <app home>/automagik-herdr/locks, once both ends open it"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(old)", 1,
    "an expired Markdown file in the worker's reports directory, outside mods/ and layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(file, aside)", 1,
    "quarantine watch.json beside itself in am's checked state folder, outside mods/ and layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(temp)", 1,
    "the temporary project marker in am's checked projects directory, outside mods/ and layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(path)", 6,
    "the CLI's .herdr/bots.json, lock and temp files, and Antigravity cache temp file (#809), "
    + "under <app home>/automagik-herdr/ where applicable. RFC 0043's own expired, stale or "
    + "committed previews and requests in automagik-herdr/accounts-previews and "
    + "data/am-quota/plan-requests. Abandoned worker hand-over receipts and watcher results "
    + "under <app home>/automagik-herdr/locks"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(owner)", 1, "an owner file in an Accounts lock removed only after the recorded process is proved gone"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "rmdirSync(path)", 1, "an empty Accounts lock directory, beside the plan or the Claude login record"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(staged)", 1, "the Accounts lock's staged owner file removed when its creation fails"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "rmdirSync(stage)", 1, "the Accounts lock's empty staging directory removed when its owner file cannot be created"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(stage, path)", 1, "publish the Accounts lock directory and owner together, beside the plan or Claude login record"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(join(dir, token))", 1, "release only the Accounts lock owner's own uniquely named marker"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "rmdirSync(dir)", 2, "remove the empty Accounts lock or staging directory after releasing its owned marker; and (#1635) the linked machine's emptied per-launch briefing folder <app home>/automagik-herdr/briefings/<core id>.<uuid>, once its pane has ended: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "rmSync(join(dir, basename(file)), { force: true })", 1, "#1635: the one launch briefing file inside a linked machine's ended per-launch folder <app home>/automagik-herdr/briefings/<core id>.<uuid>/: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(join(attempt.home, name))", 1, "rotate only timestamped auth.json backups within the approved local Codex home"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(unit)", 1, "the revive login service's own systemd user unit under ~/.config/systemd/user (#939), only when its first line is the pack's mark: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(plist)", 1, "the revive login service's own launchd agent under ~/Library/LaunchAgents (#939), only after launchd let go of its label and only when the plist's second line is the pack's mark: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(leaseUnit)", 1, "the marked lease timer's units under ~/.config/systemd/user, after disabling the timer"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(leasePlist)", 1, "the marked lease agent under ~/Library/LaunchAgents, after launchd releases its label"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "rename(tmp, path)", 1, "the Accounts writer renames private temp files onto its own records, including the dispatch receipt beside claude-logins.json under the login lock"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(path, aside)", 1, "a corrupt <app home>/accounts-plan.json kept aside beside itself (accounts-plan.json.corrupt-<time>) before a Manage commit replaces it; RFC 0043 delivery 2's own records under the app home: never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(aside, planPath())", 1, "the corrupt accounts-plan.json put back from its aside name when the replacing write failed; RFC 0043 delivery 2's own records under the app home: never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(path, claimed)", 1, "a panel's private request file under <app home>/data/am-quota/plan-requests claimed by rename so one CLI process reads it; RFC 0043 delivery 2's own records under the app home: never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(claimed)", 1, "the claimed request file under <app home>/data/am-quota/plan-requests removed once read; RFC 0043 delivery 2's own records under the app home: never under mods/ or layouts/"],
  ["herdr/mods/am-quota/main.js", "exec(\"rm\", [\"-f\", \"--\", path])", 2, "a file the panel just wrote and could not restrict to 0600, removed: its set-login writer record (<app home>/data/am-quota/writer.json) or a private request file under <app home>/data/am-quota/plan-requests; RFC 0043 delivery 2's own records under the app home: never under mods/ or layouts/"],
  ["herdr/mods/am-quota/main.js", "exec(\"rm\", [\"-f\", \"--\", `${appDir()}/${REQUESTS_DIR}/${id}.json`])", 1, "the panel's private request file under <app home>/data/am-quota/plan-requests, removed after the CLI answered; RFC 0043 delivery 2's own records under the app home: never under mods/ or layouts/"],
  ["herdr/mods/am-quota/main.js", "exec(\"rm\", [\"-f\", \"--\", files.out, files.code, `${files.code}.tmp`])", 1, "a private CLI run's own output and exit-code files under <app home>/data/am-quota/runs (RFC 0043's fleet read), removed after the panel read them: never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(tmp)", 10,
    "temporary siblings of queued restarts, handoff failures, attention and linked updates under "
    + "<app home>/automagik-herdr, accounts records under <app home>/data/am-quota or beside "
    + "<app home>/accounts-plan.json, project .herdr/bots.json and its lock, and private holder "
    + "state or worker reports under am's checked reports directory, outside mods/ and layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(tmp, file)", 7, "queued-restarts.json (one writer, saveRestartQueue, #1557), handoff-failures.json (#1556) and linked-updates.json (the linked machines' update and install observations, #954 and #206) and their sibling temp files under <app home>/automagik-herdr, and the accounts fleet record fleet.json under <app home>/data/am-quota (RFC 0043), never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(tmp, path)", 3,
    "temporary siblings of project .herdr/bots.json and its lock, the CLI's launch briefings "
    + "and holder state under <app home>/automagik-herdr, and worker reports under am's checked "
    + "reports directory, outside mods/ and layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(fresh, path)", 1, "the Bot login reader's sequence memory under <app home>/automagik-herdr/, a bare-number file, in the source and its am copy: never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "unlinkSync(fresh)", 1, "the Bot login reader's own sequence-memory temp file under <app home>/automagik-herdr/, removed only when its rename failed, in the source and its am copy: never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(from, to)", 1, "the refresh's own Antigravity model cache temp file under <app home>/automagik-herdr/ renamed onto its cache: never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/automagik-herdr.mjs", "renameSync(tmp, settings.path)", 1, "the Antigravity launch permission file under <app home>/automagik-herdr/agy-settings, written 0600 and renamed onto its deterministic path: never under mods/ or layouts/"],
  ["herdr/mods/am-sidebar/modelCache.js", "rename(tmp, path)", 2, "the injected rename of the refresh's own Antigravity model cache temp file under <app home>/automagik-herdr/ onto its cache: never under mods/ or layouts/; the caller supplies rename"],
  ["herdr/mods/am-sidebar/create.js", "exec(\"/bin/mv\", [from, to])", 1, "the Antigravity model cache's temp file under <app home>/automagik-herdr/ renamed onto its cache (the form's fs API has no rename): never under mods/ or layouts/ (#809)"],
  ["herdr/mods/am-sidebar/create.js", "fs.unlink(path)", 1, "a failed model-cache write or rename removes only its own temp file beside the cache under <app home>/automagik-herdr/: never under mods/ or layouts/ (#809)"],
  ["herdr/mods/am-sidebar/spaceIcon.js", "fs.unlink(scratch)", 1, "a space icon the sidebar wrote under <app home>/space-icons/ (spaceIconModel.js leftover) or its scratch file"],
  ["herdr/mods/am-sidebar/spaceIcon.js", "fs.unlink(`${appHome()}/${drop}`)", 2, "a space icon the sidebar wrote under <app home>/space-icons/ (spaceIconModel.js leftover) or its scratch file"],
  ["herdr/mods/am-sidebar/hcProxy.mjs", "unlinkSync(path)", 1, "the proxy's own stale per-pane socket under $XDG_RUNTIME_DIR/automagik-hc-proxy/<terminal>/hc.sock: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/hcProxy.mjs", "unlinkSync(socketPath)", 2, "the proxy's own per-pane socket when it closes or a start fails after listen: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/hcProxy.mjs", "renameSync(tmp, plan.path)", 1, "the proxy's write of an approved worker's Antigravity permission file under the data root's approved/agy-settings (bound read-only to the sandbox): never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/approved.js", "rename(tmp, path)", 1,
    "the 0600 roster record under <data root>/approved (renameSync, injectable for the failed-write test): never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/approved.js", "unlinkSync(tmp)", 1,
    "the roster record's temp file under <data root>/approved: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/aeFacts.mjs", "unlinkSync(tmp)", 1,
    "the gate check key's own temp file beside gate-check.key under <app home>/automagik-herdr/: never mods/ or layouts/"],
  ["herdr/mods/am-quota/switch.js", "fs.unlink(p)", 1, "am-quota's Codex payload under its data folder (write.js payloadDir)"],
  ["herdr/mods/am-quota/switch.js", "unlink(scratch)", 1, "am-quota's Codex payload under its data folder (write.js payloadDir)"],
  ["am/lib/self.mjs", "cpSync(dir, staging, { recursive: true, verbatimSymlinks: true })", 1, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home"],
  ["am/lib/self.mjs", "renameSync(staging, join(store, name))", 1, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home"],
  ["am/lib/self.mjs", "renameSync(tmp, join(store, \"record.json\"))", 1, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home"],
  ["am/lib/self.mjs", "renameSync(tmp, join(store, name))", 1, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home"],
  ["am/lib/self.mjs", "removePath(join(store, \"previous\"), { force: true })", 1, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home"],
  ["am/lib/self.mjs", "removePath(link, { force: true })", 1, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home (and am's own command link)"],
  ["am/lib/self.mjs", "rmSync(staging, { recursive: true, force: true })", 1, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home"],
  ["am/lib/self.mjs", "removePath(store, { recursive: true, force: true })", 1, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home"],
  ["am/lib/self.mjs", "rmSync(work, { recursive: true, force: true })", 2, "the private folder a release unpacks into, made by mkdtemp in tmpdir for a local update or inside am's parts store for a linked signed install"],
  ["am/lib/self.mjs", "renameSync(tmp, link)", 2, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home (and am's own command link)"],
  ["am/lib/self.mjs", "renameSync(tmp, path)", 2, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home (and the briefing entry point am places)"],
  ["am/lib/self.mjs", "removePath(join(store, name), { recursive: true, force: true })", 2, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home"],
  ["am/lib/self.mjs", "rmSync(path, { force: true })", 1, "am's parts store ($AM_HOME/parts: am's own record, versions and links), never Herdr's app home: the store lock it made"],
  ["am/lib/self.mjs", "removePath(path, { force: true })", 1, "unlink the stable briefing entry in the app home's state directory only when it points into am's parts store"],
  ["am/lib/self.mjs", "rmSync(tmp, { force: true })", 1, "remove am's temporary record in its parts store"],
  ["am/lib/self.mjs", "removePath(tmp, { force: true })", 2, "remove a temporary store link in am's parts store or a temporary command link in ~/.local/bin without following it (#1645)"],
  ["am/lib/self.mjs", "rmSync(owner, { force: true })", 2, "remove only the uniquely named owner file in the store's reclaim directory, on confirmed owner death or release"],
  ["am/lib/self.mjs", "renameSync(staged, reclaim)", 1, "publish the uniquely named staging directory as the stale lock's reclaim directory, both inside am's parts store"],
  ["am/lib/self.mjs", "rmSync(staged, { recursive: true, force: true })", 1, "remove the private mkdtemp directory for a staged reclaim owner inside am's parts store after publication or failure"],
  ["am/lib/self.mjs", "rmdirSync(reclaim)", 1, "remove the reclaim directory in am's parts store only if empty after releasing the owned marker"],
  ["am/lib/self.mjs", "renameSync(path, aside)", 1, "move the stale store lock to a unique sibling inside am's parts store while holding reclaim ownership"],
  ["am/lib/self.mjs", "removePath(aside, { force: true })", 1, "remove the stale lock moved to its unique sibling inside am's parts store"],
  ["am/lib/self.mjs", "rmdirSync(dir)", 1, "remove only empty directories on the am store or ~/.local/bin paths that were absent before a failed linked install"],
  ["am/lib/self.mjs", "renameSync(stagedMarker, marker)", 1, "publish the signed install's flushed recovery marker from its private extraction directory to the root of am's parts store"],
  ["am/lib/self.mjs", "renameSync(staging, placed)", 1, "publish the verified extract as a version directory within am's parts store"],
  ["am/lib/self.mjs", "removePath(previous.path, { force: true })", 1, "remove the previous link in am's parts store when the signed install has no rollback slot"],
  ["am/lib/self.mjs", "rmSync(marker)", 2, "remove the fixed verification marker in am's parts store after its installed launcher passes verification, during a signed install or before a local mutation"],
  ["am/lib/self.mjs", "removePath(link.path, { force: true })", 1, "undo a signed install's newly created current or previous store link or either command link in ~/.local/bin"],
  ["am/lib/self.mjs", "rmSync(record.path, { force: true })", 1, "undo a signed install's creation of record.json inside am's parts store when there was no prior record"],
  ["am/lib/self.mjs", "rmSync(placed, { recursive: true, force: true })", 1, "remove only the new signed version directory in am's parts store after restoring the prior links and record"],
  ["am/lib/self.mjs", "rmSync(marker, { force: true })", 1, "remove only the marker the failed attempt created in am's parts store after restoring its prior state"],
  ["am/pocket/pocket.mjs", "renameSync(temp, path)", 1, "save()/remove(): one of Pocket Link's own records: record.json, pending.json and a slot's marker in $AM_HOME/parts/pocket.link, or am-owner.json and purge.pending in Pocket Link's state folder (~/.local/state/automagik-pocket-link*), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "rmSync(temp, { force: true })", 1, "save()/remove(): one of Pocket Link's own records: record.json, pending.json and a slot's marker in $AM_HOME/parts/pocket.link, or am-owner.json and purge.pending in Pocket Link's state folder (~/.local/state/automagik-pocket-link*), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "unlinkSync(path)", 1, "save()/remove(): one of Pocket Link's own records: record.json, pending.json and a slot's marker in $AM_HOME/parts/pocket.link, or am-owner.json and purge.pending in Pocket Link's state folder (~/.local/state/automagik-pocket-link*), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "cpSync(join(source.folder, path), target)", 1, "copies am's own pocket/ files into a new staging folder inside Pocket Link's part store ($AM_HOME/parts/pocket.link: its slots, links, record and journal), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "cpSync(join(current, MODULES), join(folder, MODULES), { recursive: true, verbatimSymlinks: true })", 1, "reuses the current slot's bridge node_modules in a staging folder; both inside Pocket Link's part store ($AM_HOME/parts/pocket.link: its slots, links, record and journal), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "rmSync(join(folder, MODULES), { recursive: true, force: true })", 1, "drops node_modules that failed the native probe from a staging folder inside Pocket Link's part store ($AM_HOME/parts/pocket.link: its slots, links, record and journal), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "rmSync(folder, { recursive: true, force: true })", 1, "removes this run's own failed staging folder inside Pocket Link's part store ($AM_HOME/parts/pocket.link: its slots, links, record and journal), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "rmSync(path)", 2, "a lock this run holds ($AM_HOME/parts/.pocket.link.lock, the state folder's service.lock, the login service folder's .herdr-pocket-link.lock) or one of Pocket Link's known state files in its recorded state folder (purge, after the owner and folder checks); never Herdr's app home"],
  ["am/pocket/pocket.mjs", "renameSync(temp, file)", 1, "swaps the current/previous link of Pocket Link's part store ($AM_HOME/parts/pocket.link: its slots, links, record and journal), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "unlinkSync(temp)", 1, "removes this run's own temporary link in Pocket Link's part store ($AM_HOME/parts/pocket.link: its slots, links, record and journal), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "rmSync(join(store, name), { recursive: true, force: true })", 2, "prunes dead staging folders and marked slots other than current and previous in Pocket Link's part store ($AM_HOME/parts/pocket.link: its slots, links, record and journal), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "rmdirSync(path)", 1, "removes Pocket Link's part store or its state folder only when empty (uninstall); never Herdr's app home"],
  ["am/pocket/pocket.mjs", "renameSync(prepared.folder, slot(store, current))", 1, "moves a verified staging folder to its slot, both inside Pocket Link's part store ($AM_HOME/parts/pocket.link: its slots, links, record and journal), never Herdr's app home"],
  ["am/pocket/pocket.mjs", "rmSync(prepared.folder, { recursive: true, force: true })", 1, "removes this run's staging folder left after a failed commit inside Pocket Link's part store ($AM_HOME/parts/pocket.link: its slots, links, record and journal), never Herdr's app home"],
  ["herdr/mods/am-sidebar/dshTui.mjs", "renameSync(temp, path)", 1, "writeAtomic: dsh-TUI's shim in ~/.local/bin, DSH's dsh-tui profile files under ~/.dsh (or $DSH_HOME) and dsh-TUI's ~/.dsh-tui state: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/dshTui.mjs", "removePath(cwd, { recursive: true, force: true })", 1, "a temp folder the dsh plugin run works in (mkdtemp in tmpdir)"],
  ["herdr/mods/am-sidebar/dshTui.mjs", "removePath(shim, { force: true })", 1, "the dsh-tui shim in ~/.local/bin: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/dshTui.mjs", "removePath(join(profile, RECORD_FILE), { force: true })", 1, "the installer's own ownership record in the dsh-tui profile: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/dsh-sandbox.mjs", "renameSync(tmp, path)", 1, "dsh-sandbox's atomic profile write: the dsh-tui profile's cordis.patch.yml under ~/.dsh (or $DSH_HOME), never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/dsh-sandbox.mjs", "unlinkSync(tmp)", 1, "the sibling temp file of dsh-sandbox's atomic profile write: never mods/ or layouts/"],
  ["am/runner/locks.mjs", "unlinkSync(path)", 1, "the member runner's own stale socket, at the socket path its template config names under the runner's own folder: the runner is not a Herdr mod and holds no mods/ or layouts/ path"],
  ["am/runner/locks.mjs", "rmSync(join(this.dir, entry), { recursive: true, force: true })", 1, "a stray file the socket peer proof left in the member runner's own proof folder (mode 1730), swept by the runner that owns it: never mods/ or layouts/"],
  ["am/runner/locks.mjs", "unlinkSync(file)", 1, "the one empty proof file the peer just made in the member runner's own proof folder: it is captured by lstat and removed before the captured stat is checked (a refused proof leaves nothing behind), never mods/ or layouts/"],
  ["am/runner/main.mjs", "unlinkSync(resolved.socket)", 2, "the member runner's own socket, removed when listen fails and when it stops: never mods/ or layouts/"],
  ["am/runner/spawn.mjs", "renameSync(tmp, config.state)", 1, "the member runner's own member-to-uid state: a temp file beside the state path its template config names is renamed onto it, never mods/ or layouts/"],
  ["am/runner/spawn.mjs", "unlinkSync(tmp)", 1, "the member runner's own state temp file, removed after a failed write or sync: never mods/ or layouts/"],
  ["herdr/mods/am-sidebar/bin/hc-socket-mask.mjs", "rmSync(egress.dir, { recursive: true, force: true })", 1, "the sandbox wrapper's own 0700 egress temp folder (makeEgressDir under XDG_RUNTIME_DIR or HOME), holding one pane's egress socket and relay; never mods/ or layouts/"],
];

test("every rm, rename, unlink and cp outside layoutSafe.mjs is one the allowlist names", () => {
  const found = scan().filter((f) => f.file !== DOOR && f.canonical !== DOOR);
  const counts = new Map();
  for (const f of found) {
    const key = `${f.file}\0${f.call}`;
    counts.set(key, { ...f, n: (counts.get(key)?.n ?? 0) + 1 });
  }
  const allowed = new Map(ALLOWLIST.map(([file, call, count, reason]) => [`${file}\0${call}`, { count, reason }]));
  const problems = [];
  for (const f of counts.values()) {
    const entry = allowed.get(`${f.canonical}\0${f.call}`);
    if (!entry) problems.push(`${f.file}:${f.line}: ${f.call}: outside layoutSafe.mjs and not in the allowlist (route it through change(), or allowlist it with why its target is never under mods/ or layouts/)`);
    else if (entry.count !== f.n) problems.push(`${f.file}: ${f.call}: ${f.n} call(s), the allowlist says ${entry.count}`);
  }
  const seen = new Set([...counts.values()].map((f) => `${f.canonical}\0${f.call}`));
  for (const [file, call] of ALLOWLIST) if (!seen.has(`${file}\0${call}`)) problems.push(`${file}: ${call}: an allowlist entry nothing matches`);
  assert.deepEqual(problems, []);
});

test("every allowlist entry gives its reason, once", () => {
  const keys = ALLOWLIST.map(([file, call]) => `${file}\0${call}`);
  assert.equal(new Set(keys).size, keys.length, "an entry twice");
  for (const [file, call, count, reason] of ALLOWLIST) {
    assert.ok(Number.isInteger(count) && count > 0, `${file}: ${call}: a count`);
    assert.ok(typeof reason === "string" && reason.length > 20, `${file}: ${call}: a reason`);
  }
});

test("the scan sees the calls it is for", () => {
  // layoutSafe.mjs itself holds the door's renames and removes; a scan that found none would pass anything.
  const door = scan().filter((f) => f.file === DOOR).map((f) => f.call);
  assert.ok(door.some((c) => c.startsWith("renameSync(")) && door.some((c) => c.startsWith("rmSync(")) && door.some((c) => c.startsWith("rename(")), door.join("\n"));

  // mods/am-mods's io: moveAside's mv and removeLocal's rm of a link, both into mods/ or layouts/.
  const io = scan().filter((f) => f.file === "herdr/mods/am-mods/core.js").map((f) => f.call);
  assert.ok(io.includes('run(io, "mv", [path, to])') && io.includes('run(io, "rm", [where])'), io.join("\n"));
  // layoutSafe.mjs removePath (#550) is scanned like rmSync: relinkCli's temp link, and am's copy of it.
  assert.ok(scan().some((f) => f.file === "herdr/mods/am-sidebar/update.mjs" && f.call === "removePath(tmp, { force: true })"));
  assert.ok(scan().some((f) => f.file === "am/update.mjs" && f.call === "removePath(tmp, { force: true })"));
  // #566: the lock's aside/gone names and the older kept set (update.mjs, am's copy too), and parts.mjs's .prev/.prev-old-.
  for (const file of ["herdr/mods/am-sidebar/update.mjs", "am/update.mjs"]) {
    for (const v of ["aside", "gone", "old"]) assert.ok(scan().some((f) => f.file === file && f.call === `removePath(${v}, { recursive: true, force: true })`), `${file}: ${v}`);
  }
  for (const v of ["old", "prev"]) assert.ok(scan().some((f) => f.file === "herdr/mods/am-sidebar/parts.mjs" && f.call === `removePath(${v}, { recursive: true, force: true })`), v);
  // A find that only lists is not a call; one that deletes is.
  assert.ok(!scan().some((f) => f.file === "herdr/mods/am-footer/contributions.js"));
  assert.ok(scan().some((f) => f.file === "herdr/mods/am-mods/main.js" && f.call.startsWith('exec("find"')));
});


// Every module specifier a source names: `from "x"` closes any import/export, single or multiline
// (`  a, b } from "x"` included); a bare `import "x"`; a dynamic `import("x")`.
const IMPORTS = /^\s*(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/gm;
const specifiers = (source) => [...source.matchAll(IMPORTS)].map(([, from, bare, dynamic]) => from ?? bare ?? dynamic);

test("#1509 the import scanner sees multiline, bare and dynamic forms", () => {
  const sample = [
    'import { a, b,',
    '  c, d } from "./multi.js";',
    'import {',
    '  e,',
    '} from "node:fs";',
    'import "./bare.js";',
    'export { f } from "./again.js";',
    'const g = await import("node:os");',
    // Not imports: display text and a string that read like `from "x"` (inspect.js's shape).
    'const shown = `${who} from ${where}`;',
    'const line = "copied from \' : \'";',
  ].join("\n");
  assert.deepEqual(specifiers(sample), ["./multi.js", "node:fs", "./bare.js", "./again.js", "node:os"]);
});

test("#1509 Herdr mod entry points never reach Node-prefixed imports", () => {
  const mods = join(REPO, "herdr", "mods");
  const seen = new Set();
  const problems = [];
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const specifier of specifiers(source)) {
      if (specifier.startsWith(".")) {
        const target = join(dirname(file), specifier);
        if (existsSync(target)) visit(target); else problems.push(`${relative(REPO, file)} imports a missing ${specifier}`);
      }
      else if (specifier.startsWith("node:")) problems.push(`${relative(REPO, file)} imports ${specifier}`);
    }
  };
  const entries = readdirSync(mods).map((name) => join(mods, name, "main.js")).filter(existsSync);
  for (const entry of entries) visit(entry);
  assert.ok(seen.has(join(mods, "am-sidebar", "restart.js")), "the sidebar's transitive imports were visited");
  assert.deepEqual(problems, []);
});
