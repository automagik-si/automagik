const credentialCodes = new Set(['auth', 'no-project'])
const workerCodes = new Set([...credentialCodes, 'rate', 'revoked', 'unavailable', 'locked'])

export const credentialRefused = code => credentialCodes.has(code)
export const workerFailure = code => failure(workerCodes.has(code) ? code : 'unavailable')

export function failure(code) {
  return { ok: false, code }
}
