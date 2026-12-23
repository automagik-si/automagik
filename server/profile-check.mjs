// What this image's DSH will not load from a profile. DSH's own loader reads a scratch copy, so
// the answer follows DSH's rules without starting it or running a plugin.
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { openComposition } from './profile-multiuser.mjs'

const PRESET = '@deepseek-ai/dsh-agent-preset', PRESETS = `${PRESET}-registry`
const PACKAGE = /^(?:@[\w.-]+\/[\w.-]+|[\w-][\w.-]*)(?=\/|$)/
// The conditions DSH's stock rows use, read for a profile on Linux without evaluating them.
const STOCK_CONDITIONS = new Map([
  ["process.platform === 'win32'", false],
  ["process.platform !== 'win32'", true],
  ["!ctx.get('profileContext')", false],
])

const packageOf = name => typeof name === 'string' ? PACKAGE.exec(name)?.[0] : undefined

/** DSH's loader refuses the whole profile: DSH would not start on it. */
export class ProfileUnloadable extends Error {}

/** Whether a row is certain to be on. A condition not known here is not, so nothing is claimed about it. */
function isOn({ disabled }) {
  const expression = disabled?.__jsExpr
  return expression === undefined ? !disabled : STOCK_CONDITIONS.get(expression) === false
}

/** The rows certain to load, groups flattened. Of two siblings with one id, the last is the one DSH keeps. */
function* rowsOn(rows) {
  const last = new Map(rows.map((row, index) => [row?.id ?? index, index]))
  for (const [index, row] of rows.entries()) {
    if (!row || last.get(row.id ?? index) !== index || !isOn(row)) continue
    if (row.group || /^(?:cordis:group|@deepseek-ai\/cordis-plugin-group)$/.test(row.name)) {
      if (Array.isArray(row.config)) yield* rowsOn(row.config)
    } else yield row
  }
}

export async function checkProfile({ appBoot, installAnchor, profile, dshHome, cwd, env }) {
  const composition = openComposition(appBoot, { profile, dshHome, cwd, installAnchor, env })
  try {
    let read
    try { read = composition.load() }
    catch (error) {
      // A function DSH no longer has, or a disk fault, says nothing about the profile.
      if (error instanceof TypeError || error?.syscall) throw error
      throw new ProfileUnloadable('DSH cannot read this profile', { cause: error })
    }
    const { loaded, rows } = read
    const { entries, bundlePlugins } = await appBoot.createRuntimeResolution({ installAnchor, profile: loaded, home: dshHome })
    const nearest = (anchor, name) => createRequire(join(anchor, 'package.json')).resolve.paths(name)
      .map(path => join(path, name)).find(dir => existsSync(join(dir, 'package.json')))
    const bound = new Map(bundlePlugins.map(({ name, bundleDir }) => [name, bundleDir]))
    const supplied = new Map(entries.map(({ name, packageDir }) => [name, packageDir]))
    const packageDir = name => (bound.has(name) && nearest(bound.get(name), name)) || supplied.get(name) || nearest(loaded.dir, name)
    const { exemptions } = appBoot.readProfileCompatibility(loaded.dir)

    const skipped = new Map()
    const skip = (name, reason, version = null, requires) =>
      skipped.set(name, { name, version, reason, ...(requires === undefined ? {} : { requires }) })
    /** Note a package DSH refuses to load on this version. False when it is not installed at all. */
    const judge = (name, otherwise) => {
      const dir = packageDir(name)
      if (!dir) return false
      let manifest
      try {
        manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        const issue = appBoot.evaluatePluginCompatibility(manifest, exemptions)
        if (issue && !issue.exempted) skip(name, 'dsh-version', issue.version, Object.values(issue.requirements)[0])
        else if (otherwise) skip(name, otherwise, manifest.version)
      } catch { skip(name, 'unreadable', manifest?.version) }
      return true
    }

    for (const { packageName } of loaded.skippedBundles) {
      if (!judge(packageName, 'not-loadable')) skip(packageName, 'not-installed')
    }
    const brokenPresets = [], brokenIds = new Set()
    let defaultId
    for (const row of rowsOn(rows)) {
      const name = packageOf(row.name)
      if (name && !judge(name)) skip(name, 'not-installed')
      if (row.name === PRESETS) defaultId = row.config?.selectedDefault ?? row.config?.default
      if (row.name !== PRESET || !Array.isArray(row.config?.plugins)) continue
      // One tool that never starts makes DSH reject the whole preset, and the chats on it. Other presets start.
      const tools = [...rowsOn(row.config.plugins)].map(tool => packageOf(tool.name)).filter(tool => tool && !judge(tool))
      if (!tools.length) continue
      brokenPresets.push({ preset: row.id, tools: [...new Set(tools)] })
      brokenIds.add(row.config.id)
    }
    return { dsh: appBoot.getDshRuntimeVersion(), skippedPlugins: [...skipped.values()], brokenPresets,
      defaultPresetBroken: typeof defaultId === 'string' ? brokenIds.has(defaultId) : null }
  } finally { composition.close() }
}
