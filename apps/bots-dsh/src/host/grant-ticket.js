import { verifiedWindow } from './desktop-window.js'

const desks = new WeakMap()

// The first desk installed for a runtime is the only one allowed to issue its tickets.
export function bindTicketDesk(rt, desk) {
  if (desk !== undefined && !desks.has(rt)) desks.set(rt, desk)
  return desks.get(rt)
}

// The token plugin creates a separate owner Peer per browser login. API
// credentials get an owner Peer too, but have no login in the Device Hub.
export function browserLogin(connection, peer) {
  if (!peer || peer.signal?.aborted) return false
  if (peer === connection.browserPeer) return true
  if (peer.principal?.kind !== 'owner' || peer.interactions !== 'answer') return false
  const device = connection.ctx?.get?.('deviceHub')?.lookup(peer)
  return Number.isSafeInteger(device?.lastLoginAt)
}

export function createTicketDesk(connection) {
  const tickets = new WeakMap()
  const digest = () => /^[0-9a-f]{64}$/.test(process.env.AUTOMAGIK_WINDOW_DIGEST ?? '')
  const admission = () => typeof connection?.admit === 'function'
    && connection.browserPeer !== undefined

  function isPerson(request) {
    if (verifiedWindow(request)) return true
    if (!admission()) return false
    try {
      const admitted = connection.admit(request)
      return browserLogin(connection, admitted?.peer)
    } catch {
      return false
    }
  }

  function mint(request, decoded) {
    const { id, offer } = decoded ?? {}
    if (typeof id !== 'string' || typeof offer !== 'string' || !isPerson(request)) return
    const ticket = Object.freeze({})
    tickets.set(ticket, { id, offer })
    return ticket
  }

  function spend(ticket) {
    const held = tickets.get(ticket)
    tickets.delete(ticket)
    return held
  }

  return {
    mint,
    desk: Object.freeze({
      spend, voidTicket: ticket => tickets.delete(ticket),
      available: () => digest() || admission(),
    }),
  }
}
