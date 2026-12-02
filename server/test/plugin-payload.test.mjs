import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { packPlugin } from '../plugin-payload.mjs'

function fixture(t, bundleDependencies) {
  const root = mkdtempSync(join(tmpdir(), 'plugin-payload-')), dir = join(root, 'installed')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = {
    'package.json': JSON.stringify({ name: '@example/plugin', version: '1.0.0', bundleDependencies }),
    'index.js': 'module.exports = 1\n',
    'node_modules/@x/a/package.json': '{"name":"@x/a","version":"1.0.0"}',
    'node_modules/@x/a/dist/extensionless': 'scoped runtime file\n',
    'node_modules/b/package.json': '{"name":"b","version":"1.0.0"}',
    'node_modules/b/index.js': 'module.exports = 2\n',
    'node_modules/c/package.json': '{"name":"c","version":"1.0.0"}',
    'node_modules/@x/other/index.js': 'module.exports = 3\n',
  }
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(dir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
  }
  const archive = () => {
    const path = join(root, 'plugin.tgz')
    writeFileSync(path, packPlugin(dir))
    return path
  }
  return { dir, files, archive }
}

test('rebuilt tarball carries exactly the declared scoped and unscoped bundle trees', t => {
  const { archive, files } = fixture(t, ['@x/a', 'b'])
  const file = archive()
  const expected = Object.keys(files).filter(name => !name.startsWith('node_modules/') ||
    name.startsWith('node_modules/@x/a/') || name.startsWith('node_modules/b/')).sort()
  const members = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).trimEnd().split('\n')
  assert.deepEqual(members, expected.map(name => `package/${name}`))
  for (const name of expected) {
    assert.equal(execFileSync('tar', ['-xOzf', file, `package/${name}`], { encoding: 'utf8' }), files[name])
  }
})

test('a plugin without a bundle list skips node_modules as before', t => {
  const { archive } = fixture(t)
  assert.equal(execFileSync('tar', ['-tzf', archive()], { encoding: 'utf8' }), 'package/index.js\npackage/package.json\n')
})

test('refuses a symlink in a declared bundle or in its scope directory', t => {
  for (const name of ['node_modules/@x/a/dist/link', 'node_modules/@x']) {
    const { dir } = fixture(t, ['@x/a', 'b'])
    const path = join(dir, name)
    if (name === 'node_modules/@x') rmSync(path, { recursive: true })
    symlinkSync(join(dir, 'node_modules/b'), path)
    assert.throws(() => packPlugin(dir), /Unsupported plugin payload entry/)
  }
})
