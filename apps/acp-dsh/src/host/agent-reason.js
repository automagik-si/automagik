// The reason an agent gave with an error, made safe to show in a chat and to log.

// The longest agent reason DSH repeats; the rest is cut with an ellipsis.
export const REASON_MAX = 300

// Token or secret-like strings: API keys (Anthropic's and others' `sk-` keys), GitHub tokens,
// bearer credentials, and long base64 or hex runs.
const SECRETS = [
  ['sk', 'ant'].join('-') + '-[A-Za-z0-9_-]+',
  'sk-[A-Za-z0-9_-]{16,}',
  'gh[opsu]_[A-Za-z0-9]{16,}',
  'github_pat_[A-Za-z0-9_]{20,}',
  '[A-Za-z0-9+/_-]{40,}={0,2}',
  '[0-9a-fA-F]{32,}',
].map(source => new RegExp(`\\b${source}`, 'g'))
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const CONTROL = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+', 'g')

/**
 * An agent's own words, made safe to show and to log: control characters become spaces, runs of
 * space are one, token or secret-like strings are `[redacted]`, and at most `REASON_MAX`
 * characters are kept. Ordinary sentences and their punctuation (·, commas, apostrophes, times)
 * stay as they are.
 * @param {unknown} text
 * @returns {string | undefined} undefined when nothing is left
 */
export function cleanReason(text) {
  if (typeof text !== 'string') return undefined
  let clean = text.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()
  clean = clean.replace(BEARER, 'Bearer [redacted]')
  for (const secret of SECRETS) clean = clean.replace(secret, '[redacted]')
  if (clean === '') return undefined
  return clean.length > REASON_MAX ? `${clean.slice(0, REASON_MAX - 1).trimEnd()}…` : clean
}

const filled = text => typeof text === 'string' && text.trim() !== ''

/**
 * The reason an agent gave with a JSON-RPC error, cleaned (`cleanReason`). The ACP SDK answers a
 * handler's plain throw as -32603 "Internal error" and puts the thrown message in `data.details`,
 * or that message's own fields when it parses as JSON (an API error body: `error.message`);
 * agents also send `data.message`, `data.errorCode`, `data.errorKind`. The error's message counts
 * when it says more than "Internal error". Undefined when the agent gave no reason.
 * @param {unknown} error
 * @returns {string | undefined}
 */
export function reasonOf(error) {
  try {
    const data = error?.data
    const record = data !== null && typeof data === 'object' && !Array.isArray(data) ? data : undefined
    const nested = record?.error !== null && typeof record?.error === 'object' ? record.error : undefined
    const message = typeof error?.message === 'string' ? error.message.trim().replace(/^Internal error(?::\s*|$)/, '') : undefined
    const words = [
      typeof data === 'string' ? data : undefined,
      record?.details, record?.message, nested?.message,
      typeof record?.error === 'string' ? record.error : undefined,
      message,
    ].find(filled)
    if (words !== undefined) return cleanReason(words)
    return cleanReason([record?.errorCode, record?.errorKind, nested?.type].find(filled))
  } catch {
    return undefined
  }
}

/**
 * What to say for an agent's error: its message, with the reason the agent put in the error's
 * data instead of a bare "Internal error".
 * @param {unknown} error
 * @returns {string}
 */
export function saidOf(error) {
  const message = cleanReason(error?.message ?? String(error)) ?? 'no reason given'
  const reason = reasonOf(error)
  if (reason === undefined || message.includes(reason)) return message
  return /^Internal error\.?$/.test(message) ? reason : `${message} (${reason})`
}
