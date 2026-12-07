export const ACP_USAGE_LIMIT_CODES = Object.freeze({
  'acp-claude': 'ACP_CLAUDE_USAGE_LIMIT',
  'acp-codex': 'ACP_CODEX_USAGE_LIMIT',
})

// USAGE_LIMIT_ERROR_PREFIXES from @anthropic-ai/claude-agent-sdk as shipped with claude-agent-acp 0.109.0.
export const CLAUDE_USAGE_LIMIT_PREFIXES = Object.freeze([
  "You've hit your",
  "You've reached your",
  "You're out of usage credits",
  'Your org is out of usage · add funds to continue',
  'Your org is out of usage · contact your admin',
  "Your seat type doesn't include usage credits",
  "Your seat type doesn't include usage",
  'Your usage allocation has been disabled by your admin',
  "Your group's usage limit is set to $0",
  'Fable 5 requires usage credits',
  "You're out of extra usage",
  "Your seat type doesn't include extra usage",
])

// The text fallback: a prefix at the start, after one "Internal error: " wrapper, or after the
// Claude SDK's own `rate_limit: ` label.
const limitText = text => {
  const plain = text.replace(/^Internal error: /, '').trim().replace(/^rate_limit(?:_error)?: /, '')
  return CLAUDE_USAGE_LIMIT_PREFIXES.some(prefix => plain.startsWith(prefix))
}

export function usageLimitOf(provider, error) {
  try {
    // An option the agent refused for its quota, already read from its own error (acp.js
    // `optionRefusal`), which keeps no raw data of its own.
    if (Object.hasOwn(ACP_USAGE_LIMIT_CODES, provider) && error?.usageLimit === true) return true
    if (provider === 'acp-codex') {
      const info = error?.data?.codexErrorInfo
      if (info === 'usageLimitExceeded') return true
      if (info === null || typeof info !== 'object') return false
      const proto = Object.getPrototypeOf(info)
      return (proto === Object.prototype || proto === null) && Object.hasOwn(info, 'usageLimitExceeded')
    }
    if (provider !== 'acp-claude') return false
    const data = error?.data
    const kind = data?.errorKind
    if (typeof kind === 'string' && kind !== 'rate_limit') return false
    if (kind === 'rate_limit' && data.rateLimit?.status === 'rejected') return true
    const message = error?.message
    if (typeof message !== 'string') return false
    if (limitText(message)) return true
    // A bare "Internal error" whose reason the SDK put in the error's data (agent-reason.js
    // `reasonOf`): a handler's thrown message, or the fields of one that was JSON.
    if (message.trim() !== 'Internal error') return false
    return [data?.details, data?.message, data?.error?.message]
      .some(text => typeof text === 'string' && limitText(text.trim()))
  } catch {
    return false
  }
}
