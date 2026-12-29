// What other Omni plugins add to the team while it runs. The Omni channels and canvas
// plugins (@automagik/omni-channels-dsh, @automagik/omni-canvas-dsh) inject the runtime as
// the `omniTeam` service and add, through `rt.hooks` (apart from `rt.live`, the turns
// that run now, and the team view of channel.js):
//
//   endpoint(name, fn, { read })   one POST /api/omni-ui endpoint; `read` lets a host that
//                                  only reads the team (store.js) answer it too
//   around(name, fn)               wrap a plugin endpoint with fn(body, signal, next)
//                                  next(nextBody = body) serves it once during that call
//   view(fn)                       fields merged into the team view (revisioned)
//   sessionOwner(fn)               the team Bot and label of an external run Session, and
//                                  optionally `instructions`: the whole text an ACP agent is
//                                  given there as that Bot (prompt.js)
//   live(fn)                       fields merged into every state answer (no revision)
//   mainRules(fn, { order })       a part of the Main Bot's rules, text or nothing, inside
//                                  the bot-identity section (prompt.js)
//   rules(scope, fn, { order })   a rule for a Bot with the given position and/or role;
//                                  fn(botId, sessionId) returns text or nothing
//   botModels(kind, source)        the model menu of the Bots of one kind, owned by the
//                                  plugin that hosts them (host-models.js has the shape)
//   groupCards(fn)                 decide whether ask_user / show_view cards are allowed
//                                  in a channel-originated group turn; fn({ kind, sessionId,
//                                  roomId, botId, roomSessionId }) returns true, { allowed,
//                                  origin? }, or false (fail-closed)
//   memory(provider)               register the singleton external memory provider (RFC 0054)
//   genui.publish(batchId, row)    one row of a live kit card, merged into the slice every
//                                  state answer carries (genui.js has the shape and the cap)
//   media.register(name, fn)       bytes a kit card shows, served by the kit's media route
//
// Each returns its disposer, so a plugin that stops takes what it added with it. Hooks
// are read at run time, never during install.
//
// The team's own window-only endpoints (the seat chat's reads, the Code tree, automations)
// register through `windowEndpoint`, which is not on `rt`: only those get the route's proof of
// the desktop window (desktop-window.js). An endpoint added through `rt.hooks` never does.
import { isPromise } from 'node:util/types'
import { TEAM_TOOLS } from './constants.js'
import { OMNI_KIND } from './roster.js'
import { BUILTIN_ROLES, genieDetached, isRoleId, isRoleVersion } from '../shared/roles.js'

const registrars = new WeakMap()
const windowEntries = new WeakSet()
const legacyMainOrOmni = Symbol('legacy Main or Omni')
export const isWindowEndpoint = entry => typeof entry === 'object' && entry !== null && windowEntries.has(entry)
export function windowEndpoint(rt, name, fn, { read = false } = {}) {
  const register = registrars.get(rt)
  // A test's stand-in runtime has no table of its own; its entries get no proof from the route.
  return register ? register(name, fn, read, true) : rt.hooks.endpoint(name, fn, { read })
}

export function install(rt) {
  const endpoints = new Map()
  const around = new Map()
  const views = []
  const lives = []
  const sessionOwners = []
  let sessionOwnersRevision = 0
  const senders = []
  const taintHooks = []
  const rules = []
  const groupCardRules = []
  const botModels = new Map()
  let activeMemoryProvider
  const memoryListeners = []
  const MEMORY_PROVIDER_METHODS = [
    'promptSection', 'onTurnEnd', 'reviews', 'reviewStatus',
    'remember', 'forget', 'recall',
    'renew', 'archiveBot', 'archiveGroup', 'liftHolds', 'tidyNow', 'tidyStatus',
    'endpoint', 'edit', 'add', 'news',
  ]
  const notifyMemoryListeners = () => {
    for (const listener of memoryListeners.slice()) {
      try { listener(activeMemoryProvider) } catch (error) { rt.warn?.('ds-bot: memory provider listener failed: %s', error?.message ?? error) }
    }
  }
  const assertFn = (fn, label) => {
    if (typeof fn !== 'function') throw new Error(`ds-bot: ${label} needs a function`)
  }
  const assertName = (name, label) => {
    if (typeof name !== 'string' || name.trim() === '' || name === '__proto__') {
      throw new Error(`ds-bot: ${label} needs a valid name`)
    }
  }
  const sanitizeOrigin = (value, depth = 0, seen = new WeakSet()) => {
    if (value === undefined || value === null) return undefined
    if (typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value !== 'object' || depth >= 6) return undefined
    if (seen.has(value)) return undefined
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        const list = []
        for (const item of value) {
          const clean = item === null ? null : sanitizeOrigin(item, depth + 1, seen)
          if (clean !== undefined) list.push(clean)
        }
        return list
      }
      const out = {}
      for (const [key, entry] of Object.entries(value)) {
        if (key === '__proto__' || key === 'toJSON' || typeof entry === 'function' || entry === undefined) continue
        const clean = entry === null ? null : sanitizeOrigin(entry, depth + 1, seen)
        if (clean !== undefined) Object.defineProperty(out, key, { value: clean, enumerable: true, writable: true, configurable: true })
      }
      return out
    } finally {
      seen.delete(value)
    }
  }
  const add = (list, item) => {
    list.push(item)
    return () => {
      const at = list.indexOf(item)
      if (at !== -1) list.splice(at, 1)
    }
  }
  const addRule = (scope, fn, order) => {
    assertFn(fn, 'rule')
    if (!Number.isFinite(order)) throw new Error('ds-bot: rule order must be finite')
    const dispose = add(rules, { scope, fn, order })
    rules.sort((a, b) => a.order - b.order)
    return dispose
  }
  const collectRules = (matches, botId, sessionId) => rules.filter(matches).map(({ scope, fn }) => {
    try {
      if (scope === legacyMainOrOmni) return fn(botId)
      return fn(botId, sessionId, { teams: Object.values(rt.state?.teams ?? {}) })
    } catch (error) {
      rt.warn?.(scope === legacyMainOrOmni ? 'ds-bot: a Main Bot rule failed: %s' : 'ds-bot: a Bot rule failed: %s', error?.message ?? error)
      return ''
    }
  }).filter(text => typeof text === 'string' && text !== '')
  // Views and lives merge in the order they were added; a hook that fails leaves its
  // fields out rather than the whole answer.
  const merged = list => {
    const out = {}
    for (const fn of list) {
      try {
        const part = fn()
        if (!part || typeof part !== 'object' || Array.isArray(part)) continue
        for (const [key, value] of Object.entries(part)) {
          if (key === '__proto__' || key === 'toJSON' || typeof value === 'function') continue
          Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true })
        }
      } catch (error) {
        rt.warn?.('ds-bot: a team view hook failed: %s', error?.message ?? error)
      }
    }
    return out
  }
  const readSessionOwners = sessionId => {
    const revision = sessionOwnersRevision
    const owners = []
    for (const fn of sessionOwners.slice()) {
      try {
        const owner = fn(sessionId)
        if (owner === undefined) continue
        if (isPromise(owner)) {
          void owner.catch(() => {})
          return undefined
        }
        if (owner === null || typeof owner !== 'object' || Array.isArray(owner)) return undefined
        const { botId, label } = owner
        if (typeof botId !== 'string' || (label !== undefined && typeof label !== 'string')) return undefined
        owners.push({ hook: fn, declaration: owner, botId, label })
      } catch { return undefined }
    }
    return sessionOwnersRevision === revision ? owners : undefined
  }

  // Frozen, so the entry another plugin gets from `endpointOf` cannot be given a new function.
  const register = (name, fn, read, window) => {
    assertName(name, 'endpoint')
    assertFn(fn, `endpoint ${name}`)
    if (endpoints.has(name)) throw new Error(`ds-bot: endpoint ${name} is already served`)
    const entry = Object.freeze({ fn, read: read === true })
    if (window) windowEntries.add(entry)
    endpoints.set(name, entry)
    return () => { if (endpoints.get(name) === entry) endpoints.delete(name) }
  }
  registrars.set(rt, register)
  const roles = new Map()
  const toolOwners = new Map()
  const changedRoles = () => {
    rt.roleRuntime?.reconcile()
    rt.syncScopedTools?.()
    rt.reapplyToolMasks?.()
  }
  rt.roleRegistry = {
    of: id => roles.get(id),
    all: () => [...roles.values()].sort((a, b) => a.order - b.order),
    toolsWithheldFrom(bot) {
      const withheld = new Set(genieDetached(bot, rt.state.prefs) ? BUILTIN_ROLES.genie.tools : [])
      const held = bot ? rt.roleRuntime?.heldsOf(bot.id) ?? [] : []
      for (const [tool, owners] of toolOwners) {
        const registry = held.some(entry => entry.pin.source === 'registry' && owners.has(entry.pin.id)
          && entry.record.tools.includes(tool))
        const catalog = held.some(entry => entry.pin.source === undefined
          && entry.runtime?.tools.some(candidate => candidate.definition.name === tool))
        const genie = owners.has('genie') && BUILTIN_ROLES.genie.tools.includes(tool)
          && bot?.kind === 'genie' && !genieDetached(bot, roles.has('genie') ? undefined : rt.state.prefs)
        if (registry || catalog || genie) withheld.delete(tool)
        else withheld.add(tool)
      }
      return [...withheld]
    },
  }
  rt.hooks = {
    role(def) {
      const strings = list => Array.isArray(list) && list.every(item => typeof item === 'string' && item.length)
        && new Set(list).size === list.length
      const { id, name, version = '1.0.0', tools = [], capabilities = [], prompt, attachable = true, order = 0 } = def ?? {}
      if (!isRoleId(id) || typeof name !== 'string' || !name.trim() || !isRoleVersion(version)
        || !strings(tools) || !strings(capabilities) || (prompt !== undefined && !['string', 'function'].includes(typeof prompt))
        || !['boolean', 'function'].includes(typeof attachable) || !Number.isFinite(order) || roles.has(id)) throw new Error('Invalid or duplicate Bot role provider')
      const reserved = tools.find(tool => TEAM_TOOLS.includes(tool)
        || Object.values(BUILTIN_ROLES).some(owner => owner.id !== id && owner.tools.includes(tool)))
      if (reserved) throw new Error(`Bot role tool ${reserved} is reserved.`)
      const role = Object.freeze({ id, name, version, tools: Object.freeze([...tools]),
        capabilities: Object.freeze([...capabilities]), prompt, attachable, order })
      roles.set(id, role)
      for (const tool of tools) {
        if (!toolOwners.has(tool)) toolOwners.set(tool, new Set())
        toolOwners.get(tool).add(id)
      }
      changedRoles()
      return () => {
        if (roles.get(id) !== role) return
        roles.delete(id)
        changedRoles()
      }
    },
    endpoint: (name, fn, { read = false } = {}) => register(name, fn, read, false),
    around(name, fn) {
      assertName(name, 'around')
      assertFn(fn, `around ${name}`)
      if (around.has(name)) throw new Error(`ds-bot: endpoint ${name} is already wrapped`)
      const entry = { fn }
      around.set(name, entry)
      return () => { if (around.get(name) === entry) around.delete(name) }
    },
    view: fn => { assertFn(fn, 'view hook'); return add(views, fn) },
    sessionOwner: fn => {
      assertFn(fn, 'sessionOwner hook')
      const dispose = add(sessionOwners, fn)
      sessionOwnersRevision += 1
      return () => { dispose(); sessionOwnersRevision += 1 }
    },
    live: fn => { assertFn(fn, 'live hook'); return add(lives, fn) },
    mainRules: (fn, { order = 0 } = {}) => addRule(legacyMainOrOmni, fn, order),
    // Selectors accept { position: 'chief' } and { role }; an empty selector matches every live Bot.
    rules(scope, fn, { order = 0 } = {}) {
      if (!scope || typeof scope !== 'object' || Array.isArray(scope)
        || Object.keys(scope).some(key => key !== 'position' && key !== 'role')) throw new Error('ds-bot: unknown rule selector')
      const { position, role } = scope
      if (position !== undefined && position !== 'chief') throw new Error(`ds-bot: unknown rule position ${position}`)
      if (role !== undefined && (typeof role !== 'string' || role === '')) throw new Error('ds-bot: a rule role needs an id')
      return addRule({ position, role }, fn, order)
    },
    botModels(kind, source) {
      if (typeof kind !== 'string' || kind === '') throw new Error('ds-bot: a model menu needs a Bot kind')
      if (botModels.has(kind)) throw new Error(`ds-bot: the model menu of ${kind} Bots is already served`)
      if (typeof source?.snapshot !== 'function' || typeof source.pick !== 'function') throw new Error('ds-bot: a model menu needs snapshot() and pick()')
      botModels.set(kind, source)
      return () => { if (botModels.get(kind) === source) botModels.delete(kind) }
    },
    groupCards(fn) {
      assertFn(fn, 'groupCards hook')
      return add(groupCardRules, fn)
    },
    memory(provider) {
      if (activeMemoryProvider !== undefined) throw new Error('ds-bot: a memory provider is already registered')
      if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) {
        throw new Error('ds-bot: a memory provider needs an object')
      }
      for (const method of MEMORY_PROVIDER_METHODS) assertFn(provider[method], `memory provider ${method}`)
      if (provider.preStep !== undefined) assertFn(provider.preStep, 'memory provider preStep')
      if (provider.enabled !== undefined && typeof provider.enabled !== 'boolean') {
        throw new Error('ds-bot: memory provider enabled must be a boolean')
      }
      if (typeof provider.pocketMemory !== 'object' || provider.pocketMemory === null || Array.isArray(provider.pocketMemory)) {
        throw new Error('ds-bot: memory provider needs pocketMemory')
      }
      for (const method of ['read', 'edit', 'add']) assertFn(provider.pocketMemory[method], `memory provider pocketMemory.${method}`)
      activeMemoryProvider = provider
      notifyMemoryListeners()
      return () => {
        if (activeMemoryProvider !== provider) return
        activeMemoryProvider = undefined
        notifyMemoryListeners()
      }
    },
  }

  // rt.stepHooks.sendsOutside(fn) classifies steps that send to people outside the team (an Omni
  // channel send). The classifier receives { tool, args, sessionId }. The Session id is a string,
  // or undefined when the caller has no Session, so a plugin can keep its rules for its own Sessions.
  // Auto never allows such a step by itself and every asking level asks the person (RFC 0031,
  // #1092). A hook that throws counts as true. The Bot team names no sender of its own.
  // rt.stepHooks.taintsTurn(fn) classifies steps that ingest untrusted outside content or otherwise
  // taint the Session turn (RFC 0054). A hook that throws fails closed and counts as true.
  rt.stepHooks = {
    sendsOutside: fn => { assertFn(fn, 'sendsOutside hook'); return add(senders, fn) },
    taintsTurn: fn => { assertFn(fn, 'taintsTurn hook'); return add(taintHooks, fn) },
  }
  rt.sendsOutside = (step, sessionId) => senders.some(fn => {
    try { return fn({ tool: step.tool, args: step.args, sessionId }) === true } catch { return true }
  })
  rt.taintsTurn = (step, sessionId) => taintHooks.some(fn => {
    try { return fn({ tool: step.tool, args: step.args, sessionId }) === true } catch { return true }
  })

  // What channel.js and prompt.js read.
  rt.extended = {
    endpointOf: name => (endpoints.has(name) ? endpoints.get(name) : undefined),
    aroundOf: name => around.get(name)?.fn,
    endpointNames: () => [...endpoints.keys()],
    sessionOwner(sessionId) {
      for (const fn of sessionOwners) {
        try {
          const owner = fn(sessionId)
          if (owner && rt.botOf?.(owner.botId) !== undefined) return { botId: owner.botId, label: String(owner.label ?? '').trim().slice(0, 80) }
        } catch (error) {
          rt.warn?.('ds-bot: a Session owner hook failed: %s', error?.message ?? error)
        }
      }
      return undefined
    },
    // A drop can certify exclusivity only when the registered hooks read cleanly.
    sessionOwnerRead(sessionId) {
      const owners = readSessionOwners(sessionId)
      return owners === undefined ? 'unreadable' : owners.length === 0 ? 'free' : 'owned'
    },
    // The execution boundary needs a stable identity or a verified absence.
    sessionBotOwner(sessionId) {
      if (sessionOwners.length === 0) return null
      const owners = readSessionOwners(sessionId)
      if (owners === undefined) return undefined
      const again = readSessionOwners(sessionId)
      if (again?.length !== owners.length
        || owners.some(({ botId, label }, i) => again[i].botId !== botId || again[i].label !== label)
        || rt.teamCurrent?.() !== true) return undefined
      if (owners.length === 0) return null
      const { botId } = owners[0]
      if (owners.some(owner => owner.botId !== botId)) return undefined
      return rt.botOf?.(botId) === undefined ? undefined : botId
    },
    // What an ACP agent is told in an external run Session, as { botId, instructions }. The text
    // is read once, from the declarations checked here, and is sent only if the hooks, the Bot and
    // label they name, the Bot's record, name and role, and the team are still the same after it.
    // An owner that cannot be read, two texts, or a text that is not one sends nothing. The text
    // and a hook's error are never logged.
    sessionInstructions(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      const revision = sessionOwnersRevision
      const owners = readSessionOwners(sessionId)
      if (owners === undefined || owners.length === 0) return undefined
      const { botId } = owners[0]
      const bot = rt.botOf?.(botId)
      if (bot === undefined || owners.some(owner => owner.botId !== botId)) return undefined
      // The team edits a Bot in place, so its record alone does not show a new name or role.
      const { name, role } = bot
      const unchanged = () => {
        const again = readSessionOwners(sessionId)
        return again?.length === owners.length
          && owners.every(({ hook, label }, i) => again[i].hook === hook && again[i].botId === botId && again[i].label === label)
          && rt.teamCurrent?.() === true && rt.botOf(botId) === bot && bot.name === name && bot.role === role
          && sessionOwnersRevision === revision
      }
      if (!unchanged()) return undefined
      const found = []
      try {
        for (const { declaration } of owners) {
          const { instructions } = declaration
          if (instructions === undefined) continue
          if (isPromise(instructions)) void instructions.catch(() => {})
          if (typeof instructions !== 'string' || instructions.trim() === '') return undefined
          found.push(instructions)
        }
      } catch {
        rt.warn?.('ds-bot: the instructions of an external Session could not be read')
        return undefined
      }
      return found.length === 1 && unchanged() ? { botId, instructions: found[0] } : undefined
    },
    view: () => merged(views),
    live: () => merged(lives),
    // The plugin that owns the model menu of a Bot kind, if one does.
    botModelsOf: kind => (typeof kind === 'string' ? botModels.get(kind) : undefined),
    // Fail-closed: group ask_user / show_view cards are permitted only when a registered
    // channel adapter hook explicitly returns true or { allowed: true, origin? }.
    groupCardsFor(context) {
      if (!context || typeof context !== 'object' || Array.isArray(context)) return { allowed: false }
      const snapshot = Object.freeze({ ...context })
      for (const fn of groupCardRules.slice()) {
        try {
          const result = fn(snapshot)
          if (isPromise(result)) {
            void result.catch(() => {})
            continue
          }
          if (result === true) return { allowed: true }
          if (result !== null && typeof result === 'object' && !Array.isArray(result) && result.allowed === true) {
            const origin = sanitizeOrigin(result.origin)
            return origin === undefined ? { allowed: true } : { allowed: true, origin }
          }
        } catch (error) {
          rt.warn?.('ds-bot: a groupCards hook failed: %s', error?.message ?? error)
        }
      }
      return { allowed: false }
    },
    groupCardsAllowed(context) {
      return rt.extended.groupCardsFor(context).allowed === true
    },
    memoryProvider: () => activeMemoryProvider,
    onMemoryProviderChange(fn) {
      assertFn(fn, 'memory provider listener')
      return add(memoryListeners, fn)
    },
    // Legacy mainRules stays on its Group 3A selector until the host certifies the Omni provider path.
    rules: self => collectRules(({ scope }) => scope === legacyMainOrOmni, self),
    rulesFor(botId, sessionId) {
      const bot = rt.botOf?.(botId)
      if (!bot) return []
      const omniOp = rt.state?.omniOperator?.botId
      const omniCertified = omniOp !== undefined && rt.omniRolePolicyReady?.(omniOp) === true
      return collectRules(({ scope }) => {
        if (scope === legacyMainOrOmni) {
          if (omniCertified) return rt.hasRole?.(botId, 'omni') === true
          return rt.isMain?.(botId) === true || bot.kind === OMNI_KIND
        }
        // The position and role readers can arrive after the hook registration.
        return (scope.position === undefined || rt.isChief?.(botId) === true)
          && (scope.role === undefined || rt.hasRole?.(botId, scope.role) === true)
      }, botId, sessionId)
    },
  }
}
