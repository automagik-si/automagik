import { realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { currentDsh } from './dsh-update.js'
import { imageStatus } from './image-status.js'
import { multiuserMode } from './multiuser.js'
import { supervisorOf } from './self-update.js'
import { readJson } from './supervisor/store.js'

const SECRET = /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/
const TOKEN = /^[\w.+-]{1,128}$/
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i
const safe = (value, pattern, max = 128) => typeof value === 'string' && value.length <= max && pattern.test(value) && !SECRET.test(value)
  ? value : null

function activePlugins(ctx) {
  const profileDir = ctx.get?.('profileContext')?.dir
  if (typeof profileDir !== 'string') return []
  let modules
  try { modules = realpathSync(join(profileDir, 'node_modules')) } catch { return [] }
  const names = new Set()
  // Same loader entries and active fiber state as pluginHealth in self-update.js.
  for (const entry of ctx.get?.('loader')?.entries?.() ?? []) {
    const name = entry.options?.name
    if (entry.disabled !== true && entry.fiber?.state === 2 && safe(name, PACKAGE, 214)) names.add(name)
  }
  const plugins = []
  for (const name of [...names].sort()) {
    try {
      const directory = realpathSync(join(modules, name))
      const part = relative(modules, directory)
      if (!part || isAbsolute(part) || part === '..' || part.startsWith(`..${sep}`)) continue
      const manifest = readJson(() => realpathSync(join(modules, name)), directory, 'package.json')
      const version = safe(manifest?.version, SEMVER, 64)
      if (manifest?.name === name && version) plugins.push({ name, version })
      if (plugins.length === 64) break
    } catch { /* A plugin without a readable manifest has no version row. */ }
  }
  return plugins
}

export async function appVersions(rt, { fresh = false, env = process.env, fetch = globalThis.fetch } = {}) {
  let build
  try { build = JSON.parse(env.AUTOMAGIK_IMAGE_BUILD ?? '') } catch {}
  const app = safe(build?.automagik, TOKEN)
  const revision = safe(build?.revision, TOKEN)
  const [dsh, image] = await Promise.all([
    currentDsh(rt.ctx),
    app && revision ? imageStatus({ running: { automagik: app, revision }, fresh, fetch }) : null,
  ])
  return {
    version: 1, app, revision, dsh: safe(dsh, TOKEN) ?? safe(build?.dsh, TOKEN),
    am: safe(build?.am, TOKEN), herdrCore: safe(build?.herdrCore, TOKEN),
    mode: multiuserMode(env) ? 'multiuser' : 'single', plugins: activePlugins(rt.ctx), image,
    update: { supervised: supervisorOf(env) !== null, off: rt.config.selfUpdate === false,
      ...(rt.selfUpdateAutoState?.() ?? { auto: true, skip: null }) },
  }
}
