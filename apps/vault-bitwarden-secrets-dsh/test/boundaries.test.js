import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '..')
const apps = dirname(root)
const sources = folder => readdirSync(join(root, folder), { recursive: true })
  .filter(file => file.endsWith('.js'))
  .map(file => folder + '/' + file.split(sep).join('/'))
const specifiers = file => [...readFileSync(join(root, file), 'utf8').matchAll(/\b(?:from\s+|import\s*(?:\(\s*)?)(['"])([^'"]+)\1/g)].map(([, , specifier]) => specifier)
const manifest = folder => JSON.parse(readFileSync(join(apps, folder, 'package.json'), 'utf8'))

test('the Secrets Manager entry imports only its provider', async () => {
  assert.deepEqual(specifiers('index.js'), ['./src/provider.js'])
  assert.equal((await import('../index.js')).name, 'vault-bitwarden-secrets-dsh')
})

test('Secrets Manager sources import only node built-ins, siblings and six Vault subpaths, never Bitwarden', () => {
  const subpaths = ['run', 'lifecycle', 'keychain', 'secrets-manager-token', 'clis/ensure', 'clis/versions']
  const allowed = new Set(subpaths.map(subpath => '@automagik/vault-dsh/' + subpath))
  for (const file of sources('src')) {
    for (const specifier of specifiers(file)) {
      assert.ok(specifier.startsWith('node:') || /^\.\/[^/]+\.js$/.test(specifier) || allowed.has(specifier), file + ': ' + specifier)
      assert.equal(specifier.includes('vault-bitwarden-dsh') || specifier.includes('/bw/'), false, file + ': ' + specifier)
    }
  }
})

test('the Secrets Manager manifest ships its entry and sources and needs the same Vault line as Bitwarden', () => {
  const pkg = manifest('vault-bitwarden-secrets-dsh')
  assert.equal(pkg.main, 'index.js')
  assert.deepEqual(pkg.exports, {
    '.': './index.js',
    './locale/*.json': './locale/*.json',
    './package.json': './package.json',
  })
  assert.deepEqual(pkg.files, ['index.js', 'src/', 'cordis.patch.yml', 'locale/', 'icon.svg', 'README.md', 'LICENSE', 'NOTICE'])
  assert.equal(pkg.dependencies, undefined)
  assert.deepEqual(Object.keys(pkg.peerDependencies), ['@automagik/vault-dsh'])
  assert.match(pkg.peerDependencies['@automagik/vault-dsh'], /^>=3\.\d+\.0 <4\.0\.0-0$/)
  assert.equal(pkg.peerDependencies['@automagik/vault-dsh'], manifest('vault-bitwarden-dsh').peerDependencies['@automagik/vault-dsh'])
  assert.equal(pkg.peerDependenciesMeta['@automagik/vault-dsh'].optional, true)
  assert.deepEqual(pkg.engines, manifest('vault-dsh').engines)
})

test('Secrets Manager takes only normalizeServer from the Vault token module', () => {
  for (const file of sources('src')) {
    const text = readFileSync(join(root, file), 'utf8')
    for (const [, names] of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*(['"])@automagik\/vault-dsh\/secrets-manager-token\2/g)) {
      assert.deepEqual(names.split(',').map(name => name.trim()).filter(Boolean), ['normalizeServer'], file)
    }
  }
})
