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

test('the Bitwarden entry imports only its provider', async () => {
  assert.deepEqual(specifiers('index.js'), ['./src/provider.js'])
  assert.equal((await import('../index.js')).name, 'vault-bitwarden-dsh')
})

test('Bitwarden sources import only node built-ins, siblings and five Vault subpaths, never Secrets Manager', () => {
  const subpaths = ['run', 'lifecycle', 'scratch', 'clis/ensure', 'clis/versions']
  const allowed = new Set(subpaths.map(subpath => '@automagik/vault-dsh/' + subpath))
  for (const file of sources('src')) {
    for (const specifier of specifiers(file)) {
      assert.ok(specifier.startsWith('node:') || /^\.\/[^/]+\.js$/.test(specifier) || allowed.has(specifier), file + ': ' + specifier)
      assert.equal(specifier.includes('vault-bitwarden-secrets') || specifier.includes('/bws'), false, file + ': ' + specifier)
    }
  }
})

test('the Bitwarden manifest ships its entry and sources and needs this Vault line as an optional peer', () => {
  const pkg = manifest('vault-bitwarden-dsh')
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
  assert.equal(pkg.peerDependenciesMeta['@automagik/vault-dsh'].optional, true)
  assert.deepEqual(pkg.engines, manifest('vault-dsh').engines)
})
