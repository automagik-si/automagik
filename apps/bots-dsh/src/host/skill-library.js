import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import { basename, join } from 'node:path'
import { compareFiles, findingDelta } from '../shared/skill-diff.js'
import { AUTOMATIC_SKILL_MODE, DEFAULT_SKILL_MODE, isSkillMode } from '../shared/skill-mode.js'
import { reservedCommandOf } from '../shared/reserved-commands.js'
import { hasOnlyHostPublicationLinks, publishHostFile, replaceFile, syncDirectory, syncFile } from './files.js'
import { checkSkill, parseSkillMd, SKILL_CHECK_FINGERPRINT } from './skill-check.js'
import { SKILL_CHECK_HISTORY } from './skill-check-version.js'
import { fileEntries, LIMITS, skillHash, skillName, textSkillMd } from './skill-library-rules.js'
import { DESCRIPTION_FAILED, PENDING_DESCRIPTION, withDescription, writeSkillDescription } from './skill-description.js'
import { runSkillReview } from './skill-review.js'
import { ARCHIVE_BASE64_MAX, ARCHIVE_INPUT_MAX, readSkillArchive, skillArchiveKind } from './skill-archive.js'
import { readSkillFolder } from './skill-folder.js'
import { removeSkillFolder, skillFolderPath, skillFolderStamp, verifySkillFolder, writeSkillFolder } from './skill-folders.js'
import { fetchSkillLink, parseSkillLink, validLinkSource } from './skill-link.js'
import { pathOrder, SKILL_MD, validateSkillTree } from './skill-tree.js'

const SKILL_READS = new Set(['skill-library', 'skill-library-get'])
const SKILL_WRITES = new Set(['skill-library-save', 'skill-library-delete', 'bot-skill-add', 'bot-skill-remove', 'bot-skill-mode'])
export const isSkillEndpoint = endpoint => SKILL_READS.has(endpoint) || SKILL_WRITES.has(endpoint)
export const SKILL_PERSON_ONLY = "Only the person adds or removes a Bot's skills, on the Skills screen and in Details."
const FILE_FORMAT = 'Choose a .md, .markdown or .txt file in UTF-8.'
const TOO_LARGE = 'The skill is over 64 KiB. Shorten it.'
const CHANGED = 'Its stored files are missing or changed; save the skill again.'
const CONFIRM = 'Review the warnings, then save again to confirm.'
const NO_MODEL = 'Not saved: every skill needs a model review, and no background model is available. Choose one in Settings, Background model, then try again.'
const REVIEW_FAILED = 'Not saved: the model review did not finish, and every skill needs one. Try again.'
const FALLBACK_FAILED = 'Not saved: the model review did not finish on the background model or on the Main Bot\'s model, and every skill needs one. Try again.'
const LEAD_CANNOT_REVIEW = 'Not saved: every skill needs a model review. The background model failed, and the Main Bot\'s agent cannot run it in a separate session without tools.'
const INJECTION = 'Not saved: prompt injection was found. A skill with prompt injection is never accepted.'
const HELD_INJECTION = 'Held: prompt injection was found. A skill with prompt injection is never accepted.'
const REVIEW_NEEDED = 'A model has not reviewed this skill yet. Review the stored skill to continue.'
const INCOMPLETE = 'Not saved: the security report is incomplete. Change the skill and try again.'
const REVIEW_BUSY = 'Another skill review is running. Try again.'
const PREVIEW_BUSY = 'Another skill preview is running. Try again.'
const PREVIEW_EXPIRED = 'This preview expired. Preview the skill again.'
const REPLACE_CHANGED = 'The skill changed since the preview. Preview it again.'
const REPLACE_REQUIRED = 'Replace this skill from a folder or an archive.'
const ARCHIVE_FORMAT = 'Choose a supported .zip or .tar.gz skill archive.'
const ARCHIVE_LARGE = 'The skill archive is over 6 MiB.'
const FOLDER_OWNER = 'Only the owner of this computer can read a folder on it. Upload a .zip or .tar.gz instead.'
const NOT_LINK = 'Only a skill made from a link can check for updates.'
const LINK_EDIT = 'A skill made from a link changes only through Check for update.'
const LINK_BUSY = 'Another link is being fetched. Wait for it to finish.'
const CHECK_CHANGED = 'The skill changed while it was checked. Check for update again.'
const APPLY_CHANGED = 'The skill changed since the check. Check for update again.'
const INVALID_OPERATION = 'Invalid Skills save operation.'
const PREVIEW_TTL = 15 * 60 * 1000
const PREVIEW_LIMIT = 4
const SAVE_RECOVERY_MS = PREVIEW_TTL
const SAVE_RECOVERY_MAX = 16
const HOLD_PREEXISTING_TYPED = true
const SNAPSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.json$/
const SNAPSHOT_TEMP = /^\.[A-Za-z0-9_-]+\.json\.[0-9a-f-]{36}\.tmp$/
const REVOKED = Symbol('worker snapshots revoked')
export const SKILL_REVIEW_KEY = 'skill-review.key'
export const SKILL_IMPORT_MARK = 'skill-library-imported'
const own = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined
const reject = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })
const notWritable = () => reject('This host can only read the team.', 'bot/read-only')
const owner = caller => caller?.role === 'owner' || caller?.role === 'admin'
const findingView = ({ rule, level, reason, line, path, area, detail }) =>
  ({ rule, level, reason, line, path, area, ...(detail === undefined ? {} : { detail }), injection: area === 'prompt-injection' })
const modelFindingView = finding => ({ ...finding, injection: finding.area === 'prompt-injection' })
const hashJson = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const equalMac = (left, right) => typeof left === 'string' && /^[a-f0-9]{64}$/.test(left) &&
  timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
const findingKey = finding => JSON.stringify(findingView(finding))
const uniqueFindings = findings => [...new Map(findings.map(finding => [findingKey(finding), finding])).values()]
const checkFindings = check => uniqueFindings([...check.findings, ...check.injection]).map(findingView)
const uniqueModelFindings = findings => [...new Map(findings.map(finding => [JSON.stringify(finding), finding])).values()]
const reportFindings = (check, model) => [...checkFindings(check), ...uniqueModelFindings(model).map(modelFindingView)]

function treeReportFindings(check, { review, blocked = [] }) {
  // The review preserves occurrences. Durable block evidence adds findings
  // that may be missing from this review, including after an interruption.
  const model = review?.findings ?? []
  const seen = new Set(model.map(finding => JSON.stringify(finding)))
  return [...checkFindings(check), ...model.map(modelFindingView),
    ...blocked.filter(finding => !seen.has(JSON.stringify(finding))).map(modelFindingView)]
}

export function mergeSkillChecks(raw, delivered) {
  return { ...raw, verdict: [raw.verdict, delivered.verdict].includes('block') ? 'block'
    : [raw.verdict, delivered.verdict].includes('warn') ? 'warn' : 'pass',
  findings: uniqueFindings([...raw.findings, ...delivered.findings]),
  injection: uniqueFindings([...raw.injection, ...delivered.injection]),
  truncated: raw.truncated || delivered.truncated,
  counts: { block: raw.counts.block + delivered.counts.block, warn: raw.counts.warn + delivered.counts.warn } }
}

function checkOf(name, bytes, parsed, entries = [{ path: SKILL_MD, bytes }]) {
  const scan = file => checkSkill([{ path: SKILL_MD, bytes: file }], { expectedName: name })
  const raw = checkSkill(entries, { expectedName: name })
  if (!parsed.ok || typeof parsed.description !== 'string') return raw
  // A file can encode a character in its frontmatter that is literal in the catalog.
  const delivered = textSkillMd({ name, description: parsed.description, content: parsed.body })
  if (bytes.equals(delivered)) return raw
  return mergeSkillChecks(raw, scan(delivered))
}
const describedEntries = (entries, line) => entries.map(entry =>
  entry.path === SKILL_MD ? { ...entry, bytes: withDescription(entry.bytes, line) } : entry)
const pendingEntries = entries => describedEntries(entries, PENDING_DESCRIPTION)
const pendingHash = document => document
  ? skillHash(pendingEntries(document.entries ?? [{ path: SKILL_MD, bytes: document.bytes }])) : null
const checkView = check => JSON.stringify([check.verdict, check.truncated, check.injection, checkFindings(check),
  check.uses, check.counts])

function describedDocument(name, document, line, tree) {
  const entries = describedEntries(document.entries, line)
  if (tree) return treeDocument(name, entries)
  const { bytes } = entries[0]
  const parsed = parseSkillMd(bytes)
  return { bytes, parsed, check: checkOf(name, bytes, parsed), entries,
    frontmatter: document.frontmatter === undefined ? undefined : fromUtf8(bytes) }
}

const validDescription = value => typeof value === 'string' && value.trim() !== '' &&
  [...value].length <= 200 && !/[\r\n\u0085\u2028\u2029]/u.test(value)
const wellFormed = value => typeof value === 'string' && Buffer.from(value).toString('utf8') === value
const fromUtf8 = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
const sourceFile = name => typeof name === 'string' && name.length <= 255 && basename(name) === name &&
  !/[\\\p{Cc}\p{Cf}]/u.test(name) && /\.(?:md|markdown|txt)$/i.test(name)
const treeSource = kind => kind === 'folder' || kind === 'archive'
const filesSource = kind => treeSource(kind) || kind === 'link'
const sourceLabel = value => wellFormed(value) && value.length > 0 && Buffer.byteLength(value) <= 255 &&
  value !== '.' && value !== '..' && !/[/\\\p{Cc}\p{Cf}]/u.test(value)
const archiveName = name => sourceLabel(name) && skillArchiveKind(name)

function archiveBytes(body) {
  if (!archiveName(body.fileName) || typeof body.fileBytes !== 'string') throw reject(ARCHIVE_FORMAT)
  if (body.fileBytes.length > ARCHIVE_BASE64_MAX) throw reject(ARCHIVE_LARGE)
  const bytes = Buffer.from(body.fileBytes, 'base64')
  if (bytes.length > ARCHIVE_INPUT_MAX) throw reject(ARCHIVE_LARGE)
  if (bytes.toString('base64') !== body.fileBytes) throw reject(ARCHIVE_FORMAT)
  return bytes
}

function treeDocument(name, entries, checks) {
  const bytes = entries.find(entry => entry.path === SKILL_MD).bytes
  const parsed = parseSkillMd(bytes)
  const key = checks && JSON.stringify([name, SKILL_CHECK_FINGERPRINT, skillHash(entries)])
  let check = checks?.get(key)
  if (!check) {
    check = checkOf(name, bytes, parsed, entries)
    checks?.set(key, check)
    if (checks?.size > 64) checks.delete(checks.keys().next().value)
  }
  const frontmatter = fromUtf8(bytes)
  return { bytes, entries, parsed, check, frontmatter }
}

function treeManifest(entries, check) {
  const scripts = check.uses.scripts.map(({ path, interpreter }) => ({ path, interpreter }))
  const scriptPaths = new Set(scripts.map(script => script.path))
  const references = entries.filter(entry => entry.path.startsWith('references/')).map(entry => entry.path)
  const tree = entries.map(({ path, bytes }) => ({ path, size: bytes.length,
    kind: path === SKILL_MD ? 'skill' : scriptPaths.has(path) ? 'script' : path.startsWith('references/') ? 'reference' : 'other' }))
  return { tree, scripts, references }
}

function diffEntries(entries) {
  const bytes = new Map(entries.map(entry => [entry.path, entry.bytes]))
  return fileEntries(entries).map(entry => ({ ...entry, bytes: bytes.get(entry.path) }))
}

function changes(before, after, identify = value => value) {
  const prior = new Set(before.map(identify))
  const next = new Set(after.map(identify))
  return { new: after.filter(value => !prior.has(identify(value))), gone: before.filter(value => !next.has(identify(value))) }
}

function linkOperation(body) {
  if (body.preview === true && body.source === 'link') return 'link-preview'
  if (body.update === 'check' || body.update === 'apply') return body.update
}

function storedTree(name, record, checks) {
  const { source } = record
  if (typeof record.frontmatter !== 'string' || Buffer.byteLength(record.frontmatter) > LIMITS.skillMd ||
      !wellFormed(record.frontmatter) || !Array.isArray(record.files) ||
      record.files.length >= LIMITS.files ||
      (source.kind === 'folder' && !sourceLabel(source.folderName)) ||
      (source.kind === 'archive' && !archiveName(source.fileName)) ||
      (source.kind === 'link' && !validLinkSource(source))) return
  const entries = [{ path: SKILL_MD, bytes: Buffer.from(record.frontmatter) }]
  let total = entries[0].bytes.length
  let last
  for (const file of record.files) {
    if (!file || typeof file.path !== 'string' || file.path === SKILL_MD || typeof file.text !== 'string' ||
        (last !== undefined && pathOrder(last, file.path) >= 0)) return
    const size = Buffer.byteLength(file.text)
    total += size
    if (size > LIMITS.file || total > LIMITS.total || !wellFormed(file.text)) return
    last = file.path
    entries.push({ path: file.path, bytes: Buffer.from(file.text) })
  }
  try { validateSkillTree(entries) } catch { return }
  const document = treeDocument(name, entries, checks)
  const { parsed, check } = document
  return { ...document, valid: parsed.ok && parsed.name === name && parsed.description === record.description &&
    parsed.body === record.content && check.hash === record.hash }
}

function assignments(list, skills) {
  const active = new Map()
  if (!Array.isArray(list)) return active
  for (const item of list) {
    const name = typeof item === 'string' ? item : item?.name
    if (!skills.has(name)) continue
    const mode = item?.mode === AUTOMATIC_SKILL_MODE && !active.has(name)
      ? AUTOMATIC_SKILL_MODE : DEFAULT_SKILL_MODE
    active.set(name, mode)
  }
  return active
}

const asList = active => [...active].map(([name, mode]) => ({ name, mode }))
const assignmentKeys = list => new Map((Array.isArray(list) ? list : [])
  .filter(item => typeof item?.assignment === 'string').map(item => [item.name, item.assignment]))
const storedAssignments = (active, keys) => asList(active).map(row => keys.has(row.name)
  ? { ...row, assignment: keys.get(row.name) } : row)
const activeAssignments = (data, skills, id) =>
  asList(assignments(own(data.active, id), skills)).filter(({ name }) => !skills.get(name).held)

const singleEntry = bytes => [{ path: SKILL_MD, bytes }]

function documentOf(name, body, earlier) {
  if (![undefined, 'text', 'file'].includes(body.source)) throw reject(FILE_FORMAT)
  if (body.source === 'file' && body.fileBytes === undefined && body.edit !== true) throw reject(FILE_FORMAT)
  let content = body.content
  const originalHashes = []
  if (body.source === 'file' && body.fileBytes !== undefined) {
    if (!sourceFile(body.fileName) || typeof body.fileBytes !== 'string') throw reject(FILE_FORMAT)
    if (body.fileBytes.length > Math.ceil(LIMITS.skillMd / 3) * 4) throw reject(TOO_LARGE)
    const raw = Buffer.from(body.fileBytes, 'base64')
    if (raw.length > LIMITS.skillMd) throw reject(TOO_LARGE)
    if (raw.toString('base64') !== body.fileBytes) throw reject(FILE_FORMAT)
    originalHashes.push(skillHash(singleEntry(raw)))
    try { content = fromUtf8(raw) } catch { throw reject(FILE_FORMAT) }
    if (/^\ufeff?---\r?(?:\n|$)/.test(content)) {
      return { bytes: raw, frontmatter: content, originalHashes }
    }
  }
  if (typeof content === 'string' && Buffer.byteLength(content) > LIMITS.skillMd) throw reject(TOO_LARGE)
  if (!wellFormed(content)) throw reject(FILE_FORMAT)
  // Older saves checked the canonical document with the caller's description.
  // Use that description only to locate a durable block.
  if (validDescription(body.description) && body.description.length <= 200) {
    const legacy = textSkillMd({ name, description: body.description, content })
    originalHashes.push(skillHash(singleEntry(legacy)))
  }
  if (earlier?.frontmatter !== undefined && body.fileBytes === undefined && body.source !== 'text') {
    if (content === earlier.parsed.body) return { bytes: earlier.bytes, frontmatter: earlier.frontmatter,
      originalHashes }
    const header = /^\ufeff?---\r?\n[\s\S]*?\n---(?:\r?\n|$)/.exec(earlier.frontmatter)[0].trimEnd()
    const bytes = Buffer.from(`${header}\n\n${content}\n`)
    return { bytes, frontmatter: fromUtf8(bytes), originalHashes }
  }
  return { bytes: textSkillMd({ name, description: PENDING_DESCRIPTION, content }), originalHashes }
}

function checkFailure(check) {
  const first = check.findings.find(finding => finding.level === 'block')
  const reason = first?.reason ?? 'The deterministic check blocked this skill.'
  const line = first?.line ?? 1
  const help = first?.rule.startsWith('secret-') || first?.rule === 'endpoint-credential'
    ? 'Name the key in the skill and set its value in Apps or Secrets.' : 'Change the text and save again.'
  const location = first?.path && first.path !== SKILL_MD ? `${first.path}, line ${line}` : `line ${line}`
  return Object.assign(reject(`Not saved: ${reason} (${location}). ${help}`), { auditReason: `${first?.rule ?? 'blocked'} line ${line}` })
}

function storedDocument(name, record, checks) {
  if (!record || record.name !== name || reservedCommandOf(name) ||
      !validDescription(record.description) || !wellFormed(record.content) ||
      !record.source) return
  if (filesSource(record.source.kind)) return storedTree(name, record, checks)
  if (!['text', 'file'].includes(record.source.kind)) return
  if (record.source.kind === 'file' && !sourceFile(record.source.fileName)) return
  const bytes = record.frontmatter === undefined ? textSkillMd(record)
    : record.source.kind === 'file' && wellFormed(record.frontmatter) ? Buffer.from(record.frontmatter) : undefined
  if (!bytes || bytes.length > LIMITS.skillMd) return
  const parsed = parseSkillMd(bytes)
  const check = checkOf(name, bytes, parsed)
  const valid = parsed.ok && parsed.name === name && parsed.description === record.description &&
    parsed.body === record.content && check.hash === record.hash
  return { bytes, parsed, check, valid, frontmatter: record.frontmatter }
}

const stat = path => fs.lstatSync(path, { throwIfNoEntry: false })
const owned = info => process.getuid === undefined || info.uid === process.getuid()
const privateMode = info => process.platform === 'win32' || !(info.mode & 0o077)
const safeFile = info => info?.isFile() && info.nlink === 1 && privateMode(info) && owned(info)
const safeDir = info => info?.isDirectory() && privateMode(info) && owned(info)
const sameInode = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino
const fileStamp = info => info && [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')

export function install(rt, { holdPreexistingTyped = HOLD_PREEXISTING_TYPED, platform = process.platform, linkTransport } = {}) {
  const root = join(rt.home, 'skill-library')
  const path = join(root, 'library.json')
  const auditPath = join(root, 'audit.jsonl')
  const keyPath = join(rt.home, SKILL_REVIEW_KEY)
  const importMark = join(rt.home, SKILL_IMPORT_MARK)
  const workerSkills = join(rt.home, 'skills')
  const workerSnapshots = join(workerSkills, '.bots')
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
  const windows = platform === 'win32'
  const confirmationKey = randomBytes(32)
  let queue = Promise.resolve()
  let cache
  let published
  let pending = false
  let publicationWarnings = new Set()
  const rememberedNames = new Set()
  const botRemovals = new Map()
  const saves = new Map()
  const completedSaves = new Map()
  const previewJobs = new Map()
  const previews = new Map()
  const epochs = new Map()
  const treeChecks = new Map()
  const folderProofs = new Map()
  const folderWarnings = new Set()
  let previewing = false
  let fetchingLink = false
  let reviewing
  const epoch = name => epochs.get(name) ?? 0
  const bumpEpoch = name => epochs.set(name, epoch(name) + 1)
  const serial = task => {
    const run = queue.then(task)
    queue = run.catch(() => {})
    return run
  }

  function directory(create = false) {
    if (create) {
      try { fs.mkdirSync(root, { mode: 0o700 }) } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    const info = stat(root)
    if (info && !safeDir(info)) throw reject('The Skills library folder is unavailable.', 'bot/refused')
    return info
  }

  function hostKey(create = false) {
    if (create && !stat(keyPath)) {
      try { publishHostFile(keyPath, randomBytes(32)) }
      catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    const before = stat(keyPath)
    if (before && (!before.isFile() || !privateMode(before) || !owned(before) ||
        !hasOnlyHostPublicationLinks(keyPath, before))) throw notWritable()
    let fd
    try {
      fd = fs.openSync(keyPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    try {
      const info = fs.fstatSync(fd)
      if (!info.isFile() || !sameInode(info, before) || !privateMode(info) || !owned(info) ||
          !hasOnlyHostPublicationLinks(keyPath, info) || info.size !== 32) throw notWritable()
      return fs.readFileSync(fd)
    } finally { fs.closeSync(fd) }
  }

  const mac = (key, ...value) => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex')
  // An older review seal cannot establish provider-observed completion.
  const attestation = (key, review) => mac(key, 'review-v3', hashJson(review))
  const acceptance = (key, record, fingerprint, digest, findingsDigest) =>
    mac(key, 'accept-v2', record.name, record.source, record.hash, fingerprint, digest, findingsDigest)
  const verifies = (key, hash, review, seal) => key && review?.status === 'done' && review.hash === hash &&
    Array.isArray(review.findings) && equalMac(seal, attestation(key, review))
  const cachedReview = (data, hash, key) => {
    const entry = own(data.reviews, hash)
    if (verifies(key, hash, entry?.review, entry?.seal)) return entry.review
  }
  const blockFor = (data, hash, key) => {
    const entry = own(data.reviewBlocks, hash)
    if (key && Array.isArray(entry?.findings) &&
        equalMac(entry.seal, mac(key, 'injection-v1', hash, hashJson(entry.findings)))) return entry.findings
  }
  function blockedDocument(data, key, hash, originalHashes = [], review) {
    for (const candidate of [hash, ...originalHashes, review?.reviewedHash]) {
      if (!candidate) continue
      const blocked = blockFor(data, candidate, key)
      if (blocked) return blocked
    }
  }

  function checkedRecord(name, record, data, key) {
    const link = record?.source?.kind === 'link'
    if (link && !validLinkSource(record.source)) return { name, held: CHANGED }
    const tree = link ? { source: record.source, checkable: true }
      : treeSource(record?.source?.kind) ? { source: { kind: record.source.kind } } : {}
    const document = storedDocument(name, record, treeChecks)
    if (!document) return { name, held: CHANGED, ...tree }
    const { check, parsed, valid } = document
    const review = verifies(key, check.hash, record.review, record.reviewSeal) ? record.review : undefined
    if (check.injection.length || blockedDocument(data, key, check.hash, undefined, review)) {
      return { name, held: HELD_INJECTION, ...tree }
    }
    if (check.verdict === 'block') return { name, held: checkFailure(check).message, ...tree }
    if (!valid) return { name, held: CHANGED, ...tree }
    if (review?.findings.some(finding => finding.area === 'prompt-injection')) return { name, held: HELD_INJECTION, ...tree }
    // An old import copied the library verbatim. Only a proof bound to this home
    // and record can establish local origin for a typed record from checker 1 or 2.
    const stamp = record.check
    const legacy = !holdPreexistingTyped && key && !stat(importMark) &&
      record.source.kind === 'text' && record.review === undefined &&
      record.reviewSeal === undefined && (stamp?.version === 1 || stamp?.version === 2) &&
      SKILL_CHECK_HISTORY[stamp.version] === stamp.fingerprint &&
      check.verdict === 'pass' && equalMac(record.localProvenance, mac(key, 'local-legacy-v1',
        fs.realpathSync(rt.home), name, check.hash, stamp.fingerprint))
    const digest = review && hashJson(review)
    const needsConfirm = review && (check.verdict === 'warn' || review.findings.length) &&
      (record.accepted !== check.hash || record.acceptedReview !== digest ||
        !equalMac(record.acceptanceSeal, acceptance(key, record, check.fingerprint, digest,
          hashJson(reportFindings(check, review.findings)))))
    const held = check.truncated ? INCOMPLETE : !review && !legacy ? REVIEW_NEEDED
      : needsConfirm ? CONFIRM : undefined
    const current = record.check?.version === check.version && record.check?.fingerprint === check.fingerprint
    const source = record.source.kind === 'folder' ? { kind: 'folder', folderName: record.source.folderName }
      : record.source.kind === 'text' ? { kind: 'text' } : { kind: record.source.kind, fileName: record.source.fileName }
    return { name, description: parsed.description, content: parsed.body, hash: check.hash, source,
      ...(link ? tree : {}),
      check: { version: check.version, fingerprint: check.fingerprint, verdict: check.verdict,
        ranAt: current && Number.isFinite(record.check?.ranAt) ? record.check.ranAt : Date.now(),
        findings: checkFindings(check), truncated: check.truncated, counts: check.counts },
      ...(review ? { review } : {}), ...(held ? { held } : {}),
      ...(document.entries && !held ? treeManifest(document.entries, check) : {}),
      ...(held === REVIEW_NEEDED || held === CONFIRM ? { reviewHash: check.hash } : {}) }
  }

  function readSnapshot(fresh = false) {
    const rootInfo = directory()
    const info = rootInfo && stat(path)
    const stamp = fileStamp(info)
    const trust = JSON.stringify([fileStamp(stat(keyPath)), fileStamp(stat(importMark))])
    const generation = JSON.stringify(rt.teamGeneration())
    if (!fresh && cache && cache.stamp === stamp && cache.trust === trust && cache.generation === generation) return cache
    let data = { version: 1, skills: {}, active: {} }
    if (info) {
      if (!safeFile(info)) throw reject('The Skills library file is unavailable.', 'bot/refused')
      const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
      try {
        const opened = fs.fstatSync(fd)
        if (!safeFile(opened) || fileStamp(opened) !== stamp) throw notWritable()
        try { data = JSON.parse(fromUtf8(fs.readFileSync(fd))) } catch {
          throw reject('The Skills library file is unavailable.', 'bot/refused')
        }
        if (fileStamp(fs.fstatSync(fd)) !== stamp || !sameInode(rootInfo, directory())) throw notWritable()
      } finally { fs.closeSync(fd) }
      if (data?.version !== 1 || !data.skills || Array.isArray(data.skills) || typeof data.skills !== 'object'
          || !data.active || Array.isArray(data.active) || typeof data.active !== 'object') {
        throw reject('The Skills library file is unavailable.', 'bot/refused')
      }
    }
    const key = hostKey()
    const skills = new Map(Object.entries(data.skills).filter(([name]) => skillName(name))
      .map(([name, record]) => [name, checkedRecord(name, record, data, key)]))
    cache = { data, stamp, trust, generation, skills }
    return cache
  }

  const publicationKey = ({ stamp, trust, generation }) => JSON.stringify([stamp, trust, generation])

  function snapshot(fresh = false) {
    try {
      const result = readSnapshot(fresh)
      if (publicationKey(result) !== published) queuePublish()
      return result
    } catch (error) {
      if (published !== REVOKED) queuePublish()
      throw error
    }
  }

  function snapshotDirectory(create, authority) {
    const inspect = path => {
      const info = stat(path)
      if (info && (!info.isDirectory() || !owned(info) || (!windows && !privateMode(info)))) {
        throw new Error('The worker snapshot folder is unavailable')
      }
      return info
    }
    const ensure = (path, check) => {
      const info = inspect(path)
      if (info || !create) return info
      check()
      try { fs.mkdirSync(path, { mode: 0o700 }) } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      const created = inspect(path)
      if (!created) throw new Error('The worker snapshot folder disappeared during creation')
      return created
    }
    const parent = ensure(workerSkills, authority)
    if (!parent) return
    const checkParent = () => {
      if (!sameInode(parent, inspect(workerSkills))) throw notWritable()
      authority()
    }
    const dir = ensure(workerSnapshots, checkParent)
    if (!dir) return
    return () => {
      checkParent()
      if (!sameInode(dir, inspect(workerSnapshots))) throw notWritable()
      authority()
    }
  }

  const singleRegular = info => info?.isFile() && owned(info) && info.nlink === 1
  const readOnlyFile = info => !(info.mode & 0o200)
  const snapshotFile = info => singleRegular(info) && (windows ? readOnlyFile(info) : (info.mode & 0o777) === 0o444)

  function matchesSnapshot(path, info, bytes) {
    if (!snapshotFile(info) || info.size !== bytes.length) return false
    let fd
    try {
      fd = fs.openSync(path, readFlags)
      const opened = fs.fstatSync(fd)
      if (!snapshotFile(opened) || !sameInode(info, opened)) return false
      const sameBytes = bytes.equals(fs.readFileSync(fd))
      const live = stat(path)
      return sameBytes && snapshotFile(live) && fileStamp(live) === fileStamp(opened)
    } catch { return false }
    finally { if (fd !== undefined) fs.closeSync(fd) }
  }

  function verifyEntry(path, expected, check) {
    const current = stat(path)
    if (!sameInode(expected, current)) throw new Error('A worker snapshot entry changed')
    check()
    return current
  }

  function makeSnapshotWritable(path, info, check) {
    const fd = fs.openSync(path, readFlags)
    try {
      const opened = fs.fstatSync(fd)
      if (!singleRegular(opened) || !sameInode(info, opened) ||
          !singleRegular(verifyEntry(path, opened, check))) throw new Error('A worker snapshot entry changed')
      fs.fchmodSync(fd, 0o644)
      const changed = fs.fstatSync(fd)
      if (readOnlyFile(changed)) throw new Error('A worker snapshot is still read-only')
    } finally { fs.closeSync(fd) }
  }

  function removeSnapshot(path, info, check) {
    const live = verifyEntry(path, info, check)
    if (!live) return
    if (!live.isFile() && !live.isSymbolicLink()) throw new Error('A worker snapshot entry is neither a file nor a link')
    if (windows && live.isFile() && readOnlyFile(live)) {
      // libuv may clear the read-only attribute while unlinking on Windows.
      if (!singleRegular(live)) throw new Error('Cannot safely remove a read-only worker snapshot with an unverified inode')
      makeSnapshotWritable(path, live, check)
      const changed = verifyEntry(path, live, check)
      if (!singleRegular(changed) || readOnlyFile(changed)) throw new Error('A worker snapshot entry changed')
    }
    fs.unlinkSync(path)
  }

  async function replaceSnapshot(name, bytes, check) {
    check()
    const path = join(workerSnapshots, name)
    const before = stat(path)
    if (matchesSnapshot(path, before, bytes)) return
    const temp = join(workerSnapshots, `.${name}.${randomUUID()}.tmp`)
    let created
    let revoke = true
    try {
      check()
      const fd = fs.openSync(temp, 'wx', 0o600)
      try {
        created = fs.fstatSync(fd)
        if (!singleRegular(created) || !singleRegular(verifyEntry(temp, created, check))) {
          throw new Error('A worker snapshot temp entry changed')
        }
        fs.writeFileSync(fd, bytes)
        if (!singleRegular(fs.fstatSync(fd)) || !singleRegular(verifyEntry(temp, created, check))) {
          throw new Error('A worker snapshot temp entry changed')
        }
        fs.fchmodSync(fd, 0o444)
      } finally { fs.closeSync(fd) }
      const verify = () => {
        if (!snapshotFile(verifyEntry(temp, created, check))) throw new Error('A worker snapshot temp entry changed')
        verifyEntry(path, before, check)
      }
      const live = verifyEntry(path, before, check)
      if (windows && singleRegular(live) && readOnlyFile(live)) {
        revoke = false
        makeSnapshotWritable(path, live, check)
        revoke = true
      }
      await replaceFile(temp, path, verify, { platform, rename: (from, to) => {
        verify()
        fs.renameSync(from, to)
      } })
    } catch (error) {
      if (revoke) removeSnapshot(path, before, check)
      throw error
    } finally {
      if (created && stat(temp)) removeSnapshot(temp, created, check)
    }
  }

  function snapshotNamesAreCaseSensitive(name, check) {
    const stem = join(workerSnapshots, `.${name}.${randomUUID()}`)
    const temp = stem + '.tmp'
    let created
    try {
      check()
      const fd = fs.openSync(temp, 'wx', 0o600)
      try {
        const info = fs.fstatSync(fd)
        if (!info.ino || !singleRegular(info)) throw new Error('A worker snapshot probe has no verified identity')
        created = info
        const alternate = stat(stem + '.TMP')
        if (!singleRegular(verifyEntry(temp, created, check)) ||
            (alternate && (!singleRegular(alternate) || !sameInode(created, alternate)))) {
          throw new Error('A worker snapshot probe entry changed')
        }
        return alternate === undefined
      } finally { fs.closeSync(fd) }
    } finally {
      if (created) removeSnapshot(temp, created, check)
    }
  }

  async function publishWorkerSnapshots(generation) {
    published = undefined
    const authority = () => {
      authorizedGeneration(generation)
      if (rt.holdsLock?.() === false) throw notWritable()
    }
    const warnings = new Set()
    const warn = error => {
      const reason = error.code ?? error.message
      if (!warnings.has(reason) && !publicationWarnings.has(reason)) rt.warn?.('Worker skill snapshots: %s', error)
      warnings.add(reason)
    }
    try {
      authority()
      let input
      try { input = readSnapshot(true) } catch (error) { warn(error) }
      const rosterNames = Object.keys(rt.state?.bots ?? {}).map(id => id + '.json').filter(name => SNAPSHOT_NAME.test(name))
      const wanted = new Map()
      if (input) {
        const { data, skills } = input
        for (const id of Object.keys(data.active)) {
          if (!rt.botOf(id)) continue
          const entries = activeAssignments(data, skills, id).map(({ name, mode }) => {
            const { hash, description } = skills.get(name)
            return { name, mode, hash, ...(mode === AUTOMATIC_SKILL_MODE ? { description } : {}) }
          })
          if (!entries.length) continue
          const name = id + '.json'
          if (!SNAPSHOT_NAME.test(name)) {
            warn(new Error('A Bot ID cannot be used as a worker snapshot filename'))
            continue
          }
          wanted.set(name, Buffer.from(JSON.stringify({ version: 1, botId: id, skills: entries }, null, 2) + '\n'))
        }
      }
      const check = snapshotDirectory(wanted.size > 0, authority)
      let failed = false
      const recordFailure = error => {
        if (error.code === 'bot/read-only') throw error
        failed = true
        warn(error)
      }
      if (check) {
        check()
        let names
        try {
          names = new Set(fs.readdirSync(workerSnapshots).filter(name => SNAPSHOT_NAME.test(name) || SNAPSHOT_TEMP.test(name)))
          rememberedNames.clear()
          for (const name of names) if (SNAPSHOT_NAME.test(name)) rememberedNames.add(name)
        } catch (error) {
          recordFailure(error)
          // A search-only directory can still allow revocation by name.
          names = new Set([...rememberedNames, ...rosterNames])
          for (const id of Object.keys(input?.data.active ?? {})) {
            const name = id + '.json'
            if (SNAPSHOT_NAME.test(name)) names.add(name)
          }
        }
        const byFoldedName = new Map()
        for (const name of rosterNames) {
          const folded = name.toLowerCase()
          const group = byFoldedName.get(folded)
          if (group) group.push(name)
          else byFoldedName.set(folded, [name])
        }
        const collisions = [...byFoldedName.values()].filter(group => group.length > 1)
        const probe = collisions.flat().find(name => wanted.has(name))
        let distinct = false
        if (probe) {
          try { distinct = snapshotNamesAreCaseSensitive(probe, check) } catch (error) { recordFailure(error) }
          if (!distinct) warn(new Error('Worker snapshot filenames are ambiguous in this directory'))
        }
        for (const group of collisions) {
          for (const name of group) {
            if (!distinct) wanted.delete(name)
            names.add(name)
          }
        }
        for (const name of names) {
          if (wanted.has(name)) continue
          if (SNAPSHOT_NAME.test(name)) rememberedNames.add(name)
          const path = join(workerSnapshots, name)
          try {
            removeSnapshot(path, stat(path), check)
            rememberedNames.delete(name)
          } catch (error) { recordFailure(error) }
        }
        for (const [name, bytes] of wanted) {
          rememberedNames.add(name)
          try { await replaceSnapshot(name, bytes, check) } catch (error) { recordFailure(error) }
        }
      }
      reconcileSkillFolders(input, authority, recordFailure)
      authority()
      if (!failed) published = input ? publicationKey(input) : REVOKED
    } catch (error) {
      if (error.code !== 'bot/read-only') warn(error)
    } finally { publicationWarnings = warnings }
  }

  function queuePublish() {
    if (pending) return
    pending = true
    void serial(async () => {
      try { await rt.load?.() } finally { pending = false }
      await publishWorkerSnapshots(rt.teamGeneration())
    }).catch(error => rt.warn?.('Worker skill snapshots could not load the team: %s', error))
  }

  function audit(action, body, caller, outcome, reason) {
    try {
      const { name, id } = body ?? {}
      const rootInfo = directory(true)
      const fd = fs.openSync(auditPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND |
        (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0), 0o600)
      try {
        if (!safeFile(fs.fstatSync(fd)) || !sameInode(rootInfo, directory())) return
        const target = skillName(name) ? name : typeof id === 'string' && rt.botOf(id) ? id : null
        fs.writeFileSync(fd, JSON.stringify({ time: Date.now(), action, target, caller, outcome, reason }) + '\n')
      } finally { fs.closeSync(fd) }
    } catch { rt.warn?.('Skills audit could not be written') }
  }

  function auditReviewRefusal(name, identity, generation, { why, review }) {
    authorizedGeneration(generation)
    const reason = why === 'review-failed' && review?.why ? `review-failed:${review.why}` : why ?? 'deterministic'
    audit('skill-library-save', { name }, identity, 'refused',
      review?.via === 'fallback' ? `${reason}:fallback:${review.fallbackFrom}` : reason)
  }

  function descriptionRefusal(view, decision, why, name, identity, generation, findings = decision.findings) {
    authorizedGeneration(generation)
    audit('skill-library-save', { name }, identity, 'refused', 'description-failed:' + why)
    return { ...view, ...saveView({ ...decision, decision: 'refuse', message: DESCRIPTION_FAILED }, findings) }
  }

  const reviewDone = review => review?.via === 'fallback' ? `review-done:fallback:${review.fallbackFrom}` : 'review-done'

  async function write(data, generation, before, durable = false) {
    const assertOwner = () => {
      if (rt.readOnly() !== undefined || !rt.sameTeam(generation) || rt.teamCurrent?.() === false) throw notWritable()
    }
    assertOwner()
    const rootInfo = directory(true)
    const verify = () => {
      assertOwner()
      if (!sameInode(rootInfo, directory()) || fileStamp(stat(path)) !== before) throw notWritable()
    }
    const temp = join(root, `library-${randomUUID()}.tmp`)
    let attempted = false
    try {
      fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      if (durable) await syncFile(temp)
      verify()
      attempted = true
      await replaceFile(temp, path, verify, { rename: fs.renameSync })
      if (durable) await syncDirectory(root)
    } finally {
      try {
        if (sameInode(rootInfo, directory())) fs.rmSync(temp, { force: true })
      } finally {
        cache = undefined
        if (attempted) await publishWorkerSnapshots(generation)
      }
    }
    rt.dropUnavailableWorkerTools?.()
  }

  function reviewReceipt(check, reviewDigest, findingsDigest, identity, generation, confirmationSource) {
    const scope = confirmationSource === undefined ? [] : [confirmationSource]
    return mac(confirmationKey, 'confirm-v2', identity, generation, check.hash, check.fingerprint,
      reviewDigest, findingsDigest, ...scope)
  }

  function decisionOf(check, review, blocked, identity, generation, confirmationSource) {
    const findings = reportFindings(check, [...(review?.findings ?? []), ...(blocked ?? [])])
    const reviewDigest = review?.status === 'done' ? hashJson(review) : null
    const findingsDigest = hashJson(findings)
    const out = { findings, findingsDigest, review, reviewDigest, blocked,
      truncated: check.truncated || review?.why === 'overflow', counts: check.counts }
    if (check.injection.length || blocked || findings.some(finding => finding.injection)) {
      return { ...out, decision: 'refuse', why: 'injection', message: INJECTION }
    }
    if (check.verdict === 'block') return { ...out, decision: 'block', message: checkFailure(check).message }
    if (check.truncated) return { ...out, decision: 'refuse', why: 'incomplete', message: INCOMPLETE }
    if (review?.status !== 'done') {
      if (review?.lead === 'unsupported' || (review?.via === 'fallback' && review.why === 'unavailable')) {
        return { ...out, decision: 'refuse', why: 'review-failed', message: LEAD_CANNOT_REVIEW }
      }
      if (review?.via === 'fallback') return { ...out, decision: 'refuse', why: 'review-failed', message: FALLBACK_FAILED }
    }
    if (review?.status === 'none') return { ...out, decision: 'refuse', why: 'no-model', message: NO_MODEL }
    if (review?.status !== 'done') return { ...out, decision: 'refuse', why: 'review-failed', message: REVIEW_FAILED }
    if (!findings.length) return { ...out, decision: 'accept' }
    return { ...out, decision: 'confirm',
      receipt: reviewReceipt(check, reviewDigest, findingsDigest, identity, generation, confirmationSource) }
  }

  function finalDecision(document0, decision0, line, { name, tree, identity, generation, data, key }) {
    const document = describedDocument(name, document0, line, tree)
    if (checkView(document.check) !== checkView(document0.check) || document.parsed.description !== line) {
      return { failed: 'check' }
    }
    // The model reviewed the placeholder form. Seal the resulting decision
    // for the stored bytes only after the generated line passes the same check.
    const review = { ...decision0.review, hash: document.check.hash, reviewedHash: document0.check.hash }
    const decision = decisionOf(document.check, review, blockFor(data, document.check.hash, key), identity, generation)
    return { document, decision }
  }

  function rememberReview(data, review, seal) {
    const { hash } = review
    const reviews = { ...data.reviews, [hash]: { review, seal } }
    const retained = new Set(Object.values(data.skills).map(record => record?.hash))
    const recent = Object.keys(reviews).filter(other => !retained.has(other) && other !== hash)
      .sort((a, b) => (reviews[b]?.review?.at ?? 0) - (reviews[a]?.review?.at ?? 0))
    for (const other of recent.slice(retained.has(hash) ? 50 : 49)) delete reviews[other]
    return { ...data, reviews }
  }

  async function reviewSkill({ name, entries, check, originalHashes, caller }) {
    const { identity, generation } = caller
    const ensureCurrent = () => authorizedGeneration(generation)
    ensureCurrent()
    const ownedEntries = entries.map(({ path, bytes }) => ({ path, bytes: Buffer.from(bytes) }))
    if (skillHash(ownedEntries) !== check.hash) throw reject(CHANGED, 'bot/refused')
    const { data } = snapshot(true)
    const key = hostKey()
    const known = cachedReview(data, check.hash, key)
    const blocked = blockedDocument(data, key, check.hash, originalHashes, known)
    const prior = decisionOf(check, known, blocked, identity, generation)
    if (blocked || known || check.injection.length || check.verdict === 'block' || check.truncated) return prior

    const generationKey = JSON.stringify(generation)
    if (reviewing && (reviewing.hash !== check.hash || reviewing.generationKey !== generationKey)) {
      return { ...prior, why: 'busy', message: REVIEW_BUSY }
    }
    if (!reviewing) {
      const entry = { hash: check.hash, generationKey }
      reviewing = entry
      entry.result = (async () => {
        // Establish that the team can persist a decision before its provider is contacted.
        const signingKey = await serial(() => { ensureCurrent(); return hostKey(true) })
        const block = findings => serial(async () => {
          ensureCurrent()
          const { data, stamp } = snapshot(true)
          const record = own(data.skills, name)
          const hashes = new Set([check.hash])
          // Preserve the durable block for the stored revision when it differs
          // from the reviewed bytes only by the description.
          if (record?.hash !== check.hash && pendingHash(verifiedDocument(name, record)) === check.hash) {
            hashes.add(record.hash)
          }
          const reviewBlocks = { ...data.reviewBlocks }
          let changed = false
          for (const hash of hashes) {
            const previous = blockFor(data, hash, signingKey) ?? []
            const all = uniqueModelFindings([...previous, ...findings])
            if (previous.length === all.length) continue
            reviewBlocks[hash] = { findings: all, seal: mac(signingKey, 'injection-v1', hash, hashJson(all)) }
            changed = true
          }
          if (changed) await write({ ...data, reviewBlocks }, generation, stamp, true)
        })
        const result = await runSkillReview(rt, { name, entries: ownedEntries, hash: check.hash }, { check: ensureCurrent, block })
        if (result.status === 'done') {
          await serial(async () => {
            ensureCurrent()
            const { data, stamp } = snapshot(true)
            await write(rememberReview(data, result, attestation(signingKey, result)), generation, stamp)
          })
        }
        return result
      })().finally(() => { if (reviewing === entry) reviewing = undefined })
    }
    const result = await reviewing.result
    ensureCurrent()
    const current = snapshot(true)
    return decisionOf(check, result, blockedDocument(current.data, hostKey(), check.hash, originalHashes, result),
      identity, generation)
  }

  function unchangedDocument(eligible, document, previousSource, source) {
    // A locally reviewed warning that is held still needs its stored-byte receipt.
    if (eligible?.review && (!eligible.held || eligible.held === CONFIRM)) {
      const sameSource = JSON.stringify(previousSource) === JSON.stringify(source)
      return { ...document, stored: true, storedReview: eligible.review, confirmed: sameSource && !eligible.held,
        confirmationSource: sameSource ? undefined : source }
    }
  }

  function documentDecision(document, data, key, identity, generation) {
    const { check, originalHashes, storedReview, confirmationSource } = document
    const review = storedReview ?? cachedReview(data, check.hash, key)
    return decisionOf(check, review, blockedDocument(data, key, check.hash, originalHashes, review),
      identity, generation, confirmationSource)
  }

  const confirmationRequired = (document, decision, confirm) => decision.decision === 'confirm' &&
    !document.confirmed && !equalMac(confirm, decision.receipt)

  function reviewDocument(name, document, caller) {
    const { entries = singleEntry(document.bytes), check, originalHashes, storedReview } = document
    if (storedReview) {
      authorizedGeneration(caller.generation)
      return documentDecision(document, snapshot(true).data, hostKey(), caller.identity, caller.generation)
    }
    return reviewSkill({ name, entries, check, originalHashes, caller })
  }

  function prepareSave({ data, skills }, body) {
    const { name } = body
    if (!skillName(name)) throw reject('Use lowercase letters, digits and single hyphens, up to 32 characters, starting with a letter.')
    if (reservedCommandOf(name)) throw reject(`The name ${name} is reserved for the /${name} command. Choose another name.`)
    const previous = own(data.skills, name)
    if (previous && body.edit !== true) throw reject(`A skill named ${name} already exists. Edit it, or choose another name.`)
    if (!previous && body.edit === true) throw reject('Unknown skill', 'bot/not-found')
    if (body.reviewHash !== undefined) {
      const document = storedDocument(name, previous)
      if (!document?.valid || document.check.hash !== body.reviewHash) throw reject(CHANGED, 'bot/refused')
      const record = skills.get(name)
      if (!record.reviewHash && (previous.source.kind === 'link' || !record.held)) throw reject(CHANGED, 'bot/refused')
      const key = hostKey()
      const originalHash = verifies(key, document.check.hash, previous.review, previous.reviewSeal)
        ? previous.review.reviewedHash : undefined
      return { ...document, previous, source: previous.source, originalHashes: [originalHash], stored: true,
        storedReview: record.held === CONFIRM ? record.review : undefined }
    }
    if (treeSource(previous?.source?.kind)) throw reject(REPLACE_REQUIRED, 'bot/refused')
    if (previous?.source?.kind === 'link') throw reject(LINK_EDIT, 'bot/refused')
    const earlier = verifiedDocument(name, previous)
    const input = documentOf(name, body, earlier)
    const bytes = withDescription(input.bytes, PENDING_DESCRIPTION)
    const entries = singleEntry(bytes)
    let source = previous?.source ?? { kind: 'text' }
    if (body.source === 'file' && (body.fileBytes !== undefined || previous?.source.kind !== 'file')) {
      if (!sourceFile(body.fileName)) throw reject(FILE_FORMAT)
      source = { kind: 'file', fileName: body.fileName }
    }
    const { originalHashes } = input
    if (pendingHash(earlier) === skillHash(entries)) {
      originalHashes.push(earlier.check.hash)
      const retained = unchangedDocument(skills.get(name), earlier, previous.source, source)
      if (retained) return { ...retained, previous, source, originalHashes }
    }
    if (bytes.length > LIMITS.skillMd) throw reject(TOO_LARGE)
    const parsed = parseSkillMd(bytes)
    const check = checkOf(name, bytes, parsed)
    const frontmatter = input.frontmatter === undefined ? undefined : fromUtf8(bytes)
    return { bytes, entries, parsed, check, previous, source, frontmatter, originalHashes }
  }

  function saveView(decision, findings = decision.findings) {
    const { review, truncated, counts } = decision
    if (decision.decision === 'confirm') return { needsConfirm: decision.receipt, findings, review, truncated, counts }
    return { refused: true, message: decision.message, findings, review, truncated, counts }
  }

  async function writeSkill(document, name, source, decision, key, { data, stamp, skills }, generation) {
    const { check, parsed, frontmatter, entries } = document
    const previous = own(data.skills, name)
    const now = Date.now()
    const record = {
      name, description: parsed.description, content: parsed.body, source, createdAt: previous?.createdAt ?? now,
      updatedAt: now, hash: check.hash,
      check: { version: check.version, fingerprint: check.fingerprint, verdict: check.verdict,
        ranAt: now, findings: checkFindings(check) },
      ...(frontmatter === undefined ? {} : { frontmatter }),
      review: decision.review, reviewSeal: attestation(key, decision.review),
    }
    // A new or re-accepted revision cannot revive a worker's earlier pin,
    // even if the person later restores the original bytes.
    const eligible = skills.get(name)
    const workerRevision = eligible && !eligible.held && eligible.hash === check.hash
      ? previous?.workerRevision : randomUUID()
    if (workerRevision !== undefined) record.workerRevision = workerRevision
    if (filesSource(source.kind)) {
      if (treeSource(source.kind)) record.revision = randomUUID()
      record.files = entries.filter(entry => entry.path !== SKILL_MD)
        .map(({ path, bytes }) => ({ path, text: fromUtf8(bytes) }))
    }
    if (decision.decision === 'confirm') {
      record.accepted = check.hash
      record.acceptedReview = decision.reviewDigest
      record.acceptanceSeal = acceptance(key, record, check.fingerprint, decision.reviewDigest, decision.findingsDigest)
    }
    const next = { ...data, skills: { ...data.skills, [name]: record } }
    await write(decision.review?.status === 'done' && !cachedReview(data, check.hash, key)
      ? rememberReview(next, decision.review, record.reviewSeal) : next, generation, stamp)
    bumpEpoch(name)
    return { saved: true }
  }

  function replacementBaseline(previous, verified) {
    return hashJson([previous, verified?.held, verified?.review])
  }

  function prunePreviews(table, limit = PREVIEW_LIMIT) {
    for (const [id, entry] of table) if (entry.expires <= Date.now()) table.delete(id)
    for (const [id, entry] of table) {
      if (table.size <= limit) break
      if (entry.expires !== undefined) table.delete(id)
    }
  }

  function verifiedDocument(name, record) {
    const document = storedDocument(name, record, treeChecks)
    return document?.valid ? document : undefined
  }

  const safeFolderDir = info => info?.isDirectory() && owned(info) && (windows || privateMode(info))
  const folderId = info => info && `${info.dev}:${info.ino}`

  function makeSkillsRoot() {
    try { fs.mkdirSync(workerSkills, { mode: 0o700 }) } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }

  function warnFolder(name, error) {
    folderProofs.delete(name)
    const key = `${name}:${error.code ?? error.message}`
    if (!folderWarnings.has(key)) rt.warn?.('Skill folder %s: %s', name, error)
    folderWarnings.add(key)
  }

  function ensureSkillFolder(name, record, data, authority) {
    if (!(record.tree?.length > 1) || record.held) return
    const { hash } = record
    const target = skillFolderPath(workerSkills, name, hash)
    const dir = join(workerSkills, name)
    let rootInfo = stat(workerSkills)
    if (rootInfo && !safeFolderDir(rootInfo)) throw new Error('The skill files root is unavailable')
    let dirInfo = rootInfo && stat(dir)
    if (dirInfo && !safeFolderDir(dirInfo)) throw new Error('The skill folder parent is unavailable')

    const paths = record.tree.map(entry => entry.path)
    const proof = folderProofs.get(name)
    if (proof?.hash === hash && proof.rootId === folderId(rootInfo) && proof.dirId === folderId(dirInfo) &&
        skillFolderStamp(proof.path, paths) === proof.stamp) return { path: proof.path, files: proof.files }

    const remember = verified => {
      const scripts = new Map(record.scripts?.map(({ path, interpreter }) => [path, interpreter]))
      const files = paths.filter(path => path !== SKILL_MD).map(path => {
        const interpreter = scripts.get(path)
        return { path, ...(interpreter && { interpreter }) }
      })
      const { path, stamp } = verified
      folderProofs.set(name, { hash, path, stamp, files, rootId: folderId(rootInfo), dirId: folderId(dirInfo) })
      for (const key of folderWarnings) if (key.startsWith(name + ':')) folderWarnings.delete(key)
      return { path, files }
    }
    const verified = dirInfo && verifySkillFolder(target, hash, paths, { platform })
    if (verified) {
      if (!sameInode(rootInfo, stat(workerSkills)) || !sameInode(dirInfo, stat(dir))) throw new Error('The skill folder changed')
      return remember(verified)
    }
    folderProofs.delete(name)

    if (authority) authority()
    else if (rt.readOnly() !== undefined || rt.teamCurrent?.() === false || rt.holdsLock?.() === false) {
      warnFolder(name, new Error('The read-only skill folder could not be verified'))
      return
    }
    if (!rootInfo) {
      makeSkillsRoot()
      rootInfo = stat(workerSkills)
    }
    if (!safeFolderDir(rootInfo)) throw new Error('The skill files root is unavailable')
    const document = verifiedDocument(name, own(data.skills, name))
    if (!document) return
    const written = writeSkillFolder(workerSkills, name, hash, document.entries, { platform })
    if (!sameInode(rootInfo, stat(workerSkills))) throw new Error('The skill files root changed')
    dirInfo = stat(dir)
    if (!safeFolderDir(dirInfo)) throw new Error('The skill folder parent is unavailable')
    return remember(written)
  }

  function skillFolder(name, record, data) {
    try { return ensureSkillFolder(name, record, data) } catch (error) { warnFolder(name, error) }
  }

  function reconcileSkillFolders(input, authority, recordFailure) {
    const wanted = new Map()
    for (const [name, record] of input?.skills ?? []) {
      if (!record.held && record.tree?.length > 1) wanted.set(name, record)
    }
    for (const name of folderProofs.keys()) if (!wanted.has(name)) folderProofs.delete(name)

    let parentInfo = stat(workerSkills)
    if (!parentInfo && !wanted.size) return
    if (!parentInfo) {
      authority()
      makeSkillsRoot()
      parentInfo = stat(workerSkills)
    }
    if (!safeFolderDir(parentInfo)) {
      recordFailure(new Error('The skill files root is unavailable'))
      return
    }
    const checkParent = () => {
      authority()
      const live = stat(workerSkills)
      if (!safeFolderDir(live) || !sameInode(parentInfo, live)) throw new Error('The skill files root changed')
    }
    for (const [name, record] of wanted) {
      try {
        checkParent()
        ensureSkillFolder(name, record, input.data, authority)
      } catch (error) { recordFailure(error) }
    }
    try {
      checkParent()
      for (const name of fs.readdirSync(workerSkills)) {
        if (!skillName(name)) continue
        try {
          checkParent()
          const dir = join(workerSkills, name)
          const record = wanted.get(name)
          if (!record) {
            removeSkillFolder(dir, { platform })
            continue
          }
          const dirInfo = stat(dir)
          if (!safeFolderDir(dirInfo)) {
            if (dirInfo?.isDirectory()) throw new Error('The skill folder parent is unavailable')
            removeSkillFolder(dir, { platform })
            ensureSkillFolder(name, record, input.data, authority)
            continue
          }
          for (const child of fs.readdirSync(dir)) {
            if (child === record.hash) continue
            checkParent()
            const live = stat(dir)
            if (!safeFolderDir(live) || !sameInode(dirInfo, live)) throw new Error('The skill folder parent changed')
            removeSkillFolder(join(dir, child), { platform })
          }
        } catch (error) { recordFailure(error) }
      }
    } catch (error) { recordFailure(error) }
  }

  function filesRoot() {
    try {
      const info = stat(workerSkills)
      if (info) return safeFolderDir(info) ? fs.realpathSync.native(workerSkills) : undefined
      if (stat(rt.home)?.isDirectory()) return join(fs.realpathSync.native(rt.home), 'skills')
    } catch { return undefined }
  }

  async function readLink(link, generation, ref) {
    if (fetchingLink) throw reject(LINK_BUSY, 'bot/refused')
    fetchingLink = true
    try {
      const result = await fetchSkillLink(link, linkTransport, ref)
      authorizedGeneration(generation)
      return result
    } finally { fetchingLink = false }
  }

  function linkDocument(entries, expected) {
    const { name } = parseSkillMd(entries.find(entry => entry.path === SKILL_MD).bytes)
    if (!skillName(name)) throw reject('Use lowercase letters, digits and single hyphens, up to 32 characters, starting with a letter.')
    if (reservedCommandOf(name)) throw reject(`The name ${name} is reserved for the /${name} command. Choose another name.`)
    if (expected !== undefined && name !== expected) {
      throw reject(`The linked SKILL.md now names the skill ${name}. Create it as a new skill from the link.`)
    }
    return { ...treeDocument(name, pendingEntries(entries)), originalHashes: [skillHash(entries)] }
  }

  function linkView(document, source, skipped) {
    const { parsed, entries, check } = document
    const manifest = treeManifest(entries, check)
    return { name: parsed.name, source, hash: check.hash,
      check: { verdict: check.verdict }, files: manifest.tree, ...manifest, skipped }
  }

  function linkResult(document, decision, view, { identity, generation }, source, base) {
    const { check, parsed: { name }, entries, originalHashes } = document
    const findings = treeReportFindings(check, decision)
    if (decision.decision !== 'accept' && decision.decision !== 'confirm') {
      auditReviewRefusal(name, identity, generation, decision)
      return { ...view, ...saveView(decision, findings) }
    }
    const token = randomBytes(16).toString('hex')
    previews.set(token, { kind: view.preview ? 'link' : 'update', identity, generation: JSON.stringify(generation),
      name, source, base, entries, view, originalHashes, hash: check.hash, reviewDigest: decision.reviewDigest,
      findingsDigest: decision.findingsDigest, expires: Date.now() + PREVIEW_TTL })
    prunePreviews(previews)
    return { ...view, token, ...(decision.decision === 'confirm' ? saveView(decision, findings)
      : { findings, review: decision.review }) }
  }

  async function linkPreview(input, caller, job) {
    const link = parseSkillLink(input.url)
    job.target = link.url
    const { entries, source, skipped } = await readLink(link, caller.generation)
    const document = linkDocument(entries)
    const { parsed: { name }, check } = document
    const nameEpoch = job.nameEpoch = epoch(name)
    const ensureAbsent = () => {
      if (own(snapshot().data.skills, name)) throw reject(`A skill named ${name} already exists. Edit it, or choose another name.`)
    }
    ensureAbsent()
    const decision = await reviewDocument(name, document, caller)
    ensureAbsent()
    if (epoch(name) !== nameEpoch) throw reject(REPLACE_CHANGED, 'bot/refused')
    const view = { preview: true, ...linkView(document, source, skipped), keyNames: check.uses.secrets }
    return linkResult(document, decision, view, caller, source, { epoch: nameEpoch })
  }

  function updateView({ data, skills }, old, previous, document, decision, source, skipped) {
    const view = linkView(document, source, skipped)
    const { check, entries, parsed: { name } } = document
    const key = hostKey()
    const review = old && verifies(key, old.check.hash, previous.review, previous.reviewSeal) ? previous.review : undefined
    const blocked = old && blockedDocument(data, key, old.check.hash, undefined, review)
    const priorFindings = old ? treeReportFindings(old.check, { review, blocked }) : []
    const usedBy = Object.entries(data.active).flatMap(([id, list]) => {
      const bot = rt.botOf(id)
      const mode = bot && assignments(list, skills).get(name)
      return mode ? [{ id, name: bot.name ?? id, mode }] : []
    })
    const endpoints = changes(old?.check.uses.endpoints ?? [], check.uses.endpoints)
    const endpoint = origin => ({ origin, host: new URL(origin).host })
    return { ...view, previousSource: previous.source, usedBy,
      endpoints: { new: endpoints.new.map(endpoint), gone: endpoints.gone.map(endpoint) },
      scriptChanges: changes(old?.check.uses.scripts ?? [], check.uses.scripts, script => JSON.stringify([script.path, script.interpreter])),
      keyNames: changes(old?.check.uses.secrets ?? [], check.uses.secrets),
      diff: { ...(old ? { files: compareFiles(diffEntries(pendingEntries(old.entries)), diffEntries(entries)) } : { held: true }),
        findings: findingDelta(priorFindings, treeReportFindings(check, decision)) } }
  }

  async function checkUpdate(input, caller, job) {
    const { name } = input
    const first = snapshot(true)
    const previous = own(first.data.skills, name)
    if (!skillName(name) || !validLinkSource(previous?.source)) throw reject(NOT_LINK, 'bot/refused')
    const base = { record: JSON.stringify(previous), epoch: epoch(name) }
    const old = verifiedDocument(name, previous)
    job.target = name
    job.base = pendingHash(old)
    const ensureBase = () => {
      authorizedGeneration(caller.generation)
      const current = snapshot(true)
      if (epoch(name) !== base.epoch || JSON.stringify(own(current.data.skills, name)) !== base.record) {
        throw reject(CHECK_CHANGED, 'bot/refused')
      }
      return current
    }
    const link = parseSkillLink(previous.source.url)
    const { entries, source, skipped } = await readLink(link, caller.generation, previous.source.ref)
    const document = linkDocument(entries, name)
    const current = ensureBase()
    if (document.check.hash === job.base && !blockFor(current.data, document.originalHashes[0], hostKey())) {
      const { held, reviewHash } = current.skills.get(name)
      return { upToDate: true, checkedAt: source.fetchedAt, revision: source.revision,
        ...(held ? { held } : {}), ...(reviewHash ? { reviewHash } : {}) }
    }
    const decision = await reviewDocument(name, document, caller)
    const latest = ensureBase()
    const view = updateView(latest, old, previous, document, decision, source, skipped)
    return linkResult(document, decision, view, caller, source, base)
  }

  async function previewTree(body, caller) {
    if (previewing) throw reject(PREVIEW_BUSY, 'bot/refused')
    previewing = true
    try {
      const folder = body.source === 'folder'
      const result = folder ? readSkillFolder(body.path)
        : await readSkillArchive(archiveBytes(body), { kind: skillArchiveKind(body.fileName) })
      const { entries, skipped } = result
      const source = folder ? { kind: 'folder', folderName: result.folderName } : { kind: 'archive', fileName: body.fileName }
      if (folder && !sourceLabel(source.folderName)) throw reject('Choose a folder with a valid name.')
      const parsedName = parseSkillMd(entries.find(entry => entry.path === SKILL_MD).bytes).name
      const edit = body.edit === true
      const name = edit ? body.name : parsedName
      const originalHashes = [skillHash(entries)]
      const pending = pendingEntries(entries)
      const candidate = treeDocument(name, pending)
      if (skillName(name) && reservedCommandOf(name)) {
        throw reject(`The name ${name} is reserved for the /${name} command. Choose another name.`)
      }
      const { data, skills } = snapshot(true)
      const previous = own(data.skills, name)
      if (edit && !previous) throw reject('Unknown skill', 'bot/not-found')
      if (edit && !treeSource(previous.source?.kind)) throw reject(REPLACE_REQUIRED, 'bot/refused')
      if (!edit && previous) throw reject(`A skill named ${name} already exists. Edit it, or choose another name.`)
      const base = edit ? undefined : { epoch: epoch(name) }
      const verified = edit ? skills.get(name) : undefined
      const baseline = edit ? replacementBaseline(previous, verified) : undefined
      const earlier = verifiedDocument(name, previous)
      const prior = verified && !verified.held ? earlier : undefined
      let retained
      if (pendingHash(earlier) === candidate.check.hash) {
        originalHashes.push(earlier.check.hash)
        retained = unchangedDocument(verified, earlier, previous.source, source)
      }
      const document = { ...(retained ?? candidate), originalHashes }
      const { check } = document
      const manifest = treeManifest(document.entries, check)
      const view = { preview: true, name, files: manifest.tree, ...manifest, skipped }
      const decision = await reviewDocument(name, document, caller)
      const { identity, generation } = caller
      const findings = treeReportFindings(check, decision)
      if (edit) {
        view.diff = {
          ...(prior ? { files: compareFiles(diffEntries(pendingEntries(prior.entries)), diffEntries(pending)) } : { held: true }),
          findings: findingDelta(prior ? treeReportFindings(prior.check, verified) : [], findings),
        }
      }
      if (decision.decision === 'block' || decision.decision === 'refuse') {
        auditReviewRefusal(name, identity, generation, decision)
        return { ...view, ...saveView(decision, findings) }
      }
      const token = randomBytes(16).toString('hex')
      previews.set(token, { identity, generation: JSON.stringify(generation), name, edit, baseline, source, base,
        entries: document.entries, stored: document.stored, confirmed: document.confirmed, originalHashes,
        confirmationSource: document.confirmationSource,
        hash: check.hash, reviewDigest: decision.reviewDigest, expires: Date.now() + PREVIEW_TTL })
      prunePreviews(previews)
      return { ...view, token, ...(confirmationRequired(document, decision) ? saveView(decision, findings)
        : { findings, review: decision.review }) }
    } finally { previewing = false }
  }

  function treeSaveCheck(body, identity, generation) {
    authorizedGeneration(generation)
    prunePreviews(previews)
    const preview = previews.get(body.token)
    if (!preview || preview.identity !== identity || preview.generation !== JSON.stringify(generation)) {
      throw reject(PREVIEW_EXPIRED, 'bot/refused')
    }
    const link = preview.kind === 'link' || preview.kind === 'update'
    const update = body.update === 'apply'
    if (update !== (preview.kind === 'update') || (link && body.name !== preview.name)) {
      throw reject(PREVIEW_EXPIRED, 'bot/refused')
    }
    const { name } = preview
    const current = snapshot(true)
    const { data, skills } = current
    const previous = own(data.skills, name)
    if (update && (epoch(name) !== preview.base.epoch || JSON.stringify(previous) !== preview.base.record)) {
      previews.delete(body.token)
      throw reject(APPLY_CHANGED, 'bot/refused')
    }
    if (!update && (preview.edit ? !previous || replacementBaseline(previous, skills.get(name)) !== preview.baseline : previous)) {
      previews.delete(body.token)
      throw reject(preview.edit ? REPLACE_CHANGED : `A skill named ${name} already exists. Edit it, or choose another name.`, 'bot/refused')
    }
    if (!update && !preview.edit && epoch(name) !== preview.base.epoch) {
      previews.delete(body.token)
      throw reject(REPLACE_CHANGED, 'bot/refused')
    }
    const key = hostKey()
    const document = { ...treeDocument(name, preview.entries), originalHashes: preview.originalHashes,
      stored: preview.stored, confirmed: preview.confirmed, confirmationSource: preview.confirmationSource }
    const { check } = document
    if (check.hash !== preview.hash) throw reject(CHANGED, 'bot/refused')
    if (preview.stored && verifies(key, check.hash, previous.review, previous.reviewSeal)) document.storedReview = previous.review
    const decision = documentDecision(document, data, key, identity, generation)
    if (decision.decision === 'block' || decision.why === 'injection' || (link && decision.decision === 'refuse')) {
      previews.delete(body.token)
      auditReviewRefusal(name, identity, generation, decision)
      return { response: { ...preview.view, ...saveView(decision, treeReportFindings(check, decision)) } }
    }
    if (decision.reviewDigest !== preview.reviewDigest || (link && decision.findingsDigest !== preview.findingsDigest)) {
      previews.delete(body.token)
      throw reject(PREVIEW_EXPIRED, 'bot/refused')
    }
    if (decision.decision === 'refuse' || confirmationRequired(document, decision, body.confirm)) {
      return { response: { ...preview.view, ...(update ? { token: body.token } : {}),
        ...saveView(decision, treeReportFindings(check, decision)) } }
    }
    return { preview, document, decision, current, key, link }
  }

  async function saveTree(body, identity, generation) {
    const first = await serial(() => treeSaveCheck(body, identity, generation))
    if (first.response) return first.response
    const { name, source } = first.preview
    const described = first.document.stored ? undefined
      : await writeSkillDescription(rt, { name, bytes: first.document.bytes }, { check: () => authorizedGeneration(generation) })
    const refuse = ({ preview, document, decision }, why) => {
      authorizedGeneration(generation)
      previews.delete(body.token)
      return descriptionRefusal(preview.view, decision, why, name, identity, generation,
        treeReportFindings(document.check, decision))
    }
    if (described?.why) return serial(() => refuse(first, described.why))

    return serial(async () => {
      const again = treeSaveCheck(body, identity, generation)
      if (again.response) return again.response
      if (again.document.check.hash !== first.document.check.hash) throw reject(CHANGED, 'bot/refused')
      const final = again.document.stored ? again : finalDecision(again.document, again.decision, described.line,
        { name, tree: true, identity, generation, data: again.current.data, key: again.key })
      if (final.failed) return refuse(again, final.failed)
      if (final.decision.why === 'injection') {
        previews.delete(body.token)
        auditReviewRefusal(name, identity, generation, final.decision)
        return { ...again.preview.view, ...saveView(final.decision, treeReportFindings(final.document.check, final.decision)) }
      }
      if (again.link) previews.delete(body.token)
      const result = await writeSkill(final.document, name, source, final.decision, again.key, again.current, generation)
      previews.delete(body.token)
      audit('skill-library-save', { name }, identity, 'allowed', reviewDone(final.decision.review))
      return result
    })
  }

  function expireSave(id) {
    const completed = completedSaves.get(id)
    if (!completed) return
    clearTimeout(completed.timer)
    const { scope, identity, inputHash, kind } = saves.get(id)
    const expiredKind = kind === 'link-preview' ? 'preview' : kind
    saves.set(id, { scope, identity, inputHash, expired: true, ...(expiredKind ? { kind: expiredKind } : {}) })
    completedSaves.delete(id)
  }

  function pruneSaves() {
    for (const [id, { until }] of completedSaves) {
      if (until <= Date.now() || completedSaves.size > SAVE_RECOVERY_MAX) expireSave(id)
    }
  }

  function recoverSave(job) {
    const { kind, target, result, form } = job
    if (!kind) return form ? { ...result, form } : result
    if (kind === 'apply') return { ...result, form: { kind, target } }
    const { skills } = snapshot().data
    const current = own(skills, kind === 'check' ? target : result.name)
    const stale = kind === 'check' ? pendingHash(verifiedDocument(target, current)) !== job.base
      : !!current || epoch(result.name) !== job.nameEpoch
    return { ...result, form: { kind, target }, stale }
  }

  async function save(body, identity, generation) {
    const action = 'skill-library-save'
    try {
      authorizedGeneration(generation)
      const { name } = body
      const first = prepareSave(snapshot(true), body)
      const nameEpoch = epoch(name)
      const reviewed = await reviewDocument(name, first, { identity, generation })
      if (reviewed.decision === 'block' || reviewed.decision === 'refuse') {
        auditReviewRefusal(name, identity, generation, reviewed)
        return saveView(reviewed)
      }
      if (confirmationRequired(first, reviewed, body.confirm)) {
        authorizedGeneration(generation)
        audit(action, body, identity, 'pending', 'confirmation')
        return saveView(reviewed)
      }
      const described = first.stored ? undefined
        : await writeSkillDescription(rt, { name, bytes: first.bytes }, { check: () => authorizedGeneration(generation) })
      if (described?.why) return descriptionRefusal({}, reviewed, described.why, name, identity, generation)

      return await serial(async () => {
        authorizedGeneration(generation)
        const current = snapshot(true)
        const { data } = current
        if (!first.previous && epoch(name) !== nameEpoch) throw reject(CHANGED, 'bot/refused')
        if (JSON.stringify(own(data.skills, name)) !== JSON.stringify(first.previous)) throw reject(CHANGED, 'bot/refused')
        const document = prepareSave(current, body)
        const { bytes, check, source } = document
        if (!bytes.equals(first.bytes) || check.hash !== first.check.hash) throw reject(CHANGED, 'bot/refused')
        const key = hostKey()
        const decision = documentDecision(document, data, key, identity, generation)
        if (decision.reviewDigest !== reviewed.reviewDigest) throw reject(CHANGED, 'bot/refused')
        if (decision.decision === 'block' || decision.decision === 'refuse' || confirmationRequired(document, decision, body.confirm)) {
          audit(action, body, identity, decision.decision === 'confirm' ? 'pending' : 'refused', decision.why ?? 'confirmation')
          return saveView(decision)
        }
        const final = document.stored ? { document, decision }
          : finalDecision(document, decision, described.line, { name, tree: false, identity, generation, data, key })
        if (final.failed) return descriptionRefusal({}, decision, final.failed, name, identity, generation)
        if (final.decision.why === 'injection') {
          auditReviewRefusal(name, identity, generation, final.decision)
          return saveView(final.decision)
        }
        const result = await writeSkill(final.document, name, source, final.decision, key, current, generation)
        audit(action, body, identity, 'allowed', reviewDone(decision.review))
        return result
      })
    } catch (error) {
      if (rt.readOnly() === undefined && rt.sameTeam(generation) && rt.teamCurrent?.() !== false) {
        audit(action, body, identity, 'refused', error.auditReason ?? error.code ?? 'error')
      }
      throw error
    }
  }

  // Transport retries use the same operation ID. Polling does not own the
  // review or the write, so disconnecting the initiating request cannot repeat either.
  function saveOperation(body, identity, generation, role) {
    authorizedGeneration(generation)
    const { operation, poll, recover, ...input } = body
    const kind = linkOperation(input)
    const preview = !kind && input.preview === true && treeSource(input.source)
    if (preview && input.source === 'folder' && role !== 'owner') throw reject(FOLDER_OWNER, 'bot/refused')
    if (preview && input.source === 'archive' && typeof input.fileBytes === 'string' &&
        input.fileBytes.length > ARCHIVE_BASE64_MAX) throw reject(ARCHIVE_LARGE)
    const caller = { identity, generation }
    const run = job => {
      if (kind === 'link-preview') return linkPreview(input, caller, job)
      if (kind === 'check') return checkUpdate(input, caller, job)
      if (kind === 'apply') {
        job.target = skillName(input.name) ? input.name : undefined
        return saveTree(input, identity, generation)
      }
      if (preview) return previewTree(input, caller)
      return input.token !== undefined ? saveTree(input, identity, generation) : save(input, identity, generation)
    }
    if (operation === undefined) {
      if (kind) throw reject(INVALID_OPERATION)
      return run()
    }
    if (typeof operation !== 'string' || !/^[a-f0-9]{32}$/.test(operation)) throw reject(INVALID_OPERATION)
    const scope = JSON.stringify(generation)
    prunePreviews(previewJobs)
    pruneSaves()
    const entry = saves.get(operation) ?? previewJobs.get(operation)
    if (entry) {
      if (entry.scope !== scope || entry.identity !== identity) {
        throw reject('This Skills save is no longer available. Save the skill again.', 'bot/not-found')
      }
      if (poll !== true && entry.inputHash !== hashJson(input)) throw reject(CHANGED, 'bot/refused')
      if (entry.expired) return { expired: true, ...(entry.kind ? { kind: entry.kind } : {}) }
      if (entry.error) throw entry.error
      if (poll === true && recover === true && entry.result) return recoverSave(entry)
      return entry.result ?? { pending: true }
    }
    if (poll === true) throw reject('This Skills save is no longer available. Save the skill again.', 'bot/not-found')
    const job = { scope, identity, inputHash: hashJson(input), kind }
    if (preview && previewing) throw reject(PREVIEW_BUSY, 'bot/refused')
    const jobs = preview ? previewJobs : saves
    jobs.set(operation, job)
    if (preview) prunePreviews(previewJobs)
    const finish = () => {
      if (preview) job.expires = Date.now() + PREVIEW_TTL
      else {
        const timer = setTimeout(() => expireSave(operation), SAVE_RECOVERY_MS)
        timer.unref()
        completedSaves.set(operation, { until: Date.now() + SAVE_RECOVERY_MS, timer })
        pruneSaves()
      }
    }
    void run(job).then(result => {
      job.result = result
      // The initiating viewer may be gone before it receives a warning. Keep
      // its exact form with the result, behind the same actor and team checks.
      if (result.needsConfirm && !preview && !kind) {
        const fields = input.reviewHash === undefined ? ['name', 'content', 'source', 'fileName', 'fileBytes']
          : ['name', 'reviewHash']
        if (input.token !== undefined) fields.push('token')
        job.form = Object.fromEntries(fields.filter(key => typeof input[key] === 'string').map(key => [key, input[key]]))
        job.form.edit = input.edit === true
      }
      finish()
    }, error => { job.error = error; finish() })
    return { pending: true }
  }

  function active(botId, { worker = false } = {}) {
    if (typeof botId !== 'string' || !rt.botOf(botId) || rt.teamCurrent?.() === false) return []
    try {
      const { data, skills } = snapshot()
      const keys = worker ? assignmentKeys(own(data.active, botId)) : undefined
      return activeAssignments(data, skills, botId)
        .map(({ name, mode }) => {
          const skill = skills.get(name)
          const { tree, scripts, references, ...record } = skill
          const folder = skillFolder(name, skill, data)
          return { ...record, mode, ...(folder && { folder }),
            ...(worker && { assignment: keys.get(name) ?? null, revision: own(data.skills, name)?.workerRevision ?? null }) }
        })
    } catch { return [] }
  }

  function authorizedGeneration(generation) {
    if (rt.readOnly() !== undefined || !rt.sameTeam(generation) || rt.teamCurrent?.() === false) throw notWritable()
  }

  async function endpoint(action, body = {}, caller) {
    const generation = rt.teamGeneration()
    const identity = owner(caller) ? caller.id ?? caller.role : 'untrusted'
    if (!owner(caller)) {
      await serial(() => audit(action, body, identity, 'refused', 'owner-only'))
      throw reject(SKILL_PERSON_ONLY, 'bot/refused')
    }
    if (SKILL_READS.has(action)) {
      const { data, skills } = snapshot(true)
      if (action === 'skill-library-get') {
        const record = skills.get(body.name)
        if (!record) throw reject('Unknown skill', 'bot/not-found')
        return record
      }
      const active = Object.fromEntries(Object.entries(data.active)
        .filter(([id, names]) => rt.botOf(id) && Array.isArray(names))
        .map(([id, list]) => [id, asList(assignments(list, skills))]))
      return { skills: [...skills.values()].map(({ content, ...record }) => record), active }
    }

    if (action === 'skill-library-save') return saveOperation(body, identity, generation, caller.role)

    return serial(async () => {
      try {
        authorizedGeneration(generation)
        const { data: current, stamp, skills } = snapshot(true)
        const data = structuredClone(current)
        const { id, name } = body
        let result = { saved: true }
        if (action === 'skill-library-delete') {
          if (!skills.has(name)) throw reject('Unknown skill', 'bot/not-found')
          delete data.skills[name]
          for (const [key, list] of Object.entries(data.active)) {
            const active = assignments(list, skills)
            if (active.delete(name)) data.active[key] = storedAssignments(active, assignmentKeys(list))
          }
        } else if (action === 'bot-skill-add' || action === 'bot-skill-remove' || action === 'bot-skill-mode') {
          if (typeof id !== 'string' || !rt.botOf(id) || !skills.has(name)) throw reject('Unknown Bot or skill', 'bot/not-found')
          const list = own(data.active, id)
          const active = assignments(list, skills)
          const keys = assignmentKeys(list)
          const editing = action === 'bot-skill-mode'
          if (editing && !active.has(name)) throw reject('This skill is not active on this Bot.', 'bot/not-found')
          if (action === 'bot-skill-remove') active.delete(name)
          else {
            const mode = body.mode === undefined && !editing ? DEFAULT_SKILL_MODE : body.mode
            if (!isSkillMode(mode)) throw reject('Choose a skill mode.')
            const record = skills.get(name)
            if (record.held) throw reject(`${name} is held: ${record.held} Open it on the Skills screen and save it again.`)
            const prior = active.get(name)
            if (prior === undefined || editing) {
              active.set(name, mode)
              if (prior === undefined || (prior === AUTOMATIC_SKILL_MODE && mode !== prior)) keys.set(name, randomUUID())
            }
            const automatic = [...active].filter(([skill, use]) => use === AUTOMATIC_SKILL_MODE && !skills.get(skill).held)
            if (prior !== AUTOMATIC_SKILL_MODE && active.get(name) === AUTOMATIC_SKILL_MODE && automatic.length >= 5) {
              result.warning = 'Many active skills use more of the model’s context.'
            }
          }
          Object.defineProperty(data.active, id, { value: storedAssignments(active, keys), enumerable: true, configurable: true, writable: true })
        } else throw reject('Unknown Skills action')
        if (!result.needsConfirm) await write(data, generation, stamp)
        if (action === 'skill-library-delete') bumpEpoch(name)
        audit(action, body, identity, result.needsConfirm ? 'pending' : 'allowed', result.needsConfirm ? 'confirmation' : null)
        return result
      } catch (error) {
        audit(action, body, identity, 'refused', error.auditReason ?? error.code ?? 'error')
        throw error
      }
    })
  }

  async function clearOrphan(id, generation) {
    if (rt.botOf(id)) return
    const { data, stamp } = snapshot(true)
    if (own(data.active, id) === undefined) return
    const next = structuredClone(data)
    delete next.active[id]
    await write(next, generation, stamp)
  }

  function duringBotDeletion(id, remove) {
    const generation = rt.teamGeneration()
    const earlier = botRemovals.get(id)
    const { promise, resolve, reject } = Promise.withResolvers()
    // Roster work can wait for ownership teardown, which itself waits for
    // the library write queue. Only the committed cleanup joins that queue.
    const run = promise.then(async result => {
      // The roster has committed the removal. A failure before that point
      // leaves the assignments in place for the restored Bot.
      try { await serial(() => clearOrphan(id, generation)) } catch (error) {
        rt.warn?.('Skills assignments for the removed Bot could not be cleared: %s', error)
      }
      return result
    })
    botRemovals.set(id, run)
    const start = () => {
      try { resolve(remove()) } catch (error) { reject(error) }
    }
    // Before the caller can update a room, its first deletion must detach the member.
    if (earlier === undefined) start()
    else void earlier.then(start, start)
    return run.finally(() => {
      if (botRemovals.get(id) === run) botRemovals.delete(id)
    })
  }

  rt.holdLockUntil?.(() => queue)
  rt.skillLibrary = {
    endpoint, active, duringBotDeletion, reviewSkill, filesRoot,
    settled: () => queue.then(() => {}),
    async clearOrphan(id) {
      const generation = rt.teamGeneration()
      await botRemovals.get(id)?.catch(() => {})
      return serial(() => clearOrphan(id, generation))
    },
    refuse(action, body, caller) {
      return serial(() => audit(action, body, caller, 'refused', 'owner-only'))
    },
  }
  const unsubscribers = [rt.onSaved?.(queuePublish), rt.onLockGained?.(queuePublish), rt.onAdopted?.(queuePublish)]
  rt.ctx?.effect?.(() => () => {
    for (const unsubscribe of unsubscribers) unsubscribe?.()
  }, 'omni-ui: worker skill snapshots')
  queuePublish()
}
