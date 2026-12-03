import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'
import { SDK, readPin, verifyTree } from './sdk-pin.js'

// Worker stdio streams forward chunks to the parent before the parent can discard them.
// Sink writes here, before importing any SDK code, so parent stream tracing never sees them.
const codeLog = process.stderr.write.bind(process.stderr)
for (const stream of [process.stdout, process.stderr]) {
  const sink = new Writable({ write(_chunk, _encoding, done) { done() } })
  stream.write = sink.write.bind(sink)
}

process.on('uncaughtException', () => process.exit(70))
process.on('unhandledRejection', () => process.exit(70))

const authMessages = new Set([
  'invalid service account token, please make sure you provide a valid service account token as parameter',
  'bad service account token, please rotate it',
  'you are not authenticated',
])
const referencePattern = /^op:\/\/([a-z0-9]{26})\/([a-z0-9]{26})\/(password|credential)$/
const unavailable = { ok: false, code: 'unavailable' }
let sdk
let client

function classified(error) {
  if (sdk?.RateLimitExceededError && error instanceof sdk.RateLimitExceededError) return 'rate'
  if ((sdk?.AuthExpiredError && error instanceof sdk.AuthExpiredError) ||
    (error instanceof Error && authMessages.has(error.message))) return 'auth'
  return 'unavailable'
}

async function loadSDK() {
  if (workerData.sdk === SDK) {
    const dir = resolve(import.meta.dirname, '..')
    let entry
    try {
      entry = verifyTree(dir, readPin(dir))
    } catch {
      codeLog('unavailable\n')
      return undefined
    }
    return import(pathToFileURL(entry).href)
  }
  // Only the test seam supplies a file URL. The production specifier always goes through the pin.
  const url = new URL(workerData.sdk)
  if (url.protocol !== 'file:') throw new Error('Invalid SDK specifier')
  return import(url.href)
}

function validId(id) {
  return typeof id === 'string' && id.length === 26 && !/[^a-z0-9]/.test(id)
}

function vaultsOf(vaults) {
  return vaults.map(({ id, title }) => {
    if (!validId(id) || typeof title !== 'string') throw new Error('Invalid vault overview')
    return { id, title }
  })
}

async function listVisibleVaults(current) {
  const vaults = vaultsOf(await current.vaults.list())
  if (vaults.length === 0) return { ok: false, code: 'no-project' }
  return { ok: true, data: vaults }
}

function itemsOf(items) {
  return items.map(({ id, title, vaultId, category, state }) => {
    if (!validId(id) || !validId(vaultId) || [title, category, state].some(value => typeof value !== 'string')) {
      throw new Error('Invalid item overview')
    }
    return { id, title, vaultId, category, state }
  })
}

async function open(token) {
  if (client || typeof token !== 'string') return unavailable
  sdk = await loadSDK()
  if (!sdk) return unavailable
  // CJS exposes the full export object on default. The test SDK uses native ESM named exports.
  sdk = sdk.default ?? sdk
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const next = await sdk.createClient({ auth: token, integrationName: 'Automagik', integrationVersion: version })
  const result = await listVisibleVaults(next)
  if (result.ok) client = next
  return result
}

async function resolveSecret(reference) {
  const match = typeof reference === 'string' && referencePattern.exec(reference)
  if (!match || match[0] !== reference) return unavailable
  const [, vaultId, itemId] = match
  const { individualResponses } = await client.secrets.resolveAll([reference])
  const result = individualResponses?.[reference]
  if (result?.error) {
    if (['itemNotFound', 'fieldNotFound'].includes(result.error.type)) {
      const vaults = await client.vaults.list()
      if (vaults.some(vault => vault.id === vaultId)) return { ok: false, code: 'revoked' }
    }
    return unavailable
  }
  const content = result?.content
  if (content?.vaultId !== vaultId || content.itemId !== itemId || typeof content.secret !== 'string') return unavailable
  return { ok: true, data: { secret: content.secret, vaultId, itemId } }
}

async function handle(message) {
  if (message.op === 'open') return open(message.token)
  if (!client) return unavailable
  switch (message.op) {
    case 'list-vaults':
      return listVisibleVaults(client)
    case 'list-items': {
      if (!validId(message.vaultId)) return unavailable
      const items = await client.items.list(message.vaultId, { type: 'ByState', content: { active: true, archived: false } })
      return { ok: true, data: itemsOf(items) }
    }
    case 'resolve':
      return resolveSecret(message.reference)
    default:
      return unavailable
  }
}

parentPort.on('message', async message => {
  const id = message?.id
  if (!Number.isSafeInteger(id)) return
  try {
    parentPort.postMessage({ id, ...await handle(message) })
  } catch (error) {
    parentPort.postMessage({ id, ok: false, code: classified(error) })
  }
})
