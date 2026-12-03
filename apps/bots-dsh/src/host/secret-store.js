import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { publishConnectorKey, readConnectorKey } from './connectors/credential-key.js'
import { hasOnlyHostPublicationLinks, isHostPublicationTemp, publishHostFile, replaceFile, syncDirectorySync } from './files.js'
import { refusal } from './refusal.js'

export const STORE_FILE = 'secret-store.json'
export const STORE_KEY = 'secret-store-key'
export const STORE_PENDING = 'secret-store-pending.json'
export const STORE_IMPORT = 'secret-store.import'
const IMPORT_INTENT = 'secret-store.import-intent'
const STAGE_OWNER = 'owner.json'
const STAGE_COMPLETE = 'complete.json'
const STAGE_PUBLISHED = 'published.json'
const files = [STORE_FILE, STORE_KEY, STORE_PENDING, STORE_IMPORT, IMPORT_INTENT]
const MAX_PENDING_ENTRIES = 4096
const MAX_PENDING_BYTES = 1024 * 1024
const namePattern = /^[A-Z][A-Z0-9_]{0,63}$/
const providerId = /^[a-z][a-z0-9-]{0,63}$/
const floorProviders = new Set(['bitwarden', 'bitwarden-secrets'])
const onepasswordService = 'onepassword-service'
const connectionProviders = new Set([...floorProviders, onepasswordService])
const keyPattern = /^[a-f0-9]{32}$/
const guid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const id = () => randomBytes(16).toString('hex')
const hash = value => createHash('sha256').update(value).digest('hex')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validId = value => typeof value === 'string' && keyPattern.test(value)
const validProviderId = value => typeof value === 'string' && providerId.test(value)
const beyondFloor = provider => validProviderId(provider) && !floorProviders.has(provider)
const boundedString = value => typeof value === 'string' && value.length > 0 && value.length <= 512
const validScope = scope => scope === 'all' || Array.isArray(scope) && scope.every(value => typeof value === 'string')
const validRevision = value => Number.isSafeInteger(value) && value >= 0
const absentJournal = { version: 1, rev: 0, entries: [] }
const emptyObjects = { sources: {}, items: {} }
const json = value => JSON.stringify(value)
const occupied = path => fs.lstatSync(path, { throwIfNoEntry: false }) !== undefined
const unlock = () => refusal('Unlock the system keychain and try again.')
export const secretsChanged = () => refusal('The secrets changed; reload and try again.')
const damaged = () => refusal('The encrypted secrets could not be read. Restore the matching store and key and reload.')
const importError = () => new Error('The Bot team’s encrypted secrets could not be staged safely.')

export function storeFileName(path) {
  return String(path).split(/[\\/]/).some(part => {
    const name = part.normalize('NFC').toLowerCase().split(':', 1)[0].replace(/[. ]+$/, '')
    return files.some(file => name === file || name.startsWith(file + '.') || isHostPublicationTemp(name, file))
  })
}

export function bitwardenCopyRef(ref) {
  return ref?.provider === 'bitwarden' && typeof ref.connection === 'string' && ref.connection.length > 0
    && typeof ref.item === 'string' && guid.test(ref.item)
    && (['login.username', 'login.password', 'notes'].includes(ref.field)
      || typeof ref.field === 'string' && ref.field.length > 6 && ref.field.length <= 512 && ref.field.startsWith('field:'))
}

export function copyRef(ref) {
  if (ref?.provider === onepasswordService) {
    return typeof ref.connection === 'string' && /^op1:[0-9a-f]{32}$/.test(ref.connection)
      && typeof ref.item === 'string' && /^[a-z0-9]{26}\/[a-z0-9]{26}$/.test(ref.item)
      && (ref.field === 'password' || ref.field === 'credential')
  }
  return bitwardenCopyRef(ref) || ref?.provider === 'bitwarden-secrets'
    && typeof ref.connection === 'string' && ref.connection.startsWith('bws:')
    && typeof ref.item === 'string' && guid.test(ref.item) && ref.field === 'value'
}

export const copySourceId = ({ provider, connection }) => hash(json({ provider, connection }))
export const unsupportedProvider = provider => validProviderId(provider) && !connectionProviders.has(provider)
const stampOf = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`

export function storeStamp(path) {
  try { return stampOf(fs.lstatSync(path, { bigint: true })) }
  catch (error) { return error.code === 'ENOENT' ? 'missing' : 'blocked' }
}

function ownerFile(info) {
  return info.isFile() && (process.platform === 'win32' || (info.mode & 0o7777n) === 0o600n)
    && (process.getuid === undefined || info.uid === BigInt(process.getuid()))
}

function artifact(path, limit = Infinity) {
  let fd
  try {
    const entry = fs.lstatSync(path, { bigint: true })
    if (!ownerFile(entry) || entry.size > limit || !hasOnlyHostPublicationLinks(path, fs.lstatSync(path))) return { stamp: 'blocked' }
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
    fd = fs.openSync(path, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0))
    const stamp = stampOf(entry)
    if (stampOf(fs.fstatSync(fd, { bigint: true })) !== stamp) return { stamp: 'blocked' }
    const bytes = fs.readFileSync(fd)
    if (BigInt(bytes.length) !== entry.size || stampOf(fs.fstatSync(fd, { bigint: true })) !== stamp
      || storeStamp(path) !== stamp) return { stamp: 'blocked' }
    return { stamp, bytes }
  } catch (error) {
    return { stamp: fd === undefined && error.code === 'ENOENT' ? 'missing' : 'blocked' }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function readJSON(file) {
  try { return JSON.parse(file.bytes.toString('utf8')) } catch { return undefined }
}

// An unsupported source is still worth preserving when it has no saved copies.
const needsStore = doc => Object.keys(doc.items).length > 0 || Object.keys(doc.connections ?? {}).length > 0
  || Object.values(doc.sources).some(source => beyondFloor(source?.provider))

function validStore(doc) {
  if (!object(doc) || doc.version !== 1 || !validRevision(doc.rev) || !validId(doc.keyId)
    || !['file', 'keychain'].includes(doc.keyStore) || !object(doc.items) || !object(doc.sources)
    || doc.connections !== undefined && !object(doc.connections)
    || doc.keyDelete !== undefined && (doc.keyDelete !== 'pending' || needsStore(doc))) return false
  if (!Object.entries(doc.connections ?? {}).every(([provider, entry]) => validProviderId(provider)
    && object(entry) && entry.provider === provider && typeof entry.account === 'string' && entry.account.length > 0
    && entry.account.length <= 512 && Number.isFinite(entry.updatedAt) && object(entry.value))) return false
  for (const [sourceId, source] of Object.entries(doc.sources)) {
    if (!object(source) || !validProviderId(source.provider) || typeof source.connection !== 'string'
      || copySourceId(source) !== sourceId || !Number.isFinite(source.updatedAt)) return false
  }
  return Object.keys(doc.items).every(name => namePattern.test(name))
}

const emptyStoreId = journal => journal.epoch === undefined ? 'virgin' : `empty:${journal.epoch}`
export const legacyDeletes = journal => Array.isArray(journal?.entries) ? journal.entries.filter(entry => entry?.kind === 'legacy-delete') : []

function validPending(doc) {
  return object(doc) && doc.version === 1 && validRevision(doc.rev)
    && (doc.epoch === undefined || validId(doc.epoch))
    && (doc.initial === undefined || object(doc.initial) && validId(doc.initial.teamTag)
      && doc.initial.epoch === emptyStoreId(doc) && validId(doc.initial.keyId))
    && (doc.signout === undefined || object(doc.signout) && Object.entries(doc.signout).every(([provider, intent]) =>
      validProviderId(provider) && object(intent) && typeof intent.label === 'string' && intent.label.length <= 512
      && (intent.expect === null || typeof intent.expect === 'string' && /^[0-9a-f]{64}$/.test(intent.expect))
      && typeof intent.pending === 'boolean'
      && (intent.inspect === undefined || intent.inspect === true && intent.pending && intent.expect === null)))
    && Array.isArray(doc.entries) && doc.entries.length <= MAX_PENDING_ENTRIES
    && doc.entries.every(entry => object(entry) && typeof entry.name === 'string' && namePattern.test(entry.name)
      && (entry.kind === 'legacy-delete'
        ? typeof entry.legacyStamp === 'string' && entry.legacyStamp !== ''
          && (entry.keyId === undefined && entry.rowId === undefined || validId(entry.keyId) && validId(entry.rowId))
        : validId(entry.keyId) && validId(entry.rowId) && (entry.kind === 'scope' && validScope(entry.scope)
          || entry.kind === 'session' && typeof entry.session === 'string' && entry.session !== '')))
}

function readSnapshot(home) {
  const storePath = join(home, STORE_FILE)
  const pendingPath = join(home, STORE_PENDING)
  const keyPath = join(home, STORE_KEY)
  for (let attempt = 0; attempt < 2; attempt++) {
    const canonical = fs.realpathSync(home)
    const store = artifact(storePath)
    const pending = artifact(pendingPath, MAX_PENDING_BYTES)
    const keyStamp = storeStamp(keyPath)
    const stageStamp = storeStamp(join(home, IMPORT_INTENT))
    if (storeStamp(storePath) !== store.stamp && store.stamp !== 'blocked'
      || storeStamp(pendingPath) !== pending.stamp && pending.stamp !== 'blocked'
      || storeStamp(keyPath) !== keyStamp || storeStamp(join(home, IMPORT_INTENT)) !== stageStamp
      || fs.realpathSync(home) !== canonical) continue
    const doc = readJSON(store)
    const journal = pending.stamp === 'missing' ? absentJournal : readJSON(pending)
    const teamTag = hash(canonical).slice(0, 32)
    const initial = journal?.initial
    const valid = (store.stamp === 'missing' || validStore(doc)) && validPending(journal)
      && (initial === undefined || initial.teamTag === teamTag && keyStamp === 'missing'
        && (doc === undefined || doc.keyId === initial.keyId && doc.keyStore === 'keychain' && !doc.keyDelete))
    const storeId = doc?.keyDelete === 'pending' ? `deleting:${doc.keyId}` : doc?.keyId ?? emptyStoreId(journal ?? absentJournal)
    const stamp = [store.stamp, pending.stamp, keyStamp, stageStamp].join('|')
    const storeRev = hash(json([stamp, doc?.rev ?? 0, journal?.rev ?? 0, pending.bytes && hash(pending.bytes)]))
    return { canonical, stamp, storeId, storeRev, teamTag, doc, journal, storeStamp: store.stamp, keyStamp, stageStamp, valid }
  }
  throw secretsChanged()
}

const verified = (current, expected) => current.valid && current.teamTag === expected.teamTag
  && current.storeId === expected.storeId && current.storeRev === expected.storeRev

const clientProof = ({ teamTag, storeId, storeRev }) => ({ teamTag, storeId, storeRev })
// Deletion changes the journal epoch. An imported store has its own destination.
const initializedFrom = base => base.doc && !base.doc.keyDelete && base.doc.importAttempt === undefined && base.stageStamp === 'missing'
  ? emptyStoreId(base.journal) : undefined
export const intersectScope = (scope, limit) => scope === 'all' ? limit
  : limit === 'all' ? scope : scope.filter(botId => limit.includes(botId))

function applyJournal(row, entries) {
  let current = row
  for (const entry of entries) {
    if (entry.name !== row.name || entry.rowId !== row.rowId) continue
    if (entry.kind === 'scope') current = { ...current, scope: intersectScope(current.scope, entry.scope) }
    else if (entry.kind === 'session' && entry.session === current.session) {
      current = { ...current, scope: [] }
      delete current.session
    }
  }
  return current
}

function aad(doc, row) {
  const source = typeof row.source === 'string' && Object.hasOwn(doc.sources, row.source) ? doc.sources[row.source] : undefined
  const fields = [1, doc.keyId, doc.importAttempt, row.rowId, row.name, row.source, source?.provider, source?.connection,
    row.item, row.field, row.scope, row.session, row.purpose, row.requestedBy, row.createdAt, row.updatedAt, row.importedAt]
  if (row.owner !== undefined) fields.push(row.owner)
  return Buffer.from(json(fields))
}

function seal(doc, { value, name, rowId = id(), ...metadata }, key) {
  const row = { ...metadata, rowId }
  return { ...row, value: encrypt(value, aad(doc, { ...row, name }), key) }
}

function encrypt(value, authenticated, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(authenticated)
  const text = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), text: text.toString('base64') }
}

function decrypt({ iv, tag, text }, authenticated, key) {
  const nonce = Buffer.from(iv, 'base64')
  if (nonce.length !== 12) throw damaged()
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  decipher.setAAD(authenticated)
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(text, 'base64')), decipher.final()]).toString('utf8')
}

const connectionAad = (doc, { provider, account, updatedAt }) => Buffer.from(json([2, 'connection', doc.keyId, provider, account, updatedAt]))

function openConnections(doc, key, providers) {
  try {
    const entries = Object.entries(doc?.connections ?? {})
    const allowed = providers === undefined ? entries : entries.filter(([provider]) => providers.has(provider))
    return new Map(allowed.map(([provider, entry]) => {
      const value = JSON.parse(decrypt(entry.value, connectionAad(doc, entry), key))
      if (!object(value)) throw damaged()
      return [provider, { provider, account: entry.account, updatedAt: entry.updatedAt, value }]
    }))
  } catch { throw damaged() }
}

function openRow(doc, name, entry, key) {
  try {
    if (!object(entry) || !validId(entry.rowId) || !validScope(entry.scope) || typeof entry.purpose !== 'string'
      || (entry.session !== undefined && typeof entry.session !== 'string')
      || (entry.owner !== undefined && entry.owner !== 'feature' && entry.owner !== 'person') || !Number.isFinite(entry.createdAt)
      || !Number.isFinite(entry.updatedAt) || (entry.requestedBy !== null && typeof entry.requestedBy !== 'string')) return undefined
    if (typeof entry.source !== 'string') return undefined
    if (entry.source !== 'typed') {
      if (!Object.hasOwn(doc.sources, entry.source)) return undefined
      const source = doc.sources[entry.source]
      const valid = unsupportedProvider(source.provider)
        ? boundedString(entry.item) && boundedString(entry.field)
        : copyRef({ ...source, item: entry.item, field: entry.field })
      if (!valid) return undefined
    }
    const value = decrypt(entry.value, aad(doc, { ...entry, name }), key)
    return { ...entry, name, value }
  } catch { return undefined }
}

function openRows(snapshot, key, strict = false) {
  const rows = new Map()
  const unavailable = new Set()
  for (const [name, entry] of Object.entries(snapshot.doc?.items ?? {})) {
    const row = key === undefined ? undefined : openRow(snapshot.doc, name, entry, key)
    if (row === undefined) {
      if (strict) throw damaged()
      unavailable.add(name)
    } else rows.set(name, applyJournal(row, snapshot.journal.entries))
  }
  return { rows, unavailable }
}

async function stagePrivate(path, bytes) {
  const temp = `${path}.${randomUUID()}.tmp`
  const handle = await open(temp, 'wx', 0o600)
  try {
    try {
      if (process.platform !== 'win32') await handle.chmod(0o600)
      await handle.writeFile(bytes)
      await handle.sync()
    } finally { await handle.close() }
    return temp
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

async function writePrivateBatch(files, check, createKey, onRenamed) {
  const staged = []
  try {
    for (const [path, bytes] of files) staged.push([path, await stagePrivate(path, bytes)])
    const [[first, temp], ...remaining] = staged
    await replaceFile(temp, first, check, { rename(from, to) {
      check()
      createKey?.()
      try {
        fs.renameSync(from, to)
      } catch (cause) {
        if (createKey === undefined) throw cause
        throw new Error('Secret store publication requires recovery.', { cause })
      }
      onRenamed?.()
      try {
        syncDirectorySync(dirname(to))
        // The journal is already published. Keep its recovery record if a
        // later replacement fails. Retrying from the first temp is no longer safe.
        for (const [path, next] of remaining) {
          fs.renameSync(next, path)
          syncDirectorySync(dirname(path))
        }
      } catch (cause) {
        throw new Error('Secret store publication requires recovery.', { cause })
      }
    } })
  } finally {
    for (const [, temp] of staged) await unlink(temp).catch(() => {})
  }
}

export const writePrivate = (path, bytes, check) => writePrivateBatch([[path, bytes]], check)

function stageDir(home, attempt) {
  return join(home, `${STORE_IMPORT}.${attempt}`)
}

function privateDirectory(path) {
  const info = fs.lstatSync(path, { throwIfNoEntry: false })
  return info?.isDirectory() === true && (process.platform === 'win32' || (info.mode & 0o777) === 0o700)
    && (process.getuid === undefined || info.uid === process.getuid())
}

function parseIntent(home) {
  const file = artifact(join(home, IMPORT_INTENT), MAX_PENDING_BYTES)
  if (file.stamp === 'missing') return undefined
  const intent = readJSON(file)
  if (!object(intent) || intent.version !== 1 || !validId(intent.attempt) || !object(intent.snapshot)) throw importError()
  const canonical = fs.realpathSync(home)
  if (intent.destination !== canonical || ![join(canonical, STORE_IMPORT), stageDir(canonical, intent.attempt)].includes(intent.stage)) throw importError()
  return intent
}

function verifyStagedFiles(intent) {
  if (!privateDirectory(intent.stage) || artifact(join(intent.stage, STAGE_OWNER)).bytes?.toString() !== json(intent)) throw importError()
  const complete = artifact(join(intent.stage, STAGE_COMPLETE))
  const projection = intent.projection ?? intent.snapshot
  if (complete.bytes?.toString() !== json(projection)) throw importError()
  const store = artifact(join(intent.stage, STORE_FILE))
  const pending = artifact(join(intent.stage, STORE_PENDING), MAX_PENDING_BYTES)
  if (store.bytes === undefined || hash(store.bytes) !== projection.store
    || (pending.bytes === undefined ? pending.stamp !== 'missing' || projection.pending !== null
      : hash(pending.bytes) !== projection.pending)) throw importError()
  const doc = readJSON(store)
  const journal = pending.stamp === 'missing' ? absentJournal : readJSON(pending)
  if (!validStore(doc) || !validPending(journal) || Object.keys(doc.connections ?? {}).length || journal.signout !== undefined) throw importError()
  const stagedKey = doc.keyStore === 'file' ? readConnectorKey(join(intent.stage, STORE_KEY)) : {}
  if (doc.keyStore === 'file' && (stagedKey.bytes === undefined || hash(stagedKey.bytes) !== intent.snapshot.key)) throw importError()
  return { doc, journal, key: stagedKey.bytes }
}

function writeStaged(path, bytes) {
  const existing = artifact(path)
  if (existing.stamp === 'missing') publishHostFile(path, bytes)
  else if (!existing.bytes?.equals(Buffer.from(bytes))) throw importError()
}

const hasStages = home => fs.readdirSync(home).some(name => name === STORE_IMPORT || name.startsWith(STORE_IMPORT + '.'))
const inside = (home, other) => {
  const path = relative(home, other)
  return path === '' || !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

export function prepareSecretStoreImport(home, from, stateBytes) {
  const source = fs.realpathSync(from)
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const destination = fs.realpathSync(home)
  const checkHomes = () => {
    if (fs.realpathSync(from) !== source || fs.realpathSync(home) !== destination
      || inside(source, destination) || inside(destination, source)
      || ['state.json', STORE_FILE, STORE_KEY, STORE_PENDING].some(file => occupied(join(destination, file)))) throw importError()
  }
  const sourceState = hash(stateBytes)
  const checkSource = () => {
    if (hash(fs.readFileSync(join(source, 'state.json'))) !== sourceState
      || occupied(join(source, IMPORT_INTENT)) || hasStages(source)) throw importError()
  }
  checkHomes()
  checkSource()
  const store = artifact(join(source, STORE_FILE))
  const pending = artifact(join(source, STORE_PENDING), MAX_PENDING_BYTES)
  const journal = pending.stamp === 'missing' ? absentJournal : readJSON(pending)
  if (!validPending(journal) || journal.initial !== undefined || legacyDeletes(journal).length > 0) throw importError()
  if (store.stamp === 'missing') {
    const checkEmpty = () => {
      checkHomes()
      checkSource()
      if (occupied(join(destination, IMPORT_INTENT)) || hasStages(destination)
        || occupied(join(source, STORE_FILE)) || occupied(join(source, STORE_KEY))
        || storeStamp(join(source, STORE_PENDING)) !== pending.stamp
        || pending.stamp !== 'missing' && (journal.epoch === undefined || journal.entries.length !== 0)) throw importError()
    }
    checkEmpty()
    return { staged: false, check: checkEmpty, published: () => {} }
  }
  const doc = readJSON(store)
  if (!validStore(doc) || doc.keyDelete) throw importError()
  const key = doc.keyStore === 'file' ? readConnectorKey(join(source, STORE_KEY)) : {}
  if (doc.keyStore === 'file' && key.bytes === undefined) throw importError()
  const snapshot = { state: sourceState, store: hash(store.bytes), pending: pending.bytes ? hash(pending.bytes) : null,
    key: key.bytes ? hash(key.bytes) : null }
  const { connections, ...projectedDoc } = doc
  const { signout, ...projectedJournal } = journal
  const storeBytes = connections === undefined ? store.bytes : Buffer.from(json(projectedDoc))
  const pendingBytes = signout === undefined ? pending.bytes : Buffer.from(json(projectedJournal))
  const projection = { store: hash(storeBytes), pending: pendingBytes ? hash(pendingBytes) : null }
  const intentPath = join(destination, IMPORT_INTENT)
  let intent = parseIntent(destination)
  if (intent !== undefined && (intent.source !== source || !isDeepStrictEqual(intent.snapshot, snapshot)
    || intent.projection !== undefined && !isDeepStrictEqual(intent.projection, projection)
    || intent.projection === undefined && (connections !== undefined || signout !== undefined))) throw importError()
  if (intent === undefined && hasStages(destination)) throw importError()
  const reserve = (collision = false) => {
    const attempt = id()
    const stage = collision ? stageDir(destination, attempt) : join(destination, STORE_IMPORT)
    const planned = { version: 1, attempt, source, destination, snapshot, projection, stage }
    publishHostFile(intentPath, json(planned))
    return planned
  }
  intent ??= reserve()
  if (occupied(intent.stage) && (!privateDirectory(intent.stage)
    || artifact(join(intent.stage, STAGE_OWNER)).bytes?.toString() !== json(intent))) {
    // The durable intent names the attempt, but the directory is not proven to belong to it.
    // Keep that directory and publish a fresh reservation under the exclusive intent name.
    if (parseIntent(destination)?.attempt !== intent.attempt || occupied(join(destination, 'state.json'))) throw importError()
    fs.unlinkSync(intentPath)
    syncDirectorySync(destination)
    intent = reserve(true)
  }
  if (!occupied(intent.stage)) {
    fs.mkdirSync(intent.stage, { mode: 0o700 })
    publishHostFile(join(intent.stage, STAGE_OWNER), json(intent))
    syncDirectorySync(destination)
  }
  writeStaged(join(intent.stage, STORE_FILE), storeBytes)
  if (pendingBytes !== undefined) writeStaged(join(intent.stage, STORE_PENDING), pendingBytes)
  if (key.bytes !== undefined) {
    const path = join(intent.stage, STORE_KEY)
    const saved = readConnectorKey(path)
    if (saved.missing) publishConnectorKey(path, key.bytes)
    else if (!saved.bytes?.equals(key.bytes)) throw importError()
  }
  writeStaged(join(intent.stage, STAGE_COMPLETE), json(intent.projection ?? snapshot))
  syncDirectorySync(intent.stage)
  const check = () => {
    checkHomes()
    checkSource()
    if (parseIntent(destination)?.attempt !== intent.attempt
      || storeStamp(join(source, STORE_FILE)) !== store.stamp || storeStamp(join(source, STORE_PENDING)) !== pending.stamp
      || key.bytes !== undefined && readConnectorKey(join(source, STORE_KEY)).identity !== key.identity) throw importError()
    verifyStagedFiles(intent)
  }
  return { staged: true, check, published: () => writeStaged(join(intent.stage, STAGE_PUBLISHED), json(intent)) }
}

export function inventoryLegacy(entries) {
  const counts = new Map()
  for (const entry of entries) {
    if (typeof entry?.name === 'string' && namePattern.test(entry.name)) counts.set(entry.name, 1 + (counts.get(entry.name) ?? 0))
  }
  const rows = new Map()
  const unresolved = new Set()
  let unidentified = false
  for (const entry of entries) {
    const name = entry?.name
    if (typeof name !== 'string' || !namePattern.test(name)) {
      unidentified = true
      continue
    }
    if (counts.get(name) !== 1 || typeof entry.value !== 'string'
      || Object.hasOwn(entry, 'scope') && !validScope(entry.scope)
      || Object.hasOwn(entry, 'session') && typeof entry.session !== 'string'
      || Object.hasOwn(entry, 'owner') && entry.owner !== 'feature' && entry.owner !== 'person'
      || Object.hasOwn(entry, 'createdAt') && !Number.isFinite(entry.createdAt)
      || Object.hasOwn(entry, 'updatedAt') && !Number.isFinite(entry.updatedAt)) {
      unresolved.add(name)
      continue
    }
    rows.set(name, {
      name, source: 'typed', value: entry.value, scope: entry.scope ?? 'all',
      ...(entry.session !== undefined ? { session: entry.session } : {}),
      ...(entry.owner !== undefined ? { owner: entry.owner } : {}),
      purpose: typeof entry.purpose === 'string' ? entry.purpose : '',
      requestedBy: typeof entry.requestedBy === 'string' ? entry.requestedBy : null,
      createdAt: entry.createdAt ?? 0, updatedAt: entry.updatedAt ?? 0,
      ...(Number.isFinite(entry.lastUsedAt) ? { lastUsedAt: entry.lastUsedAt } : {}),
    })
  }
  return { entries, rows, unresolved, unidentified }
}

function comparable({ name, value, source, scope, session, purpose, requestedBy, createdAt, updatedAt }) {
  return { name, value, source, scope, session, purpose, requestedBy, createdAt, updatedAt }
}

export function mergeLegacy(inventory, sealed, unavailable, withheld = new Set()) {
  const rows = new Map(sealed)
  const unresolved = new Set(inventory.unresolved)
  const decisions = new Map()
  for (const [name, legacy] of inventory.rows) {
    const current = sealed.get(name)
    if (withheld.has(name) || unavailable.has(name) || (current !== undefined && current.source !== 'typed')) unresolved.add(name)
    else if (current === undefined) {
      rows.set(name, legacy)
      decisions.set(name, 'sealed')
    } else if (current.updatedAt < legacy.updatedAt) {
      rows.set(name, legacy)
      decisions.set(name, 'replaced')
    } else if (current.updatedAt > legacy.updatedAt) decisions.set(name, 'replaced')
    else if (!isDeepStrictEqual(comparable(current), comparable(legacy))
      || (legacy.owner !== undefined && current.owner !== legacy.owner)) unresolved.add(name)
  }
  return { rows, unresolved, decisions, remaining: inventory.entries.filter(entry => !inventory.rows.has(entry?.name) || unresolved.has(entry.name)) }
}

export function createSecretStore(home, { canWrite, service, valuesAvailable = () => true,
  writeAttachment = () => undefined, vaultSignal = () => undefined, onPublish = () => {}, onSwitch = () => {} }) {
  const path = join(home, STORE_FILE)
  const keyPath = join(home, STORE_KEY)
  const pendingPath = join(home, STORE_PENDING)
  let cached
  let acquisition
  let failure
  let generation = 0
  let publishing
  let frozen
  let unverified
  let confirmedValues
  let installed = false
  const markInstalled = () => { installed = true }
  const snapshot = () => readSnapshot(home)
  // `unverified` is undefined, or { except } after a renamed publication this host could not confirm. Only the
  // stamp before it and a missing store stay trusted, until this host restarts or the store is deleted.
  const trusted = base => unverified === undefined || base.storeStamp === unverified.except || base.storeStamp === 'missing'
  async function publication(base, work) {
    if (frozen !== undefined) throw secretsChanged()
    const wasTrusted = trusted(base)
    frozen = base
    publishing = base.storeStamp
    installed = false
    confirmedValues = undefined
    let switched
    try {
      onPublish()
      const next = await work()
      if (wasTrusted) unverified = undefined
      switched = confirmedValues
      return next
    } catch (error) {
      // Only a publication that renamed a file can have installed an unconfirmed generation.
      if (installed && wasTrusted) {
        let current
        try { current = snapshot().storeStamp } catch { current = 'blocked' }
        if (current !== base.storeStamp) unverified = { except: base.storeStamp }
      }
      throw error
    } finally {
      publishing = undefined
      frozen = undefined
      confirmedValues = undefined
      onSwitch(switched)
    }
  }
  const clear = () => { generation++; cached = undefined; acquisition = undefined; failure = undefined }
  const check = (base, extra) => {
    writeAttachment()
    canWrite()
    if (!verified(snapshot(), base)) throw secretsChanged()
    extra?.()
  }
  function currentKey(base) {
    if (!valuesAvailable() || !base.valid || !base.doc || base.doc.keyDelete) return undefined
    if (base.doc.keyStore === 'file') return readConnectorKey(keyPath).bytes
    if (cached?.stamp === base.storeStamp && cached.service === service()) return cached.bytes
  }
  async function acquire(base, { force = false } = {}) {
    if (!valuesAvailable() || !base.valid || !base.doc || base.doc.keyStore !== 'keychain' || base.doc.keyDelete) return
    const vault = service()
    const stamp = base.storeStamp
    if (!force && (currentKey(base) !== undefined
      || failure?.stamp === stamp && failure.service === vault && Date.now() < failure.until)) return
    if (acquisition?.stamp === stamp && acquisition.service === vault) return acquisition.job
    const epoch = generation
    const signal = vaultSignal()
    const job = (async () => {
      const answer = await Promise.resolve().then(() => signal?.aborted ? undefined : vault?.storeKey?.({ keyId: base.doc.keyId,
        ...(base.journal.initial && { home: base.canonical }), signal })).catch(() => undefined)
      if (epoch !== generation || service() !== vault || snapshot().storeStamp !== stamp) return
      if (answer?.ok && Buffer.isBuffer(answer.bytes) && answer.bytes.length === 32) {
        cached = { stamp, service: vault, bytes: answer.bytes }
        failure = undefined
      } else {
        cached = undefined
        failure = { stamp, service: vault, until: Date.now() + 30_000 }
      }
    })()
    acquisition = { stamp, service: vault, job }
    try { await job } finally { if (acquisition?.job === job) acquisition = undefined }
  }
  const view = base => {
    if (!base.valid || !trusted(base) || publishing !== undefined && base.storeStamp !== publishing) {
      return { rows: new Map(), unavailable: new Set(Object.keys(base.doc?.items ?? {})) }
    }
    const key = currentKey(base)
    const opened = openRows(base, key)
    // A file key that could not be read leaves every row unavailable without changing any stamp.
    return key === undefined && base.doc?.keyStore === 'file' && !base.doc.keyDelete && valuesAvailable()
      && opened.unavailable.size > 0 ? { ...opened, keyUnread: true } : opened
  }

  const validKey = answer => answer?.ok && Buffer.isBuffer(answer.bytes) && answer.bytes.length === 32
  async function createKeychainKey(base, keyId, vault, extra, recover = false, beforeCreate) {
    const currentBase = typeof base === 'function' ? base : () => base
    const current = () => {
      check(currentBase(), extra)
      if (service() !== vault || !valuesAvailable()) throw secretsChanged()
    }
    current()
    const saved = await (async () => vault.storeKey({ create: true, keyId, home: currentBase().canonical, recover,
      signal: writeAttachment()?.signal, beforeCreate }))().catch(() => undefined)
    current()
    return saved
  }
  function createFileKey(keyId) {
    const existing = readConnectorKey(keyPath)
    if (existing.missing) return { keyId, keyStore: 'file', key: randomBytes(32), create: true }
    if (existing.bytes === undefined) throw damaged()
    return { keyId, keyStore: 'file', key: existing.bytes, identity: existing.identity }
  }
  async function clearInitial(base, extra) {
    const { initial, ...journal } = base.journal
    return writeJournal(base, { ...journal, rev: journal.rev + 1 }, extra)
  }
  async function selectKey(base, extra, promote) {
    const vault = service()
    if (base.doc) {
      if (!promote || base.doc.keyStore !== 'file' || typeof vault?.storeKey !== 'function') return { base }
      const keyId = id()
      const saved = await createKeychainKey(base, keyId, vault, extra)
      return { base, keyInfo: validKey(saved) ? { keyId, keyStore: 'keychain', key: saved.bytes, vault } : undefined }
    }
    const initial = base.journal.initial
    const keyId = initial?.keyId ?? id()
    if (initial !== undefined && typeof vault?.storeKey !== 'function') throw unlock()
    if (base.keyStamp === 'missing' && typeof vault?.storeKey === 'function') {
      const original = base
      const journal = { ...base.journal, rev: base.journal.rev + 1,
        initial: { teamTag: base.teamTag, epoch: base.storeId, keyId } }
      const temp = initial === undefined ? await stagePrivate(pendingPath, json(journal)) : undefined
      const beforeCreate = temp === undefined ? undefined : () => {
        check(original, extra)
        fs.renameSync(temp, pendingPath)
        syncDirectorySync(home)
        base = snapshot()
      }
      let saved
      try {
        saved = await createKeychainKey(() => base, keyId, vault, extra, initial !== undefined, beforeCreate)
        if (validKey(saved) && initial === undefined && base === original) beforeCreate()
      } finally {
        if (temp !== undefined) await unlink(temp).catch(() => {})
      }
      if (validKey(saved)) return { base, keyInfo: { keyId, keyStore: 'keychain', key: saved.bytes, vault } }
      // Safe first-use fallback requires a result from before any keychain write.
      if (initial !== undefined || saved?.code !== 'keychain') throw unlock()
      if (base !== original) base = await clearInitial(base, extra)
    }
    check(base, extra)
    return { base, keyInfo: createFileKey(keyId) }
  }
  async function publish(base, doc, extra, createKey) {
    await writePrivateBatch([[path, json(doc)]], () => check(base, extra), createKey, markInstalled)
    const next = snapshot()
    if (!next.valid || json(next.doc) !== json(doc)) throw damaged()
    return next
  }
  async function writeJournal(base, journal, extra) {
    const bytes = json(journal)
    if (!validPending(journal) || Buffer.byteLength(bytes) > MAX_PENDING_BYTES) throw damaged()
    await writePrivate(pendingPath, bytes, () => check(base, extra))
    const next = snapshot()
    if (!next.valid || next.teamTag !== base.teamTag || json(next.journal) !== bytes
      || next.storeStamp !== base.storeStamp || next.keyStamp !== base.keyStamp || next.stageStamp !== base.stageStamp) throw secretsChanged()
    return next
  }

  async function save(base, rows, { sources, connectionChanges, extra: fence, promote = false, importAttempt, replaceLegacy } = {}) {
    const attachment = writeAttachment()
    const extra = () => {
      if (!valuesAvailable()) throw secretsChanged()
      fence?.()
    }
    check(base, extra)
    if (!trusted(base)) throw damaged()
    if (base.doc?.keyDelete || base.stageStamp !== 'missing' && importAttempt === undefined) throw secretsChanged()
    if (base.doc?.keyStore === 'keychain') await acquire(base)
    check(base, extra)
    const baseKey = currentKey(base)
    if (base.doc && baseKey === undefined) throw base.doc.keyStore === 'keychain' ? unlock() : damaged()
    if (base.doc) openRows(base, baseKey, true)
    const connections = openConnections(base.doc, baseKey)
    for (const [provider, value] of connectionChanges ?? []) {
      if (value === undefined) connections.delete(provider)
      else connections.set(provider, { provider, ...value })
    }
    sources ??= base.doc?.sources ?? {}
    for (const row of rows.values()) {
      const source = Object.hasOwn(sources, row.source) && sources[row.source]
      if (source?.provider === onepasswordService && !copyRef({ ...source, item: row.item, field: row.field })) throw damaged()
    }
    const selected = await selectKey(base, extra, promote)
    base = selected.base
    const { keyInfo } = selected
    const nextBase = snapshot()
    check(base, extra)
    if (keyInfo?.keyStore === 'file' && !keyInfo.create && readConnectorKey(keyPath).identity !== keyInfo.identity) throw secretsChanged()
    const key = keyInfo?.key ?? baseKey
    const keyStore = keyInfo?.keyStore ?? base.doc.keyStore
    const keyId = keyInfo?.keyId ?? base.doc.keyId
    const fileToRetire = keyStore === 'keychain' ? (base.doc?.keyStore === 'file' || !base.doc
      ? readConnectorKey(keyPath).identity : base.doc.retireFile) : undefined
    const doc = {
      version: 1, rev: (base.doc?.rev ?? 0) + 1, keyId, keyStore,
      ...(importAttempt === undefined ? base.doc?.importAttempt === undefined ? {} : { importAttempt: base.doc.importAttempt } : { importAttempt }),
      ...(fileToRetire === undefined ? {} : { retireFile: fileToRetire }),
      sources, items: {},
    }
    if (connections.size > 0) doc.connections = Object.fromEntries([...connections].map(([provider, entry]) => [provider,
      { ...entry, value: encrypt(json(entry.value), connectionAad(doc, entry), key) }]))
    const sealedRows = new Map()
    for (const [name, row] of rows) {
      const expected = { ...row, source: row.source ?? 'typed', name, rowId: row.rowId ?? id() }
      doc.items[name] = seal(doc, expected, key)
      sealedRows.set(name, expected)
    }
    let next = await publication(nextBase, async () => {
      let next
      const createKey = keyInfo?.create ? () => publishConnectorKey(keyPath, key) : undefined
      if (replaceLegacy === undefined) next = await publish(nextBase, doc, extra, createKey)
      else {
        const { legacyPath, legacyBytes, name } = replaceLegacy
        const journal = { ...base.journal, rev: base.journal.rev + 1,
          entries: base.journal.entries.filter(entry => entry.kind !== 'legacy-delete' || entry.name !== name) }
        const bytes = json(journal)
        if (!validPending(journal) || Buffer.byteLength(bytes) > MAX_PENDING_BYTES) throw damaged()
        await writePrivateBatch([[legacyPath, legacyBytes], [path, json(doc)], [pendingPath, bytes]], () => check(nextBase, extra), createKey, markInstalled)
        next = snapshot()
        if (!next.valid || json(next.doc) !== json(doc) || json(next.journal) !== bytes) throw damaged()
      }
      const opened = openRows({ ...next, journal: absentJournal }, key, true)
      if (!isDeepStrictEqual(opened.rows, sealedRows) || !isDeepStrictEqual(openConnections(next.doc, key), connections)) throw damaged()
      confirmedValues = [...opened.rows].map(([name, row]) => ({ name, value: row.value }))
      if (keyStore === 'keychain' && !attachment?.signal.aborted) cached = { stamp: next.storeStamp, service: keyInfo?.vault ?? service(), bytes: key }
      return next
    })
    if (attachment?.signal.aborted || replaceLegacy !== undefined) return next
    if (next.journal.initial !== undefined) next = await clearInitial(next, extra)
    if (fileToRetire !== undefined) await cleanFileKey(next, fileToRetire, extra)
    return snapshot()
  }

  async function cleanFileKey(base, identity, extra) {
    if (readConnectorKey(keyPath).identity !== identity) return
    check(base, extra)
    fs.unlinkSync(keyPath)
    syncDirectorySync(home)
  }

  async function finishDeletion(base, extra) {
    if (!base.valid || base.doc?.keyDelete !== 'pending' || base.journal.epoch === undefined) return base
    const { doc } = base
    const owned = () => check(base, extra)
    owned()
    if (doc.keyStore === 'file') {
      const saved = readConnectorKey(keyPath)
      if (!saved.missing) {
        if (saved.identity === undefined || saved.identity !== doc.deleteFile) return base
        await cleanFileKey(base, saved.identity, extra)
        const after = snapshot()
        if (base.storeStamp !== after.storeStamp || base.storeId !== after.storeId || !isDeepStrictEqual(base.journal, after.journal)) throw secretsChanged()
        base = after
      }
    } else {
      const vault = service()
      const answer = await vault?.dropStoreKey?.({ keyId: doc.keyId, home: base.canonical, check: owned,
        signal: writeAttachment()?.signal })
      if (!answer?.ok) return base
    }
    const entries = legacyDeletes(base.journal)
    if (base.journal.entries.length !== entries.length) base = await writeJournal(base, { ...base.journal, rev: base.journal.rev + 1, entries }, extra)
    owned()
    fs.unlinkSync(path)
    syncDirectorySync(home)
    clear()
    return snapshot()
  }

  async function remove(base, names, { sources, entries, extra } = {}) {
    check(base, extra)
    const attachment = writeAttachment()
    if (base.doc === undefined) return entries === undefined ? base
      : writeJournal(base, { ...base.journal, rev: base.journal.rev + 1, entries }, extra)
    if (base.journal.initial !== undefined) {
      const key = currentKey(base)
      if (key === undefined) throw unlock()
      openRows(base, key, true)
    }
    const items = Object.fromEntries(Object.entries(base.doc.items).filter(([name]) => !names.has(name)))
    const copiedSources = { ...(sources ?? base.doc.sources) }
    const remainingSources = new Set(Object.values(items).map(row => row?.source))
    for (const name of names) {
      const sourceId = base.doc.items[name]?.source
      if (typeof sourceId === 'string' && !remainingSources.has(sourceId) && beyondFloor(copiedSources[sourceId]?.provider)) {
        delete copiedSources[sourceId]
      }
    }
    const doc = { ...base.doc, rev: base.doc.rev + 1, items, sources: copiedSources }
    const keep = needsStore(doc)
    if (keep && entries === undefined) {
      return publication(base, async () => {
        const next = await publish(base, doc, extra)
        if (cached?.stamp === base.storeStamp) cached = { ...cached, stamp: next.storeStamp }
        return next
      })
    }
    const deleteFile = readConnectorKey(keyPath).identity
    const replacement = keep ? doc : {
      ...doc, ...emptyObjects, keyDelete: 'pending',
      ...(base.doc.keyStore === 'file' && deleteFile !== undefined ? { deleteFile } : {}),
    }
    const { initial, ...previous } = base.journal
    const journal = { ...previous, ...(keep && initial !== undefined ? { initial } : {}), rev: base.journal.rev + 1,
      entries: entries ?? base.journal.entries, ...(keep ? {} : { epoch: id() }) }
    const bytes = json(journal)
    if (!validPending(journal) || Buffer.byteLength(bytes) > MAX_PENDING_BYTES) throw damaged()
    const next = await publication(base, async () => {
      await writePrivateBatch([[pendingPath, bytes], [path, json(replacement)]], () => check(base, extra), undefined, markInstalled)
      const next = snapshot()
      if (!next.valid || json(next.doc) !== json(replacement) || json(next.journal) !== bytes) throw damaged()
      if (keep && cached?.stamp === base.storeStamp) cached = { ...cached, stamp: next.storeStamp }
      return next
    })
    if (keep || attachment?.signal.aborted) return next
    return finishDeletion(next, extra)
  }

  function restrict(base, entries, extra) {
    check(base, extra)
    return writeJournal(base, { ...base.journal, rev: base.journal.rev + 1, entries: [...base.journal.entries, ...entries] }, extra)
  }

  async function reconcile(base, extra) {
    const entries = legacyDeletes(base.journal)
    if (!base.doc || base.doc.keyDelete || base.journal.entries.length === entries.length || currentKey(base) === undefined) return base
    const opened = openRows(base, currentKey(base), true)
    const next = await save(base, opened.rows, { extra })
    if (!isDeepStrictEqual(next.journal, base.journal)) throw secretsChanged()
    return writeJournal(next, { ...next.journal, rev: next.journal.rev + 1, entries }, extra)
  }

  async function authenticate(base, extra) {
    check(base, extra)
    await acquire(base)
    check(base, extra)
    const key = currentKey(base)
    if (key === undefined) throw base.doc?.keyStore === 'keychain' ? unlock() : damaged()
    return openRows(base, key, true).rows
  }

  async function connection(base, provider, extra) {
    check(base, extra)
    if (!trusted(base)) throw damaged()
    if (!connectionProviders.has(provider) || base.doc?.connections?.[provider] === undefined) return undefined
    await acquire(base)
    check(base, extra)
    const key = currentKey(base)
    if (key === undefined) throw unlock()
    return openConnections(base.doc, key, connectionProviders).get(provider)
  }

  async function writeConnection(base, provider, value, extra) {
    if (!connectionProviders.has(provider)) throw damaged()
    check(base, extra)
    if (value === undefined && base.doc?.connections?.[provider] === undefined) return base
    if (value !== undefined && !trusted(base)) throw damaged()
    // An empty store whose key deletion is unfinished retries it first. While the key cannot be deleted the store stays
    // pending and the write is refused below, so a new store never starts beside the old key.
    if (value !== undefined && base.doc?.keyDelete) base = await finishDeletion(base, extra)
    if (base.doc === undefined) return save(base, new Map(), { connectionChanges: [[provider, value]], extra })
    await acquire(base)
    check(base, extra)
    const key = currentKey(base)
    if (key === undefined) throw unlock()
    const connections = openConnections(base.doc, key)
    if (isDeepStrictEqual(connections.get(provider), value && { provider, ...value })) return base
    const doc = { ...base.doc, connections: { ...base.doc.connections } }
    if (value === undefined) delete doc.connections[provider]
    else {
      const entry = { provider, ...value }
      doc.connections[provider] = { ...entry, value: encrypt(json(entry.value), connectionAad(doc, entry), key) }
    }
    if (!Object.keys(doc.connections).length) delete doc.connections
    const next = await publication(base, async () => {
      const next = await publish(base, doc, extra)
      if (!isDeepStrictEqual(openConnections(next.doc, key).get(provider), value && { provider, ...value })) throw damaged()
      if (cached?.stamp === base.storeStamp) cached = { ...cached, stamp: next.storeStamp }
      return next
    })
    return needsStore(doc) ? next : remove(next, new Set(), { extra })
  }

  async function recoverStage(base, extra) {
    const intent = parseIntent(home)
    if (intent === undefined) return base
    if (base.doc && base.doc.importAttempt !== intent.attempt) throw importError()
    let next = base
    if (base.doc === undefined) {
      const published = artifact(join(intent.stage, STAGE_PUBLISHED))
      if (published.bytes?.equals(Buffer.from(json(intent)))) {
        const staged = verifyStagedFiles(intent)
        const answer = staged.key === undefined ? await service()?.storeKey?.({ keyId: staged.doc.keyId, signal: writeAttachment()?.signal }) : undefined
        check(base, extra)
        const key = staged.key ?? answer?.bytes
        if (!Buffer.isBuffer(key) || key.length !== 32) throw unlock()
        const opened = openRows(staged, key, true)
        next = await save(base, opened.rows, { sources: staged.doc.sources, importAttempt: intent.attempt, extra })
      } else if (!occupied(join(home, 'state.json'))) return base
    } else {
      await acquire(base)
      const key = currentKey(base)
      if (key === undefined) throw unlock()
      openRows(base, key, true)
    }
    check(next, extra)
    if (parseIntent(home)?.attempt !== intent.attempt) throw importError()
    if (occupied(intent.stage)) {
      const owned = () => privateDirectory(intent.stage) && artifact(join(intent.stage, STAGE_OWNER)).bytes?.toString() === json(intent)
      if (owned()) {
        for (const file of [STAGE_COMPLETE, STAGE_PUBLISHED, STORE_FILE, STORE_PENDING, STORE_KEY]) {
          if (!owned()) throw importError()
          fs.rmSync(join(intent.stage, file), { force: true })
        }
        fs.unlinkSync(join(intent.stage, STAGE_OWNER))
        // Unexpected contents stay untouched even after the owned files are gone.
        try { fs.rmdirSync(intent.stage) } catch (error) { if (error.code !== 'ENOTEMPTY') throw error }
      }
    }
    fs.unlinkSync(join(home, IMPORT_INTENT))
    syncDirectorySync(home)
    return snapshot()
  }

  async function maintain(base, extra) {
    if (!base.valid || !trusted(base)) return base
    check(base, extra)
    if (base.stageStamp !== 'missing') return recoverStage(base, extra)
    if (base.doc?.keyDelete) return finishDeletion(base, extra)
    if (base.doc && !needsStore(base.doc)) return remove(base, new Set(), { extra })
    await acquire(base)
    check(base, extra)
    if (base.doc && base.journal.initial !== undefined && currentKey(base) !== undefined) {
      openRows(base, currentKey(base), true)
      base = await clearInitial(base, extra)
    }
    if (base.doc?.keyStore === 'keychain' && base.doc.retireFile !== undefined && currentKey(base) !== undefined) {
      openRows(base, currentKey(base), true)
      await cleanFileKey(base, base.doc.retireFile, extra)
      base = snapshot()
    }
    return reconcile(base, extra)
  }

  return { snapshot, clear, check, view, acquire, authenticate, connection, writeConnection, save, remove, restrict, writeJournal, maintain, reconcile, clientProof, initializedFrom,
    trusted: base => trusted(base), publishing: () => frozen !== undefined }
}
