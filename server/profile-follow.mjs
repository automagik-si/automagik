import { execFileSync } from 'node:child_process'
import { closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import * as yaml from 'yaml'
import { hasReadScopeAdapters, mergePatch, replaceProfilePatch } from '../apps/desktop/src/profile-patch.mjs'
import { pinStore, profileDirOf, PROFILE, safeDshLine, seedProfile, workspaceFileStat } from './lib.mjs'
import { ADAPTER, basePlugins, externalPluginsOf, externalReleaseOrder, FOLLOW_INSTALL_LOG, FOLLOW_STATUS, installedPlugins,
  isPreVaultImage, LEGACY_PLUGINS, markSeed, ownership, packageHash, pluginsOf, profileState, compareRelease,
  signedProfileReason, validBuild, vendorRelease, withoutExternalPlugins, writeJson, readJson } from './profile-state.mjs'
import { updateRecovery, updateStoreOf } from './profile-update.mjs'
import { materializePlugins, pruneImageArchives } from './plugin-payload.mjs'
import { ProfileUnloadable } from './profile-check.mjs'
import { anchorLocalPlugins, localPlugins, mergeImageProfile, moveCopiedFolders, readLock } from './profile-lock.mjs'
import { followReport } from './profile-report.mjs'
import { withVolumeLock } from './volume-lock.mjs'

// Reconcile the managed profile with the adapter exports of the Bot package it will run.
function mergeReadScopePatch(source, profile, readScopeAvailable) {
  const name = 'cordis.patch.yml'
  const shipped = readFileSync(join(source, name), 'utf8')
  const file = join(profile, name)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat !== undefined && !stat.isFile()) throw new Error('Unsupported image profile patch file')
  const merged = mergePatch(yaml, stat === undefined ? '' : readFileSync(file, 'utf8'), shipped, { readScopeOnly: true, readScopeAvailable })
  if (merged !== null) replaceProfilePatch(file, merged, stat === undefined ? undefined : stat.mode & 0o777)
}

export function mergeImageRows(source, profile) {
  const name = 'cordis.patch.yml'
  const shipped = yaml.parse(readFileSync(join(source, name), 'utf8'), { logLevel: 'error' }) ?? []
  const rows = shipped.flatMap(row => {
    const insert = row?.insert
    if (!Array.isArray(insert)) return []
    const adapter = insert.filter(entry => entry?.name === ADAPTER)
    return adapter.length ? [{ ...row, insert: adapter }] : []
  })
  if (!rows.length) return
  const file = join(profile, name)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat !== undefined && !stat.isFile()) throw new Error('Unsupported image profile patch file')
  const fragment = yaml.stringify(rows, { singleQuote: true })
  const merged = mergePatch(yaml, stat ? readFileSync(file, 'utf8') : '', fragment, { readScopeOnly: false })
  if (merged !== null) replaceProfilePatch(file, merged, stat === undefined ? undefined : stat.mode & 0o777)
}

const PATCH_TAGS = { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: text => ({ js: text }) }], logLevel: 'error' }

/** What a patch leaves each row with: its registration, then every override's keys in order. */
function patchRows(dir) {
  const rows = new Map()
  for (const row of yaml.parse(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), PATCH_TAGS) ?? []) {
    for (const { id, ...keys } of Array.isArray(row?.insert) ? row.insert : [row]) {
      if (id !== undefined) rows.set(id, { ...rows.get(id), ...keys })
    }
  }
  return rows
}

/**
 * A row without the one value of the 0.2.2 images' presets that the merge leaves in place: `applyPatch: false`
 * on `tool-fs`, where newer images set nothing. What is equal to it is no choice of the owner's.
 */
function withoutOldValue(id, keys, shipped) {
  if (!/^preset-(?:standard|ptc|cordis)$/.test(id) || !Array.isArray(keys.config?.plugins)) return keys
  const isFs = plugin => plugin?.id === 'tool-fs'
  if (shipped.config?.plugins?.find(isFs)?.config !== undefined) return keys
  const plugins = keys.config.plugins.map(plugin => {
    if (!isFs(plugin) || !isDeepStrictEqual(plugin.config, { applyPatch: false })) return plugin
    const { config, ...rest } = plugin
    return rest
  })
  return { ...keys, config: { ...keys.config, plugins } }
}

/**
 * The image's rows this profile holds with other settings. Older images left no record of what
 * they shipped, so an old image's value and an owner's cannot always be told apart: the merge
 * keeps both, and both are named, except the one known to be an old image's.
 */
function keptImageRows(source, profile) {
  try {
    const mine = patchRows(profile)
    return [...patchRows(source)].filter(([id, { name, ...keys }]) => {
      const { name: ownName = name, ...ownKeys } = mine.get(id) ?? {}
      return !isDeepStrictEqual(withoutOldValue(id, ownKeys, keys), keys) || (name !== undefined && ownName !== name)
    }).map(([id]) => id)
  } catch { return undefined }
}

/** Why an update is not taking place, as one of the report's codes. */
class Rollback extends Error {
  constructor(code, { items, detail } = {}) {
    super(code)
    Object.assign(this, { code, items, detail })
  }
}

const INSTALL_LOG = 'install.log'
const LOG_TAIL = 64 * 1024
const CREDENTIAL_NAME = /([\w-]{0,64}(?:cookie|auth|token|secret|passw|credential|session|signature|key)[\w-]{0,64})["']?\s*:.*$/i
// Colour codes would part a name from its colon.
const COLOUR = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const URLS = /\b(?!(?:[\w.-]{1,20}\+)?file:)([a-z][a-z0-9+.-]{0,30}):\/\/\S*/gi
// From the root, the home folder or a folder above or here, or as pnpm names a local plugin.
const PATH = /(?:(?<![\w/])(?:~[\w.-]{0,64}|\.{1,2})?\/(?!\/<redacted>|\s)|\b(?:file|link)[:+]).*$/

/**
 * One line of installer output that may be kept. A secret or a folder's name has too many forms to know
 * each, so whatever may hold one goes whole: all of a URL but its scheme, every value after `=`, long
 * mixes of letters and digits, and the rest of the line after a credential's name or from a path.
 */
function safeInstallLine(line) {
  return safeDshLine(line.replace(CREDENTIAL_NAME, '$1: <redacted>').replace(URLS, '$1://<redacted>').replace(PATH, '<path>')
    .replace(/([\w-]\s*=\s*)(?:"[^"]*"|'[^']*'|["'].*|\S+)/g, '$1<redacted>')
    .replace(/[\w+-]{32,}/g, word => /\d/.test(word) && /[a-z]/i.test(word) ? '<redacted>' : word))
}

/** The end of a text, at most `LOG_TAIL` bytes, cut at a line: redaction does not know half a token. */
function lastLines(bytes) {
  if (bytes.length <= LOG_TAIL) return bytes
  const end = bytes.indexOf('\n', bytes.length - LOG_TAIL - 1)
  return end < 0 ? Buffer.alloc(0) : bytes.subarray(end + 1)
}

/** The packages a log names by the address of their archive, the one way pnpm names a missing one. */
const packagesIn = (log, lock) => Object.entries(lock.packages ?? {}).flatMap(([key, { version, resolution }]) => {
  const at = key.indexOf('@', 1), name = key.slice(0, at), release = version ?? key.slice(at + 1)
  const archive = resolution?.tarball ?? `/${name}/-/${name.split('/').at(-1)}-${release}.tgz`
  return log.includes(archive) ? [`${name}@${release}`] : []
})

/** Name an install's failure from its output, and keep that output, redacted: one file, the last attempt's. */
function installFailure(error, staging, dshHome, lock) {
  let log = ''
  try {
    const output = lastLines(readFileSync(join(staging, INSTALL_LOG)))
    log = output.toString()
    const safe = lastLines(Buffer.from(`${log.replace(COLOUR, '').trimEnd().split(/\r\n?|\n/).map(safeInstallLine).join('\n')}\n`))
    writeFileSync(join(dshHome, FOLLOW_INSTALL_LOG), safe, { mode: 0o600, flag: 'wx' })
  } catch { /* The code below still names what it can. */ }
  if (error instanceof Rollback) return error
  const refused = [...log.matchAll(/ allow-version (\S+) --dsh-version /g)].map(match => match[1])
  if (refused.length) return new Rollback('plugin-refused', { items: refused })
  const detail = /\b(?:ENOSPC|EDQUOT)\b/.exec(error?.code)?.[0] ?? /\b(?:ENOSPC|EDQUOT|ERR_PNPM_[A-Z0-9_]+)\b/.exec(log)?.[0]
  if (detail === 'ENOSPC' || detail === 'EDQUOT') return new Rollback('disk-full', { detail })
  if (detail?.startsWith('ERR_PNPM_NO_OFFLINE_')) return new Rollback('plugin-not-cached', { items: packagesIn(log, lock), detail })
  return new Rollback(error?.code === 'ETIMEDOUT' ? 'install-timeout' : 'install-failed', { detail })
}

function rollbackFrom(error, stage) {
  if (error instanceof Rollback) return error
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') return new Rollback('disk-full', { detail: error.code })
  return new Rollback(stage, { detail: error?.code })
}

const STAGED = '.image-update-'
const discard = path => { try { rmSync(path, { recursive: true, force: true }) } catch { /* Tried again next start. */ } }

/** An update a kill stopped leaves its staged copies. The caller holds the volume's lock, so no other start uses them. */
function clearStaged(dshHome) {
  for (const dir of [dshHome, join(dshHome, 'backups')]) {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { /* Clearing up never stops a start. */ }
    for (const entry of entries) {
      if (entry.isDirectory() && /^\.image-update-[A-Za-z0-9]{6}$/.test(entry.name)) discard(join(dir, entry.name))
    }
  }
}

function inputHash(profile, name) {
  const file = join(profile, name)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new Error('Unsupported image profile input file')
  try { return createHash('sha256').update(readFileSync(file)).digest('hex') }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function profileListing(profile) {
  const root = requireProfileDirectory(profile)
  const listing = []
  function visit(dir = '') {
    for (const name of readdirSync(join(profile, dir)).sort()) {
      if (!dir && name === 'node_modules') continue
      const path = join(dir, name)
      const stat = lstatSync(join(profile, path))
      listing.push([path, stat.mode & constants.S_IFMT, stat.mode & 0o7777, stat.size, stat.mtimeMs, stat.ctimeMs])
      if (stat.isDirectory()) visit(path)
    }
  }
  visit()
  return JSON.stringify({ mode: root.mode & 0o7777, ctimeMs: root.ctimeMs, entries: listing })
}

function requireProfileDirectory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isDirectory()) throw new Error('Unsupported image profile directory')
  return stat
}

/** Copy cache files by rename: an existing store file may be hard-linked by the old profile. */
async function overlayStore(source, target) {
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(target, entry.name)
    if (entry.isDirectory()) await overlayStore(from, to)
    else if (entry.isFile()) {
      const fresh = `${to}.${process.pid}.tmp`
      cpSync(from, fresh)
      renameSync(fresh, to)
    } else throw new Error('Unsupported offline store entry')
  }
}

/**
 * pnpm indexes a package the lock holds no integrity for (a git-hosted one, such as Omni's
 * plugins the welcome adds) by whether its scripts ran: DSH's own installs write
 * `integrity.json`, and the update's --ignore-scripts install reads `integrity-not-built.json`.
 * Give the update the index of the files the workspace already installed, so it stays offline
 * and installs exactly those. An index pnpm already wrote is never replaced.
 */
export function reuseInstalledIndexes(store) {
  const root = join(store, 'v10')
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const built = join(root, entry.name, 'integrity.json'), plain = join(root, entry.name, 'integrity-not-built.json')
    if (!existsSync(built) || !lstatSync(built).isFile() || existsSync(plain)) continue
    const fresh = `${plain}.${process.pid}.tmp`
    cpSync(built, fresh)
    renameSync(fresh, plain)
  }
}

/** The profile is only ever installed through DSH, with all resolution pinned and offline. */
export function installOffline({ dshBin, profile, dshHome }) {
  const log = openSync(join(dshHome, INSTALL_LOG), 'w', 0o600)
  try {
    execFileSync(process.execPath, [dshBin, 'plugin', '--profile', PROFILE, 'install', '--offline', '--frozen-lockfile', '--prod', '--ignore-scripts', '--force'], {
      cwd: profile, env: { ...process.env, DSH_HOME: dshHome, DO_NOT_TRACK: '1' },
      stdio: ['ignore', log, log], timeout: 120_000,
    })
  } finally { closeSync(log) }
}

/** Ask the image's DSH what of this profile it will load. Null when that could not be checked. */
async function inspect(check, profile) {
  try { return await check({ profile }) }
  catch (error) { return error instanceof ProfileUnloadable ? { unloadable: true } : null }
}

async function record({ dshHome, target, source, build, result, check, rollback }) {
  // A profile the supervisor still has to recover is not the one DSH will load.
  const found = check && result !== 'self-update-unfinished' ? await inspect(check, target) : undefined
  const report = followReport({ ...found, rollback, keptRows: keptImageRows(source, target),
    whole: found && !found.unloadable && !found.skippedPlugins.length && !found.brokenPresets.length })
  try {
    writeJson(join(dshHome, FOLLOW_STATUS), { version: 1, imageVersion: build.automagik,
      packageSha256: packageHash(target), result, ...report })
  } catch { /* The follower still reports its rollback to the entrypoint. */ }
  return report
}

/** Recover the directory-swap window before first-start seeding can mistake it for no profile. */
function recoverSwap(target, source, names, dshHome) {
  const previous = `${target}.image-previous`
  if (!existsSync(previous)) return
  if (!existsSync(target)) {
    if (!ownership(previous, source, { updateStore: updateStoreOf(target) }).managed) throw new Error('Unsupported previous image profile')
    return renameSync(previous, target)
  }
  // A completed swap already has the new marker and coherent installed versions. An owner
  // edit afterwards wins: never replace it with the previous image's directory.
  const current = ownership(target, source)
  if (!current.managed) return
  // Recovery needs the recorded base, even when reporting can use a fallback inventory.
  const dependencies = current.imagePackage.dependencies ?? {}
  const base = basePlugins(current).filter(name => Object.hasOwn(dependencies, name))
  const plugins = installedPlugins(target, [...new Set([...names, ...base])])
  if (!LEGACY_PLUGINS.every(name => base.includes(name)) ||
      !base.every(name => plugins[name] === current.release || current.signedNames?.includes(name))) throw new Error('Incomplete image profile swap')
  // The live profile is whole, so the old one is not needed, whatever is left of it: older images deleted
  // it in its place, and a kill could leave half. It moves out first, so that this one never does.
  try {
    const aside = mkdtempSync(join(dshHome, STAGED))
    try { renameSync(previous, join(aside, PROFILE)) } finally { discard(aside) }
  } catch { /* Tried again next start. */ }
}

export function followImage(options) {
  return withVolumeLock(options.dshHome, () => followImageUnlocked(options))
}

async function followImageUnlocked({ dshHome, source, store, build, dshBin, install = installOffline, check, now = () => new Date() }) {
  const target = profileDirOf(dshHome)
  const done = async (result, rollback) => {
    const report = await record({ dshHome, target, source, build, result, check, rollback })
    return { target, seeded: false, result, report, ...profileState({ profile: target, source, build, dshHome,
      rolledBack: result === 'update-rolled-back' }) }
  }
  const rolledBack = (error, stage) => done('update-rolled-back', rollbackFrom(error, stage))
  clearStaged(dshHome)
  if (updateRecovery(target) === 'recover') return done('self-update-unfinished')
  const names = pluginsOf(build)
  recoverSwap(target, source, names, dshHome)
  if (!existsSync(target)) {
    if (!validBuild(build)) throw new Error('Invalid image metadata for first seed')
    const seeded = await seedProfile({ dshHome, source, release: build.automagik })
    if (seeded.seeded) {
      materializePlugins({ source, target, build })
      pinStore(target, dshHome)
      const report = await record({ dshHome, target, source, build, result: 'seeded', check })
      return { ...seeded, result: 'seeded', report, ...profileState({ profile: target, source, build, dshHome }) }
    }
    // A competing first-start seed won. Re-read its ownership and versions below;
    // this process must not stamp an existing profile as its own fresh seed.
  }
  let own = ownership(target, source)
  if (own.reason === 'legacy-image-seed') {
    try { markSeed(target, own.release, own.packageSha256); own = ownership(target, source) }
    catch (error) { return rolledBack(error, 'inputs-failed') }
  }
  if (!own.managed) return done(own.reason)
  if (!validBuild(build)) return done('invalid-image-metadata')
  const plugins = installedPlugins(target, names)
  const base = basePlugins(own)
  const signedReason = signedProfileReason(own, build.automagik, plugins)
  if (signedReason) return done(signedReason)
  if (base.some(name => plugins[name] === null)) return done('missing-plugins')
  if (Object.values(plugins).some(version => version !== null && compareRelease(version, build.automagik) > 0) ||
      compareRelease(own.release, build.automagik) > 0) return done('newer-than-image')
  const oldSpecs = own.imagePackage.dependencies ?? {}
  const currentDeps = readJson(join(target, 'package.json'))?.dependencies ?? {}
  const externalNames = externalPluginsOf(build)
  const upgradedExternal = externalNames.filter(name =>
    externalReleaseOrder(target, name, currentDeps[name], build.externalPlugins[name]) > 0)
  const upgradesExternal = upgradedExternal.length > 0
  const previousFiles = [
    ...base.filter(name => vendorRelease(name, oldSpecs[name])).map(name => basename(oldSpecs[name])),
    ...externalNames.filter(name => vendorRelease(name, currentDeps[name])).map(name => basename(currentDeps[name])),
  ]
  if (!upgradesExternal && !own.signed && base.length === names.length &&
      names.every(name => base.includes(name) && plugins[name] === build.plugins[name])) {
    // Repair seeds made by older images too. These inputs must survive every later
    // `dsh plugin install`, which resolves all direct dependencies again.
    // Rebuild the lock too: a stopped seed may have written the archives but not
    // yet their new integrity. The workspace's own lock keeps what the welcome added; one
    // that cannot be read falls back to the image's if it can preserve the external pins.
    try {
      workspaceFileStat(join(target, 'pnpm-workspace.yaml'))
      let lock
      try { lock = readLock(target) } catch { /* Use the image lock when the workspace lock is unreadable. */ }
      materializePlugins({ source, target, build, lock, previousFiles })
    } catch (error) { return rolledBack(error, 'inputs-failed') }
    try { pinStore(target, dshHome) }
    catch (error) {
      if (error.code === 'UNSUPPORTED_PROFILE_WORKSPACE') return rolledBack(undefined, 'inputs-failed')
      throw error
    }
    mergeReadScopePatch(source, target, hasReadScopeAdapters(source) && hasReadScopeAdapters(target))
    return done('matching-image')
  }
  const releaseOrder = compareRelease(build.automagik, own.release)
  const addsAdapter = !base.includes(ADAPTER) && base.every(name => plugins[name] === own.release)
  const addsVault = isPreVaultImage(own) && base.every(name => plugins[name] === own.release)
  if (releaseOrder < 0 || (releaseOrder === 0 && !own.signed && !addsAdapter && !addsVault && !upgradesExternal)) {
    return done('update-required')
  }

  let staging, saving, saved, stage = 'copy-failed'
  const previous = `${target}.image-previous`
  // An attempt that changed nothing needs no backup. With no live profile, not even the old one back, it
  // stays. It loses its name first, so half of one never looks like a backup.
  const clearCopies = () => {
    if (saved && existsSync(target)) try { renameSync(saved, saving); saved = undefined } catch { /* A whole backup stays. */ }
    for (const copy of [staging, saving]) if (copy) discard(copy)
  }
  try {
    discard(join(dshHome, FOLLOW_INSTALL_LOG))
    const listing = profileListing(target)
    const inputs = ['cordis.patch.yml', 'pnpm-lock.yaml'].map(name => [name, inputHash(target, name)])
    const extras = Object.keys(readJson(join(target, 'package.json')).dependencies)
      .filter(name => !names.includes(name) && !upgradedExternal.includes(name))
    const addedVersions = Object.fromEntries(extras.map(name => [name, readJson(join(target, 'node_modules', name, 'package.json'))?.version]))
    const absent = extras.filter(name => typeof addedVersions[name] !== 'string')
    if (absent.length) throw new Rollback('added-plugin-missing', { items: absent })
    // The backup takes its own name only when the live profile is about to move: a failed or
    // stopped attempt changes nothing, so it leaves none.
    const backups = join(dshHome, 'backups')
    mkdirSync(backups, { recursive: true, mode: 0o700 })
    saving = mkdtempSync(join(backups, STAGED))
    requireProfileDirectory(target)
    await cp(target, join(saving, PROFILE), { recursive: true, verbatimSymlinks: true })
    writeJson(join(saving, 'update.json'), { version: 1, from: own.signed ?? own.release, to: build.automagik })
    staging = mkdtempSync(join(dshHome, STAGED))
    const profile = profileDirOf(staging)
    mkdirSync(dirname(profile), { recursive: true })
    requireProfileDirectory(target)
    await cp(target, profile, { recursive: true, verbatimSymlinks: true })
    requireProfileDirectory(profile)
    for (const dir of ['.plugin-manager', '.plugin-manager/logs']) {
      const stat = lstatSync(join(profile, dir), { throwIfNoEntry: false })
      if (stat && !stat.isDirectory()) throw new Error('Unsupported image profile plugin manager directory')
    }
    stage = 'packages-unmergeable'
    // Keep the installed versions available while selecting external pins and archives.
    const lock = anchorLocalPlugins(mergeImageProfile({ source, target: profile, build, base, signedEntries: own.signedEntries }), target)
    moveCopiedFolders(lock, target, profile)
    const local = localPlugins(lock)
    const sourceless = local.filter(({ path }) => !existsSync(path)).map(({ name }) => name)
    if (sourceless.length) throw new Rollback('added-plugin-source-missing', { items: sourceless })
    const readScope = hasReadScopeAdapters(source)
    stage = 'patch-unmergeable'
    mergeReadScopePatch(source, profile, readScope)
    mergeImageRows(source, profile)
    stage = 'inputs-failed'
    materializePlugins({ source, target: profile, build, lock, previousFiles })
    // Keep staged node_modules intact: DSH 0.3 reads installedBefore from it so untouched
    // workspace plugins never block image updates, while pnpm --force still rebuilds
    // node_modules against the pinned runtime store and purges stale entries.
    pinStore(profile, dshHome)
    await overlayStore(store, join(dshHome, 'pnpm-store'))
    reuseInstalledIndexes(join(dshHome, 'pnpm-store'))
    try {
      await install({ dshBin, profile, dshHome: staging })
      const versionOf = name => readJson(join(profile, 'node_modules', name, 'package.json'))?.version
      const staged = installedPlugins(profile, names)
      const stale = [...names.filter(name => staged[name] !== build.plugins[name]),
        ...upgradedExternal.filter(name => versionOf(name) !== build.externalPlugins?.[name])]
      if (stale.length || (readScope && !hasReadScopeAdapters(profile))) throw new Rollback('install-incomplete', { items: stale })
      const changed = extras.filter(name => versionOf(name) !== addedVersions[name])
      if (changed.length) throw new Rollback('added-plugin-changed', { items: changed })
    } catch (error) { throw installFailure(error, staging, dshHome, lock) }
    stage = 'update-failed'
    // pnpm links a plugin folder relative to where the staged profile is now, not where it will be.
    for (const { name, path } of local.filter(({ kind }) => kind === 'link')) {
      rmSync(join(profile, 'node_modules', name))
      symlinkSync(path, join(profile, 'node_modules', name))
    }
    const installed = readLock(profile)
    if (moveCopiedFolders(installed, profile, target)) writeFileSync(join(profile, 'pnpm-lock.yaml'), yaml.stringify(installed, { lineWidth: 0 }))
    // DSH would not start on a profile it cannot read. A preset with a missing tool costs only the Bots
    // on it, while the old profile on this image may cost every Bot: that one goes ahead, and is reported.
    if (check && (await inspect(check, profile))?.unloadable) throw new Rollback('profile-unloadable')
    // Keep the materialized inputs on the data volume for subsequent plugin installs; the
    // previous image's are only in the backup.
    pruneImageArchives(profile, previousFiles)
    markSeed(profile, build.automagik, undefined, withoutExternalPlugins(readJson(join(source, 'package.json'))))
    if (inputHash(target, 'package.json') !== own.packageSha256) return done('owner-managed')
    if (inputs.some(([name, hash]) => inputHash(target, name) !== hash) || profileListing(target) !== listing) throw new Rollback('profile-changed')
    const stamp = `${now().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
    renameSync(saving, join(backups, stamp))
    saved = join(backups, stamp)
    renameSync(target, previous)
    try { renameSync(profile, target) }
    catch (error) { renameSync(previous, target); throw error }
    saved = undefined
    // The old profile goes where the new one was staged, and with it below. Deleted in its place, a kill
    // could leave half of it there, which stops every later start.
    try { renameSync(previous, profile) } catch { /* The next start removes it. */ }
  } catch (error) {
    if (!existsSync(target) && existsSync(previous)) renameSync(previous, target)
    clearCopies() // They may have filled the disk, and the reason needs room there.
    return await rolledBack(error, stage)
  } finally {
    clearCopies()
  }
  return done('updated')
}
