export const POSITIONS_ACTIVATION = 'w1-positions-v1'

/** The most names one Bot may deny. */
export const DENY_MAX = 64

export function eligibleChief(state, id) {
  return typeof id === 'string' && Object.hasOwn(state.bots ?? {}, id)
    && Boolean(state.bots[id]) && !state.bots[id].private
}

export function chiefOf(state) {
  const id = state.chiefId
  return state.positions === 1 && eligibleChief(state, id) && state.mainBotIds?.[0] === id ? id : null
}

export function chiefNeedsRecovery(state) {
  if (state.positions !== 1) return false
  if (Object.keys(state.bots ?? {}).length === 0) {
    return state.chiefId !== null || state.mainBotIds?.length !== 0
  }
  return chiefOf(state) === null
}

export const isChief = (state, id) => chiefOf(state) !== null && chiefOf(state) === id

// W1 has no teams, rooms assigned to teams or team-based authority.
export const teamOfRoom = () => null
export const teamsOf = () => []
export const teamsLedBy = () => []
export const isLeaderOf = () => false
export const leadsMember = () => false

export const chiefFirst = (id, members) => [id, ...members.filter(member => member !== id)]
