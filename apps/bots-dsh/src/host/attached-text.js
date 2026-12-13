import { isAgentLoopRequest, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { attachedTextProjector, hasTypedFiles, skipsAttachedText } from './attached-text-projector.js'
import { freezeLoopRequest } from './freeze-loop-request.js'
import { carryPrefixReusableCompaction } from './cache-prefix.js'

const CROSSING_REDACTED = Symbol.for('automagik.acp-crossing-redactor')
const PROJECTED = Symbol('projected attachment text')

export function install(rt) {
  const { ctx } = rt
  // ACP calls at dispatch, after the effective model and tools have been established.
  rt.inlineAttachedText = attachedTextProjector(rt)

  ctx.on('llm/stream', function attachedTextStream(options, next) {
    const { provider, sessionId, messages } = options
    if (rt.isCacheAffinityRewritten?.(options) || !isAgentLoopRequest(options) || options[PROJECTED] ||
        skipsAttachedText(rt, options) || provider?.startsWith('acp-') ||
        !messages?.some(hasTypedFiles)) return next()
    return (async function* withAttachedText() {
      const agent = ctx.get?.('agents')?.get?.(sessionId)
      const fresh = await rt.inlineAttachedText(options, {
        agent, redact: options[CROSSING_REDACTED],
        canRead: (ref, { bot, signal }) => {
          if (Array.isArray(options.tools) && !options.tools.some(tool => tool.name === 'read')) return false
          const path = ctx.llm?.fileReadPath?.(ref)
          const mask = rt.connectorDiagnosticRedactor?.()
          if (mask && mask(path) !== path) return false
          return rt.canReadAttachedPath?.(agent, bot, path, { toolStep: options.toolStep, ref, signal })
        },
      })
      if (fresh === messages || ctx.get?.('agents')?.get?.(sessionId) !== agent) return yield* next()
      rt.carryUsageTag?.(messages, fresh)
      yield* ctx.llm.stream(markAgentLoopRequest(freezeLoopRequest(carryPrefixReusableCompaction(options, { ...options, messages: fresh, [PROJECTED]: true }))))
    })()
  })
}
