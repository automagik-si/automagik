import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '..')
const apps = dirname(root)
const providerFolders = ['src/bw', 'src/bws']
const sources = folder => readdirSync(join(root, folder), { recursive: true })
  .filter(file => file.endsWith('.js'))
  .map(file => folder + '/' + file.split(sep).join('/'))
const specifiers = file => [...readFileSync(join(root, file), 'utf8').matchAll(/\b(?:from\s+|import\s*(?:\(\s*)?)'([^']+)'/g)]
  .map(([, specifier]) => specifier)
const manifest = folder => JSON.parse(readFileSync(join(apps, folder, 'package.json'), 'utf8'))

test('Vault runtime code imports no provider code', () => {
  const files = ['index.js', ...sources('src').filter(file => !providerFolders.some(folder => file.startsWith(folder + '/')))]
  for (const file of files) {
    for (const specifier of specifiers(file)) {
      assert.equal(specifier.includes('vault-bitwarden'), false, file + ': ' + specifier)
      if (!specifier.startsWith('.')) continue
      const target = resolve(root, dirname(file), specifier)
      assert.ok(providerFolders.every(folder => {
        const provider = resolve(root, folder)
        return target !== provider && !target.startsWith(provider + sep)
      }), file + ': ' + specifier)
    }
  }
})

function checkProvider(folder, subpaths) {
  const allowed = new Set(subpaths.map(subpath => '@automagik/vault-dsh/' + subpath))
  for (const file of sources(folder)) {
    for (const specifier of specifiers(file)) {
      assert.ok(specifier.startsWith('node:') || /^\.\/[^/]+\.js$/.test(specifier) || allowed.has(specifier), file + ': ' + specifier)
    }
  }
}

test('Bitwarden provider sources import only node built-ins, siblings and five Vault subpaths', () => {
  checkProvider('src/bw', ['run', 'lifecycle', 'scratch', 'clis/ensure', 'clis/versions'])
})

test('Secrets Manager provider sources import only node built-ins, siblings and six Vault subpaths', () => {
  checkProvider('src/bws', ['run', 'lifecycle', 'keychain', 'secrets-manager-token', 'clis/ensure', 'clis/versions'])
})

test('Vault exports exactly the provider surface of this release', () => {
  assert.deepEqual(manifest('vault-dsh').exports, {
    '.': './index.js',
    './bitwarden': './src/bw/provider.js',
    './bitwarden-secrets': './src/bws/provider.js',
    './run': './src/run.js',
    './lifecycle': './src/lifecycle.js',
    './keychain': './src/keychain/index.js',
    './scratch': './src/scratch.js',
    './secrets-manager-token': './src/secrets-manager-token.js',
    './clis/ensure': './src/clis/ensure.js',
    './clis/versions': './src/clis/versions.js',
    './locale/*.json': './locale/*.json',
    './package.json': './package.json',
  })
})

test('Vault and both providers declare the same engines', () => {
  const { engines } = manifest('vault-dsh')
  assert.deepEqual(manifest('vault-bitwarden-dsh').engines, engines)
  assert.deepEqual(manifest('vault-bitwarden-secrets-dsh').engines, engines)
})
