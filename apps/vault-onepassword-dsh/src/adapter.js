import { createHash } from 'node:crypto'
import { createLifecycle, untilAbort } from '@automagik/vault-dsh/lifecycle'
import { createTransport as workerTransport } from './transport.js'
import { credentialRefused, failure, workerFailure } from './errors.js'

const provider = 'onepassword-service'
const primaryFields = new Map([
  ['Login', 'password'], ['Password', 'password'], ['Server', 'password'],
  ['Database', 'password'], ['ApiCredentials', 'credential'],
])
const fieldLabels = { password: 'Password', credential: 'Credential' }
const validId = id => typeof id === 'string' && id.length === 26 && !/[^a-z0-9]/.test(id)
const vaultNames = rows => new Map(rows.map(({ id, title }) => [id, title]))
const availability = () => process.env.AUTOMAGIK_GATE_CLOUD_WORKSPACE?.trim() ? 'cloud' : undefined
const checkToken = ({ token } = {}) => typeof token === 'string' && token.startsWith('ops_')
  && token.length <= 4096 && !/[\s\p{Cc}]/u.test(token)

export function createOnePassword({ idleLockMinutes } = {}, { sdk, createTransport = workerTransport } = {}) {
  // The host owns the saved credential. The lifecycle keeps only the active vault names and token identity.
  const state = createLifecycle({ idleLockMinutes, idleLock: false, cleanup: () => transport.cleanup() })
  const transport = createTransport({ state, sdk })
  let activationId
  let refused

  async function status() {
    const code = availability()
    if (code !== undefined) throw Object.assign(new Error('The vault did not answer.'), { code })
    return { state: state.connection === undefined ? 'locked' : 'unlocked' }
  }

  async function activate({ token, verifyOnly = false, saved = false, signal: caller } = {}) {
    const blocked = availability()
    if (blocked !== undefined) return failure(blocked)
    if (!checkToken({ token })) return failure('refused')
    if (caller?.aborted || state.disposed) return failure('locked')
    if (saved && !verifyOnly) refused = undefined
    const closing = state.invalidate()
    const signal = state.signal
    return state.lifecycle(async () => {
      await closing
      if (signal.aborted || caller?.aborted || state.disposed) return failure('locked')
      // The transport owns the captured lifecycle signal. Caller cancellation retires this open
      // while it still owns that generation, and cannot retire a later activation.
      const cancel = () => { if (state.signal === signal) void state.invalidate() }
      caller?.addEventListener('abort', cancel, { once: true })
      try {
        const result = await transport.open(token, { verifyOnly, signal })
        if (caller?.aborted) return failure('locked')
        if (!result.ok) {
          const answer = workerFailure(result.code)
          if (!verifyOnly && !signal.aborted && credentialRefused(answer.code)) refused = answer.code
          return answer
        }
        if (signal.aborted) return failure('locked')
        const identity = 'op1:' + createHash('sha256').update(token).digest('hex').slice(0, 32)
        if (!verifyOnly) {
          refused = undefined
          activationId = Symbol()
          state.set({ vaults: vaultNames(result.data) }, identity)
        }
        return { ok: true, identity }
      } finally {
        caller?.removeEventListener('abort', cancel)
      }
    })
  }

  async function authenticated(connection, caller, operation) {
    const blocked = availability()
    if (blocked !== undefined) return failure(blocked)
    if (state.connection === undefined) return failure('locked')
    if (connection !== state.connection) return failure('refused')
    const { signal, credential } = state
    const cancelled = () => failure(signal.aborted ? 'locked' : 'unavailable')
    const job = state.reads(async () => {
      if (signal.aborted || caller?.aborted) return cancelled()
      const result = await operation(signal, credential)
      if (!signal.aborted && !caller?.aborted && credentialRefused(result.code)) {
        refused = result.code
        await state.lock()
      }
      return result
    })
    const answer = await (caller === undefined ? job : untilAbort(job, caller, undefined))
    return answer === undefined || (answer.ok && (signal.aborted || caller?.aborted)) ? cancelled() : answer
  }

  function listItems({ connection, project, search = '' } = {}) {
    if (typeof search !== 'string' || (project !== undefined && !validId(project))) return failure('refused')
    return authenticated(connection, undefined, async (signal, selection) => {
      if (project === undefined) {
        const result = await transport.listVaults(signal)
        if (!result.ok) return workerFailure(result.code)
        selection.vaults = vaultNames(result.data)
        return { ok: true, projects: result.data.map(({ id, title }) => ({ id, name: title })), items: [] }
      }
      const vault = selection.vaults.get(project)
      if (vault === undefined) return failure('unavailable')
      const result = await transport.listItems(project, signal)
      if (!result.ok) return workerFailure(result.code)
      if (result.data.some(row => row.vaultId !== project)) return failure('unavailable')
      const query = search.toLowerCase()
      const matching = result.data.filter(row =>
        row.state === 'active' && primaryFields.has(row.category) && row.title.toLowerCase().includes(query))
      const items = matching.slice(0, 200).map(({ id, title, category }) => {
        const field = primaryFields.get(category)
        return { id: project + '/' + id, name: title, vault, fields: [{ id: field, label: fieldLabels[field] }] }
      })
      return { ok: true, items, ...(matching.length > 200 ? { more: matching.length - 200 } : {}) }
    })
  }

  // This provider resolves every read live, including calls that omit the fresh option.
  async function read(ref, { signal } = {}) {
    const fresh = { fresh: true }
    if (ref?.provider !== provider || typeof ref.item !== 'string') return { ...failure('refused'), ...fresh }
    const [vaultId, itemId, extra] = ref.item.split('/')
    if (extra !== undefined || !validId(vaultId) || !validId(itemId)) return { ...failure('refused'), ...fresh }
    if (typeof ref.field !== 'string' || !Object.hasOwn(fieldLabels, ref.field)) return { ...failure('field'), ...fresh }
    const answer = await authenticated(ref.connection, signal, async current => {
      const result = await transport.resolve('op://' + ref.item + '/' + ref.field, current)
      if (!result.ok) return workerFailure(result.code)
      const { secret, vaultId: resolvedVault, itemId: resolvedItem } = result.data
      if (resolvedVault !== vaultId || resolvedItem !== itemId || typeof secret !== 'string') return failure('unavailable')
      return { ok: true, value: secret }
    })
    return { ...answer, ...fresh }
  }

  return {
    managed: true, token: true, freshRead: 1, availability, checkToken, status,
    activate, unlock: activate, setToken: activate,
    async clearToken() { return { ok: await state.lock() } },
    lock: state.lock, retire: state.lock, prepareQuit: state.dispose, listItems, read,
    get connection() { return state.connection },
    get identity() { return state.connection },
    get activationId() { return state.connection === undefined ? undefined : activationId },
    get refused() { return refused },
  }
}
