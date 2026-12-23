// Preserve workspace-added plugins while replacing only the image's base dependencies.
// No resolution runs here: the combined lock retains exact package resolutions from the
// installed workspace and the verified image. DSH validates/installs it frozen and offline.
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse } from 'yaml'
import { externalPluginsOf, externalReleaseOrder, pluginsOf, vendorRelease } from './profile-state.mjs'

export function readLock(profile) {
  const file = join(profile, 'pnpm-lock.yaml')
  if (!lstatSync(file).isFile()) throw new Error('Unsupported image profile lock file')
  return parse(readFileSync(file, 'utf8'))
}
function manifest(profile) {
  const file = join(profile, 'package.json')
  if (!lstatSync(file).isFile()) throw new Error('Unsupported image profile manifest file')
  return JSON.parse(readFileSync(file, 'utf8'))
}

function dropPackageKeys(record, skippedSpecs) {
  if (!skippedSpecs.length) return record
  return Object.fromEntries(Object.entries(record).filter(([key]) =>
    !skippedSpecs.some(prefix => key === prefix || key.startsWith(`${prefix}(`))))
}

export function mergeImageProfile({ source, target, build, base = pluginsOf(build), signedEntries }) {
  const image = manifest(source), current = manifest(target)
  const imageLock = readLock(source), currentLock = readLock(target)
  const names = pluginsOf(build)
  const externalNames = externalPluginsOf(build)
  // Upgrade existing vendor pins only when the image release is newer.
  const upgradedExternal = externalNames.filter(name =>
    Object.hasOwn(image.dependencies ?? {}, name) &&
    externalReleaseOrder(target, name, current.dependencies?.[name], build.externalPlugins[name]) > 0)
  const skippedExternal = externalNames.filter(name => !upgradedExternal.includes(name))
  const skippedSpecs = skippedExternal
    .filter(name => typeof image.dependencies?.[name] === 'string')
    .map(name => `${name}@${image.dependencies[name]}`)
  for (const name of skippedExternal) {
    delete image.dependencies?.[name]
    if (Array.isArray(image.dsh?.profile?.bundles)) {
      image.dsh.profile.bundles = image.dsh.profile.bundles.filter(entry => entry !== name)
    }
  }
  for (const lock of [imageLock, currentLock]) {
    if (String(lock.lockfileVersion) !== '9.0' || Object.keys(lock.importers ?? {}).join() !== '.' || !lock.importers['.'].dependencies || !lock.packages || !lock.snapshots) {
      throw new Error('Unsupported image profile lock')
    }
  }
  // Peer contexts encode the image package's file spec in both snapshot keys and
  // dependency values. Rewrite those references as well as the root importer.
  const replaced = [
    ...base.filter(name => names.includes(name) && (vendorRelease(name, current.dependencies[name]) ||
      (signedEntries?.[name] !== undefined && current.dependencies[name] === signedEntries[name]))),
    ...upgradedExternal,
  ]
  const replacements = new Map(replaced.map(name => [current.dependencies[name], image.dependencies[name]]))
  const specs = [...replacements.keys()].map(RegExp.escape).join('|')
  const identities = new RegExp(`(^|(?:^|\\()(?:@[\\w.-]+/)?[\\w.-]+@)(${specs})(?=$|[()])`, 'g')
  const rewrite = value => {
    if (typeof value === 'string') return replacements.get(value) ??
      (replacements.size ? value.replace(identities, (_, prefix, spec) => prefix + replacements.get(spec)) : value)
    if (Array.isArray(value)) return value.map(rewrite)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [rewrite(key), rewrite(entry)]))
    return value
  }
  const lock = rewrite(currentLock)
  for (const name of [...names, ...upgradedExternal]) {
    if (!imageLock.importers['.'].dependencies[name]) throw new Error('Missing image dependency lock')
    lock.importers['.'].dependencies[name] = imageLock.importers['.'].dependencies[name]
  }
  lock.packages = { ...lock.packages, ...dropPackageKeys(imageLock.packages, skippedSpecs) }
  lock.snapshots = { ...lock.snapshots, ...dropPackageKeys(imageLock.snapshots, skippedSpecs) }
  for (const [name, spec] of Object.entries(current.dependencies)) {
    if (!Object.hasOwn(image.dependencies, name)) image.dependencies[name] = spec
  }
  image.dsh.profile.bundles.push(...current.dsh.profile.bundles.filter(name => !image.dsh.profile.bundles.includes(name)))
  writeFileSync(join(target, 'package.json'), `${JSON.stringify(image, null, 2)}\n`)
  return lock
}

/**
 * Give the added plugins' own folders and archives their full path in the lock. pnpm locks them
 * relative to the profile, and the staged copy is a folder deeper, where those paths lead nowhere.
 */
export function anchorLocalPlugins(value, profile, key) {
  if (typeof value === 'string') {
    if (key === 'specifier') return value // It must keep matching package.json.
    if (key === 'directory') return value.startsWith('../') ? resolve(profile, value) : value
    // Only the way up changes. Where the path ends does not matter, and parentheses do not tell.
    return value.replace(/(^|[@(])(link|file):((?:\.\.\/)+)/g, (_, before, kind, up) => `${before}${kind}:${join(profile, up)}`)
  }
  if (Array.isArray(value)) return value.map(entry => anchorLocalPlugins(entry, profile))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([name, entry]) =>
    [anchorLocalPlugins(name, profile), anchorLocalPlugins(entry, profile, name)]))
}

// What pnpm writes after a path: a patch, a hash, or the peers it was resolved with.
const PEERS = /\((?:patch_hash=|[0-9a-f]{32}\)|(?:@[^()@/]+\/)?[^()@/\s]+@).*$/

/** The full path of each root dependency that is a folder (`link`) or an archive or folder copy (`file`) outside the profile. */
export function localPlugins(lock) {
  return Object.entries(lock.importers['.'].dependencies).flatMap(([name, { version }]) => {
    const [, kind, path] = /^(link|file):(\/.*)/.exec(version) ?? []
    return kind ? [{ name, kind, path: kind === 'link' ? path : path.replace(PEERS, '') }] : []
  })
}
