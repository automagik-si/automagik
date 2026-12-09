// Store: the saved team (state.json), its migrations, the lock that keeps a second dsh
// host on the same data from writing it, and the indexes that map a Session to the Bot
// or group chat it belongs to.
import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'

import { basename, dirname, join } from 'node:path'
import { piAiClaudeOf } from './claude-models.js'
import { CONNECTOR_KEY, KEY_ERROR, readConnectorKey } from './connectors/credential-key.js'
import { checkImportedCredentials, connectorState, encryptedStateFormat } from './connectors/credential-state.js'
import { DRAFT_SWEEP_MAX, LEGACY_THEMES, MAX_EXCHANGES, ROOM_MODES, SECTION_COLORS, SECTION_NAME_MAX, TEXT_KEPT } from './constants.js'
import { publishHostFile, replaceFile, syncDirectory, syncDirectorySync, syncFile } from './files.js'
import { homeLock } from './home-lock.js'
import { planSolverMigration } from './legacy-solver.js'
import { GENIE_CLAY, shippedPet, shipsPet } from './pets.js'
import { migratePositions } from './positions.js'
import { DENY_MAX, chiefFirst, chiefNeedsRecovery, chiefOf, eligibleChief, POSITIONS_ACTIVATION } from '../shared/positions.js'
import { refusal } from './refusal.js'
import { activationIds, protectedStateFormat, STATE_ACTIVATIONS } from './state-format.js'
import { regularBytes, syncFile as syncFileSync } from './supervisor/store.js'
import { currentColor, headOf, normalize, unquote } from './text.js'
import { markOf } from '../shared/permission-levels.js'
import { effectiveMarkOf, nativeToolsOn, restrictedBot } from '../shared/native-tools.js'
import { TASK_ROUTE_DEFAULT } from '../shared/route-policy.js'
import { shellHoldModelOf, shellHoldText } from '../shared/routes.js'
import { GUARD_OFF_NOTICE } from '../shared/guard-groups.js'
import { packageAttachment, registryAttachment } from '../shared/roles.js'
import updateContract from './update-contract.json' with { type: 'json' }
import plugin from '../../package.json' with { type: 'json' }

// The saved team's format. A file may carry an older version this build still reads and
// migrates (the formats before the stamp count as LEGACY_VERSION); any other value means a
// newer Omni wrote it, and this one must not touch it.
const STATE_VERSION = 2
const LEGACY_VERSION = 0
const activationDeferred = 'The Bot team change can be retried after the update commits.'
const changedTeam = 'The Bot team changed. Try again.'
const SOLVER_STAGE = 'w1-solver-stage-v1'
const CHIEF_AUTHORITY_NOTICE = 'w1-chief-authority-v1'
const solverSources = bots => JSON.stringify(bots.map(({ id, source, status }) =>
  JSON.stringify([id, source, status])).sort())

function validMigrationNotice(notice) {
  if (!notice || typeof notice !== 'object' || Array.isArray(notice)) return false
  if (typeof notice.id !== 'string' || !notice.id.trim() || typeof notice.reason !== 'string' || !notice.reason.trim()) return false
  if (!Array.isArray(notice.affected)) return false
  const ids = new Set()
  for (const item of notice.affected) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    if (typeof item.id !== 'string' || !item.id.trim() || typeof item.name !== 'string' || !item.name.trim()) return false
    if (ids.has(item.id)) return false
    if (item.capabilities !== undefined && (!Array.isArray(item.capabilities) || item.capabilities.some(c => typeof c !== 'string' || !c.trim()))) return false
    ids.add(item.id)
  }
  if (notice.action !== undefined) {
    if (!notice.action || typeof notice.action !== 'object' || Array.isArray(notice.action)) return false
    if (notice.action.kind !== 'role-settings' || typeof notice.action.botId !== 'string' || !ids.has(notice.action.botId)) return false
  }
  return true
}

function attachmentProblem(team, active) {
  for (const bot of Object.values(team.bots ?? {})) {
    if (!Array.isArray(bot?.roles)) continue
    const pins = bot.roles
    // ID-only legacy recovery entries are not package pins. They continue to
    // follow the old reader, including the built-in Genie carrier.
    const stack = pins.length > 1 && pins.some(pin => registryAttachment(pin) || packageAttachment({ roles: [pin] }))
    if (stack && (!active.includes('w1-role-stack-v1') || new Set(pins.map(pin => pin?.id)).size !== pins.length)) return true
    if (pins.some(pin => Object.hasOwn(pin ?? {}, 'source')
      && (!registryAttachment(pin) || !active.includes('w1-registry-pin-v1')))) return true
  }
  return false
}

export function stateFormatProblem(team, contract = updateContract) {
  const raw = team.version
  const version = raw === undefined ? LEGACY_VERSION : raw
  if (!Number.isInteger(version) || !contract.stateFormats.includes(version)) {
    return Number.isInteger(version) && version > Math.max(...contract.stateFormats)
      ? 'saved by a newer Omni; update Omni'
      : `saved by an Omni this version cannot read (format ${JSON.stringify(raw)?.slice(0, 24)})`
  }
  const active = protectedStateFormat(version) ? activationIds(team[STATE_ACTIVATIONS], { required: true }) : []
  const allowed = activationIds(contract.activations)
  if (!active || (protectedStateFormat(version) && !active.every(id => allowed?.includes(id)))
    || (!protectedStateFormat(version) && Object.hasOwn(team, STATE_ACTIVATIONS))) {
    return 'unrecognized saved state activations; update Omni or restore a valid team backup'
  }
  const stage = team.solverMigrationV1
  if (active.includes(SOLVER_STAGE)
    ? !Array.isArray(stage?.bots) || !Array.isArray(stage.backups)
    : Object.hasOwn(team, 'solverMigrationV1')) {
    return 'inconsistent saved Solver migration; restore a valid team backup'
  }
  if (active.includes(POSITIONS_ACTIVATION)
    ? team.positions !== 1 || !team.positionsFrom || !Array.isArray(team.legacyTaskStart)
    : Object.hasOwn(team, 'positions')) {
    return 'inconsistent saved Bot positions; restore a valid team backup'
  }
  if (Object.hasOwn(team, 'migrationNotices')
    && (!active.includes(POSITIONS_ACTIVATION) || team.positions !== 1
      || !Array.isArray(team.migrationNotices) || !team.migrationNotices.every(validMigrationNotice)
      || new Set(team.migrationNotices.map(n => n.id)).size !== team.migrationNotices.length)) {
    return 'inconsistent saved migration notices; restore a valid team backup'
  }
  if (attachmentProblem(team, active)) return 'unrecognized saved Bot role attachments; restore a valid team backup'
}

// Callers have already parsed the source. Scan only strings and container
// boundaries, and recognize member names by the colon following the string.
function hasDuplicateMember(bytes) {
  const source = bytes.toString('utf8')
  const scopes = []
  for (let i = 0; i < source.length; i++) {
    const token = source[i]
    if (token === '{') scopes.push(new Set())
    else if (token === '[') scopes.push(null)
    else if (token === '}' || token === ']') scopes.pop()
    else if (token === '"') {
      const start = i++
      while (source[i] !== '"') {
        if (source[i] === '\\') i++
        i++
      }
      const end = i + 1
      while (/[ \t\r\n]/.test(source[i + 1] ?? '')) i++
      if (source[i + 1] !== ':') continue
      const members = scopes.at(-1)
      const key = JSON.parse(source.slice(start, end))
      if (members.has(key)) return true
      members.add(key)
    }
  }
  return false
}

function savePreimage(path, bytes, backup) {
  if (hasDuplicateMember(bytes)) {
    throw refusal('The saved Bot team has duplicate JSON member names. Save the team and retry.', { code: 'bot/state-ambiguous' })
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  const base = `${path}.pre-${backup ?? `roles-${digest}`}`
  const verify = target => {
    const stat = lstatSync(target, { throwIfNoEntry: false })
    if (!stat) return false
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600)
      || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe Bot team activation backup')
    return regularBytes(target).equals(bytes)
  }
  let target = base
  if (lstatSync(base, { throwIfNoEntry: false }) && !verify(base) && backup !== undefined) target += `-${digest}`
  if (!lstatSync(target, { throwIfNoEntry: false })) publishHostFile(target, bytes)
  if (!verify(target)) throw new Error('Bot team activation backup differs from the source')
  syncFileSync(target)
  syncDirectorySync(dirname(target))
  return { file: basename(target), sha256: digest }
}

// A table read that sees only the keys the table holds itself. Ids that come from
// outside (a request body, a tool argument, a name a model gives) go through this, so
// "__proto__" and other inherited names read as "not there" instead of returning
// Object.prototype.
export const own = (table, key) => (table != null && Object.hasOwn(table, key) ? table[key] : undefined)

// Compare only the recovery fields. In particular, annotating a work does not
// open or close a request. A roster or copy save can also change a review track.
const recoveryFields = ({ bots, works }) => JSON.stringify({
  tracks: Object.keys(bots ?? {}).sort().filter(id => bots[id]?.reviewTrack !== undefined)
    .map(id => [id, bots[id].reviewTrack]),
  open: Object.keys(works ?? {}).sort().map(id => [id, works[id]?.at, works[id]?.open]),
})

export function install(rt, { contract = updateContract, pluginVersion = plugin.version } = {}) {
  const { ctx, home, statePath } = rt
  const sidecarAllowed = (predecessor = false, proof = rt.stateWriteProof?.()) => proof === undefined || proof === 'steady'
    || (predecessor && proof === 'returned' && teamRead
      && (teamPresentAtLoad === true || (sameGeneration(bootstrapGeneration) && unconfirmedState === undefined))
      && committedActivations.length === 0 && teamCurrent() && rt.holdsLock())
  const credentials = connectorState(home, protectedState => sidecarAllowed(!protectedState) && rt.ownsLockForPendingWrite(), {
    attachment: () => rt.vaultAttachment?.(),
    require: attachment => rt.requireVault(attachment),
  })
  let committedActivations = []
  let activationEpoch = 0
  let activationFence = false
  const fenceActivation = () => {
    if (activationFence) return
    activationFence = true
    rt.solverSettle?.cancel()
    rt.dropAllGrants?.()
  }
  let retryActivation
  let committedPins = new Map()
  const pinsIn = ({ bots } = {}) => new Map(Object.entries(bots ?? {}).map(([id, bot]) => [
    id, JSON.stringify(bot?.roles ?? []),
  ]))
  rt.sidecarWritable = ({ legacy = false, predecessor = false } = {}) => {
    const proof = rt.stateWriteProof?.()
    return sidecarAllowed(predecessor, proof)
      || (legacy && (proof === 'returned' || committedActivations.length === 0 && teamRead))
  }
  rt.hasCommittedRole = (botId, roleId) => {
    const pins = own(state.bots, botId)?.roles
    return teamRead && teamCurrent() && rt.holdsLock?.() === true && Array.isArray(pins)
      && pins.some(pin => pin?.id === roleId) && committedPins.get(botId) === JSON.stringify(pins)
  }

  /** @type {{version:2, workspaceId?:string, mainBotIds:string[], bots:Record<string,any>, privateArchives:any[], rooms:Record<string,any>, agents:Record<string,any>, sections:any[], capabilities:{items:Record<string,any>}, exchanges:any[], exchangeTurns:Record<string,number[]>, revision:number}} */
  const state = { version: STATE_VERSION, mainBotIds: [], bots: {}, privateArchives: [], rooms: {}, agents: {}, sections: [], capabilities: { items: {} }, exchanges: [], exchangeTurns: {}, works: {}, requests: {}, questions: {}, views: {}, closedCards: {}, prefs: {}, switching: {}, revision: 0 }
  let loaded = null
  // Whether `state` is the team as its file has it (teamLoaded).
  let teamRead = false
  let teamPresentAtLoad = null
  // Health reports presence at load. A first publication proves ownership only for its own generation.
  let bootstrapGeneration
  // Preserve ENOENT as evidence until the supervisor decides the trial.
  const missingTeamHeld = () => teamPresentAtLoad === false && (rt.teamImportPending?.() === true
    || (process.env.AUTOMAGIK_SUPERVISOR_RUN
      ? rt.updateHold?.awaitingBootVerdict !== false
      : rt.stateWriteProof?.({ legacyBootstrap: true }) === 'held'))
  let writing = Promise.resolve()
  let lastWrittenRevision = 0
  let savedRecovery = recoveryFields(state)
  // Failed attempts stay with their owner. A published replacement can survive a takeover.
  let pendingDurability
  let unconfirmedState
  const { warn } = rt

  const diagnosticLabel = value => headOf(String(value).replace(/\s+/g, ' ').trim(), 120)
  // Keep the on-disk marker and the admission checks on the same Bot record.
  const refreshShellHolds = (bots, { log = true } = {}) => {
    let changed = false
    for (const bot of Object.values(bots)) {
      const model = shellHoldModelOf(bot)
      if (model === undefined) {
        if (bot.shellHeld !== undefined) {
          delete bot.shellHeld
          changed = true
          if (bots === state.bots) rt.dropGrantsForBot?.(bot.id)
        }
        continue
      }
      const cli = model.split('/')[0]
      if (bot.shellHeld?.model === model && bot.shellHeld.cli === cli) continue
      bot.shellHeld = { cli, model }
      changed = true
      if (bots === state.bots) rt.dropGrantsForBot?.(bot.id)
      if (log) warn('ds-bot: %s loads with its shell off on %s, a coding CLI that brings its own shell: '
        + 'it is held until the shell is turned on or it runs on a model that uses DeepSeek Harness\'s tools.',
      diagnosticLabel(bot.name ?? 'This Bot'), diagnosticLabel(cli))
    }
    return changed
  }

  const EMPTY = JSON.stringify(state)
  // The other dsh host that holds state.lock while this one only reads (see home-lock.js);
  // undefined while this host may write.
  let holder
  let lockBroken = false
  let stuck
  let warnedReadOnly = false
  let stopped = false
  // Other notes kept beside the team (resume.js's inflight.json) end their last write before
  // the lock is released at stop (rt.holdLockUntil).
  const lockWaits = new Set()
  // The identity and version of the state.json this host last read or wrote.
  let seen = ''
  let publishing
  // Bumped each time the in-memory state is replaced from the file, so a queued
  // save cannot write a snapshot taken of the state it replaced.
  let lockEpoch = 0
  const fileStamp = path => {
    const { dev, ino, mtimeNs, size } = statSync(path, { bigint: true })
    return `${dev}:${ino}:${mtimeNs}:${size}`
  }
  const stamp = () => {
    try {
      return fileStamp(statePath)
    } catch {
      return ''
    }
  }
  let lockTerm = 0
  // A failed read ends the term even if the lock comes back before the next heartbeat. Before
  // the first claim there is no term to end (an unusable lock keeps term 0 for resume's notes).
  let observedLoss = false
  const onLockLost = () => {
    if (observedLoss || lockTerm === 0) return
    observedLoss = true
    lockTerm++
    rt.solverSettle?.cancel()
    rt.dropAllGrants?.()
  }
  const lock = homeLock(join(home, 'state.lock'), { onLost: onLockLost })
  const gainedListeners = new Set()
  const onLockGained = (fn) => {
    gainedListeners.add(fn)
    return () => gainedListeners.delete(fn)
  }
  const lockGained = () => {
    for (const fn of gainedListeners) {
      try { fn() } catch (error) { warn('ds-bot: a lock listener failed: %s', error) }
    }
  }
  const adoptedListeners = new Set()
  const onAdopted = fn => {
    adoptedListeners.add(fn)
    return () => adoptedListeners.delete(fn)
  }
  const teamAdopted = () => {
    // A corrupt roster with a complete backup adopts a writable empty view.
    if (readOnly() !== undefined || !rt.holdsLock() || !teamCurrent()) return
    for (const fn of adoptedListeners) {
      try { fn() } catch (error) { warn('ds-bot: an adoption listener failed: %s', error) }
    }
  }
  const claimLock = () => {
    if (lockBroken) return
    try {
      const held = holder === undefined && lock.owns()
      mkdirSync(home, { recursive: true })
      holder = lock.claim()
      if (!held && holder === undefined && lock.owns()) {
        lockTerm += 1
        observedLoss = false
      }
    } catch (error) {
      // An unusable lock (a read-only or odd file system) must not stop the team; a
      // save that then cannot write still rejects.
      lockBroken = true
      rt.dropAllGrants?.()
      holder = undefined
      warn('omni-ui: cannot lock %s, so another dsh on the same data could undo changes: %s', home, error)
    }
  }
  const readOnly = () => {
    if (activationFence) return 'The Bot team activation could not be confirmed. Recover the saved team before writing again.'
    if (stuck !== undefined) return `The Bot team file ${statePath} could not be read (${stuck}). Omni does not change it; fix or move the file and reload.`
    if (holder === undefined) return missingTeamHeld()
      ? 'The Bot team is read-only while the update is being checked.' : undefined
    const where = holder.pid ? `pid ${holder.pid}${holder.host ? ` on ${holder.host}` : ''}` : 'unknown process'
    return `The Bot team in ${home} is open in another dsh (Web or Desktop, ${where}). This window shows the team but cannot change it; close the other one and reload.`
  }

  // A file this host cannot read is copied aside byte for byte before anything can rewrite
  // it, so the person keeps the original bytes; a failed copy keeps the team read-only.
  // The name is the content's hash, so a restart that sees the same corrupt bytes finds and
  // reuses that one copy instead of adding a timestamped backup on every restart.
  let aside = false
  const setAside = (error, bytes) => {
    aside = true
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    const backup = `${statePath}.broken-${digest}`
    // What is at the backup's name: a complete copy of exactly these bytes, readable bytes
    // that differ (a torn or foreign copy), or something that cannot be read at all.
    const classify = () => {
      try {
        return { case: readFileSync(backup).equals(bytes) ? 'same' : 'torn' }
      } catch (readError) {
        const reason = readError?.code ?? readError?.message ?? String(readError)
        return { case: 'unreadable', reason }
      }
    }
    try {
      // COPYFILE_EXCL: a complete copy an earlier load made is reused, never rewritten.
      copyFileSync(statePath, backup, constants.COPYFILE_EXCL)
    } catch (copyError) {
      // A copy that failed for another reason keeps the team read-only, as before.
      if (copyError?.code !== 'EEXIST') {
        stuck = copyError?.code ?? copyError?.message ?? error?.message ?? String(error)
        warn('ds-bot: unreadable state %s: %s; backup failed: %s', statePath, error, copyError)
        return undefined
      }
      // Reuse only a complete copy of exactly these bytes. A torn or foreign copy is the
      // incomplete case readOnly() names; one that cannot be read is named apart from it.
      const existing = classify()
      if (existing.case !== 'same') {
        stuck = existing.case === 'torn'
          ? 'the set-aside backup is incomplete'
          : `the set-aside backup is unreadable: ${existing.reason}`
        warn('ds-bot: unreadable state %s: %s; %s', statePath, error, stuck)
        return undefined
      }
    }
    stuck = undefined
    warn('ds-bot: unreadable state %s: %s; backed up as %s', statePath, error, backup)
    return undefined
  }

  // Populate the roster and Session indexes before a synchronous shell env resolve.
  let ambiguousChiefSource = false
  const readFileState = () => {
    ambiguousChiefSource = false
    aside = false
    let contents
    const before = stamp()
    try {
      contents = readFileSync(statePath)
    } catch (error) {
      seen = stamp()
      if (error?.code === 'ENOENT') {
        if (committedActivations.length) fenceActivation()
        stuck = undefined
        unconfirmedState = undefined
        return undefined
      }
      stuck = error?.code ?? error?.message ?? String(error)
      warn('omni-ui: unreadable state %s: %s', statePath, error)
      return undefined
    }
    seen = stamp()
    if (before !== seen) {
      stuck = changedTeam
      seen = before
      return undefined
    }
    const bytes = contents.toString('utf8')
    if (unconfirmedState !== bytes) unconfirmedState = undefined
    let parsed
    try {
      parsed = JSON.parse(bytes)
    } catch (error) {
      return setAside(error, contents)
    }
    // A top level that is not a plain object is corrupt, not the format before the stamp:
    // it is set aside byte for byte and refused like an unparsable file, never migrated.
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      // A list is described without serializing it: a deeply nested one would overflow
      // JSON.stringify, and the warning only needs the shape anyway.
      let what = 'a list'
      if (!Array.isArray(parsed)) {
        const shown = JSON.stringify(parsed)
        what = shown.length > 32 ? `${headOf(shown, 32)}…` : shown
      }
      return setAside(new Error(`the saved team is ${what}, not an object`), contents)
    }
    // The file's own version decides: only a missing stamp is the format before this field,
    // and only an exact integer in the list is compatible. Any other value or type is refused
    // untouched — never migrated and never rewritten.
    stuck = stateFormatProblem(parsed, contract)
    ambiguousChiefSource = stuck === undefined && chiefNeedsRecovery(parsed) && hasDuplicateMember(contents)
    return stuck === undefined ? parsed : undefined
  }

  const ownPart = bot => typeof bot.sessionId === 'string' && bot.sessionId !== '' ? bot.sessionId : bot.id
  function legacyGuard(bot, team) {
    const on = bot.reviewGuardNotice
    return team.guardGroupMigrated !== true && team.reviewGuardMigrated === true
      && bot.guardOffNotice === undefined && typeof bot.reviewerId === 'string'
      && bot.reviewerId !== '' && bot.reviewerId !== bot.id && Number.isFinite(on?.at)
      && typeof on.sessionId === 'string'
      && (on.sessionId === ownPart(bot) || on.sessionId === bot.id
        || (Array.isArray(bot.segments) && bot.segments.some(part => part?.sessionId === on.sessionId)))
  }

  function guardImportProblem(team) {
    const { bots = {}, rooms = {} } = team
    if (!plain(bots) || Object.entries(bots).some(([id, bot]) => !plain(bot) || bot.id !== id)) {
      return 'the saved Bot map is invalid. Restore a valid team backup'
    }
    if (!plain(rooms) || Object.entries(rooms).some(([id, room]) => !plain(room) || room.id !== id
      || !Array.isArray(room.members) || room.members.some(id => typeof id !== 'string'))) {
      return 'the saved group map is invalid. Restore a valid team backup'
    }
    for (const room of Object.values(rooms)) {
      for (const id of room.members) {
        const bot = own(bots, id)
        if (bot?.reviewGuard !== true || legacyGuard(bot, team)) continue
        return `${diagnosticLabel(bot.name ?? id)} has the review guard on in ${diagnosticLabel(room.name ?? room.id)}. `
          + 'Restore a valid team backup or turn off that Bot\'s review guard in the saved file before reloading'
      }
    }
  }

  function migrateReviewGuard() {
    const members = new Set(Object.values(state.rooms).flatMap(room => room.members))
    const at = Date.now()
    let turnedOn = false
    let repaired = false
    for (const bot of Object.values(state.bots)) {
      const reviewer = bot.reviewerId
      const turnsOn = state.reviewGuardMigrated !== true && bot.reviewGuard !== true
        && typeof reviewer === 'string' && reviewer !== '' && reviewer !== bot.id
        && plain(own(state.bots, reviewer))
      if (members.has(bot.id) && (turnsOn || bot.reviewGuard === true)) {
        delete bot.reviewGuard
        bot.guardOffNotice = { id: GUARD_OFF_NOTICE, kind: GUARD_OFF_NOTICE, at, sessionId: ownPart(bot) }
        // A Solver upgraded straight from D1 gets only OFF. An older stored ON remains.
        repaired = true
      } else if (turnsOn) {
        bot.reviewGuard = true
        bot.reviewGuardNotice = { at, sessionId: ownPart(bot) }
        turnedOn = true
      }
    }
    state.reviewGuardMigrated = true
    state.guardGroupMigrated = true
    return { repaired, turnedOn }
  }

  const ambiguousChiefReason = 'The saved Bot team has duplicate JSON member names. Correct the duplicate names in the saved file, then pick the chief again. No positions backup was made.'
  const positionsKeyReason = 'Restore the matching connector key before changing Bot positions. No positions backup was made.'
  const unsealedConnector = raw => {
    const problem = raw && credentials.preimageProblem(raw)
    if (problem?.code === 'bot/connector-key-unavailable') return positionsKeyReason
    if (!problem) return undefined
    return chiefNeedsRecovery(raw) ? problem.message.replace(/Save the Bot team to seal it, then retry\.$/,
      'Remove it or replace it with a $DSH_SECRET_ reference. No positions backup was made.') : `${problem.message} No positions backup was made.`
  }
  let positionCredentialReason
  rt.positionCredentialReason = () => ambiguousChiefSource ? ambiguousChiefReason : positionCredentialReason

  // Fill `state` from the saved file and bring an older team up to date. Returns the
  // groups whose Session titles still need the new name.
  const adopt = (parsed) => {
    if (activationFence) return { migrated: false, stale: [], repaired: false, retiredSeed: false }
    lockEpoch += 1
    // Until the end of this: a file that could not be read, or was set aside as corrupt,
    // leaves an empty team in memory that is not the saved one.
    rt.hostAuthority?.capture()
    teamRead = false
    if (parsed !== undefined) {
      const problem = guardImportProblem(parsed)
      if (problem !== undefined) {
        stuck = problem
        warn('ds-bot: cannot activate the saved Bot team: %s', problem)
        parsed = undefined
      }
    }
    const valid = parsed !== null && parsed !== undefined ? true : stuck === undefined && !aside
    const hadCapabilities = parsed !== null && parsed !== undefined && Object.hasOwn(parsed, 'capabilities')
    positionCredentialReason = unsealedConnector(parsed)
    credentials.decode(parsed)
    if (valid) committedActivations = [...(parsed?.[STATE_ACTIVATIONS] ?? [])]
    committedPins = pinsIn(parsed)
    for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, JSON.parse(EMPTY), parsed ?? {})
    savedRecovery = recoveryFields(state)
    pendingDurability = undefined
    // The serializer stamps the format of the saved fields.
    state.version = protectedStateFormat(parsed?.version) ? parsed.version : STATE_VERSION
    state.prefs ??= {}
    lastWrittenRevision = Number.isSafeInteger(state.revision) ? state.revision : 0
    // Teams saved before the DSH Agent existed carry no `agents`; corrupt values reset.
    if (state.agents === null || typeof state.agents !== 'object' || Array.isArray(state.agents)) state.agents = {}
    // `computer` is the computer-use switch; absent or corrupt means off.
    if (state.computer === null || typeof state.computer !== 'object' || Array.isArray(state.computer)) state.computer = {}
    let migrated = !hadCapabilities || (parsed?.version !== STATE_VERSION && parsed?.version !== 4 && !encryptedStateFormat(parsed?.version))
    if (state.autoStamp !== state.revision && rt.dropAutoMarks()) migrated = true
    if (holder !== undefined) rt.dropAutoMarks()
    // The single DSH Agent of older teams splits into a DSH bot and the tasks record (agents.js).
    if (rt.migrateAgents?.()) migrated = true
    if (state.capabilities === null || typeof state.capabilities !== 'object' || Array.isArray(state.capabilities)) {
      state.capabilities = { items: {} }
      migrated = true
    } else if (state.capabilities.items === null || typeof state.capabilities.items !== 'object' || Array.isArray(state.capabilities.items)) {
      state.capabilities.items = {}
      migrated = true
    }
    for (const bot of Object.values(state.bots)) {
      if (!Array.isArray(bot.capabilities)) {
        bot.capabilities = []
        migrated = true
      }
      if (bot.color !== currentColor(bot.color)) {
        bot.color = currentColor(bot.color)
        migrated = true
      }
      // `bot.computer` holds the computer-use level and Always-grant apps; corrupt values reset.
      if (bot.computer !== undefined && (bot.computer === null || typeof bot.computer !== 'object' || Array.isArray(bot.computer))) delete bot.computer
      else if (bot.computer !== undefined && (bot.computer.apps === null || typeof bot.computer.apps !== 'object' || Array.isArray(bot.computer.apps))) delete bot.computer.apps
      // LEGACY: Bots saved with a lab ran on that lab's default model; the model they
      // last ran on becomes their own, so dropping the lab changes nothing for them.
      if ('lab' in bot) {
        if (!bot.model && bot.appliedModel) bot.model = bot.appliedModel
        delete bot.lab
        migrated = true
      }
    }
    if (refreshShellHolds(state.bots)) migrated = true
    // A team from before several Main Bots were allowed names a single one.
    if (!Array.isArray(state.mainBotIds)) state.mainBotIds = []
    if ('mainBotId' in state) {
      if (state.mainBotId && !state.mainBotIds.includes(state.mainBotId)) state.mainBotIds.unshift(state.mainBotId)
      delete state.mainBotId
      migrated = true
    }
    state.mainBotIds = state.mainBotIds.filter(id => state.bots[id])
    if (!Array.isArray(state.privateArchives)) state.privateArchives = []
    // Deleted Sessions whose composer state the owner's page still removes (roster.js).
    if (Object.hasOwn(state, 'draftSweep')) {
      const sweep = [...new Set(Array.isArray(state.draftSweep) ? state.draftSweep.filter(id => typeof id === 'string' && id !== '') : [])].slice(-DRAFT_SWEEP_MAX)
      if (sweep.length > 0) state.draftSweep = sweep
      else delete state.draftSweep
    }
    if (!Array.isArray(state.sections)) state.sections = []
    else {
      const seen = new Set()
      state.sections = state.sections
        .filter(sec => sec && typeof sec === 'object' && typeof sec.id === 'string' && sec.id !== '' && typeof sec.name === 'string' && sec.name.trim() !== '' && !seen.has(sec.id) && seen.add(sec.id))
        .map(sec => ({
          id: sec.id,
          name: sec.name.trim().slice(0, SECTION_NAME_MAX),
          ...(sec.collapsed === true ? { collapsed: true } : {}),
          ...(SECTION_COLORS.includes(sec.color) ? { color: sec.color } : {}),
        }))
    }
    const sectionIds = new Set(state.sections.map(sec => sec.id))
    for (const entry of [...Object.values(state.bots), ...Object.values(state.rooms), ...Object.values(state.agents)]) {
      if (entry.sectionId !== undefined && (typeof entry.sectionId !== 'string' || !sectionIds.has(entry.sectionId) || entry.id === state.mainBotIds[0])) {
        delete entry.sectionId
      }
    }
    // Teams from before the whale was stored at setup: their first Bot, while still a
    // Main Bot, gets it once wherever it has no look of its own. After that the whale is
    // an ordinary look the user can change, and it never passes to another Bot.
    if (state.whaleStored !== true) {
      const first = Object.values(state.bots).reduce((best, bot) => (best === undefined || (bot.createdAt ?? 0) < (best.createdAt ?? 0) ? bot : best), undefined)
      if (first !== undefined && state.mainBotIds.includes(first.id)) {
        if (!first.avatar?.shape && !first.avatar?.image) first.avatar = { ...first.avatar, shape: 'octopus' }
        if (!first.color) first.color = 'deepseek'
      }
      state.whaleStored = true
      if (first !== undefined) migrated = true
    }
    // The Main Bot's mark moved from the whale to the octopus. Once, every Main Bot still wearing the whale changes to it.
    if (state.octopusStored !== true) {
      for (const id of state.mainBotIds) {
        const bot = state.bots[id]
        if (bot?.avatar?.shape === 'whale') bot.avatar = { ...bot.avatar, shape: 'octopus' }
      }
      state.octopusStored = true
      migrated = true
    }
    // Genie's pet moved from genie-cosmic to genie-clay. Once, every Bot wearing genie-cosmic
    // changes to it.
    if (state.genieClayStored !== true) {
      for (const bot of Object.values(state.bots)) {
        const pet = bot?.avatar?.pet
        if (pet?.source === 'builtin' && pet.id === 'genie-cosmic') bot.avatar = { ...bot.avatar, pet: { ...GENIE_CLAY } }
      }
      state.genieClayStored = true
      migrated = true
    }
    // Claude through Claude Code (Oh My Claude) left Automagik; Claude comes through pi-ai's
    // anthropic route. Once, every Bot on a claude-code model moves to the pi-ai model closest
    // to it (claude-models.js) and keeps the old ref as `claudeCodeModel`, for a later move to
    // ACP's acp-claude. The Session's record of the model it ran on goes with it, so the next
    // sync selects the new one; the Session and its history stay as they are.
    if (state.claudeCodeMoved !== true) {
      for (const bot of Object.values(state.bots)) {
        const moved = piAiClaudeOf(bot?.model)
        if (moved !== undefined) {
          bot.claudeCodeModel = bot.model
          bot.model = moved
        }
        if (piAiClaudeOf(bot?.appliedModel) !== undefined) {
          delete bot.appliedModel
          delete bot.appliedEffort
        }
      }
      state.claudeCodeMoved = true
      migrated = true
    }
    // Existing omp Bots keep their native tools in the owner's direct chat once.
    // Nothing to keep writes nothing: the marker set here rides the next real save, which
    // encodes the whole state, so an omp Bot made or switched later is saved with it and
    // starts OFF.
    if (state.nativeToolsOmpKept !== true) {
      let restricted = 0
      let kept = 0
      for (const bot of Object.values(state.bots)) {
        if (bot.nativeTools !== undefined || markOf(bot.model ?? bot.appliedModel) !== 'acp-omp') continue
        if (bot.shell === false || (Array.isArray(bot.denyTools) && bot.denyTools.length > 0)) {
          restricted += 1
          continue
        }
        bot.nativeTools = true
        bot.nativeToolsKept = 'acp-omp'
        kept += 1
      }
      if (restricted > 0) warn('omni-ui: %d omp Bot(s) keep native tools off: shell access off or denied tools', restricted)
      state.nativeToolsOmpKept = true
      if (kept > 0) migrated = true
    }
    // #1564: Codex's own tools became the native-tools switch, off by default. A team saved
    // before it ran its Codex Bots on Codex's own tools; once, each keeps them in the owner's
    // direct chat (RFC 0003, Amendment: Codex native tools). A Bot with shell access off or
    // denied tools stays off: Codex's own tools would bypass both. As for omp, the marker
    // rides the next real save when nothing was kept. A Bot whose ON was saved for another agent
    // (Claude's untagged ON, omp's migrated one) and now runs on Codex ran on Codex's own tools
    // too: its ON is moved to Codex. The app stores an OFF as no value, so a Bot turned OFF is
    // migrated like any other; only an explicit `nativeTools: false` is left as it is.
    if (state.nativeToolsCodexKept !== true) {
      let restricted = 0
      let kept = 0
      for (const bot of Object.values(state.bots)) {
        if (bot === null || typeof bot !== 'object' || effectiveMarkOf(bot) !== 'acp-codex') continue
        if (bot.nativeTools === false || nativeToolsOn(bot)) continue
        if (restrictedBot(bot)) {
          restricted += 1
          continue
        }
        bot.nativeTools = true
        bot.nativeToolsAgent = 'acp-codex'
        delete bot.nativeToolsKept
        kept += 1
      }
      if (restricted > 0) warn('omni-ui: %d Codex Bot(s) kept off native tools: shell access off or denied tools', restricted)
      state.nativeToolsCodexKept = true
      if (kept > 0) migrated = true
    }
    // RFC 0048 delivery 1.5: once, each Solver made by the D1 dialog whose reviewer Bot is still on
    // the team gets the review guard (the owner's rule: always a counterpoint), with one line in its
    // chat saying so (`reviewGuardNotice`, its part read from the record, H7-6). A Solver with no
    // reviewer Bot stays off. The cosmetic Solver marker is not read. Nothing to change writes
    // nothing: the flag rides the next real save, which encodes the whole state, so a Solver made
    // or copied later keeps what its own create gave it, and an OFF the person chose stays off.
    const { repaired, turnedOn } = migrateReviewGuard()
    if (repaired || turnedOn) migrated = true
    // #1564: Antigravity got the switch too, off by default. Before it, every Antigravity Bot ran
    // agy's own tools: once, each keeps them (RFC 0003, Amendment: Antigravity native tools), with
    // the Codex block's rule: an ON saved for another agent moves to Antigravity, a Bot with shell
    // access off or denied tools stays off, an explicit `nativeTools: false` is left as it is, and
    // the marker rides the next real save when nothing was kept. A Bot made or moved to
    // Antigravity after this starts OFF.
    if (state.nativeToolsAntigravityKept !== true) {
      let restricted = 0
      let kept = 0
      for (const bot of Object.values(state.bots)) {
        if (bot === null || typeof bot !== 'object' || effectiveMarkOf(bot) !== 'acp-antigravity') continue
        if (bot.nativeTools === false || nativeToolsOn(bot)) continue
        if (restrictedBot(bot)) {
          restricted += 1
          continue
        }
        bot.nativeTools = true
        bot.nativeToolsAgent = 'acp-antigravity'
        delete bot.nativeToolsKept
        kept += 1
      }
      if (restricted > 0) warn('omni-ui: %d Antigravity Bot(s) kept off native tools: shell access off or denied tools', restricted)
      state.nativeToolsAntigravityKept = true
      if (kept > 0) migrated = true
    }
    // A builtin pet the plugin no longer ships would draw nothing: its Bot wears Genie instead.
    // Genie kept from before its approved figure names the old atlas's version: it reads as
    // the Genie shipped now (pets.js shippedPet), whatever the file says, every time.
    for (const bot of Object.values(state.bots)) {
      const pet = bot?.avatar?.pet
      if (pet?.source !== 'builtin') continue
      const worn = shipsPet(pet.id) ? shippedPet(pet) : { ...GENIE_CLAY }
      if (worn.id === pet.id && worn.version === pet.version && worn.sleep === pet.sleep) continue
      bot.avatar = { ...bot.avatar, pet: worn }
      migrated = true
    }
    if (Object.hasOwn(LEGACY_THEMES, state.prefs.theme ?? '')) {
      state.prefs.theme = LEGACY_THEMES[state.prefs.theme]
      migrated = true
    }
    if (state.prefs.defaultBotPreset !== undefined) {
      const clean = typeof state.prefs.defaultBotPreset === 'string' ? state.prefs.defaultBotPreset.trim() : ''
      if (clean === '') {
        delete state.prefs.defaultBotPreset
        migrated = true
      } else if (clean !== state.prefs.defaultBotPreset) {
        state.prefs.defaultBotPreset = clean
        migrated = true
      }
    }
    if (state.works === null || typeof state.works !== 'object' || Array.isArray(state.works)) state.works = {}
    if (state.requests === null || typeof state.requests !== 'object' || Array.isArray(state.requests)) state.requests = {}
    // Group call batches (groups.js); a batch that is not whole is dropped.
    if (state.roomBatches === null || typeof state.roomBatches !== 'object' || Array.isArray(state.roomBatches)) state.roomBatches = {}
    for (const [key, batch] of Object.entries(state.roomBatches)) {
      if (!Array.isArray(batch?.pending) || !Array.isArray(batch.done) || !Array.isArray(batch.results) || batch.key !== key) delete state.roomBatches[key]
    }
    if (state.views === null || typeof state.views !== 'object' || Array.isArray(state.views)) state.views = {}
    if (state.closedCards === null || typeof state.closedCards !== 'object' || Array.isArray(state.closedCards)) state.closedCards = {}
    // LEGACY: v0.3.2 kept closed dock views here, pinning them above the composer.
    if ('closedViews' in state) {
      delete state.closedViews
      migrated = true
    }
    // LEGACY: aside cards lived in this file only before the feature shipped;
    // they are kept under btw/ per part now. A saved copy is dropped, not moved.
    if ('btwCards' in state) {
      delete state.btwCards
      migrated = true
    }
    const writer = holder === undefined && stuck === undefined
    // LEGACY: Bots no longer count the rounds they start in a group.
    for (const room of Object.values(state.rooms)) {
      if (!('botRounds' in room)) continue
      delete room.botRounds
      migrated = true
    }
    // LEGACY: the late-round limit went with the round caps, and the relay limit that
    // followed it went too. Calls it parked stay until the group's next round runs them.
    for (const room of Object.values(state.rooms)) {
      if (['lateRounds', 'quietNoticed', 'quietShown', 'relays', 'relayLimit'].every(key => room[key] === undefined)) continue
      delete room.lateRounds
      delete room.quietNoticed
      delete room.quietShown
      delete room.relays
      delete room.relayLimit
      migrated = true
    }
    // Groups from before group settings existed reply in turn, led by a Main Bot member.
    for (const room of Object.values(state.rooms)) {
      if (room.admin !== undefined && ROOM_MODES.includes(room.mode)) continue
      if (room.admin === undefined) room.admin = room.members.find(id => state.mainBotIds.includes(id)) ?? null
      if (!ROOM_MODES.includes(room.mode)) room.mode = 'everyone'
      room.notice ??= ''
      migrated = true
    }
    // A Bot deleted while a group was made or changed could stay listed in it, even as its
    // admin; it leaves the group now.
    for (const room of Object.values(state.rooms)) {
      const members = room.members.filter(id => state.bots[id])
      const admin = members.includes(room.admin) ? room.admin : null
      if (members.length === room.members.length && admin === room.admin) continue
      room.members = members
      room.admin = admin
      migrated = true
    }
    for (const room of Object.values(state.rooms)) {
      if (room.scoped === true) continue
      if (room.workDir !== undefined || Object.keys(room.memberDirs ?? {}).length > 0 || room.permission !== undefined) {
        room.scoped = true
        migrated = true
      }
    }
    // Teams from before #206 kept every long message whole in this file, written whole on
    // every save. A message between Bots is whole in its recipient's Session; a group
    // line's whole text moves to a file of its own, which only the writing host makes.
    for (const entry of state.exchanges) {
      if (typeof entry.text !== 'string' || entry.text.length <= TEXT_KEPT || entry.length !== undefined) continue
      entry.length = entry.text.length
      entry.text = headOf(entry.text, TEXT_KEPT)
      migrated = true
    }
    for (const room of writer ? Object.values(state.rooms) : []) {
      if (!Array.isArray(room.log)) continue
      const log = room.log.map(line => (typeof line.text === 'string' && line.length === undefined && typeof line.seq === 'number' ? rt.keepGroupLine(room.id, line, line.text) : line))
      if (log.some((line, index) => line !== room.log[index])) {
        room.log = log
        migrated = true
      }
    }
    // Unnamed groups from before names followed their members may still list old names.
    const stale = Object.values(state.rooms).filter(room => !room.named && room.name !== rt.autoRoomName(room.members))
    for (const room of stale) room.name = rt.autoRoomName(room.members)
    // An explicit policy permanently supersedes a fresh team's install seed.
    const retiredSeed = writer && !aside && rt.config?.routePolicy !== undefined && Object.hasOwn(state, 'taskRoutePolicySeed')
    if (retiredSeed) delete state.taskRoutePolicySeed
    indexSessions()
    rt.solverSettle?.adopted()
    rt.hostAuthority?.restore()
    teamRead = valid
    if (lockEpoch > 1) rt.connectorStateChanged?.()
    return { migrated: migrated || stale.length > 0, stale, repaired, retiredSeed }
  }

  let legacyWritePending = false
  const saveMigration = async required => {
    legacyWritePending = true
    try {
      const saved = await save({ required })
      if (saved) legacyWritePending = false
      return saved === true
    } catch (error) {
      warn('omni-ui: saving the migrated Bot team failed: %s', error)
      return false
    }
  }

  const stageFailed = error => {
    warn('ds-bot: Solver stage was not committed: %s', error)
    return false
  }
  // Return no promise for unrelated teams, keeping the ordinary load and
  // adoption path synchronous until its existing first await.
  const stageSolver = () => {
    if (!teamRead || !seen || !rt.holdsLock() || stopped || !allowedActivations?.includes(SOLVER_STAGE)) return
    try {
      // A takeover must not wait on the writer when the raw roster has no
      // staging work. The queued write reads and proves its own preimage.
      const raw = JSON.parse(regularBytes(statePath))
      if (!raw?.solverMigrationV1 && !planSolverMigration(raw ?? {}, {}).bots.length) return
      const backup = `solver-${pluginVersion}`
      if (!/^solver-[a-zA-Z0-9.-]{1,64}$/.test(backup)) throw refusal('Invalid Solver stage backup name.')
      return writeSnapshot(undefined, {
        required: true, durable: true, admitted: rt.teamGeneration(), requested: [SOLVER_STAGE], backup,
        afterWrite: data => { state.solverMigrationV1 = data.solverMigrationV1 },
      }).catch(stageFailed)
    } catch (error) {
      stageFailed(error)
    }
  }

  let positionReadiness = null
  let unsealedSourceStamp
  const buildChiefAuthorityNotice = team => {
    if (team?.positions !== 1 || chiefNeedsRecovery(team)) return undefined
    const chief = own(team.bots, chiefOf(team))
    if (!chief) return undefined
    const nameOf = bot => (typeof bot.name === 'string' && bot.name.trim() !== '' ? bot.name.trim() : bot.id)
    const sourceMains = [
      ...(Array.isArray(team.positionsFrom?.mainBotIds) ? team.positionsFrom.mainBotIds : []),
      ...(Array.isArray(team.mainBotIds) ? team.mainBotIds : []),
    ]
    const formerMains = [...new Set(sourceMains)].filter(id => id !== chief.id).map(id => own(team.bots, id)).filter(Boolean)
    if (formerMains.length === 0) return undefined
    const legacyTasks = Array.isArray(team.legacyTaskStart) ? team.legacyTaskStart : []
    const chiefName = nameOf(chief)
    const names = formerMains.map(nameOf).join(', ')
    const reason = `${chiefName} is now the chief of staff. Former Main Bot${formerMains.length === 1 ? '' : 's'} (${names}) no longer ${formerMains.length === 1 ? 'has' : 'have'} chief-only powers (creating, deleting, updating, or stopping other Bots, reading every group, or writing instance memory). Proven unnamed task starts and explicit role grants remain.`
    const affected = [
      { id: chief.id, name: chiefName, capabilities: ['Chief of staff'] },
      ...formerMains.map(bot => ({
        id: bot.id,
        name: nameOf(bot),
        capabilities: [
          'Former Main Bot (chief-only powers removed)',
          ...(legacyTasks.includes(bot.id) ? ['Proven unnamed task start remains'] : []),
          ...(Array.isArray(bot.roles) && bot.roles.length > 0 ? ['Explicit role grants remain'] : []),
        ],
      })),
    ]
    return { id: CHIEF_AUTHORITY_NOTICE, reason, affected, action: { kind: 'role-settings', botId: formerMains[0].id } }
  }
  const hasChiefAuthorityNotice = team => Array.isArray(team?.migrationNotices)
    && team.migrationNotices.some(item => item?.id === CHIEF_AUTHORITY_NOTICE)
  const appendNoticeOnce = (team, notice) => {
    const list = Array.isArray(team.migrationNotices) ? team.migrationNotices : []
    return !notice || list.some(item => item?.id === notice.id) ? list : [...list, notice]
  }
  const migrationNoticesView = () => Array.isArray(state.migrationNotices)
    ? state.migrationNotices.map(n => ({
      ...n,
      affected: n.affected.map(a => ({ ...a, ...(a.capabilities ? { capabilities: [...a.capabilities] } : {}) })),
      ...(n.action ? { action: { ...n.action } } : {}),
    })) : []

  rt.positionReadiness = () => state.positions === 1 ? null : positionReadiness
  const stagePositionsOnce = async () => {
    if (!teamRead || !seen || !rt.holdsLock() || stopped || activationFence || legacyWritePending || state.positions === 1
      || !allowedActivations?.includes(POSITIONS_ACTIVATION)) return
    const positionEnvironment = () => ({
      linked: rt.positionOmniLink?.(),
      provider: rt.positionOmniProvider?.(),
      denyLimit: DENY_MAX,
    })
    try {
      const env = positionEnvironment()
      const plan = migratePositions(state, env)
      if (plan.status !== 'ready') {
        positionReadiness = plan.status
        return
      }
      const requested = [POSITIONS_ACTIVATION]
      const stageSources = team => solverSources(planSolverMigration(team, {}).bots)
      let patch
      let checked
      let deferredStatus
      let refreshingTools
      const beforePositionsBackup = raw => {
        if (raw.positions === 1 || state.positions === 1) return false
        const current = migratePositions(state, positionEnvironment())
        if (current.status !== 'ready') {
          deferredStatus = current.status
          return false
        }
        if (stageSources(state) !== stageSources({ ...state, ...current.patch })) throw refusal(changedTeam)
        patch = current.patch
        checked = JSON.stringify(patch)
        return true
      }
      const committed = await writeSnapshot(preimage => {
        const copy = credentials.clone(state)
        Object.assign(copy, patch)
        const { file, sha256 } = preimage
        copy.positionsFrom = { ...copy.positionsFrom, source: { file, sha256 } }
        const notice = buildChiefAuthorityNotice(copy)
        copy.migrationNotices = notice ? appendNoticeOnce(copy, notice) : (Array.isArray(copy.migrationNotices) ? copy.migrationNotices : [])
        copy.revision = copy.autoStamp = Math.max(state.revision, preimage.revision) + 1
        return copy
      }, {
        requested, required: true, durable: true, admitted: rt.teamGeneration(),
        backup: `positions-${pluginVersion}`, positionsPreimage: true, beforePositionsBackup,
        beforeCommit: () => {
          const latest = migratePositions(state, positionEnvironment())
          if (latest.status !== 'ready' || JSON.stringify(latest.patch) !== checked
            || stageSources(state) !== stageSources({ ...state, ...latest.patch })) throw refusal(changedTeam)
        },
        afterWrite: data => {
          for (const [id, bot] of Object.entries(data.bots)) Object.assign(state.bots[id], bot)
          for (const key of ['positions', 'chiefId', 'mainBotIds', 'teams', 'positionsFrom', 'legacyTaskStart']) {
            state[key] = data[key]
          }
          if (Object.hasOwn(data, 'migrationNotices')) state.migrationNotices = data.migrationNotices
          rt.roleRuntime?.reconcile?.()
          refreshingTools = rt.refreshPositionTools?.()
        },
      })
      positionReadiness = committed || state.positions === 1 ? null : deferredStatus ?? 'solver-stage-pending'
      await refreshingTools

      return committed
    } catch (error) {
      if (error?.code === 'bot/state-ambiguous') {
        unsealedSourceStamp = seen
        positionCredentialReason = error.message
        positionReadiness = 'state-ambiguous'
        return
      }
      if (error?.code === 'bot/positions-source-unsealed' || error?.code === 'bot/positions-key-mismatch') {
        positionReadiness = error.code === 'bot/positions-key-mismatch' ? 'connector-key-mismatch' : 'credentials-unsealed'
        return
      }
      positionReadiness = 'position-write-deferred'
      warn('ds-bot: Bot positions were not committed: %s', error)
    }
  }

  let stagingPositions
  const stagePositions = () => stagingPositions ??= stagePositionsOnce().finally(() => { stagingPositions = undefined })

  const stageChiefAuthorityOnce = async () => {
    try {
      return await writeSnapshot(() => {
        const current = buildChiefAuthorityNotice(state)
        if (!current || Object.hasOwn(state, 'migrationNotices') || hasChiefAuthorityNotice(state)) throw refusal(changedTeam)
        const copy = credentials.clone(state)
        copy.migrationNotices = appendNoticeOnce(copy, current)
        copy.revision = copy.autoStamp = Math.max(state.revision, lastWrittenRevision) + 1
        return copy
      }, {
        required: true, durable: true, admitted: rt.teamGeneration(),
        beforeCommit: () => { if (!activationAllowed()) throw activationError() },
        afterWrite: data => {
          state.revision = state.autoStamp = Math.max(state.revision, data.revision)
          state.migrationNotices = data.migrationNotices
        },
      })
    } catch (error) {
      warn('ds-bot: chief authority notice was not committed: %s', error)
    }
  }
  let stagingChiefAuthority
  const stageChiefAuthority = () => {
    if (stagingChiefAuthority) return stagingChiefAuthority
    if (!teamRead || !seen || rt.holdsLock?.() !== true || stopped || activationFence || legacyWritePending
      || state.positions !== 1 || chiefNeedsRecovery(state)
      || !committedActivations.includes(POSITIONS_ACTIVATION)
      || Object.hasOwn(state, 'migrationNotices') || hasChiefAuthorityNotice(state) || !activationAllowed()) return
    const notice = buildChiefAuthorityNotice(state)
    if (!notice) return
    return stagingChiefAuthority = stageChiefAuthorityOnce().finally(() => { stagingChiefAuthority = undefined })
  }

  // The owner's Dismiss: the notice leaves the saved team for good. The list stays saved
  // (empty when none is left), so stageChiefAuthority never stages it again (Object.hasOwn).
  const dismissMigrationNotice = async id => {
    if (!Array.isArray(state.migrationNotices) || !state.migrationNotices.some(n => n.id === id)) return false
    await writeSnapshot(() => {
      const copy = credentials.clone(state)
      copy.migrationNotices = (Array.isArray(state.migrationNotices) ? state.migrationNotices : []).filter(n => n.id !== id)
      copy.revision = copy.autoStamp = Math.max(state.revision, lastWrittenRevision) + 1
      return copy
    }, {
      required: true, durable: true, admitted: rt.teamGeneration(),
      afterWrite: data => {
        state.revision = state.autoStamp = Math.max(state.revision, data.revision)
        state.migrationNotices = data.migrationNotices
      },
    })
    return true
  }

  const dismissRemoteHermesNotice = () => {
    if (state.prefs?.hermesRemoteNotice?.dismissed === true || !rt.hermesRemote?.shown()) return
    return writeSnapshot(() => {
      if (state.prefs?.hermesRemoteNotice?.dismissed === true || !rt.hermesRemote?.shown()) return
      const copy = credentials.clone(state)
      copy.prefs = { ...copy.prefs, hermesRemoteNotice: { dismissed: true } }
      copy.revision = copy.autoStamp = Math.max(state.revision, lastWrittenRevision) + 1
      return copy
    }, {
      required: true, durable: true, admitted: rt.teamGeneration(),
      afterWrite: data => {
        state.revision = state.autoStamp = Math.max(state.revision, data.revision)
        state.prefs = { ...state.prefs, hermesRemoteNotice: data.prefs.hermesRemoteNotice }
      },
    })
  }

  // A linked provider may register after the first roster read. A definitive
  // transition can retry through the regular writer, never from the unknown
  // signal and never while required legacy work or trial proof is pending.
  const retryLinkedPositions = () => {
    const retryable = positionReadiness === 'unknown-omni-linkage'
      || (['credentials-unsealed', 'connector-key-mismatch', 'state-ambiguous'].includes(positionReadiness) && seen !== unsealedSourceStamp)
    if (!retryable || legacyWritePending || state.positions === 1
      || !rt.holdsLock() || !teamCurrent() || !activationAllowed()) return
    const linked = rt.positionOmniLink?.()
    if (linked === undefined || (linked && !rt.positionOmniProvider?.())) return
    return stagePositions()
  }

  let credentialRetryQueued = false
  const scheduleCredentialRetry = () => {
    if (credentialRetryQueued || legacyWritePending || seen === unsealedSourceStamp
      || !['credentials-unsealed', 'connector-key-mismatch', 'state-ambiguous'].includes(positionReadiness)) return
    credentialRetryQueued = true
    setImmediate(() => {
      credentialRetryQueued = false
      void Promise.resolve(retryLinkedPositions()).catch(error => warn('ds-bot: retrying sealed positions failed: %s', error))
    })
  }

  const importIfSafe = () => {
    if (!rt.holdsLock() || stopped) return false
    try {
      const imported = rt.importTeam?.(rt.holdsLock) === true
      if (imported) rt.queueSecretStoreMaintenance?.()
      return imported
    } catch (error) {
      warn('ds-bot: importing the saved Bot team failed: %s', error)
      return false
    }
  }

  const load = () => loaded ??= (async () => {
    claimLock()
    importIfSafe()
    if (holder !== undefined) warn('ds-bot: %s', readOnly())
    const parsed = readFileState()
    teamPresentAtLoad = parsed !== undefined ? true : stuck === undefined && !aside ? false : null
    const { migrated, stale, repaired, retiredSeed } = adopt(parsed)
    if (holder !== undefined) return
    if (teamPresentAtLoad === false && rt.config?.routePolicy === undefined) state.taskRoutePolicySeed = TASK_ROUTE_DEFAULT
    // A file set aside just now stays where it is: the person's bytes were copied, and the
    // fresh team reaches the disk on the next real save rather than within this read.
    const staging = stageSolver()
    let legacySaved = true
    if ((!staging || !await staging) && (repaired || retiredSeed || (migrated && !chiefNeedsRecovery(state)))
      && stuck === undefined && !aside) {
      // A failed write must not poison `loaded`: the migrated state stays in
      // memory and the next save() writes it.
      legacySaved = await saveMigration(repaired || retiredSeed)
    }
    if (legacySaved) {
      await stagePositions()
      await stageChiefAuthority()
      if (rt.needsLegacyOmniReconcile?.()) await rt.reconcileLegacyOmniCoverage?.()
    }
    else positionReadiness = 'legacy-write-pending'
    // Not awaited: renaming a session must not hold up the first roster read.
    for (const room of stale) void rt.retitleRoom(room)
  })()

  // An outside edit of state.json while this host held the lock, found at a
  // reclaim or by a queued write that saw the file change: this host's in-memory
  // state goes aside first, then the file on disk is adopted. Queued behind
  // `writing` — and behind any adopt already queued — so no save or second
  // refresh slips between finding the change and the adopt.
  let adopting
  let adoptionRead = false
  let adoptionSuperseded = false
  let recoveryPending = false
  const adoptOnce = (archive, retryRequired) => {
    const run = writing.then(async () => {
      if (activationFence) return false
      if (committedActivations.length && !lstatSync(statePath, { throwIfNoEntry: false })) {
        fenceActivation()
        return false
      }
      if (archive && stamp() !== seen) {
        let replacement
        try { replacement = JSON.parse(regularBytes(statePath)) } catch {}
        const refused = replacement && typeof replacement === 'object' && !Array.isArray(replacement)
          && stateFormatProblem(replacement, contract)
        const aside = `${statePath}.replaced-${Date.now()}`
        const snapshot = credentials.encode({ ...state, ...(committedActivations.length ? { [STATE_ACTIVATIONS]: committedActivations } : {}) },
          { initializeKey: !refused && replacement !== undefined && !encryptedStateFormat(replacement?.version),
            protectedState: committedActivations.length > 0, recovery: true })
        try {
          if (snapshot.pending || snapshot.refused || !snapshot.keyIsCurrent()) throw refusal(KEY_ERROR)
          await writeFile(aside, snapshot.bytes, { mode: 0o600, flag: 'wx' })
          warn('ds-bot: %s changed while no host held the team; it is adopted and this host\'s state is kept as %s', statePath, aside)
        } catch (error) {
          if ((!refused || snapshot.vaultDeferred) && (snapshot.encrypted || snapshot.pending || snapshot.refused)) {
            recoveryPending = true
            warn('ds-bot: keeping the current Bot team open until its recovery copy can be saved: %s', error)
            throw error
          }
          warn('ds-bot: %s changed while no host held the team; it is adopted, and this host\'s state is lost because it could not be kept aside: %s', statePath, error)
        }
      }
      const retry = retryRequired && legacyWritePending && stamp() === seen
      const { repaired, retiredSeed } = adopt(readFileState())
      legacyWritePending = retry || repaired || retiredSeed
      adoptionRead = true
      recoveryPending = false
      return legacyWritePending
    })
    writing = run.catch(() => {})
    return run
  }

  const adoptAfterReclaim = ({ archive = true, retryRequired = false } = {}) => {
    if (adopting !== undefined) return adopting
    adopting = (async () => {
      let adopted
      do {
        adoptionRead = false
        adoptionSuperseded = false
        const required = await adoptOnce(archive, retryRequired)
        archive = true
        const staging = stageSolver()
        const staged = staging && await staging
        adopted = !required || staged || await saveMigration(true)
        if (adopted) {
          legacyWritePending = false
          await stagePositions()
          await stageChiefAuthority()
        }
        // A write after this adopt's read saw a newer roster. Finish that
        // write before starting the next read on the same writer queue.
      } while (adoptionSuperseded && rt.holdsLock() && stamp() !== seen)
      return adopted
    })().then(adopted => {
      adopting = undefined
      if (adopted) teamAdopted()
    }, error => {
      adopting = undefined
      throw error
    })
    return adopting
  }

  // The lock was this host's and is its own again. An adopt still queued is
  // awaited; otherwise the file is compared with what this host last saw:
  // unchanged means nothing external happened and the in-memory state stays,
  // changed means an outside edit is adopted the usual way.
  const reclaimHeld = () => {
    warnedReadOnly = false
    if (adopting !== undefined) return adopting
    return stamp() === seen ? undefined : adoptAfterReclaim()
  }

  // A reading host follows the file and takes over once the other host has gone.
  const refresh = async () => {
    await load()
    if (activationFence) return
    const hadHolder = holder !== undefined
    if (hadHolder) {
      claimLock()
      if (holder === undefined) {
        importIfSafe()
        warn('omni-ui: the other dsh has closed; this one now saves the Bot team')
        warnedReadOnly = false
        const { repaired, retiredSeed } = adopt(readFileState())
        legacyWritePending = repaired || retiredSeed
        const staging = stageSolver()
        const staged = staging && await staging
        if (staged || !legacyWritePending || await saveMigration(true)) {
          legacyWritePending = false
          await stagePositions()
          await stageChiefAuthority()
        }
        lockGained()
        return
      }
    } else if (!lockBroken && !lock.owns()) {
      rt.dropAllGrants?.()
      // A cached "writer" is stale once the lock file no longer names this host:
      // another dsh may have taken it over, or the file may just be gone. Re-claim
      // and re-check instead of trusting the flag.
      claimLock()
      if (lockBroken) return
      if (holder === undefined) {
        const pending = reclaimHeld() ?? stageSolver()
        if (pending) await pending
        await stagePositions()
        await stageChiefAuthority()
        lockGained()
        return
      }
      warn('omni-ui: %s', readOnly())
    }
    if (adopting !== undefined) return adopting
    if (recoveryPending && rt.holdsLock()) {
      await adoptAfterReclaim()
      lockGained()
      return
    }
    if (teamPresentAtLoad === false && importIfSafe()) {
      teamPresentAtLoad = true
      return adoptAfterReclaim({ archive: false })
    }
    const current = stamp()
    if (current !== seen && current !== publishing) {
      // The current writer keeps its loaded legacy team when only the file was removed.
      // Its next ordinary save can recreate it. Reclaim and protected snapshots use their own checks.
      if (current === '' && teamRead && !committedActivations.length && rt.holdsLock()
        && !lstatSync(statePath, { throwIfNoEntry: false })) return
      if (stuck === undefined && holder === undefined) return adoptAfterReclaim()
      const wasStuck = stuck !== undefined
      const { repaired, retiredSeed } = adopt(readFileState())
      legacyWritePending = repaired || retiredSeed
      const staging = stageSolver()
      if (staging && await staging) legacyWritePending = false
      else if (retiredSeed) {
        await save({ required: true })
        legacyWritePending = false
      } else if (repaired && holder === undefined && !await saveMigration(true)) return
      await stagePositions()
      if (wasStuck) teamAdopted()
    }
  }

  // Admission reads the adopted team without refreshing an unchanged writer.
  const refreshShellChoice = async () => {
    await load()
    if (adopting !== undefined || stamp() !== seen) await refresh()
  }

  const warnReadOnly = () => {
    if (!warnedReadOnly) {
      warnedReadOnly = true
      warn('omni-ui: not saving the Bot team: %s', readOnly())
    }
    return false
  }
  const writable = () => {
    if (stuck !== undefined || activationFence) return warnReadOnly()
    if (lockBroken) return true
    if (holder === undefined && lock.owns()) return true
    rt.dropAutoMarks()
    rt.dropAllGrants?.()
    // Lost the lock: retake it when nobody else holds it (its file was deleted), else
    // another host took it over and this one stops writing.
    if (holder === undefined) {
      claimLock()
      if (holder === undefined) {
        // A changed file is adopted first; the save queues behind that adopt.
        const pending = reclaimHeld() ?? stageSolver()
        if (pending) void pending.then(lockGained, () => {})
        else queueMicrotask(lockGained)
        return true
      }
    }
    return warnReadOnly()
  }

  rt.canWriteTeam = () => !activationFence && stuck === undefined && (lockBroken || (holder === undefined && lock.owns()))
  rt.lockBeating = () => lock.beating?.() !== false
  rt.holdsLock = () => {
    if (stopped || lockBroken || activationFence || stuck !== undefined || holder !== undefined) return false
    if (!lock.owns()) {
      onLockLost()
      return false
    }
    observedLoss = false
    return true
  }
  // A write that was already on its way when the plugin stopped may still land: the lock is
  // released only after the writes registered here end (holdLockUntil), so it is still ours.
  rt.ownsLockForPendingWrite = () => !lockBroken && !activationFence && stuck === undefined && holder === undefined && lock.owns()
  rt.holdLockUntil = (pending) => { lockWaits.add(pending) }
  // RFC 0039 delivery 3: the team an ending operation began in. An adopt replaces the team in memory (`epoch`);
  // a lost and re-claimed lock ends this host's term (`term`, claimLock). Only a host that holds the team now,
  // in the same epoch and term, may publish an end.
  rt.teamGeneration = () => ({ epoch: lockEpoch, term: lockTerm })
  const sameGeneration = gen => gen?.epoch === lockEpoch && gen.term === lockTerm
  rt.sameTeam = gen => sameGeneration(gen) && rt.holdsLock()
  // A stopped host may undo its own unsaved edits in memory. Only a current writer can save them.
  rt.canRestoreTeamInMemory = gen => sameGeneration(gen) && (stopped || rt.holdsLock())
  rt.dropAutoMarks = () => {
    let dropped = false
    for (const bot of Object.values(state.bots ?? {})) {
      if (Object.hasOwn(bot, 'permissionAuto')) { delete bot.permissionAuto; dropped = true }
    }
    for (const task of Object.values(state.tasks ?? {})) {
      for (const key of ['auto', 'autoRev']) if (Object.hasOwn(task, key)) { delete task[key]; dropped = true }
    }
    return dropped
  }
  rt.saveCopy = (change, { beforeCommit, afterPublish, afterWrite, durable = false, fenceUnconfirmed = false } = {}) => {
    const admitted = rt.teamGeneration()
    const copyActivationEpoch = activationEpoch
    if (missingTeamHeld()) return Promise.reject(new Error(`This host cannot save the Bot team: ${readOnly()}`))
    if (stopped || !writable()) return Promise.reject(new Error('This host cannot save the Bot team.'))
    refreshShellHolds(state.bots)
    indexSessions()
    rt.sweepAuto?.()
    if (afterWrite !== undefined || afterPublish !== undefined) {
      let revision
      const applyCopy = callback => {
        state.revision = state.autoStamp = revision
        state.exchanges = state.exchanges.slice(-MAX_EXCHANGES)
        callback()
        refreshShellHolds(state.bots)
      }
      return writeSnapshot(() => {
        const copy = credentials.clone(state)
        copy.bots = overlayOptimisticBots(copy.bots)
        change(copy)
        refreshShellHolds(copy.bots, { log: false })
        revision = state.revision + 1
        copy.revision = copy.autoStamp = revision
        copy.exchanges = copy.exchanges.slice(-MAX_EXCHANGES)
        return copy
      }, {
        required: true,
        durable,
        admitted,
        copyActivationEpoch,
        fenceUnconfirmed,
        epoch: lockEpoch,
        beforeCommit,
        afterPublish: afterPublish && (current => {
          if (current) applyCopy(() => afterPublish(true))
          else afterPublish(false)
        }),
        afterWrite: afterWrite && (() => applyCopy(afterWrite)),
      })
    }
    state.revision += 1
    state.autoStamp = state.revision
    state.exchanges = state.exchanges.slice(-MAX_EXCHANGES)
    const copy = credentials.clone(state)
    change(copy)
    refreshShellHolds(copy.bots, { log: false })
    // Permission copies belong to the state the caller inspected. Never apply one
    // to a replacement team adopted while this write waited.
    const posKeys = ['positions', 'chiefId', 'mainBotIds', 'teams', 'positionsFrom', 'legacyTaskStart']
    const modelKeys = ['model', 'effort', 'speed', 'previousModel', 'appliedModel', 'appliedEffort', 'shellHeld', 'blocked']
    const useLiveConnectors = JSON.stringify(copy.connectors) === JSON.stringify(state.connectors)
    const useLiveHermesNotice = JSON.stringify(copy.prefs?.hermesRemoteNotice) === JSON.stringify(state.prefs?.hermesRemoteNotice)
    const useLiveNotices = JSON.stringify(copy.migrationNotices) === JSON.stringify(state.migrationNotices)
    const useLivePositions = posKeys.every(key => JSON.stringify(copy[key]) === JSON.stringify(state[key]))
    const unchangedBots = new Set()
    const unchangedBotModels = new Set()
    for (const id of Object.keys(copy.bots ?? {})) {
      const liveBot = own(state.bots, id)
      if (liveBot === undefined) continue
      if (JSON.stringify(copy.bots[id]) === JSON.stringify(liveBot)) unchangedBots.add(id)
      else if (modelKeys.every(key => Object.hasOwn(copy.bots[id], key) === Object.hasOwn(liveBot, key)
        && JSON.stringify(copy.bots[id][key]) === JSON.stringify(liveBot[key]))) {
        unchangedBotModels.add(id)
      }
    }
    return writeSnapshot(() => {
      // Permission copies take the current connector rows, committed positions, untouched Bots/models, and notices when their changes only touch other settings.
      if (useLiveConnectors && state.connectors !== undefined) copy.connectors = state.connectors
      else if (useLiveConnectors) delete copy.connectors
      if (useLivePositions) {
        for (const key of posKeys) {
          if (Object.hasOwn(state, key)) copy[key] = structuredClone(state[key])
          else delete copy[key]
        }
      }
      for (const id of unchangedBots) {
        const liveBot = own(state.bots, id)
        if (liveBot !== undefined) copy.bots[id] = credentials.clone(liveBot)
        else delete copy.bots[id]
      }
      for (const id of unchangedBotModels) {
        const liveBot = own(state.bots, id)
        if (liveBot === undefined || copy.bots[id] === undefined) continue
        for (const key of modelKeys) {
          if (Object.hasOwn(liveBot, key)) copy.bots[id][key] = structuredClone(liveBot[key])
          else delete copy.bots[id][key]
        }
      }
      if (useLiveHermesNotice && state.prefs?.hermesRemoteNotice !== undefined) {
        copy.prefs = { ...copy.prefs, hermesRemoteNotice: state.prefs.hermesRemoteNotice }
      }
      if (useLiveNotices && state.migrationNotices !== undefined) copy.migrationNotices = state.migrationNotices
      if (copy.revision <= lastWrittenRevision || copy.revision < state.revision) {
        copy.revision = copy.autoStamp = Math.max(state.revision, lastWrittenRevision) + 1
      }
      copy.bots = overlayOptimisticBots(copy.bots)
      return copy
    }, { required: true, durable, admitted, copyActivationEpoch, epoch: lockEpoch, afterWrite: () => {
      if (copy.revision > state.revision) state.revision = state.autoStamp = copy.revision
    } })
  }

  const save = ({ required = false, durable = false, fenceUnconfirmed = false, copy, enableNativeTools, nativeToolsAgent, beforeWrite, botDraft, afterWrite } = {}) => {
    if (copy !== undefined) return rt.saveCopy(copy.change, { durable, ...copy })
    const admitted = durable ? rt.teamGeneration() : undefined
    if (stopped) return required ? Promise.reject(new Error('The Bot team cannot be saved after this host stopped.')) : writing
    refreshShellHolds(state.bots)
    indexSessions()
    // A reading host keeps the file's revision, so its window does not skip the next change.
    if (missingTeamHeld() || !writable()) return required ? Promise.reject(new Error(`This host cannot save the Bot team: ${readOnly()}`)) : writing
    let nextRevision
    return writeSnapshot(() => {
      beforeWrite?.()
      refreshShellHolds(state.bots)
      rt.sweepAuto?.()
      if (botDraft !== undefined) {
        const draft = botDraft(state)
        if (!draft?.id || own(state.bots, draft.id) === undefined) throw refusal('The Bot team changed. Try again.')
        nextRevision = Math.max(state.revision, lastWrittenRevision) + 1
        return {
          ...state,
          revision: nextRevision,
          autoStamp: nextRevision,
          exchanges: state.exchanges.slice(-MAX_EXCHANGES),
          bots: { ...overlayOptimisticBots(state.bots, draft.id), [draft.id]: draft },
        }
      }
      state.revision += 1
      state.autoStamp = state.revision
      state.exchanges = state.exchanges.slice(-MAX_EXCHANGES)
      if (enableNativeTools === undefined) return overlayOptimisticState(state)
      // ON belongs to this write's encoding until the owner route receives its
      // acknowledgement. Other saves continue to encode the live Bot record.
      const bot = enableNativeTools
      if (own(state.bots, bot.id) !== bot) throw refusal('The Bot team changed. Try again.')
      // The commit point: ON is written for the agent the Bot runs on, or not at all.
      if (nativeToolsAgent === undefined || effectiveMarkOf(bot) !== nativeToolsAgent) throw refusal('The Bot team changed. Try again.')
      const base = rt.optimisticModelOf?.(bot.id, bot) ?? bot
      const enabled = { ...base, nativeTools: true, nativeToolsAgent }
      delete enabled.nativeToolsKept
      return { ...state, bots: { ...overlayOptimisticBots(state.bots, bot.id), [bot.id]: enabled } }
    }, {
      required, durable, admitted, fenceUnconfirmed,
      ...(beforeWrite === undefined ? {} : { beforeCommit: beforeWrite }),
      ...(botDraft === undefined && afterWrite === undefined ? {} : {
        afterWrite: () => {
          if (nextRevision !== undefined && nextRevision > state.revision) state.revision = state.autoStamp = nextRevision
          afterWrite?.()
        },
      }),
    })
  }

  let warnedCredentialSave = false
  const allowedActivations = activationIds(contract.activations)
  const activationAllowed = () => {
    const proof = rt.stateWriteProof?.({ compare: true })
    return proof === undefined || proof === 'steady' || proof === 'compare'
  }
  const activationError = () => refusal(activationDeferred, { code: 'bot/state-activation-deferred' })
  const setActivations = (data, requested) => {
    const proposed = Object.hasOwn(data, STATE_ACTIVATIONS) ? activationIds(data[STATE_ACTIVATIONS]) : []
    const authorized = [...new Set([...committedActivations, ...requested])].sort()
    if (!proposed || proposed.some(id => !authorized.includes(id))) throw refusal('Uncommitted Bot team state activation.')
    const copy = { ...data, version: authorized.length ? 4 : STATE_VERSION }
    if (authorized.length) copy[STATE_ACTIVATIONS] = authorized
    else delete copy[STATE_ACTIVATIONS]
    const problem = stateFormatProblem(copy, contract)
    if (problem) throw refusal(problem)
    return copy
  }

  // The caller describes the change against the latest locked copy. Callers
  // publish their live view from afterWrite, once the new format is durable.
  rt.commitStateActivation = async (ids, change, { backup, beforeCommit, afterPublish, afterWrite, retry = false } = {}) => {
    const requested = activationIds(ids, { required: true })
    if (!requested?.every(id => id !== SOLVER_STAGE && allowedActivations?.includes(id))
      || ![4, 5].every(version => contract.stateFormats.includes(version))) throw refusal('Unsupported Bot team state activation.')
    if (typeof afterWrite !== 'function') throw new TypeError('A state activation requires a live-state commit.')
    if (backup !== undefined && (typeof backup !== 'string' || !/^(?:solver|positions)-[a-zA-Z0-9.-]{1,64}$/.test(backup))) {
      throw refusal('Invalid Bot team activation backup name.')
    }
    await load()
    await refresh()
    if (!rt.holdsLock()) throw refusal(readOnly() ?? changedTeam)
    const key = requested.join(',')
    try {
      return await writeSnapshot(() => {
        const copy = credentials.clone(state)
        change(copy)
        copy.revision = copy.autoStamp = state.revision + 1
        return copy
      }, { required: true, durable: true, admitted: rt.teamGeneration(), requested, backup, beforeCommit, afterPublish, afterWrite })
    } catch (error) {
      if (!retry || error?.code !== 'bot/state-activation-deferred') throw error
      retryActivation ??= new Map()
      retryActivation.set(key, () => rt.commitStateActivation(requested, change, { backup, beforeCommit, afterWrite }))
      return false
    }
  }

  rt.retryStateActivations = async () => {
    if (!sidecarAllowed() || !retryActivation) return
    const pending = retryActivation
    retryActivation = undefined
    for (const retry of pending.values()) {
      try { await retry() } catch (error) { warn('ds-bot: retrying the saved state activation failed: %s', error) }
    }
  }
  rt.committedUpdate = async () => {
    if (!sidecarAllowed() || stopped) return
    await refresh()
    if (legacyWritePending && rt.holdsLock() && teamCurrent()) await adoptAfterReclaim({ archive: false, retryRequired: true })
    if (legacyWritePending) return
    const staging = stageSolver()
    if (staging) await staging
    await stagePositions()
    await stageChiefAuthority()
    await rt.retryStateActivations()
    if (rt.needsLegacyOmniReconcile?.()) await rt.reconcileLegacyOmniCoverage?.()
    rt.queueSecretStoreMaintenance?.()
  }

  const checkBackupCredentials = raw => {
    const problem = credentials.preimageProblem(raw)
    if (problem) throw refusal(problem.message, { code: problem.code })
  }

  const writeSnapshot = (snapshotOf, {
    required = false, durable = false, fenceUnconfirmed = false, admitted, epoch: copyEpoch, copyActivationEpoch,
    beforeCommit, afterPublish, afterWrite, requested = [], backup, positionsPreimage = false, beforePositionsBackup,
  } = {}) => {
    const run = writing.then(async () => {
      // An adopt ahead of this save may have made the team read-only.
      if (missingTeamHeld()) {
        if (required) throw new Error(`This host cannot save the Bot team: ${readOnly()}`)
        return
      }
      if (stuck !== undefined || activationFence || holder !== undefined) {
        if (required) throw new Error(`This host cannot save the Bot team: ${readOnly()}`)
        warnReadOnly()
        return
      }
      const epoch = copyEpoch ?? lockEpoch
      // Ordinary saves use the adopted state, not a snapshot of the replaced team.
      const generation = admitted ?? rt.teamGeneration()
      const activating = requested.some(id => !committedActivations.includes(id))
      const stagingSolver = requested[0] === SOLVER_STAGE
      const strict = requested.length > 0 || committedActivations.length > 0
      const bootstrap = !strict && teamPresentAtLoad === false && teamRead && seen === '' && !lockBroken
      const temp = strict ? `${statePath}.${randomUUID()}.tmp` : `${statePath}.${process.pid}.tmp`
      let flush = durable || bootstrap
      let renamed = false
      let confirmed = false
      let preimage
      let solverSource
      let restoreSolverStage
      try {
        if (chiefNeedsRecovery(state) && !positionsPreimage) throw refusal('Pick the chief again before changing the Bot team.')
        if (copyActivationEpoch !== undefined && copyActivationEpoch !== activationEpoch) throw refusal(changedTeam)
        if (strict && (lockBroken || !teamRead)) throw refusal(changedTeam)
        if (!stagingSolver && activating && !activationAllowed()) throw activationError()
        if (!stagingSolver && !activating && !positionsPreimage && durable && sameGeneration(generation)) pendingDurability = generation
        await mkdir(home, { recursive: true })
        const ensureLock = () => {
          const owned = lockBroken ? !strict : lock.owns()
          const current = lockBroken ? '' : stamp()
          // An outside edit is adopted instead of overwritten; deletion can be saved again.
          const changed = owned && (strict || current !== '') && current !== seen
          if (changed && current === '' && committedActivations.length
            && !lstatSync(statePath, { throwIfNoEntry: false })) fenceActivation()
          // A queued adopt reads the newest file when it reaches the writer.
          // Scheduling another here could make that adopt's stage wait on itself.
          else if (changed) {
            if (adopting === undefined) void adoptAfterReclaim().catch(() => {})
            else if (adoptionRead) adoptionSuperseded = true
          }
          if (!owned || changed || lockEpoch !== epoch || (strict && stopped) || (flush && !sameGeneration(generation))) {
            const error = new Error(changed ? 'ds-bot: the Bot team file changed under this host\'s lock' : 'ds-bot lost the state lock to another dsh')
            error.code = 'ELOCKLOST'
            rt.dropAllGrants?.()
            throw error
          }
        }
        ensureLock()
        let data
        if (stagingSolver) {
          preimage = regularBytes(statePath)
          const raw = JSON.parse(preimage)
          if (stateFormatProblem(raw, contract)) throw refusal(changedTeam)
          const env = { attachedAt: new Date().toISOString() }
          const { bots } = planSolverMigration(raw, env)
          const previous = raw.solverMigrationV1
          const identities = solverSources(bots)
          if (previous && identities === solverSources(previous.bots)) return false
          const held = bots.filter(bot => bot.status === 'held')
          if (!previous && held.length === bots.length) {
            for (const { id, reason } of held) warn('ds-bot: Solver staging held for Bot %s: %s', id.slice(0, 64), reason)
            return false
          }
          if (activating && !activationAllowed()) throw activationError()
          solverSource = () => identities === solverSources(planSolverMigration(state, env).bots)
          if (!solverSource()) throw refusal(changedTeam)
          checkBackupCredentials(raw)
          const receipt = savePreimage(statePath, preimage, backup)
          ensureLock()
          const history = previous?.backups ?? []
          const backups = history.some(entry => entry.file === receipt.file && entry.sha256 === receipt.sha256)
            ? history : [...history, receipt]
          const saved = new Map(previous?.bots.map(bot => [bot.id, bot]))
          const entries = planSolverMigration(JSON.parse(preimage), env).bots.map(bot => {
            const prior = saved.get(bot.id)
            if (prior?.source === bot.source && prior.status === bot.status) return prior
            return bot.status === 'ready' ? { ...bot, backupDigest: receipt.sha256 } : bot
          })
          const copy = credentials.clone(state)
          copy.solverMigrationV1 = { backups, bots: entries }
          const revision = Math.max(state.revision, raw.revision ?? 0) + 1
          if (!Number.isSafeInteger(revision)) throw refusal(changedTeam)
          copy.revision = copy.autoStamp = revision
          data = setActivations(copy, requested)
        } else {
          let receipt
          if (positionsPreimage) {
            if (legacyWritePending) throw refusal(changedTeam)
            preimage = regularBytes(statePath)
            ensureLock()
            const raw = JSON.parse(preimage)
            if (stateFormatProblem(raw, contract)) throw refusal(changedTeam)
            if (beforePositionsBackup && !beforePositionsBackup(raw)) return false
            if (chiefNeedsRecovery(state) && hasDuplicateMember(preimage)) {
              ambiguousChiefSource = true
              throw refusal(ambiguousChiefReason, { code: 'bot/state-ambiguous' })
            }
            const unsealed = unsealedConnector(raw)
            if (encryptedStateFormat(raw.version)) {
              try { checkImportedCredentials(preimage, readConnectorKey(join(home, CONNECTOR_KEY))) }
              catch {
                unsealedSourceStamp = seen
                positionCredentialReason = positionsKeyReason
                throw refusal(positionsKeyReason, { code: 'bot/positions-key-mismatch' })
              }
            }
            if (unsealed) {
              unsealedSourceStamp = seen
              positionCredentialReason = unsealed
              throw refusal(unsealed, { code: 'bot/positions-source-unsealed' })
            }
            positionCredentialReason = undefined
            const planned = planSolverMigration(raw, {}).bots
            const stage = raw.solverMigrationV1?.bots
            if (activating && planned.length && (!stage || solverSources(planned) !== solverSources(stage))) return false
            const revision = raw.revision ?? 0
            receipt = { ...savePreimage(statePath, preimage, backup), revision }
            ensureLock()
          }
          const snapshot = snapshotOf(receipt)
          if (snapshot === undefined) return
          data = setActivations(snapshot, requested)
        }
        const recovery = recoveryFields(data)
        flush ||= strict || recovery !== savedRecovery || unconfirmedState !== undefined || sameGeneration(pendingDurability)
        if (flush) ensureLock()
        if (!stagingSolver && activating && !positionsPreimage) {
          preimage = regularBytes(statePath, { optional: true })
          ensureLock()
          if (preimage) {
            const raw = JSON.parse(preimage)
            const revision = raw.revision ?? 0
            if (!Number.isSafeInteger(data.revision) || data.revision <= revision) throw refusal(changedTeam)
            checkBackupCredentials(raw)
            savePreimage(statePath, preimage, backup)
            ensureLock()
          }
          else if (seen !== '' || teamPresentAtLoad !== false || lstatSync(statePath, { throwIfNoEntry: false })) throw refusal(changedTeam)
        }
        if (flush) pendingDurability = generation
        const snapshot = credentials.encode(data, { protectedState: strict })
        const savedPins = pinsIn(data)
        if (snapshot.vaultRefused) rt.requireVault(undefined)
        if (activating && snapshot.keyDeferred && !sidecarAllowed()) throw activationError()
        if (snapshot.refused || (strict && snapshot.pending)) throw refusal(KEY_ERROR)
        if (!contract.stateFormats.includes(snapshot.format)) throw refusal('Unsupported Bot team state format.')
        if (snapshot.pending && !warnedCredentialSave) {
          warnedCredentialSave = true
          warn('ds-bot: %s', KEY_ERROR)
        }
        await writeFile(temp, snapshot.bytes, strict ? { encoding: 'utf8', flag: 'wx', mode: 0o600 } : 'utf8')
        if (flush) await syncFile(temp)
        const ensureKey = () => {
          if (!snapshot.keyIsCurrent()) throw refusal(KEY_ERROR)
        }
        const ensureCommit = () => {
          const checkPublication = () => {
            if (positionsPreimage && legacyWritePending) throw refusal(changedTeam)
            ensureLock()
            snapshot.checkVault?.()
            ensureKey()
            if (activating && !activationAllowed()) throw activationError()
            if ((stagingSolver || positionsPreimage) && !regularBytes(statePath).equals(preimage)) throw refusal(changedTeam)
            if (stagingSolver && !solverSource()) throw refusal(changedTeam)
          }
          ensureLock()
          const checked = beforeCommit?.()
          if (typeof checked?.then === 'function') return checked.then(checkPublication)
          checkPublication()
        }
        const checked = ensureCommit()
        if (checked !== undefined) await checked
        // The file can become visible before rename resolves. Recognize only
        // the exact file this host is publishing, including during that gap.
        const nextStamp = fileStamp(temp)
        if (stagingSolver && preimage) {
          restoreSolverStage = async () => {
            const prove = (expectedStamp, expectedBytes) => {
              if (stopped || lockBroken || lockEpoch !== epoch || !sameGeneration(generation)
                || !lock.owns() || !sameGeneration(generation) || !snapshot.keyIsCurrent()
                || stamp() !== expectedStamp || !regularBytes(statePath).equals(expectedBytes)
                || stamp() !== expectedStamp) throw refusal(changedTeam)
            }
            const publishedBytes = Buffer.from(snapshot.bytes)
            prove(nextStamp, publishedBytes)
            await writeFile(temp, preimage, { flag: 'wx', mode: 0o600 })
            await syncFile(temp)
            const restoredStamp = fileStamp(temp)
            await replaceFile(temp, statePath, () => prove(nextStamp, publishedBytes), {
              rename: (from, to) => {
                prove(nextStamp, publishedBytes)
                renameSync(from, to)
              },
            })
            await syncDirectory(dirname(statePath))
            prove(restoredStamp, preimage)
            seen = restoredStamp
            pendingDurability = undefined
            unconfirmedState = undefined
          }
        }
        publishing = nextStamp
        try {
          const checkVault = snapshot.checkVault
          await replaceFile(temp, statePath, ensureCommit, strict || checkVault ? { rename(from, to) {
            checkVault?.()
            renameSync(from, to)
          } } : undefined)
          renamed = true
          // Keep our published stamp even if directory sync later fails or
          // another file has already replaced the one we published.
          seen = nextStamp
          if (bootstrap) bootstrapGeneration = generation
        } finally {
          publishing = undefined
        }
        if (!stagingSolver) savedRecovery = recovery
        if (flush) {
          pendingDurability = undefined
          unconfirmedState = snapshot.bytes
        }
        if (!strict) afterPublish?.(lockEpoch === epoch)
        if (flush) {
          await syncDirectory(dirname(statePath))
          unconfirmedState = undefined
          ensureLock()
        }
        if (strict) {
          ensureKey()
          if (activating && !activationAllowed()) throw activationError()
          committedActivations = [...data[STATE_ACTIVATIONS]]
          state.version = snapshot.format
          state[STATE_ACTIVATIONS] = [...committedActivations]
          if (activating) activationEpoch++
          if (requested.length) state.revision = state.autoStamp = data.revision
          confirmed = true
          afterPublish?.(true)
        }
        if (stagingSolver) savedRecovery = recovery
        if (Number.isSafeInteger(data.revision)) lastWrittenRevision = Math.max(lastWrittenRevision, data.revision)
        snapshot.commit()
        committedPins = savedPins
        afterWrite?.(data)
        // The file now holds this team, a fresh one after a corrupt file included.
        if (stuck === undefined) teamRead = true
        rt.capabilitiesStateSaved?.()
        for (const listener of savedListeners) {
          try { listener() } catch (error) { warn('omni-ui: saved listener failed: %s', error) }
        }
        return true
      } catch (error) {
        if (renamed && ((strict && !confirmed) || (fenceUnconfirmed && unconfirmedState !== undefined))) {
          if (restoreSolverStage) {
            try {
              await restoreSolverStage()
            } catch (restoreError) {
              fenceActivation()
              warn('ds-bot: restoring the Solver stage preimage failed: %s', restoreError)
            }
          } else {
            fenceActivation()
            // The renamed roster may still reference the copy's Session.
            try { afterPublish?.(false) } catch (notifyError) {
              warn('ds-bot: notifying an unconfirmed copy publication failed: %s', notifyError)
            }
          }
        }
        await unlink(temp).catch(() => {})
        throw error
      }
    })
    writing = run.then(() => {}, () => {})
    return run.then(saved => {
      if (saved && requested.length === 0) scheduleCredentialRetry()
      return saved
    }, error => {
      warn('omni-ui: state write failed: %s', error)
      throw error
    })
  }

  ctx.effect(() => () => {
    stopped = true
    return Promise.allSettled([writing, ...[...lockWaits].map(pending => pending())]).finally(() => lock.release())
  }, 'omni-ui: state lock')

  const botOf = id => (id === undefined ? undefined : own(state.bots, id))
  // A group's own Session moves on to a fresh part when the group's folder no longer
  // matches the one it was made in (parts.js), like a Bot's own chat: `room.id` stays
  // the first Session's id and `room.sessionId` the current one, so the group keeps
  // one identity while its Session moves. `roomOwners` maps the current Session.
  const roomOf = id => (id === undefined ? undefined : own(state.rooms, id) ?? own(state.rooms, roomOwners.get(id)))
  const isMain = id => !chiefNeedsRecovery(state) && id !== undefined && state.mainBotIds.includes(id)
  rt.chiefOf = () => chiefOf(state)
  rt.isChief = id => id != null && rt.chiefOf() === id
  rt.chiefRecovery = () => chiefNeedsRecovery(state)
  rt.canCommitFirstChief = () => !legacyWritePending && teamPresentAtLoad === false && seen === ''
    && allowedActivations?.includes(POSITIONS_ACTIVATION) && rt.positionOmniLink?.() === false
    && activationAllowed()
  rt.commitFirstChief = (id, afterPublish) => rt.commitStateActivation([POSITIONS_ACTIVATION], team => {
    if (!rt.canCommitFirstChief() || Object.keys(team.bots).length !== 1 || !eligibleChief(team, id)) throw refusal(changedTeam)
    Object.assign(team, {
      positions: 1, chiefId: id, mainBotIds: [id], teams: {}, legacyTaskStart: [], migrationNotices: [],
      positionsFrom: { mainBotIds: [], kinds: {}, omni: { linked: false, operators: [] } },
    })
  }, { afterPublish, afterWrite: data => {
    for (const key of ['positions', 'chiefId', 'mainBotIds', 'teams', 'positionsFrom', 'legacyTaskStart', 'migrationNotices']) state[key] = data[key]
  } })
  rt.stagePositions = stagePositions
  rt.stageChiefAuthority = stageChiefAuthority
  rt.dismissMigrationNotice = dismissMigrationNotice
  rt.chiefAuthorityNoticePending = team => buildChiefAuthorityNotice(team) !== undefined
  rt.recoverChief = (id, beforeCommit) => writeSnapshot(preimage => {
    beforeCommit?.()
    if (!chiefNeedsRecovery(state) || !eligibleChief(state, id)) throw refusal(changedTeam)
    const copy = credentials.clone(state)
    copy.chiefId = id
    copy.mainBotIds = chiefFirst(id, copy.mainBotIds)
    copy.revision = copy.autoStamp = Math.max(state.revision, preimage.revision) + 1
    return copy
  }, {
    required: true, durable: true, admitted: rt.teamGeneration(),
    requested: [POSITIONS_ACTIVATION],
    backup: `positions-${pluginVersion}`, positionsPreimage: true, beforeCommit,
    beforePositionsBackup: () => { beforeCommit?.(); if (!chiefNeedsRecovery(state) || !eligibleChief(state, id)) throw refusal(changedTeam); return true },
    afterWrite: data => {
      state.chiefId = data.chiefId
      state.mainBotIds = data.mainBotIds
      rt.accessChanged?.()
    },
  })
  rt.legacyTaskAuthority = id => {
    if (state.positions !== 1 || chiefNeedsRecovery(state) || !state.legacyTaskStart.includes(id)
      || !eligibleChief(state, id) || botOf(id).denyTools?.includes('start_task')) return false
    const { source, mainBotIds, kinds } = state.positionsFrom
    if (!source || typeof source.file !== 'string' || basename(source.file) !== source.file
      || !source.file.startsWith(`${basename(statePath)}.pre-positions-`)) return false
    try {
      const bytes = regularBytes(join(dirname(statePath), source.file))
      if (createHash('sha256').update(bytes).digest('hex') !== source.sha256) return false
      const raw = JSON.parse(bytes)
      const original = (raw.mainBotIds ?? []).filter(member => own(raw.bots, member))
      return original.length === mainBotIds.length && original.every((member, i) => member === mainBotIds[i])
        && (original.includes(id)
          ? state.mainBotIds.includes(id)
          : kinds[id] === 'omni' && own(raw.bots, id)?.kind === 'omni' && botOf(id).kind === 'omni')
    } catch {
      return false
    }
  }

  // Group Sessions. A member speaks in each group from a hidden Session of its own,
  // `room.sessions[botId]`, that renders the same system prompt and tools as its own
  // chat: the provider's prefix cache is shared, and a group turn never re-reads the
  // member's private context. Created on the member's first turn in the group.
  //
  // Segments. A long conversation moves to a fresh Session at a context line (see
  // parts.js), and a group's own Session to a fresh part when the group's folder
  // changes. A Bot's id is the Session id of its first own-chat segment and never
  // changes; `bot.sessionId` is the current one, and `room.sessionId` the group's.
  // Earlier segments, of the own chat (`bot.segments`), of each group Session
  // (`room.segments[botId]`) and of the group's own Session (`room.parts`), are
  // archived and stay readable.
  /** @type {Map<string, string>} */
  const chatOwners = new Map()
  /** @type {Map<string, {botId:string, roomId:string}>} */
  const groupOwners = new Map()
  // Single-run task Sessions a subscription started for a Bot (subscriptions.js).
  const taskOwners = new Map()
  /** @type {Map<string, string>} */
  const roomOwners = new Map()
  /** @type {Map<string, {botId?:string, roomId?:string}>} */
  const pastOwners = new Map()
  /** @type {Map<string, string>} */
  const cacheAffinityRoots = new Map()
  const sessionIdOf = value => (typeof value === 'string' && value !== '' ? value : undefined)
  const cacheAffinityOf = (id) => {
    const sid = sessionIdOf(id)
    if (sid === undefined) return undefined
    return cacheAffinityRoots.get(sid)
  }
  const setCacheAffinity = (id, rootId) => {
    const sid = sessionIdOf(id)
    if (sid === undefined) return
    const resolved = cacheAffinityOf(rootId) ?? sessionIdOf(rootId)
    if (resolved === undefined || resolved === sid) cacheAffinityRoots.delete(sid)
    else cacheAffinityRoots.set(sid, resolved)
  }
  const forgetCacheAffinity = (id) => {
    const sid = sessionIdOf(id)
    if (sid !== undefined) cacheAffinityRoots.delete(sid)
  }
  const chatOf = botId => botOf(botId)?.sessionId ?? botId
  const sessionOfRoom = room => (room === undefined ? undefined : room.sessionId ?? room.id)
  // DSH turns away every step of an archived Session and every task aimed at it, so a
  // Session the team speaks from now leaves the archive: an earlier open of an old part
  // could leave one there, and DSH's own Session list can archive one. Earlier parts
  // stay archived.
  let restoring
  const restoreCurrent = () => {
    const registry = ctx.workspaceRegistry
    if (restoring !== undefined || readOnly() !== undefined || typeof registry?.unarchiveSession !== 'function') return
    const leave = enterOwnership()
    try {
      let archived
      try { archived = new Set(registry.archivedSessionIds ?? []) } catch { return }
      const held = [...chatOwners.keys(), ...groupOwners.keys(), ...roomOwners.keys()].filter(id => archived.has(id) && botOf(selfOf(id))?.shellHeld === undefined)
      if (held.length === 0) return
      restoring = (async () => {
        for (const sessionId of held) {
          await registry.unarchiveSession(sessionId)
            .then(() => warn('omni-ui: current Session %s was archived in DSH; taken back out', sessionId))
            .catch(error => warn('omni-ui: current Session %s is archived in DSH and could not be taken out: %s', sessionId, error))
        }
      })().finally(() => { restoring = undefined; leave() })
    } finally {
      if (restoring === undefined) leave()
    }
  }
  const indexSessions = () => {
    chatOwners.clear()
    groupOwners.clear()
    roomOwners.clear()
    pastOwners.clear()
    taskOwners.clear()
    cacheAffinityRoots.clear()
    for (const run of state.subscriptionRuns ?? []) if (run.sessionId && run.botId && run.task) taskOwners.set(run.sessionId, { botId: run.botId, ...(run.shellOffCli === true ? { shellOffCli: true } : {}) })
    for (const bot of Object.values(state.bots)) {
      for (const segment of bot.segments ?? []) pastOwners.set(segment.sessionId, { botId: bot.id, ...(segment.shellOffCli === true ? { shellOffCli: true } : {}) })
      chatOwners.set(chatOf(bot.id), bot.id)
    }
    for (const room of Object.values(state.rooms)) {
      const sessionId = sessionOfRoom(room)
      if (sessionId !== undefined) roomOwners.set(sessionId, room.id)
      for (const segment of room.parts ?? []) pastOwners.set(segment.sessionId, { roomId: room.id })
      for (const [botId, segments] of Object.entries(room.segments ?? {})) {
        for (const segment of segments) pastOwners.set(segment.sessionId, { botId, roomId: room.id, ...(segment.shellOffCli === true ? { shellOffCli: true } : {}) })
      }
      for (const [botId, sessionId] of Object.entries(room.sessions ?? {})) groupOwners.set(sessionId, { botId, roomId: room.id })
    }
    // The agents module owns the DSH Agent session index, and tools.js re-syncs
    // the scoped tools with this ownership (drops Sessions that left, scopes
    // live Agents that joined); both install after this.
    rt.indexAgents?.()
    rt.roleRuntime?.reconcile?.()
    rt.syncScopedTools?.()
    restoreCurrent()
  }
  // The Bot a Session speaks for: its own chat, one of its group Sessions, or an
  // earlier segment of either.
  const selfOf = id => chatOwners.get(id) ?? groupOwners.get(id)?.botId ?? taskOwners.get(id)?.botId ?? pastOwners.get(id)?.botId
  // A Session where the Bot speaks now, as opposed to an archived segment.
  const isBotSession = id => chatOwners.has(id) || groupOwners.has(id) || taskOwners.has(id)
  const assertShellChoice = (sessionId, botId) => {
    const task = own(state.tasks, sessionId)
    const owner = botOf(selfOf(sessionId) ?? task?.from)
    const target = botOf(botId)
    const held = owner?.shellHeld !== undefined ? owner : target?.shellHeld !== undefined ? target : undefined
    if (held !== undefined) throw Object.assign(new Error(shellHoldText(held)), { code: 'bot/shell' })
    if (owner?.shell === false && (pastOwners.get(sessionId)?.shellOffCli === true || task?.shellOffCli === true
      || taskOwners.get(sessionId)?.shellOffCli === true)) {
      throw Object.assign(new Error('This earlier Session was set aside when the Bot moved off its coding CLI.'), { code: 'bot/shell' })
    }
  }
  const groupSessionsOf = botId => Object.values(state.rooms).map(room => room.sessions?.[botId]).filter(Boolean)
  // Ownership changes are counted from their first read until the last write.
  let ownershipRuns = 0
  const enterOwnership = () => {
    ownershipRuns += 1
    let left = false
    return () => { if (!left) { left = true; ownershipRuns -= 1 } }
  }
  const plain = value => {
    if (value === null || typeof value !== 'object') return false
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
  }
  // Scan raw ownership: the indexes may still describe the team before the drop.
  // Per-Session records such as questions and views describe a Session without owning it.
  const sessionNamed = (sessionId, room, botId) => {
    const optionalId = value => value !== undefined && (typeof value !== 'string' || value === sessionId)
    const listNames = (list, item) => {
      if (list === undefined) return false
      if (!Array.isArray(list)) return true
      for (let i = 0; i < list.length; i += 1) {
        if (!Object.hasOwn(list, i) || item(list[i])) return true
      }
      return false
    }
    const idNames = id => typeof id !== 'string' || id === sessionId
    const parts = list => listNames(list, part => !plain(part) || idNames(part.sessionId))
    const table = (value, item) => value !== undefined && (!plain(value) || Object.entries(value).some(([key, entry]) => key === sessionId || item(entry, key)))
    if (!plain(state.bots) || !plain(state.rooms)) return true
    if (table(state.bots, (bot, key) => !plain(bot) || bot.id !== key || optionalId(bot.sessionId) || parts(bot.segments))) return true
    if (table(state.rooms, (other, key) => !plain(other) || other.id !== key || optionalId(other.sessionId) || parts(other.parts)
      || table(other.sessions, entry => typeof entry !== 'string' || entry === sessionId) || table(other.segments, entry => parts(entry ?? null)))) return true
    if (table(state.switching, owner => !plain(owner) || (owner.botId === undefined && owner.roomId === undefined)
      || (owner.botId !== undefined && typeof owner.botId !== 'string') || (owner.roomId !== undefined && typeof owner.roomId !== 'string')
      || (owner.botId === botId && owner.roomId === room.id))) return true
    if (table(state.tasks, task => !plain(task)) || taskOwners.has(sessionId)) return true
    if (listNames(state.subscriptionRuns, run => !plain(run) || optionalId(run.sessionId))) return true
    return table(state.agents, agent => !plain(agent) || listNames(agent.sessions, idNames))
  }
  const seatAuthority = room => ownershipRuns === 0 && teamCurrent() && own(state.rooms, room.id) === room
    && rt.holdsLock() === true && readOnly() === undefined
  const seatEnded = (room, botId, options, sessionId) => {
    if (!seatAuthority(room) || sessionNamed(sessionId, room, botId)) return undefined
    const explicit = options !== undefined && Object.hasOwn(options, 'bot')
    const member = explicit ? options.bot : botOf(botId)
    if (member === undefined) return undefined
    // Hooks can change the team synchronously, so validate ownership and authority again.
    return () => {
      const returns = rt.returnsTo?.(sessionId)
      if (returns !== undefined && returns !== false) return undefined
      const hooks = rt.extended?.sessionOwnerRead
      if (hooks !== undefined && (typeof hooks !== 'function' || hooks(sessionId) !== 'free')) return undefined
      if ((!explicit && botOf(botId) !== member) || sessionNamed(sessionId, room, botId) || !seatAuthority(room)) return undefined
      return (owner, entry) => owner?.kind === 'group' && owner.room === room && owner.bot === member
        && (entry.ownerSessionId ?? entry.sessionId) === sessionId ? 'group' : undefined
    }
  }
  const dismissSeatCards = (sessionId) => {
    const question = own(state.questions, sessionId)
    if (question !== undefined) {
      closeCard(sessionId, question, 'dismissed')
      delete state.questions[sessionId]
    }
    const view = own(state.views, sessionId)
    if (view !== undefined) {
      closeCard(sessionId, view, 'dismissed')
      delete state.views[sessionId]
    }
  }
  const dropGroupSession = (room, botId, options) => {
    if (room.memberDirs !== undefined) delete room.memberDirs[botId]
    const sessionId = room.sessions?.[botId]
    if (sessionId === undefined) return
    delete room.sessions[botId]
    const readLabels = rt.prepareGroupApprovalCancel?.(sessionId, () => seatEnded(room, botId, options, sessionId))
    for (const segment of room.segments?.[botId] ?? []) {
      dismissSeatCards(segment.sessionId)
      delete state.switching[segment.sessionId]
    }
    if (room.segments !== undefined) delete room.segments[botId]
    dismissSeatCards(sessionId)
    delete state.switching[sessionId]
    groupOwners.delete(sessionId)
    rt.cancelApprovals?.(sessionId, readLabels)
    // A plain archive refuses a running Session, which would go on working for a group
    // that no longer has it.
    void ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true }).catch(() => {})
    rt.endGrants?.(sessionId, 'group')
  }
  // A group Session DSH can no longer open is set aside; the member's earlier parts in
  // the group stay, and its next turn there starts a new Session.
  const retireGroupSession = (room, botId, options) => {
    const sessionId = room.sessions?.[botId]
    if (sessionId === undefined) return
    delete room.sessions[botId]
    const readLabels = rt.prepareGroupApprovalCancel?.(sessionId, () => seatEnded(room, botId, options, sessionId))
    dismissSeatCards(sessionId)
    groupOwners.delete(sessionId)
    rt.cancelApprovals?.(sessionId, readLabels)
    void ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true }).catch(() => {})
    rt.endGrants?.(sessionId, 'group')
  }
  const findBot = (ref) => {
    if (ref === undefined) return undefined
    const byId = own(state.bots, ref)
    if (byId) return byId
    const wanted = normalize(unquote(ref)).replace(/^@/, '')
    return Object.values(state.bots).find(bot => normalize(bot.name) === wanted)
  }
  // Every group chat whose id or name matches; callers refuse an ambiguous name.
  const findRooms = (ref) => {
    if (ref === undefined || ref === null) return []
    const byId = own(state.rooms, ref)
    if (byId) return [byId]
    const wanted = normalize(unquote(ref))
    return Object.values(state.rooms).filter(room => normalize(room.name) === wanted)
  }
  const isAdminOf = (room, id) => id !== undefined && room.admin === id

  // Whether the team in memory was read from its file, or is a new team no file held yet,
  // or was saved since: false before the first load, and after a file that could not be
  // read or was set aside as corrupt. It reads memory only.
  const teamLoaded = () => teamRead
  const teamCurrent = () => {
    if (activationFence || adopting !== undefined) return false
    const current = stamp()
    return current === seen || current === publishing
  }

  const overlayOptimisticBots = (bots, skipId) => {
    if (typeof rt.optimisticModelOf !== 'function') return bots
    let copy
    for (const [botId, bot] of Object.entries(bots)) {
      if (botId === skipId) continue
      const committed = rt.optimisticModelOf(botId, bot)
      if (committed === undefined) continue
      if (copy === undefined) copy = { ...bots }
      copy[botId] = committed
    }
    return copy ?? bots
  }
  const overlayOptimisticState = (data) => {
    const bots = overlayOptimisticBots(data.bots)
    return bots === data.bots ? data : { ...data, bots }
  }

  const savedListeners = new Set()
  const onSaved = (listener) => {
    savedListeners.add(listener)
    return () => savedListeners.delete(listener)
  }

  // A question or view card closed without an answer on the card (dismissed, or
  // answered by a message) stays in the chat, read-only: by the Session where it
  // was asked, its call id and how it closed. A card answered on the card shows
  // on its reply message.
  const closeCard = (sessionId, card, outcome) => {
    if (typeof card?.callId !== 'string') return
    const target = typeof card.callSessionId === 'string' ? card.callSessionId : sessionId
    state.closedCards[target] = { ...own(state.closedCards, target), [card.callId]: outcome }
  }

  Object.assign(rt, {
    state, load, save, refresh: async () => {
      await refresh()
      await retryLinkedPositions()
      const chiefNotice = stageChiefAuthority()
      if (chiefNotice) await chiefNotice
      await rt.retryStateActivations()
      if (rt.needsLegacyOmniReconcile?.()) await rt.reconcileLegacyOmniCoverage?.()
    }, readOnly,
    migrationNoticesView,
    dismissRemoteHermesNotice,
    teamLoaded: () => teamLoaded() && !chiefNeedsRecovery(state),
    connectorCredentialsUnavailable: credentials.hasUnavailable,
    retryConnectorCredentials: () => credentials.retry(state.connectors),
    // The first read distinguishes an absent roster from a saved empty team.
    teamHealth: () => !activationFence && teamPresentAtLoad !== null && teamRead && stuck === undefined && !aside
      ? { present: teamPresentAtLoad, revision: state.revision, bots: Object.keys(state.bots).length } : null,
    teamCurrent, own, onSaved, onLockGained, onAdopted, lockTerm: () => lockTerm, closeCard, assertShellChoice, refreshShellChoice,
    botOf, roomOf, isMain, chatOf, sessionOfRoom, selfOf, isBotSession,
    chatOwners, groupOwners, roomOwners, pastOwners, taskOwners, indexSessions,
    cacheAffinityOf, setCacheAffinity, forgetCacheAffinity,
    groupSessionsOf, dropGroupSession, retireGroupSession, findBot, findRooms, isAdminOf,
    enterOwnership, ownershipBusy: () => ownershipRuns,
  })
}

