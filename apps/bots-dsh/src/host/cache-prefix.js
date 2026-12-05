// Compactions and handoffs marked with this marker keep the session's KV-cache
// prefix valid: the summarization request runs on the exact conversation prefix.
const PREFIX_REUSABLE_COMPACTIONS = new WeakSet()

export function markPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') {
    PREFIX_REUSABLE_COMPACTIONS.add(options)
  }
  return options
}

export function unmarkPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') {
    PREFIX_REUSABLE_COMPACTIONS.delete(options)
  }
  return options
}

export function isPrefixReusableCompaction(options) {
  return options !== null && typeof options === 'object' && PREFIX_REUSABLE_COMPACTIONS.has(options)
}

export function carryPrefixReusableCompaction(from, to) {
  if (isPrefixReusableCompaction(from) && to !== null && typeof to === 'object') {
    PREFIX_REUSABLE_COMPACTIONS.add(to)
  }
  return to
}
