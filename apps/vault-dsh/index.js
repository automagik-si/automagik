import Schema from '@deepseek-ai/schemastery'
import { createHash, randomUUID } from 'node:crypto'
import { sweepBitwardenScratch } from './src/scratch.js'
import { cloudProfile } from './src/hashicorp-vault/adapter.js'
import { endpointOf, provider as hashicorp, validMount, validToken } from './src/hashicorp-vault/parse.js'
import { provider as secretService } from './src/secret-service/parse.js'
import { cloudProfile as protonCloud } from './src/proton-pass/adapter.js'
import { protonPass, validConnection as validProtonConnection, validToken as validProtonToken } from './src/proton-pass/parse.js'
import { checkSetToken, decodeLegacyToken } from './src/secrets-manager-token.js'
import { createKeychain, createStoreKeys, keychainIdentity } from './src/keychain/index.js'
import { provider as macosKeychain } from './src/macos-keychain/parse.js'
import { provider as windowsCredential } from './src/windows-credential/parse.js'

const secretsManager = 'bitwarden-secrets'
const managed = new Set(['bitwarden', secretsManager])
const bitwardenSelection = Object.freeze({ provider: 'bitwarden', generation: 0 })

export const name = 'vault-dsh'
export const Config = Schema.object({
  idleLockMinutes: Schema.number().min(1).max(480).default(5)
    .description('Minutes after unlocking or reading a field before the vault locks.'),
})

export function apply(ctx, config = {}, { keychain = createKeychain() } = {}) {
  const storeKeys = createStoreKeys(keychain)
  const legacyIdentity = keychainIdentity(ctx)
  const adapters = new Map()
  const registrations = new Map()
  let bitwardenStorage
  void sweepBitwardenScratch().catch(() => {})
  let selection
  let generation = 0
  let secretServiceRevision = 0
  let managerLockRevision = 0
  let retiring
  let windowsEntry
  let disposed = false
  const refused = () => ({ ok: false, code: 'refused' })
  async function enter(provider, options, operation) {
    const adapter = adapters.get(provider)
    if (adapter === undefined || disposed) return refused()
    options.admit?.()
    if (provider === secretService || provider === macosKeychain) {
      const code = adapter.availability()
      if (code !== undefined) return { ok: false, code }
    }
    if (provider === protonPass) {
      if (protonCloud()) return { ok: false, code: 'cloud' }
      if (!validProtonToken(options.token) || !validProtonConnection(options.connection)) return refused()
    }
    if (options.signal?.aborted) return { ok: false, code: 'locked' }
    if (provider === macosKeychain && !adapter.validUnlock(options)) return refused()
    if (provider === hashicorp) {
      if (cloudProfile()) return { ok: false, code: 'cloud' }
      if (!validToken(options.token) || !endpointOf(options.address, options.namespace)
        || (options.mount !== undefined && !validMount(options.mount))) return refused()
    }
    if (provider === secretsManager) {
      const code = adapter.availability()
      if (code !== undefined) return { ok: false, code }
    }
    let windowsSignal
    const gateBound = provider === macosKeychain || provider === windowsCredential
    const binding = gateBound ? adapter.binding : undefined
    if (provider === windowsCredential) {
      if (!adapter.validUnlock(options)) return refused()
      const before = selection
      windowsEntry?.abort()
      windowsEntry = new AbortController()
      windowsSignal = options.signal ? AbortSignal.any([windowsEntry.signal, options.signal]) : windowsEntry.signal
      const current = () => !disposed && before === selection && binding === adapter.binding && !windowsSignal.aborted
      const answer = await adapter.preflight({ ...options, signal: windowsSignal }, current)
      if (!answer.ok) return answer
      if (!current()) return { ok: false, code: 'locked' }
    }
    const revision = secretServiceRevision
    const managerRevision = managerLockRevision
    const switching = provider !== selection?.provider
    const current = switching || retiring !== undefined ? ++generation : generation
    if (switching) {
      if (provider !== windowsCredential) windowsEntry?.abort()
      const previous = adapters.get(selection?.provider)
      if (previous && !(previous.managed && adapter.managed && managed.has(selection.provider) && managed.has(provider))) {
        retiring ??= previous.retire().catch(() => false).finally(() => { retiring = undefined })
      }
    }
    const retired = await retiring
    if (disposed || current !== generation || options.signal?.aborted
      || (provider === secretService && revision !== secretServiceRevision)
      || (provider === secretsManager && managerRevision !== managerLockRevision)
      || (gateBound && binding !== adapter.binding) || windowsSignal?.aborted) return { ok: false, code: 'locked' }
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
      if (provider === secretService) secretServiceRevision++
      else if (provider === secretsManager) managerLockRevision++
      // These gates invalidate their own queued entries synchronously on retire.
      else if (provider !== macosKeychain && provider !== windowsCredential) generation++
      if (provider === undefined || provider === windowsCredential) windowsEntry?.abort()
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
      windowsEntry?.abort()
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
    freshProviderRead: { value: provider => ['bitwarden', secretsManager].includes(provider) && adapters.has(provider) ? 1 : undefined },
  })
  Object.defineProperty(service, 'checkSetToken', { value: checkSetToken })
  Object.defineProperties(service, {
    freshBitwardenRead: { value: 1 },
    storeKey: { value: options => disposed ? refused() : storeKeys.storeKey(options) },
    dropStoreKey: { value: options => disposed ? refused() : storeKeys.dropStoreKey(options) },
    activationId: { value: ({ provider } = {}) =>
      provider === secretsManager ? adapters.get(provider)?.activationId : undefined },
    credentialRefusal: { value: ({ provider } = {}) =>
      provider === secretsManager ? adapters.get(provider)?.refused : undefined },
    checkAvailability: { value: ({ provider } = {}) =>
      provider === secretsManager ? adapters.get(provider)?.availability() : undefined },
  })
  Object.defineProperty(service, 'setToken', { value: ({ provider, ...options } = {}) => {
    if (provider !== secretsManager || !checkSetToken(options)) return refused()
    return enter(provider, options, 'setToken')
  } })
  Object.defineProperty(service, 'clearToken', { value: ({ provider, connection } = {}) => {
    if (provider !== secretsManager || disposed) return refused()
    managerLockRevision++
    return adapters.get(provider)?.clearToken({ connection }) ?? refused()
  } })
  // Publish the selection only after the old adapter has been retired.
  Object.defineProperty(service, 'providerSelection', { get: () => selection ?? (adapters.has('bitwarden') ? bitwardenSelection : undefined) })
  Object.defineProperty(service, 'activeConnection', { value: () => {
    const provider = selection?.provider
    const connection = adapters.get(provider)?.connection
    return connection === undefined ? undefined : { provider, connection }
  } })
  Object.defineProperties(service, {
    connectionFor: { value: ({ provider, address, namespace }) =>
      provider === hashicorp ? endpointOf(address, namespace)?.connection : undefined },
    providerBinding: { value: provider =>
      provider === secretService || provider === macosKeychain || provider === windowsCredential ? adapters.get(provider)?.binding : undefined },
    resolveHandle: { value: ({ provider, ...options }) => adapters.get(provider)?.resolveHandle?.(options) ?? refused() },
    itemDetail: { value: ({ provider, ...options }) => adapters.get(provider)?.detail?.(options) ?? refused() },
    sessionOf: { value: ({ provider } = {}) => provider === protonPass ? adapters.get(provider)?.session : undefined },
    listFields: { value: ({ provider, ...options }) => adapters.get(provider)?.listFields?.(options) ?? refused() },
  })
  ctx.provide('secretSources', service)
  ctx.effect(() => service.prepareQuit)
}
