export const CONSECUTIVE_RECOVERABLE_CODES = new Set([
  'INPUT_CONTENT_BLOCKED',
  'CONTENT_REFUSED',
  'CONTENT_POLICY',
  'OVERFLOW',
  'CONTEXT_OVERFLOW',
  'UNKNOWN',
])

export const CLEAN_PART_RECOVERY_CODES = new Set([
  'INPUT_CONTENT_BLOCKED',
  'CONTENT_REFUSED',
  'CONTENT_POLICY',
])

export function isConsecutiveRecoverableCode(code) {
  return typeof code === 'string' && CONSECUTIVE_RECOVERABLE_CODES.has(code)
}

export function isCleanPartRecoveryCode(code) {
  return typeof code === 'string' && CLEAN_PART_RECOVERY_CODES.has(code)
}
