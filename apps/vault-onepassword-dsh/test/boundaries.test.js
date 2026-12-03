import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..')
const files = readdirSync(join(root, 'src'), { recursive: true })
  .map(file => 'src/' + file.split(sep).join('/'))
  .concat('index.js')
  .filter(file => /\.m?js$/.test(file) && existsSync(join(root, file)))

function imports(file) {
  const text = readFileSync(join(root, file), 'utf8')
  return [...text.matchAll(/\b(?:from\s+|(?:import|require)\s*(?:\(\s*)?)(['"])([^'"]+)\1/g)]
    .map(([, , specifier]) => specifier)
}

test('only the worker loads the SDK and runtime sources use only the Vault lifecycle and run subpaths', () => {
  assert.ok(files.includes('src/worker.js'))
  for (const file of files) {
    for (const specifier of imports(file)) {
      if (specifier.startsWith('@1password/sdk')) assert.equal(file, 'src/worker.js', specifier)
      if (specifier.startsWith('@automagik/vault-dsh')) {
        assert.ok(['@automagik/vault-dsh/lifecycle', '@automagik/vault-dsh/run'].includes(specifier), specifier)
      }
      assert.doesNotMatch(specifier, /^(?=\.{1,2}\/|\/|file:).*\/vault-dsh\//, file)
    }
    if (file !== 'src/worker.js') {
      const source = readFileSync(join(root, file), 'utf8')
      assert.doesNotMatch(source, /\bimport\s*\(\s*(?!['"\s])/, file)
    }
  }
})

test('the manifest pins and bundles the SDK without market registration', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const packages = ['@1password/sdk', '@1password/sdk-core']
  assert.deepEqual(manifest.dependencies, Object.fromEntries(packages.map(name => [name, '0.5.0'])))
  assert.deepEqual(manifest.bundleDependencies, packages)
  assert.equal(Object.hasOwn(manifest.automagik ?? {}, 'market'), false)
})
