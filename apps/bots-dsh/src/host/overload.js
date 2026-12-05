// Shared failure classification: provider overload, quota, and content moderation / clean-part recovery codes.

export const CONTENT_BLOCKED_CODES = new Set([
  'INPUT_CONTENT_BLOCKED',
  'CONTENT_REFUSED',
  'CONTENT_POLICY',
])

const DATA_INSPECTION_TEXT = /data_inspection_failed|input data may contain inappropriate content/i

export function isContentBlockedFailure(failure) {
  if (!failure || typeof failure !== 'object') return false
  if (CONTENT_BLOCKED_CODES.has(failure.code)) return true
  const status = failure.status
  const msg = String(failure.message ?? '')
  return (status === 400 || status === undefined) && DATA_INSPECTION_TEXT.test(msg)
}

export function normalizeFailureCode(failure) {
  if (!failure || typeof failure !== 'object') return 'UNKNOWN'
  if (CONTENT_BLOCKED_CODES.has(failure.code)) return failure.code
  const msg = String(failure.message ?? '')
  if ((failure.status === 400 || failure.status === undefined) && DATA_INSPECTION_TEXT.test(msg)) {
    return 'INPUT_CONTENT_BLOCKED'
  }
  return typeof failure.code === 'string' && failure.code !== '' ? failure.code : 'UNKNOWN'
}

export function isOverloadFailure(failure) {
  if (!failure || typeof failure !== 'object') return false
  if (failure.code === 'OVERLOADED' || failure.code === 'RATE_LIMIT') return true
  return failure.status === 429 || failure.status === 529
}
