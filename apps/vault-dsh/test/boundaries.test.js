import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '..')
const apps = dirname(root)
const providerFolders = []
const sources = folder => readdirSync(join(root, folder), { recursive: true })
  .filter(file => file.endsWith('.js'))
  .map(file => folder + '/' + file.split(sep).join('/'))
const specifiers = file => [...readFileSync(join(root, file), 'utf8').matchAll(/\b(?:from\s+|import\s*(?:\(\s*)?)(['"])([^'"]+)\1/g)].map(([, , specifier]) => specifier)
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

test('Vault exports exactly the provider surface of this release', () => {
  assert.deepEqual(manifest('vault-dsh').exports, {
    '.': './index.js',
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

test('the Secrets Manager token module exports only the Vault\'s own checks and the server normaliser', async () => {
  assert.deepEqual(Object.keys(await import('../src/secrets-manager-token.js')).sort(), ['checkSetToken',
    'decodeLegacyToken', 'normalizeServer'])
})
