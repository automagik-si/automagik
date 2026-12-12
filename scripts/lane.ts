#!/usr/bin/env bun
/**
 * The plugin lane: plugins have a route of their own, apart from the desktop app's releases
 * and from Omni's and Genie's. A merge into dev that changes only the plugins (the Bot team,
 * the welcome) is released as a patch (3.N.P) with the plugin tarballs alone, no desktop build;
 * every release, full or patch, then updates one signed manifest that every consumer reads:
 *
 *   https://github.com/automagik-si/automagik/releases/download/plugin-lane/lane.json
 *   https://github.com/automagik-si/automagik/releases/download/plugin-lane/lane.json.sig
 *
 * The rolling `plugin-lane` release holds only those two files; the tarballs stay on their own
 * versioned release (immutable, so a consumer that cached a version can still serve it). The
 * desktop app installs the plugins from it without a new build (apps/desktop src/lane.js), and
 * Omni's market serves them without an Omni release. The signature is ed25519 over the exact
 * bytes of lane.json, detached, base64; the public keys are plugin-lane/keys.json.
 *
 *   bun scripts/lane.ts kind <last-full-tag> [<last-tag>]       am | meter | herdr | pocket | plugins | full: what the commits since need
 *   bun scripts/lane.ts herdr <last-tag>                         yes | no: whether the release rebuilds the herdr pack
 *   bun scripts/lane.ts meter <tag>                              yes | no: whether the release builds usagemeter
 *   bun scripts/lane.ts meter-since <last-tag> [<lane-version> [<prerelease-tag>...]]  the tag the meter's changes are measured from
 *   bun scripts/lane.ts pocket <tag>                             yes | no: whether the release rebuilds Pocket's app
 *   bun scripts/lane.ts pocket-since <last-tag> [<lane-version>] the tag Pocket's changes are measured from
 *   bun scripts/lane.ts ships <last-tag>                         yes | no: whether anything since it reaches an install
 *   bun scripts/lane.ts next-patch                               the next patch release: 3.N.(P+1) on the newest 3.N
 *   bun scripts/lane.ts pack-addons <dir>                          pack the add-ons the lane carries into dir, with addons.json
 *   bun scripts/lane.ts manifest <plugins.json> <base> <issuedAt> [addons.json]  print lane.json for a release's plugins.json
 *   bun scripts/lane.ts roles-manifest <version> <issuedAt> [dir]  print roles.json for a versioned release
 *   bun scripts/lane.ts pack-roles <dir> <version> <sha> <history>  pack roles with an explicit predecessor decision
 *   bun scripts/lane.ts check-roles [sha]                         validate the selected role sources
 *   bun scripts/lane.ts stamp-bundled-solver <version>            record the Solver digest for a plugin cut
 *   bun scripts/lane.ts sign <file>                             print its signature (the key in PLUGIN_LANE_KEY, PEM)
 *   bun scripts/lane.ts verify <lane.json> <lane.json.sig>       check it against plugin-lane/keys.json
 *   bun scripts/lane.ts verify-roles <roles.json> <roles.json.sig> <version>  check the catalog against plugin-lane/keys.json and the release version
 *
 * The herdr pack (herdr/, docs/rfcs/0011-monorepo-parts-and-releases.md) is a part of its own: no
 * desktop build or plugin reads it, and Herdr installs it from its own tarball. A release whose
 * shipping changes since the last release (any tag) are all under herdr/ is a `herdr` patch, 3.N.P
 * with the pack alone: no desktop build, no plugin tarballs, no new lane. Any release that has a
 * shipping herdr/ change since the last release attaches the pack (`herdr`), whatever its kind.
 *
 * Pocket's phone app (apps/pocket/, same RFC, "Pocket") is a part the same way: no desktop build or
 * plugin reads it, and phones update from latest.json on the rolling pocket-lane release. A release
 * whose shipping changes since the last release are all under apps/pocket/, or under apps/pocket/ and
 * herdr/, is a `pocket` patch: the app (and the pack, when herdr/ shipped too), no desktop build, no
 * plugin tarballs, no new lane. Any release with a shipping apps/pocket/ change since the build phones
 * have (the version pocket-lane names, `pocket-since`) builds the signed APK and its latest.json
 * (`pocket`), whatever its kind: a Pocket change that shipped only in a prerelease, or whose lane post
 * failed, is built again by the next release. Pocket Link
 * (herdr/mods/pocket-link) is under herdr/ and goes with the pack's lane.
 *
 * am, the one command (am/, docs/rfcs/0012-am-cli-and-parts.md), is the part every release carries:
 * every kind attaches automagik-am-<v>.tgz. A release whose shipping changes since the last release
 * are all am's (its part.json `paths`) is an `am` patch, 3.N.P with am alone. am's changes never
 * make a release more than it is otherwise: herdr/ and am/ together (a herdr change resyncing
 * am's copies of the pack's CLI) is a `herdr` patch, and an am change beside plugin changes is
 * still a plugin patch.
 *
 * usagemeter, the token meter (meter/usagemeter/, docs/rfcs/0017-usagemeter-crate.md), is a binary
 * part with a lane of its own the same way: a release whose shipping changes since the last release
 * are all the meter's (with or without am's) is a `meter` patch, 3.N.P with the meter's four binaries
 * alone. The meter never makes a release more than it is otherwise: meter with herdr/ is a `herdr`
 * patch, with apps/pocket/ a `pocket` patch, beside plugins a plugin patch. Any release with a
 * shipping meter/usagemeter/ change since the build machines have (the version meter-lane names,
 * `meter-since`) builds the meter (`meter`), whatever its kind. meter/statusline and meter/schema
 * never ship. The lane is held shut until both hold: the query contract's `attribution.precision`
 * allows `actor_interval` (RFC 0021 delivery 2 widens it before the first meter release), and
 * meter/usagemeter/meter-keys.json lists a key (the key comes first: no public unsigned meter
 * binary). Until then the crate ships nothing, as before this lane (`meterHeld`).
 */
import { createHash, createPrivateKey, createPublicKey, sign as signBytes, verify as verifyBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import type { ReleasePlugins } from './release-plugins';
import { CRATES, FIELDS, MAX_PART, VERSION, cargoVersionLine } from './version';

export const ROOT = join(import.meta.dir, '..');
export const LANE_RELEASE = 'plugin-lane';
export const SCHEMA_VERSION = 1;
export const KEY_ID = 'automagik-2026-10';
export const ROLES_REPOSITORY = 'https://github.com/automagik-si/automagik';
const DOWNLOADS = 'https://github.com/automagik-si/automagik/releases/download/';
const ROLE_ROOT = 'apps/bots-dsh/roles';
const ROLE_SOURCE = /^apps\/bots-dsh\/roles\/[^/]+\/[^/]+$/;
const MAX_ROLE_CATALOG = 256 * 1024;
const MAX_ROLE_COUNT = 200;
// The plugins this release lane ships and updates. None of Unfold's is one: they left this
// repository for Unfold's own, whose release ships them (RFC 0020); this repository's releases
// attach no tarball of any and its lane names none. Whoever installed one keeps it.
/** Released tarballs listed in plugins.json and omitted from desktop builds, profiles and lane readers. */
export const SERVER_PLUGINS = ['multiuser-dsh'];
const PLUGINS = ['acp-dsh', 'alex-dsh', 'bots-dsh', 'locale-pt-br-dsh', 'vault-dsh', 'vault-bitwarden-dsh', 'vault-bitwarden-secrets-dsh', 'vault-onepassword-dsh', 'welcome-dsh'];
const PROFILE = 'apps/desktop/profile/package.json';
// The add-ons the desktop profile pins that the lane carries too, so a pin move is a patch: each
// a reviewed fork with no dependencies of its own (its folder alone is the add-on) that declares
// engines.dsh. They go in lane.json's `addons`, apart from `plugins` (the ones Omni serves).
// None today: Oh My Claude, the one it carried, left the profile (Claude comes through pi-ai),
// and dsh-subscriptions has dependencies of its own.
export const LANE_ADDONS: string[] = [];
// What a plugin's own package.json may change in a plugin-only release: nothing it is
// installed or admitted by.
const INSTALL_FIELDS = ['name', 'dependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies', 'engines', 'dsh', 'main', 'exports', 'files'];
// What no build of the desktop app reads (its build reads apps/desktop and the plugins
// alone): the repository's release tooling and CI, the lane's own keys and notes, tests,
// and the notes at the root. A change there ships nothing to an installed app. The headless pet
// bake (apps/automagik-pets) is no plugin and no app build reads it; it ships on its own.
// The RFCs and notes under docs/ ship nothing either. In the herdr part: its notes (*.md at its top,
// docs/, .genie/ plans, the mockup) and its catalog, which installed mod managers read from dev
// directly, not from a release; and the layout entry's RECIPE.md and preview.png.
// In Pocket: its notes (*.md at its top) and docs/, and the Android project's scripts (the terminal
// page's test and the vendoring script), which no APK carries. Meter's local tools (meter/statusline: the
// Claude status line and the limits logger it wraps) run from a checkout on the owner's machine, and the
// herdr-meter doc's and the query contract's keeper (meter/schema) is read by tests and by other
// repositories at a commit: no release carries either. Inside the crate (meter/usagemeter/), its notes
// (*.md at its top) and its tests/ (Rust's name, which (^|/)test/ does not match) ship nothing; a change
// anywhere else in it rebuilds the meter (RFC 0017, "What never ships").
// The vendored scheduler (herdr/scheduler/, a byte-identical copy of DnzzL/herdr-automations, its own
// UPSTREAM.md) is Go source, not pack code: its binary ships from its own release lane
// (.github/workflows/scheduler-release.yml), so no release here packs or rebuilds it, and a scheduler
// refresh alone cuts nothing.
// herdr/scripts/ is the repository's tooling, which no pack carries: the workflow's checks and gates,
// the asset fetcher (release-assets.mjs), the generators whose committed output is what ships
// (themes.mjs), the catalog mod managers read from dev (catalog.mjs), the manifest and entry checks,
// the scheduler's pin checks, the privacy scan and its list, and herdr-ax's dev tool. The one
// exception is pack.mjs, which builds the attached tarball (HERDR_SHIPPING_SCRIPTS).
// The Windows helper's Linux image and its guest launcher (apps/desktop/wslc/: the Dockerfile,
// dsh-launch, the CI smoke and their tests; RFC 0016 delivery 2) are built by CI alone, and no
// shipped app reads them yet: the desktop build packages src/ and the build/ resources only. When
// Windows ships the helper (RFC 0016 delivery 6) this rule changes on purpose.
// The landing page (apps/landing: the page, its styles, assets and checks; #177) is static and
// ships from the site, never from a release: no app build and no plugin reads it (#370).
// Automagik ID (apps/id/) is an independently deployed Worker with D1, never a release asset.
// The server image (server/: the automagik-web Dockerfile, its build, smoke, scan and
// entrypoint) is built, scanned and published to ghcr.io by its own workflow
// (.github/workflows/server-image.yml); no release carries it as an asset (that workflow only
// adds server-image.json, the pushed image's digest, to the content release), so image-only
// changes cut no release. HOST_FILES below also ship as package assets.
// herdr/NOTICE never ships: pack.mjs archives only PACK_MODS and the layout files.
// The Unfold plugins left this repository for Unfold's own, whose release ships them (RFC 0020).
// Their apps/unfold- entry stays for good, as a guard: the release measures every path changed since
// the last release, deleted ones included, so without it the removal's deleted folders would count as
// shipping and cut a full release; and an Unfold folder that came back by mistake still cuts none.
// The server image (server/) ships from no release.
// The project-toolchain manifest (.automagik-toolchain.json) is read by a checkout's own
// bootstrap, never by a release: a change to it alone cuts no release.
// The sandbox runner (apps/dsh-sandbox/: the hc socket-mask wrapper, its profile row snippet and
// the install/check helper) rides the herdr pack's release, copied byte-equal by the pack at
// enablement; no release here carries it, so a change to it alone cuts no release, and it must
// never become a plugin tarball.
// The repository's Claude Code skills (.claude/skills/: the brand skill, which points agents at
// docs/brand) are read by an agent working in a checkout. No build, plugin, pack or app carries
// them, and nothing else under .claude/ is ever tracked (.gitignore).
// The published skills (skills/: the am skill, which teaches am to an agent) are read from the
// repository's default branch by `npx skills add`. No release carries them: am's tarball holds
// am/ alone.
// The only file under herdr/scripts/ that ships through: release.yml runs the tag's own
// herdr/scripts/pack.mjs ("Pack the herdr pack") to build the attached tarball, so a change to it
// alters what a release builds and ships. Every other file under herdr/scripts/ is tooling the pack
// never carries (the blanket rule below).
export const HERDR_SHIPPING_SCRIPTS = /^herdr\/scripts\/pack\.mjs$/;
const NEVER_SHIPPED = [/^am\/[^/]+\.md$/, /^\.github\//, /^scripts\//, /^plugin-lane\//, /(^|\/)test\//, /^[^/]+\.md$/, /^\.gitignore$/, /^\.automagik-toolchain\.json$/, /^apps\/automagik-pets\//, /^docs\//, /^apps\/unfold-[^/]+\//,
  /^herdr\/[^/]+\.md$/, /^herdr\/NOTICE$/, /^herdr\/(\.genie|docs|mockup|catalog)\//, /^herdr\/scheduler\//, /^herdr\/scripts\//,
  /^herdr-layout\/(RECIPE\.md|preview\.png)$/,
  /^apps\/pocket\/[^/]+\.md$/, /^apps\/pocket\/(docs|android\/scripts|android\/app\/src\/testGithub)\//, /^apps\/desktop\/wslc\//,
  /^meter\/(statusline|schema)\//, /^meter\/usagemeter\/[^/]+\.md$/, /^meter\/usagemeter\/tests\//,
  /^apps\/landing\//, /^apps\/id\//, /^server\//, /^apps\/dsh-sandbox\//, /^\.genie\//, /^\.claude\//,
  /^skills\//];
/**
 * The herdr part: everything under herdr/ (the pack's mods, installer and tooling) and its layout's
 * own entry folder, herdr-layout/ (the pack ships its automagik.json; RFC 0011).
 */
export const HERDR = /^herdr(-layout)?\//;
/** A part.json `paths` glob as a pattern: `**` any path, `*` any name. */
export const globPattern = (glob: string) =>
  new RegExp(`^${glob.split('**').map(part => part.split('*').map(text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')}$`);
/** The am part (RFC 0012): the paths its part.json names. */
export const amPaths = (manifest = JSON.parse(readFileSync(join(ROOT, 'am', 'part.json'), 'utf8')) as { paths: string[] }) => manifest.paths.map(globPattern);
const AM_PATHS = amPaths();
export const AM = { test: (path: string) => AM_PATHS.some(pattern => pattern.test(path)) };
/** The meter part (RFC 0017): the paths meter/usagemeter/part.json names. */
export const meterPaths = (manifest = JSON.parse(readFileSync(join(ROOT, 'meter', 'usagemeter', 'part.json'), 'utf8')) as { paths: string[] }) => manifest.paths.map(globPattern);
const METER_PATHS = meterPaths();
export const METER = { test: (path: string) => METER_PATHS.some(pattern => pattern.test(path)) };
/**
 * The query contract the meter answers (RFC 0018), whose `attribution.precision` RFC 0021 delivery 2
 * widens before the first meter release: once a release carries contract 1, widening it is contract 2.
 */
export const METER_CONTRACT = 'meter/schema/query/v1/envelope.schema.json';
/** The meter lane's public keys (scripts/meter-lane.ts): empty until the owner makes the key. */
export const METER_KEYS = 'meter/usagemeter/meter-keys.json';
/**
 * Whether the contract holds the meter lane: true while the contract (its schema's text, or undefined
 * when there is none) allows no `actor_interval` in `attribution.precision`, or does not parse. Only an
 * `attribution` object's own `properties.precision` counts: its `enum`, its `const`, and those of its
 * `oneOf`/`anyOf` branches, with a local `$ref` followed. Another field named `precision`, a mention in
 * a description, and anything under `not` or `if` (a negation, or a condition) never open it. Fails
 * closed: no contract, no meter release.
 */
export function contractHeld(contract: string | undefined): boolean {
  if (contract === undefined) return true;
  let schema: unknown;
  try { schema = JSON.parse(contract); } catch { return true; }
  const object = (node: unknown): node is Record<string, unknown> => !!node && typeof node === 'object' && !Array.isArray(node);
  // A local `$ref` ("#/$defs/x"), followed a few hops at most.
  const resolve = (node: unknown, hops = 0): unknown => {
    if (!object(node) || typeof node.$ref !== 'string' || !node.$ref.startsWith('#/') || hops > 8) return node;
    const target = node.$ref.slice(2).split('/').reduce<unknown>((at, key) => (object(at) ? at[key.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined), schema);
    return resolve(target, hops + 1);
  };
  // What a precision schema allows: its enum and const, and its oneOf/anyOf branches'.
  const allowed = (node: unknown): unknown[] => {
    const own = resolve(node);
    if (!object(own)) return [];
    return [...(Array.isArray(own.enum) ? own.enum : []), ...('const' in own ? [own.const] : []),
      ...['oneOf', 'anyOf'].flatMap(key => (Array.isArray(own[key]) ? (own[key] as unknown[]).flatMap(allowed) : []))];
  };
  // Every attribution object's precision, wherever a row is defined; never under `not` or `if`.
  const precisions = (node: unknown): unknown[] => {
    if (Array.isArray(node)) return node.flatMap(precisions);
    if (!object(node)) return [];
    return Object.entries(node).flatMap(([key, value]) => {
      if (key === 'not' || key === 'if') return [];
      const attribution = key === 'attribution' ? resolve(value) : undefined;
      const precision = object(attribution) && object(attribution.properties) ? attribution.properties.precision : undefined;
      return [...(precision === undefined ? [] : allowed(precision)), ...precisions(value)];
    });
  };
  return !precisions(schema).includes('actor_interval');
}

/**
 * Only an ed25519 public key in SPKI PEM counts as listed (PR 834's review): createPublicKey also
 * takes a private key (it derives the public half), a certificate or a raw form, and listing any
 * of those must hold the lane, never open it.
 */
export function isPublicSpki(pem: string): boolean {
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/.test(pem)) return false;
  try {
    const key = createPublicKey({ key: pem, format: 'pem' });
    return key.type === 'public' && key.asymmetricKeyType === 'ed25519';
  } catch { return false; }
}

/**
 * Whether the keys file (its text, or undefined when there is none) holds the meter lane: true while
 * it lists no key, that is no entry with a keyId and an ed25519 public key in SPKI PEM
 * (isPublicSpki), or does not parse.
 */
export function keysHeld(keys: string | undefined): boolean {
  if (keys === undefined) return true;
  let listed: unknown;
  try { listed = JSON.parse(keys).keys; } catch { return true; }
  if (!Array.isArray(listed)) return true;
  return !listed.some((entry) => {
    if (!entry || typeof entry.keyId !== 'string' || entry.keyId === '' || typeof entry.publicKey !== 'string') return false;
    return isPublicSpki(entry.publicKey);
  });
}

/**
 * Why the meter lane is held shut, or [] when it is open: it opens only when the contract allows
 * actor_interval in attribution.precision (RFC 0021 delivery 2) AND meter-keys.json lists a key
 * (Chat's decision, 2026-11-09: the key comes first, no public unsigned meter binary). While held, no
 * release builds, attaches or signs the meter, and the crate's changes count as shipping nothing.
 */
export function meterHold(contract: string | undefined, keys: string | undefined): string[] {
  return [
    ...(contractHeld(contract) ? [`${METER_CONTRACT}'s attribution.precision names no actor_interval (RFC 0021 delivery 2)`] : []),
    ...(keysHeld(keys) ? [`${METER_KEYS} lists no key (the owner's, RFC 0017 delivery 5)`] : []),
  ];
}
export const meterHeld = (contract: string | undefined, keys: string | undefined) => meterHold(contract, keys).length > 0;
/** The Pocket part: the phone app and its docs. Pocket Link is under herdr/. */
export const POCKET = /^apps\/pocket\//;

export interface LanePlugin {
  name: string;
  version: string;
  url: string;
  integrity: string;
  sha256: string;
  size: number;
  engines: { dsh: string };
}
export interface Lane {
  schemaVersion: number;
  publisher: 'automagik';
  keyId: string;
  /** Monotonic across releases: a consumer refuses a lane older than the last it took. */
  sequence: number;
  issuedAt: string;
  repository: string;
  version: string;
  commit: string;
  /** The desktop release line these plugins run on: an app of another 3.N waits for its own. */
  base: string;
  plugins: LanePlugin[];
  host?: ReturnType<typeof hostAssets>;
  /** The profile's add-ons at this release's pins (LANE_ADDONS), tarballs on the same release. */
  addons?: LanePlugin[];
}
export interface LaneAddon {
  version: string;
  file: string;
  integrity: string;
  size: number;
  engines: { dsh: string };
  /** The fork and commit the profile pins, as `github:<owner>/<repo>#<commit>`. */
  source: string;
}

/** A release's place in the lane's order: 3.N.P as N·10000 + P. */
export function sequenceOf(version: string): number {
  const match = /^3\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`not a release version: ${version}`);
  return Number(match[1]) * 10_000 + Number(match[2]);
}

const LOCKFILE = /(^|\/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml)$/;
// The pack build is the one herdr/scripts/ file that ships through; everything else there never ships.
// The image still ships independently. Changes to files also packed for package hosts
// need a plugin cut even when no desktop code changed.
const HOST_FILES = /^server\/(?:gate(?:-[\w-]+)?\.mjs|(?:lib|host-install|host-run|toolchain|profile-(?:state|update|lock|multiuser)|plugin-payload)\.mjs|package\.json|bun\.lock)$/;
const neverShipped = (path: string) => !HOST_FILES.test(path) && !HERDR_SHIPPING_SCRIPTS.test(path) && (path === 'marketplace/automagik.json' || NEVER_SHIPPED.some(pattern => pattern.test(path)));

/**
 * A file inside a plugin that its package does not carry (not in its package.json `files`), such
 * as its dev tools and lint script: no install sees it. A desktop plugin's dev/harness and lockfile still
 * count (the app's build reads them), and so does any file of a plugin whose `files` has a glob.
 */
export function unpackedIn(files: Record<string, string[]>) {
  return (path: string) => {
    // The release packs these as separate role tarballs.
    if (ROLE_SOURCE.test(path)) return false;
    const plugin = [...PLUGINS, ...SERVER_PLUGINS].find(name => path.startsWith(`apps/${name}/`));
    const carried = plugin ? files[plugin] : undefined;
    if (!plugin || !carried || carried.some(entry => /[*?![{]/.test(entry))) return false;
    const inside = path.slice(`apps/${plugin}/`.length);
    if (inside === 'package.json' || (PLUGINS.includes(plugin) && (inside.startsWith('dev/harness/') || LOCKFILE.test(inside)))) return false;
    return !carried.some(entry => (entry.endsWith('/') ? inside.startsWith(entry) : inside === entry || inside.startsWith(`${entry}/`)));
  };
}

/** Whether any of `changed` reaches an install: one that is neither never shipped nor `inert`. */
export const ships = (changed: string[], inert: (path: string) => boolean) => changed.some(path => !neverShipped(path) && !inert(path));

/** Whether any of `changed` (since the last release) ships in the herdr pack: the release rebuilds it. */
export const herdrShips = (changed: string[], inert: (path: string) => boolean = () => false) =>
  changed.some(path => HERDR.test(path) && !neverShipped(path) && !inert(path));

/** Whether any of `changed` (since the last release) ships in Pocket's app: the release rebuilds it. */
export const pocketShips = (changed: string[], inert: (path: string) => boolean = () => false) =>
  changed.some(path => POCKET.test(path) && !neverShipped(path) && !inert(path));

/** Whether any of `changed` (since the meter-since tag) ships in the meter: the release builds it. */
export const meterShips = (changed: string[], inert: (path: string) => boolean = () => false) =>
  changed.some(path => METER.test(path) && !neverShipped(path) && !inert(path));

/**
 * The tag the meter's changes are measured from: the release machines have, the version meter-lane's
 * meter.json names, when that is a tag here. Else the newest stable release (a release tag not among
 * `prereleases`): a prerelease never moves the lane, so a meter change that shipped only in one is
 * built again by the next stable release. But '' (build it) when there is none, or when the lane was
 * still held at it (`heldAt`), since no release has carried the meter then, and what changed in it
 * while held must not be lost.
 */
export function meterSince(last: string, laneVersion: string | undefined, tags: string[], heldAt: (tag: string) => boolean, prereleases: string[] = []): string {
  const tag = laneVersion && VERSION.test(laneVersion) ? `v${laneVersion}` : '';
  if (tag && tags.includes(tag)) return tag;
  const order = (t: string) => t.slice(1).split('.').map(Number);
  const newer = (a: string, b: string) => { const [x, y] = [order(a), order(b)]; return x[1] !== y[1] ? x[1] > y[1] : x[2] > y[2]; };
  const stable = [...tags, last].filter(t => VERSION.test(t.slice(1)) && t.startsWith('v') && !prereleases.includes(t) && (!last || !newer(t, last)))
    .reduce((best, t) => (!best || newer(t, best) ? t : best), '');
  return !stable || heldAt(stable) ? '' : stable;
}

/**
 * The tag Pocket's changes are measured from: the release whose build phones have, the version
 * pocket-lane's latest.json names, when that is a tag here; else `last`, the last release (before
 * the first Pocket release, or when the lane can't be read). A prerelease never moves pocket-lane, so
 * a Pocket change in one is still ahead of the lane and the next release builds it.
 */
export function pocketSince(last: string, laneVersion: string | undefined, tags: string[]): string {
  const tag = laneVersion && VERSION.test(laneVersion) ? `v${laneVersion}` : '';
  return tag && tags.includes(tag) ? tag : last;
}

/**
 * `am` when everything shipping in `sinceLast` (the changes since the last release, any tag, less the
 * `inertSince` ones, read against that release) is am's, `meter` when it is the meter's (with or without am's): that part alone. `herdr` when it is
 * under herdr/ (with or without the meter's and am's): the pack alone, no app and no plugin. `pocket` when it is all under apps/pocket/,
 * or under apps/pocket/ and the herdr part (herdr/, herdr-layout/): Pocket's app (the pack along when herdr/ shipped). Otherwise whether the changes since the last
 * full release are the plugins' alone: every changed path inside a plugin, or under herdr/ or apps/pocket/ (no app
 * build reads it), or one no app build reads (the market index and the version bumps the releases
 * themselves write, the release tooling, tests, `inert` ones), none in a plugin's dev/harness (that
 * moves DSH), no lockfile, and no field a plugin is installed or admitted by.
 */
export function kindOf(
  changed: string[],
  installChanged: (plugin: string) => boolean,
  inert: (path: string) => boolean = () => false,
  sinceLast?: string[],
  inertSince = inert,
): 'am' | 'meter' | 'herdr' | 'pocket' | 'plugins' | 'full' {
  const shipping = (sinceLast ?? []).filter(path => !neverShipped(path) && !inertSince(path));
  if (shipping.length > 0 && shipping.every(path => AM.test(path))) return 'am';
  if (shipping.length > 0 && shipping.every(path => METER.test(path) || AM.test(path))) return 'meter';
  if (shipping.length > 0 && shipping.every(path => HERDR.test(path) || METER.test(path) || AM.test(path))) return 'herdr';
  if (shipping.length > 0 && shipping.every(path => HERDR.test(path) || POCKET.test(path) || METER.test(path) || AM.test(path))) return 'pocket';
  if (changed.length === 0) return 'full';
  for (const path of changed) {
    if (neverShipped(path) || inert(path) || HERDR.test(path) || POCKET.test(path) || METER.test(path) || AM.test(path)) continue;
    if (HOST_FILES.test(path) || SERVER_PLUGINS.some(name => path.startsWith(`apps/${name}/`))) continue;
    const plugin = PLUGINS.find(name => path.startsWith(`apps/${name}/`));
    if (!plugin) return 'full';
    const inside = path.slice(`apps/${plugin}/`.length);
    if (inside.startsWith('dev/harness/') || LOCKFILE.test(inside)) return 'full';
  }
  return PLUGINS.some(installChanged) ? 'full' : 'plugins';
}

const pick = (json: Record<string, unknown>) => JSON.stringify(INSTALL_FIELDS.map(field => json[field] ?? null));

const CARGO_RELEASE_VERSION = /^version = "\d+\.\d+\.\d+"$/;

/**
 * Whether `path` changed only in the version fields a release's own bump writes (scripts/version.ts),
 * `before` being its text at the last tag and `after` its text now (undefined when either is missing:
 * then it is a real change). A JSON file with its version fields removed is the same before and
 * after; a plain-text one is a version alone in both; a crate's Cargo.toml or Cargo.lock (RFC 0017,
 * "Version") is the same with the crate's own version line removed, each an X.Y.Z, and nothing else
 * moved: so a `chore(release)` bump cuts no meter release, while a dependency or any other line does.
 */
export function versionOnly(path: string, before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined) return false;
  const crate = CRATES.find(({ dir }) => path === `${dir}/Cargo.toml` || path === `${dir}/Cargo.lock`);
  if (crate) {
    const kind = path.endsWith('.toml') ? 'toml' : 'lock';
    const strip = (text: string) => {
      const lines = text.split('\n');
      const index = cargoVersionLine(lines, kind, crate.name);
      if (index < 0 || !CARGO_RELEASE_VERSION.test(lines[index])) return null;
      lines.splice(index, 1);
      return lines.join('\n');
    };
    const was = strip(before);
    return was !== null && was === strip(after);
  }
  const fields = FIELDS.filter(field => field.file === path);
  if (fields.length === 0) return false;
  // A plain-text field (the herdr pack's VERSION) is the version alone, before and after.
  if (fields.some(field => field.path.length === 0)) return [before, after].every(text => /^\d+\.\d+\.\d+$/.test(text.trim()));
  const blank = (text: string) => {
    const json = JSON.parse(text);
    for (const { path: at } of fields) {
      const parent = at.slice(0, -1).reduce((node, key) => node?.[key], json);
      if (parent) delete parent[at[at.length - 1]];
    }
    return JSON.stringify(json);
  };
  try { return blank(before) === blank(after); } catch { return false; }
}

/**
 * The next patch: 3.N.(highest P of the newest 3.N + 1). Refused past 3.N.999 (Pocket's versionCode,
 * scripts/version.ts): the next release is then a full one, 3.(N+1).0.
 */
export function nextPatch(tags: string[]): string {
  const releases = tags.map(tag => /^v3\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.exec(tag)).filter(match => match !== null).map(match => [Number(match[1]), Number(match[2])] as const);
  if (releases.length === 0) throw new Error('no release to patch');
  const minor = Math.max(...releases.map(([n]) => n));
  const patch = Math.max(...releases.filter(([n]) => n === minor).map(([, p]) => p));
  if (patch + 1 > MAX_PART) throw new Error(`3.${minor}.${patch + 1}: a patch stops at ${MAX_PART} (Pocket's versionCode); cut 3.${minor + 1}.0 instead`);
  return `3.${minor}.${patch + 1}`;
}

/**
 * Whether a change to the desktop profile is only the pins of the add-ons the lane carries:
 * their dependency lines and their omni.addonVersions entries.
 */
export function addonPinsOnly(before: string, after: string): boolean {
  const blank = (text: string) => {
    const json = JSON.parse(text);
    for (const name of LANE_ADDONS) {
      delete json.dependencies?.[name];
      delete json.omni?.addonVersions?.[name];
    }
    return JSON.stringify(json);
  };
  return blank(before) === blank(after);
}

/**
 * npm-packs each add-on the lane carries at the commit the profile pins, into `dir`, and writes
 * dir/addons.json. Refuses one that has dependencies or no engines.dsh: swapping its folder
 * alone would not install it.
 */
export function packAddons(into: string, profile = JSON.parse(readFileSync(join(ROOT, PROFILE), 'utf8'))): Record<string, LaneAddon> {
  // npm pack runs in the add-on's checkout: the destination must not be relative to it.
  const dir = resolve(into);
  mkdirSync(dir, { recursive: true });
  const addons: Record<string, LaneAddon> = {};
  for (const name of LANE_ADDONS) {
    const source = profile.dependencies?.[name] as string | undefined;
    const match = /^github:([\w.-]+\/[\w.-]+)#([0-9a-f]{40})$/.exec(source ?? '');
    if (!match) throw new Error(`${name}: the profile pins ${source}, not github:<owner>/<repo>#<commit>`);
    const checkout = mkdtempSync(join(tmpdir(), 'lane-addon-'));
    try {
      const run = (...args: string[]) => execFileSync(args[0], args.slice(1), { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
      run('git', 'init', '-q');
      run('git', 'fetch', '-q', '--depth', '1', `https://github.com/${match[1]}.git`, match[2]);
      run('git', 'checkout', '-q', 'FETCH_HEAD');
      const json = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'));
      if (json.name !== name) throw new Error(`${source} is ${json.name}, not ${name}`);
      if (Object.keys(json.dependencies ?? {}).length > 0) throw new Error(`${name} has dependencies; it cannot ride the lane`);
      const dsh = json.engines?.dsh as string | undefined;
      if (!dsh) throw new Error(`${name} declares no engines.dsh`);
      const file = run('npm', 'pack', '--silent', '--ignore-scripts', '--pack-destination', dir).trim().split('\n').at(-1)!;
      const bytes = readFileSync(join(dir, file));
      addons[name] = { version: json.version, file, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, size: bytes.byteLength, engines: { dsh }, source };
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  }
  writeFileSync(join(dir, 'addons.json'), `${JSON.stringify(addons, null, 2)}\n`);
  return addons;
}

type Archive = Pick<LanePlugin, 'url' | 'size' | 'sha256' | 'integrity'>;

function archive(dir: string, version: string, file: string): Archive {
  if (!/^[\w.-]+\.tgz$/.test(file)) throw new Error('Invalid lane archive name');
  const bytes = readFileSync(join(dir, file));
  return {
    url: `${DOWNLOADS}v${version}/${file}`, size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

export function hostAssets(plugins: ReleasePlugins, dir: string, engines: (name: string) => string) {
  const { version, packages } = plugins;
  const pins = JSON.parse(readFileSync(join(ROOT, 'apps/desktop/runtime/package.json'), 'utf8')).dependencies;
  const dsh = pins['@deepseek-ai/dsh'] as string;
  const { HERDR_CORE_VERSION, HERDR_CORE_SHA256 } = createRequire(import.meta.url)('../server/toolchain.mjs');
  const serverPlugins = SERVER_PLUGINS.map(id => {
    const name = `@automagik/${id}`;
    const entry = packages[name];
    if (entry?.version !== version) throw new Error(`Missing server package ${name}`);
    return { name, version, engines: { dsh: engines(name) }, ...archive(dir, version, entry.file) };
  });
  return {
    platform: 'linux-x64',
    requires: {
      node: '>=24.9.0', glibc: '>=2.39', tar: '>=1.34', gzip: '>=1.12',
      herdrCore: { version: HERDR_CORE_VERSION, sha256: HERDR_CORE_SHA256 },
    },
    bundled: { pnpm: pins.pnpm as string, dsh },
    gate: archive(dir, version, `automagik-gate-${version}.tgz`),
    runtime: { ...archive(dir, version, `automagik-dsh-runtime-${version}.tgz`), engines: { dsh } },
    serverPlugins,
  };
}

/** Called only after verifying the signature. Unsigned checksum files cannot confer trust. */
export function verifyArchives(lane: Lane, dir: string) {
  if (!lane.host) throw new Error('No signed host package');
  const { gate, runtime, serverPlugins } = lane.host;
  const plugins = [...lane.plugins, ...serverPlugins, ...(lane.addons ?? [])];
  for (const plugin of plugins) {
    if (!Bun.semver.satisfies(runtime.engines.dsh, plugin.engines.dsh)) {
      throw new Error(`${plugin.name} needs DSH ${plugin.engines.dsh}`);
    }
  }
  for (const entry of [gate, runtime, ...plugins]) {
    const file = entry.url.split('/').at(-1)!;
    const actual = archive(dir, lane.version, file);
    if (actual.url !== entry.url || actual.size !== entry.size ||
      actual.sha256 !== entry.sha256 || actual.integrity !== entry.integrity) {
      throw new Error(`${file}: signed archive mismatch`);
    }
  }
}

/** lane.json for a release: its plugins.json, each tarball's sha256 and its engines, and its add-ons. */
export function manifest(plugins: ReleasePlugins, { base, issuedAt, dir, engines, addons = {} }: { base: string; issuedAt: string; dir: string; engines: (name: string) => string; addons?: Record<string, LaneAddon> }): Lane {
  const sha256 = (file: string) => createHash('sha256').update(readFileSync(join(dir, file))).digest('hex');
  return {
    schemaVersion: SCHEMA_VERSION,
    publisher: 'automagik',
    keyId: KEY_ID,
    sequence: sequenceOf(plugins.version),
    issuedAt,
    repository: plugins.repository,
    version: plugins.version,
    commit: plugins.commit,
    base,
    plugins: Object.entries(plugins.packages)
      .filter(([name]) => !SERVER_PLUGINS.some(plugin => name === `@automagik/${plugin}`))
      .map(([name, entry]) => ({
        name,
        version: entry.version,
        url: `${DOWNLOADS}v${plugins.version}/${entry.file}`,
        integrity: entry.integrity,
        sha256: sha256(entry.file),
        size: entry.size,
        engines: { dsh: engines(name) },
      })),
    addons: Object.entries(addons).map(([name, entry]) => ({
      name,
      version: entry.version,
      url: `${DOWNLOADS}v${plugins.version}/${entry.file}`,
      integrity: entry.integrity,
      sha256: sha256(entry.file),
      size: entry.size,
      engines: entry.engines,
    })),
  };
}

export const signLane = (bytes: Buffer, privatePem: string) => signBytes(null, bytes, createPrivateKey(privatePem)).toString('base64');

/** roles.json on the versioned release (RFC 0037). */
export function rolesManifest({ version, issuedAt }: { version: string; issuedAt: string }, roles: unknown[] = []) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('roles.json: version must have the form major.minor.patch');
  return {
    schemaVersion: 1,
    publisher: 'automagik',
    keyId: KEY_ID,
    issuedAt,
    repository: ROLES_REPOSITORY,
    version,
    roles,
  };
}

/** Verify the signed catalog against the version selected by the release cut. */
export function verifyRoles(bytes: Buffer, signature: string, keys: { keyId: string; publicKey: string }[], expectedVersion: string) {
  checkCatalogSize(bytes.length);
  let catalog: Record<string, unknown> | null;
  try {
    catalog = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('roles.json: invalid UTF-8 JSON');
  }
  const key = keys.find(entry => entry.keyId === catalog?.keyId);
  if (!key) throw new Error('roles.json: unknown signing key');
  const encoded = signature.trim();
  if (!/^[A-Za-z0-9+/]{86}==$/.test(encoded)) throw new Error('roles.json: invalid base64 signature');
  let publicKey;
  try {
    publicKey = createPublicKey(key.publicKey);
  } catch {
    throw new Error('roles.json: invalid signing public key');
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('roles.json: signing key must be Ed25519');
  if (!verifyBytes(null, bytes, publicKey, Buffer.from(encoded, 'base64'))) throw new Error('roles.json: the signature does not match');
  if (!catalog || catalog.schemaVersion !== 1) throw new Error('roles.json: unsupported schema version');
  if (catalog.publisher !== 'automagik') throw new Error('roles.json: unexpected publisher');
  if (catalog.repository !== ROLES_REPOSITORY) throw new Error('roles.json: unexpected repository');
  if (catalog.version !== expectedVersion) throw new Error(`roles.json: catalog version does not match ${expectedVersion}`);
  if (!Array.isArray(catalog.roles) || catalog.roles.length > MAX_ROLE_COUNT) throw new Error('roles.json: roles must be an array of at most 200 entries');
  return catalog as Record<string, unknown> & { roles: unknown[] };
}

function checkCatalogSize(size: number) {
  if (size > MAX_ROLE_CATALOG) throw new Error('roles.json: exceeds the 256 KiB size limit');
}

function serializeRoles(version: string, issuedAt: string, roles: unknown[]) {
  if (roles.length > MAX_ROLE_COUNT) throw new Error('roles.json: roles must be an array of at most 200 entries');
  const json = JSON.stringify(rolesManifest({ version, issuedAt }, roles), null, 2);
  checkCatalogSize(Buffer.byteLength(json) + 1);
  return json;
}

function roleDirectory(dir: string) {
  try { return readdirSync(dir, { withFileTypes: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function roleArtifactNames(dir: string) {
  return roleDirectory(dir).map(entry => entry.name).filter(name => name.startsWith('automagik-role-'));
}

function roleInventory() {
  const root = join(ROOT, ROLE_ROOT);
  return roleDirectory(root)
    .filter(entry => entry.isDirectory() && statSync(join(root, entry.name, 'role.json'), { throwIfNoEntry: false })?.isFile())
    .map(entry => entry.name);
}

const roleRelease = (version: string) => `${DOWNLOADS}v${version}/`;

async function stagedRoles(dir: string, version: string, expected: string[]) {
  const names = roleArtifactNames(dir);
  const rows = names.length ? (await import('./role-pack')).readPackedRoles(dir, names, roleRelease(version)) : [];
  const ids = new Set(rows.map(row => row.id));
  if (ids.size !== expected.length || expected.some(id => !ids.has(id))) {
    throw new Error('roles.json: packed role ids do not match the role source inventory');
  }
  return rows;
}

function readBounded(file: string, limit: number) {
  const fd = openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) return bytes.subarray(0, length);
      length += count;
    }
    throw new Error(`${file}: exceeds the ${limit / 1024} KiB size limit`);
  } finally {
    closeSync(fd);
  }
}

function verifyRoleFiles(file: string, signature: string, version: string) {
  const keys = JSON.parse(readFileSync(join(ROOT, 'plugin-lane', 'keys.json'), 'utf8')).keys;
  return verifyRoles(readBounded(file, MAX_ROLE_CATALOG), readBounded(signature, 1024).toString('utf8'), keys, version);
}

/** The keys a consumer trusts: plugin-lane/keys.json, { keys: [{ keyId, publicKey (PEM) }] }. */
export function verifyLane(bytes: Buffer, signature: string, keys: { keyId: string; publicKey: string }[]): Lane {
  // The one verifier (RFC 0041), loaded on first use: tools and tests that copy this file alone
  // to compute a release kind never need it.
  const { verifyLane: verifyPluginLane } = createRequire(import.meta.url)('../plugin-lane/verify.mjs') as {
    verifyLane: (bytes: Buffer, signature: string, keys: { keyId: string; publicKey: string }[]) => Lane;
  };
  return verifyPluginLane(bytes, signature, keys);
}

const git = (...args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'kind' || command === 'ships' || command === 'herdr' || command === 'pocket' || command === 'meter') {
    const last = args[0];
    const fileAt = (ref: string, path: string) => { try { return git('show', `${ref}:${path}`); } catch { return undefined; } };
    // Held until the contract allows actor_interval and a key is listed: the crate then ships nothing.
    const hold = meterHold(fileAt('HEAD', METER_CONTRACT), fileAt('HEAD', METER_KEYS));
    const held = hold.length > 0;
    if (command === 'meter' && held) {
      console.error(`meter lane: held (${hold.join('; ')}): no meter release`);
      console.log('no');
      process.exit(0);
    }
    if (!last) { console.log(command === 'kind' ? 'full' : 'yes'); process.exit(0); }
    // A rename can remove a shipped file, so count both paths.
    const diff = (from: string) => git('diff', '--name-only', '--no-renames', '-z', `${from}..HEAD`).split('\0').filter(Boolean);
    const changed = diff(last);
    const before = (path: string, base = last) => git('show', `${base}:${path}`);
    const read = (get: () => string) => { try { return get(); } catch { return undefined; } };
    const unpacked = unpackedIn(Object.fromEntries([...PLUGINS, ...SERVER_PLUGINS].map(plugin => [plugin, JSON.parse(readFileSync(join(ROOT, 'apps', plugin, 'package.json'), 'utf8')).files ?? []])));
    // A file only the version fields of changed in (a release's own bump), or the held meter's.
    const bumped = (path: string, base: string) => versionOnly(path, read(() => before(path, base)), read(() => readFileSync(join(ROOT, path), 'utf8')));
    const inert = (path: string, base = last) => bumped(path, base) || (held && METER.test(path));
    if (command === 'ships') {
      console.log(ships(changed, path => inert(path) || unpacked(path)) ? 'yes' : 'no');
    } else if (command === 'herdr') {
      console.log(herdrShips(changed, inert) ? 'yes' : 'no');
    } else if (command === 'pocket') {
      console.log(pocketShips(changed, inert) ? 'yes' : 'no');
    } else if (command === 'meter') {
      console.log(meterShips(changed, inert) ? 'yes' : 'no');
    } else {
      const installChanged = (plugin: string) => {
        const path = `apps/${plugin}/package.json`;
        let was: Record<string, unknown>;
        try { was = JSON.parse(before(path)); } catch { return true; }
        return pick(was) !== pick(JSON.parse(readFileSync(join(ROOT, path), 'utf8')));
      };
      // The profile with only the lane's add-on pins moved needs no app: the lane carries them.
      const addonPins = (path: string, base: string) => {
        try { return path === PROFILE && addonPinsOnly(before(path, base), readFileSync(join(ROOT, path), 'utf8')); } catch { return false; }
      };
      const kindInert = (base: string) => (path: string) => inert(path, base) || addonPins(path, base) || unpacked(path);
      // The changes since the last release of any kind: a herdr-only run of them is a herdr patch, and
      // a run under apps/pocket/ (with herdr/ or alone) a pocket patch.
      const lastRelease = args[1];
      const sinceLast = lastRelease ? diff(lastRelease) : undefined;
      console.log(kindOf(changed, installChanged, kindInert(last), sinceLast, lastRelease ? kindInert(lastRelease) : undefined));
    }
  } else if (command === 'pocket-since' && (args.length === 1 || args.length === 2)) {
    console.log(pocketSince(args[0], args[1], git('tag', '--list', 'v3.*').split('\n').filter(Boolean)));
  } else if (command === 'meter-since' && args.length >= 1) {
    // meter-since <last> [<lane-version> [<prerelease-tag>...]]: no release has carried the meter
    // while the lane was held at the base's tag; a prerelease is never the base.
    const fileAt = (tag: string, path: string) => { try { return git('show', `${tag}:${path}`); } catch { return undefined; } };
    const heldAt = (tag: string) => meterHeld(fileAt(tag, METER_CONTRACT), fileAt(tag, METER_KEYS));
    console.log(meterSince(args[0], args[1], git('tag', '--list', 'v3.*').split('\n').filter(Boolean), heldAt, args.slice(2)));
  } else if (command === 'next-patch') {
    console.log(nextPatch(git('tag', '--list', 'v3.*').split('\n').filter(Boolean)));
  } else if (command === 'pack-addons' && args.length === 1) {
    console.log(JSON.stringify(packAddons(args[0]), null, 2));
  } else if (command === 'manifest' && (args.length === 3 || args.length === 4)) {
    const [file, base, issuedAt, addonsFile] = args;
    const addons = addonsFile ? (JSON.parse(readFileSync(addonsFile, 'utf8')) as Record<string, LaneAddon>) : {};
    const plugins = JSON.parse(readFileSync(file, 'utf8')) as ReleasePlugins;
    const engines = (name: string) => {
      const dir = [...PLUGINS, ...SERVER_PLUGINS].find(plugin => name === `@automagik/${plugin}`);
      const range = dir ? (JSON.parse(readFileSync(join(ROOT, 'apps', dir, 'package.json'), 'utf8')).engines?.dsh as string | undefined) : undefined;
      if (!range) throw new Error(`${name} declares no engines.dsh`);
      return range;
    };
    const dir = dirname(file);
    const lane = manifest(plugins, { base, issuedAt, dir, engines, addons });
    lane.host = hostAssets(plugins, dir, engines);
    verifyArchives(lane, dir);
    console.log(JSON.stringify(lane, null, 2));
  } else if (command === 'pack-roles'
    && ((args.length === 4 && args[3] === '--no-predecessor') || (args.length === 7 && args[3] === '--predecessor'))) {
    const [dir, version, sha, , file, signature, previousVersion] = args;
    if (git('rev-parse', 'HEAD').trim() !== sha) throw new Error('pack-roles: HEAD must equal the cut SHA');
    if (roleArtifactNames(dir).length) throw new Error('pack-roles: output directory already holds a role artifact');
    const { checkBundledSolver, packRoleSources, predecessorRoles } = await import('./role-pack');
    let predecessor;
    if (file !== undefined) {
      const catalog = verifyRoleFiles(file, signature, previousVersion);
      predecessor = predecessorRoles(catalog.roles, roleRelease(previousVersion), previousVersion);
    }
    const { ROLE_PLUGIN_VERSION } = await import('../apps/bots-dsh/src/host/role-catalog.js');
    if (version === ROLE_PLUGIN_VERSION) {
      checkBundledSolver({ root: ROOT, sha, version, neverShipped, predecessorVersion: previousVersion, release: true });
    }
    for (const role of packRoleSources({ root: ROOT, dir, version, sha, release: roleRelease(version), neverShipped, predecessor })) {
      console.log(`${role.id} ${role.version} ${role.sha256}`);
    }
  } else if (command === 'stamp-bundled-solver' && args.length === 1) {
    const { stampBundledSolver } = await import('./role-pack');
    const { ROLE_PLUGIN_VERSION } = await import('../apps/bots-dsh/src/host/role-catalog.js');
    if (args[0] !== ROLE_PLUGIN_VERSION) throw new Error('Solver release stamp must match the plugin version');
    stampBundledSolver({ root: ROOT, sha: 'HEAD', version: args[0], neverShipped });
  } else if (command === 'check-roles' && args.length <= 1) {
    const { checkBundledSolver, packRoleSources } = await import('./role-pack');
    const sha = args[0] ?? 'HEAD';
    checkBundledSolver({ root: ROOT, sha, neverShipped });
    const dir = mkdtempSync(join(tmpdir(), 'check-roles-'));
    // Budget for the longest version components and the release's full UTC timestamp.
    const version = `${MAX_PART}.${MAX_PART}.${MAX_PART}`;
    const issuedAt = '2000-01-01T00:00:00Z';
    try {
      const roles = packRoleSources({ root: ROOT, dir, version, sha, release: roleRelease(version), neverShipped });
      serializeRoles(version, issuedAt, await stagedRoles(dir, version, roles.map(role => role.id)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else if (command === 'roles-manifest' && (args.length === 2 || args.length === 3)) {
    const [version, issuedAt, dir] = args;
    const roles = dir === undefined ? [] : await stagedRoles(dir, version, roleInventory());
    console.log(serializeRoles(version, issuedAt, roles));
  } else if (command === 'sign' && args.length === 1) {
    const key = process.env.PLUGIN_LANE_KEY;
    if (!key) throw new Error('PLUGIN_LANE_KEY is not set');
    console.log(signLane(readFileSync(args[0]), key));
  } else if (command === 'verify' && (args.length === 2 || args.length === 3)) {
    const keys = JSON.parse(readFileSync(join(ROOT, 'plugin-lane', 'keys.json'), 'utf8')).keys;
    const lane = verifyLane(readFileSync(args[0]), readFileSync(args[1], 'utf8'), keys);
    if (args[2]) verifyArchives(lane, args[2]);
    console.log(`lane ${lane.version} (sequence ${lane.sequence}) is signed by ${lane.keyId}`);
  } else if (command === 'verify-roles' && args.length === 3) {
    const [file, signature, version] = args;
    const catalog = verifyRoleFiles(file, signature, version);
    const rows = await stagedRoles(dirname(file), version, roleInventory());
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const entry of catalog.roles) {
      const id = (entry as { id?: string } | null)?.id;
      if (!id || !byId.has(id)) throw new Error('roles.json: missing tarball or duplicate role id');
      if (!isDeepStrictEqual(entry, byId.get(id))) {
        throw new Error(`roles.json: staged package metadata does not match entry ${id}`);
      }
      byId.delete(id);
    }
    if (byId.size) throw new Error('roles.json: catalog omits a staged role package');
    console.log(`roles.json for ${catalog.version} is signed by ${catalog.keyId}`);
  } else {
    console.error('usage: bun scripts/lane.ts kind <last-full-tag> [<last-tag>] | ships <last-tag> | herdr <last-tag> | pocket <tag> | pocket-since <last-tag> [<lane-version>] | meter <tag> | meter-since <last-tag> [<lane-version> [<prerelease-tag>...]] | next-patch | pack-addons <dir> | manifest <plugins.json> <base> <issuedAt> [addons.json] | pack-roles <dir> <version> <sha> [--predecessor <roles.json> <roles.json.sig> <tag-version> | --no-predecessor] | check-roles [<sha>] | stamp-bundled-solver <version> | roles-manifest <version> <issuedAt> [<dir>] | sign <file> | verify <lane.json> <lane.json.sig> [archive-dir] | verify-roles <roles.json> <roles.json.sig> <version>');
    process.exit(2);
  }
}
