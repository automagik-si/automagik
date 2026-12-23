import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readStoreJson, signedUpdate, updateRecovery, updateStoreOf } from './profile-update.mjs'

export const ADAPTER = '@automagik/multiuser-dsh'
export const ADAPTER_SINCE = '3.160.6'
export const BOTS_GUARD_SINCE = '3.161.3'
export const LEGACY_PLUGINS = ['@automagik/acp-dsh', '@automagik/bots-dsh', '@automagik/welcome-dsh']

const VAULT_PACKAGES = ['@automagik/vault-bitwarden-dsh', '@automagik/vault-bitwarden-secrets-dsh', '@automagik/vault-dsh']
const PRE_VAULT_PLUGINS = [...LEGACY_PLUGINS, ADAPTER].sort()
export const PLUGINS = [...PRE_VAULT_PLUGINS, ...VAULT_PACKAGES].sort()
export const OPTIONAL_PLUGINS = ['@automagik/locale-pt-br-dsh', '@automagik/vault-onepassword-dsh']
export const OPTIONAL_BUNDLE_PLUGINS = ['@automagik/locale-pt-br-dsh']
export const EXTERNAL_PLUGINS = [
  '@automagik/genie-dsh',
  '@automagik/omni-canvas-dsh',
  '@automagik/omni-channels-dsh',
]

const imagePluginNames = plugins => [
  ...PLUGINS, ...OPTIONAL_PLUGINS.filter(name => Object.hasOwn(plugins ?? {}, name)),
].sort()

const externalPluginNames = plugins => EXTERNAL_PLUGINS.filter(name => Object.hasOwn(plugins ?? {}, name))

// Release v3.178.5 (bf4337a2426da90f29be9ce6361477213641a284) shipped this exact
// four-package manifest after the image replaced the template's tarball versions.
const PRE_VAULT_RELEASE = '3.178.5'
const PRE_VAULT_HASH = '4152246d33f2ffb52d67daddb83a0e65ba5109564648f4f7bb5c6b16b2453bca'
const manifestBytes = value => `${JSON.stringify(value, null, 2)}\n`
const hash = value => createHash('sha256').update(value).digest('hex')

export const SEED_MARKER = 'automagik-server-profile'
export const FOLLOW_STATUS = 'automagik-server-status.json'
/** Why the last update's install failed, redacted. */
export const FOLLOW_INSTALL_LOG = 'automagik-server-install.log'
export const releaseVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value) && value.length <= 128 && !/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/.test(value)
export const packageHash = dir => createHash('sha256').update(readFileSync(join(dir, 'package.json'))).digest('hex')
export function readJson(path) { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined } }
export function writeJson(path, value) {
  const fresh = `${path}.${process.pid}.tmp`
  writeFileSync(fresh, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  renameSync(fresh, path)
}
export function installedPlugins(profile, names = PLUGINS) {
  return Object.fromEntries(names.map(name => {
    const installed = readJson(join(profile, 'node_modules', ...name.split('/'), 'package.json'))
    if (OPTIONAL_PLUGINS.includes(name) && installed?.name !== name) return [name, null]
    const version = installed?.version
    return [name, releaseVersion(version) ? version : null]
  }))
}
export function validBuild(build) {
  if (!releaseVersion(build?.automagik) || !build.plugins || typeof build.plugins !== 'object' || Array.isArray(build.plugins)) return false
  const names = imagePluginNames(build.plugins)
  if (Object.keys(build.plugins).length !== names.length ||
      !names.every(name => Object.hasOwn(build.plugins, name) && build.plugins[name] === build.automagik)) {
    return false
  }
  if (build.externalPlugins !== undefined) {
    if (!build.externalPlugins || typeof build.externalPlugins !== 'object' || Array.isArray(build.externalPlugins)) return false
    const ext = externalPluginNames(build.externalPlugins)
    if (Object.keys(build.externalPlugins).length !== ext.length ||
        !ext.every(name => releaseVersion(build.externalPlugins[name]))) {
      return false
    }
  }
  return true
}
export function pluginsOf(build) {
  return validBuild(build) ? imagePluginNames(build.plugins) : PLUGINS
}
export function externalPluginsOf(build) {
  return validBuild(build) && build.externalPlugins ? externalPluginNames(build.externalPlugins) : []
}
export function compareRelease(left, right) {
  if (!releaseVersion(left) || !releaseVersion(right)) throw new Error('Invalid release version')
  const [a, ap] = left.split(/-(.*)/s), [b, bp] = right.split(/-(.*)/s)
  const aa = a.split('.').map(BigInt), bb = b.split('.').map(BigInt)
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] > bb[i] ? 1 : -1
  if (ap === bp) return 0
  if (ap === undefined || bp === undefined) return ap === undefined ? 1 : -1
  const pa = ap.split('.'), pb = bp.split('.')
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue
    if (pa[i] === undefined || pb[i] === undefined) return pa[i] === undefined ? -1 : 1
    const an = /^\d+$/.test(pa[i]), bn = /^\d+$/.test(pb[i])
    if (an && bn) return BigInt(pa[i]) > BigInt(pb[i]) ? 1 : -1
    if (an !== bn) return an ? -1 : 1
    return pa[i] > pb[i] ? 1 : -1
  }
  return 0
}
export function markSeed(profile, release, observedHash = packageHash(profile), imagePackage = readJson(join(profile, 'package.json'))) {
  if (!releaseVersion(release)) throw new Error('Invalid seed release')
  if (!/^[a-f0-9]{64}$/.test(observedHash)) throw new Error('Invalid seed hash')
  writeJson(join(profile, SEED_MARKER), { version: 1, release, packageSha256: observedHash, imagePackage })
}

/** Added dependencies/bundles belong to the workspace; the image still owns its base. */
export function extendsImage(pkg, baseline) {
  if (!baseline?.dependencies || !Array.isArray(baseline.dsh?.profile?.bundles) || !pkg?.dependencies || !Array.isArray(pkg.dsh?.profile?.bundles)) return false
  const copy = structuredClone(pkg)
  for (const [name, spec] of Object.entries(copy.dependencies)) {
    if (Object.hasOwn(baseline.dependencies, name)) continue
    if (typeof spec !== 'string' || !spec) return false
    delete copy.dependencies[name]
  }
  const bundles = copy.dsh.profile.bundles
  if (new Set(bundles).size !== bundles.length) return false
  if (bundles.some(name => !baseline.dsh.profile.bundles.includes(name) && !Object.hasOwn(pkg.dependencies, name))) return false
  copy.dsh.profile.bundles = bundles.filter(name => baseline.dsh.profile.bundles.includes(name))
  return isDeepStrictEqual(copy, baseline)
}

export function legacyManifest(manifest) {
  const legacy = withoutVault(manifest)
  if (!legacy) return undefined
  if (legacy.dependencies) delete legacy.dependencies[ADAPTER]
  return legacy
}

function withoutVault(manifest) {
  return withoutPlugins(manifest, [...VAULT_PACKAGES, ...OPTIONAL_PLUGINS, ...EXTERNAL_PLUGINS])
}

function withoutPlugins(manifest, names) {
  if (!manifest) return undefined
  const baseline = structuredClone(manifest)
  const drop = new Set(names)
  for (const name of drop) delete baseline.dependencies?.[name]
  if (Array.isArray(baseline.dsh?.profile?.bundles)) {
    baseline.dsh.profile.bundles = baseline.dsh.profile.bundles.filter(name => !drop.has(name))
  }
  return baseline
}

export function withoutExternalPlugins(manifest) {
  return withoutPlugins(manifest, EXTERNAL_PLUGINS)
}

function preVaultManifest(expected) {
  const baseline = manifestAt(withoutVault(expected), PRE_VAULT_PLUGINS, PRE_VAULT_RELEASE)
  return baseline && hash(manifestBytes(baseline)) === PRE_VAULT_HASH ? baseline : undefined
}

export function isPreVaultImage(own) {
  return own.release === PRE_VAULT_RELEASE && hash(manifestBytes(own.imagePackage)) === PRE_VAULT_HASH
}

export function basePlugins(marker) {
  if (marker?.imagePackage === undefined) return LEGACY_PLUGINS
  const dependencies = marker.imagePackage?.dependencies
  if (!dependencies || typeof dependencies !== 'object') return PLUGINS
  const base = imagePluginNames(dependencies).filter(name => Object.hasOwn(dependencies, name))
  return base.length ? base : PLUGINS
}

function vendorPrefix(name) {
  return `file:vendor/automagik-${name.split('/')[1]}-`
}

export function vendorRelease(name, spec) {
  const prefix = vendorPrefix(name)
  if (typeof spec !== 'string' || !spec.startsWith(prefix) || !spec.endsWith('.tgz')) return undefined
  const version = spec.slice(prefix.length, -4)
  return releaseVersion(version) ? version : undefined
}

/** Compare the image with the newer of the vendor pin and the installed release. */
export function externalReleaseOrder(profile, name, spec, imageVersion) {
  const pinned = vendorRelease(name, spec)
  if (!pinned) return undefined
  const order = compareRelease(imageVersion, pinned)
  const installed = readJson(join(profile, 'node_modules', name, 'package.json'))?.version
  return releaseVersion(installed) ? Math.min(order, compareRelease(imageVersion, installed)) : order
}

function manifestAt(manifest, names, release) {
  if (!manifest?.dependencies) return undefined
  const baseline = structuredClone(manifest)
  for (const name of names) baseline.dependencies[name] = `${vendorPrefix(name)}${release}.tgz`
  return baseline
}

const ownerManaged = () => ({ managed: false, ownerManaged: true, reason: 'owner-managed' })

/** Legacy adoption is deliberately stricter than a subset or dependency-name check. */
export function ownership(profile, source, { updateStore = updateStoreOf(profile) } = {}) {
  const path = join(profile, 'package.json')
  if (!lstatSync(profile, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return { managed: false, ownerManaged: false, reason: 'invalid-profile' }
  const raw = readFileSync(path, 'utf8'), pkg = readJson(path)
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return { managed: false, ownerManaged: false, reason: 'invalid-profile' }
  const expected = withoutExternalPlugins(readJson(join(source, 'package.json')))
  const presentOptional = OPTIONAL_PLUGINS.filter(name => Object.hasOwn(expected?.dependencies ?? {}, name))
  const imageManifests = []
  for (let mask = 0; mask < (1 << presentOptional.length); mask += 1) {
    const omitted = presentOptional.filter((_, i) => (mask & (1 << i)) !== 0)
    const manifest = omitted.length ? withoutPlugins(expected, omitted) : expected
    imageManifests.push([manifest, imagePluginNames(manifest?.dependencies)])
  }
  const markerPath = join(profile, SEED_MARKER)
  const text = existsSync(markerPath) ? readFileSync(markerPath, 'utf8') : undefined
  if (text !== undefined && text !== 'unknown\n') {
    const marker = readJson(markerPath)
    if (marker?.version !== 1 || !releaseVersion(marker.release) || !/^[a-f0-9]{64}$/.test(marker.packageSha256 ?? '')) {
      return { managed: false, ownerManaged: false, reason: 'unsupported-seed-marker' }
    }
    const observedHash = packageHash(profile)
    const candidates = marker.imagePackage == null ? [
      ...imageManifests.map(([manifest, names]) => manifestAt(manifest, names, marker.release)),
      ...(compareRelease(marker.release, ADAPTER_SINCE) <= 0 ?
        [manifestAt(legacyManifest(expected), LEGACY_PLUGINS, marker.release)] : []),
      ...(marker.release === PRE_VAULT_RELEASE && marker.packageSha256 === PRE_VAULT_HASH ?
        [preVaultManifest(expected)] : []),
    ] : [marker.imagePackage]
    const compatible = candidate => candidate && (basePlugins({ imagePackage: candidate }).includes(ADAPTER) ||
      !Object.hasOwn(pkg.dependencies ?? {}, ADAPTER))
    const markerOwnership = imagePackage => ({ managed: true, ownerManaged: false, reason: 'image-seed',
      release: marker.release, packageSha256: observedHash, imagePackage })
    const baseline = candidates.find(candidate => compatible(candidate) &&
      ((marker.imagePackage != null && observedHash === marker.packageSha256) || extendsImage(pkg, candidate)))
    if (baseline) return markerOwnership(baseline)

    const current = readStoreJson(updateStore, 'current.json')
    for (const candidate of candidates.filter(compatible)) {
      const signed = signedUpdate(profile, candidate, updateStore, current)
      if (signed) return { ...markerOwnership(candidate), signed, signedNames: Object.keys(current.value.entries),
        signedEntries: current.value.entries }
    }
    return ownerManaged()
  }
  for (const [manifest, names] of [...imageManifests, [legacyManifest(expected), LEGACY_PLUGINS]]) {
    const versions = names.map(name => vendorRelease(name, pkg.dependencies?.[name]))
    if (!versions[0] || !versions.every(version => version === versions[0])) continue
    if (names === LEGACY_PLUGINS && compareRelease(versions[0], ADAPTER_SINCE) > 0) continue
    const baseline = manifestAt(manifest, names, versions[0])
    if (baseline && manifestBytes(baseline) === raw) {
      return { managed: true, ownerManaged: false, reason: 'legacy-image-seed', release: versions[0],
        packageSha256: hash(raw), imagePackage: baseline }
    }
  }
  const predecessor = preVaultManifest(expected)
  if (predecessor && manifestBytes(predecessor) === raw) {
    return { managed: true, ownerManaged: false, reason: 'legacy-image-seed', release: PRE_VAULT_RELEASE,
      packageSha256: PRE_VAULT_HASH, imagePackage: predecessor }
  }
  return ownerManaged()
}

export function signedProfileReason(own, image, plugins) {
  if (!own.signed) return null
  if (compareRelease(image, own.release) < 0 ||
      (plugins[ADAPTER] !== null && compareRelease(plugins[ADAPTER], image) > 0)) return 'newer-than-image'
  const order = compareRelease(image, own.signed)
  if (order > 0) return null
  if (order === 0) {
    // Keep a signed reinstall of this image. A profile from an older image still follows on catch-up.
    const base = basePlugins(own)
    return own.release === image && base.length === Object.keys(plugins).length &&
      Object.entries(plugins).every(([name, version]) => base.includes(name) && version === image)
      ? 'matching-image' : null
  }
  const untouched = basePlugins(own).filter(name => Object.hasOwn(plugins, name) && !own.signedNames.includes(name))
  if (untouched.some(name => plugins[name] === null)) return 'missing-plugins'
  return untouched.every(name => plugins[name] === own.release) ? 'signed-update-ahead' : 'update-required'
}

export function profileState({ profile, source, build, dshHome, rolledBack = false, updateStore }) {
  const names = pluginsOf(build)
  const plugins = installedPlugins(profile, names)
  if (!validBuild(build)) return { plugins, followsImage: false, ownerManaged: false, matchesImage: false,
    reason: 'invalid-image-metadata' }
  if (updateRecovery(profile, updateStore) === 'recover') {
    return { plugins, followsImage: false, ownerManaged: false, matchesImage: false, reason: 'self-update-unfinished' }
  }
  const own = ownership(profile, source, { updateStore })
  const base = basePlugins(own)
  const newerMarker = own.managed && compareRelease(own.release, build.automagik) > 0
  const signedReason = own.managed ? signedProfileReason(own, build.automagik, plugins) : null
  const matchesImage = signedReason === 'matching-image' || (!own.signed && !newerMarker && base.length === names.length &&
    names.every(name => base.includes(name) && plugins[name] === build.plugins[name]))
  let reason = own.reason
  if (own.managed && rolledBack) reason = 'update-rolled-back'
  else if (own.managed) {
    const path = join(dshHome, FOLLOW_STATUS)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    const status = stat?.isFile() ? readJson(path) : undefined
    if (status?.version === 1 && status.imageVersion === build.automagik &&
        status.packageSha256 === packageHash(profile) && status.result === 'update-rolled-back') reason = 'update-rolled-back'
    else if (signedReason) reason = signedReason
    else if (base.some(name => plugins[name] === null)) reason = 'missing-plugins'
    else if (newerMarker || Object.values(plugins).some(v => v !== null && compareRelease(v, build.automagik) > 0)) reason = 'newer-than-image'
    else if (matchesImage) reason = stat && status === undefined ? 'update-rolled-back' : 'matching-image'
    else reason = 'update-required'
  }
  return { plugins, followsImage: reason === 'matching-image', ownerManaged: own.ownerManaged, matchesImage, reason }
}
