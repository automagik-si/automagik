import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { stringify } from 'yaml'
import { mergeImageProfile } from '../profile-lock.mjs'
import { EXTERNAL_PLUGINS, OPTIONAL_BUNDLE_PLUGINS, PLUGINS } from '../profile-state.mjs'

const vendor = (name, version) => `file:vendor/automagik-${name.split('/')[1]}-${version}.tgz`

function writeProfile(dir, dependencies, bundles, peers) {
  mkdirSync(dir)
  const lock = { lockfileVersion: '9.0', importers: { '.': { dependencies: {} } }, packages: {}, snapshots: {} }
  for (const [name, spec] of Object.entries(dependencies)) {
    const peer = peers[name] ?? ''
    lock.importers['.'].dependencies[name] = { specifier: spec, version: `${spec}${peer}` }
    lock.packages[`${name}@${spec}`] = { resolution: { tarball: spec } }
    lock.snapshots[`${name}@${spec}${peer}`] = {}
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies, dsh: { profile: { bundles } } }))
  writeFileSync(join(dir, 'pnpm-lock.yaml'), stringify(lock, { lineWidth: 0 }))
}

test('profile lock upgrades the locale and vendor-based external while keeping owner external resolutions', t => {
  const root = mkdtempSync(join(tmpdir(), 'profile-lock-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [genie, canvas, channels] = EXTERNAL_PLUGINS
  const [locale] = OPTIONAL_BUNDLE_PLUGINS
  const source = join(root, 'image'), target = join(root, 'workspace')
  const names = [...PLUGINS, locale], oldVersion = '3.180.2', version = '3.181.0'
  const newExternal = { [genie]: '1.3.0', [canvas]: '2.261110.1', [channels]: '2.261110.1' }
  const build = { automagik: version, plugins: Object.fromEntries(names.map(name => [name, version])),
    externalPlugins: newExternal }
  const imageDeps = Object.fromEntries(Object.entries({ ...build.plugins, ...newExternal })
    .map(([name, release]) => [name, vendor(name, release)]))
  const oldDeps = Object.fromEntries(names.map(name => [name, vendor(name, oldVersion)]))
  const ownerSpec = 'https://example.invalid/owner-canvas.tgz'
  const oldGenie = vendor(genie, '1.2.0')
  writeProfile(source, imageDeps, [...names, ...EXTERNAL_PLUGINS],
    { [canvas]: `(${genie}@${imageDeps[genie]})` })
  writeProfile(target, { ...oldDeps, [genie]: oldGenie, [canvas]: ownerSpec }, [...names, genie, canvas],
    { [canvas]: `(${genie}@${oldGenie})` })

  const lock = mergeImageProfile({ source, target, build })
  const manifest = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'))
  const expected = { ...imageDeps, [canvas]: ownerSpec }
  delete expected[channels]
  assert.deepEqual(manifest.dependencies, expected)
  assert.deepEqual(manifest.dsh.profile.bundles, [...names, genie, canvas])
  const direct = lock.importers['.'].dependencies
  assert.deepEqual(direct[canvas], { specifier: ownerSpec, version: `${ownerSpec}(${genie}@${imageDeps[genie]})` })
  assert.ok(Object.hasOwn(lock.packages, `${canvas}@${ownerSpec}`))
  assert.ok(Object.hasOwn(lock.snapshots, `${canvas}@${direct[canvas].version}`))
  for (const name of [locale, genie]) assert.equal(direct[name].specifier, imageDeps[name])
  assert.ok(!Object.hasOwn(direct, channels))
  for (const name of [canvas, channels]) {
    const skipped = `${name}@${imageDeps[name]}`
    assert.ok(!Object.hasOwn(lock.packages, skipped))
    assert.ok(Object.keys(lock.snapshots).every(key => !key.startsWith(skipped)))
  }
})

test('profile lock keeps newer external pins and installed releases while upgrading an older external', t => {
  const root = mkdtempSync(join(tmpdir(), 'profile-lock-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [genie, canvas, channels] = EXTERNAL_PLUGINS
  const source = join(root, 'image'), target = join(root, 'workspace')
  const version = '3.181.0', plugins = Object.fromEntries(PLUGINS.map(name => [name, version]))
  const build = { automagik: version, plugins,
    externalPlugins: { [genie]: '1.3.0', [canvas]: '1.3.0', [channels]: '1.3.0' } }
  const imageDeps = Object.fromEntries(Object.entries({ ...plugins, ...build.externalPlugins })
    .map(([name, release]) => [name, vendor(name, release)]))
  const currentDeps = { ...imageDeps, [genie]: vendor(genie, '1.4.0'), [canvas]: vendor(canvas, '1.2.0'),
    [channels]: vendor(channels, '1.2.0') }
  const bundles = [...PLUGINS, ...EXTERNAL_PLUGINS]
  writeProfile(source, imageDeps, bundles, {})
  writeProfile(target, currentDeps, bundles, {})
  for (const [name, release] of [[genie, '1.2.0'], [canvas, '1.4.0']]) {
    const installed = join(target, 'node_modules', name)
    mkdirSync(installed, { recursive: true })
    writeFileSync(join(installed, 'package.json'), JSON.stringify({ name, version: release }))
  }

  const lock = mergeImageProfile({ source, target, build })
  const manifest = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'))
  const expected = { ...currentDeps, [channels]: imageDeps[channels] }
  assert.deepEqual(manifest.dependencies, expected)
  assert.deepEqual(manifest.dsh.profile.bundles.toSorted(), bundles.toSorted())
  for (const name of EXTERNAL_PLUGINS) {
    const spec = expected[name]
    assert.deepEqual(lock.importers['.'].dependencies[name], { specifier: spec, version: spec })
    assert.ok(Object.hasOwn(lock.packages, `${name}@${spec}`))
    assert.ok(Object.hasOwn(lock.snapshots, `${name}@${spec}`))
    if (spec !== imageDeps[name]) assert.ok(!Object.hasOwn(lock.packages, `${name}@${imageDeps[name]}`))
  }
})
