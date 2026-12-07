import Schema from '@deepseek-ai/schemastery'
import { createHash, randomUUID } from 'node:crypto'
import { sweepBitwardenScratch } from './src/scratch.js'
import { ensureManagedCli } from './src/clis/ensure.js'
import { checkSetToken, decodeLegacyToken } from './src/secrets-manager-token.js'
import { createKeychain, createStoreKeys, keychainIdentity } from './src/keychain/index.js'

const secretsManager = 'bitwarden-secrets'
const tokenProvider = (id, adapter) => adapter?.token === true || id === secretsManager
const checkTokenOf = (id, adapter) => typeof adapter?.checkToken === 'function' ? adapter.checkToken
  : id === secretsManager ? checkSetToken : undefined
const bitwardenSelection = Object.freeze({ provider: 'bitwarden', generation: 0 })

export const name = 'vault-dsh'
export const Config = Schema.object({
  idleLockMinutes: Schema.number().min(1).max(480).default(5)
    .description('Minutes after unlocking or reading a field before the vault locks.'),
})

export function apply(ctx, config = {}, { keychain = createKeychain(), ensure = ensureManagedCli } = {}) {
  const storeKeys = createStoreKeys(keychain)
  const legacyIdentity = keychainIdentity(ctx)
  const adapters = new Map()
  const registrations = new Map()
  const lockRevisions = new Map()
  let bitwardenStorage
  void sweepBitwardenScratch().catch(() => {})
  let selection
  let generation = 0
  let retiring
  let disposed = false
  const refused = () => ({ ok: false, code: 'refused' })
  const lockRevisionOf = provider => lockRevisions.get(provider) ?? 0
  const bumpLockRevision = provider => lockRevisions.set(provider, lockRevisionOf(provider) + 1)
  async function enter(provider, options, operation) {
    const adapter = adapters.get(provider)
    if (adapter === undefined || disposed) return refused()
    options.admit?.()
    if (options.signal?.aborted) return { ok: false, code: 'locked' }
    if (tokenProvider(provider, adapter)) {
      const code = adapter.availability?.()
      if (code !== undefined) return { ok: false, code }
    }
    const lockRevision = lockRevisionOf(provider)
    const switching = provider !== selection?.provider
    const current = switching || retiring !== undefined ? ++generation : generation
    if (switching) {
      const previous = adapters.get(selection?.provider)
      if (previous && !(previous.managed && adapter.managed)) {
        retiring ??= previous.retire().catch(() => false).finally(() => { retiring = undefined })
      }
    }
    const retired = await retiring
    if (disposed || current !== generation || options.signal?.aborted
      || lockRevision !== lockRevisionOf(provider)) return { ok: false, code: 'locked' }
    options.admit?.()
    if (switching) {
      if (retired === false) return { ok: false, code: 'unavailable' }
      selection = Object.freeze({ provider, generation: current })
    }
    if (adapters.get(provider) !== adapter || typeof adapter[operation] !== 'function') return refused()
    registrations.get(provider).generation++
    return adapter[operation](options)
  }
  const service = {
    version: 1,
    status({ provider = 'bitwarden' } = {}) {
      const adapter = adapters.get(provider)
      if (adapter === undefined) throw new Error('The vault did not answer.')
      return adapter.status()
    },
    unlock({ provider = 'bitwarden', ...options } = {}) {
      return enter(provider, options, 'unlock')
    },
    async lock({ provider } = {}) {
      if (tokenProvider(provider, adapters.get(provider))) bumpLockRevision(provider)
      else generation++
      if (provider !== undefined && !adapters.has(provider)) return false
      const ids = provider === undefined ? [...adapters.keys()] : [provider]
      for (const id of ids) registrations.get(id).generation++
      const targets = ids.map(id => adapters.get(id))
      const results = await Promise.allSettled(targets.map(adapter => adapter.retire()))
      return results.every(result => result.status === 'fulfilled' && result.value === true)
    },
    read(ref, options) {
      return adapters.get(ref?.provider)?.read(ref, options) ?? refused()
    },
    listItems({ provider = 'bitwarden', ...options } = {}) {
      return adapters.get(provider)?.listItems(options) ?? refused()
    },
    async prepareQuit() {
      disposed = true
      const results = await Promise.all([...adapters.values()].map(adapter => adapter.prepareQuit()))
      const unconfirmed = results.reduce((count, result) => count + (result.unconfirmed ?? 0), 0)
      return { ok: results.every(result => result.ok), ...(unconfirmed ? { unconfirmed } : {}) }
    },
  }
  // Capability metadata is discovered directly. Keep the enumerable v1 method surface.
  Object.defineProperty(service, 'providers', { get: () => Object.freeze([...adapters.keys()]) })
  Object.defineProperty(service, 'register', { value: (provider, adapter) => {
    if (disposed || typeof provider !== 'string' || adapters.has(provider)) throw new Error('The provider is already registered.')
    const current = { id: randomUUID(), generation: 0 }
    adapters.set(provider, adapter)
    registrations.set(provider, current)
    bitwardenStorage?.providersChanged?.()
    return () => {
      if (registrations.get(provider) !== current) return
      adapters.delete(provider)
      registrations.delete(provider)
      lockRevisions.delete(provider)
      bitwardenStorage?.providersChanged?.()
      if (selection?.provider === provider) {
        selection = undefined
        generation++
      }
      return adapter.prepareQuit?.() ?? adapter.retire()
    }
  } })
  // Linux secret-tool exits 1 with no output both for a missing item and for one it could not read.
  // Only the keychain's presence check can confirm that the item is absent.
  const legacyLookup = async (item, signal) => {
    const saved = await keychain.lookup(item, signal)
    if (saved.ok) return saved
    const existing = await keychain.present?.(item, signal)
    return !signal?.aborted && existing?.ok === true && !existing.present ? { ok: true } : saved
  }
  Object.defineProperties(service, {
    config: { value: config },
    bindBitwardenStorage: { value: storage => {
      bitwardenStorage = storage
      return () => { if (bitwardenStorage === storage) bitwardenStorage = undefined }
    } },
    bitwardenStorage: { get: () => bitwardenStorage },
    legacyToken: { value: async ({ connection, signal }) => {
      if (disposed) return { ok: false, code: 'keychain' }
      if (legacyIdentity === undefined || !keychain.available) return { ok: false, code: 'no-keychain' }
      const saved = await legacyLookup(legacyIdentity.item(connection), signal)
      if (!saved.ok || saved.blob === undefined) return saved
      const credential = decodeLegacyToken(saved.blob)
      if (credential === undefined) return { ok: false, code: 'keychain' }
      return { ok: true, credential, expect: createHash('sha256').update(saved.blob).digest('hex') }
    } },
    retireLegacyToken: { value: async ({ connection, expect, signal }) => {
      if (disposed) return { ok: false, code: 'keychain' }
      if (legacyIdentity === undefined || !keychain.available) return { ok: false, code: 'no-keychain' }
      const item = legacyIdentity.item(connection)
      const saved = await legacyLookup(item, signal)
      if (!saved.ok || saved.blob === undefined) return saved
      const current = createHash('sha256').update(saved.blob).digest('hex')
      if (expect !== current) return { ok: true, changed: true }
      return keychain.clear(item, signal)
    } },
    connectionOf: { value: provider => {
      const identity = adapters.get(provider)?.identity
      const registration = registrations.get(provider)
      return typeof identity === 'string' && registration
        ? { identity, registration: registration.id, generation: registration.generation } : undefined
    } },
    login: { value: ({ provider, ...options }) => enter(provider, options, 'login') },
    signout: { value: ({ provider, ...options }) => enter(provider, options, 'signout') },
    activate: { value: ({ provider, ...options }) => enter(provider, options, 'activate') },
    freshProviderRead: { value: provider => {
      const adapter = adapters.get(provider)
      return adapter && (provider === 'bitwarden' || provider === secretsManager || adapter.freshRead === 1) ? 1 : undefined
    } },
  })
  Object.defineProperty(service, 'checkSetToken', { value: checkSetToken })
  // The host's Bitwarden setup (RFC 0034 Q10 amendment) fetches the pinned bws through the same installer the
  // provider uses: the pins and the sha256 stay Vault's own, and an installed, verified copy is reused as it is.
  Object.defineProperty(service, 'ensureCli', { value: async ({ id, signal } = {}) => {
    if (disposed || id !== 'bws') return refused()
    try {
      const result = await ensure(id, { signal })
      return result?.ok === true ? { ok: true } : { ok: false, code: typeof result?.code === 'string' ? result.code : 'disk' }
    } catch { return { ok: false, code: 'disk' } }
  } })
  Object.defineProperty(service, 'checkToken', { value: ({ provider, ...options } = {}) => {
    const adapter = adapters.get(provider)
    return tokenProvider(provider, adapter) && (checkTokenOf(provider, adapter)?.call(adapter, options) ?? false)
  } })
  Object.defineProperties(service, {
    freshBitwardenRead: { value: 1 },
    storeKey: { value: options => disposed ? refused() : storeKeys.storeKey(options) },
    dropStoreKey: { value: options => disposed ? refused() : storeKeys.dropStoreKey(options) },
    activationId: { value: ({ provider } = {}) => {
      const adapter = adapters.get(provider)
      return tokenProvider(provider, adapter) ? adapter?.activationId : undefined
    } },
    credentialRefusal: { value: ({ provider } = {}) => {
      const adapter = adapters.get(provider)
      return tokenProvider(provider, adapter) ? adapter?.refused : undefined
    } },
    checkAvailability: { value: ({ provider } = {}) => {
      const adapter = adapters.get(provider)
      return tokenProvider(provider, adapter) ? adapter?.availability?.() : undefined
    } },
  })
  Object.defineProperty(service, 'setToken', { value: ({ provider, ...options } = {}) => {
    if (!service.checkToken({ provider, ...options })) return refused()
    return enter(provider, options, 'setToken')
  } })
  Object.defineProperty(service, 'clearToken', { value: ({ provider, connection } = {}) => {
    const adapter = adapters.get(provider)
    if (!tokenProvider(provider, adapter) || disposed) return refused()
    bumpLockRevision(provider)
    return adapter?.clearToken?.({ connection }) ?? refused()
  } })
  // Publish the selection only after the old adapter has been retired.
  Object.defineProperty(service, 'providerSelection', { get: () => selection ?? (adapters.has('bitwarden') ? bitwardenSelection : undefined) })
  Object.defineProperty(service, 'activeConnection', { value: () => {
    const provider = selection?.provider
    const connection = adapters.get(provider)?.connection
    return connection === undefined ? undefined : { provider, connection }
  } })
  ctx.provide('secretSources', service)
  ctx.effect(() => service.prepareQuit)
}
