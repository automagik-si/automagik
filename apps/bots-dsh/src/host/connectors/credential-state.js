import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { credentialFields, credentialParts } from './credential-fields.js'
import { CREDENTIAL_UNAVAILABLE, CONNECTOR_KEY, publishConnectorKey, readConnectorKey } from './credential-key.js'

export const ENCRYPTED_STATE_VERSION = 3
export const encryptedStateFormat = version => version === ENCRYPTED_STATE_VERSION || version === 5
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isEnvelope = value => record(value) && Object.hasOwn(value, 'enc')
const isLiteral = value => record(value) && Object.hasOwn(value, 'literal')
const address = ({ id, kind, name }) => JSON.stringify([id, kind, name])
const aad = (field, parts) => Buffer.from(JSON.stringify(['v1', field.id, field.kind, field.name, parts]))
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function fromBase64(value, length) {
  if (typeof value !== 'string') throw new Error()
  const bytes = Buffer.from(value, 'base64')
  if ((length !== undefined && bytes.length !== length) || bytes.toString('base64') !== value) throw new Error()
  return bytes
}

function sealedShape(envelope, key) {
  try {
    const { enc, kid, iv, data, tag, parts } = envelope
    if (enc !== 'v1' || key.kid === undefined || kid !== key.kid || Object.keys(envelope).length !== 6
      || !Array.isArray(parts) || !parts.includes(null) || !parts.every(part => part === null || typeof part === 'string')) return false
    fromBase64(iv, 12)
    fromBase64(tag, 16)
    fromBase64(data)
    return true
  } catch {
    return false
  }
}

function decrypt(field, envelope, key) {
  if (!sealedShape(envelope, key)) return undefined
  try {
    const { iv, data, tag, parts } = envelope
    const cipher = createDecipheriv('aes-256-gcm', key.bytes, Buffer.from(iv, 'base64'), { authTagLength: 16 })
    cipher.setAAD(aad(field, parts))
    cipher.setAuthTag(Buffer.from(tag, 'base64'))
    const literals = JSON.parse(Buffer.concat([cipher.update(Buffer.from(data, 'base64')), cipher.final()]).toString())
    if (!Array.isArray(literals) || literals.length !== parts.filter(part => part === null).length
      || !literals.every(literal => typeof literal === 'string')) return undefined
    let index = 0
    return parts.map(part => part === null ? literals[index++] : part).join('')
  } catch {
    return undefined
  }
}

function encrypt(field, parts, key) {
  if (key?.bytes === undefined) return undefined
  try {
    const layout = parts.map(part => part.reference ? part.text : null)
    const literals = parts.filter(part => !part.reference).map(part => part.text)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key.bytes, iv, { authTagLength: 16 })
    cipher.setAAD(aad(field, layout))
    const data = Buffer.concat([cipher.update(JSON.stringify(literals)), cipher.final()])
    return { enc: 'v1', kid: key.kid, iv: iv.toString('base64'), data: data.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'), parts: layout }
  } catch {
    return undefined
  }
}

function copyConnectorFields(state) {
  const copy = { ...state }
  if (state.connectors === null || typeof state.connectors !== 'object') return copy
  copy.connectors = Array.isArray(state.connectors) ? [...state.connectors] : { ...state.connectors }
  for (const [id, row] of Object.entries(state.connectors)) {
    if (row?.custom === null || typeof row?.custom !== 'object') continue
    const custom = { ...row.custom }
    for (const kind of ['headers', 'env']) {
      if (record(custom[kind])) custom[kind] = { ...custom[kind] }
      else if (Array.isArray(custom[kind])) custom[kind] = [...custom[kind]]
    }
    copy.connectors[id] = { ...row, custom }
  }
  return copy
}

export function checkImportedCredentials(bytes, key, authenticate = false) {
  let parsed
  try { parsed = JSON.parse(bytes) } catch { return }
  if (!encryptedStateFormat(parsed?.version)) return
  for (const field of credentialFields(parsed.connectors)) {
    if (!isEnvelope(field.value)) continue
    const ok = authenticate ? decrypt(field, field.value, key) !== undefined : sealedShape(field.value, key)
    if (!ok) throw new Error('The imported Bot team needs a matching connector key.')
  }
}

export function connectorState(home, mayCreateKey, vault) {
  const path = join(home, CONNECTOR_KEY)
  let committed = new Map()
  const unavailable = new WeakSet()
  const available = () => vault === undefined || vault.attachment() !== undefined

  const preimageProblem = raw => {
    const wrapped = encryptedStateFormat(raw.version)
    const fields = [...credentialFields(raw.connectors)]
    const unsealed = fields.find(({ kind, name, value }) =>
      credentialParts(kind, name, wrapped && isLiteral(value) && !isEnvelope(value) ? value.literal : value)
        .some(part => part.forms !== undefined))
    if (unsealed === undefined) return
    const sealed = wrapped ? fields.filter(field => isEnvelope(field.value)) : []
    if (sealed.length) {
      const key = available() ? readConnectorKey(path) : undefined
      if (key === undefined || sealed.some(field => decrypt(field, field.value, key) === undefined)) {
        return { message: CREDENTIAL_UNAVAILABLE, code: 'bot/connector-key-unavailable' }
      }
    }
    const { id, kind, name } = unsealed
    return {
      message: `Unsealed connector credential at ${JSON.stringify([id, kind, name])}. Save the Bot team to seal it, then retry.`,
      code: 'bot/credentials-unsealed',
    }
  }

  const decode = (parsed) => {
    committed = new Map()
    let key
    for (const field of credentialFields(parsed?.connectors)) {
      const { fields, name, value } = field
      if (encryptedStateFormat(parsed.version) && isEnvelope(value)) {
        if (available()) key ??= readConnectorKey(path)
        const clear = key === undefined ? undefined : decrypt(field, value, key)
        committed.set(address(field), { value, envelope: true, hash: clear === undefined ? undefined : hash(clear) })
        if (clear === undefined) unavailable.add(value)
        else fields[name] = clear
      } else {
        if (encryptedStateFormat(parsed.version) && isLiteral(value)) fields[name] = value.literal
        committed.set(address(field), { value: fields[name] })
      }
    }
  }

  const retry = (connectors) => {
    if (!available()) return
    let key
    for (const field of credentialFields(connectors)) {
      if (!unavailable.has(field.value)) continue
      key ??= readConnectorKey(path)
      const clear = decrypt(field, field.value, key)
      if (clear === undefined) continue
      const saved = committed.get(address(field))
      if (saved?.value === field.value) saved.hash = hash(clear)
      field.fields[field.name] = clear
    }
  }

  const clone = (state) => {
    const copy = JSON.parse(JSON.stringify(state))
    for (const { id, kind, name, value } of credentialFields(state.connectors)) {
      if (unavailable.has(value)) copy.connectors[id].custom[kind][name] = value
    }
    return copy
  }

  const encode = (state, { initializeKey = true, protectedState = false, recovery = false } = {}) => {
    const copy = copyConnectorFields(state)
    const snapshot = new Map()
    let key
    let usedKey = false
    let refused = false
    let encrypted = false
    let pending = false
    let keyDeferred = false
    let vaultRefused = false
    let vaultDeferred = false
    const attachment = vault?.attachment()
    const keyIds = new Set([...committed.values()].filter(entry => entry.envelope).map(entry => entry.value.kid))
    const loadKeyForWrite = () => {
      if (key !== undefined) return
      key = readConnectorKey(path)
      if (key.missing && initializeKey && keyIds.size === 0) {
        if (!mayCreateKey(protectedState)) {
          keyDeferred = true
          return
        }
        try { publishConnectorKey(path) } catch (error) {
          if (error?.code !== 'EEXIST') return
        }
        key = readConnectorKey(path)
      }
    }
    for (const field of credentialFields(copy.connectors)) {
      const { fields, kind, name, value } = field
      const slot = address(field)
      let entry = { value }
      if (unavailable.has(value)) {
        entry = { value, envelope: true }
        if (protectedState) key ??= readConnectorKey(path)
      } else {
        const parts = credentialParts(kind, name, value)
        if (parts.some(part => part.forms !== undefined)) {
          const digest = hash(value)
          const saved = committed.get(slot)
          if (vault !== undefined && attachment === undefined) {
            entry = saved
            if (saved?.hash === digest) {
              if (protectedState) key ??= readConnectorKey(path)
            } else if (saved?.envelope === true || saved?.value !== value) vaultRefused = true
            else if (protectedState || recovery) {
              pending = true
              vaultDeferred = true
            }
          } else {
            loadKeyForWrite()
            const matchesTeamKey = keyIds.size === 0 || (keyIds.size === 1 && keyIds.has(key.kid))
            const envelope = matchesTeamKey ? encrypt(field, parts, key) : undefined
            if (envelope !== undefined) {
              usedKey = true
              entry = { value: envelope, envelope: true, hash: digest }
            } else if (saved?.hash === digest) {
              entry = saved
            } else if (!saved?.envelope && saved?.value === value) {
              pending = true
              entry = saved
            } else {
              refused = true
              entry = saved
            }
          }
        }
      }
      if (entry === undefined) delete fields[name]
      else {
        snapshot.set(slot, entry)
        fields[name] = entry.value
        encrypted ||= entry.envelope === true
      }
    }
    copy.version = protectedState ? (encrypted ? 5 : 4) : (encrypted ? ENCRYPTED_STATE_VERSION : 2)
    if (encrypted) {
      for (const field of credentialFields(copy.connectors)) {
        if (!snapshot.get(address(field))?.envelope && (isEnvelope(field.value) || isLiteral(field.value))) {
          field.fields[field.name] = { literal: field.value }
        }
      }
    }
    return { bytes: JSON.stringify(copy), encrypted, refused, pending, keyDeferred, vaultRefused, vaultDeferred,
      format: copy.version,
      checkVault: usedKey && vault !== undefined ? () => vault.require(attachment) : undefined,
      keyIsCurrent: () => {
        if (!usedKey && !(protectedState && key !== undefined)) return true
        const current = readConnectorKey(path)
        return current.identity === key.identity && current.missing === key.missing
      },
      commit: () => { committed = snapshot } }
  }

  return { clone, decode, encode, retry, preimageProblem, hasUnavailable: custom => {
    return ['headers', 'env'].some(kind => Object.entries(custom?.[kind] ?? {}).some(([name, value]) => unavailable.has(value)
      || !available() && credentialParts(kind, name, value).some(part => part.forms !== undefined)))
  } }
}
