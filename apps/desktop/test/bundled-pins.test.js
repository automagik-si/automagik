import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CORE, PRUNABLE, SDK, SDK_VERSION, hashTree, registryURL } from '../../vault-onepassword-dsh/src/sdk-pin.js'
import { checkBundledPins } from '../scripts/bundled-pins.mjs'
import { pruneNodeModules } from '../scripts/prune-runtime.mjs'

const verifier = new URL('../../vault-onepassword-dsh/src/sdk-pin.js', import.meta.url)

function fixture(t, parent = 'node_modules') {
  const installDir = mkdtempSync(join(tmpdir(), 'desktop-bundled-pins-'))
  t.after(() => rmSync(installDir, { recursive: true, force: true }))
  const nodeModules = join(installDir, 'node_modules')
  const ordinary = join(nodeModules, 'ordinary')
  mkdirSync(ordinary, { recursive: true })
  writeFileSync(join(ordinary, 'package.json'), JSON.stringify({ name: 'ordinary' }))

  const dir = join(installDir, parent, '@automagik', 'vault-onepassword-dsh')
  mkdirSync(join(dir, 'src'), { recursive: true })
  copyFileSync(verifier, join(dir, 'src', 'sdk-pin.js'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: '@automagik/vault-onepassword-dsh', type: 'module', bundleDependencies: [SDK, CORE],
  }))
  const packages = {}
  for (const name of [SDK, CORE]) {
    const folder = join(dir, 'node_modules', name)
    mkdirSync(join(folder, 'dist'), { recursive: true })
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version: SDK_VERSION, main: 'dist/types.js' }))
    writeFileSync(join(folder, 'dist', 'types.js'), 'module.exports = 1\n')
    writeFileSync(join(folder, 'dist', 'types.d.ts'), 'export {}\n')
    packages[name] = {
      version: SDK_VERSION,
      integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
      url: registryURL(name),
      files: hashTree(folder),
    }
  }
  const pin = join(dir, 'sdk-pin.json')
  writeFileSync(pin, JSON.stringify({ packages, prunable: PRUNABLE }))
  return { installDir, nodeModules, pin, sdkDist: join(dir, 'node_modules', SDK, 'dist') }
}

test('accepts a pinned bundled tree before and after pruning', async t => {
  const { installDir, nodeModules } = fixture(t)
  await checkBundledPins(installDir)
  assert.equal(pruneNodeModules(nodeModules).files, 2)
  await checkBundledPins(installDir)
})

test('refuses one changed byte in a bundled dependency', async t => {
  const { installDir, sdkDist } = fixture(t)
  writeFileSync(join(sdkDist, 'types.js'), 'module.exports = 2\n')
  await assert.rejects(checkBundledPins(installDir), /Changed SDK file: @1password\/sdk\/dist\/types\.js/)
})

test('refuses an extra extensionless file in a nested bundled dependency', async t => {
  const { installDir, sdkDist } = fixture(t, 'node_modules/ordinary/node_modules')
  writeFileSync(join(sdkDist, 'types'), '')
  await assert.rejects(checkBundledPins(installDir), /Unexpected SDK file: @1password\/sdk\/dist\/types$/)
})

test('refuses a bundled dependency tree without its pin', async t => {
  const { installDir, pin } = fixture(t)
  rmSync(pin)
  await assert.rejects(checkBundledPins(installDir), /sdk-pin\.json/)
})
