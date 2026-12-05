// Ephemeral secret delivery helpers: one-time `secret-ref:<32hex>` handles
// and `0600` temp secret files with a 24-hour TTL. Plaintext secret values stay
// on local disk with owner-only permissions and never enter prompt logs or
// capability definitions unconsumed.
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export const REF_TTL_MS = 24 * 60 * 60 * 1000
export const FILE_TTL_MS = 24 * 60 * 60 * 1000
export const SWEEP_INTERVAL_MS = 5 * 60 * 1000
export const MAX_REFS = 256
export const MAX_FILES_PER_BOT = 64
export const MAX_SECRET_FILE_BYTES = 1024 * 1024
export const REF_PREFIX = 'secret-ref:'

const TOKEN_RE = /^[a-f0-9]{32}$/
const REF_GLOBAL_RE = /secret-ref:([a-f0-9]{32})/g

export function isSecretRef(value) {
  return typeof value === 'string' && /^secret-ref:[a-f0-9]{32}$/.test(value)
}

export function matchSecretRefs(text) {
  if (typeof text !== 'string' || text === '') return []
  const matches = []
  const re = new RegExp(REF_GLOBAL_RE.source, 'g')
  for (const hit of text.matchAll(re)) {
    matches.push({ match: hit[0], token: hit[1] })
  }
  return matches
}

function safeSegment(value, fallback = 'secret') {
  const raw = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 48)
  return raw === '' || raw === '.' || raw === '..' ? fallback : raw
}

function ensurePrivateDir(dirPath, stopAt) {
  const abs = resolve(dirPath)
  const stop = stopAt ? resolve(stopAt) : undefined
  if (stop !== undefined && abs === stop) {
    if (!existsSync(abs)) mkdirSync(abs, { recursive: true })
    return
  }
  if (existsSync(abs)) {
    const stat = lstatSync(abs)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing non-directory secret path: ${abs}`)
    }
    chmodSync(abs, 0o700)
    return
  }
  const parent = dirname(abs)
  if (parent && parent !== abs && parent !== stop) {
    ensurePrivateDir(parent, stop)
  } else if (parent === stop && !existsSync(stop)) {
    mkdirSync(stop, { recursive: true })
  }
  mkdirSync(abs, { mode: 0o700 })
  chmodSync(abs, 0o700)
}

function writePrivateAtomic(filePath, content, stopAt) {
  ensurePrivateDir(dirname(filePath), stopAt)
  if (existsSync(filePath)) {
    const stat = lstatSync(filePath)
    if (stat.isSymbolicLink()) throw new Error(`Refusing symlink secret path: ${filePath}`)
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmpPath, content, { mode: 0o600, encoding: 'utf8' })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, filePath)
  chmodSync(filePath, 0o600)
}

function removeFileQuietly(filePath) {
  try { unlinkSync(filePath) } catch {}
}

export function createSecretRefs({
  dir,
  refsDir,
  filesDir,
  warn,
  onPlaintext,
  onPlaintextRemoved,
  now = () => Date.now(),
} = {}) {
  const baseDir = resolve(String(dir ?? '.'))
  const rDir = resolve(String(refsDir ?? join(baseDir, 'secret-refs')))
  const fDir = resolve(String(filesDir ?? join(baseDir, 'secret-files')))
  const rStop = dirname(rDir)
  const fStop = dirname(fDir)
  const admittedDir = join(rDir, 'admitted')

  /** @type {Map<string, { token: string, value: string, name?: string, botId?: string, purpose?: string, createdAt: number, expiresAt: number }>} */
  const refs = new Map()
  /** @type {Map<string, { id: string, botId: string, name: string, path: string, metaPath: string, createdAt: number, expiresAt: number, kind: string, value?: string }>} */
  const files = new Map()
  /** @type {Map<string, { name: string, value: string, scope: 'all' | string[], requestedBy?: string, purpose?: string, capName?: string, createdAt: number, updatedAt: number }>} */
  const admitted = new Map()
  let timer

  const refPathOf = token => join(rDir, `${token}.json`)
  const admittedPathOf = name => join(admittedDir, `${createHash('sha256').update(String(name)).digest('hex')}.json`)

  const hasActivePlaintext = value => {
    if (typeof value !== 'string' || value === '') return false
    for (const rec of refs.values()) if (rec.value === value) return true
    for (const rec of files.values()) if (rec.value === value) return true
    for (const rec of admitted.values()) if (rec.value === value) return true
    return false
  }

  const maybeRemovePlaintext = value => {
    if (typeof value !== 'string' || value === '') return
    if (!hasActivePlaintext(value)) onPlaintextRemoved?.(value)
  }

  const readRefRecord = token => {
    if (!TOKEN_RE.test(token)) return undefined
    const cached = refs.get(token)
    if (cached !== undefined) return cached
    const filePath = refPathOf(token)
    if (!existsSync(filePath)) return undefined
    try {
      const stat = lstatSync(filePath)
      if (stat.isSymbolicLink() || !stat.isFile()) return undefined
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      if (!parsed || typeof parsed.value !== 'string' || typeof parsed.expiresAt !== 'number') return undefined
      refs.set(token, parsed)
      return parsed
    } catch {
      return undefined
    }
  }

  const deleteRefRecord = token => {
    const prev = refs.get(token)
    refs.delete(token)
    removeFileQuietly(refPathOf(token))
    if (prev?.value !== undefined) maybeRemovePlaintext(prev.value)
  }

  const sweepExpiredRefs = () => {
    const t = now()
    let removed = 0
    for (const [token, rec] of [...refs.entries()]) {
      if (rec.expiresAt <= t) {
        deleteRefRecord(token)
        removed++
      }
    }
    if (existsSync(rDir)) {
      try {
        for (const entry of readdirSync(rDir, { withFileTypes: true })) {
          if (entry.isDirectory()) continue
          const entryPath = join(rDir, entry.name)
          if (entry.name.includes('.tmp-')) {
            removeFileQuietly(entryPath)
            removed++
            continue
          }
          if (!entry.name.endsWith('.json')) continue
          const token = entry.name.slice(0, -5)
          const rec = readRefRecord(token)
          if (!rec || rec.expiresAt <= t) {
            const prev = rec?.value
            refs.delete(token)
            removeFileQuietly(entryPath)
            if (prev !== undefined) maybeRemovePlaintext(prev)
            removed++
          }
        }
      } catch (err) {
        warn?.('ds-bot: could not sweep expired secret refs: %s', err?.message ?? err)
      }
    }
    return removed
  }

  const deleteFileRecord = id => {
    const rec = files.get(id)
    files.delete(id)
    if (!rec) return
    removeFileQuietly(rec.path)
    removeFileQuietly(rec.metaPath)
    if (rec.value !== undefined) maybeRemovePlaintext(rec.value)
  }

  const readUnindexedPlaintext = filePath => {
    try {
      const stat = lstatSync(filePath)
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SECRET_FILE_BYTES) return undefined
      return readFileSync(filePath, 'utf8')
    } catch {
      return undefined
    }
  }

  const sweepExpiredFiles = () => {
    const t = now()
    let removed = 0
    for (const [id, rec] of [...files.entries()]) {
      if (rec.expiresAt <= t || !existsSync(rec.path)) {
        deleteFileRecord(id)
        removed++
      }
    }
    if (existsSync(fDir)) {
      try {
        for (const ownerEntry of readdirSync(fDir, { withFileTypes: true })) {
          const entryPath = join(fDir, ownerEntry.name)
          if (!ownerEntry.isDirectory() || ownerEntry.isSymbolicLink()) {
            if (ownerEntry.name.includes('.tmp-') || !ownerEntry.isSymbolicLink()) {
              removeFileQuietly(entryPath)
              removed++
            }
            continue
          }
          const ownerDir = entryPath
          const referencedPaths = new Set()
          const entries = readdirSync(ownerDir)
          for (const entry of entries) {
            if (!entry.endsWith('.meta.json')) continue
            const metaPath = join(ownerDir, entry)
            try {
              const stat = lstatSync(metaPath)
              if (stat.isSymbolicLink() || !stat.isFile()) {
                removeFileQuietly(metaPath)
                removed++
                continue
              }
              const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
              const targetPath = typeof meta?.path === 'string' ? resolve(meta.path) : undefined
              const insideOwner = targetPath !== undefined && dirname(targetPath) === ownerDir
              if (!meta || typeof meta.id !== 'string' || !insideOwner || typeof meta.expiresAt !== 'number') {
                removeFileQuietly(metaPath)
                removed++
                continue
              }
              if (meta.expiresAt <= t || !existsSync(targetPath)) {
                const diskVal = readUnindexedPlaintext(targetPath)
                const memRec = files.get(meta.id)
                if (memRec !== undefined) {
                  files.delete(meta.id)
                }
                removeFileQuietly(targetPath)
                removeFileQuietly(metaPath)
                const val = memRec?.value ?? diskVal
                if (val !== undefined) maybeRemovePlaintext(val)
                removed++
                continue
              }
              referencedPaths.add(targetPath)
            } catch {
              removeFileQuietly(metaPath)
              removed++
            }
          }
          for (const entry of entries) {
            if (entry.endsWith('.meta.json')) continue
            const filePath = join(ownerDir, entry)
            try {
              const stat = lstatSync(filePath)
              if (stat.isDirectory()) continue
              if (entry.includes('.tmp-') || (!stat.isSymbolicLink() && !referencedPaths.has(resolve(filePath)))) {
                const diskVal = !stat.isSymbolicLink() && stat.isFile() ? readUnindexedPlaintext(filePath) : undefined
                removeFileQuietly(filePath)
                if (diskVal !== undefined) maybeRemovePlaintext(diskVal)
                removed++
              }
            } catch {}
          }
        }
      } catch (err) {
        warn?.('ds-bot: could not sweep expired secret files: %s', err?.message ?? err)
      }
    }
    return removed
  }

  const restoreSecretFiles = () => {
    const t = now()
    let restored = 0
    if (existsSync(rDir)) {
      try {
        for (const entry of readdirSync(rDir, { withFileTypes: true })) {
          if (entry.isDirectory()) continue
          if (entry.name.includes('.tmp-')) {
            removeFileQuietly(join(rDir, entry.name))
            continue
          }
          if (!entry.name.endsWith('.json')) continue
          const token = entry.name.slice(0, -5)
          const rec = readRefRecord(token)
          if (!rec || rec.expiresAt <= t) {
            deleteRefRecord(token)
            continue
          }
          onPlaintext?.(rec.value, rec.name)
        }
      } catch (err) {
        warn?.('ds-bot: could not restore secret refs: %s', err?.message ?? err)
      }
    }
    if (!existsSync(fDir)) return restored
    try {
      for (const ownerEntry of readdirSync(fDir, { withFileTypes: true })) {
        if (ownerEntry.isSymbolicLink() || !ownerEntry.isDirectory()) continue
        const ownerDir = join(fDir, ownerEntry.name)
        for (const entry of readdirSync(ownerDir)) {
          if (entry.includes('.tmp-')) {
            removeFileQuietly(join(ownerDir, entry))
            continue
          }
          if (!entry.endsWith('.meta.json')) continue
          const metaPath = join(ownerDir, entry)
          try {
            const stat = lstatSync(metaPath)
            if (stat.isSymbolicLink() || !stat.isFile()) continue
            const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
            if (!meta || typeof meta.id !== 'string' || typeof meta.path !== 'string' || typeof meta.expiresAt !== 'number') {
              removeFileQuietly(metaPath)
              continue
            }
            if (meta.expiresAt <= t || !existsSync(meta.path)) {
              removeFileQuietly(meta.path)
              removeFileQuietly(metaPath)
              continue
            }
            const fileStat = lstatSync(meta.path)
            if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
              removeFileQuietly(metaPath)
              continue
            }
            chmodSync(meta.path, 0o600)
            const value = readFileSync(meta.path, 'utf8')
            files.set(meta.id, { ...meta, metaPath, value })
            onPlaintext?.(value, meta.name)
            restored++
          } catch {
            removeFileQuietly(metaPath)
          }
        }
      }
    } catch (err) {
      warn?.('ds-bot: could not restore secret files: %s', err?.message ?? err)
    }
    return restored
  }

  const saveAdmittedSecret = entry => {
    if (!entry || typeof entry.name !== 'string' || typeof entry.value !== 'string' || entry.value === '') return undefined
    const stored = {
      name: entry.name,
      value: entry.value,
      scope: entry.scope === 'all' ? 'all' : [...(entry.scope ?? [])],
      ...(entry.requestedBy !== undefined ? { requestedBy: entry.requestedBy } : {}),
      ...(entry.purpose !== undefined ? { purpose: entry.purpose } : {}),
      ...(entry.capName !== undefined ? { capName: entry.capName } : {}),
      createdAt: entry.createdAt ?? now(),
      updatedAt: entry.updatedAt ?? now(),
    }
    writePrivateAtomic(admittedPathOf(stored.name), JSON.stringify(stored), rStop)
    admitted.set(stored.name, stored)
    onPlaintext?.(stored.value, stored.name)
    return stored
  }

  const deleteAdmittedSecret = name => {
    const prev = admitted.get(name)
    admitted.delete(name)
    removeFileQuietly(admittedPathOf(name))
    if (prev?.value !== undefined) maybeRemovePlaintext(prev.value)
  }

  const restoreAdmittedSecrets = () => {
    if (!existsSync(admittedDir)) return []
    try {
      for (const entry of readdirSync(admittedDir)) {
        const filePath = join(admittedDir, entry)
        if (entry.includes('.tmp-')) {
          removeFileQuietly(filePath)
          continue
        }
        if (!entry.endsWith('.json')) continue
        try {
          const stat = lstatSync(filePath)
          if (stat.isSymbolicLink() || !stat.isFile()) continue
          const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
          if (!parsed || typeof parsed.name !== 'string' || typeof parsed.value !== 'string' || parsed.value === '') {
            removeFileQuietly(filePath)
            continue
          }
          admitted.set(parsed.name, parsed)
          onPlaintext?.(parsed.value, parsed.name)
        } catch {
          removeFileQuietly(filePath)
        }
      }
    } catch (err) {
      warn?.('ds-bot: could not restore admitted secrets: %s', err?.message ?? err)
    }
    return [...admitted.values()]
  }

  const issueRef = ({ value, name, botId, purpose, ttlMs = REF_TTL_MS } = {}) => {
    if (typeof value !== 'string' || value === '') {
      throw new Error('Secret reference requires a non-empty string value')
    }
    sweepExpiredRefs()
    if (refs.size >= MAX_REFS) {
      const oldest = [...refs.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
      if (oldest) deleteRefRecord(oldest[0])
    }
    const createdAt = now()
    const expiresAt = createdAt + Math.max(1000, Number(ttlMs) || REF_TTL_MS)
    const token = randomBytes(16).toString('hex')
    const rec = {
      token,
      value,
      ...(name !== undefined ? { name: String(name) } : {}),
      ...(botId !== undefined ? { botId: String(botId) } : {}),
      ...(purpose !== undefined ? { purpose: String(purpose) } : {}),
      createdAt,
      expiresAt,
    }
    writePrivateAtomic(refPathOf(token), JSON.stringify(rec), rStop)
    refs.set(token, rec)
    onPlaintext?.(value, rec.name)
    return { ref: `${REF_PREFIX}${token}`, token, expiresAt }
  }

  const consumeRef = (refOrToken, { botId } = {}) => {
    let token = ''
    if (typeof refOrToken === 'string') {
      if (TOKEN_RE.test(refOrToken)) token = refOrToken
      else if (isSecretRef(refOrToken)) token = refOrToken.slice(REF_PREFIX.length)
      else {
        const hits = matchSecretRefs(refOrToken)
        if (hits.length === 1 && hits[0].match === refOrToken) token = hits[0].token
      }
    }
    if (!TOKEN_RE.test(token)) return undefined
    const rec = readRefRecord(token)
    if (!rec) return undefined
    if (rec.expiresAt <= now()) {
      deleteRefRecord(token)
      return undefined
    }
    if (rec.botId !== undefined && botId !== undefined && rec.botId !== String(botId)) {
      return undefined
    }
    // Single-use: remove from memory and disk BEFORE returning plaintext.
    deleteRefRecord(token)
    return {
      value: rec.value,
      name: rec.name,
      botId: rec.botId,
      purpose: rec.purpose,
      expiresAt: rec.expiresAt,
    }
  }

  const consumeRefs = (text, { botId } = {}) => {
    if (typeof text !== 'string' || !text.includes(REF_PREFIX)) {
      return { text: String(text ?? ''), consumed: [], missing: [] }
    }
    const consumed = []
    const missing = []
    const seen = new Map()
    const out = text.replace(new RegExp(REF_GLOBAL_RE.source, 'g'), (full, token) => {
      if (seen.has(token)) return seen.get(token)
      const hit = consumeRef(token, { botId })
      if (!hit) {
        missing.push(full)
        return full
      }
      seen.set(token, hit.value)
      consumed.push(hit.name ?? full)
      return hit.value
    })
    return { text: out, consumed, missing }
  }

  const writeSecretFile = ({ value, name = 'secret', botId = '_op', kind = 'paste', ttlMs = FILE_TTL_MS } = {}) => {
    if (typeof value !== 'string' || value === '') {
      throw new Error('Secret file requires a non-empty string value')
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_SECRET_FILE_BYTES) {
      throw new Error(`Secret file exceeds ${MAX_SECRET_FILE_BYTES} bytes`)
    }
    sweepExpiredFiles()
    const owner = safeSegment(botId, '_op')
    const ownerFiles = [...files.values()].filter(rec => rec.botId === owner)
    if (ownerFiles.length >= MAX_FILES_PER_BOT) {
      ownerFiles.sort((a, b) => a.createdAt - b.createdAt)
      deleteFileRecord(ownerFiles[0].id)
    }
    const ownerDir = join(fDir, owner)
    ensurePrivateDir(ownerDir, fStop)
    const id = `${safeSegment(name, 'secret')}-${randomBytes(8).toString('hex')}`
    const filePath = join(ownerDir, `${id}.txt`)
    const metaPath = join(ownerDir, `${id}.meta.json`)
    const createdAt = now()
    const expiresAt = createdAt + Math.max(1000, Number(ttlMs) || FILE_TTL_MS)
    writePrivateAtomic(filePath, value, fStop)
    const rec = { id, botId: owner, name: String(name), path: filePath, metaPath, createdAt, expiresAt, kind, value }
    writePrivateAtomic(metaPath, JSON.stringify({ id, botId: owner, name: rec.name, path: filePath, createdAt, expiresAt, kind }), fStop)
    files.set(id, rec)
    onPlaintext?.(value, rec.name)
    return { id, path: filePath, name: rec.name, botId: owner, createdAt, expiresAt, kind }
  }

  const savePastedFile = opts => writeSecretFile({ ...opts, kind: 'paste' })

  const ensureShellFileSync = ({ botId = '_op', name = 'secret', value, ttlMs = FILE_TTL_MS } = {}) =>
    writeSecretFile({ value, name, botId, kind: 'shell', ttlMs })

  const cleanupShellFiles = (botId, ids) => {
    const owner = safeSegment(botId, '_op')
    const targetIds = Array.isArray(ids) ? new Set(ids) : undefined
    for (const [id, rec] of [...files.entries()]) {
      if (rec.botId !== owner || rec.kind !== 'shell') continue
      if (targetIds && !targetIds.has(id)) continue
      deleteFileRecord(id)
    }
  }

  const removeBotFiles = botId => {
    const owner = safeSegment(botId, '_op')
    for (const [token, rec] of [...refs.entries()]) {
      if (rec.botId === String(botId)) deleteRefRecord(token)
    }
    for (const [id, rec] of [...files.entries()]) {
      if (rec.botId === owner || rec.botId === String(botId)) deleteFileRecord(id)
    }
    const ownerDir = join(fDir, owner)
    try { rmSync(ownerDir, { recursive: true, force: true }) } catch {}
  }

  const listFiles = botId => {
    sweepExpiredFiles()
    const owner = botId === undefined ? undefined : safeSegment(botId, '_op')
    return [...files.values()]
      .filter(rec => owner === undefined || rec.botId === owner)
      .map(({ id, botId: bId, name, path, createdAt, expiresAt, kind }) => ({
        id,
        botId: bId,
        name,
        path,
        fileName: basename(path),
        createdAt,
        expiresAt,
        kind,
      }))
  }

  const listRefs = () => {
    sweepExpiredRefs()
    return [...refs.values()].map(({ token, name, botId, purpose, createdAt, expiresAt }) => ({
      ref: `${REF_PREFIX}${token}`,
      name,
      botId,
      purpose,
      createdAt,
      expiresAt,
    }))
  }

  const sweep = () => sweepExpiredRefs() + sweepExpiredFiles()

  const startSweeper = () => {
    if (timer) return
    timer = setInterval(() => {
      try { sweep() } catch {}
    }, SWEEP_INTERVAL_MS)
    timer.unref?.()
  }

  const dispose = () => {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  return {
    refsDir: rDir,
    filesDir: fDir,
    issueRef,
    consumeRef,
    consumeRefs,
    writeSecretFile,
    savePastedFile,
    ensureShellFileSync,
    cleanupShellFiles,
    removeBotFiles,
    restoreSecretFiles,
    saveAdmittedSecret,
    deleteAdmittedSecret,
    restoreAdmittedSecrets,
    hasActivePlaintext,
    sweepExpiredRefs,
    sweepExpiredFiles,
    sweep,
    listFiles,
    listRefs,
    startSweeper,
    dispose,
  }
}
