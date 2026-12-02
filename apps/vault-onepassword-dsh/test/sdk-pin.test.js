import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
  const tarball = join(dirname(dir), 'fixture.tgz')
  execFileSync('tar', ['-czf', tarball, '-C', dirname(dir), 'package'])
  checked('--check-tarball', tarball)
})
