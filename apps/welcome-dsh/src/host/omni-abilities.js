// Enforce `teamOmniAbilities` (`OMNI_TOOLS`) for the Omni Bot (`bot?.kind === 'omni'`).
// `read` stays locked on; `computer` maps to `bots-dsh`'s shell + files switches;
// disabled Omni tool groups (`send`, `connect`, `api`, `canvases`) are hidden from the
// model on `agent/created` via `agent.ctx.tools.restrict({ deny })` and refused on
// `tools/execute` so a tool registered later or called directly still fails closed.
import { OMNI_TOOLS } from './bot-types.js'

const ENTRY = 'omni-ai'

/** Resolve partial/unset `teamOmniAbilities` using `OMNI_TOOLS` defaults (`read` always on). */
export function resolveOmniAbilities(raw) {
  let parsed = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = undefined
    }
  }
  const source = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  return Object.fromEntries(OMNI_TOOLS.map(group => [
    group.id,
    group.locked ? true : typeof source[group.id] === 'boolean' ? source[group.id] : group.on,
  ]))
}

/** Tool names disabled by `abilities` across the Omni-specific `OMNI_TOOLS` groups. */
export function deniedOmniToolsOf(abilities) {
  const resolved = resolveOmniAbilities(abilities)
  const denied = []
  for (const group of OMNI_TOOLS) {
    if (group.id === 'computer' || group.locked === true) continue
    if (resolved[group.id] === false) denied.push(...group.tools)
  }
  return denied
}

const same = (left, right) => left.length === right.length && left.every((name, index) => name === right[index])

export function createOmniAbilityGuard(ctx, { team }) {
  /** @type {Map<string, { agent: object, deny: string[], lift?: () => void }>} */
  const held = new Map()
  let disposed = false

  const ownAbilities = () => {
    try {
      const value = (ctx.settings.describe?.() ?? []).find(row => row.ns === ENTRY)?.value
      return resolveOmniAbilities(value?.teamOmniAbilities)
    } catch {
      return resolveOmniAbilities(undefined)
    }
  }

  async function botForSession(rt, sessionId, agent) {
    if (!rt || typeof sessionId !== 'string' || sessionId === '') return undefined
    await rt.load?.()
    if (typeof rt.botOfSession === 'function') {
      const bot = rt.botOfSession(sessionId, agent)
      if (bot !== undefined) return bot
    }
    const direct = rt.botOf?.(sessionId)
    if (direct !== undefined) return direct
    const owner = rt.selfOf?.(sessionId) ?? rt.state?.tasks?.[sessionId]?.from
    if (owner !== undefined) {
      const owned = rt.botOf?.(owner)
      if (owned !== undefined) return owned
    }
    return Object.values(rt.state?.bots ?? {}).find(bot => bot.sessionId === sessionId)
  }

  const applicableDeny = (agent, wanted) => {
    if (wanted.length === 0) return []
    try {
      if (typeof ctx.tools?.view === 'function') {
        const restrictable = ctx.tools.view(agent)?.restrictableNames
        if (restrictable !== undefined) {
          const served = new Set(restrictable)
          if (served.size > 0) return wanted.filter(name => served.has(name))
        }
      }
      if (typeof ctx.tools?.schemas === 'function') {
        const schemas = ctx.tools.schemas(agent)
        if (Array.isArray(schemas) && schemas.length > 0) {
          const served = new Set(schemas.map(schema => schema?.name))
          return wanted.filter(name => served.has(name))
        }
      }
    } catch { /* fall through to full deny list */ }
    return wanted
  }

  const release = (sessionId) => {
    const entry = held.get(sessionId)
    held.delete(sessionId)
    if (entry === undefined) return
    try {
      entry.lift?.()
    } catch (error) {
      ctx.logger?.warn?.('omni-ai: could not lift Omni tool restriction on %s: %s', sessionId, error?.message ?? error)
    }
  }

  async function apply(sessionId, agent) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '' || typeof agent?.ctx?.tools?.restrict !== 'function') return
    const bot = await botForSession(team(), sessionId, agent)
    if (disposed) return
    const wanted = bot?.kind === 'omni' ? deniedOmniToolsOf(ownAbilities()) : []
    const deny = applicableDeny(agent, wanted)
    const current = held.get(sessionId)
    if (current !== undefined && current.agent === agent && same(current.deny, deny)) return
    release(sessionId)
    if (deny.length === 0) return
    const lift = agent.ctx.tools.restrict({ deny })
    held.set(sessionId, { agent, deny, lift })
  }

  async function refresh() {
    const sessions = new Map([...held.entries()].map(([id, entry]) => [id, entry.agent]))
    const rt = team()
    if (rt !== undefined) {
      await rt.load?.()
      for (const bot of Object.values(rt.state?.bots ?? {})) {
        if (bot?.kind !== 'omni') continue
        const botSessions = new Set([...(rt.sessionsOfBot?.(bot.id) ?? []), bot.id])
        for (const sessionId of botSessions) {
          if (sessions.has(sessionId) || typeof rt.resolveAgent !== 'function') continue
          try {
            const resolved = await rt.resolveAgent(sessionId)
            const agent = resolved?.agent ?? resolved
            if (agent !== undefined) sessions.set(sessionId, agent)
          } catch { /* session has no active agent yet */ }
        }
      }
    }
    for (const [sessionId, agent] of sessions) {
      await apply(sessionId, agent).catch(error => ctx.logger?.warn?.('omni-ai: Omni tool restriction refresh failed on %s: %s', sessionId, error?.message ?? error))
    }
  }

  function install() {
    ctx.on?.('agent/created', ({ agent } = {}) => {
      const sessionId = agent?.session?.id ?? agent?.id
      return apply(sessionId, agent).catch(error => ctx.logger?.warn?.('omni-ai: Omni tool restriction failed on %s: %s', sessionId, error?.message ?? error))
    })

    ctx.on?.('tools/execute', async (exec, next) => {
      const name = typeof exec?.name === 'string' ? exec.name : ''
      if (name === '' || exec?.agent === undefined) return next()
      const denied = deniedOmniToolsOf(ownAbilities())
      if (denied.includes(name)) {
        const sessionId = exec.agent.session?.id ?? exec.agent.id
        const bot = await botForSession(team(), sessionId, exec.agent)
        if (bot?.kind === 'omni') {
          throw Object.assign(new Error(`Omni is not allowed to use ${name}. Turn that ability on in Settings if you want it to.`), { code: 'omni-ai/refused' })
        }
      }
      return next()
    })

    ctx.effect?.(() => () => {
      disposed = true
      for (const sessionId of held.keys()) release(sessionId)
    }, 'omni-ai: Omni abilities')
  }

  return { install, refresh }
}
