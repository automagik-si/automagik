import { execFileSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { CORE, PRUNABLE, SDK, SDK_VERSION, hashTree, readPin, registryURL, sdkFolders, verifyTree } from '../src/sdk-pin.js'

const provider = resolve(import.meta.dirname, '..')
const names = [SDK, CORE]
// Verified npm tarball integrities recorded in the integration plan.
const integrities = {
  [SDK]: 'sha512-k6kov3pcA7PRg2tev9CgTfEf/3JSyAp11BPQNCEsqAD32QbqM032OXC1rfjyC8Ba0sfH+NHYZxcifUZToyGyYA==',
  [CORE]: 'sha512-9g7LWOKRKdePZ85evVgE9xEom3DAg3hRIyQdOwLPvpL/F7KpDXmUHMi72rsqJxKaDbWApXmrYjDExMSPqUg7xw==',
}

function lockEntries() {
  // Bun's generated text lock uses JSON with trailing commas. Leave string literals intact.
  const text = readFileSync(join(provider, 'bun.lock'), 'utf8')
  const lock = JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token))
  return Object.fromEntries(names.map(name => {
    const expectedURL = registryURL(name)
    const entry = lock.packages?.[name]
    if (lock.workspaces?.['']?.dependencies?.[name] !== SDK_VERSION ||
      !Array.isArray(entry) || entry[0] !== `${name}@${SDK_VERSION}` ||
      !['', expectedURL].includes(entry[1]) || entry.at(-1) !== integrities[name]) {
      throw new Error(`bun.lock disagrees with the verified npm tarball for ${name}`)
    }
    return [name, { version: SDK_VERSION, integrity: entry.at(-1), url: expectedURL }]
  }))
}

function writePin() {
  const locked = lockEntries()
  const dirs = sdkFolders(provider)
  const packages = Object.fromEntries(names.map(name => [name, { ...locked[name], files: hashTree(dirs[name]) }]))
  const pin = { packages, prunable: PRUNABLE }
  verifyTree(provider, pin)
  writeFileSync(join(provider, 'sdk-pin.json'), JSON.stringify(pin, null, 2) + '\n')
}

function checkPin() {
  const pin = readPin(provider)
  const locked = lockEntries()
  verifyTree(provider, pin)
  const dirs = sdkFolders(provider)
  for (const name of names) {
    const pkg = pin.packages[name]
    if (pkg.version !== locked[name].version || pkg.integrity !== locked[name].integrity || pkg.url !== locked[name].url) {
      throw new Error(`sdk-pin.json disagrees with bun.lock for ${name}`)
    }
    const actual = hashTree(dirs[name])
    if (Object.keys(actual).length !== Object.keys(pkg.files).length ||
      !Object.entries(actual).every(([file, hash]) => pkg.files[file] === hash)) {
      throw new Error(`sdk-pin.json does not describe the full dev install of ${name}`)
    }
  }
}

function checkTree(dir) {
  verifyTree(dir, readPin(dir))
}

function checkPackedManifest(dir) {
  const manifest = join(dir, 'package.json')
  if (!lstatSync(manifest).isFile()) throw new Error('Expected a regular provider package.json in the tarball')
  const packed = JSON.parse(readFileSync(manifest, 'utf8'))
  const source = JSON.parse(readFileSync(join(provider, 'package.json'), 'utf8'))
  for (const field of [
    'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta',
    'bundleDependencies', 'bundledDependencies',
  ]) {
    if (!isDeepStrictEqual(packed[field], source[field])) {
      throw new Error(`Tarball package.json ${field} differs from the source`)
    }
  }
  for (const script of ['preinstall', 'install', 'postinstall', 'prepare']) {
    if (!isDeepStrictEqual(packed.scripts?.[script], source.scripts?.[script])) {
      throw new Error(`Tarball package.json scripts.${script} differs from the source`)
    }
  }
}

function checkTarball(path) {
  const prePackPin = readFileSync(join(provider, 'sdk-pin.json'))
  const scratch = mkdtempSync(join(tmpdir(), 'onepassword-sdk-pin-'))
  try {
    execFileSync('tar', ['-xzf', resolve(path), '-C', scratch, '--no-same-owner', '--no-same-permissions'], { stdio: 'pipe' })
    const dir = join(scratch, 'package')
    if (!lstatSync(dir).isDirectory()) throw new Error('Expected a package directory in the tarball')
    const embeddedPin = join(dir, 'sdk-pin.json')
    if (!lstatSync(embeddedPin).isFile() || !readFileSync(embeddedPin).equals(prePackPin)) {
      throw new Error('Tarball sdk-pin.json differs from the pre-pack pin')
    }
    checkPackedManifest(dir)
    verifyTree(dir, JSON.parse(prePackPin.toString('utf8')))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

try {
  const [mode, path, ...extra] = process.argv.slice(2)
  if (extra.length === 0 && mode === '--write' && path === undefined) writePin()
  else if (extra.length === 0 && mode === '--check' && path === undefined) checkPin()
  else if (extra.length === 0 && mode === '--check-tree' && path) checkTree(resolve(path))
  else if (extra.length === 0 && mode === '--check-tarball' && path) checkTarball(path)
  else {
    console.error('usage: node scripts/sdk-pin.mjs --write | --check | --check-tree <dir> | --check-tarball <file>')
    process.exitCode = 2
  }
} catch (error) {
  console.error(`sdk-pin: ${error.message}`)
  process.exitCode = 1
}
