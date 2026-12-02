import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

function* packagePaths(nodeModules) {
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const path = join(nodeModules, entry.name)
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const name of readdirSync(path)) if (!name.startsWith('.')) yield join(path, name)
    } else {
      yield path
    }
  }
}

export async function checkBundledPins(installDir) {
  const nodeModules = join(installDir, 'node_modules')
  const root = realpathSync(nodeModules)
  const seen = new Set()

  async function checkPackages(modules) {
    if (!lstatSync(modules, { throwIfNoEntry: false })?.isDirectory()) return
    for (const path of packagePaths(modules)) {
      if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) continue
      const dir = realpathSync(path)
      const fromRoot = relative(root, dir)
      // A package link can name a copy already visited or point outside the shipped profile.
      if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot) || seen.has(dir)) continue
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
      await checkPackages(join(dir, 'node_modules'))
    }
  }

  await checkPackages(root)
}
