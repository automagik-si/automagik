import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { verifyTree } from '../src/sdk-pin.js'

const root = join(import.meta.dirname, '..')
const script = join(root, 'scripts/sdk-pin.mjs')
const pin = () => JSON.parse(readFileSync(join(root, 'sdk-pin.json'), 'utf8'))
const sdk = 'node_modules/@1password/sdk'
const core = 'node_modules/@1password/sdk-core'

function checked(...args) {
  execFileSync(process.execPath, [script, ...args], { cwd: root, stdio: 'pipe' })
}

function fixture(t) {
  const scratch = mkdtempSync(join(tmpdir(), 'onepassword-pin-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const dir = join(scratch, 'package')
  for (const path of ['package.json', 'sdk-pin.json', sdk, core]) {
    const destination = join(dir, path)
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(join(root, path), destination, { recursive: true, verbatimSymlinks: true })
  }
  return dir
}

function pack(dir) {
  const tarball = join(dirname(dir), 'fixture.tgz')
  execFileSync('tar', ['-czf', tarball, '-C', dirname(dir), 'package'])
  return tarball
}

function changeByte(file) {
  const bytes = readFileSync(file)
  bytes[0] ^= 1
  writeFileSync(file, bytes)
}

test('the pin equals the dev install and Bun lock integrities', () => {
  checked('--check')
  verifyTree(root, pin())
})

for (const [name, mutate] of [
  ['changed JavaScript', dir => changeByte(join(dir, sdk, 'dist/types.js'))],
  ['changed wasm', dir => changeByte(join(dir, core, 'nodejs/core_bg.wasm'))],
  ['extra JavaScript', dir => writeFileSync(join(dir, sdk, 'dist/extra.js'), '')],
  ['extra extensionless file', dir => writeFileSync(join(dir, sdk, 'dist/types'), '')],
  ['missing listed file', dir => rmSync(join(dir, sdk, 'dist/types.js'))],
  ['symlink in the SDK', dir => symlinkSync('types.js', join(dir, sdk, 'dist/link.map'))],
  ['symlink in the core', dir => symlinkSync('core.js', join(dir, core, 'nodejs/link.map'))],
]) {
  test(`verification refuses ${name}`, t => {
    const dir = fixture(t)
    mutate(dir)
    assert.throws(() => verifyTree(dir, pin()))
  })
}

test('the SDK must resolve the bundled core even if a nested core has recorded hashes', t => {
  const dir = fixture(t)
  const recorded = pin()
  const shadow = join(dir, sdk, core)
  mkdirSync(dirname(shadow), { recursive: true })
  cpSync(join(dir, core), shadow, { recursive: true })
  const sdkFiles = recorded.packages['@1password/sdk'].files
  for (const [file, hash] of Object.entries(recorded.packages['@1password/sdk-core'].files)) {
    sdkFiles[core + '/' + file] = hash
  }
  assert.throws(() => verifyTree(dir, recorded), /SDK resolves a different core/)
})

test('the installed-tree command reports a mismatch with a nonzero exit', t => {
  const dir = fixture(t)
  checked('--check-tree', dir)
  changeByte(join(dir, sdk, 'dist/types.js'))
  assert.throws(() => checked('--check-tree', dir), { status: 1 })
})

test('the tarball cannot supply a new hash for a changed SDK file', t => {
  const dir = fixture(t)
  const recorded = pin()
  const file = 'dist/types.js'
  const path = join(dir, sdk, file)
  changeByte(path)
  recorded.packages['@1password/sdk'].files[file] = createHash('sha256').update(readFileSync(path)).digest('hex')
  writeFileSync(join(dir, 'sdk-pin.json'), JSON.stringify(recorded))
  assert.throws(() => checked('--check-tarball', pack(dir)), /Tarball sdk-pin\.json differs from the pre-pack pin/)
})

test('the tarball must carry the exact pre-pack pin bytes', t => {
  const dir = fixture(t)
  writeFileSync(join(dir, 'sdk-pin.json'), JSON.stringify(pin()))
  assert.throws(() => checked('--check-tarball', pack(dir)), /Tarball sdk-pin\.json differs from the pre-pack pin/)
})

for (const [label, field, mutate] of [
  ['an extra ordinary dependency', 'dependencies', manifest => { manifest.dependencies.extra = '1.0.0' }],
  ['an extra optional dependency', 'optionalDependencies', manifest => { manifest.optionalDependencies = { extra: '1.0.0' } }],
  ['a changed peer range', 'peerDependencies', manifest => { manifest.peerDependencies['@automagik/vault-dsh'] = '*' }],
  ['an added postinstall', 'scripts.postinstall', manifest => { manifest.scripts.postinstall = 'node postinstall.js' }],
]) {
  test(`the tarball rejects ${label}`, t => {
    const dir = fixture(t)
    const path = join(dir, 'package.json')
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    mutate(manifest)
    writeFileSync(path, JSON.stringify(manifest))
    assert.throws(() => checked('--check-tarball', pack(dir)), error =>
      error.status === 1 && error.stderr.toString().includes(`Tarball package.json ${field} differs`))
  })
}

test('the installed tree rejects an extra ordinary dependency', t => {
  const dir = fixture(t)
  const path = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.dependencies.extra = '1.0.0'
  writeFileSync(path, JSON.stringify(manifest))
  assert.throws(() => verifyTree(dir, pin()), /dependencies differ from the SDK pin/)
})

for (const [label, bundles, folder] of [
  ['an extra declaration and folder', ['@1password/sdk', '@1password/sdk-core', 'extra'], 'extra'],
  ['a missing declaration', ['@1password/sdk']],
  ['a duplicate declaration', ['@1password/sdk', '@1password/sdk', '@1password/sdk-core']],
  ['an undeclared unscoped folder', undefined, 'extra'],
  ['an undeclared scoped folder', undefined, '@1password/extra'],
]) {
  test(`the bundle must match the pin in the tree and tarball with ${label}`, t => {
    const dir = fixture(t)
    if (bundles) {
      const path = join(dir, 'package.json')
      const manifest = JSON.parse(readFileSync(path, 'utf8'))
      manifest.bundleDependencies = bundles
      writeFileSync(path, JSON.stringify(manifest))
    }
    if (folder) {
      const path = join(dir, 'node_modules', folder)
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, 'package.json'), JSON.stringify({ name: folder, version: '1.0.0' }))
    }
    const mismatch = /(?:bundleDependencies|Bundled folders) differ from the SDK pin/
    assert.throws(() => checked('--check-tree', dir), mismatch)
    assert.throws(() => checked('--check-tarball', pack(dir)), bundles
      ? /Tarball package\.json bundleDependencies differs/ : mismatch)
  })
}

test('pruned types and docs are optional in the installed tree and provider tarball', t => {
  const dir = fixture(t)
  const recorded = pin()
  for (const [name, pkg] of Object.entries(recorded.packages)) {
    for (const file of Object.keys(pkg.files)) {
      if (/\.(?:map|d\.(?:ts|cts|mts))$/i.test(file) || /(?:^|\/)(?:README|CHANGELOG|HISTORY)\.md$/i.test(file)) {
        rmSync(join(dir, 'node_modules', name, file))
      }
    }
  }
  verifyTree(dir, recorded)
  checked('--check-tree', dir)
  checked('--check-tarball', pack(dir))
})
