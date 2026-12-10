import { chiefFirst, eligibleChief } from '../shared/positions.js'
import { filesDenyMirror, filesMirrorState } from '../shared/computer-settings.js'

export const LEGACY_OMNI_DENIALS = [
  'bash', 'subagent', 'subagent_fork', 'workflow', 'job_kill', 'job_list',
  'job_output', 'todo_write', 'working_directory',
]

export function coverLegacyOmni(bot, denyLimit) {
  const before = new Set(bot.denyTools ?? [])
  const added = LEGACY_OMNI_DENIALS.filter(name => !before.has(name))
  const mirror = filesDenyMirror(bot, false, undefined, denyLimit - added.length)
  const covered = filesDenyMirror({}, false, [...mirror.denyTools.filter(name =>
    !mirror.filesMirror.added.includes(name)), ...added], denyLimit)
  return { ...bot, ...covered, legacyOmniDenials: added }
}

// The chief (any Main Bot) and a Bot with the Orchestrator role keep full access while
// Omni is linked: they are never legacy Omni operators (RFC 0050, "Saved Omni linkage").
// Only kind omni Bots keep the legacy strip until a certified provider takes over.
export const holdsOrchestratorRole = bot => Array.isArray(bot?.roles) && bot.roles.some(pin => pin?.id === 'orchestrator')
export const fullAccessSeat = (state, id) => state.mainBotIds?.includes(id) === true
  || holdsOrchestratorRole(state.bots?.[id])

export const hasLegacyOmniCoverage = bot => filesMirrorState(bot) === 'off'
  && LEGACY_OMNI_DENIALS.every(name => bot.denyTools?.includes(name))

// Plan from the accepted source. The store supplies the exact backup receipt
// and publishes the proposal only after the activation write is confirmed.
export function migratePositions(state, { linked, provider, source, denyLimit }) {
  if (state.positions === 1) return { status: 'committed' }
  const members = state.mainBotIds.filter(id => Object.hasOwn(state.bots, id))
  const chiefId = members.find(id => eligibleChief(state, id))
  if (chiefId === undefined) return { status: 'no-eligible-chief' }
  if (linked === undefined || (linked && !provider)) return { status: 'unknown-omni-linkage' }
  const kinds = Object.fromEntries(Object.entries(state.bots).map(([id, bot]) => [id, bot.kind ?? null]))
  const eligible = Object.keys(kinds).filter(id => members.includes(id) || kinds[id] === 'omni')
  const operators = linked ? eligible.filter(id => kinds[id] === 'omni' && !fullAccessSeat(state, id)) : []
  const legacyTaskStart = eligible.filter(id => !linked && eligibleChief(state, id) && !state.bots[id].denyTools?.includes('start_task'))
  const bots = { ...state.bots }
  for (const id of operators) bots[id] = coverLegacyOmni(bots[id], denyLimit)
  return {
    status: 'ready',
    patch: {
      positions: 1, chiefId, mainBotIds: chiefFirst(chiefId, members), teams: {}, bots,
      positionsFrom: { mainBotIds: members, kinds, source, omni: { linked, provider, operators } },
      legacyTaskStart,
    },
  }
}

// What the legacy strip left on a full-access seat, and the Bot without it. Only the names
// the strip recorded as its own come off: `legacyOmniDenials`, and the Files mirror's
// `added` while its digest still matches the list. A stale mirror (the owner edited the
// list since) keeps every file denial and its mirror for the owner to review. An
// owner-written denial always stays.
export const carriesLegacyOmniStrip = (state, id) => {
  const bot = state.bots?.[id]
  return bot !== undefined && (Object.hasOwn(bot, 'legacyOmniDenials') || bot.legacyOmniCovered === true
    || state.positionsFrom?.omni?.operators?.includes(id) === true)
}

export function releaseLegacyOmni(bot) {
  const mirror = filesMirrorState(bot)
  const recorded = Array.isArray(bot.legacyOmniDenials) ? bot.legacyOmniDenials : []
  const strip = new Set([...recorded, ...(mirror === 'off' ? bot.filesMirror.added : [])])
  const next = { ...bot }
  const denyTools = (Array.isArray(bot.denyTools) ? bot.denyTools : []).filter(name => !strip.has(name))
  if (denyTools.length > 0) next.denyTools = denyTools
  else delete next.denyTools
  if (mirror === 'off') delete next.filesMirror
  delete next.legacyOmniDenials
  delete next.legacyOmniCovered
  next.permissionRev = (Number.isInteger(bot.permissionRev) ? bot.permissionRev : 0) + 1
  return { bot: next, staleFiles: mirror === 'stale' && bot.filesMirror !== undefined }
}
