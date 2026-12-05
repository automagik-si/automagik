import fs from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installedPlugins, PLUGINS } from './release.js'

export const BOTS_PLUGIN = '@automagik/bots-dsh'
const GROUPS = new Set(['cordis:group', '@deepseek-ai/cordis-plugin-group'])

export function profileVersionsMatch(profileDir, expect) {
  try {
    const installed = installedPlugins(profileDir)
    const versions = Object.entries(expect)
    return installed.size === versions.length && versions.every(([name, version]) => typeof version === 'string'
      && installed.get(name) === version)
  } catch {
    return false
  }
}

function overlayFiles(args) {
  const files = []
  // DSH treats the initial bare word as a profile name. Its options end at the first app argument.
  for (let i = args[0] && !args[0].startsWith('-') ? 1 : 0; i < args.length; i++) {
    const arg = args[i]
    const [flag] = arg.split('=', 1)
    if (['--dump-config', '--dump-default-config', '--dump-config-schema'].includes(arg)) continue
    if (!['--profile', '--from-default-profile', '--patch'].includes(flag)) break
    const value = arg === flag ? args[++i] : arg.slice(flag.length + 1)
    if (!value) throw new Error('Missing DSH launcher option value')
    if (flag === '--patch') files.push(resolve(value))
  }
  return files
}

function linkModules(source, copy) {
  const modules = join(source, 'node_modules')
  const target = join(copy, 'node_modules')
  const fallback = '.dsh-module-fallback'
  if (!fs.existsSync(join(source, fallback))) {
    fs.symlinkSync(modules, target, 'dir')
    return
  }
  // loadProfile removes fallback projections. Give it disposable package links so it cannot unlink live ones.
  fs.symlinkSync(join(source, fallback), join(copy, fallback), 'dir')
  fs.mkdirSync(target)
  const link = (from, to, entry) => fs.symlinkSync(entry.isSymbolicLink() ? resolve(dirname(from), fs.readlinkSync(from)) : from, to)
  for (const entry of fs.readdirSync(modules, { withFileTypes: true })) {
    const from = join(modules, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory() && entry.name.startsWith('@')) {
      fs.mkdirSync(to)
      for (const child of fs.readdirSync(from, { withFileTypes: true })) link(join(from, child.name), join(to, child.name), child)
    } else link(from, to, entry)
  }
}

function* managedEntries(rows, parent = 'enabled') {
  const last = new Map(rows.flatMap((row, index) => row.id == null ? [] : [[String(row.id), index]]))
  for (const [index, row] of rows.entries()) {
    if (row.id != null && last.get(String(row.id)) !== index) continue
    const { disabled } = row
    const expression = typeof disabled === 'object' && disabled !== null && typeof disabled.__jsExpr === 'string'
    const state = parent === 'disabled' || (disabled && !expression) ? 'disabled'
      : expression || parent === 'conditional' ? 'conditional' : 'enabled'
    if (row.group === true || GROUPS.has(row.name)) {
      if (Array.isArray(row.config)) yield* managedEntries(row.config, state)
    } else if (PLUGINS.includes(row.name)) yield [row.name, state]
  }
}

export async function profileRequirements({ profileDir, profile, home, command, env }, expect) {
  if (!Object.hasOwn(expect, BOTS_PLUGIN)) throw new Error('Missing Bots version')
  const installAnchor = join(dirname(command[1]), '../package.json')
  const bootPath = createRequire(installAnchor).resolve('@deepseek-ai/dsh-app-boot')
  const appBoot = await import(pathToFileURL(bootPath).href)
  const scratch = fs.mkdtempSync(join(tmpdir(), 'automagik-profile-health-'))
  try {
    const copy = join(scratch, 'profiles', profile)
    fs.mkdirSync(copy, { recursive: true })
    fs.copyFileSync(join(profileDir, 'package.json'), join(copy, 'package.json'))
    for (const file of ['cordis.patch.yml', 'compatibility.json']) {
      const source = join(profileDir, file)
      if (fs.existsSync(source)) fs.copyFileSync(source, join(copy, file))
    }
    const manifest = appBoot.readProfileManifest('dsh', copy)
    const { dsh } = manifest
    const bundles = dsh?.profile?.bundles
    const record = value => value && typeof value === 'object' && !Array.isArray(value)
    if ((dsh !== undefined && !record(dsh)) || (dsh?.profile !== undefined && !record(dsh.profile))
      || (bundles !== undefined && (!Array.isArray(bundles) || bundles.some(name => typeof name !== 'string' || !name)))) {
      throw new Error('Invalid DSH profile manifest')
    }
    linkModules(profileDir, copy)
    const loaded = appBoot.loadProfile('dsh', profile, installAnchor, scratch)
    if (loaded.skippedBundles.some(bundle => PLUGINS.includes(bundle.packageName))) throw new Error('Skipped managed bundle')
    const context = {
      name: profile, dir: loaded.dir, patchPath: loaded.patchPath, installAnchor, cwd: process.cwd(), home,
      startedBundles: loaded.layers.map(layer => layer.packageName),
      overlays: overlayFiles(command.slice(2)).flatMap(file => appBoot.loadOverlayPatches('dsh', file)),
      telemetryDisabledEnv: env.DSH_TELEMETRY_DISABLED,
    }
    const rows = appBoot.composeEntries([appBoot.readProfilePatches('dsh', context, loaded)])
    const requirements = new Map()
    for (const [name, state] of managedEntries(rows)) {
      if (requirements.has(name) || (state !== 'disabled' && !Object.hasOwn(expect, name))) {
        throw new Error('Invalid managed profile entry')
      }
      requirements.set(name, state)
    }
    requirements.set(BOTS_PLUGIN, 'enabled')
    return requirements
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
