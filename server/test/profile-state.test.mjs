import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  basePlugins, EXTERNAL_PLUGINS, externalPluginsOf, markSeed, OPTIONAL_BUNDLE_PLUGINS, OPTIONAL_PLUGINS,
  ownership, packageHash, PLUGINS, pluginsOf, SEED_MARKER, validBuild, withoutExternalPlugins,
} from '../profile-state.mjs'

const version = '3.180.2'
const [locale, alex] = OPTIONAL_BUNDLE_PLUGINS
const [genie] = EXTERNAL_PLUGINS
const template = JSON.parse(readFileSync(new URL('../profile/package.json', import.meta.url), 'utf8'))
const specs = (names, release) => Object.fromEntries(names.map(name =>
  [name, `file:vendor/automagik-${name.split('/')[1]}-${release}.tgz`]))

test('optional plugin constants include @automagik/alex-dsh and keep locale first in bundles', () => {
  assert.equal(locale, '@automagik/locale-pt-br-dsh')
  assert.equal(alex, '@automagik/alex-dsh')
  assert.ok(OPTIONAL_PLUGINS.includes(alex))
  assert.ok(OPTIONAL_BUNDLE_PLUGINS.includes(alex))
})

test('build inventory keeps the optional bundled plugins and independent external versions in their own fields', () => {
  const plugins = Object.fromEntries([...PLUGINS, locale, alex].map(name => [name, version]))
  const build = { automagik: version, plugins, externalPlugins: { [genie]: '1.2.3' } }
  assert.equal(validBuild(build), true)
  assert.deepEqual(pluginsOf(build), [...PLUGINS, locale, alex].sort())
  assert.deepEqual(externalPluginsOf(build), [genie])
  assert.equal(validBuild({ ...build, plugins: { ...plugins, [genie]: version } }), false)
  assert.equal(validBuild({ ...build, plugins: { ...plugins, [locale]: '1.2.3' } }), false)
  assert.equal(validBuild({ ...build, plugins: { ...plugins, [alex]: '1.2.3' } }), false)
  assert.equal(validBuild({ ...build, externalPlugins: { [locale]: version } }), false)
  assert.equal(validBuild({ ...build, externalPlugins: { [alex]: version } }), false)
  assert.equal(validBuild({ ...build, externalPlugins: { [genie]: 'main' } }), false)
})

test('ownership accepts an external spec edit and treats an edit to the seeded locale as owner-managed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'profile-ownership-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, 'image'), profile = join(dir, 'workspace')
  mkdirSync(source)
  mkdirSync(profile)
  const image = structuredClone(template)
  image.dependencies = { ...specs([...PLUGINS, ...OPTIONAL_PLUGINS], version), ...specs([genie], '1.2.3') }
  image.dsh.profile.bundles.push(...OPTIONAL_BUNDLE_PLUGINS, genie)
  writeFileSync(join(source, 'package.json'), JSON.stringify(image))

  const workspace = structuredClone(image)
  delete workspace.dependencies['@automagik/vault-onepassword-dsh']
  writeFileSync(join(profile, 'package.json'), JSON.stringify(workspace))
  writeFileSync(join(profile, SEED_MARKER),
    JSON.stringify({ version: 1, release: version, packageSha256: packageHash(profile) }))
  workspace.dependencies[genie] = 'https://example.invalid/owner-genie.tgz'
  writeFileSync(join(profile, 'package.json'), JSON.stringify(workspace))
  const own = ownership(profile, source)
  assert.equal(own.managed, true)
  assert.deepEqual(basePlugins(own), [...PLUGINS, ...OPTIONAL_BUNDLE_PLUGINS].sort())
  assert.deepEqual(own.imagePackage, withoutExternalPlugins(workspace))
  assert.ok(Object.hasOwn(image.dependencies, genie))
  assert.ok(!own.imagePackage.dsh.profile.bundles.includes(genie))

  markSeed(profile, own.release, own.packageSha256, own.imagePackage)
  workspace.dependencies[locale] = 'https://example.invalid/owner-locale.tgz'
  writeFileSync(join(profile, 'package.json'), JSON.stringify(workspace))
  assert.deepEqual(ownership(profile, source), { managed: false, ownerManaged: true, reason: 'owner-managed' })
})
