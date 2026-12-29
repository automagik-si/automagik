import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { buildSessionHeader } from '@deepseek-ai/dsh-session'
import { Session, SessionStore } from '@deepseek-ai/dsh-session-store'

const root = new Context()
await root.plugin(MemorySessionDataService)
await root.plugin(SessionStore)
const memory = root.sessionData

// Detached logs use the same validation and event storage as a live Agent loop.
export function createSession(id, events = [], header = buildSessionHeader(id), inheritedEventCount) {
  const data = memory.replayDecodedLog({ header, events, inheritedEventCount, eventState: 'snapshot' })
  return Session.fromData(data, { mode: 'create' })
}
