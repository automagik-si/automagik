// Scheduled tasks. DSH's schedule service stores each task with the Session it belongs
// to and, when it is due, sends its prompt to that Session as a new message. This
// module lists the team's tasks for Settings, creates and removes them there, and moves
// a Bot's tasks along when its chat goes on in a fresh part, so the Bot keeps seeing
// them. A group chat's task lives on the group's own Session, so the reminder reaches
// the group like a message from the user (see reminderText). DSH 0.2.0 mounts the service only with its Automation tasks bundle on, so
// the service is optional and every endpoint reports whether it is there.

import { createHash, randomUUID } from 'node:crypto'
import { POLICY_UNAVAILABLE_TEXT, SCHEDULE_TARGET_REFUSAL } from '../shared/tool-policy-copy.js'
import { SIGN_IN_TEXT_MAX } from '../shared/cli-login.js'
import { CODE_REFUSED } from './cli-login.js'
import { hasWriteApi } from './pocket-chat.js'
import { MAX_SCHEDULE_LINE, SCHEDULE_ID, ScheduleAdmissionRefusal, refusedWrite, scheduleReplyCheck } from './pocket-socket.js'
import { refusal } from './refusal.js'
import { sessionOwnerClaims } from './tool-deny.js'

const MAX_TITLE = 120
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
// The targets whose delivery opens a Session of its own: no subagent lineage, no task
// record, so no Bot's tool restriction can bind it (#584, L5). Their first delivery
// lowers the fresh Session to the arming Bot's level, including its Session lineage.
// Anonymous `new` deliveries can only be narrowed when every candidate task has a Bot:
// DSH hides their reserved Session ids, so a person's own task must keep its level.
const NEW_TARGETS = new Set(['new', 'new_once'])
// How often a pause the schedule store refused is retried while it stays refused.
const PAUSE_RETRY_MS = 15_000
// DSH drives deliveries through the schedule service's private `runtime.requestDrive`;
// a host without it leaves a refused delivery waiting for DSH's own next tick. Say so
// once per process, so a DSH bump that drops the hook is not a silent wedge.
let warnedNoDrive = false

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

// What a group sees of a due reminder: DSH frames it for one Session's model
// ("[SCHEDULE REMINDER]" with JSON fields); the group gets each prompt as one line.
export function reminderText(text) {
  const prompts = []
  const one = /^reminder_prompt_json: (.*)$/m.exec(text)
  const batch = /^reminders_json: (.*)$/m.exec(text)
  try {
    if (one) prompts.push(JSON.parse(one[1]))
    if (batch) for (const entry of JSON.parse(batch[1])) prompts.push(entry.reminder_prompt)
  } catch {
    // A framing this module cannot read goes to the group as it came.
    return text
  }
  const lines = prompts.filter(prompt => typeof prompt === 'string' && prompt.trim() !== '')
  return lines.length === 0 ? text : lines.map(prompt => `[Scheduled task] ${prompt}`).join('\n')
}

// The Session a task delivers to; a `new` target has none until it creates one.
const targetSessionOf = entry => (entry.target?.kind === 'new' ? undefined : entry.target?.sessionId)
// DSH 0.2.2 keeps tasks Host-wide, each with a delivery target, and changes them through
// edit(); DSH 0.2.1 keeps them by Session. Both are served.
const hostWide = service => typeof service?.edit === 'function'
// The existing Session a task delivers to; a task that opens new Sessions has none.
const sessionOf = entry => entry.target === undefined ? entry.sessionId : entry.target.kind === 'session' ? entry.target.sessionId : undefined
const OWN_TASK_TOOLS = ['schedule_edit', 'schedule_view']
// DSH 0.2.2's list page: 100 by default, at most 500.
const LIST_PAGE = 100
const LIST_READ_LIMIT = 500
const OTHER_TASK_REFUSAL = 'This task belongs to another chat. A Bot reads and changes only the tasks of its own chat.'
const sameOwner = (a, b) => a !== undefined && b !== undefined && a.botId === b.botId && a.roomId === b.roomId

const stateOf = (entry, now) => entry.status === 'active' ? (now >= Date.parse(entry.scheduledAt) ? 'overdue' : 'scheduled')
  : entry.status === 'paused' ? 'paused' : 'finished'
const shortHash = text => createHash('sha256').update(text).digest('hex').slice(0, 16)
const wireIdOf = id => SCHEDULE_ID.test(id) ? id : `x${shortHash(id)}`
const timingFields = new Map([
  ['after', ['afterSeconds']], ['every', ['everySeconds']], ['daily', ['time', 'timeZone']],
  ['weekly', ['time', 'timeZone', 'weekdays']], ['cron', ['expression', 'timeZone']], ['rrule', ['rrule']],
])
const MAX_RULE_BYTES = 1024
let pocketWritesWithdrawn = false

async function probePocketWrites(attachment, warn) {
  const probe = new Error('schedule write probe')
  try {
    await attachment.service.edit({ id: `schedule-probe-${randomUUID()}`, action: 'update', patch: { title: 'x' }, expectedUpdatedAt: null }, undefined, AbortSignal.abort(probe))
  } catch (error) {
    if (error === probe) { attachment.writable = true; return }
  }
  warn('pocket schedules: write checks unavailable')
}

function pocketTask(entry, now) {
  const timing = { kind: entry.kind, at: entry.scheduledAt }
  for (const field of timingFields.get(entry.kind) ?? []) {
    const value = entry[field]
    if ((field === 'rrule' || field === 'expression') && typeof value === 'string' && Buffer.byteLength(value) > MAX_RULE_BYTES) {
      timing[field] = null
      timing.ruleTooLong = true
    } else if (value !== undefined) {
      timing[field] = value
    }
  }
  return {
    id: wireIdOf(entry.id), rev: shortHash(JSON.stringify([entry.id, entry.updatedAt ?? null, entry.title, entry.status, timing])),
    title: entry.title, state: stateOf(entry, now), timing,
  }
}

function pocketScheduleList(botId, entries, selected, includeTask, overhead, owns, checkService) {
  const now = Date.now()
  const tasks = []
  const targets = []
  const result = { ok: true, state: 'read', schedules: { terminal: `dsh:${botId}`, tasks, truncated: false } }
  if (includeTask) result.task = selected === undefined ? null : pocketTask(selected, now)
  const selectedTarget = selected?.target.sessionId
  // Reserve the selected task before filling the list.
  let bytes = overhead + Buffer.byteLength(JSON.stringify(result))
  for (const entry of entries) {
    if (tasks.length === LIST_READ_LIMIT) break
    const task = entry === selected ? result.task : pocketTask(entry, now)
    bytes += Buffer.byteLength(JSON.stringify(task)) + (tasks.length === 0 ? 0 : 1)
    if (bytes > MAX_SCHEDULE_LINE) break
    tasks.push(task)
    targets.push(entry.target.sessionId)
  }
  result.schedules.truncated = tasks.length < entries.length
  result[scheduleReplyCheck] = (reply) => {
    if (!checkService()) return refusedWrite('unavailable')
    if (selectedTarget !== undefined && !owns(selectedTarget)) return refusedWrite('gone')
    reply.schedules.tasks = tasks.filter((_, at) => owns(targets[at]))
    return reply
  }
  return result
}

function pocketSchedulesOf(rt, ownerOf, attached) {
  const available = () => hostWide(attached()?.service)
  const writable = () => available() && attached().writable && !pocketWritesWithdrawn
  const unknown = () => {
    rt.warn('pocket schedules: unavailable')
    return { ok: false, state: 'unknown', reason: 'pending' }
  }

  async function run(method, { botId, id, rev, title, allowed, controller, overhead, refresh }) {
    const attachment = attached()
    const checkService = () => attached() === attachment
    const reading = method === 'list'
    const check = () => allowed(checkService() && (reading ? available() : writable()))
    await refresh()
    const reason = check()
    if (reason !== undefined) return refusedWrite(reason)
    const service = attachment.service
    const owns = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      const owner = ownerOf(sessionId)
      return owner?.botId === botId && owner.roomId === undefined
    }
    const read = async () => (await service.catalog()).filter(entry => entry.target?.kind === 'session' && owns(entry.target.sessionId))
    const withTask = (result, entry) => {
      const target = entry.target?.kind === 'session' ? entry.target.sessionId : undefined
      const applied = result.state === 'saved' ? { applied: true } : undefined
      return {
        ...result, task: pocketTask(entry, Date.now()),
        [scheduleReplyCheck]: reply => !checkService() ? refusedWrite('unavailable', applied)
          : owns(target) ? reply : refusedWrite('gone', applied),
      }
    }
    const entries = await read()
    const afterRead = check()
    if (afterRead !== undefined) return refusedWrite(afterRead)
    const matchesId = entry => wireIdOf(entry.id) === id
    const matches = id === undefined ? [] : entries.filter(matchesId)
    if (matches.length > 1) return refusedWrite('ambiguous')
    const [entry] = matches
    if (reading) return pocketScheduleList(botId, entries, entry, id !== undefined, overhead, owns, checkService)
    if (entry === undefined) return refusedWrite('gone')
    const task = pocketTask(entry, Date.now())
    if (task.rev !== rev) return withTask(refusedWrite('stale'), entry)
    if (method !== 'rename' && task.state === 'finished') return withTask(refusedWrite('ended'), entry)
    const name = method === 'rename' ? title.trim() : undefined
    if ((method === 'pause' && entry.status === 'paused') || (method === 'resume' && entry.status === 'active')
      || (method === 'rename' && name === entry.title)) return withTask({ ok: true, state: 'unchanged' }, entry)
    if (method === 'rename') {
      if (name === '') return refusedWrite('invalid', { message: 'Give the task a name' })
      if (name.length > MAX_TITLE) return refusedWrite('invalid', { message: `Keep the name under ${MAX_TITLE} characters` })
      if (rt.loginTextMatches?.(name) === true) return refusedWrite('invalid', { message: CODE_REFUSED })
    }

    const target = entry.target.sessionId
    const admission = () => check() ?? (owns(target) ? undefined : 'gone')
    let checked = false
    const { signal } = controller
    signal.throwIfAborted = () => {
      if (!signal.aborted) {
        const reason = admission()
        if (reason !== undefined) controller.abort(new ScheduleAdmissionRefusal(reason))
      }
      AbortSignal.prototype.throwIfAborted.call(signal)
      checked = true
    }
    const patch = method === 'rename' ? { title: name } : { active: method === 'resume' }
    let updated
    try {
      updated = await service.edit({ id: entry.id, action: 'update', patch, expectedUpdatedAt: entry.updatedAt ?? null }, undefined, signal)
    } catch (error) {
      if (error instanceof ScheduleAdmissionRefusal || (signal.aborted && error === signal.reason)) return refusedWrite(error.reason)
      if (error?.name === 'ScheduleInputError' && (!checked || admission() === undefined)) {
        const extra = error.code === 'not_future' ? { message: 'This task has no future occurrence.' } : undefined
        return refusedWrite('invalid', extra)
      }
      return unknown()
    }
    if (updated?.code === 'schedule_conflict' || updated?.code === 'schedule_not_found') {
      if (!checkService()) return refusedWrite('unavailable')
      const currentMatches = (await read()).filter(matchesId)
      if (currentMatches.length > 1) return refusedWrite('ambiguous')
      const [current] = currentMatches
      return current?.id === entry.id ? withTask(refusedWrite('stale'), current) : refusedWrite('gone')
    }
    if (updated?.id !== entry.id || updated.target === undefined) return unknown()
    if (!checked && !pocketWritesWithdrawn) {
      pocketWritesWithdrawn = true
      rt.warn('pocket schedules: write checks unavailable')
    }
    return withTask({ ok: true, state: 'saved' }, updated)
  }

  return {
    available, writable,
    list: args => run('list', args), pause: args => run('pause', args),
    resume: args => run('resume', args), rename: args => run('rename', args),
  }
}

// The settings form's timing as DSH 0.2.2's typed create selector.
function selectorOf(when) {
  const zone = typeof when?.timeZone === 'string' && when.timeZone !== '' ? when.timeZone : 'UTC'
  switch (when?.kind) {
    case 'at': {
      const at = new Date(String(when.at ?? ''))
      if (Number.isNaN(at.getTime())) throw invalid('Pick a date and time')
      if (at.getTime() <= Date.now()) throw invalid('Pick a time in the future')
      return { kind: 'at', at: at.toISOString() }
    }
    case 'daily':
      if (!TIME.test(String(when.time))) throw invalid('Pick a time of day')
      return { kind: 'daily', daily: { time: `${when.time}:00`, time_zone: zone } }
    case 'weekly': {
      if (!TIME.test(String(when.time))) throw invalid('Pick a time of day')
      const weekdays = [...new Set((Array.isArray(when.weekdays) ? when.weekdays : []).map(Number))].filter(day => Number.isInteger(day) && day >= 1 && day <= 7).sort()
      if (weekdays.length === 0) throw invalid('Pick at least one day')
      return { kind: 'weekly', weekly: { time: `${when.time}:00`, time_zone: zone, weekdays } }
    }
    case 'every': {
      const minutes = Number(when.minutes)
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) throw invalid('Repeat every 1 minute to 7 days')
      return { kind: 'every', every_seconds: minutes * 60 }
    }
    default:
      throw invalid('Pick when it runs')
  }
}

export function install(rt) {
  const { ctx } = rt
  let service = null
  let attachment
  // Tasks whose pause failed. While one is stuck, an unlineaged delivery is refused rather
  // than let it run with no Bot to bind it; the next successful sweep clears it. `swept`
  // holds deliveries closed through the boot window, before the first check has run.
  const stuck = new Set()
  const deferred = new Set()
  // The boot check runs after the team loads; before that an empty team would read as "no
  // restricted Bot" and open the guard too early, so only a load-backed sweep opens it.
  let teamLoaded = false
  let swept = false

  const attach = (sub) => {
    const own = sub.schedule
    const attached = { service: own, writable: false }
    attachment = attached
    service = own
    sub.effect(() => () => {
      if (attachment === attached) { service = null; attachment = undefined }
    }, 'ds-bot: schedule service')
    // Only a host that serves writable Pocket chat can use this probe.
    if (hostWide(own) && process.platform !== 'win32' && typeof rt.home === 'string' && hasWriteApi(ctx.get?.('sessionController') ?? ctx.sessionController)) {
      void probePocketWrites(attached, (...args) => rt.warn(...args))
    }
    void revokeNewSchedules()
      .catch(error => rt.warn('ds-bot: fresh-Session tasks were not checked: %s', error))
  }
  if (typeof ctx.inject === 'function') ctx.inject(['schedule'], attach)
  else if (ctx.get?.('schedule') !== undefined) attach({ schedule: ctx.get('schedule'), effect: (execute, label) => ctx.effect(execute, label) })

  const allowsManagedTarget = (owner, kind, destination) =>
    owner.verified && kind === 'session' && destination?.verified === true
    && destination.bot?.id === owner.bot.id

  rt.assertScheduleToolTarget = async (exec, policy) => {
    if (exec.name !== 'schedule_create' && exec.name !== 'schedule_edit') return
    const id = exec.agent?.session?.id ?? exec.agent?.id
    if (rt.nativeDshScheduleSession?.(id) || (policy?.state !== 'unavailable' && policy?.bot?.kind === 'dsh')) return
    if (!policy?.bot && !rt.isBotSession?.(id)) return
    if (policy?.state === 'unavailable' || !policy?.bot || rt.teamAvailable?.() === false) {
      throw refusal(POLICY_UNAVAILABLE_TEXT)
    }
    const args = exec.arguments
    if (restricted(policy.bot) && args?.action !== 'delete'
      && rt.botOf(id)?.id !== policy.bot.id && (rt.selfOf?.(id) ?? rt.state?.tasks?.[id]?.from) !== policy.bot.id) {
      throw refusal('Use a Bot Session with a saved team binding to arm a task.')
    }
    const owner = { bot: policy.bot, verified: true }
    if (exec.name === 'schedule_create') {
      const kind = args?.target === 'this_session' ? 'session' : args?.target
      if (!allowsManagedTarget(owner, kind, args?.target === 'this_session' ? owner : undefined)) {
        throw refusal(SCHEDULE_TARGET_REFUSAL)
      }
      return
    }
    if (typeof args?.id !== 'string' || typeof service?.catalog !== 'function') throw refusal(SCHEDULE_TARGET_REFUSAL)
    const row = (await service.catalog()).find(entry => entry.id === args.id)
    const current = await verifiedScheduleLineage(id, exec.agent)
    if (row === undefined || current?.state === 'unavailable' || current?.bot?.id !== policy.bot.id
      || rt.teamAvailable?.() === false) throw refusal(SCHEDULE_TARGET_REFUSAL)
    let matched = false
    for (const session of row.involvedSessionIds ?? []) {
      if (row.target?.kind === 'new_once' && session === row.target.sessionId) continue
      const involved = await verifiedScheduleLineage(session)
      if (involved.state === 'unavailable' || involved.bot?.id !== policy.bot.id) throw refusal(SCHEDULE_TARGET_REFUSAL)
      matched = true
    }
    if (!matched) throw refusal(SCHEDULE_TARGET_REFUSAL)
    if (args.action !== 'delete') {
      const kind = args.target === 'this_session' ? 'session' : args.target ?? row.target?.kind
      const destination = args.target === 'this_session' ? current
        : args.target === undefined && kind === 'session' ? await verifiedScheduleLineage(row.target.sessionId) : undefined
      if (!allowsManagedTarget(owner, kind, {
        bot: destination?.bot, verified: destination !== undefined && destination.state !== 'unavailable',
      })) throw refusal(SCHEDULE_TARGET_REFUSAL)
    }
    if (rt.teamAvailable?.() === false) throw refusal(POLICY_UNAVAILABLE_TEXT)
    // The DSH tool schema only accepts string revisions, even though the
    // scheduler service used by the owner can compare a legacy null revision.
    const observed = row.updatedAt
    if (typeof observed !== 'string') {
      throw refusal('This task was saved without a change stamp, so a Bot cannot edit it. Pause, rename or remove it from the task list, or create a new one with target "this_session".')
    }
    if (args.expectedUpdatedAt !== undefined && args.expectedUpdatedAt !== observed) {
      throw refusal('The scheduled task changed. Read it and try again.', { code: 'schedule_conflict' })
    }
    if (args.expectedUpdatedAt === undefined) exec.arguments = { ...args, expectedUpdatedAt: observed }
  }

  // The Bot (and group chat) a task's Session speaks for, the group chat for a group's
  // own Session, or nothing for a Session outside the team.
  const ownerOf = (sessionId) => {
    const chat = rt.chatOwners.get(sessionId)
    if (chat !== undefined) return { botId: chat }
    const room = rt.roomOf(sessionId)
    if (room !== undefined) return { roomId: room.id }
    return rt.groupOwners.get(sessionId) ?? rt.pastOwners.get(sessionId)
  }
  const known = owner => owner !== undefined && (owner.botId === undefined ? rt.roomOf(owner.roomId) !== undefined : rt.botOf(owner.botId) !== undefined)
  rt.pocketSchedules = pocketSchedulesOf(rt, ownerOf, () => attachment)

  // The durable header of a Session: the live registry first, then DSH's persisted copy.
  // The live registry only holds Sessions that are loaded, so a subagent child that ended,
  // or a team loaded after a restart before the child reopened, would be missed. A strict
  // read throws when the persisted copy cannot be read, instead of answering "no header".
  const headerOf = async (sessionId, { strict = false, durableOnly = false } = {}) => {
    const live = ctx.sessions?.get?.(sessionId)?.header
    if (live !== undefined && !durableOnly) return live
    // The optional store needs an explicit lookup; test contexts may only expose a property.
    let persistence
    try { persistence = ctx.get?.('sessionPersistence') } catch {}
    try {
      if (persistence === undefined) persistence = ctx.sessionPersistence
      if (typeof persistence?.stat !== 'function') return undefined
      return (await persistence.stat(sessionId))?.header
    } catch (error) {
      if (strict) throw error
      return undefined
    }
  }
  const verifiedScheduleLineage = async (sessionId, agent, { legacyRestrictedPause = false, legacyDelivery = false } = {}) => {
    const headers = new Map()
    let id = sessionId
    let durableChain = true
    while (typeof id === 'string' && !headers.has(id) && headers.size < 32) {
      const claim = rt.botOf(id)?.id ?? rt.selfOf?.(id) ?? rt.state?.tasks?.[id]?.from
      if (claim !== undefined) break
      const stored = await headerOf(id, { strict: true, durableOnly: true })
      headers.set(id, stored)
      durableChain &&= stored !== undefined
      const header = stored ?? ctx.sessions?.get?.(id)?.header ?? (id === sessionId ? agent?.session?.header : undefined)
      if (header !== undefined && (header === null || header.id !== id)) throw new Error('Schedule Session header mismatch')
      id = header?.origin === 'subagent' ? header.parentSession : undefined
      if (header?.origin === 'subagent' && (typeof id !== 'string' || !id)) throw new Error('Schedule Session parent is missing')
    }
    if (typeof id === 'string' && (headers.has(id) || headers.size >= 32)) throw new Error('Schedule Session ancestry is unverified')
    const policy = rt.sessionPolicyOf?.(sessionId, agent, headers) ?? { state: 'unavailable' }
    if (policy.conflict) return policy
    if (policy.state === 'unavailable' && durableChain && (legacyRestrictedPause || legacyDelivery)) {
      // DSH reads old v4 child headers without a stored depth as zero.
      // Recheck the saved ancestry for delivery and predecessor pauses only.
      let legacy
      for (const [id, header] of headers) {
        if (header?.version === 4 && header.origin === 'subagent' && header.delegationDepth === 0
          && ctx.sessions?.get?.(id) === undefined && ctx.get?.('agents')?.get?.(id) === undefined) {
          legacy ??= new Map(headers)
          legacy.set(id, { ...header, delegationDepth: undefined })
        }
      }
      const owner = legacy === undefined ? undefined : rt.sessionPolicyOf?.(sessionId, agent, legacy)
      if (owner?.conflict) return owner
      if (legacyRestrictedPause && restricted(owner?.bot)) return { ...owner, legacyPause: true }
      if (legacyDelivery && owner?.bot) return owner
    }
    if (policy.state === 'unavailable' && [...headers.values()].some(header => header !== undefined)) {
      throw new Error('Schedule Session lineage could not be verified')
    }
    return policy
  }
  // The Bot an involved Session speaks for: its own chat, a group Session, an earlier part,
  // a task run, or a subagent child (through its parent lineage). DSH records every Session
  // involved in a task, the creating one included.
  const lineageOf = async (sessionId, { recorded = false, strict = false } = {}) => {
    let current = sessionId
    const ids = []
    for (let depth = 0; typeof current === 'string' && current !== '' && depth < 32; depth += 1) {
      ids.push(current)
      const direct = rt.botOf(current)
      if (direct !== undefined) return { bot: direct, ids }
      const owner = rt.selfOf?.(current) ?? rt.state?.tasks?.[current]?.from
      if (owner !== undefined) {
        const bot = rt.botOf(owner)
        if (bot !== undefined) return { bot, ids }
      }
      // A record holds the Session on rollback but carries none of the Bot's limits.
      if (rt.multiuserHold?.() || recorded) {
        const id = rt.recordedBotOf?.(current)
        if (id !== undefined) return { bot: { id }, ids }
      }
      const header = await headerOf(current, { strict })
      if (header?.origin !== 'subagent' || header.parentSession === undefined) return { ids }
      current = header.parentSession
    }
    return { ids }
  }
  const bindingOfTaskSession = async (sessionId, options) => {
    let failed = false
    try {
      const policy = await verifiedScheduleLineage(sessionId, undefined, options)
      if (policy.conflict) return { conflict: true, failed: true, verified: false }
      if (!rt.multiuserHold?.() && policy.state !== 'unavailable') {
        return { bot: policy.bot, verified: !policy.legacyPause, legacyPause: policy.legacyPause }
      }
    } catch {
      if (rt.sessionPolicyOf?.(sessionId)?.conflict) return { conflict: true, failed: true, verified: false }
      failed = true
    }
    // A conflicting or unreadable header must not erase a known Bot's claim.
    // The old walk is a hint for holding delivery, never for authorizing it.
    try {
      const { bot, ids } = await lineageOf(sessionId, { recorded: true })
      if (ids.some(id => sessionOwnerClaims(rt, id).conflict)) return { conflict: true, failed: true, verified: false }
      return { bot, verified: rt.multiuserHold?.() === true, failed }
    }
    catch { return { bot: undefined, verified: false, failed: true } }
  }
  // A fresh-Session target opens a Session with no Bot lineage, so it could bypass
  // the rollback hold, a Bot's deny list, or its shell restriction.
  const restricted = bot => bot != null && (rt.multiuserHold?.() || bot.shell === false
    || (Array.isArray(bot.denyTools) && bot.denyTools.length > 0))
  const managed = bot => bot != null && bot.kind !== 'dsh'
  const lineageRestricted = bot => managed(bot) || restricted(bot)
  const targetUnsafe = (owner, target, destination) => managed(owner.bot)
    ? !allowsManagedTarget(owner, target.kind, destination)
    : restricted(owner.bot) && (NEW_TARGETS.has(target.kind)
      || (target.kind === 'session' && destination?.bot === undefined))

  // Every Session a Bot speaks from now, plus the ones a caller already has.
  const sessionsOf = (bot, extra = []) => {
    const ids = new Set(extra)
    for (const id of rt.sessionsOfBot?.(bot.id) ?? []) ids.add(id)
    for (const part of bot.segments ?? []) ids.add(part.sessionId)
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      for (const part of room.segments?.[bot.id] ?? []) ids.add(part.sessionId)
    }
    for (const [id, task] of Object.entries(rt.state?.tasks ?? {})) {
      if (task.from === bot.id) ids.add(id)
    }
    return ids
  }
  // A refused delivery is re-attempted only when DSH is asked to drive again; the tick that
  // opens the guard or clears the last stuck task does that, and a stuck pause is retried
  // on a timer until the store answers.
  const requestDrive = () => {
    const runtime = service?.runtime
    if (typeof runtime?.requestDrive !== 'function') {
      if (!warnedNoDrive) {
        warnedNoDrive = true
        rt.warn('ds-bot: the schedule service has no requestDrive hook; '
          + 'a refused delivery waits for DSH\'s own next tick')
      }
      return
    }
    try {
      runtime.requestDrive()
    } catch (error) {
      rt.warn('ds-bot: the schedule drive was not re-requested: %s', error?.message ?? error)
    }
  }
  const deliveryReads = new Map()
  let retryTimer
  let retryInFlight = false
  const stopRetry = () => {
    if (retryTimer !== undefined) clearInterval(retryTimer)
    retryTimer = undefined
  }
  const scheduleRetry = () => {
    if (retryTimer !== undefined) return
    retryTimer = setInterval(() => {
      if (retryInFlight) return
      const timer = retryTimer
      retryInFlight = true
      void (async () => {
        const current = service
        if (deliveryReads.size > 0 && current !== null) {
          const snapshot = new Map(deliveryReads)
          const taskIds = new Set((await current.catalog()).map(entry => entry.id))
          if (retryTimer !== timer || service !== current) return
          let drive = false
          for (const [destination, ids] of snapshot) {
            // A hold recorded during the read belongs to the next tick.
            if (deliveryReads.get(destination) !== ids) continue
            deliveryReads.delete(destination)
            drive ||= ids.some(id => taskIds.has(id))
          }
          // A delivery still held registers its own next retry.
          if (drive) requestDrive()
        }
        if (retryTimer === timer) await revokeNewSchedules()
        if (retryTimer === timer && stuck.size === 0 && deferred.size === 0 && deliveryReads.size === 0) stopRetry()
      })().catch(error => rt.warn('ds-bot: fresh-Session tasks were not checked: %s', error))
        .finally(() => { retryInFlight = false })
    }, PAUSE_RETRY_MS)
    retryTimer.unref?.()
  }
  ctx.effect(() => () => { stopRetry(); deliveryReads.clear() }, 'ds-bot: schedule pause retry')

  /**
   * Pause every active task with a fresh-Session target that a restricted Bot is involved
   * in. Scoped to one Bot when `botId` is given (a restriction, its deletion, or its list
   * becoming empty), else every Bot in the team (a restart, or a task armed by the user for
   * a restricted Bot's Session). The record stays; only its deliveries stop. Resolves the
   * ids it paused.
   * @param {string} [botId] - the Bot whose Sessions must not open fresh Sessions.
   * @param {string[]} [extra] - Sessions of that Bot a caller already holds (deletion).
   * @param {{ any?: boolean }} [options] - pause for this Bot even without a deny list
   *   (its deletion).
   */
  async function revokeNewSchedules(botId, extra = [], { any = false } = {}) {
    if (service === null) return []
    // The attach-time check can run before the team is read; it must neither act on an empty
    // team nor write another host's store. The load-backed sweep does the first check.
    if (botId === undefined && !teamLoaded) return []
    // A host that only reads the team does not write another host's schedule store, and it
    // cannot vouch for what it did not read: the guard stays closed for unlineaged
    // deliveries until this host owns the team and a later sweep runs.
    if (typeof rt.readOnly === 'function' && rt.readOnly() !== undefined) return []
    const generation = rt.teamGeneration?.()
    const mayWriteNewScope = () => {
      if (rt.teamAvailable?.() === false || (rt.ownershipBusy?.() ?? 0) > 0) return false
      const live = rt.teamGeneration?.()
      if (live?.epoch !== generation?.epoch || live?.term !== generation?.term) return false
      const proof = rt.stateWriteProof?.()
      if (proof === undefined || proof === 'steady') return rt.sidecarWritable?.() !== false
      return proof === 'returned' && rt.sidecarWritable?.({ predecessor: true }) === true
    }
    // Only a sweep that started with the team loaded may open the guard: an attach-time
    // sweep can finish after the boot chain and would otherwise vouch for pre-load state.
    const loadedThen = teamLoaded
    const scoped = botId !== undefined
    const bot = scoped ? rt.botOf(botId) : undefined
    if (scoped && bot === undefined) return []
    const sessions = scoped ? sessionsOf(bot, extra) : undefined
    const cache = new Map()
    const botFor = async (sessionId, legacyRestrictedPause = false) => {
      const key = legacyRestrictedPause ? `actor:${sessionId}` : `target:${sessionId}`
      if (cache.has(key)) return cache.get(key)
      const resolved = await bindingOfTaskSession(sessionId, { legacyRestrictedPause })
      cache.set(key, resolved)
      return resolved
    }
    const belongsToBot = async (entry, scopedOnly = scoped) => {
      const target = entry.target ?? {}
      const destination = target.kind === 'session' ? await botFor(target.sessionId) : undefined
      const legacyDestination = target.kind === 'session' ? (await lineageOf(target.sessionId)).bot : undefined
      let newScope = false
      let unproven = false
      let readFailed = false
      let legacyScope = false
      for (const id of entry.involvedSessionIds ?? []) {
        const resolved = await botFor(id, true)
        const owner = sessions?.has(id) && resolved.bot === undefined ? { ...resolved, bot } : resolved
        if (scopedOnly && owner.bot?.id !== bot?.id) continue
        if (owner.failed || destination?.failed) {
          readFailed = true
          continue
        }
        const unbound = NEW_TARGETS.has(target.kind) || (target.kind === 'session' && legacyDestination === undefined)
        if (unbound && (restricted(owner.bot) || (scopedOnly && any && owner.bot !== undefined))) legacyScope = true
        if (owner.legacyPause || !managed(owner.bot)) continue
        if (!owner.verified || (target.kind === 'session' && !destination?.verified)) unproven = true
        else if (targetUnsafe(owner, target, destination)) newScope = true
      }
      if (legacyScope) return 'old'
      if (readFailed) return
      if (newScope && !unproven) return 'new'
      if (unproven) return 'unproven'
    }
    const wasClosed = !swept || stuck.size > 0 || deferred.size > 0
    const paused = []
    const attempted = new Set()
    const pauseEntry = async (entry, scope) => {
      attempted.add(entry.id)
      if (scope === 'unproven' || (scope === 'new' && !mayWriteNewScope())) { deferred.add(entry.id); return }
      try {
        const request = { id: entry.id, action: 'update', patch: { active: false } }
        let signal
        if (scope === 'new') {
          request.expectedUpdatedAt = entry.updatedAt ?? null
          signal = new AbortController().signal
          signal.throwIfAborted = () => {
            if (!mayWriteNewScope()) throw refusal(POLICY_UNAVAILABLE_TEXT)
          }
          signal.throwIfAborted()
        }
        const result = await service.edit(request, undefined, signal)
        if (result?.code === 'schedule_conflict') throw new Error('The scheduled task changed during its policy check.')
        stuck.delete(entry.id)
        deferred.delete(entry.id)
        paused.push(entry.id)
        rt.warn('ds-bot: paused the scheduled task %s: '
          + 'its fresh Session would run with no Bot lineage', entry.title ?? entry.id)
      } catch (error) {
        stuck.add(entry.id)
        rt.warn('ds-bot: the scheduled task %s could not be paused (%s); '
          + 'a delivery to a fresh Session is refused until it is', entry.title ?? entry.id,
        error?.message ?? error)
      }
    }
    const active = new Map()
    const catalog = await service.catalog()
    for (const entry of catalog) {
      if (entry.status === 'active') active.set(entry.id, entry)
    }
    for (const entry of active.values()) {
      const scope = await belongsToBot(entry)
      if (scope) await pauseEntry(entry, scope)
    }
    // A stuck row that is gone or now safe no longer holds delivery.
    for (const id of new Set([...stuck, ...deferred])) {
      if (attempted.has(id)) continue
      const entry = active.get(id)
      const scope = entry && await belongsToBot(entry, false)
      if (scope) await pauseEntry(entry, scope)
      else { stuck.delete(id); deferred.delete(id) }
    }
    if (stuck.size > 0 || deferred.size > 0) scheduleRetry()
    swept = swept || loadedThen
    if (wasClosed && swept && stuck.size === 0 && deferred.size === 0) requestDrive()
    return paused
  }
  // A restart keeps both the deny list and the armed task: check once the team is loaded.
  void Promise.resolve(rt.load?.()).then(() => {
    teamLoaded = true
    return revokeNewSchedules()
  }).catch(error => rt.warn('ds-bot: fresh-Session tasks were not checked: %s', error))
  // A task armed later for a restricted Bot's Session (by the user, in DSH's own surface)
  // is checked the moment the service reports it.
  ctx.on('schedule/changed', () => {
    void revokeNewSchedules()
      .catch(error => rt.warn('ds-bot: fresh-Session tasks were not checked: %s', error))
  })
  // The catalog supplies task authority. A pending destination can identify a catalog task
  // before DSH writes its delivery receipt. Read only these diagnostic fields.
  function pendingDeliveryOf(entries, sessionId) {
    try {
      if (!entries.some(entry => entry.target?.kind === 'new')) return null
      const facility = ctx.get?.('storageDomain')
      if (facility === undefined) return undefined
      const table = facility.get?.('schedule')?.table?.('tasks')
      if (typeof table?.get !== 'function') return 'indeterminate'
      let match
      for (const entry of entries) {
        if (entry.target?.kind !== 'new') continue
        const stored = table.get(entry.id)
        if (stored === undefined || stored.record?.id !== entry.id) return 'indeterminate'
        const pending = stored.pendingDelivery
        if (pending === undefined) continue
        const target = pending?.targetSessionId
        if (typeof target !== 'string' || target === '') return 'indeterminate'
        if (target !== sessionId) continue
        if (match !== undefined) return 'indeterminate'
        match = entry
      }
      if (match !== undefined && entries.some(entry => entry.target?.sessionId === sessionId
        || entry.lastDelivery?.targetSessionId === sessionId)) return 'indeterminate'
      return match ?? null
    } catch { return 'indeterminate' }
  }
  const unsafeDelivery = async (sessionId, holding, unavailable, delivery) => {
    if (holding) {
      const destination = await bindingOfTaskSession(sessionId)
      if (destination.bot !== undefined || destination.conflict) return true
    }
    let entries
    try {
      entries = await service.catalog()
    } catch (error) {
      if (holding) return true
      throw error
    }
    async function checkRow(entry) {
      const target = entry.target ?? {}
      const existing = target.kind === 'session'
      if (existing && target.sessionId !== sessionId && !holding) return false
      const destination = await bindingOfTaskSession(sessionId, { legacyDelivery: true })
      let unknown = destination.conflict ? sessionId : undefined
      let provisional = destination.conflict
      let denied
      for (const id of entry.involvedSessionIds ?? []) {
        const owner = id === sessionId ? destination : await bindingOfTaskSession(id, { legacyDelivery: true })
        if (!owner.bot && !owner.conflict && (id === entry.lastDelivery?.targetSessionId
          || (target.kind === 'new_once' && id === target.sessionId))) continue
        if (owner.failed) {
          unknown = id
          provisional ||= owner.conflict || managed(owner.bot) || restricted(owner.bot)
          continue
        }
        if (owner.bot?.kind !== 'dsh' && rt.omniPolicyUnavailable?.(owner.bot?.id)) denied = true
        if (unavailable && managed(owner.bot)) denied = true
        if (existing && destination.failed && lineageRestricted(owner.bot)) {
          unknown = sessionId
          provisional = true
        } else if (existing ? targetUnsafe(owner, target, destination) : lineageRestricted(owner.bot)) denied = true
      }
      if (denied) return true
      if (unknown !== undefined && (provisional || !existing || destination?.failed)) {
        (delivery.retryTasks ??= []).push(entry.id)
        if (!deliveryReads.has(sessionId)) rt.warn('ds-bot: scheduled task %s is held until Session %s can be read', entry.id, unknown)
        return 'indeterminate'
      }
      return false
    }
    const exact = entries.filter(entry => entry.target?.sessionId === sessionId || entry.lastDelivery?.targetSessionId === sessionId)
    if (exact.length > 0) {
      for (const entry of exact) {
        if (await checkRow(entry) === true) return true
      }
      return delivery.retryTasks ? 'indeterminate' : false
    }
    const pending = pendingDeliveryOf(entries, sessionId)
    if (pending === 'indeterminate') {
      delivery.retryTasks = entries.filter(entry => entry.target?.kind === 'new').map(entry => entry.id)
      return pending
    }
    if (pending) {
      delivery.pending = pending
      return checkRow(pending)
    }
    let denied = false
    for (const entry of entries) {
      if (entry.target?.kind === 'new' && ['active', 'paused'].includes(entry.status)) {
        const decision = await checkRow(entry)
        denied ||= decision === true
      }
    }
    return delivery.retryTasks ? 'indeterminate' : denied ? 'unattributed' : false
  }
  // The waterfall reads the catalog and uses any pending task already identified by the
  // activation hook. A scheduler write here would wait on its own delivery.
  // A Session a task already delivered to keeps the level it got then. That covers a
  // `session` target and the Session in a task's last delivery, which DSH activates again
  // on each later drive to recover a reminder still queued there. A first delivery, or
  // its retry, is in no receipt yet.
  const openedLevel = async (sessionId, agent, pending) => {
    if (service === null || agent?.session === undefined || rt.permissionCatalog?.() === undefined
      || (await lineageOf(sessionId)).bot !== undefined) return agent
    const entries = pending ? [pending] : await service.catalog()
    if (entries.some(entry => (entry.target?.kind === 'session' && entry.target.sessionId === sessionId) || entry.lastDelivery?.targetSessionId === sessionId)) return agent
    let armed = entries.filter(entry => entry.target?.kind === 'new_once' && entry.target.sessionId === sessionId)
    if (armed.length === 0) {
      // Run-now may deliver a paused or not-yet-due task. Neither status nor an
      // execution slot singles out a `new` target, so every such entry is a candidate.
      armed = entries.filter(entry => entry.target?.kind === 'new')
      for (const entry of armed) {
        let hasBot = false
        for (const id of entry.involvedSessionIds ?? []) {
          if ((await lineageOf(id)).bot !== undefined) { hasBot = true; break }
        }
        if (!hasBot) {
          rt.warn('ds-bot: the fresh scheduled Session %s keeps its level: a task no Bot armed may be the one it is for', sessionId)
          return agent
        }
      }
    }
    const levels = []
    for (const entry of armed) {
      for (const id of entry.involvedSessionIds ?? []) {
        const { bot, ids } = await lineageOf(id)
        if (bot !== undefined) levels.push(...(rt.armedLevels?.(ids, bot) ?? []))
      }
    }
    try {
      await rt.lowerScheduledSession?.(agent.session, levels)
    } catch (cause) {
      rt.warn('ds-bot: the fresh Session %s of a scheduled task was not lowered to its Bot\'s level: %s', sessionId, cause)
      throw new Error('ds-bot: a scheduled delivery is held until its Session runs no wider than its Bot\'s permission level', { cause })
    }
    return agent
  }
  // The activation hook receives a destination id, not a task id. A new_once
  // destination is published before delivery; a recurring new reservation is private.
  // A destination must never borrow a different root's folder for one reminder.
  async function checkScheduledReadScope(sessionId, pending) {
    if (service === null) return
    const held = cause => new Error('A scheduled delivery is held because its root Session’s file-tool folder could not be bound.', { cause })
    try {
      const entries = pending ? [pending] : await service.catalog()
      const exact = entries.filter(entry => entry.target?.sessionId === sessionId || entry.lastDelivery?.targetSessionId === sessionId)
      const candidates = exact.length > 0 ? exact : entries.filter(entry => entry.target?.kind === 'new')
      const unresolved = new Set()
      for (const entry of candidates) {
        const sources = entry.involvedSessionIds.filter(id => id !== sessionId)
        const scopes = await Promise.all(sources.map(id => rt.resolveReadScope(id)))
        const roots = new Set(scopes.map(scope => scope.rootId))
        if (entry.target?.kind === 'new_once' && entry.target.sessionId === sessionId && roots.size === 1) {
          await rt.bindScheduledReadScope(sessionId, roots.values().next().value)
        } else if (NEW_TARGETS.has(entry.target?.kind)) {
          for (const id of roots) unresolved.add(id)
        } else if (scopes.some(scope => scope.folder !== null)) {
          if (roots.size !== 1) throw held()
          const destination = await rt.resolveReadScope(sessionId)
          if (!roots.has(destination.rootId)) throw held()
        }
      }
      if (unresolved.size > 0) await rt.markScheduledReadCandidates(sessionId, unresolved)
    } catch (cause) {
      // A host without enough Session metadata still serves ordinary reminders
      // when its policy store has no configured folder.
      try { rt.assertNoConfiguredReadScope() }
      catch { throw held(cause) }
    }
  }
  // Multiuser mode: a fresh Session a Bot's task opens has a plain header, so it is recorded
  // as that Bot's before its prompt runs, and a rollback holds it and what it arms. An
  // anonymous `new` delivery cannot name its task: when any `new` task involves a Bot, the
  // Session is recorded as that Bot's (held on rollback rather than released as a person).
  const recordScheduledBot = async (sessionId, pending) => {
    if (typeof rt.recordBotSession !== 'function' || service === null) return
    if ((await lineageOf(sessionId, { recorded: true })).bot !== undefined) return
    let entries
    try {
      entries = pending ? [pending] : await service.catalog()
    } catch (cause) {
      throw new Error('ds-bot: a scheduled delivery is held until its Bot can be recorded', { cause })
    }
    const exact = entries.filter(entry => (entry.target?.kind === 'new_once' && entry.target.sessionId === sessionId)
      || (entry.target?.kind === 'new' && entry.lastDelivery?.targetSessionId === sessionId))
    const candidates = exact.length > 0 ? exact : entries.filter(entry => entry.target?.kind === 'new')
    for (const entry of candidates) {
      for (const id of entry.involvedSessionIds ?? []) {
        const { bot } = await lineageOf(id, { recorded: true })
        if (typeof bot?.id === 'string') {
          rt.recordBotSession(sessionId, bot.id)
          return
        }
      }
    }
  }
  // #1564: a fresh Session a `new`/`new_once` task opens has no Bot, so the native tools switch
  // follows the one Bot behind its task. The hook gets a destination id, not a task id: an exact
  // task decides it (a `new_once` reservation, or a re-drive of a task's last delivery); else
  // every `new` task is a candidate, since each firing of a recurring one opens a new Session.
  // Each task's Bot is the single Bot its involved Sessions resolve to, the destination excluded.
  // One Bot behind every candidate is the owner; two Bots, a task with no Bot, or a failed lookup
  // leaves no owner, and the Session runs without native tools. The map holds an owner, never a
  // switch.
  const nativeOwners = new Map()
  // A re-drive decides its owner again from nothing, but the turn an earlier drive started may
  // still be running: until the lookup settles, the earlier owner's OFF, a close and a Bot delete
  // still end it. Only the end walk reads this map, never the owner a turn runs with.
  const redriving = new Map()
  // An involved Session whose header cannot be read may be another Bot's subagent child, so the
  // lookup fails (no owner) rather than letting it not vote.
  const entryBotOf = async (entry, sessionId) => {
    let owner
    for (const id of entry.involvedSessionIds ?? []) {
      if (id === sessionId) continue
      const { bot } = await lineageOf(id, { strict: true })
      if (typeof bot?.id !== 'string') continue
      if (owner !== undefined && owner !== bot.id) return undefined
      owner = bot.id
    }
    return owner
  }
  const recordNativeOwner = async (sessionId, pending) => {
    // Every drive decides again: no read during the lookup sees an older owner.
    nativeOwners.delete(sessionId)
    try {
      if ((await lineageOf(sessionId)).bot !== undefined || service === null) return
      const entries = pending ? [pending] : await service.catalog()
      const targets = (entry, kind) =>
        entry.target?.kind === kind && entry.target.sessionId === sessionId
      if (entries.some(entry => targets(entry, 'session'))) return
      const exact = entries.filter(entry => targets(entry, 'new_once')
        || (NEW_TARGETS.has(entry.target?.kind)
          && entry.lastDelivery?.targetSessionId === sessionId))
      const candidates = exact.length > 0 ? exact
        : entries.filter(entry => entry.target?.kind === 'new')
      let owner
      for (const entry of candidates) {
        const bot = await entryBotOf(entry, sessionId)
        if (bot === undefined || (owner !== undefined && owner !== bot)) return
        owner = bot
      }
      if (owner !== undefined) nativeOwners.set(sessionId, owner)
    } catch (error) {
      nativeOwners.delete(sessionId)
      try { rt.warn('ds-bot: native tools stay off in scheduled Session %s: %s', sessionId, error) }
      catch {}
    } finally {
      redriving.delete(sessionId)
    }
  }
  // Ends the native process of a fresh scheduled Session before it leaves the maps, so a later
  // OFF never misses one.
  const dropNativeOwner = (sessionId) => {
    if (!nativeOwners.has(sessionId) && !redriving.has(sessionId)) return
    try { rt.endNativeSession?.(sessionId) }
    finally {
      nativeOwners.delete(sessionId)
      redriving.delete(sessionId)
    }
  }
  rt.scheduledNativeOwner = sessionId => nativeOwners.get(sessionId)
  rt.scheduledNativeSessions = botId => [...new Set([...nativeOwners, ...redriving]
    .filter(([, owner]) => owner === botId).map(([id]) => id))]
  ctx.on('session/disposed', session => {
    if (typeof session?.id === 'string') {
      dropNativeOwner(session.id)
      deliveryReads.delete(session.id)
    }
  })
  // A deleted Bot's fresh scheduled Sessions are not released with its chats: end them here.
  if (typeof rt.beforeBotDelete === 'function') {
    rt.beforeBotDelete((botId) => {
      for (const id of rt.scheduledNativeSessions(botId)) dropNativeOwner(id)
    })
  }
  ctx.effect(() => () => {
    nativeOwners.clear()
    redriving.clear()
  }, 'ds-bot: scheduled native owners')

  // Check deliveries throughout the rollback hold, including Run now and receipt recovery.
  // Outside the hold, guard unbound Sessions through the first sweep and any failed pause.
  // DSH drives deliveries through this waterfall, before the prompt runs. It must never
  // await a management write: that would queue behind the delivery's own serialized drive.
  ctx.on('schedule/resolve-agent', async (sessionId, next) => {
    if (nativeOwners.has(sessionId)) {
      redriving.set(sessionId, nativeOwners.get(sessionId))
      nativeOwners.delete(sessionId)
    }
    const holding = rt.multiuserHold?.() === true
    const owner = rt.botOf(rt.selfOf?.(sessionId) ?? sessionId)
    if (owner?.kind !== 'dsh' && rt.omniPolicyUnavailable?.(owner?.id)) throw refusal(POLICY_UNAVAILABLE_TEXT)
    const delivery = {}
    {
      const unavailable = rt.teamAvailable?.() === false
      const unsafe = (holding || teamLoaded) && await unsafeDelivery(sessionId, holding, unavailable, delivery)
      if (unsafe === 'indeterminate') {
        deliveryReads.set(sessionId, delivery.retryTasks ?? [])
        scheduleRetry()
        throw new Error("ds-bot: a scheduled delivery is held until its task's Sessions can be read")
      }
      deliveryReads.delete(sessionId)
      if (!teamLoaded || unsafe) {
        if (unsafe !== 'unattributed') void revokeNewSchedules()
          .catch(error => rt.warn('ds-bot: fresh-Session tasks were not checked: %s', error))
        throw new Error(holding
          ? 'ds-bot: a scheduled delivery is blocked by the multiuser Bot hold'
          : 'ds-bot: a scheduled delivery is blocked until its task can be paused')
      }
    }
    if (!holding) {
      await recordScheduledBot(sessionId, delivery.pending)
      await recordNativeOwner(sessionId, delivery.pending)
    }
    try {
      await checkScheduledReadScope(sessionId, delivery.pending)
      const pendingEntry = delivery.pending
      if (pendingEntry?.id && (rt.isTaintedSchedule?.(pendingEntry.id) || pendingEntry.involvedSessionIds?.some(id => rt.isSessionTainted?.(id)))) {
        rt.markTainted?.(sessionId, 'tainted-schedule')
      } else if (service !== null) {
        const entries = await service.catalog().catch(() => [])
        const matched = entries.filter(entry =>
          entry.target?.sessionId === sessionId
          || entry.lastDelivery?.targetSessionId === sessionId)
        if (matched.some(entry => rt.isTaintedSchedule?.(entry.id) || entry.involvedSessionIds?.some(id => rt.isSessionTainted?.(id)))) {
          rt.markTainted?.(sessionId, 'tainted-schedule')
        }
      }
      return await openedLevel(sessionId, await next(), delivery.pending)
    } catch (error) {
      // A held delivery leaves no owner behind.
      nativeOwners.delete(sessionId)
      throw error
    }
  })

  async function schedulesView() {
    if (service === null) return { available: false, tasks: [] }
    const now = Date.now()
    const tasks = []
    for (const entry of await service.catalog()) {
      const sessionId = targetSessionOf(entry)
      const owner = sessionId === undefined ? undefined : ownerOf(sessionId)
      if (!known(owner)) continue
      // The state DSH derives for its own view: a task past its next firing reads
      // overdue; a paused one stays paused; any other is finished. catalog() carries
      // the status but not this state, so it is derived the same way here.
      tasks.push({ ...entry, sessionId, ...owner, state: stateOf(entry, now) })
    }
    return { available: true, tasks }
  }

  const endpoints = {
    schedules: () => schedulesView(),
    async 'schedule-create'(body) {
      if (service === null) throw invalid('Automation tasks are off in DSH')
      const bot = rt.botOf(body.target)
      const room = rt.roomOf(body.target)
      if (bot === undefined && room === undefined) throw invalid('No such Bot or group chat')
      const title = String(body.title ?? '').trim()
      const prompt = String(body.prompt ?? '').trim()
      if (title === '') throw invalid('Give the task a name')
      if (title.length > MAX_TITLE) throw invalid(`Keep the name under ${MAX_TITLE} characters`)
      if (prompt === '') throw invalid('Say what the Bot should do')
      if (prompt.length > SIGN_IN_TEXT_MAX) throw invalid(`Keep the task prompt at or below ${SIGN_IN_TEXT_MAX} characters`)
      if ([title, prompt].some(text => rt.loginTextMatches?.(text) === true)) throw refusal(CODE_REFUSED)
      const sessionId = bot ? rt.chatOf(bot.id) : rt.sessionOfRoom(room)
      await service.create({ title, prompt, timing: selectorOf(body.when), target: { kind: 'session', sessionId } })
      return schedulesView()
    },
    async 'schedule-delete'(body) {
      if (service === null) throw invalid('Automation tasks are off in DSH')
      if (ownerOf(body.sessionId) === undefined) throw invalid('No such task')
      const entry = (await service.catalog()).find(task => task.id === body.id)
      if (entry === undefined || targetSessionOf(entry) !== body.sessionId) throw invalid('No such task')
      await service.edit({ id: body.id, action: 'delete' })
      rt.markTaintedSchedule?.(body.id, false)
      return schedulesView()
    },
  }

  // A fresh part takes over the earlier part's active tasks: each is created again on
  // the fresh Session before the old one goes, so a failure leaves it where it was.
  async function moveSchedules(fromId, toId, { expected, only } = {}) {
    if (service === null) return
    const fromTainted = rt.isSessionTainted?.(fromId) === true
    // A task changes its target in place and keeps its next firing; a paused one
    // moves too, so it resumes in the Bot's current part.
    const entries = (await service.catalog()).filter(entry => entry.status !== 'ended' && targetSessionOf(entry) === fromId)
    if (expected !== undefined && JSON.stringify(entries.map(entry => entry.id).sort()) !== JSON.stringify(expected)) {
      throw refusal('The schedules for this chat changed. Open Move to Hermes again.')
    }
    for (const entry of entries) {
      if (only !== undefined && !only.includes(entry.id)) continue
      if (fromTainted || entry.involvedSessionIds?.some(id => rt.isSessionTainted?.(id) === true)) {
        rt.markTaintedSchedule?.(entry.id, true)
      }
      await service.edit({ id: entry.id, action: 'update', patch: { target: { kind: 'session', sessionId: toId } } })
    }
    if (expected !== undefined) {
      const targets = new Map((await service.catalog()).map(entry => [entry.id, targetSessionOf(entry)]))
      if (expected.some(id => targets.get(id) !== toId)) throw refusal('A schedule could not be moved. Check the Bot’s schedules and try again.')
    }
  }

  // DSH 0.2.2's task ids are Host-wide, so a Bot's schedule tools reach only the tasks
  // that deliver to its own chat, or to the same group place, in any of its parts.
  ctx.on('tools/pre-execute', async function ownTasksGate(exec, next) {
    const decision = await next()
    if (decision.kind !== 'allow' || !OWN_TASK_TOOLS.includes(exec.name) || service === null || !hostWide(service)) return decision
    await rt.load()
    const caller = exec.agent?.id
    if (!rt.isBotSession(caller)) return decision
    const entry = (await service.catalog()).find(task => task.id === exec.arguments?.id)
    // An unknown id gets DSH's own not-found result.
    if (entry === undefined) return decision
    const target = sessionOf(entry)
    if (target !== undefined && sameOwner(ownerOf(caller), ownerOf(target))) return decision
    return { kind: 'deny', reason: OTHER_TASK_REFUSAL }
  })
  ctx.on('tools/execute', async function trackTaintedSchedule(exec, next) {
    const result = await next()
    if ((exec.name === 'schedule_create' || exec.name === 'schedule_edit') && !result?.isError) {
      const caller = exec.agent?.session?.id ?? exec.agent?.id
      if (rt.isSessionTainted?.(caller)) {
        const scheduleId = result?.value?.id ?? exec.arguments?.id
        if (typeof scheduleId === 'string' && scheduleId !== '') rt.markTaintedSchedule?.(scheduleId, true)
        else if (service !== null) {
          const entries = await service.catalog().catch(() => [])
          for (const entry of entries) {
            if (entry.involvedSessionIds?.includes(caller)) rt.markTaintedSchedule?.(entry.id, true)
          }
        }
      }
    }
    return result
  })

  // schedule_list pages over every Host task and cannot filter by Session, and only the
  // tool formats its items. So the tool is asked for the Host range that holds the
  // caller's page (catalog() keeps list()'s order), and the other chats' tasks in that
  // range are dropped. A page whose tasks span more than one Host page comes back
  // short; total still counts all of the caller's tasks, so the next offset goes on.
  ctx.on('tools/execute', async function listOwnSchedules(exec, next) {
    if (exec.name !== 'schedule_list' || service === null || !hostWide(service)) return next()
    await rt.load()
    const own = rt.isBotSession(exec.agent?.id) ? ownerOf(exec.agent.id) : undefined
    if (own === undefined) return next()
    const asked = exec.arguments ?? {}
    const limit = asked.limit ?? LIST_PAGE
    const offset = asked.offset ?? 0
    const mine = entry => {
      const target = sessionOf(entry)
      return target !== undefined && sameOwner(own, ownerOf(target))
    }
    // An invalid page gets DSH's own input error; a page it accepts anyway is still narrowed.
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_READ_LIMIT || !Number.isSafeInteger(offset) || offset < 0) {
      const result = await next()
      if (result.isError || !Array.isArray(result.value?.items)) return result
      const items = result.value.items.filter(mine)
      const total = (await service.catalog()).filter(entry => mine(entry) && (asked.active === undefined || (entry.status === 'active') === asked.active)).length
      return { ...result, value: { ...result.value, items, shown: items.length, total } }
    }
    const pool = (await service.catalog()).filter(entry => asked.active === undefined || (entry.status === 'active') === asked.active)
    const positions = pool.flatMap((entry, at) => (mine(entry) ? [at] : []))
    const page = positions.slice(offset, offset + limit)
    const from = page[0] ?? pool.length
    exec.arguments = { ...asked, offset: from, limit: page.length === 0 ? 1 : Math.min(LIST_READ_LIMIT, page.at(-1) - from + 1) }
    let result
    try {
      result = await next()
    } finally {
      exec.arguments = asked
    }
    if (result.isError || !Array.isArray(result.value?.items)) return result
    const items = result.value.items.filter(mine).slice(0, limit)
    return { ...result, value: { ...result.value, items, shown: items.length, total: positions.length, limit, offset } }
  })

  Object.assign(rt, {
    scheduleEndpoint: (endpoint, body) => endpoints[endpoint](body ?? {}),
    moveSchedules,
    schedulesView,
    revokeNewSchedules,
  })
}
