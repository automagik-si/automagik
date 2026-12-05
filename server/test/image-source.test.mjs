import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { afterEach } from 'node:test'
import { assertPublish, proveImage } from '../image-source.mjs'
import { CHECKOUT_PACKAGES, CHECKOUT_REPOSITORY, sha256 } from '../checkout-input.mjs'
import { DEFAULT_PACKAGES } from '../fetch-plugins.mjs'
import { ADAPTER_SINCE, compareRelease, LEGACY_PLUGINS, PLUGINS } from '../profile-state.mjs'

const revision = 'a'.repeat(40), imageId = `sha256:${'c'.repeat(64)}`
const provider = '@automagik/vault-onepassword-dsh'
const locale = '@automagik/locale-pt-br-dsh'
const owned = []
afterEach(() => {
  for (const dir of owned.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function fixture(kind = 'checkout', change = '', providerListed = false) {
  const version = '1.2.3'
  let manifest = '', manifestPath, checkoutPackages
  if (kind === 'checkout') {
    const dir = mkdtempSync(join(tmpdir(), 'image-source-test-'))
    owned.push(dir)
    const names = [...Object.keys(CHECKOUT_PACKAGES), ...(providerListed ? [provider] : [])].sort()
    checkoutPackages = Object.fromEntries(names.map(name => [name, { version }]))
    const bytes = `${JSON.stringify({ repository: CHECKOUT_REPOSITORY, version, commit: revision, packages: checkoutPackages }, null, 2)}\n`
    manifest = sha256(bytes)
    manifestPath = join(dir, 'plugins.json')
    writeFileSync(manifestPath, bytes)
  }
  const options = { image: 'automagik-server:test', kind, event: kind === 'checkout' ? 'pull_request' : 'release',
    revision, version, manifest, child: sha256('committed child') }
  const source = { kind, ...(kind === 'checkout' ? { revision, manifest } : {}) }
  const labels = { 'ai.automagik.input.kind': kind, 'ai.automagik.input.manifest': options.manifest,
    'org.opencontainers.image.revision': revision, 'org.opencontainers.image.version': kind === 'checkout' ? `checkout-${revision}` : options.version }
  const names = [...DEFAULT_PACKAGES, ...(checkoutPackages?.[locale] ? [locale] : [])]
  const versions = { automagik: options.version, revision, source,
    plugins: Object.fromEntries(names.map(name => [name, options.version])) }
  const calls = [], copies = []
  const run = (args) => {
    calls.push(args)
    if (args[0] === 'image') {
      if (change === 'label-kind') labels['ai.automagik.input.kind'] = 'checkout'
      if (change === 'label-revision') labels['org.opencontainers.image.revision'] = 'd'.repeat(40)
      if (change === 'label-manifest') labels['ai.automagik.input.manifest'] = 'e'.repeat(64)
      return JSON.stringify([{ Id: imageId, Config: { Labels: labels } }])
    }
    if (args[0] === 'create') return 'container-id'
    if (args[0] === 'inspect') return change === 'container-image' ? `sha256:${'d'.repeat(64)}` : imageId
    if (args[0] === 'cp') {
      copies.push(args[2])
      if (change === 'copy-failure') throw new Error('copy failure')
      if (change === 'metadata-kind') versions.source.kind = 'checkout'
      if (change === 'metadata-revision') versions.source.revision = 'e'.repeat(40)
      if (change === 'metadata-manifest') versions.source.manifest = 'e'.repeat(64)
      if (change === 'plugin-version') versions.plugins['@automagik/bots-dsh'] = '1.2.4'
      if (change === 'provider') versions.plugins[provider] = options.version
      if (change === 'provider-version') versions.plugins[provider] = '1.2.4'
      if (change === 'missing-locale') delete versions.plugins[locale]
      if (change === 'unknown-plugin') versions.plugins['@automagik/unknown-dsh'] = options.version
      if (change === 'version') versions.automagik = '1.2.4'
      writeFileSync(args[2], args[1].endsWith('/versions.json') ? JSON.stringify(versions) : change === 'child' ? 'wrong child' : 'committed child')
      return ''
    }
    if (args[0] === 'rm') return ''
    throw new Error('unexpected Docker operation')
  }
  return { options, calls, copies, manifestPath, prove: () => proveImage(options, run, manifestPath) }
}

test('binds stopped-container child, source metadata, full revision and actual image ID; cleans only owned resources', () => {
  const f = fixture(), proof = f.prove()
  assert.equal(proof.imageId, imageId); assert.equal(proof.revision, revision)
  assert.equal(proof.checkoutChild, proof.installedChild); assert.equal(proof.source.manifest, f.options.manifest)
  const create = f.calls.find((c) => c[0] === 'create')
  assert.equal(create[3], imageId); assert.match(create[2], /^automagik-source-/)
  assert.deepEqual(f.calls.at(-1), ['rm', create[2]])
  assert.ok(f.calls.some((c) => c[0] === 'cp' && c[1].endsWith('/profile/node_modules/@automagik/bots-dsh/src/host/browser/script-child.js')))
  assert.ok(f.copies.every((path) => !existsSync(path)))
  assert.ok(!f.calls.some((c) => ['start', 'exec', 'run', 'login', 'push'].includes(c[0])))
})

for (const change of ['label-revision', 'label-manifest', 'container-image', 'copy-failure', 'metadata-revision', 'metadata-manifest', 'plugin-version', 'version', 'child']) {
  test(`refuses ${change} and removes a created container and copied files`, () => {
    const f = fixture('checkout', change); assert.throws(f.prove)
    const create = f.calls.find((c) => c[0] === 'create')
    if (create) assert.deepEqual(f.calls.at(-1), ['rm', create[2]])
    assert.ok(f.copies.every((path) => !existsSync(path)))
  })
}

test('release publication checks actual loaded rootfs and labels, not just upstream mode', () => {
  for (const event of ['release', 'workflow_dispatch']) {
    const f = fixture('release'); f.options.event = event
    assert.deepEqual(f.prove().source, { kind: 'release' })
    assert.equal(f.copies.length, 1)
  }
  for (const change of ['label-kind', 'metadata-kind', 'label-manifest', 'metadata-manifest', 'metadata-revision']) {
    const f = fixture('release', change); assert.throws(f.prove)
  }
})

test('image proof accepts the recorded provider only at the content version', () => {
  for (const kind of ['checkout', 'release']) {
    const f = fixture(kind, 'provider', true)
    assert.equal(f.prove().version, f.options.version)
    for (const change of ['provider-version', 'unknown-plugin']) {
      const invalid = fixture(kind, change, change === 'provider-version')
      assert.throws(invalid.prove, /loaded image source metadata mismatch/)
    }
  }
})

test('checkout image inventory must match provider and locale presence in the authenticated manifest', () => {
  const held = fixture('checkout', 'provider')
  assert.throws(held.prove, /loaded image plugin inventory differs from checkout manifest/)
  const listed = fixture('checkout', '', true)
  assert.throws(listed.prove, /loaded image plugin inventory differs from checkout manifest/)
  const missingLocale = fixture('checkout', 'missing-locale')
  assert.throws(missingLocale.prove, /loaded image plugin inventory differs from checkout manifest/)
})

test('checkout image proof rejects a manifest that differs from the independent digest', () => {
  const f = fixture()
  writeFileSync(f.manifestPath, `${readFileSync(f.manifestPath, 'utf8')}\n`)
  assert.throws(f.prove, /independent manifest digest mismatch/)
})

test('forged publishing outputs cannot authorize PR/push/unknown events or checkout source', () => {
  for (const event of ['pull_request', 'push', 'unknown', '']) for (const kind of ['release', 'checkout']) assert.throws(() => assertPublish(event, kind))
  for (const event of ['release', 'workflow_dispatch']) {
    assert.doesNotThrow(() => assertPublish(event, 'release'))
    assert.throws(() => assertPublish(event, 'checkout'))
  }
})

test('checkout and release image inventory carry four plugins and follow pins the three-plugin companion', () => {
  const pin = JSON.parse(readFileSync(new URL('../follow-companion.json', import.meta.url)))
  assert.deepEqual([...DEFAULT_PACKAGES].sort(), PLUGINS)
  assert.deepEqual(pin.plugins, LEGACY_PLUGINS)
  assert.equal(pin.version, '3.160.4')
  assert.ok(compareRelease(pin.version, ADAPTER_SINCE) < 0)
  assert.equal(pin.revision, 'bc719b13c320bf419ab776e8f19f875063beb74e')
  assert.equal(pin.record, 'ghcr.io/automagik-si/automagik-server@sha256:34b9a2a077961f23af2e2dd2e3111d071d1df8756433bba35f4f47b9bb443476')
})
