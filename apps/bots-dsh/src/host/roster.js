import { grantModelFields, withGrantHold } from './grants.js'
import { carryFilesMirror, filesDenyMirror, filesMirrorState, switchPatch, switchesOf } from '../shared/computer-settings.js'
import { markOf } from '../shared/permission-levels.js'
import { ROLE_MAX } from '../shared/bot-profile.js'
// Roster: creating, changing, and deleting Bots and group chats, the Main Bot role, and
// the first Main Bot of a new team.
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { constants } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { osBlocked } from './folder-access.js'
import { refusal } from './refusal.js'
import { instructionsDigest, unchangedSolverWaiter } from './roles.js'
import { packageAttachment } from '../shared/roles.js'
import { hasSolverSetup } from '../shared/solver-agent.js'
import { CHOOSE_CONCRETE } from '../shared/solver-model.js'
import { SOLVER_DESCRIPTION, SOLVER_ROLE_ID, isWrittenSolverMethod, solverInstructions } from '../shared/solver-method.js'
import { DRAFT_SWEEP_MAX, MAX_AVATAR_IMAGE, ROOM_MAX_MEMBERS, ROOM_MODES, ROOM_NAME_MAX, ROOM_NOTICE_MAX, SECTION_COLORS, SECTION_NAME_MAX, inAlexInstance } from './constants.js'
import { currentColor, isColor, normalize, splitRef, unquote } from './text.js'
import { nameProblem } from '../shared/mentions.js'
import { contextPatch } from '../shared/context-policy.js'
import { commandCapableAgent, crossesHarness, shellHoldModelOf, shellHoldText } from '../shared/routes.js'
import { cleanPetId, shippedPet } from './pets.js'
import { cleanDenyTools, cleanShell, DENY_MAX } from './tool-deny.js'
import { LEGACY_OMNI_DENIALS } from './positions.js'
import { peopleOf } from './people.js'
import { OWN_TOOLS_CREATE_TEXT, OWN_TOOLS_MODEL_TEXT, addsAcpToolDeny, deniesAcpTool } from '../shared/own-tools.js'
import { avatarProblem, isSolverLooks } from '../shared/solver-look-policy.js'
import { LOOK_INVALID, SOLVER_BY_PERSON, SOLVER_WEARS, solverDefaultShape } from '../shared/solver-looks.js'
import { assertSolverAgent, assertSolverAssignment } from './solver-agent.js'
import { openingEvents, OPENING_TURN } from './groups.js'

// A Bot's role: a few words of plain text on one line, shown beside the first Main Bot's
// name in the sidebar and under a Bot's name elsewhere. Line breaks and control
// characters become spaces.
export { ROLE_MAX }
export function cleanRole(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw refusal('A role is a few words of text')
  return value.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, ROLE_MAX)
}

// The kinds of Bot that other Omni plugins add to the team; the sidebar puts them first.
// 'omni' is the Omni Bot the welcome's team step adds: it operates Omni without being a
// Main Bot (Omni's plugin and prompt.js give it what it needs). Deleted, the New menu's Add
// Omni (welcome-dsh) brings it back. 'alex' is the unified sandboxed Alex Harness Bot
// (@automagik/alex-harness-dsh).
export const BOT_KINDS = ['omni', 'genie', 'alex']
export const OMNI_KIND = 'omni'


const BROWSER_GRANT_KINDS = new Set(['post', 'upload', 'download', 'delete', '*'])
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/

const OWN_RULES = 'Where your instructions say otherwise, follow them.'
const writeIn = language => `Write in ${language ?? 'the user\'s language if known; otherwise Chinese'}.`
// The first Main Bot's greeting when the user wrote before it had a model that works.
const AFTER_USER = 'You were just set up as the user\'s Main Bot. The user wrote to you before your model could answer; their message above has no answer yet. Answer it now, and say in one short sentence that you run their Bot team.'

function cleanBrowserGrants(input) {
  if (input === null) return null
  if (!Array.isArray(input) || input.length > 50) throw refusal('Browser grants must be an array of at most 50 entries')
  const grants = []
  const seen = new Set()
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw refusal('Each browser grant must have a site and kinds')
    }
    const until = entry.until
    if (until !== undefined) {
      if (typeof until !== 'number' || !Number.isFinite(until)) {
        throw refusal('Browser grant until must be a future epoch-millisecond timestamp')
      }
      if (until <= Date.now()) continue
    }
    const site = typeof entry.site === 'string' ? entry.site.trim().toLowerCase() : ''
    if (site !== '*' && !HOSTNAME.test(site)) throw refusal('Browser grant site must be * or a hostname')
    if (!Array.isArray(entry.kinds) || entry.kinds.length === 0
      || entry.kinds.some(kind => typeof kind !== 'string' || !BROWSER_GRANT_KINDS.has(kind))) {
      throw refusal('Browser grant kinds must be a non-empty subset of post, upload, download, delete, *')
    }
    const kinds = [...new Set(entry.kinds)].sort()
    const key = `${site}\0${kinds.join('\0')}\0${until ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    grants.push({ site, kinds, ...(until !== undefined ? { until } : {}) })
  }
  return grants
}

// How long a plugin's Main Bot maker (rt.mainBotMaker) may take before the team goes on without it.
export const MAIN_BOT_MAKER_MS = 10_000
const NO_ANSWER = Symbol('no answer from the Main Bot maker')

function storedColor(requested, current) {
  if (requested === undefined) return current
  if (requested === null) return undefined
  const color = currentColor(requested)
  return isColor(color) ? color : current
}

export function install(rt) {
  const { ctx, defaults, state } = rt

  let bootstrapping = null

  // The team folder is Omni's own: deleted, it is made again before a Session needs it.
  async function keepTeamFolder() {
    const team = rt.teamFolder()
    if (team !== undefined) await mkdir(team, { recursive: true }).catch(error => rt.warn('omni-ui: team folder %s not made again: %s', team, error))
    return team
  }

  async function publishWorkspace(id) {
    state.workspaceId = id
    rt.dropAllShellGrants?.()
    await rt.save()
  }

  async function ensureWorkspace(guard, allocation) {
    const workspaceId = state.workspaceId
    if (workspaceId && ctx.workspaceRegistry.get?.(workspaceId)) {
      await keepTeamFolder()
      return workspaceId
    }
    const path = rt.defaultTeamFolder()
    let blocked
    await mkdir(path, { recursive: true }).catch(error => { if (!osBlocked(error)) throw error; blocked = error })
    await rt.checkFolderAccess?.(path, blocked, { cached: true })
    let workspace = await ctx.workspaceRegistry.resolveByPath(path)
    if (workspace == null) {
      guard?.()
      workspace = await ctx.workspaceRegistry.create(path, 'Omni')
    }
    guard?.()
    if (allocation === undefined) await publishWorkspace(workspace.id)
    else allocation.pendingWorkspace = { id: workspace.id, previousId: workspaceId }
    return workspace.id
  }

  async function ptcPresetIds(rows) {
    const presets = ctx.get?.('agentPresets')
    if (typeof presets?.compositionInventory === 'function') {
      try {
        const inventory = await presets.compositionInventory()
        return new Set((Array.isArray(inventory) ? inventory : [])
          .filter(entry => (entry?.rows ?? []).some(row => row?.enabled !== false
            && (row?.moduleName === '@deepseek-ai/dsh-tool-executor-ptc' || row?.entryId === 'tool-executor-ptc')))
          .map(entry => entry.id))
      } catch {
        // The id-shape fallback below still keeps the deterministic order.
      }
    }
    return new Set(rows.map(row => row.id).filter(id => /(?:^|[-_])ptc(?:[-_]|$)/i.test(id)))
  }

  async function listUsablePresets() {
    const presets = ctx.get?.('agentPresets')
    if (presets === undefined) return []
    try {
      const listed = await presets.list?.()
      return (Array.isArray(listed) ? listed : []).filter(preset => preset?.broken === undefined)
    } catch (error) {
      rt.warn('ds-bot: the agent presets could not be listed; the Session keeps DSH\'s default: %s', error?.message ?? error)
      return []
    }
  }

  // The preset a Bot asks for a native DSH Bot (create_bot kind "dsh"), checked against
  // the presets this DSH serves; the refusal names them, so the caller can pick one.
  async function nativeBotPreset(id) {
    const ids = (await listUsablePresets()).map(preset => preset.id)
    if (typeof id === 'string' && ids.includes(id)) return id
    const named = typeof id === 'string' && id.trim() !== '' ? `There is no preset named ${id} in this DSH` : 'A native DSH Bot needs a preset'
    throw refusal(ids.length === 0 ? `${named}, and this DSH lists no presets to choose from.`
      : `${named}. Choose one of: ${ids.join(', ')}.`)
  }

  async function checkedPreset(id) {
    const served = await listUsablePresets()
    if (!served.some(preset => preset.id === id)) throw refusal(`The preset ${id} is not available in this DSH`)
    return id
  }

  // Under the PTC preset (DSH Desktop's default) a model may call only run_code, which
  // turns down the group_relay call that a group chat's Session is given. A Session
  // keeps the preset it is made with, so a group Session stays on the standard preset,
  // where group_relay is directly callable — or falls back to any usable non-PTC preset
  // when standard is unavailable (#2961). A Bot's own chat uses `state.prefs.defaultBotPreset`
  // when configured (#3057), otherwise inherits DSH's default.
  async function botPreset(profile, { group = false } = {}) {
    // Both ask for no preset whatever the service answers, so a missing or failing
    // preset service still makes their Session (fix-first #1438).
    if (profile === null) return {} // Adopted default DSH preset, not the team's standard.
    const teamDefault = !group && profile === undefined && typeof state.prefs?.defaultBotPreset === 'string' && state.prefs.defaultBotPreset !== ''
      ? state.prefs.defaultBotPreset
      : undefined
    if (profile === undefined && !group && teamDefault === undefined) return {}
    const presets = ctx.get?.('agentPresets')
    if (presets === undefined) return {}
    const served = await listUsablePresets()
    if (profile !== undefined) {
      if (!served.some(preset => preset.id === profile)) throw refusal(`The preset ${profile} is not available in this DSH`)
      return { agentPreset: profile }
    }
    if (teamDefault !== undefined) {
      if (served.some(preset => preset.id === teamDefault)) return { agentPreset: teamDefault }
      rt.warn('ds-bot: the default agent preset for new Bots "%s" cannot be used; keeping DSH\'s default', teamDefault)
      return {}
    }
    if (served.some(preset => preset.id === 'standard')) return { agentPreset: 'standard' }
    if (served.length === 0) return {}
    const ptc = await ptcPresetIds(served)
    const nonPtc = served.find(preset => !ptc.has(preset.id))
    return nonPtc ? { agentPreset: nonPtc.id } : {}
  }

  // A write refusal is a note, not a reason to move a Session. Check read/enter access
  // afresh even when a successful write probe is cached.
  async function sessionFolderUsable(path) {
    await rt.checkFolderAccess?.(path, undefined, { cached: true })
    try {
      await access(path, constants.R_OK | constants.X_OK)
    } catch (error) {
      if (osBlocked(error)) await rt.checkFolderAccess?.(path, error)
      return false
    }
    return rt.isFolder(path)
  }

  // `dir` is a working folder outside the team workspace. Such a Session is made by cwd
  // alone, so it joins no DSH workspace and the user's own project lists stay as they are —
  // unless the folder is already registered as a workspace, which it then joins (#710).
  async function createSession(title, { dir, profile, group = false, botId, readScopeSource, continueReadScope = false, guard, allocation, opening = false } = {}) {
    guard?.()
    // A Bot's tools run here too; while another dsh holds the team, a new Session would
    // belong to no saved Bot.
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw refusal(readOnly)
    const usable = dir !== undefined && await sessionFolderUsable(dir)
    if (dir !== undefined && !usable) rt.warn('ds-bot: the working folder %s is unavailable; %s starts in the team workspace', dir, title)
    const known = usable ? await ctx.workspaceRegistry.resolveByPath(dir) : undefined
    const workspaceId = usable ? undefined : await ensureWorkspace(guard, allocation)
    let place = known !== undefined ? { workspaceId: known.id } : usable ? { cwd: dir } : { workspaceId }
    let blockedFolder = !usable && rt.folderWarning?.(dir) ? dir : undefined
    if (!usable) {
      const team = ctx.workspaceRegistry.get?.(workspaceId)?.path
      if (team !== undefined && !await sessionFolderUsable(team)) {
        blockedFolder ??= rt.folderWarning?.(team) ? team : undefined
        const fallback = rt.defaultTeamFolder()
        await mkdir(fallback, { recursive: true })
        if (!await sessionFolderUsable(fallback)) {
          throw refusal('The team workspace is unavailable. Allow Automagik to read and enter it before starting a session.')
        }
        place = { cwd: fallback }
      }
    }
    const preset = await botPreset(profile, { group })
    const reserved = readScopeSource === undefined ? undefined
      : await rt.reserveReadScope(readScopeSource, { continuation: continueReadScope, guard })
    if (allocation !== undefined) allocation.reserved = reserved
    rt.assertShellChoice?.(undefined, botId)
    guard?.()
    if (opening) {
      const opened = await createOpenedSession(place, preset, finish)
      if (opened !== undefined) return opened
    }
    const { sessionId } = await ctx.sessionController.create({
      ...place, ...preset, ...(reserved === undefined ? {} : { sessionId: reserved }),
    })
    await finish(sessionId)
    return opening ? { sessionId, opened: false } : sessionId

    async function finish(id) {
      if (allocation !== undefined) allocation.id = id
      if (reserved !== undefined && id !== reserved) throw refusal('DSH did not use the Session reserved for the file-tool folder.')
      // A guarded create can use a new workspace before the team takes it. Keep a
      // workspace chosen by another action while this Session was being allocated.
      const pendingWorkspace = allocation?.pendingWorkspace
      if (pendingWorkspace !== undefined && state.workspaceId === pendingWorkspace.previousId) {
        guard?.()
        await publishWorkspace(pendingWorkspace.id)
      }
      if (blockedFolder) rt.sessionFolderWarnings?.set(id, blockedFolder)
      const agent = await rt.resolveAgent(id)
      await ctx.sessionTitle.rename(agent.session, title)
    }
  }

  let warnedBlankRoom = false
  async function createOpenedSession(place, preset, finish) {
    // Match the pinned SessionController's agent composition, as its fork does.
    // This controller field is not a public API. Older controllers still create rooms.
    const agents = ctx.sessionController.agents
    const registry = ctx.get?.('agents')
    if (typeof agents?.composeAgent !== 'function' || typeof agents?.agentOptions !== 'function' || typeof registry?.create !== 'function') {
      if (!warnedBlankRoom) rt.warn('omni-ui: rooms open blank: DSH has no seeded create')
      warnedBlankRoom = true
      return undefined
    }
    const workspace = place.workspaceId === undefined ? undefined : ctx.workspaceRegistry.get(place.workspaceId)
    const cwd = workspace?.path ?? place.cwd
    if (cwd === undefined) throw refusal('The team workspace is unavailable.')
    const composition = await agents.composeAgent(preset.agentPreset)
    await mkdir(cwd, { recursive: true })
    const sessionId = `session-${randomUUID()}`
    let handle
    try {
      handle = await registry.create({
        sessionId,
        seed: openingEvents(0),
        agentOptions: agents.agentOptions(),
        meta: { cwd, ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }) },
        setup: composition.setup,
      })
      if (workspace !== undefined) await workspace.attachSession(sessionId)
      await finish(sessionId)
      return { sessionId, opened: true }
    } catch (error) {
      // The caller cannot archive an ID it never received. The factory cleans up
      // its own handle if initialization fails, but its durable log may exist.
      try {
        await ctx.workspaceRegistry.archiveSession(sessionId)
      } catch (cleanupError) {
        if (cleanupError?.name !== 'WorkspaceUnknownSessionError') {
          rt.warn('omni-ui: archiving the failed room Session %s failed: %s', sessionId, cleanupError)
        }
      } finally {
        try {
          await handle?.dispose()
        } catch (cleanupError) {
          rt.warn('omni-ui: releasing the failed room Session %s failed: %s', sessionId, cleanupError)
        }
        rt.sessionFolderWarnings?.delete(sessionId)
      }
      throw error
    }
  }

  function cleanAvatar(input) {
    if (input === null || typeof input !== 'object') return undefined
    const avatar = {}
    if (typeof input.shape === 'string' && /^[a-z][\w-]{0,31}$/.test(input.shape)) avatar.shape = input.shape
    if (typeof input.image === 'string') {
      if (!/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(input.image)) throw refusal('Avatar images must be PNG, JPEG, WebP, GIF, or SVG')
      if (input.image.length > MAX_AVATAR_IMAGE) throw refusal('Avatar image is too large')
      avatar.image = input.image
    }
    // A pet (pets.js) the team keeps or ships; a photo, set after it, wins.
    const pet = input.pet
    if (avatar.image === undefined && pet !== null && typeof pet === 'object' && ['builtin', 'team'].includes(pet.source) && cleanPetId(pet.id) && [1, 2].includes(pet.version)) {
      avatar.pet = shippedPet({ source: pet.source, id: pet.id, version: pet.version, ...(pet.sleep === true ? { sleep: true } : {}),
        ...(pet.source === 'team' && typeof pet.rev === 'string' && /^[a-f0-9]{16}$/.test(pet.rev) ? { rev: pet.rev } : {}) })
    }
    return Object.keys(avatar).length > 0 ? avatar : undefined
  }

  // A new Bot or group is written only after its Session is made, several awaits after
  // its name was checked. The name is held from the check until the create ends, so a
  // create or rename that runs meanwhile cannot take it too.
  const held = { bot: new Set(), room: new Set() }
  const heldSessions = new Set()
  const isHeld = (kind, name) => held[kind].has(normalize(name))
  // Bots whose deletion has begun but whose record is still in the team (deleteBot waits
  // on their Sessions first). A group change counts them as gone, whichever call goes on
  // first, so it never adds one back or reports it added (#366).
  const deleting = new Set()
  const restoring = new Set()
  rt.botDeleting = id => deleting.has(id) || restoring.has(id)
  const isLive = id => rt.botOf(id) !== undefined && !deleting.has(id)
  // Each deleteBot still running, by Bot. A second call for the same Bot gets that one,
  // so it ends with it (#376): see deleteBot.
  const deletions = new Map()
  rt.waitForBotDeletion = id => deletions.get(id)?.catch(() => {})
  // What other modules clear of a Bot as it is deleted (btw cards, side chats). They run
  // inside deleteBot, after its checks, after the Bot left its groups and after its
  // Sessions were released, so a refused deletion, or one whose release fails, clears
  // nothing (#366, #376), and no wait of theirs comes before the Bot is out.
  const deleteSteps = []
  const beforeBotDelete = (step) => { deleteSteps.push(step) }
  async function holdName(kind, name, work) {
    const key = normalize(name)
    if (key === '') return work()
    held[kind].add(key)
    try {
      return await work()
    } finally {
      held[kind].delete(key)
    }
  }
  const botNameTaken = name => rt.findBot(name) !== undefined || isHeld('bot', name)

  const freshName = (base) => {
    const stem = base.slice(0, 34)
    if (!botNameTaken(stem)) return stem
    let index = 2
    while (botNameTaken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  function cleanSectionName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX)
    if (next === '') throw refusal('Enter a section name')
    if ((state.sections ?? []).some(sec => sec.id !== selfId && normalize(sec.name) === normalize(next))) {
      throw refusal(`Another section is already called "${next}"`)
    }
    return next
  }

  function freshSectionName(base = 'New section') {
    const stem = unquote(base).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX - 4) || 'New section'
    const taken = name => (state.sections ?? []).some(sec => normalize(sec.name) === normalize(name))
    if (!taken(stem)) return stem
    let index = 2
    while (taken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  // Resolves a section by id (`sectionId`) or by name/id (`section`, creating one when
  // a new name is given); `null` or an empty string clears the entry's section.
  function resolveSectionInput({ section, sectionId }, { allowCreate = true } = {}) {
    if (section === undefined && sectionId === undefined) return undefined
    const raw = section !== undefined ? section : sectionId
    if (raw === null || raw === '' || /^(none|null|无|未分组)$/i.test(String(raw).trim())) return null
    const list = (state.sections ??= [])
    const byId = list.find(sec => sec.id === raw)
    if (byId !== undefined) return byId.id
    if (section === undefined) throw refusal('Unknown section')
    const byName = list.find(sec => normalize(sec.name) === normalize(raw))
    if (byName !== undefined) return byName.id
    const clean = cleanSectionName(raw)
    if (!allowCreate) return clean
    const created = { id: `sec-${randomUUID().slice(0, 8)}`, name: clean }
    list.push(created)
    return created.id
  }

  // `pickModel` leaves the model to the user: the chat opens on a model card, and the
  // greeting waits until a model is chosen. So does a Bot made when no model it can
  // run on is served.
  async function createBot(options, { readScopeSource = rt.callerSessionId?.(), preparedModel } = {}) {
    const leave = rt.enterOwnership?.() ?? (() => {})
    try {
      const cleanName = String(options.name ?? '').trim().slice(0, 40)
      const problem = nameProblem(cleanName)
      if (problem !== undefined) throw refusal(problem)
      if (botNameTaken(cleanName)) throw refusal(`A Bot named ${cleanName} already exists`)
      const existing = options.existingSessionId
      if (existing === undefined) return await holdName('bot', cleanName, () => buildBot(cleanName, options, readScopeSource, preparedModel))
      if (typeof existing !== 'string' || !existing.trim()) throw refusal('An existing Session needs its id')
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) throw refusal(readOnly)
      if (heldSessions.has(existing) || rt.botOf(existing) || rt.roomOf(existing) || rt.selfOf(existing) || rt.agentOf?.(existing)) throw refusal('Session already belongs to the team')
      heldSessions.add(existing)
      try {
        return await holdName('bot', cleanName, () => buildBot(cleanName, options))
      } finally {
        heldSessions.delete(existing)
      }
    } finally { leave() }
  }

  // The level a Bot the person makes stores (no creator, no existing Session), verbatim:
  // undefined keeps the existing unset representation when the profile already starts at
  // Workspace; an override is stored when the person's default differs from it. Not
  // rt.newBotPermission() (permissions.js), the display value, which is never undefined.
  function newBotStoredPermission() {
    const personDefault = rt.newBotPermission?.()
    return state.prefs.permission ?? (personDefault !== rt.permissionCatalog?.()?.defaultPreset ? personDefault : undefined)
  }

  const keptReviewer = (reviewerId, id) => typeof reviewerId === 'string' && reviewerId !== '' && reviewerId !== id
    && rt.botOf(reviewerId) !== undefined

  function createLook({ role = '', instructions = '', kind: requestedKind, reviewerId, createdBy, copyOf, solverCopy, ...rest }, id) {
    const kind = BOT_KINDS.includes(requestedKind) ? requestedKind : undefined
    const next = { role: cleanRole(role), instructions: String(instructions).trim(),
      ...(kind === undefined ? {} : { kind }), ...(keptReviewer(reviewerId, id) ? { reviewerId } : {}),
      ...(solverCopy ? { roles: [solverCopy.pin] } : {}) }
    if ((createdBy !== undefined || rt.agentCaller?.()) && isSolverLooks(next)) throw refusal(SOLVER_BY_PERSON)
    if (copyOf !== undefined || !Object.hasOwn(rest, 'avatar') || rest.avatar === undefined) return { next }
    const avatar = cleanAvatar(rest.avatar)
    if (avatar === undefined) throw refusal(isSolverLooks(next) ? SOLVER_WEARS : LOOK_INVALID)
    const color = storedColor(rest.color, undefined)
    const problem = avatarProblem(next, catalogueAvatar(next, avatar, rest.avatar), color)
    if (problem) throw refusal(problem)
    return { next, avatar }
  }

  // The shared catalogue checks shapes and photos. A Solver pet candidate must also
  // pass the independent host registry and asset check before it can be written.
  function catalogueAvatar(bot, avatar, requested) {
    if (!isSolverLooks(bot) || requested?.pet === undefined) return avatar
    if (avatar?.pet?.source !== 'team' || avatar.image !== undefined) throw refusal(SOLVER_WEARS)
    return { shape: avatar.shape ?? solverDefaultShape(bot.id) }
  }

  async function verifySolverAvatar(bot, avatar) {
    if (!isSolverLooks(bot) || !avatar?.pet) return avatar
    const pet = await rt.studioPetOf?.(avatar.pet.source, avatar.pet.id)
    if (pet?.made !== true) throw refusal(SOLVER_WEARS)
    return { ...avatar, pet: { source: pet.source, id: pet.id, version: pet.version, sleep: true,
      ...(pet.rev ? { rev: pet.rev } : {}) } }
  }

  function assertCaller(createdBy) {
    if (createdBy !== undefined && (rt.botOf(createdBy) === undefined
      || !(rt.isChief(createdBy) || (state.positions !== 1 && rt.isMain(createdBy))))) {
      throw refusal('Only the chief of staff can create Bots. Ask the chief of staff instead.')
    }
  }

  const waitsForSolver = (next, waitingRole) =>
    next.instructions !== '' && ((waitingRole === SOLVER_ROLE_ID && next.role === SOLVER_DESCRIPTION)
      || waitingRole?.hostCopy === true)

  async function resolveCreateModel(next, { model, pickModel, waitingRole, reviewerId, solverModelChoice }) {
    const strictChoice = solverModelChoice || (waitingRole === SOLVER_ROLE_ID && reviewerId !== undefined
      && next.role === SOLVER_DESCRIPTION && isWrittenSolverMethod(next.instructions))
    if (strictChoice && !model) throw refusal(CHOOSE_CONCRETE)
    const modelRef = model ? await rt.resolveModel(model, { remember: false }).catch(error => {
      if (strictChoice && error?.modelUnavailable) throw refusal(CHOOSE_CONCRETE)
      throw error
    }) : pickModel ? undefined : await rt.defaultBotModel()
    return { modelRef, strictChoice }
  }

  // The first request can create the Main Bot before it creates the requested Bot.
  // Resolve a Solver's model before either allocation and carry that choice through.
  async function prepareCreate(options) {
    const { next, avatar } = createLook(options)
    await verifySolverAvatar(next, avatar)
    if (state.mainBotIds.some(id => rt.botOf(id))) return undefined
    if (!waitsForSolver(next, options.waitingRole) && !hasSolverSetup(next)) return undefined
    const preparedModel = await resolveCreateModel(next, options)
    assertSolverAgent(preparedModel.modelRef)
    return preparedModel
  }

  // The tools a native DSH Bot's new Session serves that its creator's own Session does not.
  // Both surfaces are read before any restriction; one that cannot be read fails closed.
  async function toolsBeyondCreator(id, creator, creatorSessionId, cleanName, preset) {
    const own = await rt.servedToolNames?.(id)
    const creators = await rt.servedToolNames?.(creatorSessionId ?? rt.chatOf(creator.id))
    if (own === undefined || creators === undefined) {
      throw refusal(`The tools of the ${preset} preset could not be compared with ${creator.name}'s, so ${cleanName} was not created. Try again, or ask the person to create it.`)
    }
    return [...own].filter(name => !creators.has(name)).sort()
  }

  async function buildBot(cleanName, options, readScopeSource, preparedModel) {
    const { color, brief = '', createdBy, main = false, avatar, model, effort, workDir, extraDirs, copyOf, existingSessionId, inheritAuto, private: privateInput, shell: shellInput, denyTools: denyToolsInput, section, sectionId, reviewerId, reviewGuard, reviewerMade, waitingRole, solverCopy, solverAuto, dshPreset: dshPresetInput, requestTools, approveTools, creatorSessionId } = options
    if (existingSessionId !== undefined && (createdBy !== undefined || reviewerId !== undefined || reviewGuard !== undefined)) {
      throw refusal('An adopted Session takes no creator or reviewer.')
    }
    // A native DSH Bot (create_bot kind "dsh"): its own chat runs on the preset it names,
    // checked against the presets this DSH serves before a Session exists.
    const nativeCreate = dshPresetInput !== undefined
    if (nativeCreate && (existingSessionId !== undefined || copyOf !== undefined || main || solverCopy !== undefined)) {
      throw refusal('Only a new Bot can be made a native DSH Bot.')
    }
    const dshPreset = nativeCreate ? await nativeBotPreset(dshPresetInput) : undefined
    // Asked to give the new Bot what its creator lacks: only a person's approval can, below.
    const asking = nativeCreate && requestTools === true
    const { next, avatar: startingAvatar } = createLook(options)
    await verifySolverAvatar(next, startingAvatar)
    const { kind } = next
    const waitForSolver = waitsForSolver(next, waitingRole)
    const solverCreate = waitForSolver || hasSolverSetup(next)
    const copyAvatar = copyOf === undefined ? undefined : cleanAvatar(avatar)
    const opener = createdBy === undefined ? undefined : { level: rt.callerLevel?.(), roomId: rt.callerGroup?.() }
    // Checked before the Session exists, so a bad list or shell choice creates no Bot and
    // leaves no orphan.
    const denyTools = cleanDenyTools(denyToolsInput)
    const shell = cleanShell(shellInput)
    const isPrivate = privateInput === true
    // The model is fixed at creation, so a later change of the DSH default leaves it alone.
    const { modelRef, strictChoice } = preparedModel ?? await resolveCreateModel(next, options)
    const checkSolverAgent = () => {
      const source = copyOf === undefined ? undefined : rt.botOf(copyOf)
      const solverSource = hasSolverSetup(source)
      if (solverSource) assertSolverAgent(source.model ?? source.appliedModel)
      if (solverCreate || solverSource) assertSolverAgent(modelRef)
    }
    checkSolverAgent()
    const linkedReviewer = reviewerId === undefined ? undefined : rt.botOf(reviewerId)
    if (strictChoice) {
      if ((reviewerId !== undefined && !linkedReviewer) || model !== modelRef) throw refusal(CHOOSE_CONCRETE)
      await rt.checkSolverModel(modelRef, linkedReviewer)
    }
    if (model) {
      rt.assertRouteAllowed({ name: cleanName, kind }, modelRef, 'create-bot')
      await rt.assertModelAccess(modelRef)
    }
    // A thinking level needs a model to resolve against; with none it would be dropped
    // silently, so the create fails before a Session is made.
    if (effort && modelRef === undefined) throw refusal('Pick a model before choosing a thinking level')
    // An explicit level wins; an explicit Default (null) picks the model's own
    // level; an untouched pick inherits the profile default's level.
    const effortId = modelRef === undefined ? undefined
      : effort === null || effort === '' ? undefined
      : (await rt.resolveEffort(modelRef, effort)) ?? await rt.defaultEffort(modelRef)
    const dir = workDir === undefined || workDir === null ? undefined : await rt.cleanWorkDir(workDir)
    const extras = extraDirs === undefined ? [] : (await rt.cleanExtraDirs?.(extraDirs) ?? [])
    const clash = dir === undefined ? undefined : await rt.privateClash(dir)
    if (clash) throw refusal(`${dir} is in or around the folder of ${clash.name}, a private Bot, so ${cleanName} cannot work there`)
    for (const extra of extras) {
      const extraClash = await rt.privateClash(extra)
      if (extraClash) throw refusal(`${extra} is in or around the folder of ${extraClash.name}, a private Bot, so ${cleanName} cannot work there`)
    }
    // A Bot created private is a new private-folder Bot: it needs a folder of its own and
    // cannot be the Main Bot, and the same overlap checks an update runs apply here before a
    // Session exists. It starts without a shell unless the caller explicitly gives it one.
    if (isPrivate) {
      if (main) throw refusal(`${cleanName} cannot be a Main Bot and private`)
      await rt.checkPrivacyChange({ id: 'new-bot', name: cleanName, private: false, workDir: dir, extraDirs: extras }, { flag: true, moving: true, workDir: dir, extraDirs: extras })
    }
    if (!main && (section !== undefined || sectionId !== undefined)) resolveSectionInput({ section, sectionId }, { allowCreate: false })
    // A Bot made by another Bot takes its creator's level, before its Session is made; else
    // the team default. A Session adopted from a host keeps its own.
    const creator = rt.botOf(createdBy)
    // A Bot another Bot makes also keeps that creator's shell fence: a shell-less Bot must
    // not give itself one by spawning a Bot that has it. Only the user turns it back on.
    // A native DSH Bot made with request_tools leaves the fence to the person's approval below.
    const fenceCarried = shell === undefined && !isPrivate && creator?.shell === false
    const shellOff = shell === undefined ? isPrivate || (fenceCarried && !asking) : shell === false
    // A command-capable agent runs its tools outside this plugin, so a Bot without a shell
    // cannot be paired with it: the fence would not reach the agent. Refuse before a Session
    // exists, with the way out.
    if (shellOff && commandCapableAgent(modelRef)) {
      throw refusal(`${cleanName} has no shell, so it cannot run on ${String(modelRef).split('/')[0]}, `
        + 'whose own tools can run commands. Pick a model that uses DeepSeek Harness\'s tools, or turn its shell on.')
    }
    const copied = rt.botOf(copyOf)
    const source = creator ?? (filesMirrorState(copied) === 'on' ? undefined : copied)
    const carried = Array.isArray(source?.denyTools) ? source.denyTools : []
    let denied = asking || carried.length === 0 ? denyTools : cleanDenyTools([...new Set([...carried, ...(denyTools ?? [])])])
    let filesMirror = asking ? undefined : carryFilesMirror(source, denied, denyTools)
    // A native DSH Bot never comes out crippled without saying so: with tools to withhold
    // and no choice made, the chief of staff is told its two ways before a Session exists.
    const undecided = withheld => refusal(`${cleanName} would not get these tools, because ${creator.name} does not have them: ${withheld.join(', ')}. `
      + 'Call create_bot again with request_tools: true to ask the person to give them on an approval card, '
      + 'or with request_tools: false to create it without them. Nothing was created.')
    const fenceNames = fenceCarried ? ['a shell'] : []
    if (nativeCreate && creator !== undefined && requestTools === undefined && (carried.length > 0 || fenceCarried)) {
      throw undecided([...carried, ...fenceNames])
    }
    if (asking && typeof approveTools !== 'function' && (carried.length > 0 || fenceCarried)) {
      throw refusal(`Giving ${cleanName} tools its creator does not have needs the person's approval, and there is no way to ask for it here, so nothing was created.`)
    }
    // A Bot that denies acp_tool cannot start on a model that runs its own tools (#2026), the
    // team default included. A list carried from the creator says so in the refusal.
    if (modelRef) {
      rt.assertOwnToolsModel?.({}, { next: modelRef, denyTools: denied },
        { text: carried.includes('acp_tool') ? OWN_TOOLS_CREATE_TEXT : OWN_TOOLS_MODEL_TEXT })
    }
    const personPermission = newBotStoredPermission()
    const permission = existingSessionId !== undefined ? undefined
      : creator !== undefined ? rt.inheritedPermission(creator, opener) ?? state.prefs.permission
        : personPermission
    if (existingSessionId === undefined && createdBy !== undefined && readScopeSource === undefined) rt.assertNoConfiguredReadScope()
    // A host adapter may already own a configured root Session. Adopt it without creating
    // another Session or moving its workspace; this option is internal, not a user payload.
    let id = existingSessionId
    if (existingSessionId !== undefined) {
      if (denyTools) await rt.assertDenyTools(id, denyTools)
      const agent = await rt.resolveAgent(id)
      if (agent?.session?.id !== id) throw refusal('The existing Session could not be resolved')
      createLook(options, id)
      resolveSectionInput({ section, sectionId }, { allowCreate: false })
      await ctx.sessionTitle.rename(agent.session, cleanName)
      await rt.skillLibrary?.clearOrphan(id)
    }
    let bot
    let copyPublished = false
    const allocation = {}
    let sectionsBefore
    let resolvedSecId
    try {
      checkSolverAgent()
      if (id === undefined) {
        const guard = () => {
          assertCaller(createdBy)
          createLook(options)
          checkSolverAgent()
        }
        id = await createSession(cleanName, { dir, profile: nativeCreate ? dshPreset : options.agentPreset ?? options.preset, readScopeSource, guard, allocation })
        // Check the new Session's own tool surface before publishing its Bot.
        if (denyTools) await rt.assertDenyTools(id, denyTools)
        if (nativeCreate && creator !== undefined) {
          // Effective capability, not a raw list: the preset may serve tools the creator's
          // own Session has no way to reach (a plugin manager). Those are withheld like the
          // creator's own denials, so no route makes the new Bot more capable than it.
          const gained = await toolsBeyondCreator(id, creator, creatorSessionId, cleanName, dshPreset)
          const withheld = [...new Set([...carried, ...gained])].filter(name => !(denyTools ?? []).includes(name))
          if (withheld.length > 0 || fenceCarried) {
            if (requestTools === undefined) throw undecided([...withheld, ...fenceNames])
            if (asking) {
              if (typeof approveTools !== 'function') throw refusal(`Giving ${cleanName} tools its creator does not have needs the person's approval, and there is no way to ask for it here, so nothing was created.`)
              await approveTools({ name: cleanName, creator: creator.name, preset: dshPreset, tools: withheld, shell: fenceCarried, ...(dir === undefined ? {} : { folder: dir }) })
              assertCaller(createdBy)
            } else if (gained.length > 0) {
              denied = cleanDenyTools([...new Set([...(denied ?? []), ...gained])])
              filesMirror = carryFilesMirror(source, denied, denyTools)
            }
          }
        }
      }
      sectionsBefore = new Set((state.sections ?? []).map(sec => sec.id))
      assertCaller(createdBy)
      if (strictChoice) await rt.checkSolverModel(modelRef, linkedReviewer)
      checkSolverAgent()
      const { next, avatar: checkedAvatar } = createLook(options, id)
      const savedAvatar = await verifySolverAvatar(next, copyOf !== undefined ? copyAvatar
        : checkedAvatar ?? (isSolverLooks(next) ? { shape: solverDefaultShape(id) } : undefined))
      resolvedSecId = !main ? resolveSectionInput({ section, sectionId }) : undefined
      const savedColor = storedColor(color, undefined)
      bot = {
        id,
        name: cleanName,
        role: next.role,
        advanced: false,
        // A color is only stored when the user picks one; otherwise the id picks it.
        ...(savedColor === undefined ? {} : { color: savedColor }),
        ...(savedAvatar ? { avatar: savedAvatar } : {}),
        ...(modelRef ? { model: modelRef } : {}),
        ...(effortId ? { effort: effortId } : {}),
        ...(dir ? { workDir: dir } : {}),
        ...(extras.length > 0 ? { extraDirs: extras } : {}),
        ...(permission ? { permission } : {}),
        // The host runs an adopted Session, so the Bot never moves to a fresh part (parts.js).
        ...(existingSessionId !== undefined ? { sessionPinned: true } : {}),
        // What a team member brought in by its own plugin is for (omni: Omni's channels).
        ...(kind === undefined ? {} : { kind }),
        // A native DSH Bot made by create_bot: its Sessions run on the preset it was given.
        ...(nativeCreate ? { kind: 'dsh', profile: dshPreset } : {}),
        // A private-folder Bot. Its shell defaults to off; changing `private` later never
        // changes a stored Bot's shell (updateBot).
        ...(isPrivate ? { private: true } : {}),
        // Every new Bot states its capability. Readers still treat an absent field (a Bot
        // saved before this existed) as a shell, so nothing is migrated.
        shell: !shellOff,
        // The tools this Bot never gets, enforced on every Session it speaks from.
        ...(denied ? { denyTools: denied } : {}),
        ...(filesMirror ? { filesMirror } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        // The Bot that reviews a Solver's work (the New Solver dialog's choice). Cosmetic: only
        // the "unreviewed" mark reads it (review-mark.js); it grants and refuses nothing.
        ...(next.reviewerId === undefined ? {} : { reviewerId: next.reviewerId, ...(reviewerMade === true ? { reviewerMade: true } : {}) }),
        // The person's review guard (review-guard.js): only with that reviewer kept, and only from the
        // person's create-bot (the New Solver tick) or a copy of a guarded Solver.
        ...(reviewGuard === true && next.reviewerId !== undefined ? { reviewGuard: true } : {}),
        ...(solverAuto === true && createdBy === undefined
          && (next.role === SOLVER_DESCRIPTION || solverCopy || (copyOf && rt.botOf(copyOf)?.solverAuto === true))
          ? { solverAuto: true } : {}),
        instructions: next.instructions,
        ...(next.roles ? { roles: next.roles } : {}),
        ...(waitForSolver ? { waitingRole: {
          id: SOLVER_ROLE_ID, instructions: instructionsDigest(next.instructions), role: next.role,
        } } : {}),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
        capabilities: [],
      }
      rt.coverNewOmni?.(bot)
      if (!solverCopy) state.bots[id] = bot
      if (main) state.mainBotIds.push(id)
      const original = rt.botOf(copyOf)
      const language = rt.uiLanguage?.()
      // The kickoff arrives as a user message, so it outranks the Bot's instructions
      // unless it gives way to them, and it names no tool those instructions may rule out.
      const kickoff = main
        ? `You were just set up as the user's Main Bot. Greet the user in one or two short messages: say you will run their Bot team and that they can come to you for anything that needs a decision. Then ask in one short question what they want the team to help with first. ${writeIn(language)}`
        : original
          ? `The user just made you as a copy of ${original.name}: same job, fresh memory. Greet the user in one short message, then ask in one short question what this copy should focus on.`
          : creator
            ? `${creator.name} just created you for the user.${brief ? ` Why you exist: ${brief}` : ''}\nGreet the user in one short message, then ask in one short question where to start. Keep it brief.`
            : brief
              ? `The user just created you and sent this first message:\n\n${brief}\n\nIntroduce yourself in one short line, then help with it.`
              : 'The user just created you. Greet the user in one short message, then ask in one short question what you should focus on.'
      const opening = `${kickoff}\n${OWN_RULES}`
      const text = !main && language ? `${opening}\nWrite in ${language}.` : opening
      rt.reviewCreated?.(bot, Boolean(brief) && !main && !original && creator === undefined)
      const greeting = { text, from: createdBy ?? null, ...(main ? { main: true } : {}) }
      // The Bot is saved by now; a failure here must not archive it in the catch below.
      const saveBot = async () => {
        rt.coverNewOmni?.(bot)
        if (main && rt.canCommitFirstChief?.()) {
          await rt.commitFirstChief(id, () => { copyPublished = true })
          return
        }
        if (solverCopy) {
          const check = () => {
            checkSolverAgent()
            solverCopy.check(bot)
            if (rt.botOf(id)) throw refusal('Session already belongs to the team')
          }
          // A copy with custom instructions requires the verified role before
          // it can enter the roster or schedule a greeting.
          await rt.saveCopy(team => {
            check()
            team.bots[id] = structuredClone(bot)
          }, { beforeCommit: check, afterPublish: (current) => {
            copyPublished = true
            if (current) {
              state.bots[id] = bot
              rt.indexSessions()
            }
          } })
        } else {
          await rt.save()
        }
        if (waitForSolver) rt.solverSettle?.armTimer()
      }
      const scopeTools = () => (rt.resolveLiveAgent !== undefined
        ? rt.resolveLiveAgent(id).then(agent => { if (agent !== undefined) rt.hideBotUnusedTools?.(agent) })
        : rt.resolveAgent(id))
        .catch(error => rt.warn('omni-ui: scoped tools for %s not applied: %s', cleanName, error))
      // A host-owned conversation already has its own history and turn source. Adoption
      // adds only its team identity, never a greeting or a deferred model turn.
      if (existingSessionId !== undefined) {
        await saveBot()
        await scopeTools()
        return bot
      }
      // A Bot about to greet whose level did not hold is not kept: the catch below takes
      // it back, so it never greets on a level wider than the one it was given. One whose
      // greeting waits for a model starts nothing yet (the first Main Bot, which the team
      // view needs, or a copy whose model is not served): its level is checked when the
      // greeting is let go.
      if (modelRef === undefined) {
        await rt.applyPermission(bot, id)
          .catch(error => rt.warn('ds-bot: permission for %s not applied: %s', cleanName, error))
      } else {
        await rt.applyPermission(bot, id, undefined, undefined, { start: true })
      }
      if (denied || shellOff) {
        await rt.applyToolDeny(bot)
          .catch(error => rt.warn('ds-bot: the restricted tools of %s not applied: %s', cleanName, error))
      }
      if (modelRef === undefined) {
        bot.kickoff = greeting
        await saveBot()
        // The Session was resolved before the Bot existed, so its scoped tools land now.
        await scopeTools()
        return bot
      }
      await saveBot()
      if (inheritAuto !== undefined && existingSessionId === undefined) await rt.markInherited?.(bot, inheritAuto.route)
      await scopeTools()
      // The greeting runs on the Bot's own model, once its provider is registered.
      void rt.waitForModel(bot)
        .then(() => rt.applyModel(bot).then(() => false, (error) => {
          rt.warn('ds-bot: model for %s not applied: %s', cleanName, error)
          return true
        }))
        // At Full access with its coding CLI model not served, or not selected just above: no
        // greeting on another model.
        .then(unselected => rt.assertNotOffCli(bot, rt.chatOf(bot.id), undefined, { unselected }))
        .then(() => sendKickoff(bot, greeting), error => rt.warn('ds-bot: %s does not greet: %s', cleanName, error?.message ?? error))
      return bot
    } catch (error) {
      id ??= allocation.id
      // Once a copy is published, its Session must survive an unconfirmed directory sync.
      if (copyPublished || (solverCopy && rt.botOf(id) !== undefined)) throw error
      const { reserved } = allocation
      if (id === undefined) {
        if (reserved !== undefined) await forgetReadScopes([reserved], cleanName)
        throw error
      }
      // The Bot's Session was already made: archive it instead of leaving an orphan.
      delete state.bots[id]
      rt.dropGrantsForBot?.(id)
      rt.dropGrantsForSession?.(id)
      state.mainBotIds = state.mainBotIds.filter(other => other !== id)
      rt.chatOwners.delete(id)
      if (resolvedSecId !== undefined && !sectionsBefore.has(resolvedSecId)
        && !Object.values(state.bots).some(bot => bot.sectionId === resolvedSecId)
        && !Object.values(state.rooms).some(room => room.sectionId === resolvedSecId)
        && !Object.values(state.agents).some(agent => agent.sectionId === resolvedSecId)) {
        state.sections = state.sections.filter(sec => sec.id !== resolvedSecId)
      }
      // A save that another change queued meanwhile still carries this Bot; a later
      // one writes the team without it.
      if (!solverCopy) void rt.save().catch(() => {})
      if (existingSessionId === undefined) {
        let archived = false
        try {
          await ctx.workspaceRegistry.archiveSession(id)
          archived = true
        } catch (archiveError) {
          rt.warn('ds-bot: archiving the Session for %s failed: %s', cleanName, archiveError)
        }
        rt.sessionFolderWarnings?.delete(id)
        // If the Session survived a failed archive, keep the scope it uses.
        if (reserved !== undefined && (archived || reserved !== id)) await forgetReadScopes([reserved], cleanName)
      }
      throw error
    }
  }

  // Greetings sent, by Bot: one whose turn a key, a sign-in or a balance stops is held
  // again (turns.js), to go out once the user has fixed that.
  const sentKickoffs = new Map()
  function sendKickoff(bot, greeting) {
    sentKickoffs.set(bot.id, greeting)
    const text = greeting.afterUser ? `${AFTER_USER} ${writeIn(rt.uiLanguage?.())}\n${OWN_RULES}` : greeting.text
    void rt.deliver({ fromId: greeting.from ?? undefined, toId: bot.id, text, role: 'kickoff' })
      .catch(error => rt.warn('omni-ui: kickoff failed: %s', error))
  }

  // A held greeting goes out once its Bot has a model, on that model once its provider
  // is registered. False while the Bot has none.
  const releasing = new Set()
  async function releaseKickoff(bot) {
    const greeting = bot.kickoff
    if (greeting === undefined || !bot.model) return false
    delete bot.kickoff
    releasing.add(bot.id)
    await rt.save().catch((error) => { releasing.delete(bot.id); throw error })
    const send = () => { releasing.delete(bot.id); sendKickoff(bot, greeting) }
    void rt.waitForModel(bot).then(send, send)
    return true
  }

  // A greeting on its way to a Bot: released and waiting for its model, or sent to its
  // chat and not yet taken up by a turn there (resume.js notes what no turn took up).
  const greetingOut = botId => releasing.has(botId)
    || (rt.unreadOf?.(rt.chatOf(botId)) ?? []).some(args => args.role === 'kickoff')

  function holdKickoffAgain(botId) {
    const bot = rt.botOf(botId)
    const greeting = sentKickoffs.get(botId)
    sentKickoffs.delete(botId)
    if (bot === undefined || greeting === undefined || bot.kickoff !== undefined) return
    // "You are the Main Bot" must not go out after a demotion.
    if (greeting.main && !rt.isMain(botId)) return
    bot.kickoff = greeting
    void rt.save().catch(() => {})
  }

  // The user wrote in a Bot's own chat, so a held greeting would only interrupt. The
  // first Main Bot's stays while that Bot has no model it can run on, and a Bot that a
  // key, a sign-in or a balance blocks has none: once it has one, it answers the message
  // first, unless a turn answered it meanwhile (userAnswered). Read from the catalog as
  // last listed, so it is marked before that turn can end.
  function userWrote(botId) {
    const bot = rt.botOf(botId)
    const greeting = bot?.kickoff
    if (greeting === undefined || greeting.afterUser) return
    if (greeting.main && (bot.blocked !== undefined || !rt.isUsable(bot.model))) greeting.afterUser = true
    else delete bot.kickoff
    void rt.save().catch(() => {})
  }

  // A turn that answered the user in a Bot's own chat leaves nothing for a greeting held
  // for that message to answer.
  function userAnswered(botId) {
    const bot = rt.botOf(botId)
    if (bot?.kickoff?.afterUser !== true) return
    delete bot.kickoff
    void rt.save().catch(() => {})
  }

  async function duplicateBot(id) {
    const bot = rt.botOf(id)
    if (bot === undefined) throw refusal('Unknown Bot')
    if (bot.private === true) throw refusal(`${bot.name} is private, so it cannot be copied`)
    if (hasSolverSetup(bot)) assertSolverAgent(bot.model ?? bot.appliedModel)
    const served = (await rt.catalog()).some(entry => entry.ref === bot.model)
    // A folder that went away since leaves the copy in the team workspace.
    const workDir = bot.workDir !== undefined && await rt.isFolder(bot.workDir) ? bot.workDir : undefined
    const extraDirs = (await Promise.all((bot.extraDirs ?? []).map(async dir => (await rt.isFolder(dir) ? dir : undefined)))).filter(Boolean)
    // No await from here to createBot's check, so two copies at once get different names.
    const pin = packageAttachment(bot, SOLVER_ROLE_ID)
    const solverPin = pin?.id === SOLVER_ROLE_ID
    const waiting = bot.waitingRole?.id === SOLVER_ROLE_ID
    const text = bot.instructions ?? ''
    const keepWritten = (waiting || solverPin) && isWrittenSolverMethod(text)
    const generated = keepWritten && unchangedSolverWaiter(bot, state.prefs)
    const regenerate = generated || (solverPin && text.trim() === '')
    const reviewer = typeof bot.reviewerId === 'string' ? rt.botOf(bot.reviewerId)?.name ?? null : null
    const createCopy = solverCopy => createBot({
      name: freshName(`${bot.name} copy`),
      role: bot.role,
      instructions: regenerate ? solverInstructions({ reviewer, dedicated: false }) : bot.instructions,
      ...(regenerate && (generated || solverPin) ? { waitingRole: { hostCopy: true } } : {}),
      solverCopy,
      color: bot.color,
      avatar: bot.avatar,
      model: served ? bot.model : undefined,
      // A copy of a Bot on the model's own default stays on it (null marks the
      // explicit Default pick); else the create would inherit the profile level.
      effort: served ? (bot.effort ?? null) : undefined,
      workDir,
      extraDirs,
      sectionId: bot.sectionId,
      copyOf: bot.id,
      // A copy of a Solver keeps its reviewer (buildBot checks it again), so its review mark
      // reads that reviewer's verdicts, not a fresh-session review it cannot see (#2056).
      ...(typeof bot.reviewerId === 'string' ? { reviewerId: bot.reviewerId } : {}),
      // And its review guard: a copy only narrows, and copying is the person's.
      ...(bot.reviewGuard === true ? { reviewGuard: true } : {}),
      ...(bot.solverAuto === true ? { solverAuto: true } : {}),
      // A copy keeps a shell the original was denied: the copy is new, but taking a
      // capability away here would not be the user's choice either.
      ...(bot.shell === false ? { shell: false } : {}),
    })
    if ((waiting || solverPin) && !regenerate && !keepWritten) return rt.withSolverCopy(bot, createCopy)
    const copy = await createCopy()
    if (solverPin) {
      try {
        await rt.attachRole(copy.id, SOLVER_ROLE_ID)
      } catch {
        // A proven written method already serves this copy. If marked, it can settle later.
      }
    }
    return copy
  }

  // Pocket, Solver identity, and chief/Bot commits take the model-change slot exclusively.
  // Desktop owner picks can still validate concurrently. A nested switchRoute uses its update's slot.
  const modelChanges = new Map()
  const modelChange = new AsyncLocalStorage()
  async function withModelChange(id, run, exclusive = false) {
    const parent = modelChange.getStore()
    if (parent?.id === id && parent.active) return run()
    let slot = modelChanges.get(id)
    if (slot === undefined) {
      slot = { desktop: new Set(), phone: undefined }
      modelChanges.set(id, slot)
    }
    const waiting = exclusive ? [...slot.desktop] : []
    if (slot.phone !== undefined) waiting.push(slot.phone)
    const { promise, resolve } = Promise.withResolvers()
    if (exclusive) slot.phone = promise
    else slot.desktop.add(promise)
    const scope = { id, active: true }
    try {
      if (waiting.length > 0) await Promise.all(waiting)
      return await modelChange.run(scope, run)
    } finally {
      scope.active = false
      if (slot.phone === promise) slot.phone = undefined
      slot.desktop.delete(promise)
      if (slot.phone === undefined && slot.desktop.size === 0) modelChanges.delete(id)
      resolve()
    }
  }

  function nameRefusal(bot, nextName) {
    const clash = rt.findBot(nextName)
    const pending = isHeld('bot', nextName) && normalize(nextName) !== normalize(bot.name)
    if (nextName === '' || (clash && clash.id !== bot.id) || pending) return `Name ${nextName} is not available`
    // A name saved before the rule stays usable until it changes.
    return nextName === bot.name ? undefined : nameProblem(nextName)
  }

  // Owner admission precedes the model slot, the look hold, then the grant hold.
  // Create has no Bot to hold; a competing name fails immediately in holdName.
  // Pet selection checks identity before I/O and takes the hold through updateBot at commit.
  const lookChanges = new Map()
  const lookChange = new AsyncLocalStorage()
  async function withLookHold(id, run) {
    const parent = lookChange.getStore()
    if (parent?.id === id && parent.active) return run()
    const waiting = lookChanges.get(id)
    const { promise, resolve } = Promise.withResolvers()
    lookChanges.set(id, promise)
    const scope = { id, active: true }
    try {
      if (waiting !== undefined) await waiting
      return await lookChange.run(scope, run)
    } finally {
      scope.active = false
      if (lookChanges.get(id) === promise) lookChanges.delete(id)
      resolve()
    }
  }

  async function checkUpdateLook(id, patch, actorId) {
    const bot = rt.botOf(id)
    if (bot === undefined) return
    const next = { ...bot, role: patch.role === undefined ? bot.role : cleanRole(patch.role),
      instructions: patch.instructions === undefined ? bot.instructions : String(patch.instructions).trim() }
    if ((actorId !== undefined || rt.agentCaller?.()) && !isSolverLooks(bot) && isSolverLooks(next)) {
      throw refusal(SOLVER_BY_PERSON)
    }
    const becomesSolverWithPet = !isSolverLooks(bot) && isSolverLooks(next) && bot.avatar?.pet
    if (patch.avatar === undefined && patch.color === undefined && !becomesSolverWithPet) return
    const requested = patch.avatar === undefined ? bot.avatar : patch.avatar
    const avatar = patch.avatar === undefined ? bot.avatar : cleanAvatar(requested)
    const problem = avatarProblem(next, catalogueAvatar(next, avatar, requested), storedColor(patch.color, bot.color))
    if (problem) throw refusal(problem)
    return { avatar: await verifySolverAvatar(next, avatar) }
  }

  async function updateBot(id, patch, actorId, fromSessionId, options) {
    if (Object.hasOwn(patch, 'nativeTools')) return rt.setNativeTools(id, patch, actorId)
    if (Object.hasOwn(patch, 'reviewGuard')) return rt.setReviewGuard(id, patch, actorId)
    if (Object.hasOwn(patch, 'solverAuto')) return rt.setSolverAuto(id, patch, actorId)
    // While the review guard is on, only the person moves the Bot to another model (H5-1).
    if (patch.model !== undefined && actorId !== undefined && rt.botOf(id)?.reviewGuard === true) {
      throw refusal(`Only the person can move ${rt.botOf(id).name} to another model while its review guard is on.`)
    }
    if (Object.hasOwn(patch, 'people')) throw refusal('Only the user can choose who may talk to ' + (rt.botOf(id)?.name ?? 'this Bot'))
    const speed = patch.speed !== undefined
    const effortOnly = patch.effort !== undefined && patch.model === undefined
    const hasCompanion = Object.keys(patch).some(key => key !== 'id' && key !== 'model' && key !== 'effort' && patch[key] !== undefined)
    const model = patch.model !== undefined || patch.effort !== undefined || speed
    const speedModel = speed && patch.model === undefined ? rt.botOf(id)?.model : undefined
    // Either half can complete a written Solver setup. Removing a setup does not
    // need the model slot, so an already queued pick still rechecks the updated look.
    const setup = (typeof patch.role === 'string' && cleanRole(patch.role) === SOLVER_DESCRIPTION)
      || (patch.instructions !== undefined && isWrittenSolverMethod(String(patch.instructions).trim()))
    const look = lookChange.getStore()
    if ((model || setup) && look?.id === id && look.active) {
      throw new Error('lock order: model change inside a look hold')
    }
    const identity = ['role', 'instructions', 'avatar', 'color'].some(key => patch[key] !== undefined)
    const record = checkedAvatar => {
      if (speed && patch.model === undefined && rt.botOf(id)?.model !== speedModel) throw refusal('The Bot changed during model selection.')
      return updateBotRecord(id, patch, actorId, fromSessionId, { ...options, checkedAvatar })
    }
    const run = identity ? () => withLookHold(id, async () => record(await checkUpdateLook(id, patch, actorId))) : () => record()
    return model || setup ? withModelChange(id, run, speed || effortOnly || hasCompanion || setup || options?.admit !== undefined || actorId !== undefined) : run()
  }

  // Terminal on lifts an owner bash denial: the switch reads it (switchesOf), so one source
  // of truth. Files keeps its own mirror rules (filesDenyMirror, filesMirrorState).
  function switchOnDenials(bot, settings) {
    const denied = Array.isArray(bot.denyTools) ? bot.denyTools : []
    if (settings.shell !== true || !denied.includes('bash')) return undefined
    const mirror = filesMirrorState(bot)
    if (mirror === 'stale') return undefined
    const explicit = mirror === 'off' ? denied.filter(name => !bot.filesMirror.added.includes(name)) : denied
    const next = explicit.filter(name => name !== 'bash')
    return next.length > 0 ? next : null
  }

  function submittedDenials(bot, value) {
    const names = cleanDenyTools(value)
    if (!Array.isArray(names) || filesMirrorState(bot) !== 'off') return names
    // The pinned Advanced editor sends the whole visible list. Existing
    // generated names do not become explicit just because it echoed them.
    return names.filter(name => !bot.filesMirror.added.includes(name))
  }

  async function updateBotSwitches(bot, patch, actorId) {
    if (actorId !== undefined) throw refusal('Only the owner can change Bot switches.')
    if (Object.keys(patch).some(key => !['id', 'switches', 'shell', 'computer', 'apps', 'denyTools'].includes(key))) {
      throw refusal('Change Bot switches separately from other settings.')
    }
    const omniHeldDenials = id => rt.recordedOmniOperator?.(id)
      || (state.positions === 1 && (rt.legacyOmniRestrictions?.(id) || rt.omniPolicyUnavailable?.(id)))
    const settings = switchPatch(patch)
    const replacement = patch.denyTools === undefined && !omniHeldDenials(bot.id)
      ? switchOnDenials(bot, settings) : submittedDenials(bot, patch.denyTools)
    if (replacement !== undefined && omniHeldDenials(bot.id)
      && LEGACY_OMNI_DENIALS.some(name => !(replacement ?? []).includes(name))) {
      throw refusal('Update Omni or unlink it before changing the required denied tools.')
    }
    const files = settings.files ?? switchesOf(bot).files
    const recovering = settings.files === undefined && replacement !== undefined && filesMirrorState(bot) === 'stale'
    const mirrors = recovering ? filesDenyMirror({}, true, replacement, DENY_MAX)
      : settings.files !== undefined || replacement !== undefined
        ? filesDenyMirror(bot, files, replacement, DENY_MAX) : undefined
    const previous = [bot.shell, bot.filesMirror, bot.denyTools, bot.computer]
    const check = () => {
      const live = rt.botOf(bot.id)
      if (live !== bot || [bot.shell, bot.filesMirror, bot.denyTools, bot.computer]
        .some((value, index) => value !== previous[index])) throw refusal('The Bot settings changed. Try again.')
      if (settings.shell === false && shellHoldModelOf({ ...bot, shell: false }) !== undefined) {
        throw refusal('This route keeps its own command tools. Pick a model that uses DeepSeek Harness tools first.')
      }
      if (settings.files === false && rt.nativeModelKeepsTools?.(bot)) {
        throw refusal('This route keeps its own file tools. Pick a model that uses DeepSeek Harness tools first.')
      }
      if ((settings.shell === true || settings.files === true) && rt.omniPolicyUnavailable?.(bot.id)) {
        throw refusal('The Bot team could not confirm Omni linkage.')
      }
      if (settings.files === true && rt.legacyOmniRestrictions?.(bot.id)) {
        throw refusal('The installed Omni plugin holds read, write, edit, glob and grep for this Bot.')
      }
      if (replacement !== undefined && omniHeldDenials(bot.id)
        && LEGACY_OMNI_DENIALS.some(name => !(replacement ?? []).includes(name))) {
        throw refusal('Update Omni or unlink it before changing the required denied tools.')
      }
      if (replacement !== undefined) rt.assertOwnToolsDeny?.(bot, { next: mirrors.denyTools })
    }
    check()
    if (replacement?.length) await rt.assertDenyTools(rt.chatOf(bot.id), replacement)
    check()
    const computer = rt.prepareComputerSwitch?.(bot, settings)
    const change = target => {
      if (settings.shell !== undefined) target.shell = settings.shell
      if (mirrors) {
        if (mirrors.denyTools.length) target.denyTools = [...mirrors.denyTools]
        else delete target.denyTools
        if (mirrors.filesMirror !== undefined) target.filesMirror = structuredClone(mirrors.filesMirror)
        else delete target.filesMirror
        target.permissionRev = (Number.isInteger(target.permissionRev) ? target.permissionRev : 0) + 1
      }
      if (computer) target.computer = structuredClone(computer.next)
    }
    if (!Object.keys(settings).length && replacement === undefined) return bot
    const nativeBefore = bot.nativeTools === true || rt.nativeToolsBotOn?.(bot.id) === true
    computer?.contain()
    previous[3] = bot.computer
    try {
      await rt.saveCopy(copy => change(copy.bots[bot.id]),
        { durable: true, beforeCommit: check, afterWrite: () => {
          change(bot)
          if (mirrors) rt.dropGrantsForBot?.(bot.id)
        } })
    } catch (cause) {
      if (!computer) throw cause
      throw refusal(computer.narrowing
        ? 'Computer access was restricted here. The restriction was not saved and the other changes were not applied. Try again.'
        : 'The Bot settings were not saved. Try again.', { cause })
    } finally {
      await computer?.finish()
    }
    if (nativeBefore && (settings.shell !== undefined || mirrors)) rt.endNativeTools?.(bot)
    await rt.applyToolDeny?.(bot)
    if (mirrors && bot.permissionAuto) rt.endAuto?.(bot)
    rt.reapplyToolMasks?.()
    try { await rt.revokeNewSchedules?.(bot.id) }
    catch (error) { rt.warn('ds-bot: the fresh-Session tasks of %s were not paused: %s', bot.name, error) }
    return bot
  }

  async function updateBotRecord(id, patch, actorId, fromSessionId, options) {
    if (rt.omniPolicyUnavailable?.(id) || rt.needsLegacyOmniReconcile?.()) {
      await rt.reconcileLegacyOmniCoverage?.()
    }
    const bot = rt.botOf(id)
    if (bot && ['switches', 'computer', 'apps'].some(key => Object.hasOwn(patch, key))) {
      return withGrantHold(rt, { botId: id }, () => [bot.permissionRev, bot.shell, bot.filesMirror, bot.denyTools, bot.computer],
        () => updateBotSwitches(bot, patch, actorId))
    }
    const policyFields = Object.keys(contextPatch(patch))
    const fields = ['model', 'effort', 'permission', 'denyTools', 'shell', 'browserGrants',
      'workDir', 'extraDirs', ...policyFields]
    const run = () => updateBotHeld(id, patch, actorId, fromSessionId, options)
    if (!fields.some(key => patch[key] !== undefined)) return run()
    return withGrantHold(rt, { botId: id }, () => {
      const bot = rt.botOf(id)
      return bot && [...grantModelFields(bot), bot.permissionRev, bot.shellHeld,
        ...fields.map(key => bot[key])]
    }, run)
  }

  // `stopReply`: the person agreed to stop a running reply for an agent switch (parts.js).
  async function updateBotHeld(id, patch, actorId, fromSessionId, { admit, modelEntry, stopReply = false, checkedAvatar } = {}) {
    if (['permissionAuto', 'permissionRev', 'autoStamp'].some(key => Object.hasOwn(patch, key))) throw refusal('Only the person turns Auto on, from the Bot\'s permission choice.')
    const bot = rt.botOf(id)
    if (bot === undefined) throw refusal('Unknown Bot')
    const commit = (model, checkOnly = false) => admit?.({ bot, model, checkOnly })
    if (modelEntry !== undefined && typeof ctx.sessionController?.selectModel !== 'function') {
      throw new Error('Model selection is unavailable.')
    }
    const needsChief = actorId !== undefined && (id !== actorId || patch.section !== undefined || patch.sectionId !== undefined)
    const assertActor = () => {
      if (actorId === undefined) return
      const chief = rt.isChief(actorId) || (state.positions !== 1 && rt.isMain(actorId))
      if (id !== actorId && !chief) throw refusal('Only the chief of staff can change another Bot.')
      if ((patch.section !== undefined || patch.sectionId !== undefined) && !chief) {
        throw refusal(`Only the user or the chief of staff can move ${bot.name} between sidebar sections`)
      }
    }
    if (patch.browserGrants !== undefined && actorId !== undefined) {
      throw refusal(`Only the user can set what ${bot.name} may do in the browser`)
    }
    // The deny list and the shell capability are the Bot's hard restrictions, so a Bot
    // cannot lift or narrow either by editing itself (or through a Main Bot's call): only
    // the user's settings change them. Same rule as the browser grants above (#584).
    if (patch.denyTools !== undefined && actorId !== undefined) {
      throw refusal(`Only the user can set what ${bot.name} may use`)
    }
    if (patch.shell !== undefined && actorId !== undefined) {
      throw refusal(`Only the user can give ${bot.name} a shell or take it away`)
    }
    if (patch.private !== undefined && actorId !== undefined) {
      throw refusal(`Only the user can make ${bot.name} private or open`)
    }
    assertActor()
    const checkHeldChoice = () => {
      if (bot.shellHeld !== undefined && rt.pickingModel?.(id)
        && ['shell', 'model', 'effort', 'speed', 'workDir'].some(key => patch[key] !== undefined)) {
        throw refusal(`${bot.name} is already changing models.`)
      }
      // An agent switch under way in the Bot's chat: a model or level waits for its end.
      if (rt.switchingChat?.(id, { crossing: true }) && (patch.model !== undefined || patch.effort !== undefined || patch.speed !== undefined)) {
        throw refusal(`${bot.name} is already changing models.`)
      }
    }
    checkHeldChoice()
    // A Bot whose model menu its plugin owns (host-models.js): the model and level are the
    // plugin's, picked by the person only; the rest of the patch goes on as for any Bot.
    if (rt.hostOwned?.(bot) && (patch.model !== undefined || patch.effort !== undefined)) {
      commit(patch.model)
      await rt.pickHostModel(bot, { id: patch.model, effort: patch.effort, ack: patch.ack }, actorId)
      const { model: _model, effort: _effort, ack: _ack, ...rest } = patch
      if (Object.keys(rest).every(key => key === 'id')) return bot
      patch = rest
    }
    const policyPatch = contextPatch(patch)
    const policyOnly = Object.keys(patch).every(key => key === 'id' || Object.hasOwn(policyPatch, key))
    if (patch.shell === true && rt.omniPolicyUnavailable?.(id)) throw refusal('The Bot team could not confirm Omni linkage.')
    if ((patch.section !== undefined || patch.sectionId !== undefined) && actorId !== undefined
      && !(rt.isChief(actorId) || (state.positions !== 1 && rt.isMain(actorId)))) {
      throw refusal(`Only the user or the chief of staff can move ${bot.name} between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    const browserGrants = patch.browserGrants === undefined ? undefined : cleanBrowserGrants(patch.browserGrants)
    // The tool deny list is checked with the rest, before anything is written: a name this
    // DSH does not serve refuses the update, so a typo cannot quietly weaken the list.
    const heldDenials = rt.recordedOmniOperator?.(bot.id)
      || (state.positions === 1 && (rt.legacyOmniRestrictions?.(bot.id) || rt.omniPolicyUnavailable?.(bot.id)))
    const explicitDeny = patch.denyTools === undefined && patch.shell === true && actorId === undefined && !heldDenials
      ? switchOnDenials(bot, { shell: true }) : submittedDenials(bot, patch.denyTools)
    if (explicitDeny !== undefined && heldDenials
      && LEGACY_OMNI_DENIALS.some(name => !(explicitDeny ?? []).includes(name))) {
      throw refusal('Update Omni or unlink it before changing the required denied tools.')
    }
    const mirrorEdit = explicitDeny !== undefined && filesMirrorState(bot) === 'off'
      ? filesDenyMirror(bot, false, explicitDeny, DENY_MAX) : undefined
    const denyTools = mirrorEdit?.denyTools ?? explicitDeny
    // The shell capability, checked with the rest: a value that is not true or false
    // refuses the update before anything is written.
    const shell = cleanShell(patch.shell)
    // Checked first, so a folder, model or level that does not pass leaves the rest
    // unchanged too.
    const role = patch.role === undefined ? undefined : cleanRole(patch.role)
    const instructions = patch.instructions === undefined ? undefined : String(patch.instructions).trim()
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const extraDirs = patch.extraDirs === undefined ? undefined : (await rt.cleanExtraDirs?.(patch.extraDirs ?? []) ?? [])
    // An adopted Session works in the folder its host gave it (parts.js `pinned`).
    if (moving && workDir !== bot.workDir && bot.sessionPinned === true) {
      throw refusal(`${bot.name} works in the folder its host gave its conversation, so its folder cannot change here`)
    }
    const flag = patch.private === undefined ? undefined : patch.private === true
    await rt.checkPrivacyChange(bot, { flag, moving, workDir, extraDirs })
    const held = bot.shellHeld !== undefined
    const entry = actorId === undefined ? 'update-bot' : 'update_bot'
    if (held && patch.shell !== true && (patch.model !== undefined || patch.effort !== undefined)) {
      if (actorId !== undefined || !patch.model || commandCapableAgent(patch.model)) throw refusal(shellHoldText(bot))
      const extra = Object.keys(patch).filter(key => !['id', 'model', 'effort'].includes(key))
      if (extra.length > 0) throw refusal(`${bot.name} needs a new route, so change only its model in this step.`)
      commit(patch.model)
      await rt.switchRoute(bot.id, patch.model, patch.effort, { entry, stopReply })
      return bot
    }
    let modelRef = patch.model === '' ? null : patch.model
    if (modelEntry !== undefined) modelRef = modelEntry.ref
    else if (modelRef != null) {
      try {
        modelRef = await rt.resolveModel(patch.model, { remember: false, keep: bot.model })
      } catch (error) {
        // Resolution can refuse before the crossing check below.
        rt.routeUnavailable?.(bot, patch.model, entry, error)
        throw error
      }
    }
    const checkSolverChange = () => {
      if (modelRef === undefined && role === undefined && instructions === undefined) return
      const wasSolver = hasSolverSetup(bot)
      const isSolver = role === undefined && instructions === undefined ? wasSolver
        : hasSolverSetup({ ...bot, role: role ?? bot.role, instructions: instructions ?? bot.instructions })
      if (!isSolver) return
      // Clearing the chosen model exposes the last applied one. Unrelated edits can keep
      // a grandfathered Solver on its effective model.
      const current = bot.model ?? bot.appliedModel
      const target = modelRef === undefined ? current : modelRef ?? bot.appliedModel
      if (!wasSolver) assertSolverAssignment(rt, bot, target)
      else if (target !== current) assertSolverAgent(target)
    }
    checkSolverChange()
    // A Bot that denies acp_tool and a model that runs its own tools (#2026): a save that makes
    // that pair is refused here, before anything is written or an account is observed. Each
    // write below checks again, with no await between its check and its write.
    {
      const runsOn = bot.model ?? bot.appliedModel
      const target = modelRef === undefined ? runsOn : modelRef === null ? bot.appliedModel : modelRef
      const nextDeny = denyTools === undefined ? bot.denyTools : denyTools
      // The switch checks again against the live list, which this patch writes only after it:
      // a patch that removes acp_tool and moves to such a model is refused here already.
      if (modelRef != null) {
        rt.assertOwnToolsModel?.(bot, { next: target, denyTools: deniesAcpTool(bot.denyTools) ? bot.denyTools : nextDeny })
      }
      if (denyTools !== undefined) {
        // The model this patch leaves may become its way back (model-state.js noteModelChoice).
        const leaving = modelRef != null && target !== runsOn
        rt.assertOwnToolsDeny?.(bot, { next: nextDeny, runsOn: target,
          ...(leaving ? { wayBack: bot.previousModel ?? runsOn } : {}) })
      }
    }
    const modelBeforeAccess = bot.model ?? bot.appliedModel
    if (modelRef != null) {
      // ACP access can record an account observation. Recheck before starting it and
      // after it settles, while the Bot settings are still untouched.
      commit(modelRef, true)
      if (modelBeforeAccess === undefined || crossesHarness(modelBeforeAccess, modelRef)) rt.assertRouteAllowed(bot, modelRef, entry)
      try {
        await rt.assertModelAccess(modelRef)
      } finally {
        commit(modelRef, true)
      }
    }
    // The shell and the model are one boundary: a Bot without a shell cannot run on an
    // agent whose own tools run commands, and such a Bot's shell cannot be turned off.
    const nextShell = shell === undefined ? bot.shell : shell
    // A cleared model (`null` or '') leaves the Bot running on the model it last applied
    // until a new one replaces it, so that is the one the boundary must test.
    const nextModel = modelRef === undefined ? bot.model ?? bot.appliedModel
      : modelRef === null ? bot.appliedModel
      : modelRef
    const cliRef = shellHoldModelOf({ shell: nextShell, model: nextModel, appliedModel: bot.appliedModel })
    if (cliRef !== undefined && (!held || shell !== undefined || modelRef !== undefined)) {
      const provider = cliRef.split('/')[0]
      throw refusal(commandCapableAgent(bot.model ?? bot.appliedModel)
        ? `${bot.name} runs on ${provider}, whose own tools can run commands, so its shell `
          + 'cannot be turned off. Pick a model that uses DeepSeek Harness\'s tools first.'
        : `${bot.name} has no shell, so it cannot run on ${provider}, whose own tools can run `
          + 'commands. Pick a model that uses DeepSeek Harness\'s tools, or turn its shell on.')
    }
    // A model on another route, or another ACP agent, moves the chat to a new part with a
    // handoff (RFC 0030, Handoff note, 2026-11-23). The menu uses switchRoute for it; a direct
    // update-bot is the same person's pick, so it takes that path too rather than silently
    // carrying the old conversation across the harness. Other fields cannot ride along: the
    // switch is its own step, and the caller can update them after it.
    checkSolverChange()
    const currentModel = bot.model ?? bot.appliedModel
    const crossing = modelRef != null && crossesHarness(currentModel, modelRef)
    // Another pick may finish while the connection is checked.
    if (modelRef != null && currentModel !== modelBeforeAccess && (currentModel === undefined || crossing)) {
      rt.assertRouteAllowed(bot, modelRef, entry)
    }
    if (crossing) {
      // The host owns a pinned chat. Refuse before even resolving its agent, including
      // mixed edits whose permission validation could otherwise open that Session.
      if (bot.sessionPinned !== true) {
        const extra = Object.keys(patch).filter(key => !['id', 'model', 'effort'].includes(key))
        if (extra.length > 0) {
          rt.routeAttempt(bot, currentModel, modelRef, entry)('refused', 'mixed edit')
          throw refusal(`${bot.name} changes agent in a step of its own, so change only its model in this step.`)
        }
      }
      assertActor()
      commit(modelRef)
      await rt.switchRoute(bot.id, modelRef, patch.effort, {
        entry,
        stopReply,
        ...(actorId !== undefined ? { checkActor: assertActor } : {}),
      })
      return bot
    }
    // Deny-list validation can open the Session; only do it after crossing eligibility.
    if (explicitDeny !== undefined && explicitDeny !== null) await rt.assertDenyTools(rt.chatOf(bot.id), explicitDeny)
    // A new level resolves against the model the Bot will run on: the new one, the
    // model it keeps, or — the model cleared — the one it last ran on.
    const effortRef = modelRef === undefined ? bot.model ?? bot.appliedModel : modelRef ?? bot.appliedModel
    let effortId
    if (patch.effort !== undefined) {
      if (patch.effort === null || patch.effort === '') effortId = null
      else {
        if (effortRef === undefined) throw refusal('Pick a model before choosing a thinking level')
        effortId = await rt.resolveEffort(effortRef, patch.effort)
      }
    }
    // Standard or Fast is the person's choice for one model ref: acp-dsh applies it only on that
    // exact model (speedFor), and a new model below drops it. null clears it.
    if (patch.speed !== undefined && patch.speed !== null && patch.speed !== '') {
      if (patch.speed !== 'fast' && patch.speed !== 'standard') throw refusal('A speed is Standard or Fast')
      if (!(modelRef === undefined ? bot.model : modelRef)) throw refusal('Pick a model before choosing a speed')
    }
    // The name and the permission level are checked here too, before the model switch below
    // writes anything: a refusal of either leaves the model as it was.
    const nextName = patch.name === undefined ? undefined : String(patch.name).trim().slice(0, 40)
    if (nextName !== undefined) {
      const problem = nameRefusal(bot, nextName)
      if (problem !== undefined) throw refusal(problem)
    }
    if (patch.permission !== undefined) rt.checkPreset(patch.permission)
    assertActor()
    checkSolverChange()
    if (modelEntry === undefined) commit(modelRef)
    // The model goes first: checked above, applied to the Session now, and only then part of
    // the record. A model selection DSH turns down can still have cleared Auto.
    const markBefore = markOf(bot.model)
    const revBefore = bot.permissionRev
    let beforeClear = modelEntry === undefined ? undefined : modelFields(bot)
    // A rejected pinned ref can leave an unmarked Bot's permission revision untouched.
    const deferEmptyRev = modelEntry !== undefined && bot.permissionAuto === undefined
    const clearsAuto = patch.permission !== undefined || (patch.model !== undefined && (bot.permissionAuto
      ? markOf(String(patch.model)) !== bot.permissionAuto
      : String(patch.model).split('/')[0] !== 'acp-codex'))
    const autoCleared = clearsAuto && await rt.clearAuto?.(bot, () => {
      assertActor()
      if (admit !== undefined) {
        commit(modelRef)
        if (modelEntry !== undefined) beforeClear = modelFields(bot)
      }
    }, !deferEmptyRev)
    assertActor()
    const advanceModelRev = () => {
      if (!bot.permissionAuto && bot.permissionRev === revBefore
        && (markOf(bot.model) !== markBefore || (clearsAuto && deferEmptyRev))) rt.movePermissionRev(bot)
    }
    if (denyTools !== undefined && bot.permissionRev === revBefore) rt.movePermissionRev(bot)
    const modelChanged = patch.model !== undefined || patch.effort !== undefined || patch.speed !== undefined
    const modelBefore = modelChanged ? (optimisticModels.has(bot.id) ? { ...optimisticModels.get(bot.id).before } : modelFields(bot)) : undefined
    const switchState = { clearedBlocked: undefined, clearedBlockedToken: undefined, modelWriteToken: undefined, confirmedWriteToken: undefined, modelBefore, movedSessions: new Map() }
    const restoreBlocked = (target) => {
      if (switchState.clearedBlocked !== undefined
        && switchState.clearedBlockedToken !== undefined
        && blockedWrites.get(target.id) === switchState.clearedBlockedToken
        && target.blocked === undefined) {
        target.blocked = switchState.clearedBlocked
        bumpBlockedWrite(target.id)
      }
    }
    switchState.restoreBlocked = restoreBlocked
    if (modelEntry !== undefined) {
      if (!autoCleared) commit(modelRef)
      if (rt.botOf(id) !== bot || !ownsModelFields(bot, beforeClear)) {
        throw new Error('The Bot changed while clearing Auto.')
      }
    }
    const roleBefore = bot.role
    const instructionsBefore = bot.instructions
    let unapplied
    let nativeBefore = false
    let denyBefore
    let mirrorBefore
    let holdBefore
    let moved = false
    const putDeny = (list) => {
      if (list === undefined || list === null) delete bot.denyTools
      else bot.denyTools = list
    }
    // From the switch to the end of this step, a rollback could still put the old model back:
    // another save may not add acp_tool meanwhile (own-tools.js, `settlingModel`).
    const pendingBlock = modelChanged ? { botId: id, switchState } : undefined
    if (pendingBlock) pendingClearedBlocks.add(pendingBlock)
    if (modelChanged) settle(id, 1)
    try {
      const checkBeforeSwitch = () => {
        assertActor()
        checkSolverChange()
      }
      if (modelChanged) await switchModel(bot, patch, modelRef, effortId, modelEntry, advanceModelRev, checkBeforeSwitch, needsChief, switchState)
      try {
        assertActor()
      } catch (error) {
        if (modelChanged) await restoreModel(bot, switchState.modelBefore ?? modelBefore, restoreBlocked, switchState.movedSessions, switchState.confirmedWriteToken)
        throw error
      }
      nativeBefore = bot.nativeTools === true || rt.nativeToolsBotOn?.(bot.id) === true
      denyBefore = bot.denyTools
      mirrorBefore = bot.filesMirror
      if (denyTools !== undefined) {
        // Checked against the live model and way back, then written, with no await between.
        try {
          rt.assertOwnToolsDeny?.(bot, { next: denyTools, self: modelChanged })
        } catch (error) {
          if (modelChanged) await restoreModel(bot, switchState.modelBefore ?? modelBefore, restoreBlocked, switchState.movedSessions, switchState.confirmedWriteToken)
          throw error
        }
        putDeny(denyTools)
        if (mirrorEdit) bot.filesMirror = mirrorEdit.filesMirror
        else delete bot.filesMirror
      }
      const applyActorTailFields = (target) => {
        if (role !== undefined) target.role = role
        if (instructions !== undefined) target.instructions = instructions
        if (patch.color !== undefined) {
          const color = storedColor(patch.color, target.color)
          if (color === undefined) delete target.color
          else target.color = color
        }
        if (patch.avatar !== undefined) {
          const { avatar } = checkedAvatar
          if (avatar) target.avatar = avatar
          else delete target.avatar
        }
        if (patch.section !== undefined || patch.sectionId !== undefined) {
          const nextSecId = id === state.mainBotIds[0] ? null : resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
          if (nextSecId === null || nextSecId === undefined) delete target.sectionId
          else target.sectionId = nextSecId
        }
        if (moving) {
          if (workDir === undefined) delete target.workDir
          else target.workDir = workDir
        }
        if (extraDirs !== undefined) {
          if (extraDirs.length === 0) delete target.extraDirs
          else target.extraDirs = extraDirs
        }
        for (const [key, value] of Object.entries(policyPatch)) {
          if (value === null) delete target[key]
          else target[key] = value
        }
      }
      const runTail = async () => {
        let nameBefore = bot.name
        let renamedSession
        let wroteName = false
        let shellBefore
        let shellWritten = false
        try {
          if (nextName !== undefined) {
            assertActor()
            if (rt.botOf(id) !== bot) throw refusal('Unknown Bot')
            if (nextName !== bot.name) {
              const conflict = nameRefusal(bot, nextName)
              if (conflict) throw refusal(conflict)
            }
            nameBefore = bot.name
            if (!needsChief) {
              bot.name = nextName
              wroteName = true
            }
            const sessionId = rt.chatOf(id)
            const session = bot.shellHeld !== undefined ? ctx.sessions?.get?.(sessionId) : (await rt.resolveAgent(sessionId)).session
            assertActor()
            if (session !== undefined) {
              await ctx.sessionTitle.rename(session, nextName)
              renamedSession = session
            }
            assertActor()
            if (!needsChief) {
              bot.name = nextName
              wroteName = true
              await followMemberNames(Object.values(state.rooms).filter(room => room.members.includes(id)))
            }
          }
          // A model apply or Session rename can yield before the Solver method is written.
          assertActor()
          if (role !== undefined || instructions !== undefined) checkSolverChange()
          if (patch.permission !== undefined) {
            // A level that was kept but did not reach every Session: the update goes on, and
            // the person is told last.
            await rt.setPermission(bot, patch.permission).catch((error) => {
              if (error?.levelNotApplied !== true) throw error
              unapplied = error
            })
            assertActor()
          }
          if (needsChief) {
            const checkFinalCommit = () => {
              checkHeldChoice()
              assertActor()
              if (rt.botOf(id) !== bot) throw refusal('Unknown Bot')
              if (nextName !== undefined && nextName !== bot.name) {
                const conflict = nameRefusal(bot, nextName)
                if (conflict) throw refusal(conflict)
              }
              if (role !== undefined || instructions !== undefined) checkSolverChange()
            }
            await rt.save({
              required: true,
              durable: false,
              beforeWrite: checkFinalCommit,
              botDraft: () => {
                const draft = { ...(optimisticModelOf(bot.id, bot) ?? bot) }
                if (nextName !== undefined) draft.name = nextName
                applyActorTailFields(draft)
                if (modelEntry === undefined && !draft.permissionAuto && draft.permissionRev === revBefore
                  && (markOf(draft.model) !== markBefore || (clearsAuto && deferEmptyRev))) {
                  draft.permissionRev = (Number.isInteger(draft.permissionRev) ? draft.permissionRev : 0) + 1
                }
                return draft
              },
              afterWrite: () => {
                if (nextName !== undefined) {
                  bot.name = nextName
                  wroteName = true
                }
                moved = moving && workDir !== bot.workDir
                const extrasChanged = extraDirs !== undefined && extraDirs.join('\n') !== (bot.extraDirs ?? []).join('\n')
                applyActorTailFields(bot)
                if (moving || extrasChanged) rt.dropGrantsForBot?.(bot.id)
                if (modelEntry === undefined) advanceModelRev()
              },
            })
            if (nextName !== undefined) {
              const memberRooms = Object.values(state.rooms).filter(room => room.members.includes(id))
              const beforeRoomNames = memberRooms.map(room => room.name)
              await followMemberNames(memberRooms)
              if (memberRooms.some((room, index) => room.name !== beforeRoomNames[index])) {
                await rt.save().catch(failure => rt.warn('ds-bot: unnamed group titles after renaming %s were not saved: %s', bot.name, failure?.message ?? failure))
              }
            }
          } else {
            if (role !== undefined) bot.role = role
            if (instructions !== undefined) bot.instructions = instructions
            if (patch.color !== undefined) {
              const color = storedColor(patch.color, bot.color)
              if (color === undefined) delete bot.color
              else bot.color = color
            }
            if (patch.avatar !== undefined) {
              const { avatar } = checkedAvatar
              if (avatar) bot.avatar = avatar
              else delete bot.avatar
            }
            if (browserGrants !== undefined) {
              if (browserGrants === null) delete bot.browserGrants
              else bot.browserGrants = browserGrants
            }
            checkHeldChoice()
            assertActor()
            if (flag === true && (rt.isChief(id) || (state.positions !== 1 && rt.isMain(id)))) {
              throw refusal(`${bot.name} is the chief of staff, so it cannot be private`)
            }
            // A change states the capability on the record. An absent field still reads as a
            // shell: that is how every Bot saved before this capability existed keeps its own.
            shellBefore = bot.shell
            holdBefore = bot.shellHeld
            if (shell !== undefined) {
              bot.shell = shell
              shellWritten = true
            }
            if (flag === true) {
              bot.private = true
              if (state.positions === 1) state.legacyTaskStart = state.legacyTaskStart.filter(member => member !== id)
            }
            else if (flag === false) delete bot.private
            if (patch.section !== undefined || patch.sectionId !== undefined) {
              const nextSecId = id === state.mainBotIds[0] ? null : resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
              if (nextSecId === null || nextSecId === undefined) delete bot.sectionId
              else bot.sectionId = nextSecId
            }
            moved = moving && workDir !== bot.workDir
            if (moving) {
              if (workDir === undefined) delete bot.workDir
              else bot.workDir = workDir
            }
            const extrasChanged = extraDirs !== undefined && extraDirs.join('\n') !== (bot.extraDirs ?? []).join('\n')
            if (extraDirs !== undefined) {
              if (extraDirs.length === 0) delete bot.extraDirs
              else bot.extraDirs = extraDirs
            }
            if (moving || extrasChanged) rt.dropGrantsForBot?.(bot.id)
            for (const [key, value] of Object.entries(policyPatch)) {
              if (value === null) delete bot[key]
              else bot[key] = value
            }
            if (modelEntry === undefined) advanceModelRev()
            const toolSettingsChanged = shell !== undefined || denyTools !== undefined
            await rt.save({ required: toolSettingsChanged || admit !== undefined, durable: toolSettingsChanged })
          }
        } catch (error) {
          // A step after the switch still failed (the title, the level's apply, or the save): the model goes
          // back too, on the record and on its Sessions, so the refused update leaves it as it was.
          // So does the Denied tools list, unless putting acp_tool back would leave it beside a
          // model that runs its own tools (#2026): a list that does not add it goes back first.
          // Only a list that is still this update's own write goes back: a save made meanwhile
          // is newer and stays (`denyTools` is the cleaned list putDeny stored, so identity tells).
          if (shellWritten) {
            if (shellBefore === undefined) delete bot.shell
            else bot.shell = shellBefore
            if (holdBefore === undefined) delete bot.shellHeld
            else bot.shellHeld = holdBefore
          }
          let rolledBackName = false
          if (nextName !== undefined && (actorId !== undefined || admit === undefined)) {
            if (wroteName) {
              bot.name = nameBefore
              rolledBackName = true
            }
            if (renamedSession !== undefined) {
              await ctx.sessionTitle.rename(renamedSession, nameBefore).catch(() => {})
            }
            if (wroteName) {
              await followMemberNames(Object.values(state.rooms).filter(room => room.members.includes(id))).catch(() => {})
            }
          }
          const stillOurs = () => denyTools !== undefined
            && (denyTools === null ? !Object.hasOwn(bot, 'denyTools') : bot.denyTools === denyTools)
          const ours = stillOurs()
          const later = ours && addsAcpToolDeny(bot.denyTools, denyBefore)
          if (ours && !later) {
            putDeny(denyBefore)
            if (mirrorBefore !== undefined) bot.filesMirror = mirrorBefore
            else delete bot.filesMirror
          }
          if (modelChanged) await restoreModel(bot, switchState.modelBefore ?? modelBefore, restoreBlocked, switchState.movedSessions, switchState.confirmedWriteToken)
          if (later && stillOurs()) {
            try {
              rt.assertOwnToolsDeny?.(bot, { next: denyBefore, self: modelChanged })
              putDeny(denyBefore)
            } catch (refusalError) {
              rt.warn('ds-bot: acp_tool stays allowed for %s: %s', bot.name, refusalError?.message ?? refusalError)
            }
          }
          // A save during the step may already hold the refused list or name, and restoreModel's own
          // save can be skipped when its apply fails: whenever the write was ours, save it again.
          if (ours || rolledBackName) {
            await rt.save().catch(failure => rt.warn('ds-bot: the refused update of %s was not saved back: %s', bot.name, failure?.message ?? failure))
          }
          throw error
        }
      }
      if (nextName !== undefined) await withBotRename(id, runTail)
      else await runTail()
    } finally {
      if (pendingBlock) pendingClearedBlocks.delete(pendingBlock)
      if (modelChanged) settle(id, -1)
    }
    if (nativeBefore && (shell !== undefined || denyTools !== undefined || patch.permission !== undefined)) {
      rt.endNativeTools(bot)
    }
    // The list or the shell changed: every Session of this Bot is lifted and re-set from
    // the new record, so a shell tool added or removed here takes effect at once.
    if (denyTools !== undefined || shell !== undefined) {
      await rt.applyToolDeny(bot)
      if (shell === true && holdBefore !== undefined) await rt.applyModel(bot, { force: true })
        .catch(error => rt.warn('ds-bot: the model of %s could not be applied after restoring its shell: %s', bot.name, error))
      if (denyTools !== undefined && bot.permissionAuto) rt.endAuto(bot)
      // A restricted Bot's already-armed fresh-Session tasks would keep opening Sessions no
      // deny layer can bind (#584, L5), and a Bot that just became unrestricted releases a
      // task whose pause had been stuck.
      try {
        await rt.revokeNewSchedules?.(bot.id)
      } catch (error) {
        rt.warn('ds-bot: the fresh-Session tasks of %s were not paused: %s', bot.name, error)
      }
    }
    // The system prompt reads the live profile every turn, but a Session with
    // several rounds behind it follows the old kickoff's pull until a message
    // lands; notify the Bot's chat so the next turn honors the new profile.
    const notes = []
    if (bot.role !== roleBefore) notes.push(`Your role is now "${bot.role || '(none)'}"`)
    if (bot.instructions !== instructionsBefore) notes.push(`Your instructions now read:\n${bot.instructions || '(none)'}`)
    // A held greeting means the model pick is still open: the kickoff it later sends
    // already reads the new profile, and a notice would start a turn before that.
    // A Bot editing itself in its own chat just got the tool result in the turn
    // that made the edit; a notice there would only buy it a second, unsolicited
    // reply. The same edit made from a group Session reaches no own-chat turn, so
    // the notice still goes out.
    const selfEditInChat = actorId === bot.id && fromSessionId === rt.chatOf(bot.id)
    if (notes.length > 0 && bot.shellHeld === undefined && bot.kickoff === undefined && !selfEditInChat) {
      void rt.deliver({ toId: bot.id, text: notes.join('\n'), role: 'update' })
        .catch(error => rt.warn('omni-ui: profile update for %s not delivered: %s', bot.name, error?.message ?? error))
    }
    if (moved) void rt.followFolder({ botId: bot.id })
    // A Bot that a key, a sign-in or a balance still blocks keeps its greeting held (turns.js).
    if (admit === undefined && !policyOnly && bot.model && bot.kickoff !== undefined && bot.blocked === undefined) {
      // The held greeting is the Bot's first turn: not sent on a level that did not hold.
      // It stays held then, and the next change to the Bot tries again.
      const ready = await rt.applyPermission(bot, rt.chatOf(bot.id), undefined, undefined, { start: true })
        .then(() => true, (error) => {
          rt.warn('ds-bot: the greeting of %s stays held: %s', bot.name, error?.message ?? error)
          return false
        })
      if (ready) await releaseKickoff(bot)
    }
    if (unapplied !== undefined) throw unapplied
    return bot
  }

  // A Bot's new model or level, on its Sessions before it is saved. `previousModel` keeps the
  // model it leaves (model-state.js), so a switch that fails on its first turn goes back to it.
  // If DSH turns the selection down, the record is as it was and the update is refused.
  const MODEL_FIELDS = ['model', 'effort', 'speed', 'previousModel', 'appliedModel', 'appliedEffort']
  const modelFields = bot => Object.fromEntries(MODEL_FIELDS.filter(key => Object.hasOwn(bot, key)).map(key => [key, bot[key]]))
  const ownsModelFields = (bot, fields) => MODEL_FIELDS.every(key =>
    Object.hasOwn(bot, key) === Object.hasOwn(fields, key) && bot[key] === fields[key])
  function putModelFields(bot, before) {
    for (const key of MODEL_FIELDS) {
      if (Object.hasOwn(before, key)) bot[key] = before[key]
      else delete bot[key]
    }
  }

  // Updates between their model switch and their end, per Bot (C-1 of #2026's review).
  const settling = new Map()
  function settle(id, step) {
    const count = (settling.get(id) ?? 0) + step
    if (count > 0) settling.set(id, count)
    else settling.delete(id)
  }

  const blockedWrites = new Map()
  const bumpBlockedWrite = (botId) => {
    const next = (blockedWrites.get(botId) ?? 0) + 1
    blockedWrites.set(botId, next)
    return next
  }
  const pendingClearedBlocks = new Set()
  const notifyUnblockBots = (fixes) => {
    let cleared = false
    for (const entry of pendingClearedBlocks) {
      if (entry.switchState.clearedBlocked !== undefined && fixes(entry.switchState.clearedBlocked)) {
        entry.switchState.clearedBlocked = undefined
        bumpBlockedWrite(entry.botId)
        cleared = true
      }
    }
    for (const [botId, entry] of optimisticModels) {
      const hitActive = entry.clearedBlocked !== undefined && fixes(entry.clearedBlocked)
      const hitArchived = entry.lastClearedBlocked !== undefined && fixes(entry.lastClearedBlocked)
      if (hitActive || hitArchived) {
        if (hitActive) entry.clearedBlocked = undefined
        if (hitArchived) entry.lastClearedBlocked = undefined
        bumpBlockedWrite(botId)
        cleared = true
      }
    }
    return cleared
  }
  const clearOptimisticBlock = (botId) => {
    let cleared = false
    for (const entry of pendingClearedBlocks) {
      if (entry.botId === botId && entry.switchState.clearedBlocked !== undefined) {
        entry.switchState.clearedBlocked = undefined
        bumpBlockedWrite(botId)
        cleared = true
      }
    }
    const entry = optimisticModels.get(botId)
    if (entry?.clearedBlocked !== undefined || entry?.lastClearedBlocked !== undefined) {
      entry.clearedBlocked = undefined
      entry.lastClearedBlocked = undefined
      bumpBlockedWrite(botId)
      cleared = true
    }
    return cleared
  }
  const modelWrites = new Map()
  const modelWriteOf = botId => modelWrites.get(botId) ?? 0
  const bumpModelWrite = (botId) => {
    const next = (modelWrites.get(botId) ?? 0) + 1
    modelWrites.set(botId, next)
    return next
  }
  const confirmedModelWrites = new Map()
  const confirmedModelWriteOf = botId => confirmedModelWrites.get(botId) ?? 0
  const bumpConfirmedModelWrite = (botId) => {
    const next = (confirmedModelWrites.get(botId) ?? 0) + 1
    confirmedModelWrites.set(botId, next)
    return next
  }
  const restoreConfirmedModelWrite = (botId, expected, prev) => {
    if (confirmedModelWrites.get(botId) === expected) confirmedModelWrites.set(botId, prev)
  }
  // Uncommitted optimistic owner picks live in memory so the UI updates immediately
  // while `pickingModel` hides running fields, but concurrent ordinary saves encode the
  // last committed model fields until selection confirms (never persisting a refused pick).
  const optimisticModels = new Map()
  const optimisticModelOf = (botId, bot) => {
    const entry = optimisticModels.get(botId)
    if (entry === undefined) return undefined
    const copy = { ...bot }
    putModelFields(copy, entry.before)
    if (bot.previousModel === copy.model) copy.previousModel = bot.previousModel
    if (Object.hasOwn(entry.before, 'shellHeld')) {
      if (entry.before.shellHeld === undefined) delete copy.shellHeld
      else copy.shellHeld = entry.before.shellHeld
    }
    if (entry.clearedBlocked !== undefined
      && entry.clearedBlockedToken !== undefined
      && blockedWrites.get(botId) === entry.clearedBlockedToken
      && copy.model === entry.clearedBlockedModel
      && copy.blocked === undefined) {
      copy.blocked = entry.clearedBlocked
    }
    return copy
  }
  const trackOptimisticModel = (botId, before, applyNext, clearedBlocked, clearedBlockedToken) => {
    const existing = optimisticModels.get(botId)
    if (existing !== undefined) {
      existing.count += 1
      if (clearedBlocked !== undefined) {
        existing.clearedBlocked = clearedBlocked
        existing.clearedBlockedToken = clearedBlockedToken
        existing.clearedBlockedModel = before.model
      }
    } else {
      optimisticModels.set(botId, {
        before: { ...before },
        clearedBlocked,
        clearedBlockedToken,
        clearedBlockedModel: clearedBlocked !== undefined ? before.model : undefined,
        movedSessions: new Map(),
        count: 1,
      })
    }
    let active = true
    let confirmed = false
    const end = (didConfirm, applied) => {
      if (!active) return undefined
      active = false
      if (didConfirm) confirmed = true
      const entry = optimisticModels.get(botId)
      if (entry === undefined) return undefined
      entry.count -= 1
      if (entry.count <= 0) {
        if (!didConfirm
          && entry.clearedBlocked !== undefined
          && entry.clearedBlockedToken !== undefined
          && blockedWrites.get(botId) === entry.clearedBlockedToken) {
          const liveBot = rt.botOf(botId)
          if (liveBot !== undefined && liveBot.model === entry.clearedBlockedModel && liveBot.blocked === undefined) {
            liveBot.blocked = entry.clearedBlocked
            bumpBlockedWrite(botId)
          }
        }
        const leftover = !didConfirm && entry.movedSessions.size > 0
          ? { before: { ...entry.before }, movedSessions: new Map(entry.movedSessions) }
          : undefined
        optimisticModels.delete(botId)
        return leftover
      } else if (didConfirm) {
        const nextBefore = { ...entry.before }
        applyNext?.(nextBefore)
        if (applied?.clearApplied) {
          delete nextBefore.appliedModel
          delete nextBefore.appliedEffort
        } else if (applied?.appliedModel !== undefined) {
          nextBefore.appliedModel = applied.appliedModel
          if (applied.appliedEffort === undefined) delete nextBefore.appliedEffort
          else nextBefore.appliedEffort = applied.appliedEffort
        }
        entry.before = nextBefore
        entry.movedSessions.clear()
        if ((clearedBlockedToken !== undefined && entry.clearedBlockedToken === clearedBlockedToken)
          || nextBefore.model !== entry.clearedBlockedModel) {
          if (entry.clearedBlocked !== undefined) entry.lastClearedBlocked = entry.clearedBlocked
          entry.clearedBlocked = undefined
        }
      }
      return undefined
    }
    return {
      confirm: applied => end(true, applied),
      cancel: () => end(false),
      baseline: () => optimisticModels.get(botId)?.before ?? before,
      snapshotBlock: () => {
        const entry = optimisticModels.get(botId)
        return entry?.clearedBlocked !== undefined
          ? { clearedBlocked: entry.clearedBlocked, clearedBlockedToken: entry.clearedBlockedToken, clearedBlockedModel: entry.clearedBlockedModel }
          : undefined
      },
      revertBaseline: (prev, block) => {
        const entry = optimisticModels.get(botId)
        if (entry !== undefined && prev !== undefined) entry.before = { ...prev }
        if (entry !== undefined && block !== undefined && blockedWrites.get(botId) === block.clearedBlockedToken) {
          entry.clearedBlocked = block.clearedBlocked
          entry.clearedBlockedToken = block.clearedBlockedToken
          entry.clearedBlockedModel = block.clearedBlockedModel
        }
      },
      noteMoved: (info) => {
        const entry = optimisticModels.get(botId)
        if (!entry || !info?.sessionId) return
        const existing = entry.movedSessions.get(info.sessionId)
        entry.movedSessions.set(info.sessionId, { prior: existing !== undefined ? existing.prior : info.prior, gen: info.gen, to: info.to, before: info.before })
      },
      movedSessions: () => optimisticModels.get(botId)?.movedSessions,
      restoreBlock: (target) => {
        const entry = optimisticModels.get(botId)
        if (entry?.clearedBlocked !== undefined
          && entry.clearedBlockedToken !== undefined
          && blockedWrites.get(botId) === entry.clearedBlockedToken
          && target.model === entry.clearedBlockedModel
          && target.blocked === undefined) {
          target.blocked = entry.clearedBlocked
          bumpBlockedWrite(botId)
          entry.clearedBlocked = undefined
        }
      },
      wasConfirmed: () => confirmed,
    }
  }
  const renameChains = new Map()
  function withBotRename(botId, run) {
    const prev = renameChains.get(botId) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(run)
    renameChains.set(botId, next)
    const release = () => { if (renameChains.get(botId) === next) renameChains.delete(botId) }
    next.then(release, release)
    return next
  }

  const picking = new Map()
  async function whilePicking(bot, run) {
    picking.set(bot.id, (picking.get(bot.id) ?? 0) + 1)
    try {
      return await run()
    } finally {
      const remaining = picking.get(bot.id) - 1
      if (remaining === 0) picking.delete(bot.id)
      else picking.set(bot.id, remaining)
    }
  }

  async function restoreSessions(bot, before, movedSessions, allowFallback = true) {
    if (movedSessions && movedSessions.size > 0) {
      const parsedFallback = allowFallback && before.model ? splitRef(before.model) : undefined
      const fallback = parsedFallback?.provider && parsedFallback?.model
        ? { ...parsedFallback, ...(before.effort === undefined ? {} : { reasoningEffort: before.effort }) }
        : undefined
      let firstError
      for (const [sessionId, moved] of movedSessions) {
        if (moved?.gen !== undefined && rt.sessionSelectGenOf?.(sessionId) !== moved.gen) continue
        const prior = moved?.prior
        const target = prior?.provider && prior?.model ? prior : fallback
        if (!target) continue
        try {
          await rt.selectSessionModel?.(sessionId, target, undefined,
            moved?.gen === undefined ? undefined : { expectedGen: moved.gen, ...(moved.to ? { expectedCurrent: moved.to } : {}), ...(moved.before ? { expectedBefore: moved.before } : {}) })
        } catch (error) {
          firstError ??= error
          rt.warn('ds-bot: the model of %s in Session %s was not selected again: %s',
            bot.name, sessionId, error?.message ?? error)
        }
      }
      if (firstError !== undefined) throw firstError
      return
    }
    if (allowFallback && before.model !== undefined) {
      await rt.applyModel(bot, { force: true })
    }
  }

  const restoreModelFields = (target, saved) => {
    putModelFields(target, saved)
    rt.noteModelRollback?.(target.id, target.model)
    if (target.model !== undefined && rt.answeredModelOf?.(target.id) === target.model) {
      target.previousModel = target.model
    }
  }

  // An accepted switch undone because the rest of its update was refused: the old fields back,
  // and the old selection on the Bot's Sessions again.
  async function restoreModel(bot, before, restoreBlocked, movedSessions, confirmedWriteToken) {
    return whilePicking(bot, async () => {
      if (confirmedWriteToken === undefined || confirmedModelWriteOf(bot.id) !== confirmedWriteToken) return
      const optEntry = optimisticModels.get(bot.id)
      if (optEntry !== undefined) optEntry.before = { ...before }
      restoreModelFields(bot, before)
      const restoreToken = bumpModelWrite(bot.id)
      const restoreConfirmed = bumpConfirmedModelWrite(bot.id)
      restoreBlocked?.(bot)
      try {
        await restoreSessions(bot, before, movedSessions)
      } catch (error) {
        rt.warn('ds-bot: the model of %s was not selected again: %s',
          bot.name, error?.message ?? error)
      }
      if (confirmedModelWriteOf(bot.id) !== restoreConfirmed || modelWrites.get(bot.id) !== restoreToken) return
      restoreModelFields(bot, before)
      await rt.save({ required: true }).catch(() => rt.save({ required: true })).catch(error =>
        rt.warn('ds-bot: the restored model of %s was not saved: %s', bot.name, error?.message ?? error))
    })
  }

  async function switchModel(bot, patch, modelRef, effortId, modelEntry, advanceModelRev, checkSolverChange, deferCommit = false, switchState = { clearedBlocked: undefined, clearedBlockedToken: undefined, modelWriteToken: undefined, confirmedWriteToken: undefined, movedSessions: new Map() }) {
    let before = optimisticModels.has(bot.id) ? { ...optimisticModels.get(bot.id).before } : modelFields(bot)
    const blockedBefore = bot.blocked
    const choose = (target = bot, note = true, meta) => {
      if (patch.model !== undefined) {
        const useDrafted = note && meta !== undefined
        if (useDrafted && meta.draftedPrevious !== undefined) {
          target.previousModel = meta.draftedPrevious
        }
        rt.noteModelChoice?.(target, modelRef ?? undefined, { dryRun: !note, keepPrevious: useDrafted })
        // A failure that blocked the Bot was its old model's (turns.js).
        if ((modelRef ?? undefined) !== target.model) {
          if (note && Object.hasOwn(target, 'blocked')) {
            switchState.clearedBlocked = target.blocked
            switchState.clearedBlockedToken = bumpBlockedWrite(bot.id)
          }
          delete target.blocked
        }
        if ((modelRef ?? undefined) !== target.model && patch.speed === undefined) delete target.speed
        if (modelRef === null) delete target.model
        else target.model = modelRef
      }
      if (patch.effort !== undefined) {
        if (effortId === null) delete target.effort
        else target.effort = effortId
      }
      if (patch.speed === null || patch.speed === '') delete target.speed
      else if (patch.speed !== undefined) target.speed = { model: target.model, value: patch.speed }
      if (note) switchState.modelWriteToken = bumpModelWrite(bot.id)
    }
    return whilePicking(bot, async () => {
      if (modelEntry !== undefined) {
        let selected = false
        const checkChoice = () => {
          if (rt.botOf(bot.id) !== bot || (selected ? bot.model !== modelRef
            : !ownsModelFields(bot, before) || bot.blocked !== blockedBefore)) {
            throw new Error('The Bot changed during model selection.')
          }
          // The live list, before DSH selects anything (#2026).
          if (!selected && patch.model !== undefined && modelRef != null) {
            rt.assertOwnToolsModel?.(bot, { next: modelRef, denyTools: bot.denyTools })
          }
          if (!selected) checkSolverChange()
        }
        try {
          await rt.applyModel(bot, { force: true, modelEntry, checkChoice, selected: () => {
            // The store saves the whole team. Publish the pick and its revision
            // together once the own chat has accepted the route.
            choose()
            switchState.confirmedWriteToken = bumpConfirmedModelWrite(bot.id)
            advanceModelRev()
            selected = true
          } })
        } catch (error) {
          if (!selected) checkChoice()
          throw error
        }
        return
      }
      const modelWriteBefore = modelWriteOf(bot.id)
      await rt.assertReadableRoute?.(bot, modelRef === undefined ? bot.model : modelRef)
      // The live list, right before the pick is written (#2026).
      if (patch.model !== undefined && modelRef != null) {
        rt.assertOwnToolsModel?.(bot, { next: modelRef, denyTools: bot.denyTools })
      }
      checkSolverChange()
      before = optimisticModels.has(bot.id) ? { ...optimisticModels.get(bot.id).before } : modelFields(bot)
      let preview
      let committed = false
      let confirmedBefore
      const commit = (meta) => {
        if (committed) return false
        if (meta !== undefined && modelWriteOf(bot.id) !== modelWriteBefore) {
          committed = true
          switchState.modelWriteToken = modelWriteBefore
          return false
        }
        committed = true
        choose(bot, true, meta)
        if (deferCommit) {
          confirmedBefore = confirmedModelWriteOf(bot.id)
          switchState.confirmedWriteToken = bumpConfirmedModelWrite(bot.id)
        }
        return true
      }
      const checkSelection = () => {
        checkSolverChange()
        if (deferCommit && !committed && modelWriteOf(bot.id) !== modelWriteBefore) {
          throw refusal('The Bot changed during model selection.')
        }
      }
      let opt
      if (deferCommit) {
        preview = { ...bot }
        choose(preview, false)
      } else {
        commit()
        opt = trackOptimisticModel(bot.id, before, target => choose(target, false), switchState.clearedBlocked, switchState.clearedBlockedToken)
      }
      const superseded = () => !deferCommit && switchState.modelWriteToken !== undefined && modelWriteOf(bot.id) !== switchState.modelWriteToken
      let pendingLeftover
      let confirmedMoved
      let confirmedBlock
      const confirmOpt = (applied) => {
        if (opt === undefined) return
        if (superseded()) {
          pendingLeftover = opt.cancel() ?? pendingLeftover
          return
        }
        if (!opt.wasConfirmed()) {
          const base = opt.baseline()
          switchState.modelBefore = { ...base }
          confirmedBlock = opt.snapshotBlock()
          if (base.model !== undefined && bot.model !== base.model && rt.answeredModelOf?.(bot.id) === base.model) {
            bot.previousModel = base.model
          }
          const shared = opt.movedSessions()
          if (shared && shared.size > 0) {
            confirmedMoved = new Map(shared)
            for (const [sessionId, moved] of shared) {
              switchState.movedSessions.set(sessionId, { prior: moved.prior, gen: moved.gen, to: moved.to, before: moved.before })
            }
          }
          confirmedBefore = confirmedModelWriteOf(bot.id)
          switchState.confirmedWriteToken = bumpConfirmedModelWrite(bot.id)
        }
        opt.confirm(applied)
      }
      let sessionChanged = false
      try {
        await rt.applyModel(bot, {
          force: true,
          requireReadable: true,
          ...(deferCommit ? { preview, applyDraft: draft => choose(draft, false), commit } : { confirmOptimistic: confirmOpt, superseded }),
          checkChoice: checkSelection,
          selected: (info) => {
            sessionChanged = true
            opt?.noteMoved(info)
            if (info?.sessionId && !switchState.movedSessions.has(info.sessionId)) {
              switchState.movedSessions.set(info.sessionId, { prior: info.prior, gen: info.gen, to: info.to, before: info.before })
            }
          },
        })
        confirmOpt()
        if (pendingLeftover !== undefined) {
          await restoreSessions(bot, pendingLeftover.before, pendingLeftover.movedSessions, true).catch(error =>
            rt.warn('ds-bot: the model of %s was not selected again: %s', bot.name, error?.message ?? error))
        }
        if (deferCommit && !committed) {
          let draftedPrevious
          await rt.save({
            required: true,
            beforeWrite: () => {
              checkSelection()
              if (rt.botOf(bot.id) !== bot || bot.shellHeld !== undefined) throw refusal('The Bot changed during model selection.')
            },
            botDraft: () => {
              const draft = { ...bot }
              choose(draft, false)
              draftedPrevious = draft.previousModel
              return draft
            },
            afterWrite: () => commit({ draftedPrevious }),
          })
        }
      } catch (error) {
        const rollbackBefore = opt?.wasConfirmed() ? (switchState.modelBefore ?? before) : (opt?.baseline() ?? before)
        const expectedToken = committed ? switchState.modelWriteToken : modelWriteBefore
        const ownsWrite = expectedToken === undefined || modelWriteOf(bot.id) === expectedToken
        const sharedSource = opt?.wasConfirmed() ? confirmedMoved : opt?.movedSessions()
        if (ownsWrite && sharedSource) {
          for (const [sessionId, moved] of sharedSource) {
            switchState.movedSessions.set(sessionId, { prior: moved.prior, gen: moved.gen, to: moved.to, before: moved.before })
          }
        }
        let restoreToken
        if (committed && ownsWrite) {
          if (opt?.wasConfirmed()) opt.revertBaseline(rollbackBefore, confirmedBlock)
          if (switchState.confirmedWriteToken !== undefined) {
            restoreConfirmedModelWrite(bot.id, switchState.confirmedWriteToken, confirmedBefore)
          }
          restoreModelFields(bot, rollbackBefore)
          restoreToken = bumpModelWrite(bot.id)
          switchState.restoreBlocked?.(bot)
          opt?.restoreBlock(bot)
        }
        const leftover = opt?.cancel()
        if (leftover !== undefined) {
          for (const [sessionId, moved] of leftover.movedSessions) {
            switchState.movedSessions.set(sessionId, { prior: moved.prior, gen: moved.gen, to: moved.to, before: moved.before })
          }
        }
        if (sessionChanged || switchState.movedSessions.size > 0) {
          try {
            await restoreSessions(bot, leftover?.before ?? rollbackBefore, switchState.movedSessions, ownsWrite || leftover !== undefined)
          } catch (restoreError) {
            rt.warn('ds-bot: the model of %s was not selected again: %s',
              bot.name, restoreError?.message ?? restoreError)
          }
          if (committed && ownsWrite && modelWriteOf(bot.id) === restoreToken) restoreModelFields(bot, rollbackBefore)
        }
        const answeredChanged = bot.previousModel !== rollbackBefore.previousModel
        if (committed && (deferCommit || sessionChanged || opt?.wasConfirmed() || answeredChanged) && ownsWrite && modelWriteOf(bot.id) === restoreToken) await rt.save().catch(() => {})
        rt.warn('ds-bot: the model of %s was not changed: %s', bot.name, error?.message ?? error)
        if (typeof error?.code === 'string' && error.code.startsWith('bot/')) throw error
        const wanted = patch.model !== undefined ? modelRef ?? 'no model'
          : patch.effort === undefined ? 'this speed' : 'this thinking level'
        throw refusal(`${bot.name} could not switch to ${wanted}. `
          + `It stays on ${rollbackBefore.model ?? 'its current model'}.`, { cause: error })
      } finally {
        opt?.cancel()
      }
    })
  }

  async function setFlags(id, { pinned, hidden, sectionId }) {
    const entry = rt.botOf(id) ?? rt.roomOf(id) ?? rt.own(state.agents, id)
    if (entry === undefined) throw refusal('Unknown conversation')
    if (typeof pinned === 'boolean') entry.pinned = pinned
    if (typeof hidden === 'boolean') entry.hidden = hidden
    if (sectionId !== undefined) {
      if (sectionId === null || sectionId === '' || id === state.mainBotIds[0]) delete entry.sectionId
      else if (typeof sectionId === 'string' && (state.sections ?? []).some(sec => sec.id === sectionId)) entry.sectionId = sectionId
      else throw refusal('Unknown section')
    }
    await rt.save()
    return entry
  }

  async function saveSection({ id, name, collapsed, color, items, add, remove } = {}) {
    if (color !== undefined && color !== null && color !== '' && !SECTION_COLORS.includes(color)) {
      throw refusal('Unknown section color')
    }
    const list = (state.sections ??= [])
    let sec
    if (id !== undefined && id !== null && id !== '') {
      sec = list.find(entry => entry.id === id)
      if (sec === undefined) throw refusal('Unknown section')
      if (name !== undefined) sec.name = cleanSectionName(name, sec.id)
      if (typeof collapsed === 'boolean') {
        if (collapsed) sec.collapsed = true
        else delete sec.collapsed
      }
      if (color !== undefined) {
        if (color === null || color === '') delete sec.color
        else sec.color = color
      }
    } else {
      const clean = name !== undefined && String(name).trim() !== '' ? cleanSectionName(name) : freshSectionName()
      sec = {
        id: `sec-${randomUUID().slice(0, 8)}`,
        name: clean,
        ...(collapsed === true ? { collapsed: true } : {}),
        ...(SECTION_COLORS.includes(color) ? { color } : {}),
      }
      list.push(sec)
    }
    const entryOf = entryId => (entryId === state.mainBotIds[0] ? undefined : rt.botOf(entryId) ?? rt.roomOf(entryId) ?? rt.own(state.agents, entryId))
    if (Array.isArray(items)) {
      const keep = new Set(items)
      for (const entry of [...Object.values(state.bots), ...Object.values(state.rooms), ...Object.values(state.agents)]) {
        if (entry.sectionId === sec.id && !keep.has(entry.id)) delete entry.sectionId
      }
      for (const itemId of keep) {
        const entry = entryOf(itemId)
        if (entry !== undefined) entry.sectionId = sec.id
      }
    }
    for (const itemId of add ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined) entry.sectionId = sec.id
    }
    for (const itemId of remove ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined && entry.sectionId === sec.id) delete entry.sectionId
    }
    await rt.save()
    return sec
  }

  async function reorderSections(ids) {
    if (!Array.isArray(ids)) throw refusal('Section order must be an array of section ids')
    const list = (state.sections ??= [])
    const byId = new Map(list.map(sec => [sec.id, sec]))
    const next = []
    for (const id of ids) {
      const sec = byId.get(id)
      if (sec !== undefined) {
        next.push(sec)
        byId.delete(id)
      }
    }
    for (const sec of byId.values()) next.push(sec)
    state.sections = next
    await rt.save()
    return state.sections
  }

  async function deleteSection(id) {
    const list = (state.sections ??= [])
    if (!list.some(sec => sec.id === id)) throw refusal('Unknown section')
    state.sections = list.filter(sec => sec.id !== id)
    for (const entry of [...Object.values(state.bots), ...Object.values(state.rooms), ...Object.values(state.agents)]) {
      if (entry.sectionId === id) delete entry.sectionId
    }
    await rt.save()
  }

  // ---------------------------------------------------------------------------
  // Group chat settings. The user and every Main Bot may change any group; a group's
  // admin may change its own group but not delete it. Only a member can be admin.

  const roomBusy = id => [...rt.roomProgress.values()].some(round => round.roomId === id)
  const autoRoomName = members => ['You', ...members.map(id => rt.botOf(id)?.name).filter(Boolean)].join(', ')
  // A notice past the limit is refused rather than silently cut (#710).
  const cleanNotice = (text) => {
    const notice = String(text ?? '').trim()
    if (notice.length > ROOM_NOTICE_MAX) throw refusal(`A group's notice can hold at most ${ROOM_NOTICE_MAX} characters; this one has ${notice.length}`)
    return notice
  }

  function cleanRoomName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, ROOM_NAME_MAX)
    if (next !== '' && (rt.findRooms(next).some(room => room.id !== selfId) || isHeld('room', next))) throw refusal(`Another group chat is already called "${next}"`)
    return next
  }

  async function retitleRoom(room) {
    try {
      const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
      await ctx.sessionTitle.rename(agent.session, room.name)
    } catch (error) {
      rt.warn('omni-ui: group title for %s not updated: %s', room.name, error)
    }
  }

  // Groups without a chosen name are named after their members, so they follow renames.
  async function followMemberNames(rooms = Object.values(state.rooms)) {
    for (const room of rooms) {
      if (room.named) continue
      const next = autoRoomName(room.members)
      if (next === room.name) continue
      room.name = next
      await retitleRoom(room)
    }
  }

  function checkMembers(members) {
    if (members.length < 2) throw refusal('A group chat needs at least two Bots')
    if (members.length > ROOM_MAX_MEMBERS) throw refusal(`A group chat holds at most ${ROOM_MAX_MEMBERS} Bots`)
    rt.checkNoPrivate(members)
  }

  // A Main Bot leads the groups it makes; a group the user makes is led by a Main Bot
  // member when it has one.
  const defaultAdmin = (members, createdBy) => (members.includes(createdBy) ? createdBy : members.find(rt.isMain) ?? null)

  async function createRoom({ members: memberIds = [], name: roomName, notice, mode, admin, createdBy, section, sectionId } = {}) {
    const members = [...new Set(memberIds)].filter(isLive)
    checkMembers(members)
    rt.checkGuardGroupJoin(members)
    const custom = cleanRoomName(roomName ?? '')
    const adminId = admin !== undefined ? admin : defaultAdmin(members, createdBy)
    if (adminId !== null && !members.includes(adminId)) throw refusal('The admin must be a member of the group')
    if (mode !== undefined && !ROOM_MODES.includes(mode)) throw refusal(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    if (section !== undefined || sectionId !== undefined) resolveSectionInput({ section, sectionId }, { allowCreate: false })
    return holdName('room', custom, () => buildRoom({ members, custom, notice, mode, adminId, createdBy, section, sectionId }))
  }

  async function buildRoom({ members, custom, notice, mode, adminId, createdBy, section, sectionId }) {
    const title = custom || autoRoomName(members)
    // The group's own Session only relays; like a member's it moves to a fresh part
    // in the group's folder once the group has one (parts.js).
    const { sessionId: id, opened } = await createSession(title, { group: true, opening: true })
    let room
    try {
      // A member deleted while the Session was made stays out, and the group is checked
      // again as it is written.
      const live = members.filter(isLive)
      checkMembers(live)
      rt.checkGuardGroupJoin(live)
      const lead = adminId === null || live.includes(adminId) ? adminId : defaultAdmin(live, createdBy)
      const name = custom || autoRoomName(live)
      if ((section !== undefined || sectionId !== undefined) && createdBy !== undefined
        && !(rt.isChief(createdBy) || (state.positions !== 1 && rt.isMain(createdBy)))) {
        throw refusal('Only the chief of staff can place group chats in sidebar sections.')
      }
      const resolvedSecId = resolveSectionInput({ section, sectionId })
      room = {
        id,
        name,
        ...(opened ? { opened: { part: id, turn: OPENING_TURN } } : {}),
        ...(custom ? { named: true } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        members: live,
        admin: lead,
        mode: mode ?? 'admin',
        notice: cleanNotice(notice),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
      }
      state.rooms[id] = room
      await rt.save()
      // The Session was resolved before the group owned it, so its relay tool lands now.
      const roomAgent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(id)
      if (roomAgent !== undefined) rt.hideBotUnusedTools?.(roomAgent)
      if (name !== title) await retitleRoom(room)
      return room
    } catch (error) {
      // The group's Session was already made: archive it instead of leaving an orphan.
      if (room !== undefined && state.rooms[id] === room) {
        for (const seat of Object.values(room.sessions ?? {})) rt.endGrants?.(seat, 'group')
        delete state.rooms[id]
        void rt.save().catch(() => {})
      }
      rt.dropGrantsForSession?.(id)
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('omni-ui: archiving the Session for %s failed: %s', title, archiveError))
      throw error
    }
  }

  function roomEditorIsMain(room, actorId) {
    const byChief = actorId === undefined || rt.isChief(actorId) || (state.positions !== 1 && rt.isMain(actorId))
    if (!byChief && !rt.isAdminOf(room, actorId)) {
      throw refusal(`Only the user, the chief of staff, or the responsible member of "${room.name}" can change it`)
    }
    return byChief
  }

  function roomMembersAfter(room, patch) {
    const members = Array.isArray(patch.members) ? [...new Set(patch.members)] : [...room.members]
    for (const member of patch.add ?? []) if (!members.includes(member)) members.push(member)
    return members.filter(member => !(patch.remove ?? []).includes(member) && isLive(member))
  }

  const roomAdditions = (room, members) => members.filter(member => !room.members.includes(member))
  rt.checkRoomJoins = (room, patch, actorId) => {
    roomEditorIsMain(room, actorId)
    const joining = roomAdditions(room, roomMembersAfter(room, patch))
    rt.checkGuardGroupJoin(joining)
    return joining.map(rt.botOf)
  }

  // What a change would write to the group as it is now, or why it cannot be made. It
  // reads only the team, so updateRoom runs it to fail fast and again after its last
  // await: another change or a deleted Bot may have come in meanwhile, and `add` and
  // `remove` apply to the members the group has then.
  function planRoomChange(room, patch, actorId) {
    const byAdmin = !roomEditorIsMain(room, actorId)
    const members = roomMembersAfter(room, patch)
    // A group left with one Bot by a deletion can still change its other settings.
    const current = room.members.filter(isLive)
    if (members.length !== current.length || members.some(member => !current.includes(member))) checkMembers(members)
    rt.checkGuardGroupJoin(roomAdditions(room, members))
    let admin = room.admin ?? null
    if (patch.admin !== undefined) {
      admin = patch.admin || null
      if (admin === null && byAdmin) throw refusal('Hand the responsible member role to another member instead of leaving the group without one')
      if (admin !== null && !members.includes(admin)) throw refusal(`${rt.botOf(admin)?.name ?? 'That Bot'} must be a member to be the responsible member`)
    }
    if (admin !== null && !members.includes(admin)) {
      if (byAdmin && admin === actorId) throw refusal('Hand the responsible member role to another member before leaving the group')
      admin = null
    }
    if (patch.mode !== undefined && !ROOM_MODES.includes(patch.mode)) throw refusal(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    const notice = patch.notice === undefined ? undefined : cleanNotice(patch.notice)
    if (patch.workDir !== undefined && byAdmin) throw refusal(`Only the user or the chief of staff can set the folder of "${room.name}"`)
    if (patch.extraDirs !== undefined && byAdmin) throw refusal(`Only the user or the chief of staff can set the extra folders of "${room.name}"`)
    if ((patch.section !== undefined || patch.sectionId !== undefined) && byAdmin) {
      throw refusal(`Only the user or the chief of staff can move "${room.name}" between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    // A Bot's own permissions are the user's to set, so a group's are too.
    if (patch.permission !== undefined && actorId !== undefined) throw refusal(`Only the user can set the permissions of "${room.name}"`)
    const permission = patch.permission === undefined ? undefined : rt.cleanRoomPermission(patch.permission)
    // The second run is the last check before the change is written, so no other change
    // can take the name in between.
    const name = patch.name === undefined ? undefined : cleanRoomName(patch.name, room.id)
    return { members, admin, name, notice, permission }
  }

  // `actorId` is the Bot asking, or undefined for the user. Returns what changed, in words.
  async function updateRoom(id, patch, actorId) {
    const leave = patch.workDir !== undefined || patch.extraDirs !== undefined ? rt.enterOwnership?.() ?? (() => {}) : () => {}
    try {
      const asked = rt.roomOf(id)
      if (asked === undefined) throw refusal('Unknown group chat')
      planRoomChange(asked, patch, actorId)
      const moving = patch.workDir !== undefined
      const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
      const extraDirs = patch.extraDirs === undefined ? undefined : (await rt.cleanExtraDirs?.(patch.extraDirs ?? []) ?? [])
      for (const path of [...(workDir === undefined ? [] : [workDir]), ...(extraDirs ?? [])]) {
        const clash = await rt.privateClash(path)
        if (clash) throw refusal(`${path} is in or around the folder of ${clash.name}, a private Bot, so a group cannot work there`)
      }
      // No await from here until every change is written.
      const room = rt.roomOf(id)
      if (room === undefined) throw refusal('Unknown group chat')
      const { members, admin, name, notice, permission } = planRoomChange(room, patch, actorId)

      const changes = []
      const names = ids => ids.map(member => rt.botOf(member)?.name).filter(Boolean).join(', ')
      const added = members.filter(member => !room.members.includes(member))
      const removed = room.members.filter(member => !members.includes(member))
      const addedAt = changes.length
      if (added.length > 0) changes.push(`added ${names(added)}`)
      // A deleted Bot still listed goes without a word.
      if (names(removed) !== '') changes.push(`removed ${names(removed)}`)
      const publishMembership = () => {
        // A member who leaves and comes back starts from a fresh look at the log.
        for (const member of removed) {
          if (room.seen) delete room.seen[member]
          // Its group Session leaves the team's maps here, and that Session is the only lineage
          // a fresh-Session task armed there has (#584, L5): capture the ids now and let the
          // pause finish on its own, so this change stays written without an await.
          const parts = (room.segments?.[member] ?? []).map(part => part.sessionId)
          const lost = [room.sessions?.[member], ...parts].filter(Boolean)
          if (lost.length > 0) {
            void rt.revokeNewSchedules?.(member, lost)
              .catch(error => rt.warn('ds-bot: the fresh-Session tasks of %s were not paused: %s',
                member, error))
          }
          rt.dropGroupSession(room, member)
        }
        room.members = members
        room.admin = admin
      }
      if (admin !== (room.admin ?? null)) changes.push(admin ? `made ${rt.botOf(admin).name} the admin` : 'removed the admin')
      const before = room.name
      const strictMembership = [4, 5].includes(state.version) && removed.length > 0
      if (strictMembership) {
        const original = JSON.stringify(room)
        const check = () => {
          if (rt.roomOf(id) !== room || JSON.stringify(room) !== original) throw refusal('The group changed. Try again.')
          const current = planRoomChange(room, patch, actorId)
          if (JSON.stringify(current.members) !== JSON.stringify(members) || current.admin !== admin) {
            throw refusal('The group changed. Try again.')
          }
        }
        await rt.saveCopy(team => {
          check()
          const target = rt.own(team.rooms, id)
          const dismissTeamCards = (sid) => {
            const q = team.questions?.[sid]
            if (q !== undefined) {
              if (typeof q?.callId === 'string') {
                const target = typeof q.callSessionId === 'string' ? q.callSessionId : sid
                team.closedCards ??= {}
                team.closedCards[target] = { ...rt.own(team.closedCards, target), [q.callId]: 'dismissed' }
              }
              delete team.questions[sid]
            }
            const v = team.views?.[sid]
            if (v !== undefined) {
              if (typeof v?.callId === 'string') {
                const target = typeof v.callSessionId === 'string' ? v.callSessionId : sid
                team.closedCards ??= {}
                team.closedCards[target] = { ...rt.own(team.closedCards, target), [v.callId]: 'dismissed' }
              }
              delete team.views[sid]
            }
          }
          for (const member of removed) {
            const sessionId = target.sessions?.[member]
            if (target.seen) delete target.seen[member]
            if (target.memberDirs) delete target.memberDirs[member]
            if (sessionId === undefined) continue
            delete target.sessions[member]
            for (const part of target.segments?.[member] ?? []) {
              dismissTeamCards(part.sessionId)
              delete team.switching[part.sessionId]
            }
            if (target.segments) delete target.segments[member]
            dismissTeamCards(sessionId)
            delete team.switching[sessionId]
          }
          target.members = members
          target.admin = admin
          if (!target.named) target.name = autoRoomName(members)
        }, { beforeCommit: check, afterWrite: () => {
          const releaseScope = rt.holdRemovedRoomScopes?.(removed.map(member => room.sessions?.[member]).filter(Boolean))
          publishMembership()
          if (!room.named) room.name = autoRoomName(members)
          rt.syncScopedTools?.()
          releaseScope?.()
        } })
        if (!moving && extraDirs === undefined && patch.mode === undefined && notice === undefined && name === undefined && permission === undefined
          && patch.section === undefined && patch.sectionId === undefined) {
          if (room.name !== before) {
            changes.push(`renamed it "${room.name}"`)
            await retitleRoom(room)
          }
          return { room, changes }
        }
      } else {
        publishMembership()
      }
      if (patch.mode !== undefined && patch.mode !== room.mode) {
        room.mode = patch.mode
        changes.push(patch.mode === 'admin' ? 'plain messages now go to the admin first' : 'every member now replies in turn')
      }
      if (notice !== undefined && notice !== (room.notice ?? '')) {
        room.notice = notice
        changes.push(notice ? 'updated the notice' : 'cleared the notice')
      }
      // Members' group conversations move on to the folder at their next turn there;
      // the group's own Session moves the same way, now when it is idle.
      if (moving && workDir !== room.workDir) {
        delete room.folderNotice
        if (workDir === undefined) delete room.workDir
        else {
          room.workDir = workDir
          room.scoped = true
        }
        rt.endGrants?.([rt.sessionOfRoom(room), ...Object.values(room.sessions ?? {})], 'group')
        // A member's own pick for this group gives way to the group's folder, and a
        // cleared one does not bring it back.
        delete room.memberDirs
        changes.push(workDir ? `every member now works in ${workDir} here` : 'every member works in its own folder again')
        void rt.followFolder({ roomId: room.id })
      }
      if (extraDirs !== undefined && extraDirs.join('\n') !== (room.extraDirs ?? []).join('\n')) {
        if (extraDirs.length === 0) delete room.extraDirs
        else room.extraDirs = extraDirs
        rt.endGrants?.([rt.sessionOfRoom(room), ...Object.values(room.sessions ?? {})], 'group')
        changes.push(extraDirs.length > 0 ? `every member also works in ${extraDirs.join(', ')} here` : 'removed the extra folders')
      }
      if (name !== undefined) {
        if (name !== '') {
          room.named = true
          room.name = name
        } else {
          delete room.named
        }
      }
      if (!room.named) room.name = autoRoomName(room.members)
      // The preset is written before its first await; the members' Sessions follow it. One
      // that was kept but did not reach every Session: the update goes on, and the person is
      // told last.
      let unapplied
      // RFC 0039: no grant is offered in this room until its new level is saved, or fails to be.
      const releaseRoom = permission === undefined ? undefined
        : rt.holdGrants?.({ roomId: room.id }, () => room.permission)
      let roomThrew = true
      try {
        const releveled = permission !== undefined && await rt.setRoomPermission(room, permission).catch((error) => {
          if (error?.levelNotApplied !== true) throw error
          unapplied = error
          return true
        })
        if (releveled) {
          changes.push(permission ? `every member now works with the ${permission} permissions here` : 'every member uses its own permissions again')
        }
        if (room.name !== before) {
          changes.push(`renamed it "${room.name}"`)
          await retitleRoom(room)
        }
        if (patch.section !== undefined || patch.sectionId !== undefined) {
          if (actorId !== undefined && !(rt.isChief(actorId) || (state.positions !== 1 && rt.isMain(actorId)))) {
            throw refusal(`Only the user or the chief of staff can move "${room.name}" between sidebar sections`)
          }
          const nextSecId = resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
          if ((nextSecId ?? undefined) !== room.sectionId) {
            if (nextSecId === null || nextSecId === undefined) {
              delete room.sectionId
              changes.push('removed it from its sidebar section')
            } else {
              room.sectionId = nextSecId
              const secName = (state.sections ?? []).find(sec => sec.id === nextSecId)?.name ?? nextSecId
              changes.push(`moved it to section "${secName}"`)
            }
          }
        }
        await rt.save()
        roomThrew = false
      } finally { releaseRoom?.(roomThrew) }
      // The words say what the group holds now: a Bot whose deletion began during the
      // awaits above has left it again, so it is not reported as added.
      const kept = added.filter(member => room.members.includes(member) && isLive(member))
      if (kept.length < added.length) changes.splice(addedAt, 1, ...(kept.length > 0 ? [`added ${names(kept)}`] : []))
      if (unapplied !== undefined) throw unapplied
      return { room, changes }
    } finally { leave() }
  }

  function deleteRoom(id, options) {
    return withGrantHold(rt, { roomId: id }, undefined, () => deleteRoomHeld(id, options))
  }

  async function deleteRoomHeld(id, { check } = {}) {
    const room = rt.roomOf(id)
    if (room === undefined) throw refusal('Unknown group chat')
    check?.()
    // A fresh-Session task armed from one of these Sessions has no other lineage (#584, L5).
    for (const botId of Object.keys(room.sessions ?? {})) {
      if (rt.roomOf(id) !== room) throw refusal('The group chat changed before deletion.')
      check?.()
      const parts = (room.segments?.[botId] ?? []).map(part => part.sessionId)
      const lost = [room.sessions[botId], ...parts]
      try {
        await rt.revokeNewSchedules?.(botId, lost)
      } catch (error) {
        rt.warn('ds-bot: the fresh-Session tasks of %s were not paused: %s', botId, error)
      }
    }
    if (rt.roomOf(id) !== room) throw refusal('The group chat changed before deletion.')
    check?.()
    // Every Session whose composer the group's chat may have used, read before its members'
    // Sessions leave the room: its own earlier parts, each member's group Session and its
    // parts, and its own current Session last.
    const sweep = [
      ...(room.parts ?? []).map(part => part.sessionId),
      ...Object.entries(room.sessions ?? {}).flatMap(([botId, sessionId]) => [...(room.segments?.[botId] ?? []).map(part => part.sessionId), sessionId]),
      rt.sessionOfRoom(room),
    ]
    // Before the group's Sessions leave the state, which the archive reads.
    const archived = rt.archiveGroupMemory(room)
    for (const botId of Object.keys(room.sessions ?? {})) rt.dropGroupSession(room, botId)
    const sweepSet = new Set(sweep)
    for (const [sid, card] of Object.entries(state.questions ?? {})) {
      if (sweepSet.has(sid) || card?.roomId === id) {
        rt.closeCard(sid, card, 'dismissed')
        delete state.questions[sid]
      }
    }
    for (const [sid, card] of Object.entries(state.views ?? {})) {
      if (sweepSet.has(sid) || card?.roomId === id) {
        rt.closeCard(sid, card, 'dismissed')
        delete state.views[sid]
      }
    }
    // Its tasks keep the level they run at as a cap, then take their Bot's own or lower.
    rt.capTasks(task => rt.taskOfRoom(task, id))
    for (const segment of room.parts ?? []) delete state.switching[segment.sessionId]
    delete state.switching[rt.sessionOfRoom(room)]
    delete state.rooms[id]
    rt.roomInbox.delete(id)
    rt.dropGroupLines(id)
    await rt.reapplyTasks(task => rt.taskOfRoom(task, id))
    await archived
    const listed = noteDeletedParts(sweep)
    let failed
    try { failed = await saveForDelete() } catch (error) { unlistDraftSweep(listed); throw error }
    // Armed scheduled tasks refuse a plain archive and would keep delivering into
    // the deleted group; the session-stop that stopActivity runs removes them.
    await ctx.workspaceRegistry.archiveSession(rt.sessionOfRoom(room), { stopActivity: true })
      .catch(error => rt.warn('omni-ui: group chat %s not archived: %s', room.name, error))
    for (const part of sweep) await rt.releaseSession?.(part, { reason: 'archived' })
    // Only once the deletion is saved: a failed save leaves the Bot or group on disk with its records.
    if (failed === undefined) {
      for (const part of sweep) rt.purgeTaint?.(part)
    }
    if (failed === undefined) await forgetReadScopes(sweep, room.name)
    if (failed !== undefined) throw failed
  }

  // A deleted Bot's or group's Sessions leave their file-tool folder records, except one a
  // surviving Session's lineage still names (read-scope.js). A failure is warned and never
  // stops the deletion.
  async function forgetReadScopes(ids, name) {
    try {
      await rt.forgetReadScopes?.(ids)
    } catch (error) {
      rt.warn('ds-bot: the file-tool folder records of %s were not removed: %s', name, error)
    }
  }

  // The first Main Bot is the sidebar tile. `replace` gives a Main Bot's place to
  // another Bot in one step, so the team never has none; `primary` moves a Bot to the
  // front and keeps the others.
  async function setMain(id, main, options) {
    if (rt.hostAuthority === undefined) return writeMain(id, main, options)
    return rt.peopleQueue(() => writeMain(id, main, options))
  }

  // A legacy provider reads the Main mirror, including before positions commit.
  // An existing Main or Omni-kind Bot is already in the provider's operator set.
  const enlargesLegacyOmni = next => next.some(member => !state.mainBotIds.includes(member)
    && rt.botOf(member)?.kind !== 'omni' && !rt.omniRolePolicyReady?.(member))
  const checkOmniMembership = next => {
    if (enlargesLegacyOmni(next) && rt.positionOmniLink?.() !== false) {
      throw refusal('Update Omni or unlink it before changing Main Bots.')
    }
  }

  async function writeMain(id, main, { primary = false, replace } = {}) {
    const bot = rt.botOf(id)
    if (rt.chiefRecovery?.()) throw refusal('Pick the chief again before changing Main Bots.')
    if (bot === undefined) throw refusal('Unknown Bot')
    if (main && bot.private === true) throw refusal(`${bot.name} is private, so it cannot be a Main Bot`)
    const others = state.mainBotIds.filter(other => other !== id)
    const sharing = rt.hostAuthority !== undefined
    const apply = (team, next) => {
      const chosen = rt.own(team.bots, id)
      // The sidebar shows every Main Bot, so a hidden Bot would vanish again once demoted.
      if (main) delete chosen.hidden
      // A held setup greeting says "you are the Main Bot" and must stay with that role.
      for (const other of team.mainBotIds.filter(other => !next.includes(other))) {
        const demoted = rt.own(team.bots, other)
        if (demoted?.kickoff?.main) delete demoted.kickoff
      }
      if (team.positions === 1) {
        if (!Object.hasOwn(team, 'migrationNotices') && !rt.chiefAuthorityNoticePending?.(team)) team.migrationNotices = []
        team.chiefId = next[0]
        team.legacyTaskStart = team.legacyTaskStart.filter(member => !team.mainBotIds.includes(member) || next.includes(member))
      }
      team.mainBotIds = next
      if (next[0] && team.bots[next[0]]) delete team.bots[next[0]].sectionId
      if (sharing && main) {
        const people = peopleOf(chosen)
        if (people.mode === 'workspace') chosen.people = { ...people, mode: 'allowlist' }
      }
    }
    const demotedNativeBefore = next => state.mainBotIds
      .filter(member => !next.includes(member) && rt.nativeToolsBotOn?.(member) === true)
    const endDemotedNative = nativeBefore => {
      for (const member of nativeBefore) {
        const demoted = rt.botOf(member)
        if (demoted !== undefined && rt.nativeToolsBotOn?.(member) !== true) rt.endNativeTools?.(demoted)
      }
    }
    const prior = JSON.stringify(state.mainBotIds)
    const commit = async next => {
      const nativeBefore = demotedNativeBefore(next)
      const check = () => {
        if (rt.botOf(id) !== bot || deletions.has(id) || (main && bot.private)
          || JSON.stringify(state.mainBotIds) !== prior || rt.chiefRecovery?.()) throw refusal('The Bot team changed. Try again.')
        checkOmniMembership(next)
      }
      await rt.saveCopy(team => {
        check()
        apply(team, next)
      }, { beforeCommit: check, afterWrite: () => {
        apply(state, next)
        if (sharing) rt.accessChanged()
      } })
      endDemotedNative(nativeBefore)
    }
    if (main && replace !== undefined) {
      const unavailable = rt.readOnly()
      if (unavailable !== undefined) throw refusal(unavailable)
      if (deletions.has(id)) throw refusal('This Bot is being deleted')
      if (!state.mainBotIds.includes(replace) || rt.botOf(replace) === undefined) throw refusal('Only a Main Bot can be replaced')
      if (rt.isMain(id)) throw refusal('Choose a Bot that is not already a Main Bot')
      const next = state.mainBotIds.with(state.mainBotIds.indexOf(replace), id)
      // Publish the replacement only after the required copy reaches disk. Other
      // writes see either the earlier roster or the committed one.
      return commit(next)
    }
    let next
    if (!main) {
      if (!rt.isMain(id)) return
      if (rt.isChief?.(id)) throw refusal('Choose a replacement chief first.')
      if (others.length === 0) throw refusal('The team needs at least one Main Bot')
      next = others
    } else if (primary) {
      next = [id, ...others]
    } else {
      next = rt.isMain(id) ? state.mainBotIds : [...others, id]
    }
    // With caller access active, the role and its narrower grant reach disk together.
    if (sharing || state.positions === 1 || enlargesLegacyOmni(next)) return commit(next)
    const nativeBefore = demotedNativeBefore(next)
    apply(state, next)
    await rt.save()
    endDemotedNative(nativeBefore)
  }

  // #376: a second deleteBot of a Bot whose deletion still runs gets that deletion, so it
  // ends with it: it resolves once the Bot is deleted, or rejects with the same error when
  // the deletion fails and the Bot stays. Nothing runs twice. Once the first has ended,
  // the Bot is unknown (deleted) or can be deleted again (failed).
  function deleteBot(id) {
    const running = deletions.get(id)
    if (running !== undefined) return running
    const remove = () => deleteNow(id)
    const run = rt.skillLibrary?.duringBotDeletion(id, remove) ?? remove()
    deletions.set(id, run)
    const forget = () => { if (deletions.get(id) === run) deletions.delete(id) }
    run.then(forget, forget)
    return run
  }

  async function deleteNow(id) {
    const bot = rt.botOf(id)
    if (bot === undefined) throw refusal('Unknown Bot')
    if (rt.isMain(id)) throw refusal('A Main Bot cannot be deleted; remove its Main Bot role first')
    if (bot.dshAgentId !== undefined) throw refusal('Roll back DSH adoption before deleting the original DSH bot')
    const current = rt.chatOf(id)
    // Questions and exchange turns are kept per Session, so every part of the chat is cleared.
    const parts = new Set([id, current, ...(bot.segments ?? []).map(segment => segment.sessionId)])
    // Read before the Bot leaves its groups' Sessions: releaseBot tells who waits on them.
    const sessions = [...parts, ...rt.groupSessionsOf(id)]
    // #366: the Bot leaves its groups, and its admin roles, before the first await, so a
    // group change that goes on meanwhile sees it gone whichever call resumes first. Its
    // record stays until releaseBot is done: the archive and releaseBot read it (the Bots
    // told of the deletion hear its name), and a failure up to there leaves it in the
    // team, where putBack puts it back in the groups in `left`.
    return withGrantHold(rt, { botId: id }, undefined,
      () => deleteHeld(id, bot, parts, sessions))
  }

  async function deleteHeld(id, bot, parts, sessions) {
    const generation = rt.teamGeneration()
    deleting.add(id)
    const left = []
    for (const room of Object.values(state.rooms)) {
      const index = room.members.indexOf(id)
      if (index === -1) continue
      left.push({ room, index, admin: room.admin === id })
      room.members = room.members.filter(member => member !== id)
      if (room.admin === id) room.admin = null
    }
    // A Bot's already-armed fresh-Session tasks would keep opening Sessions after it is
    // gone, with no Bot left to bind them to (#584, L5). Pause them before its Sessions are
    // released; the records stay, and a failed deletion leaves them paused.
    try {
      await rt.revokeNewSchedules?.(id, sessions, { any: true })
    } catch (error) {
      rt.warn('ds-bot: the fresh-Session tasks of %s were not paused: %s', bot.name, error)
    }
    // `archiving` stands until the archive's path is known: the memory may already be
    // there, and no region of its own closes it yet.
    const closedArchive = bot.private === true ? {
      id: bot.id,
      name: bot.name,
      ...(bot.workDir === undefined ? {} : { workDir: bot.workDir }),
      ...(Array.isArray(bot.extraDirs) && bot.extraDirs.length > 0 ? { extraDirs: [...bot.extraDirs] } : {}),
      sessionIds: sessions,
      archiving: true,
    } : undefined
    let archived
    try {
      await rt.releaseBot(id, sessions)
      if (closedArchive !== undefined) state.privateArchives = [...(state.privateArchives ?? []).filter(entry => entry.id !== id), closedArchive]
      // #376: only once its Sessions are released, so a failed release keeps its memory.
      // Before the Bot and its group Sessions leave the state, which the archive reads.
      archived = rt.archiveBotMemory(id)
    } catch (error) {
      restoring.add(id)
      deleting.delete(id)
      try { await putBack(bot, left, generation) } finally {
        restoring.delete(id)
        if (rt.sameTeam(generation) && rt.botOf(id) === bot) rt.dropGrantsForBot?.(id)
      }
      throw error
    }
    // #376: only once its Sessions are released, so a failed release keeps the Bot's btw
    // cards and side chats. From here the deletion goes on (the Bots waiting on it were
    // told it was deleted), so a step that fails is warned and does not keep the Bot.
    for (const step of deleteSteps) {
      try {
        await step(id)
      } catch (error) {
        rt.warn('ds-bot: clearing Bot %s failed: %s', bot.name, error)
      }
    }
    deleting.delete(id)
    // Its tasks keep the level they run at as a cap, so the default cannot raise them.
    rt.capTasks(task => task.from === id)
    if (bot.permissionAuto) rt.endAuto?.(bot)
    // Only certify the seats of the Bot this deletion began with.
    let removed
    try { removed = rt.botOf(id) } catch {}
    // Read while the Bot is still in the team: after, its current part reads as its id.
    const currentPart = rt.chatOf(id)
    delete state.bots[id]
    if (state.positions === 1) state.legacyTaskStart = state.legacyTaskStart.filter(member => member !== id)
    rt.forgetShare?.(id)
    rt.dropGrantsForBot?.(id)
    rt.roleRuntime?.reconcile?.()
    rt.syncScopedTools?.()
    // The shared capability list is the user's and keeps its items; only a
    // still-unapproved local MCP this Bot alone asked for leaves with it.
    rt.dropOrphanCapabilities?.(bot)
    for (const part of parts) {
      delete state.questions[part]
      if (state.views !== undefined) delete state.views[part]
      if (state.closedCards !== undefined) delete state.closedCards[part]
      delete state.exchangeTurns[part]
      delete state.switching[part]
    }
    const touched = []
    // Every group is checked again, not only those it left above, so none keeps it.
    for (const room of Object.values(state.rooms)) {
      if (!room.members.includes(id) && !left.some(entry => entry.room === room)) continue
      room.members = room.members.filter(member => member !== id)
      if (room.admin === id) room.admin = null
      rt.dropGroupSession(room, id, { bot: removed === bot ? bot : undefined })
      touched.push(room)
    }
    await followMemberNames(touched)
    // Its tasks go on as Sessions of their own, at the catalog default or lower.
    await rt.reapplyTasks(task => task.from === id)
    await rt.forgetBotSecrets(id)
    const archivePath = await archived
    if (closedArchive !== undefined) {
      // No path means nothing was moved: a memory that stayed in place is a region already.
      if (archivePath !== undefined) closedArchive.archivePath = archivePath
      delete closedArchive.archiving
    }
    // In the deletion's own save, its current part last, so a cut of the list keeps it.
    const listed = noteDeletedParts([...[...parts].filter(part => part !== currentPart), currentPart])
    let failed
    try { failed = await saveForDelete() } catch (error) { unlistDraftSweep(listed); throw error }
    if (failed === undefined) {
      rt.solverSettle?.armTimer()
      rt.wakeLog?.botGone(id)
    }
    // Same as deleteRoom: stopActivity removes the Session's armed scheduled tasks.
    // Past parts are archived too: a part move can leave tasks on the old Session,
    // which otherwise stays armed and invisible. Already-archived ids are a no-op.
    for (const part of parts) {
      await ctx.workspaceRegistry.archiveSession(part, { stopActivity: true })
        .catch(error => rt.warn('omni-ui: Bot %s not archived: %s', bot.name, error))
      await rt.releaseSession?.(part, { reason: 'archived' })
    }
    // Only once the deletion is saved: a failed save leaves the Bot or group on disk with its records.
    if (failed === undefined) {
      await forgetReadScopes(sessions, bot.name)
      if (closedArchive === undefined) {
        for (const sessionId of sessions) rt.purgeTaint?.(sessionId)
      }
    }
    if (failed !== undefined) throw failed
    // The page removes the composer state of these parts (channel.js `deletedParts`).
    return [...parts]
  }

  // A deletion that fails puts the Bot back in the groups it left, as their member and
  // admin again, and saves that (#376): a save in the window wrote them without it, and a
  // restart before the next save would read them so. Only its place is put back, so a
  // change made meanwhile stays, in memory and on disk. The Bot counts as live again
  // before the save, so a group change that goes on meanwhile keeps it. A failed save is
  // warned, and the caller hears the deletion's own error.
  async function putBack(bot, left, generation) {
    const { id } = bot
    if (!rt.sameTeam(generation) || rt.botOf(id) !== bot) return
    if (left.some(({ room }) => state.rooms[room.id] === room) && rt.reviewGuardOn(id)) {
      rt.warn('ds-bot: cannot restore the group seats of guarded Bot %s', id)
      return
    }
    let back = false
    for (const { room, index, admin } of left) {
      if (state.rooms[room.id] !== room) continue
      if (!room.members.includes(id)) room.members = room.members.toSpliced(Math.min(index, room.members.length), 0, id)
      if (admin && (room.admin ?? null) === null) room.admin = id
      back = true
    }
    if (!back) return
    try {
      await rt.save()
      if (rt.botOf(id)?.waitingRole?.id === SOLVER_ROLE_ID) rt.solverSettle?.armTimer()
    } catch (error) {
      rt.warn('ds-bot: Bot %s is back in its groups, but that was not saved: %s', id, error)
    }
  }

  // The deleted Sessions whose composer state (DSH's `dsh.conversation.<id>` in the page's
  // storage) the owner's page removes on its next view, whichever route deleted them: the
  // person, another Bot's tool or an agent token. The page names the ids it removed
  // (`drafts-swept`), and only those leave. A reading host never lists any. Returns the
  // ids that were not listed before, which a deletion whose save is lost takes back.
  function noteDeletedParts(ids) {
    if (rt.readOnly() !== undefined) return []
    const named = [...new Set(ids.filter(part => typeof part === 'string' && part !== ''))]
    if (named.length === 0) return []
    const before = state.draftSweep ?? []
    const added = named.filter(part => !before.includes(part))
    state.draftSweep = [...before.filter(part => !named.includes(part)), ...named].slice(-DRAFT_SWEEP_MAX)
    return added
  }

  // Takes exactly the named ids off the list, with no save; says whether it changed.
  function unlistDraftSweep(ids) {
    const list = state.draftSweep
    if (!Array.isArray(list) || !Array.isArray(ids)) return false
    const named = new Set(ids.filter(part => typeof part === 'string'))
    const next = list.filter(part => !named.has(part))
    if (next.length === list.length) return false
    if (next.length > 0) state.draftSweep = next
    else delete state.draftSweep
    return true
  }

  // The page removed these ids' composer state: they leave the list. Ids it does not
  // hold change nothing and save nothing.
  async function draftsSwept(ids) {
    const named = Array.isArray(ids) ? ids.filter(part => typeof part === 'string' && part !== '').slice(0, DRAFT_SWEEP_MAX) : []
    if (unlistDraftSweep(named)) await rt.save()
    return true
  }

  // A deletion whose save fails stays in memory, and the next save writes it, so its
  // Sessions are stopped anyway: left armed, their scheduled tasks would keep running
  // with nothing in the team to show or delete them. Only a host that lost the team
  // to another dsh keeps them, since the other host's copy still has them.
  async function saveForDelete() {
    try {
      await rt.save()
      return undefined
    } catch (error) {
      if (error?.code === 'ELOCKLOST' || rt.readOnly() !== undefined) throw error
      return error
    }
  }

  async function setChief(id) {
    await rt.load()
    await rt.refresh()
    if (deletions.has(id)) throw refusal('This Bot is being deleted')
    if (rt.chiefRecovery?.()) {
      await rt.recoverChief(id, () => checkOmniMembership([id]))
      await rt.stageChiefAuthority?.()
      return
    }
    await setMain(id, true, { primary: true })
    await rt.stagePositions?.()
  }

  async function bootstrap() {
    await rt.load()
    if (rt.chiefRecovery?.()) return
    void rt.syncModels()
    if (state.mainBotIds.some(id => rt.botOf(id))) return
    // Only the team's first Main Bot is stored as the DeepSeek whale; other Bots get a
    // look from their id, and a Bot made Main Bot later keeps its own. A plugin that brings
    // the team's first Main Bot (rt.mainBotMaker: Alex in its own instance) makes it
    // instead; one that brings none leaves the default to the team.
    const makeDefault = () => createBot({ name: defaults.mainName, role: defaults.mainRole, main: true, color: 'deepseek', avatar: { shape: 'octopus' }, pickModel: true })
    const maker = typeof rt.mainBotMaker === 'function' ? rt.mainBotMaker : undefined
    // In Alex's own instance Alex leads: until its plugin applies, a state read makes no
    // default Main Bot, and the plugin's own bootstrap makes Alex the first one.
    if (maker === undefined && bootstrapping === null && inAlexInstance()) return
    // A maker that fails or gives no answer is dropped for this bootstrap, so a state read never
    // fails or waits on it: the team goes on as with no maker (its default, or none in Alex's
    // instance).
    const fromMaker = async () => {
      const bot = await askMaker(maker)
      if (bot === NO_ANSWER) return inAlexInstance() ? undefined : makeDefault()
      return state.mainBotIds.some(id => rt.botOf(id)) ? bot : makeDefault()
    }
    bootstrapping ??= (maker ? fromMaker() : makeDefault())
      .finally(() => { bootstrapping = null })
    await bootstrapping
    await rt.stagePositions?.()
  }

  function askMaker(maker) {
    const ms = rt.mainBotMakerMs ?? MAIN_BOT_MAKER_MS
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        rt.warn('ds-bot: the Main Bot maker gave no answer in %d ms; the team makes its own', ms)
        resolve(NO_ANSWER)
      }, ms)
      Promise.resolve().then(maker).then((bot) => {
        clearTimeout(timer)
        resolve(bot)
      }, (error) => {
        clearTimeout(timer)
        rt.warn('ds-bot: the Main Bot maker failed; the team makes its own: %s', error?.message ?? error)
        resolve(NO_ANSWER)
      })
    })
  }

  Object.assign(rt, {
    pickingModel: id => picking.has(id), settlingModel: id => settling.get(id) ?? 0, whilePicking, withModelChange, withLookHold, bumpBlockedWrite, notifyUnblockBots, clearOptimisticBlock, bumpModelWrite, modelWriteOf, bumpConfirmedModelWrite, confirmedModelWriteOf, restoreConfirmedModelWrite, optimisticModelOf, trackOptimisticModel,
    botNameRefusal: (id, name) => {
      const bot = rt.botOf(id)
      return bot === undefined ? 'Unknown Bot' : nameRefusal(bot, String(name).trim().slice(0, 40))
    },
    ensureWorkspace, keepTeamFolder, createSession, createBot, prepareCreate,
    ptcPresetIds, checkedPreset,
    newBotStoredPermission, duplicateBot, updateBot, setFlags,
    saveSection, reorderSections, deleteSection,
    roomBusy, autoRoomName, retitleRoom, createRoom, updateRoom, deleteRoom,
    setMain, setChief, deleteBot, beforeBotDelete, unlistDraftSweep, draftsSwept, bootstrap, releaseKickoff, greetingOut, holdKickoffAgain, userWrote, userAnswered,
  })
}
