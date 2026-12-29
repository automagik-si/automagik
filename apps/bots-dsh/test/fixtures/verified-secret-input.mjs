import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createSession } from '../session-fixture.mjs'

// A fake trusted ingress feeding the real Session log and the host's admission
// listener. Tests that exercise the browser peer use the pinned controller instead.
export function verifiedSecretInput(rt, agents = new Map()) {
  const ctx = rt.ctx
  const get = ctx.get.bind(ctx)
  ctx.get = name => name === 'agents' ? { get: id => agents.get(id) } : get(name)
  return async (id, text) => {
    let agent = agents.get(id)
    if (agent === undefined) {
      agent = { id, session: createSession(id) }
      agents.set(id, agent)
    }
    const { session } = agent
    const requestId = randomUUID()
    const content = [{ type: 'text', text }]
    await rt.humanSecretAdmission.dispatch({ id, requestId, content, current: () => agents.get(id) === agent }, () => {
      const message = createUserMessage({ content, source: { kind: 'user', rpcId: requestId } })
      const input = session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
      ctx.emit('agent/inbox/inserted', { agent, message: input.data.inserted[0] })
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
      session.append('user/message', message, { surfaceOp: 'append' })
    })
    return agent
  }
}
