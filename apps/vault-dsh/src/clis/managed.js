import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const pins = JSON.parse(readFileSync(new URL('./pins.json', import.meta.url), 'utf8'))
export const vaultHome = (env = process.env) => resolve(env.AUTOMAGIK_HOME || join(homedir(), '.automagik'), 'vault')

export function cliTarget(id, { home = vaultHome(), platform = process.platform, arch = process.arch, pins: catalog = pins } = {}) {
  const pin = Object.hasOwn(catalog, id) ? catalog[id] : undefined
  const asset = pin?.assets?.[platform + '-' + arch]
  const bin = asset?.bin ?? pin?.bin
  if (!bin || !/^\d+\.\d+\.\d+$/.test(pin.version)) return undefined
  return { bin, asset, version: pin.version, dir: join(home, 'clis', id, pin.version) }
}

export function launchCli(id, target, dir = target.dir, execPath = process.execPath) {
  const file = join(dir, target.bin)
  return id === 'bw' ? { file: execPath, prefix: [file], node: true } : { file, prefix: [] }
}

export function managedPath(id, options) {
  const target = cliTarget(id, options)
  if (target === undefined) return undefined
  try {
    const binary = join(target.dir, target.bin)
    const receipt = join(target.dir, '.installed')
    if (!lstatSync(target.dir).isDirectory() || !lstatSync(binary).isFile() || !lstatSync(receipt).isFile()
      || realpathSync(binary) !== join(realpathSync(target.dir), target.bin)) return undefined
    if (readFileSync(receipt, 'utf8') !== target.version) return undefined
    return launchCli(id, target, target.dir, options?.execPath)
  } catch { return undefined }
}
