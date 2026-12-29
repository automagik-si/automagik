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
const absoluteSpecifiers = file => [...readFileSync(file, 'utf8').matchAll(/\b(?:from\s+|import\s*(?:\(\s*)?)(['"])([^'"]+)\1/g)].map(([, , specifier]) => specifier)
const specifiers = file => absoluteSpecifiers(join(root, file))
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
    './client': './client.js',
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

test('Vault and every provider ship the same plugin icon', () => {
  // Discover provider packages so every future provider must ship the same icon.
  const providers = readdirSync(apps, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^vault-.+-dsh$/.test(entry.name))
    .map(entry => entry.name)
  const icon = readFileSync(join(root, 'icon.svg'))
  for (const folder of ['vault-dsh', ...providers]) {
    const pkg = manifest(folder)
    assert.equal(pkg.icon, './icon.svg', folder)
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes('icon.svg'), `${folder} must pack icon.svg`)
    assert.ok(readFileSync(join(apps, folder, 'icon.svg')).equals(icon), `${folder} must ship the Vault icon`)
  }
})

test('the Secrets Manager token module exports only the Vault\'s own checks and the server normaliser', async () => {
  assert.deepEqual(Object.keys(await import('../src/secrets-manager-token.js')).sort(), ['checkSetToken',
    'decodeLegacyToken', 'normalizeServer'])
})

test('no retired password manager remains in the Vault package or is imported from it', async () => {
  const retired = ['onepassword', 'hashicorp-vault', 'proton-pass', 'secret-service', 'macos-keychain', 'windows-credential']
  const directories = retired.map(folder => join(root, 'src', folder))
  for (const directory of directories) {
    let files = []
    try { files = readdirSync(directory, { recursive: true, withFileTypes: true }) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    assert.equal(files.some(entry => !entry.isDirectory()), false, directory)
  }
  function* scripts(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory() && entry.name !== 'node_modules') yield* scripts(path)
      else if (entry.isFile() && /\.m?js$/.test(entry.name)) yield path
    }
  }
  const files = [join(root, 'index.js')]
  for (const pkg of ['vault-dsh', 'vault-bitwarden-dsh', 'vault-bitwarden-secrets-dsh', 'bots-dsh']) {
    for (const folder of ['src', 'test']) files.push(...scripts(join(apps, pkg, folder)))
  }
  for (const file of files) {
    for (const specifier of absoluteSpecifiers(file)) {
      if (!specifier.startsWith('.')) continue
      const target = resolve(dirname(file), specifier)
      assert.ok(directories.every(directory => target !== directory && !target.startsWith(directory + sep)), file + ': ' + specifier)
    }
  }
  const removedRunner = 'run' + 'Op'
  assert.equal(Object.keys(await import('../src/run.js')).includes(removedRunner), false)
  const { exports, files: packedFiles } = manifest('vault-dsh')
  for (const folder of retired) {
    assert.equal(JSON.stringify(exports).includes(folder), false, folder)
    assert.equal(JSON.stringify(packedFiles).includes(folder), false, folder)
  }
})
