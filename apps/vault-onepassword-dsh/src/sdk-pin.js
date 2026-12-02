import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, isAbsolute, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const SDK = '@1password/sdk'
export const CORE = '@1password/sdk-core'
export const SDK_VERSION = '0.5.0'
export const PRUNABLE = Object.freeze(['*.map', '*.d.ts', '*.d.cts', '*.d.mts', 'README.md', 'CHANGELOG.md', 'HISTORY.md'])
export const registryURL = name => `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${SDK_VERSION}.tgz`
const names = [SDK, CORE]
const pinnedDependencies = Object.fromEntries(names.map(name => [name, SDK_VERSION]))
const sdkScope = '@1password'

export function readPin(packageDir) {
  const file = join(packageDir, 'sdk-pin.json')
  if (!lstatSync(file).isFile()) throw new Error('Expected a regular sdk-pin.json')
  return JSON.parse(readFileSync(file, 'utf8'))
}

function prunable(file) {
  const name = file.split('/').at(-1).toLowerCase()
  return PRUNABLE.some(pattern => pattern.startsWith('*')
    ? name.endsWith(pattern.slice(1))
    : name === pattern.toLowerCase())
}

function directory(path) {
  if (!lstatSync(path).isDirectory()) throw new Error(`Expected a real directory: ${path}`)
  return path
}

export function sdkFolders(packageDir) {
  const root = realpathSync(packageDir)
  const nodeModules = directory(join(root, 'node_modules'))
  const scope = directory(join(nodeModules, sdkScope))
  if (readdirSync(nodeModules).some(name => name !== sdkScope) ||
    readdirSync(scope).some(name => !names.includes(`${sdkScope}/${name}`))) {
    throw new Error('Bundled folders differ from the SDK pin')
  }
  return Object.fromEntries(names.map(name => [name, directory(join(nodeModules, name))]))
}

// Include every regular file, irrespective of extension, and refuse links and devices.
export function hashTree(dir) {
  function* visit(folder, prefix) {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name)
      const file = prefix + name
      const stat = lstatSync(path)
      if (stat.isDirectory()) yield* visit(path, file + '/')
      else if (stat.isFile()) yield [file, createHash('sha256').update(readFileSync(path)).digest('hex')]
      else throw new Error(`Expected a regular SDK file: ${file}`)
    }
  }
  return Object.fromEntries(visit(directory(dir), ''))
}

function verifyPackage(dir, name, pin) {
  if (pin?.version !== SDK_VERSION || pin.url !== registryURL(name) ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pin.integrity) ||
    !pin.files || typeof pin.files !== 'object' || Array.isArray(pin.files) ||
    !Object.hasOwn(pin.files, 'package.json')) {
    throw new Error(`Invalid pin for ${name}`)
  }

  const actual = hashTree(dir)
  for (const [file, expected] of Object.entries(pin.files)) {
    if (file.includes('\\') || file.split('/').some(part => ['', '.', '..'].includes(part)) ||
      typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) {
      throw new Error(`Invalid file pin in ${name}: ${file}`)
    }
    if (!Object.hasOwn(actual, file)) {
      if (!prunable(file)) throw new Error(`Missing SDK file: ${name}/${file}`)
    } else if (actual[file] !== expected) {
      throw new Error(`Changed SDK file: ${name}/${file}`)
    }
  }
  for (const file of Object.keys(actual)) {
    if (!Object.hasOwn(pin.files, file) && !prunable(file)) throw new Error(`Unexpected SDK file: ${name}/${file}`)
  }
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  if (manifest.name !== name || manifest.version !== pin.version) throw new Error(`Wrong manifest for ${name}`)
}

function verifiedEntry(name, requireFrom, dir, files) {
  const path = requireFrom.resolve(name)
  const file = relative(dir, path).split(sep).join('/')
  if (isAbsolute(file) || file.startsWith('../') || !Object.hasOwn(files, file) || prunable(file)) {
    throw new Error(`${name} resolves outside its pinned entry files`)
  }
  return path
}

// Return the SDK entry verified for this provider, without loading either SDK package.
export function verifyTree(packageDir, pin) {
  if (!Array.isArray(pin?.prunable) || JSON.stringify(pin.prunable) !== JSON.stringify(PRUNABLE) ||
    Object.keys(pin.packages ?? {}).length !== names.length ||
    !names.every(name => Object.hasOwn(pin.packages, name))) throw new Error('Invalid SDK pin')
  const manifest = join(packageDir, 'package.json')
  if (!lstatSync(manifest).isFile()) throw new Error('Expected a regular provider package.json')
  const { bundleDependencies, dependencies, optionalDependencies } = JSON.parse(readFileSync(manifest, 'utf8'))
  if (!Array.isArray(bundleDependencies) || bundleDependencies.length !== names.length ||
    !names.every(name => bundleDependencies.includes(name))) {
    throw new Error('bundleDependencies differ from the SDK pin')
  }
  if (!isDeepStrictEqual(dependencies, pinnedDependencies)) {
    throw new Error('dependencies differ from the SDK pin')
  }
  if (optionalDependencies !== undefined && !isDeepStrictEqual(optionalDependencies, {})) {
    throw new Error('optionalDependencies must be absent or empty')
  }
  const dirs = sdkFolders(packageDir)
  for (const [name, dir] of Object.entries(dirs)) verifyPackage(dir, name, pin.packages[name])

  const fromSDK = createRequire(join(dirs[SDK], 'package.json'))
  const fromProvider = createRequire(join(realpathSync(packageDir), 'package.json'))
  const core = verifiedEntry(CORE, fromProvider, dirs[CORE], pin.packages[CORE].files)
  if (fromSDK.resolve(CORE) !== core) throw new Error('The SDK resolves a different core')
  return verifiedEntry(SDK, fromProvider, dirs[SDK], pin.packages[SDK].files)
}
