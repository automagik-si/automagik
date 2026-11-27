import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { publishConnectorKey, readConnectorKey } from './connectors/credential-key.js'
import { hasOnlyHostPublicationLinks, isHostPublicationTemp, publishHostFile, replaceFile, syncDirectory, syncDirectorySync } from './files.js'
import { refusal } from './refusal.js'

export const STORE_FILE = 'secret-store.json'
export const STORE_KEY = 'secret-store-key'
export const STORE_PENDING = 'secret-store-pending.json'
export const STORE_IMPORT = 'secret-store.import'
const IMPORT_INTENT = 'secret-store.import-intent'
const STAGE_OWNER = 'owner.json'
const STAGE_COMPLETE = 'complete.json'
const files = [STORE_FILE, STORE_KEY, STORE_PENDING, STORE_IMPORT, IMPORT_INTENT]
const MAX_PENDING_ENTRIES = 4096
const MAX_PENDING_BYTES = 1024 * 1024
const namePattern = /^[A-Z][A-Z0-9_]{0,63}$/
const keyPattern = /^[a-f0-9]{32}$/
const guid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const id = () => randomBytes(16).toString('hex')
const hash = value => createHash('sha256').update(value).digest('hex')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validId = value => typeof value === 'string' && keyPattern.test(value)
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

export const copySourceId = ({ provider, connection }) => hash(json({ provider, connection }))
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

function validStore(doc) {
  if (!object(doc) || doc.version !== 1 || !validRevision(doc.rev) || !validId(doc.keyId)
    || !['file', 'keychain'].includes(doc.keyStore) || !object(doc.items) || !object(doc.sources)
    || doc.keyDelete !== undefined && (doc.keyDelete !== 'pending' || Object.keys(doc.items).length > 0)) return false
  for (const [sourceId, source] of Object.entries(doc.sources)) {
    if (!object(source) || source.provider !== 'bitwarden' || typeof source.connection !== 'string'
      || copySourceId(source) !== sourceId || !Number.isFinite(source.updatedAt)) return false
  }
  return Object.keys(doc.items).every(name => namePattern.test(name))
}

function validPending(doc) {
  return object(doc) && doc.version === 1 && validRevision(doc.rev)
    && (doc.epoch === undefined || validId(doc.epoch))
    && Array.isArray(doc.entries) && doc.entries.length <= MAX_PENDING_ENTRIES
    && doc.entries.every(entry => object(entry) && namePattern.test(entry.name) && validId(entry.keyId) && validId(entry.rowId)
      && (entry.kind === 'scope' && validScope(entry.scope)
        || entry.kind === 'session' && typeof entry.session === 'string' && entry.session !== ''))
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
    const valid = (store.stamp === 'missing' || validStore(doc)) && validPending(journal)
    const storeId = doc?.keyDelete === 'pending' ? `deleting:${doc.keyId}`
      : doc?.keyId ?? (journal?.epoch === undefined ? 'virgin' : `empty:${journal.epoch}`)
    const teamTag = hash(canonical).slice(0, 32)
    const stamp = [store.stamp, pending.stamp, keyStamp, stageStamp].join('|')
    const storeRev = hash(json([stamp, doc?.rev ?? 0, journal?.rev ?? 0, pending.bytes && hash(pending.bytes)]))
    return { canonical, stamp, storeId, storeRev, teamTag, doc, journal, storeStamp: store.stamp, keyStamp, stageStamp, valid }
  }
  throw secretsChanged()
}

const verified = (current, expected) => current.valid && current.teamTag === expected.teamTag
  && current.storeId === expected.storeId && current.storeRev === expected.storeRev

const clientProof = ({ teamTag, storeId, storeRev }) => ({ teamTag, storeId, storeRev })
const rowScope = (scope, limit) => scope === 'all' ? limit
  : limit === 'all' ? scope : scope.filter(botId => limit.includes(botId))

function applyJournal(row, entries) {
  let current = row
  for (const entry of entries) {
    if (entry.name !== row.name || entry.rowId !== row.rowId) continue
    if (entry.kind === 'scope') current = { ...current, scope: rowScope(current.scope, entry.scope) }
    else if (entry.session === current.session) {
      current = { ...current, scope: [] }
      delete current.session
    }
  }
  return current
}

function aad(doc, row) {
  const source = Object.hasOwn(doc.sources, row.source) ? doc.sources[row.source] : undefined
  return Buffer.from(json([1, doc.keyId, doc.importAttempt, row.rowId, row.name, row.source, source?.provider, source?.connection,
    row.item, row.field, row.scope, row.session, row.purpose, row.requestedBy, row.createdAt, row.updatedAt, row.importedAt]))
}

function seal(doc, { value, name, rowId = id(), ...metadata }, key) {
  const iv = randomBytes(12)
  const row = { ...metadata, rowId }
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad(doc, { ...row, name }))
  const text = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return { ...row, value: { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), text: text.toString('base64') } }
}

function openRow(doc, name, entry, key) {
  try {
    if (!object(entry) || !validId(entry.rowId) || !validScope(entry.scope) || typeof entry.purpose !== 'string'
      || (entry.session !== undefined && typeof entry.session !== 'string') || !Number.isFinite(entry.createdAt)
      || !Number.isFinite(entry.updatedAt) || (entry.requestedBy !== null && typeof entry.requestedBy !== 'string')) return undefined
    if (entry.source !== 'typed' && (!Object.hasOwn(doc.sources, entry.source)
      || !bitwardenCopyRef({ ...doc.sources[entry.source], item: entry.item, field: entry.field }))) return undefined
    const { iv, tag, text } = entry.value
    const nonce = Buffer.from(iv, 'base64')
    if (nonce.length !== 12) return undefined
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
    decipher.setAAD(aad(doc, { ...entry, name }))
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    const value = Buffer.concat([decipher.update(Buffer.from(text, 'base64')), decipher.final()]).toString('utf8')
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

export async function writePrivate(path, bytes, check) {
  const temp = `${path}.${randomUUID()}.tmp`
  const handle = await open(temp, 'wx', 0o600)
  try {
    try {
      if (process.platform !== 'win32') await handle.chmod(0o600)
      await handle.writeFile(bytes)
      await handle.sync()
    } finally { await handle.close() }
    check()
    await replaceFile(temp, path, check)
    await syncDirectory(dirname(path))
  } finally { await unlink(temp).catch(() => {}) }
}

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
  if (complete.bytes?.toString() !== json(intent.snapshot)) throw importError()
  const store = artifact(join(intent.stage, STORE_FILE))
  const pending = artifact(join(intent.stage, STORE_PENDING), MAX_PENDING_BYTES)
  if (store.bytes === undefined || hash(store.bytes) !== intent.snapshot.store
    || (pending.bytes === undefined ? pending.stamp !== 'missing' || intent.snapshot.pending !== null
      : hash(pending.bytes) !== intent.snapshot.pending)) throw importError()
  const doc = readJSON(store)
  const journal = pending.stamp === 'missing' ? absentJournal : readJSON(pending)
  if (!validStore(doc) || !validPending(journal)) throw importError()
  const stagedKey = doc.keyStore === 'file' ? readConnectorKey(join(intent.stage, STORE_KEY)) : {}
  if (doc.keyStore === 'file' && (stagedKey.bytes === undefined || hash(stagedKey.bytes) !== intent.snapshot.key)) throw importError()
  return { doc, journal, key: stagedKey.bytes }
}

function writeStaged(path, bytes) {
  const existing = artifact(path)
  if (existing.stamp === 'missing') publishHostFile(path, bytes)
  else if (!existing.bytes?.equals(Buffer.from(bytes))) throw importError()
}

export function prepareSecretStoreImport(home, from, stateBytes) {
  const source = fs.realpathSync(from)
  const store = artifact(join(source, STORE_FILE))
  if (store.stamp === 'missing') {
    if (occupied(join(home, IMPORT_INTENT))) throw importError()
    return undefined
  }
  const pending = artifact(join(source, STORE_PENDING), MAX_PENDING_BYTES)
  const doc = readJSON(store)
  if (!validStore(doc) || doc.keyDelete || (pending.stamp !== 'missing' && !validPending(readJSON(pending)))) throw importError()
  const key = doc.keyStore === 'file' ? readConnectorKey(join(source, STORE_KEY)) : {}
  if (doc.keyStore === 'file' && key.bytes === undefined) throw importError()
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const destination = fs.realpathSync(home)
  if (source === destination || occupied(join(destination, 'state.json')) || occupied(join(destination, STORE_FILE))
    || occupied(join(destination, STORE_KEY)) || occupied(join(destination, STORE_PENDING))) throw importError()
  const snapshot = { state: hash(stateBytes), store: hash(store.bytes), pending: pending.bytes ? hash(pending.bytes) : null,
    key: key.bytes ? hash(key.bytes) : null }
  const intentPath = join(destination, IMPORT_INTENT)
  let intent = parseIntent(destination)
  if (intent !== undefined && (intent.source !== source || !isDeepStrictEqual(intent.snapshot, snapshot))) throw importError()
  if (intent === undefined && fs.readdirSync(destination).some(name => name === STORE_IMPORT || name.startsWith(STORE_IMPORT + '.'))) throw importError()
  const reserve = (collision = false) => {
    const attempt = id()
    const stage = collision ? stageDir(destination, attempt) : join(destination, STORE_IMPORT)
    const planned = { version: 1, attempt, source, destination, snapshot, stage }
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
  writeStaged(join(intent.stage, STORE_FILE), store.bytes)
  if (pending.bytes !== undefined) writeStaged(join(intent.stage, STORE_PENDING), pending.bytes)
  if (key.bytes !== undefined) {
    const path = join(intent.stage, STORE_KEY)
    const saved = readConnectorKey(path)
    if (saved.missing) publishConnectorKey(path, key.bytes)
    else if (!saved.bytes?.equals(key.bytes)) throw importError()
  }
  writeStaged(join(intent.stage, STAGE_COMPLETE), json(snapshot))
  syncDirectorySync(intent.stage)
  return () => {
    if (parseIntent(destination)?.attempt !== intent.attempt
      || occupied(join(destination, STORE_FILE)) || occupied(join(destination, STORE_PENDING))
      || occupied(join(destination, STORE_KEY)) || occupied(join(destination, 'state.json'))
      || hash(fs.readFileSync(join(source, 'state.json'))) !== snapshot.state
      || storeStamp(join(source, STORE_FILE)) !== store.stamp || storeStamp(join(source, STORE_PENDING)) !== pending.stamp
      || key.bytes !== undefined && readConnectorKey(join(source, STORE_KEY)).identity !== key.identity) throw importError()
    verifyStagedFiles(intent)
  }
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
      || Object.hasOwn(entry, 'createdAt') && !Number.isFinite(entry.createdAt)
      || Object.hasOwn(entry, 'updatedAt') && !Number.isFinite(entry.updatedAt)) {
      unresolved.add(name)
      continue
    }
    rows.set(name, {
      name, source: 'typed', value: entry.value, scope: entry.scope ?? 'all',
      ...(entry.session !== undefined ? { session: entry.session } : {}),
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

export function mergeLegacy(inventory, sealed, unavailable) {
  const rows = new Map(sealed)
  const unresolved = new Set(inventory.unresolved)
  const decisions = new Map()
  for (const [name, legacy] of inventory.rows) {
    const current = sealed.get(name)
    if (unavailable.has(name) || (current !== undefined && current.source !== 'typed')) unresolved.add(name)
    else if (current === undefined) {
      rows.set(name, legacy)
      decisions.set(name, 'sealed')
    } else if (current.updatedAt < legacy.updatedAt) {
      rows.set(name, legacy)
      decisions.set(name, 'replaced')
    } else if (current.updatedAt > legacy.updatedAt) decisions.set(name, 'replaced')
    else if (!isDeepStrictEqual(comparable(current), comparable(legacy))) unresolved.add(name)
  }
  return { rows, unresolved, decisions, remaining: inventory.entries.filter(entry => !inventory.rows.has(entry?.name) || unresolved.has(entry.name)) }
}

export function createSecretStore(home, { canWrite, service }) {
  const path = join(home, STORE_FILE)
  const keyPath = join(home, STORE_KEY)
  const pendingPath = join(home, STORE_PENDING)
  let cached
  let acquisition
  let failure
  let generation = 0
  let publishing
  let unverified
  const snapshot = () => readSnapshot(home)
  const clear = () => { generation++; cached = undefined; acquisition = undefined; failure = undefined }
  const check = (base, extra) => {
    canWrite()
    if (!verified(snapshot(), base)) throw secretsChanged()
    extra?.()
  }
  function currentKey(base) {
    if (!base.valid || !base.doc || base.doc.keyDelete) return undefined
    if (base.doc.keyStore === 'file') return readConnectorKey(keyPath).bytes
    if (cached?.stamp === base.storeStamp && cached.service === service()) return cached.bytes
  }
  async function acquire(base, { force = false } = {}) {
    if (!base.valid || !base.doc || base.doc.keyStore !== 'keychain' || base.doc.keyDelete) return
    const vault = service()
    const stamp = base.storeStamp
    if (!force && (currentKey(base) !== undefined
      || failure?.stamp === stamp && failure.service === vault && Date.now() < failure.until)) return
    if (acquisition?.stamp === stamp && acquisition.service === vault) return acquisition.job
    const epoch = generation
    const job = (async () => {
      const answer = await Promise.resolve().then(() => vault?.storeKey?.({ keyId: base.doc.keyId })).catch(() => undefined)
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
  const view = base => base.valid && base.storeStamp !== unverified && (publishing === undefined || base.storeStamp === publishing)
    ? openRows(base, currentKey(base)) : { rows: new Map(), unavailable: new Set(Object.keys(base.doc?.items ?? {})) }

  async function createKey(base, extra, { promote = false } = {}) {
    check(base, extra)
    const keyId = id()
    const vault = service()
    const saved = await Promise.resolve().then(() => vault?.storeKey?.({ create: true, keyId, home: base.canonical })).catch(() => undefined)
    check(base, extra)
    if (service() !== vault) throw secretsChanged()
    if (saved?.ok && Buffer.isBuffer(saved.bytes) && saved.bytes.length === 32) return { keyId, keyStore: 'keychain', key: saved.bytes, vault }
    if (promote) return undefined
    let existing = readConnectorKey(keyPath)
    if (existing.missing) {
      publishConnectorKey(keyPath)
      existing = readConnectorKey(keyPath)
    }
    if (existing.bytes === undefined) throw damaged()
    return { keyId, keyStore: 'file', key: existing.bytes, identity: existing.identity }
  }
  async function publish(base, doc, extra) {
    await writePrivate(path, json(doc), () => check(base, extra))
    const next = snapshot()
    if (!next.valid || json(next.doc) !== json(doc)) throw damaged()
    return next
  }
  async function writeJournal(base, journal, extra) {
    const bytes = json(journal)
    if (!validPending(journal) || Buffer.byteLength(bytes) > MAX_PENDING_BYTES) throw damaged()
    await writePrivate(pendingPath, bytes, () => check(base, extra))
    const next = snapshot()
    if (!next.valid || json(next.journal) !== bytes || next.storeStamp !== base.storeStamp || next.keyStamp !== base.keyStamp) throw secretsChanged()
    return next
  }

  async function save(base, rows, { sources, extra, promote = false, importAttempt } = {}) {
    check(base, extra)
    if (base.doc?.keyDelete || base.stageStamp !== 'missing' && importAttempt === undefined) throw secretsChanged()
    if (base.doc?.keyStore === 'keychain') await acquire(base)
    check(base, extra)
    const baseKey = currentKey(base)
    if (base.doc && baseKey === undefined) throw base.doc.keyStore === 'keychain' ? unlock() : damaged()
    if (base.doc) openRows(base, baseKey, true)
    let keyInfo
    if (!base.doc || promote && base.doc.keyStore === 'file') keyInfo = await createKey(base, extra, { promote: Boolean(base.doc) })
    const nextBase = snapshot()
    if (keyInfo?.keyStore === 'file') {
      if (nextBase.teamTag !== base.teamTag || nextBase.storeStamp !== base.storeStamp || nextBase.storeId !== base.storeId || nextBase.stageStamp !== base.stageStamp
        || !isDeepStrictEqual(nextBase.journal, base.journal) || readConnectorKey(keyPath).identity !== keyInfo.identity) throw secretsChanged()
    } else check(base, extra)
    const key = keyInfo?.key ?? baseKey
    const keyStore = keyInfo?.keyStore ?? base.doc.keyStore
    const keyId = keyInfo?.keyId ?? base.doc.keyId
    const fileToRetire = keyStore === 'keychain' ? (base.doc?.keyStore === 'file' || !base.doc
      ? readConnectorKey(keyPath).identity : base.doc.retireFile) : undefined
    const doc = {
      version: 1, rev: (base.doc?.rev ?? 0) + 1, keyId, keyStore,
      ...(importAttempt === undefined ? base.doc?.importAttempt === undefined ? {} : { importAttempt: base.doc.importAttempt } : { importAttempt }),
      ...(fileToRetire === undefined ? {} : { retireFile: fileToRetire }),
      sources: sources ?? base.doc?.sources ?? {}, items: {},
    }
    const sealedRows = new Map()
    for (const [name, row] of rows) {
      const expected = { ...row, source: row.source ?? 'typed', name, rowId: row.rowId ?? id() }
      doc.items[name] = seal(doc, expected, key)
      sealedRows.set(name, expected)
    }
    let next
    publishing = nextBase.storeStamp
    try {
      next = await publish(nextBase, doc, extra)
      const opened = openRows({ ...next, journal: absentJournal }, key, true)
      if (!isDeepStrictEqual(opened.rows, sealedRows)) throw damaged()
      unverified = undefined
      if (keyStore === 'keychain') cached = { stamp: next.storeStamp, service: keyInfo?.vault ?? service(), bytes: key }
    } catch (error) {
      const current = snapshot()
      if (current.storeStamp !== nextBase.storeStamp) unverified = current.storeStamp
      throw error
    } finally { publishing = undefined }
    if (fileToRetire !== undefined) await cleanFileKey(next, fileToRetire, extra)
    return snapshot()
  }

  async function cleanFileKey(base, identity, extra) {
    if (readConnectorKey(keyPath).identity !== identity) return
    check(base, extra)
    await unlink(keyPath)
    await syncDirectory(home)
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
      const answer = await vault?.dropStoreKey?.({ keyId: doc.keyId, home: base.canonical, check: owned })
      if (!answer?.ok) return base
    }
    if (base.journal.entries.length > 0) base = await writeJournal(base, { ...base.journal, rev: base.journal.rev + 1, entries: [] }, extra)
    owned()
    await unlink(path)
    await syncDirectory(home)
    clear()
    return snapshot()
  }

  async function remove(base, names, { sources, extra } = {}) {
    check(base, extra)
    if (base.doc === undefined) return base
    const items = Object.fromEntries(Object.entries(base.doc.items).filter(([name]) => !names.has(name)))
    if (Object.keys(items).length > 0) {
      const next = await publish(base, { ...base.doc, rev: base.doc.rev + 1, items, sources: sources ?? base.doc.sources }, extra)
      if (cached?.stamp === base.storeStamp) cached = { ...cached, stamp: next.storeStamp }
      return next
    }
    const prior = await writeJournal(base, { ...base.journal, rev: base.journal.rev + 1, epoch: id() }, extra)
    const deleteFile = readConnectorKey(keyPath).identity
    const next = await publish(prior, {
      ...base.doc, ...emptyObjects, rev: base.doc.rev + 1, keyDelete: 'pending',
      ...(base.doc.keyStore === 'file' && deleteFile !== undefined ? { deleteFile } : {}),
    }, extra)
    return finishDeletion(next, extra)
  }

  function restrict(base, entries, extra) {
    check(base, extra)
    return writeJournal(base, { ...base.journal, rev: base.journal.rev + 1, entries: [...base.journal.entries, ...entries] }, extra)
  }

  async function reconcile(base, extra) {
    if (!base.doc || base.doc.keyDelete || base.journal.entries.length === 0 || currentKey(base) === undefined) return base
    const opened = openRows(base, currentKey(base), true)
    const next = await save(base, opened.rows, { extra })
    if (!isDeepStrictEqual(next.journal, base.journal)) throw secretsChanged()
    return writeJournal(next, { ...next.journal, rev: next.journal.rev + 1, entries: [] }, extra)
  }

  async function recoverStage(base) {
    const intent = parseIntent(home)
    if (intent === undefined) return base
    if (base.doc && base.doc.importAttempt !== intent.attempt) throw importError()
    let next = base
    if (base.doc === undefined) {
      const staged = verifyStagedFiles(intent)
      const answer = staged.key === undefined ? await service()?.storeKey?.({ keyId: staged.doc.keyId }) : undefined
      const key = staged.key ?? answer?.bytes
      if (!Buffer.isBuffer(key) || key.length !== 32) throw unlock()
      const opened = openRows(staged, key, true)
      next = await save(base, opened.rows, { sources: staged.doc.sources, importAttempt: intent.attempt })
    } else {
      await acquire(base)
      const key = currentKey(base)
      if (key === undefined) throw unlock()
      openRows(base, key, true)
    }
    check(next)
    if (parseIntent(home)?.attempt !== intent.attempt) throw importError()
    if (occupied(intent.stage)) {
      const owned = () => privateDirectory(intent.stage) && artifact(join(intent.stage, STAGE_OWNER)).bytes?.toString() === json(intent)
      if (owned()) {
        for (const file of [STAGE_COMPLETE, STORE_FILE, STORE_PENDING, STORE_KEY]) {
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

  async function maintain(base) {
    if (!base.valid) return base
    if (base.stageStamp !== 'missing') return recoverStage(base)
    if (base.doc?.keyDelete) return finishDeletion(base)
    if (base.doc && Object.keys(base.doc.items).length === 0) return remove(base, new Set())
    await acquire(base)
    if (base.doc?.keyStore === 'keychain' && base.doc.retireFile !== undefined && currentKey(base) !== undefined) {
      openRows(base, currentKey(base), true)
      await cleanFileKey(base, base.doc.retireFile)
      base = snapshot()
    }
    return reconcile(base)
  }

  return { snapshot, clear, check, view, acquire, save, remove, restrict, maintain, reconcile, clientProof }
}
