import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

function checkedDirectory(path, root) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry?.isDirectory()) return path
  if (!entry?.isSymbolicLink()) return undefined

  const dir = realpathSync(path)
  const fromRoot = relative(root, dir)
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`Package path resolves outside the installed tree: ${path}`)
  }
  if (!statSync(dir).isDirectory()) throw new Error(`Expected a package directory: ${path}`)
  return dir
}

function* packagePaths(nodeModules, root) {
  for (const name of readdirSync(nodeModules)) {
    if (name.startsWith('.')) continue
    const path = join(nodeModules, name)
    if (!name.startsWith('@')) {
      yield path
      continue
    }
    const scope = checkedDirectory(path, root)
    if (!scope) continue
    for (const child of readdirSync(scope)) if (!child.startsWith('.')) yield join(scope, child)
  }
}

export async function checkBundledPins(installDir) {
  const profile = realpathSync(installDir)
  const root = checkedDirectory(join(profile, 'node_modules'), profile)
  if (!root) throw new Error(`Expected a node_modules directory in ${installDir}`)
  const seen = new Set()

  async function checkPackages(modules) {
    for (const path of packagePaths(modules, root)) {
      const dir = checkedDirectory(path, root)
      if (!dir || seen.has(dir)) continue
      seen.add(dir)

      const manifestFile = join(dir, 'package.json')
      if (lstatSync(manifestFile, { throwIfNoEntry: false })) {
        const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
        if (Object.hasOwn(manifest, 'bundleDependencies')) {
          const pinFile = join(dir, 'sdk-pin.json')
          if (!lstatSync(pinFile, { throwIfNoEntry: false })?.isFile()) throw new Error(`Expected a regular sdk-pin.json in ${dir}`)
          const pin = JSON.parse(readFileSync(pinFile, 'utf8'))
          const { verifyTree } = await import(pathToFileURL(join(dir, 'src', 'sdk-pin.js')).href)
          await verifyTree(dir, pin)
        }
      }
      const nested = checkedDirectory(join(dir, 'node_modules'), root)
      if (nested) await checkPackages(nested)
    }
  }

  await checkPackages(root)
}
