import { isAgentLoopRequest, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { attachedTextProjector, hasTypedFiles, skipsAttachedText } from './attached-text-projector.js'
import { freezeLoopRequest } from './freeze-loop-request.js'

export function install(rt) {
  const { ctx } = rt
  const done = new WeakSet()
  // ACP calls at dispatch, after the effective model and tools have been established.
  rt.inlineAttachedText = attachedTextProjector(rt)

  ctx.on('llm/stream', function attachedTextStream(options, next) {
    const { provider, sessionId, messages } = options
    if (skipsAttachedText(rt, options) || provider?.startsWith('acp-') || done.has(messages) ||
        !messages?.some(hasTypedFiles)) return next()
    return (async function* withAttachedText() {
      const agent = ctx.get?.('agents')?.get?.(sessionId)
      const fresh = await rt.inlineAttachedText(options, { agent, canRead: (ref, { bot }) => {
        if (Array.isArray(options.tools) && !options.tools.some(tool => tool.name === 'read')) return false
        const path = ctx.llm?.fileReadPath?.(ref)
        return rt.canReadAttachedPath?.(agent, bot, path, { toolSet: options.toolSet })
      } })
      if (fresh === messages) return yield* next()
      done.add(fresh)
      rt.carryUsageTag?.(messages, fresh)
      const request = { ...options, messages: fresh }
      if (isAgentLoopRequest(options)) markAgentLoopRequest(freezeLoopRequest(request))
      yield* ctx.llm.stream(request)
    })()
  })
}
