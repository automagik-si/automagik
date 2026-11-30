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
  const operators = linked ? eligible : []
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
