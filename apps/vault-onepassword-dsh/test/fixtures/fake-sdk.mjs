export const canary = ['1password', 'private', 'diagnostic'].join('-')
export const vaultId = 'a'.repeat(26)
export const itemId = 'b'.repeat(26)
export const reference = `op://${vaultId}/${itemId}/password`

export class AuthExpiredError extends Error {}
export class RateLimitExceededError extends Error {}

function act(mode) {
  switch (mode) {
    case 'noise':
      console.log(canary)
      console.warn(canary)
      console.error(canary)
      throw new Error(canary)
    case 'stream-noise':
      process.emitWarning(canary)
      // Wait for both writes so worker termination cannot race their delivery.
      return Promise.all([process.stdout, process.stderr].map(stream =>
        new Promise(resolve => stream.write(canary, resolve)),
      )).then(() => { throw new Error(canary) })
    case 'crash':
      // Exercise the parent's error event as well as the worker's guarded exit paths.
      process.removeAllListeners('uncaughtException')
      setImmediate(() => { throw new Error(canary) })
      break
    case 'reject':
      setImmediate(() => { void Promise.reject(new Error(canary)) })
      break
    case 'exit':
      process.exit(71)
      break
    case 'expired':
      throw new AuthExpiredError(canary)
    case 'rate':
      throw new RateLimitExceededError(canary)
    case 'invalid':
      throw new Error('invalid service account token, please make sure you provide a valid service account token as parameter')
    case 'bad-token':
      throw new Error('bad service account token, please rotate it')
    case 'unauthenticated':
      throw new Error('you are not authenticated')
    case 'near-match':
      throw new Error('you are not authenticated: ' + canary)
    case 'hang':
      break
    default:
      return undefined
  }
  return new Promise(() => {})
}

export async function createClient({ auth }) {
  const [, , phase, mode] = auth.split('_')
  if (phase === 'open') await act(mode)
  let lists = 0
  return {
    vaults: {
      async list() {
        lists++
        return mode === 'empty' || (mode === 'hidden-vault' && lists > 1)
          ? []
          : [{ id: vaultId, title: 'Shared project', description: canary }]
      },
    },
    items: {
      async list(id) {
        return [{ id: itemId, vaultId: id, title: 'Service login', category: 'Login', state: 'active', tags: [canary] }]
      },
      put() { throw new Error(canary) },
    },
    secrets: {
      async resolveAll([ref]) {
        if (phase === 'resolve') await act(mode)
        const content = { vaultId, itemId: mode === 'wrong-id' ? 'c'.repeat(26) : itemId, secret: 'example-value' }
        const errorType = {
          'missing-field': 'fieldNotFound', 'missing-item': 'itemNotFound',
          'hidden-vault': 'itemNotFound', 'missing-vault': 'vaultNotFound',
        }[mode]
        const result = errorType ? { error: { type: errorType, message: canary } } : { content }
        return { individualResponses: { [ref]: result } }
      },
    },
  }
}
