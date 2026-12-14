// Secrets are sealed in the team store and opened in this process. Bots use them as $DSH_SECRET_<NAME> in
// their shell, tool results lose it before they are saved, and every model request
// has it replaced by [secret:<NAME>] before it leaves.
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { types } from 'node:util'
import { freezeLoopRequest } from './freeze-loop-request.js'
import { carryPrefixReusableCompaction } from './cache-prefix.js'
import { refusal } from './refusal.js'
import { chmodSync, constants, copyFileSync, lstatSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { chmod, lstat, mkdir, open, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { isAgentLoopRequest, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { GITHUB_TOKEN_DAYS, GITHUB_WORK, cleanGitHubWork, githubPermissions, isGitHubTokenName } from '../shared/github-token.js'
import { replaceFile, syncDirectorySync } from './files.js'
import { windowEndpoint } from './extend.js'
import { fromWindow } from './desktop-window.js'
import { copyRef, copySourceId, createSecretStore, intersectScope, inventoryLegacy, legacyDeletes, mergeLegacy, secretsChanged, storeStamp, unsupportedProvider, writePrivate } from './secret-store.js'
import { output } from './tools.js'
import { envSecretOf } from './connectors/catalog.js'
import { credentialParts } from './connectors/credential-fields.js'
import { GITHUB_SECRET } from './connectors/index.js'
import { isFeatureSecret } from './secret-ownership.js'
import { ADMITTED_TTL_MS, createSecretRefs } from './secret-refs.js'
import { auditWho, TOKEN_LOCAL_ONLY } from './bitwarden-cloud.js'
import { installHumanSecretAdmission } from './human-secret-admission.js'
import { installSecretShellCapture } from './secret-shell-capture.js'
import { hashicorp, hashicorpItem, validHashicorpConnection, validHashicorpField } from './vault-hashicorp.js'
import { GNOME_PROVIDER_ID, secretServiceItem } from './vault-secret-service.js'
import { protonPass, PROTON_FIELDS, validProtonItem } from './vault-proton.js'
import { keychain as macosKeychain, keychainConnection, keychainItem } from './vault-keychain.js'
import { mentionsWindowsTarget, windowsConnection, windowsCredential, windowsTarget } from './vault-wincred.js'

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
export const ENV_PREFIX = 'DSH_SECRET_'
// A short value (a PIN, a short password) would also hit ordinary words if it were
// replaced wherever it appears, so below WHOLE_VALUE it is replaced only where it
// stands alone: no letter or digit right before or after it.
export const MIN_VALUE = 4
export const WHOLE_VALUE = 8
// A piece of a secret left at a cut edge: shorter pieces (a path segment, a host
// name) are too short to tell from ordinary text.
export const EDGE_MIN = 12
// DSH keeps the last 64,000 bytes of a long tool output, which hold at least 16,000
// UTF-16 units: a string that long may be such a kept tail, so a value piece that opens
// it (of at least MIN_VALUE characters) is replaced even without a truncation notice.
const TAIL_FLOOR = 64_000 / 4
const STDERR = '[stderr]\n'
const TRUNCATED = '\n[output truncated'
export const MAX_VALUE = 16384
const MAX_REQUESTS = 20
const USED_SAVE_MS = 5000
const VAULT_STATUS_MS = 5000
const VAULT_ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OP_ITEM_ID = /^[a-z0-9]{26}\/[a-z0-9]{26}$/
const OP_FIELD_ID = /^(?:[A-Za-z0-9_-]{1,128}\/)?[A-Za-z0-9_-]{1,128}$/
const AUDIT_LIMIT = 1024 * 1024

export const envName = name => `${ENV_PREFIX}${name}`
// A value below the write floor can only reach the store by hand-editing secrets.json, and
// nothing can use it safely: the redactor cannot match a 1-3 character value (it sits inside
// ordinary words), so it would leak wherever it appeared. Such an entry is held instead of
// dropped: it stays in the file and in the list (with a warning naming the floor) and no path
// hands it out, so a hand-edited secret cannot ride along unredactable. Trimming matches the
// write path, which stores the trimmed value.
const held = secret => secret !== undefined && typeof secret.value === 'string' && secret.value.trim().length < MIN_VALUE
const heldReason = name => `Secret ${name} is held: its saved value is shorter than ${MIN_VALUE} characters, so it is never used. Save a new value with at least ${MIN_VALUE} characters.`
const brokenSources = 'The vault mapping file could not be read; no secret can be used until it is fixed.'
const dualSource = name => `${name} is defined both in secrets.json and in vault-sources.json, so it cannot be used. The user must delete one of them in Settings › Secrets.`
const mappedWrite = name => `The name ${name} is mapped to a vault item. A typed value cannot share it; delete the mapping first or use another name.`
const secondConnection = "The first cut supports one vault connection. Remove the other vault's mappings first."
const legacyConnection = 'The first cut supports one Bitwarden connection.'
const bitwardenLoginFailed = 'Bitwarden could not sign in.'
const bitwardenLoginReasons = new Map([
  ['password', 'Bitwarden did not accept this email and master password. Check them and the region.'],
  ['wrong-code', 'Bitwarden did not accept the code. Connect again to try another code.'],
  ['unsupported', "This account's two-step login uses only methods Automagik cannot use, such as a passkey or Duo. In Bitwarden, add an authenticator app or email as a two-step login method, then connect again."],
  ['expired', 'The sign-in waited too long. Connect again.'],
  ['rate', 'Bitwarden asked to wait before another try. Try again in a few minutes.'],
])
const secretsManager = 'bitwarden-secrets'
const onepasswordService = 'onepassword-service'
const managerChanged = 'The vault connection changed. Check it and try again.'
const managerSetFailed = 'The Bitwarden Secrets Manager access token could not be set.'
const secretsManagerReasons = new Map([
  ['auth', 'Wrong token or region.'],
  ['cloud', 'Bitwarden Secrets Manager is unavailable in Automagik Cloud.'],
  ['keychain', 'No system keychain.'],
  ['no-project', 'This token sees no project.'],
  ['not-saved', 'No saved token for this connection.'],
  ['version', 'Install Bitwarden Secrets Manager CLI 2.x.'],
])
const managerCredentialReason = code => code === 'auth' || code === 'no-project' ? secretsManagerReasons.get(code) : undefined
// A saved connection was accepted by the server before it was saved (setManagerConnection), so a later `auth` refusal
// of it means the token stopped working. A set-token attempt keeps secretsManagerReasons' text.
const managerExpired = 'Token expired or revoked.'
const managerSavedReason = code => code === 'auth' ? managerExpired : managerCredentialReason(code)
// A Secrets Manager connection is 'bws:<server origin>#<organisation>#<token id>' (vault-bitwarden-secrets-dsh src/adapter.js
// activateMemory). Copies belong to the server and organisation, so a replaced token keeps the copies made before it.
const managerAccount = connection => typeof connection === 'string'
  ? /^(bws:[^#]+#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})#[0-9a-f]{16}$/.exec(connection)?.[1] : undefined
const sameManagerAccount = (a, b) => typeof a === 'string'
  && (a === b || managerAccount(a) !== undefined && managerAccount(a) === managerAccount(b))
const onepasswordIdentityRe = /^op1:[0-9a-f]{32}$/
const onepasswordReasons = new Map([
  ['auth', 'Wrong token.'],
  ['no-project', 'This token sees no vault.'],
  ['cloud', '1Password is unavailable in Automagik Cloud.'],
  ['rate', "1Password's request limit was reached. Try again later."],
  ['set', 'The 1Password service account token could not be set.'],
  ['clear', 'The 1Password service account token could not be cleared.'],
])
const bitwardenCopyTexts = {
  typedWrite: 'This secret is a copy from Bitwarden. Change it there and press Update.',
  readErrors: {
    locked: 'Unlock Bitwarden in Settings and try again.',
    auth: 'Sign in to Bitwarden again and try again.',
    stale: 'Bitwarden could not sync. Your saved copies are unchanged.',
  },
  readFailed: 'Bitwarden could not read the selected items.',
  window: 'Open Settings in the desktop window to change Bitwarden copies.',
  missingSource: 'No such Bitwarden source.',
  items: 'Choose the Bitwarden items to copy.',
  connection: 'Choose a valid Bitwarden connection.',
}
const onepasswordCopyTexts = {
  typedWrite: 'This secret is a copy from 1Password. Change it there and press Update.',
  readErrors: { locked: 'Unlock 1Password in Settings and try again.' },
  readFailed: '1Password could not read the selected items.',
  window: 'Open Settings in the desktop window to change 1Password copies.',
  missingSource: 'No such 1Password source.',
  items: 'Choose the 1Password items to copy.',
  connection: 'Choose a valid 1Password connection.',
}
const copiedSource = (doc, id) => typeof id === 'string' && Object.hasOwn(doc?.sources ?? {}, id) ? doc.sources[id] : undefined
// Item id (lower case) -> sorted saved names of its copies in the matching sources.
function copiesByItem(doc, matchesSource) {
  const copies = new Map()
  for (const [name, row] of Object.entries(doc?.items ?? {})) {
    const source = copiedSource(doc, row?.source)
    if (source === undefined || typeof row.item !== 'string' || !matchesSource(source)) continue
    const id = row.item.toLowerCase()
    copies.set(id, [...(copies.get(id) ?? []), name].sort())
  }
  return copies
}
const managerCopies = (doc, connection) => copiesByItem(doc,
  source => source.provider === secretsManager && sameManagerAccount(source.connection, connection))
export const tokenProviders = new Map([
  [secretsManager, { id: secretsManager, identityRe: /^bws:/, reasons: secretsManagerReasons, savedReason: managerSavedReason,
    itemId: VAULT_ITEM_ID,
    fields: fields => fields.filter(row => row?.id === 'value').slice(0, 1).map(() => ({ selector: 'value', label: 'Value' })),
    liveSource: (source, identity) => sameManagerAccount(source.connection, identity),
    copiesIndex: managerCopies,
    texts: bitwardenCopyTexts }],
  [onepasswordService, { id: onepasswordService, identityRe: onepasswordIdentityRe, reasons: onepasswordReasons,
    savedReason: code => code === 'auth' ? managerExpired : code === 'no-project' ? onepasswordReasons.get(code) : undefined,
    itemId: OP_ITEM_ID,
    fields: fields => fields.filter(row => (row?.id === 'password' || row?.id === 'credential') && typeof row.label === 'string')
      .map(({ id, label }) => ({ selector: id, label })),
    liveSource: (source, identity) => source.provider === onepasswordService && onepasswordIdentityRe.test(source.connection)
      && typeof identity === 'string' && onepasswordIdentityRe.test(identity),
    copiesIndex: doc => copiesByItem(doc, source => source.provider === onepasswordService),
    texts: onepasswordCopyTexts }],
])
const copyTexts = provider => tokenProviders.get(provider)?.texts ?? bitwardenCopyTexts
const tokenReadReason = (provider, code) => provider?.savedReason(code) ?? (code === 'rate' ? provider?.reasons.get(code) : undefined)
const secretsManagerFailureCodes = new Set([...secretsManagerReasons.keys(), 'keychain-uncertain', 'locked', 'refused', 'set', 'unavailable'])
const validReference = value => typeof value === 'string' && value.length > 0 && value.length <= 512
// The six retired ids stay so their saved mappings load and can be deleted (RFC 0034, 2026-12-01).
const vaultProviders = ['bitwarden', 'onepassword', hashicorp, GNOME_PROVIDER_ID, protonPass, secretsManager, macosKeychain, windowsCredential]
const validProvider = provider => vaultProviders.includes(provider)
const validVaultReference = ({ provider, connection, item, field }) =>
  validProvider(provider) && [connection, item, field].every(validReference)
  && (provider !== 'onepassword' || (OP_ITEM_ID.test(item) && OP_FIELD_ID.test(field)))
  && (provider !== hashicorp || (validHashicorpConnection(connection) && hashicorpItem(item) !== undefined && validHashicorpField(field)))
  && (provider !== GNOME_PROVIDER_ID || (connection === GNOME_PROVIDER_ID && field === 'secret' && secretServiceItem(item) !== undefined))
  && (provider !== protonPass || (connection === protonPass && validProtonItem(item) && PROTON_FIELDS.has(field)))
  && (provider !== secretsManager || (VAULT_ITEM_ID.test(item) && field === 'value'))
  && (provider !== macosKeychain || (connection === keychainConnection && field === 'password' && keychainItem(item) !== undefined))
  && (provider !== windowsCredential || (connection === windowsConnection && field === 'password' && windowsTarget(item)))
const sameConnection = (a, b) => a.provider === b.provider && a.connection === b.connection
const managedProviders = new Set(['bitwarden', ...tokenProviders.keys()])
const supportsManagedProviders = service => typeof service?.connectionOf === 'function'
const sameProviderProof = (left, right) => left !== undefined && right !== undefined
  && left.identity === right.identity && left.registration === right.registration && left.generation === right.generation

export function boundVaultReference(service, mapping) {
  if (mapping === undefined || !managedProviders.has(mapping.provider) || !supportsManagedProviders(service)) return mapping
  const active = service.connectionOf(mapping.provider)
  if (active === undefined || mapping.account !== active.identity) return undefined
  return { provider: mapping.provider, connection: active.identity, item: mapping.item, field: mapping.field }
}

const matchesLiveConnection = (service, mapping) => {
  if (mapping === undefined) return false
  if (managedProviders.has(mapping.provider) && supportsManagedProviders(service)) return boundVaultReference(service, mapping) !== undefined
  const active = service.activeConnection?.()
  return active === undefined || sameConnection(active, mapping)
}
const supportedProvider = (service, provider) => Array.isArray(service?.providers)
  ? service.providers.includes(provider) : provider === 'bitwarden'
const managerActivationOf = service => service?.activationId?.({ provider: secretsManager })
const validScope = scope => scope === 'all' || (Array.isArray(scope) && scope.every(id => typeof id === 'string'))
const plainObject = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
const purposeOf = purpose => typeof purpose === 'string' ? purpose.trim().slice(0, 300) : ''
function windowsTargets(rows) {
  const targets = new Set()
  for (const row of rows.values()) if (row.provider === windowsCredential) targets.add(row.item)
  return targets
}
function privateMappingMetadata(rows, editedName, editedPurpose) {
  const targets = windowsTargets(rows)
  for (const [name, row] of rows) {
    const purpose = name === editedName ? editedPurpose : row.purpose
    for (const target of targets) {
      if (mentionsWindowsTarget(name, target) || (typeof purpose === 'string' && mentionsWindowsTarget(purpose, target))) return true
    }
  }
  return false
}
const privateReference = 'PRIVATE_REFERENCE'
const vaultUnavailable = 'The vault did not answer; nothing was read. Ask again when it is available.'
const vaultLocked = 'The vault is locked. Unlock it in Settings › Vault and ask again; nothing was read.'
const ownChatCard = 'Secret cards only work in your current own chat.'
const hash = data => createHash('sha256').update(JSON.stringify(data), 'utf8').digest('hex')
const commandDigestOf = (tool, workdir, command) => hash({ v: 1, tool, workdir, command })
const fingerprintOf = ({ provider, connection, item, field, scope, account }) => hash({ provider, connection, item, field, scope, account })
const shellTool = name => name === 'bash' || name === 'pwsh'

async function probeVault(service, provider, settings = false) {
  if (!supportedProvider(service, provider)) return undefined
  let timer
  try {
    const answer = await Promise.race([
      new Promise(resolve => { timer = setTimeout(resolve, VAULT_STATUS_MS) }),
      Array.isArray(service.providers) ? service.status({ provider }) : service.status(),
    ])
    if (!plainObject(answer) || Object.keys(answer).some(key => key !== 'state' && key !== 'lastSync')) return undefined
    const { state, lastSync } = answer
    if (lastSync !== undefined && !Number.isFinite(lastSync)) return undefined
    if (state === 'unlocked' || state === 'locked' || state === 'unauthenticated') {
      return { state, ...(lastSync !== undefined ? { lastSync } : {}) }
    }
  } catch (error) {
    const reason = settings && provider === secretsManager ? secretsManagerReasons.get(error?.code) : undefined
    if (reason !== undefined) return { state: 'unavailable', reason }
    // The adapter's error may name its account or a vault reference.
  } finally { clearTimeout(timer) }
}
const vaultStatus = async (service, mapping) => {
  if (matchesLiveConnection(service, mapping)) return (await probeVault(service, mapping.provider))?.state
}
function pickerField(selector) {
  switch (selector) {
    case 'login.username': return { selector, label: 'Username' }
    case 'login.password': return { selector, label: 'Password' }
    case 'notes': return { selector, label: 'Notes' }
    default:
      if (validReference(selector) && selector.startsWith('field:') && selector.length > 6) {
        return { selector, label: selector.slice(6) }
      }
  }
}

export function normalizeName(raw) {
  return String(raw ?? '').trim().replace(/[\s-]+/g, '_').replace(/^\$(env:)?/i, '').replace(/^DSH_SECRET_/i, '').toUpperCase()
}

// encodeURIComponent leaves ' as is, but new URL() turns it into %27 in a query, so the
// URL sent out would hold a form the redactor does not know. Encoding these characters
// too keeps the sent URL equal to the text the redactor looks for.
export const encodeUrlComponent = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())

const quotePattern = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Consume escaped backslashes together: \\u is literal text, not a JSON escape.
const formTokens = /%[0-9a-fA-F]{2}|\\(?:u[0-9a-fA-F]{4}|\\)|[\s\S]/g
const hexToken = token => token.length === 3 && token[0] === '%' || token.length === 6 && token.startsWith('\\u')
const hexTokens = /%[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\\\/g
// Lower-cases only the hex digits of %XX and real \uXXXX escapes; the length never changes,
// so an offset in the key is an offset in the text.
const formKey = value => value.replace(hexTokens, token => token === '\\\\' ? token : token.toLowerCase())
const formPattern = value => value.replace(formTokens, token => hexToken(token)
  ? quotePattern(token).replace(/[a-fA-F]/g, c => `[${c.toLowerCase()}${c.toUpperCase()}]`)
  : quotePattern(token))
// A match that opens with a backslash is real only after an even run of backslashes:
// after an odd one, its backslash is the second half of an escaped `\\`.
const escapedAt = (text, index) => {
  let run = 0
  while (index - run > 0 && text[index - run - 1] === '\\') run++
  return run % 2 === 1
}
// The same test for many matches in one text: the backslash runs are counted once, so a
// long run holding many matches stays linear.
const escapedIn = (text) => {
  let runs
  return (index) => {
    if (runs === undefined) {
      runs = new Int32Array(text.length + 1)
      for (let i = 1; i <= text.length; i++) runs[i] = text[i - 1] === '\\' ? runs[i - 1] + 1 : 0
    }
    return runs[index] % 2 === 1
  }
}
// Cut pieces of an encoded form may start or end inside a %XX or \uXXXX token, where
// the token cannot be recognized, so their hex letters are compared in one case.
const foldHex = text => text.replace(/[A-F]/g, c => c.toLowerCase())
// KMP: the longest suffix of `text` that is a proper prefix of `form`, in linear time.
const failure = (form) => {
  const table = new Int32Array(form.length)
  for (let i = 1, k = 0; i < form.length; i++) {
    while (k && form[i] !== form[k]) k = table[k - 1]
    if (form[i] === form[k]) k++
    table[i] = k
  }
  return table
}
const overlap = (form, table, text) => {
  let k = 0
  for (let i = 0; i < text.length; i++) {
    while (k && text[i] !== form[k]) k = table[k - 1]
    if (text[i] === form[k]) k++
    if (k === form.length) k = table[k - 1]
  }
  return k
}
const reverse = text => text.split('').reverse().join('')
const uniqueValues = entries => {
  const seen = new Map()
  for (const entry of entries) {
    const prior = seen.get(entry.value)
    if (prior === undefined) seen.set(entry.value, entry)
    else if (entry.forced && !prior.forced) seen.set(entry.value, { ...prior, forced: true })
  }
  return [...seen.values()]
}

// One function that replaces every known value in a string, longest first so a value
// that contains another is replaced whole. JSON-escaped and URL-encoded forms are covered too.
// `wholeWords: false` matches a short value inside a word as well: the global policy keeps the
// lookarounds so a PIN does not hit ordinary words, while a caller that renders only a small,
// already-quoted answer (the capability probe) pays over-redaction instead of leaking an edge.
export function redactor(entries, { wholeWords = true } = {}) {
  const pairs = []
  for (const { name, value, forced } of entries) {
    if (typeof value !== 'string' || value === '' || (!forced && value.length < MIN_VALUE)) continue
    const label = `[secret:${name}]`
    const short = !forced && value.length < WHOLE_VALUE
    const escaped = JSON.stringify(value).slice(1, -1)
    const forms = new Set([value, escaped, escaped.replace(/[^\x00-\x7f]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)])
    // encodeURIComponent throws on a lone surrogate; it cannot sit in a URL anyway.
    if (value.isWellFormed()) {
      forms.add(encodeURIComponent(value))
      forms.add(encodeUrlComponent(value))
    }
    for (const form of forms) pairs.push([form, label, short, form === value])
  }
  pairs.sort((a, b) => b[0].length - a[0].length)
  if (pairs.length === 0) return text => text
  const labels = new Map()
  // An escape-led form (JSON or ASCII JSON starting with `\uXXXX`, `\"`...) is real only
  // after an even run of backslashes; the raw value is taken as it stands.
  const escapeLed = new Set()
  const sources = []
  for (const [value, label, short, raw] of pairs) {
    const key = formKey(value)
    if (!labels.has(key)) labels.set(key, label)
    if (!raw && value.startsWith('\\')) escapeLed.add(key)
    const source = formPattern(value)
    sources.push(short && wholeWords ? `(?<![\\p{L}\\p{N}])${source}(?![\\p{L}\\p{N}])` : source)
  }
  // A form that is another secret's raw value is taken as it stands, whatever precedes it.
  for (const [value, , , raw] of pairs) if (raw) escapeLed.delete(formKey(value))
  // Compiled on first use, so text without a secret never builds it. A pattern too large
  // for the engine falls back to one pattern per form, longest first; its error is never
  // let out, since its message quotes the secrets.
  let patterns
  // V8 compiles a pattern on its first run, so a test run is part of building one.
  const build = (source) => {
    const pattern = new RegExp(source, 'gu')
    pattern.test('')
    return pattern
  }
  const compile = () => {
    if (patterns) return patterns
    try { patterns = [build(sources.join('|'))] } catch {
      // A form whose own pattern is too large is searched literally, in its exact case
      // and with its hex in one case (formKey keeps offsets).
      patterns = sources.map((source, i) => {
        try { return build(source) } catch { return pairs[i][0] }
      })
    }
    return patterns
  }
  const rejected = (escaped, start, match) => match.startsWith('\\') && escapeLed.has(formKey(match)) && escaped(start)
  // Whole matches as [start, end, label]. History also needs overlapping matches.
  const wholeMatches = (text, overlaps = false) => {
    const found = []
    const escaped = escapedIn(text)
    const list = compile()
    const single = list.length === 1 && typeof list[0] !== 'string'
    const take = (start, end, match) => {
      if (!overlaps && !single && found.some(([from, to]) => from < end && start < to)) return
      found.push([start, end, labels.get(formKey(match))])
    }
    let textKey
    for (const pattern of list) {
      if (typeof pattern === 'string') {
        const literal = (source, form) => {
          for (let at = source.indexOf(form); at !== -1; at = source.indexOf(form, at + 1)) {
            const match = text.slice(at, at + form.length)
            if (!rejected(escaped, at, match)) take(at, at + form.length, match)
          }
        }
        literal(text, pattern)
        // Its hex in another case: found with every A-F folded, then kept only where the
        // text differs from the form inside its hex tokens alone.
        textKey ??= foldHex(text)
        const key = formKey(pattern)
        for (let at = textKey.indexOf(foldHex(pattern)); at !== -1; at = textKey.indexOf(foldHex(pattern), at + 1)) {
          const match = text.slice(at, at + pattern.length)
          if (match !== pattern && formKey(match) === key && !rejected(escaped, at, match)) take(at, at + pattern.length, match)
        }
        continue
      }
      pattern.lastIndex = 0
      for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        // A rejected escape may hide a secret inside it: search again one step on.
        if (rejected(escaped, match.index, match[0])) { pattern.lastIndex = match.index + 1; continue }
        take(match.index, match.index + match[0].length, match[0])
        if (overlaps) pattern.lastIndex = match.index + (text.codePointAt(match.index) > 0xFFFF ? 2 : 1)
      }
    }
    return found.sort((x, y) => x[0] - y[0])
  }
  const rawForms = [...new Set(pairs.map(([form]) => form))]
  const keys = [...labels.keys()]
  // Literal precheck: an exact form, or a form with its hex in another case. Folding
  // every A-F (not only hex tokens, which a stray `%` before a form would misalign) finds
  // a superset of what the pattern matches.
  const foldedForms = [...new Set(keys.map(foldHex))]
  const present = (text) => {
    if (rawForms.some(form => text.includes(form))) return true
    if (!text.includes('%') && !text.includes('\\')) return false
    const folded = foldHex(text)
    return foldedForms.some(form => folded.includes(form))
  }
  // One edge per exact form: two secrets whose forms differ only in case keep both.
  // Every form may open a long kept tail (see TAIL_FLOOR); only a long one (more than
  // EDGE_MIN characters, not short) may leave a piece at a cut edge.
  // A value saved under two names keeps the first name, as whole matches do.
  // A form shared with a longer or raw value keeps that one's cut edges as well.
  const edges = [...pairs.reduce((map, pair) => {
    const known = map.get(pair[0])
    if (known === undefined) return map.set(...edgeOf(pair))
    const [, other] = edgeOf(pair)
    known.short &&= other.short
    known.raw ||= other.raw
    known.cut ||= other.cut
    return map
  }, new Map()).values()]
  function edgeOf([form, label, short, raw]) {
      const folded = formKey(form) !== form || /%[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}/.test(form)
      const key = folded ? foldHex(form) : form
      // Hex digits inside the form's %XX and \uXXXX tokens: the only places a cut piece
      // may differ from the form in case.
      const hex = new Uint8Array(form.length)
      for (const token of form.matchAll(/%[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\\\/g)) {
        if (token[0] !== '\\\\') for (let i = token.index + (token[0][0] === '%' ? 1 : 2); i < token.index + token[0].length; i++) hex[i] = 1
      }
      return [form, { key, form, label, raw, short, folded, hex, rev: reverse(key), cut: !short && form.length > EDGE_MIN }]
  }
  const longest = pairs[0][0].length
  const anchors = new Set(edges.filter(edge => edge.cut).flatMap(({ key }) => [key.slice(0, EDGE_MIN), key.slice(-EDGE_MIN)]))
  // Literal anchors, no `u` flag, so an anchor cut inside a surrogate pair still matches.
  const anchorPattern = anchors.size ? new RegExp([...anchors].map(quotePattern).join('|')) : null
  // Every region to replace: whole matches, plus cut pieces at the edges of a cut text.
  // Overlapping regions merge into one, labelled by every secret in it, and text outside
  // them is never reprocessed, so word boundaries stay as they were.
  const regions = (text, cut, overlaps = false) => {
    const found = present(text) ? wholeMatches(text, overlaps) : []
    const long = text.length >= TAIL_FLOOR
    const foldedText = cut || long ? foldHex(text) : ''
    cut = cut && (anchorPattern.test(text) || anchorPattern.test(foldedText))
    if (cut || long) {
      const labelsIn = Array.from(text.matchAll(/\[secret:[^\]\r\n]*\]/g), match => [match.index, match.index + match[0].length])
      // Only where a cut lands: DSH keeps a stream's tail, so a suffix piece opens the
      // text (or the stream after `[stderr]`); a head cut leaves a prefix piece at the
      // end (or before DSH's truncation notice). A byte cut inside a character decodes
      // to up to three U+FFFD first. Pieces elsewhere are ordinary text.
      // Each start is [where the cut lands, where the piece begins]: the replacement
      // characters go with the piece.
      const starts = [0], ends = cut ? [text.length] : []
      if (cut) for (let at = text.indexOf(STDERR); at !== -1; at = text.indexOf(STDERR, at + 1)) starts.push(at + STDERR.length)
      if (cut) for (let at = text.indexOf(TRUNCATED); at !== -1; at = text.indexOf(TRUNCATED, at + 1)) ends.push(at)
      const begins = starts.map((start) => {
        let at = start
        for (let n = 0; n < 3 && text[at] === '\uFFFD'; n++) at++
        return [start, at]
      })
      // Folding matched the piece; outside hex tokens it must match in exact case.
      const exact = (edge, start, size, at) => {
        if (!edge.folded) return true
        for (let i = 0; i < size; i++) {
          if (text[start + i] !== edge.form[at + i] && !edge.hex[at + i]) return false
        }
        return true
      }
      const wholes = found.slice()
      // As in #1237: a whole value that opens a long text is replaced whole; only a longer
      // piece (of another value) may take its place there.
      let openWhole = 0
      if (long) for (const [form] of pairs) if (form.length > openWhole && text.startsWith(form)) openWhole = form.length
      const followed = new Set()
      const offer = (start, end, edge, min = EDGE_MIN, origin = start, opening = false) => {
        if (end - start < min) return
        if (opening) {
          // A whole value that begins inside an opening piece and runs past it would be
          // split by it: the piece stops before it, so the pattern replaces it whole.
          let lo = 0, hi = wholes.length
          while (lo < hi) { const mid = (lo + hi) >> 1; if (wholes[mid][0] <= start) lo = mid + 1; else hi = mid }
          for (let k = lo; k < wholes.length && wholes[k][0] < end; k++) if (wholes[k][1] > end) end = wholes[k][0]
          if (end - start < min) return
        }
        if (!edge.raw && text[start] === '\\' && escapedAt(text, start)) return
        if (labelsIn.some(([from, to]) => from < end && start < to)) return
        found.push([origin, end, edge.label])
        // The text after an opening piece starts where the piece was cut away, as if it
        // began there: a short value right after it stands alone.
        if (opening && !followed.has(end)) {
          followed.add(end)
          // Two more units: the word check after a short value may read a surrogate pair.
          const next = wholeMatches(text.slice(end, end + longest + 2))[0]
          if (next !== undefined && next[0] === 0) found.push([end, end + next[1], next[2]])
        }
      }
      // A short value's piece counts only where it stands alone: a letter or digit right
      // after it is part of a word.
      const word = (edge, end) => !(edge.short && wholeWords && /[\p{L}\p{N}]/u.test(text.charAt(end)))
      for (const edge of edges) {
        if (!edge.cut && !long) continue
        const source = edge.folded ? foldedText : text
        const length = edge.key.length
        for (let i = 0; i < begins.length; i++) {
          const [landed, from] = begins[i]
          // A long text's opening piece may be as short as a value (the tail rule);
          // every other cut edge needs EDGE_MIN characters.
          const opensLong = long && i === 0
          const min = opensLong ? MIN_VALUE : EDGE_MIN
          if (!edge.cut && !opensLong) continue
          const window = source.slice(from, from + length - 1)
          if (window.length < min || !edge.key.includes(window.slice(0, min))) continue
          edge.revTable ??= failure(edge.rev)
          // A border that fails the exact check gives way to the next shorter one.
          let size = overlap(edge.rev, edge.revTable, reverse(window))
          while (size >= min && (!exact(edge, from, size, length - size) || !word(edge, from + size))) size = edge.revTable[size - 1]
          if (opensLong && size <= openWhole) continue
          offer(from, from + size, edge, min, landed, true)
        }
        if (!edge.cut) continue
        for (const to of ends) {
          const window = source.slice(Math.max(0, to - length + 1), to)
          if (!window.includes(edge.key.slice(0, EDGE_MIN))) continue
          edge.table ??= failure(edge.key)
          let size = overlap(edge.key, edge.table, window)
          while (size >= EDGE_MIN && !exact(edge, to - size, size, 0)) size = edge.table[size - 1]
          offer(to - size, to, edge)
        }
      }
    }
    found.sort((x, y) => x[0] - y[0] || y[1] - x[1])
    const merged = []
    for (const [start, end, label] of found) {
      const last = merged.at(-1)
      if (last && start < last[1]) {
        // A region inside another adds nothing; one running past it adds its label.
        if (end > last[1]) {
          last[1] = end
          if (!last[2].includes(label)) last[2].push(label)
        }
      } else merged.push([start, end, [label]])
    }
    return merged
  }
  // Edges count only in text known to be cut: a rendered DSH result carries its notice,
  // and `cut` serves a stream's `{ text, truncated: true }` (see redactDeep).
  const apply = (text, cut) => {
    if (typeof text !== 'string') return text
    const found = regions(text, Boolean(anchorPattern) && (cut || text.includes(TRUNCATED)))
    if (found.length === 0) return text
    const chunks = []
    let cursor = 0
    for (const [start, end, names] of found) {
      chunks.push(text.slice(cursor, start), names.join(''))
      cursor = end
    }
    chunks.push(text.slice(cursor))
    return chunks.join('')
  }
  const redact = text => apply(text, false)
  redact.cut = text => apply(text, true)
  redact.lookahead = longest + 2
  redact.ranges = text => regions(text, Boolean(anchorPattern) && text.includes(TRUNCATED), true)
    .map(([start, end, names]) => [start, end, names.join('')])
  return redact
}

// Maps/sets (including weak), dates, regexps, buffers/views, promises, boxed
// primitives, WeakRefs and functions are opaque, including their subclasses: their
// contents are never walked. JSON still writes an opaque object's own fields (unless it
// has toJSON), so those are redacted, and a String object is written as its text.
const opaquePrototypes = new Set([
  Map, Set, WeakMap, WeakSet, Date, RegExp, ArrayBuffer, SharedArrayBuffer,
  Promise, String, Number, Boolean, BigInt, Symbol, WeakRef, DataView,
].map(type => type.prototype))
opaquePrototypes.add(Object.getPrototypeOf(Uint8Array.prototype))
const opaqueObject = value => types.isMap(value) || types.isSet(value) || types.isWeakMap(value)
  || types.isWeakSet(value) || types.isDate(value) || types.isRegExp(value)
  || types.isAnyArrayBuffer(value) || types.isArrayBufferView(value)
  || types.isPromise(value) || types.isBoxedPrimitive(value)
const builtinToJSON = new Set([Date.prototype.toJSON, Buffer.prototype.toJSON])
const errorFields = new Set(['message', 'stack', 'cause', 'errors'])
const FAST = Object.freeze({ enumerable: true })
const REDACTION_FAILED = '[redacted: redaction failed]'
const arrayIndex = /^(0|[1-9][0-9]{0,9})$/
const isIndex = key => arrayIndex.test(key) && Number(key) < 0xffffffff

// Returns the same reference when nothing changed, so callers can tell cheaply.
export function redactDeep(value, redact) {
  // A redactor that fails must not hand the text back: it may hold a secret.
  const replace = (text, cut = false) => {
    try {
      const result = cut && typeof redact.cut === 'function' ? redact.cut(text) : redact(text)
      return typeof result === 'string' ? result : REDACTION_FAILED
    } catch { return REDACTION_FAILED }
  }
  if (typeof value === 'string') return replace(value)
  const records = new Map()
  const pending = []
  const visit = node => {
    if (node === null || typeof node !== 'object') return null
    if (records.has(node)) return records.get(node)
    const record = { node, parents: [], props: [], dirty: false }
    records.set(node, record)
    pending.push(record)
    return record
  }
  const root = visit(value)
  if (!root) return value
  for (let i = 0; i < pending.length; i++) {
    const record = pending[i]
    const node = record.node
    let props
    try {
      record.proto = Object.getPrototypeOf(node)
      // A URL has no own enumerable field, only its href: a redacted href is rebuilt as a
      // URL where it still parses, and its JSON form (the href string) is redacted either way.
      if (node instanceof URL) {
        const href = node.href
        const replaced = replace(href)
        if (replaced !== href) {
          record.dirty = true
          try { record.replacement = new URL(replaced) } catch { record.replacement = replaced }
        }
        continue
      }
      // A native Error stays an Error whatever its prototype was set to.
      record.error = types.isNativeError(node)
      // A native Map, Date... stays opaque even with a null prototype. Plain objects
      // (most of every payload) skip the check.
      record.opaque = !record.error && record.proto !== Object.prototype && !Array.isArray(node) && opaqueObject(node)
      if (!record.opaque && record.proto !== Object.prototype && record.proto !== Array.prototype && record.proto !== null) {
        const seen = new Set()
        for (let proto = record.proto; proto !== null; proto = Object.getPrototypeOf(proto)) {
          if (seen.has(proto)) throw new TypeError('prototype cycle')
          if (opaquePrototypes.has(proto)) { record.opaque = !record.error; break }
          seen.add(proto)
          if (proto === Error.prototype) record.error = true
        }
      }
      if (record.opaque) {
        if (types.isStringObject(node)) {
          const text = String.prototype.valueOf.call(node)
          const replaced = replace(text)
          if (replaced !== text) { record.dirty = true; record.replacement = new String(replaced) }
          continue
        }
        // A Date or a Buffer writes itself through its built-in toJSON, never its own fields.
        if (types.isBoxedPrimitive(node) && !types.isSymbolObject(node) || builtinToJSON.has(node.toJSON) && !Object.hasOwn(node, 'toJSON')) continue
      }
      record.proxy = types.isProxy(node)
      record.array = Array.isArray(node)
      // Plain data (not a Proxy) is read like JSON: own enumerable keys and their
      // values. Full descriptors are taken only for a node that gets copied.
      if (!record.error && !record.opaque && !record.proxy && (record.proto === Object.prototype || record.proto === Array.prototype || record.proto === null)) {
        record.fast = true
        // Arrays serialize every index, enumerable or not.
        const names = record.array
          ? Object.getOwnPropertyNames(node).filter(key => key !== 'length' && (isIndex(key) || Object.prototype.propertyIsEnumerable.call(node, key)))
          : Object.keys(node)
        props = names.map(key => ({ key, descriptor: FAST }))
      } else if (record.opaque) {
        // Only the own fields JSON writes; a typed array's elements are numbers.
        props = Object.keys(node).filter(key => !(types.isTypedArray(node) && isIndex(key)))
          .map(key => ({ key, descriptor: Object.getOwnPropertyDescriptor(node, key) }))
      } else props = Reflect.ownKeys(node).map(key => ({ key, descriptor: Object.getOwnPropertyDescriptor(node, key) }))
      // A proxy may remove a key between ownKeys and descriptor inspection.
      props = props.filter(prop => prop.descriptor)
      // An Error's message or stack read through its prototype (a subclass getter) is
      // redacted into an own property of the copy, as #1237 reads them directly.
      if (record.error) for (const key of ['message', 'stack']) {
        if (props.some(prop => prop.key === key)) continue
        let item
        try { item = node[key] } catch { continue }
        if (typeof item === 'string') props.push({ key, descriptor: { value: item, enumerable: false, writable: true, configurable: true } })
      }
      if (record.array && !record.fast) {
        record.length = props.find(prop => prop.key === 'length').descriptor
        if (!Number.isInteger(record.length.value) || record.length.value < 0 || record.length.value > 0xffffffff) continue
      }
    } catch { continue }
    record.props = props
    // A DSH output stream `{ text, truncated: true }` was cut, so its text edges count.
    let cut = false
    try { cut = props.some(prop => prop.key === 'truncated') && node.truncated === true } catch {}
    for (const prop of props) {
      const { key, descriptor } = prop
      prop.nextKey = key
      if (typeof key !== 'string' || !(descriptor.enumerable || record.error && errorFields.has(key) || record.array && isIndex(key))) continue
      // Array indices stay: renaming one would drop the element.
      prop.nextKey = record.array && isIndex(key) ? key : replace(key)
      if (prop.nextKey !== key) record.dirty = true
      let item
      // A Proxy is read through its get trap, as JSON reads it.
      try { item = descriptor === FAST || record.proxy ? node[key] : 'value' in descriptor ? descriptor.value : descriptor.get ? Reflect.apply(descriptor.get, node, []) : undefined } catch { continue }
      prop.read = true
      prop.value = typeof item === 'string' ? replace(item, cut && key === 'text') : item
      if (typeof item === 'string' && prop.value !== item) record.dirty = true
      prop.child = visit(item)
      if (prop.child) prop.child.parents.push(record)
    }
  }
  // Propagate through reverse edges before allocating: cycles copy as a unit.
  const dirty = pending.filter(record => record.dirty)
  for (let i = 0; i < dirty.length; i++) {
    for (const parent of dirty[i].parents) {
      if (parent.dirty) continue
      parent.dirty = true
      dirty.push(parent)
    }
  }
  if (!root.dirty) return value
  for (const record of dirty) {
    if (!record.fast) continue
    const node = record.node
    const walked = new Map(record.props.map(prop => [prop.key, prop]))
    record.props = Reflect.ownKeys(node).map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(node, key)
      let prop = walked.get(key)
      if (!prop) {
        prop = { key, nextKey: key }
        // A key that appeared after the walk (a getter that caches) is redacted on its own.
        if (typeof key === 'string' && descriptor && 'value' in descriptor && (descriptor.enumerable || record.array && isIndex(key))) {
          prop.nextKey = record.array && isIndex(key) ? key : replace(key)
          prop.read = true
          prop.value = typeof descriptor.value === 'string' ? replace(descriptor.value) : redactDeep(descriptor.value, redact)
        }
      }
      prop.descriptor = descriptor
      return prop
    })
    if (record.array) record.length = Object.getOwnPropertyDescriptor(node, 'length')
  }
  for (const record of dirty) {
    if (record.replacement !== undefined) record.copy = record.replacement
    else if (record.array) {
      record.copy = new Array(record.length.value)
      // An Array subclass keeps its prototype (and so its methods).
      if (record.proto !== Array.prototype) Object.setPrototypeOf(record.copy, record.proto)
    }
    else if (record.error) {
      record.copy = new Error()
      for (const key of Reflect.ownKeys(record.copy)) Reflect.deleteProperty(record.copy, key)
      Object.setPrototypeOf(record.copy, record.proto)
    } else record.copy = Object.create(record.proto)
  }
  // A tool result can arrive deep-frozen: the copy gets fresh writable, configurable
  // properties, so later hooks can still change it. A walked accessor becomes a data
  // property holding the redacted value; any other accessor keeps its getter and setter.
  for (const record of dirty) {
    if (record.replacement !== undefined) continue
    const used = new Set(record.array ? ['length'] : [])
    for (const prop of record.props) {
      if (record.array && prop.key === 'length') continue
      let key = prop.nextKey
      if (typeof key === 'string') {
        let suffix = record.suffixes?.get(prop.nextKey) ?? 2
        const outside = record.array && /^(0|[1-9][0-9]*)$/.test(key)
          && Number(key) < 0xffffffff && Number(key) >= record.length.value
        if (outside) key = `${prop.nextKey}#${suffix++}`
        while (used.has(key)) key = `${prop.nextKey}#${suffix++}`
        // Many keys that redact to one label continue the count instead of starting over.
        if (suffix > 2) (record.suffixes ??= new Map()).set(prop.nextKey, suffix)
      }
      used.add(key)
      const { enumerable, get, set } = prop.descriptor
      const descriptor = prop.read || 'value' in prop.descriptor
        ? { value: prop.read ? (prop.child?.dirty ? prop.child.copy : prop.value) : prop.descriptor.value, enumerable, writable: true, configurable: true }
        : { get, set, enumerable, configurable: true }
      Object.defineProperty(record.copy, key, descriptor)
    }
    if (record.array) Object.defineProperty(record.copy, 'length', { value: record.length.value, writable: true })
  }
  return root.copy
}

export { freezeLoopRequest }

export function install(rt) {
  const { ctx, home, state } = rt
  const humanSecretAdmission = installHumanSecretAdmission(rt, copyIdentities)
  const path = join(home, 'secrets.json')
  const sourcesPath = join(home, 'vault-sources.json')
  const auditPath = join(home, 'vault-audit.jsonl')

  // `session` is kept beside an empty Bot list, never in `scope`: a version without it reads
  // an unknown scope as every Bot, but reads this entry as no Bot's.
  /** @type {Map<string, {name:string, value:string, purpose:string, scope:'all'|string[], session?:string, requestedBy:string|null, createdAt:number, updatedAt:number, lastUsedAt?:number}>} */
  let secrets = new Map()
  let sources = new Map()
  let sourcesBroken = false
  let sourcesPresent = false
  let secretSources
  let detachProviderStorage
  let vaultDetached = false
  let vaultAttachment
  const vaultActions = new AsyncLocalStorage()
  const vaultRefusal = () => refusal(/^pt(?:-|$)/i.test(rt.uiLocale?.() ?? '')
    ? 'Instale e ative o Vault para salvar isto.' : 'Install Vault and turn it on to save this.')
  function requireVault(attachment) {
    const operation = vaultActions.getStore()
    if (arguments.length === 0) attachment = operation === undefined ? vaultAttachment : operation.attachment
    if (attachment === undefined || attachment !== vaultAttachment || attachment.signal.aborted) throw vaultRefusal()
    return attachment
  }
  const inVaultLifetime = task => vaultActions.getStore() === undefined
    ? vaultActions.run({ attachment: vaultAttachment }, task) : task()
  let credentialGeneration = new AbortController()
  let credentialSelection
  let sourcesSnapshot
  let typedStamp
  // A value from a dual name may already have reached a consumer. Keep masking it
  // for this process even after either stored definition is removed.
  const dualValues = new Map()
  let loaded = null
  let writing = Promise.resolve()
  let mutations
  let redact = text => text
  let redactAnywhere = text => text
  let savedRedactionEntries = []
  let outputRedaction
  let refreshEnv = () => {}
  let learningScrub
  let notifiedState
  let stopped = false
  let storeState
  let publicationAuthority
  let storeUnavailable = new Set()
  // One remembered value per storage source and name.
  const remembered = new Map()
  // Ephemeral plaintext values from secret-refs and temp 0600 files stay masked.
  const ephemeralSources = new Map()
  // Ref-backed capability secrets admitted by one-time secret-ref:<32hex>.
  const refSecrets = new Map()
  // Vault-backed capability secrets admitted by secret-ref when Vault is attached.
  const vaultAdmittedByCap = new Map()
  // Group secret approvals keyed by `${roomId}\n${name}\n${botId}`.
  const approvedGroupRequesters = new Set()
  const clearApprovedGroupRequesters = ({ name, botId } = {}) => {
    for (const key of [...approvedGroupRequesters]) {
      const [, reqName, reqBotId] = key.split('\n')
      if ((name === undefined || reqName === name) && (botId === undefined || reqBotId === botId)) {
        approvedGroupRequesters.delete(key)
      }
    }
  }
  const ephemeralRedactionEntries = () => {
    const entries = []
    for (const [value, name] of ephemeralSources) {
      entries.push({ name, value })
      if (value.includes('\n') || value.includes('\r')) {
        for (const line of value.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed.length >= MIN_VALUE && !/^-----(?:BEGIN|END)\s+[A-Z0-9 ]+-----$/.test(trimmed)) {
            entries.push({ name, value: trimmed })
            if (line !== trimmed && line.length >= MIN_VALUE) entries.push({ name, value: line })
          }
        }
      }
    }
    return entries
  }
  const rebuildRedactors = () => {
    const unique = uniqueValues([...savedRedactionEntries, ...ephemeralRedactionEntries()])
    redact = redactor(unique)
    redactAnywhere = redactor(unique, { wholeWords: false })
    outputRedaction = undefined
  }
  const trackEphemeralPlaintext = (value, name = 'SECRET') => {
    if (typeof value !== 'string' || value.length < MIN_VALUE) return
    ephemeralSources.set(value, String(name || 'SECRET'))
    if (savedRedactionEntries.length > 0 || ephemeralSources.size > 0) rebuildRedactors()
  }
  const pruneEphemeralPlaintext = (value) => {
    if (typeof value !== 'string' || !ephemeralSources.has(value)) return
    if (secretRefs.hasActivePlaintext(value)) return
    ephemeralSources.delete(value)
    rebuildRedactors()
  }
  const secretRefs = createSecretRefs({
    dir: home,
    warn: (...args) => rt.warn(...args),
    onPlaintext: (value, name) => trackEphemeralPlaintext(value, name),
    onPlaintextRemoved: (value) => pruneEphemeralPlaintext(value),
    onAdmittedRemoved: (name) => {
      refSecrets.delete(name)
      refreshEnv()
    },
  })
  const remember = (source, name, value) => remembered.set(source + '\0' + name, { source, name, value })
  let storeKeyUnread = false
  let legacyInventory
  let legacyConflict = new Set()
  let storeBlocked = false
  let backupStamp
  const restrictedLocally = new Map()
  const inFlight = new Set()
  const retired = new Map()
  const storage = createSecretStore(home, {
    service: () => secretSources,
    valuesAvailable: () => sourcesPresent,
    writeAttachment: requireVault,
    vaultSignal: () => vaultAttachment?.signal,
    onPublish() { publicationAuthority = { generation: rt.teamGeneration?.(), attachment: vaultAttachment } },
    onSwitch: switchToConfirmed,
    canWrite() {
      const reader = rt.readOnly()
      if (stopped || reader !== undefined || !rt.holdsLock()) throw refusal(reader ?? 'This host cannot save the Bot team.')
    },
  })

  const redactorForOutput = token => {
    const connectorFields = Object.entries(state.connectors ?? {}).map(([id, saved]) => [id, saved?.custom?.headers, saved?.custom?.env])
    const connectorKey = JSON.stringify(connectorFields)
    const retiredEntries = [...retired.values()].filter(entry => token === undefined || entry.tokens.has(token))
    if (retiredEntries.length === 0 && outputRedaction?.connectorKey === connectorKey) return outputRedaction.redact
    // Credential-like connector fields are only used to mask tool and model output.
    const entries = []
    for (const [id, headers, env] of connectorFields) {
      for (const [kind, fields, prefix] of [['headers', headers, 'HEAD_'], ['env', env, '']]) {
        for (const [key, value] of Object.entries(fields ?? {})) {
          const name = envSecretOf(id, `${prefix}${key}`)
          for (const { forms, forced } of credentialParts(kind, key, value)) {
            for (const form of forms ?? []) entries.push({ name, value: form, forced })
          }
        }
      }
    }
    entries.push(...retiredEntries)
    const active = [...savedRedactionEntries, ...ephemeralRedactionEntries()]
    const mask = entries.length > 0 ? redactor(uniqueValues([...active, ...entries])) : active.length > 0 ? redact : undefined
    if (retiredEntries.length === 0) outputRedaction = { connectorKey, redact: mask }
    return mask
  }

  const changed = () => {
    // A withheld legacy row still needs masking, even while it cannot be used.
    const entries = [...secrets.values()]
    for (const [name, row] of legacyInventory?.rows ?? []) {
      if (secrets.get(name)?.value !== row.value) entries.push(row)
    }
    const isCurrent = (name, value) => secrets.get(name)?.value === value || legacyInventory?.rows.get(name)?.value === value
    for (const { name, value } of entries) {
      if (sources.has(name) && !dualValues.has(value)) dualValues.set(value, name)
    }
    if (inFlight.size > 0) {
      for (const { name, value } of savedRedactionEntries) {
        if (isCurrent(name, value)) continue
        const entry = retired.get(value) ?? { name, value, tokens: new Set() }
        for (const token of inFlight) entry.tokens.add(token)
        retired.set(value, entry)
      }
    }
    for (const [value, name] of dualValues) {
      if (!isCurrent(name, value)) entries.push({ name, value })
    }
    // Remembered values cover keys that cannot be read now; each name keeps its own entry.
    if (sourcesPresent) for (const { name, value } of remembered.values()) entries.push({ name, value })
    savedRedactionEntries = entries
    const unique = uniqueValues([...entries, ...ephemeralRedactionEntries()])
    redact = redactor(unique)
    redactAnywhere = redactor(unique, { wholeWords: false })
    outputRedaction = undefined
    refreshEnv()
    learningScrub = rt.secretsChanged?.()
    void learningScrub?.catch(() => {})
    rt.inboxChanged?.()
  }

  function notifyIfSecretsChanged() {
    // File generations track the reviewed authority. Open rows and mappings also
    // capture availability and effective Bot and Session scopes without a file change.
    const current = hash({
      team: storeState?.teamTag, store: storeState?.storeId, revision: storeState?.storeRev,
      valid: storeState?.valid, typedStamp, blocked, readOnly: loadedReadOnly,
      sourcesPresent, vaultDetached, sourcesBroken, sources: [...sources],
      providers: supportsManagedProviders(secretSources) ? secretSources.providers : undefined,
      storeBlocked, unavailable: [...storeUnavailable], conflicts: [...legacyConflict], secrets: [...secrets],
    })
    if (current === notifiedState) return
    // Record the private digest before calling listeners that may read secrets again.
    notifiedState = current
    changed()
  }

  // Error messages from JSON.parse quote the file, so only the code or name is logged.
  const reason = error => error?.code ?? error?.name ?? 'error'
  const copyUnavailable = name => {
    const doc = storeState?.doc
    const row = doc?.items[name]
    const source = copiedSource(doc, row?.source)
    return source !== undefined && (!copyRef({ ...source, item: row?.item, field: row?.field })
      || !supportedProvider(secretSources, source.provider))
  }
  const unavailable = name => !sourcesPresent || copyUnavailable(name) || sourcesBroken || sources.has(name)
    || storeBlocked || storeUnavailable.has(name) || legacyConflict.has(name)
  const sourceReason = (name) => {
    if (sourcesBroken) return brokenSources
    if (!sources.has(name)) return undefined
    if (hasStored(name)) return dualSource(name)
    return sourcesPresent
      ? `${name} comes from a vault, and this version of the Bot team cannot use vault secrets yet.`
      : `${name} is unavailable because the vault plugin is off.`
  }
  const storedReason = name => !sourcesPresent || copyUnavailable(name) || storeBlocked || storeUnavailable.has(name) || legacyConflict.has(name)
    ? `${name} is unavailable. Check Settings › Secrets.` : undefined
  const secretHeldReason = name => {
    if (hasRefSecret(name)) return undefined
    return sourceReason(name) ?? storedReason(name) ?? (held(secrets.get(name)) ? heldReason(name) : undefined)
  }
  const refuseTypedWrite = (name) => {
    if (sourcesBroken || sources.has(name)) throw refusal(sourcesBroken ? brokenSources : mappedWrite(name))
    const doc = storeState?.doc
    const sourceId = doc?.items[name]?.source
    const provider = copiedSource(doc, sourceId)?.provider
    if (unsupportedProvider(provider)) throw refusal(storedReason(name))
    if (sourceId && sourceId !== 'typed' && !legacyConflict.has(name)) {
      throw refusal(copyTexts(provider).typedWrite)
    }
  }
  const hasStored = name => secrets.has(name) || Object.hasOwn(storeState?.doc?.items ?? {}, name) || legacyInventory?.rows.has(name) === true
  // A saved name is taken as it is: an imported copy can keep a name normalizeName would change (DSH_SECRET_TOKEN).
  // Pasted text is trimmed first, so the exact lookup and the fallback read the same name.
  const savedName = raw => {
    const name = typeof raw === 'string' ? raw.trim() : raw
    return typeof name === 'string' && (hasStored(name) || legacyConflict.has(name)) ? name : normalizeName(name)
  }
  function advanceCredentialGeneration() {
    const previous = credentialGeneration
    credentialGeneration = new AbortController()
    previous.abort()
  }

  function retireVault(attachment) {
    if (attachment === undefined || vaultAttachment !== attachment) return
    vaultAttachment = undefined
    sourcesPresent = false
    vaultDetached = true
    attachment.abort()
    advanceCredentialGeneration()
    detachProviderStorage?.()
    detachProviderStorage = undefined
    secretSources = undefined
    storage.clear()
    refreshSecrets(true)
  }

  const tokenState = new Map([...tokenProviders.keys()].map(provider => [provider, {
    entry: new AbortController(), restoreEntry: new AbortController(),
    revision: undefined, restoreWaiting: false, restoreAt: 0, maintenance: undefined,
    heldLocked: false, failedAt: 0, failedWaits: false, savedActivation: undefined,
  }]))
  const managerState = tokenState.get(secretsManager)
  // legacyCleanup retains the label and hash last seen in a trusted store, in case Sign out follows an
  // unconfirmed write. legacyRefused retains the keychain hash of a token the server refused at migration.
  managerState.legacyCleanup = undefined
  managerState.legacyRefused = undefined

  function attachVault(service) {
    if (service === undefined) return
    retireVault(vaultAttachment)
    const attachment = new AbortController()
    vaultAttachment = attachment
    credentialSelection = service.providerSelection
    secretSources = service
    let onePasswordRegistered = supportedProvider(service, onepasswordService)
    detachProviderStorage = service.bindBitwardenStorage?.({
      checkout: review => mutate(async () => {
        requireVault(attachment)
        await loadSecrets()
        requireVault(attachment)
        const base = storeState
        const record = await storage.connection(base, 'bitwarden', publicationFence())
        if (review !== undefined && (base.storeId !== review.storeId || base.storeRev !== review.storeRev
          || hash(record ?? null) !== review.fingerprint)) throw secretsChanged()
        return { record, storeId: base.storeId, review }
      }),
      commit: (expected, value, signal) => mutate(async () => {
        requireVault(attachment)
        await loadSecrets()
        requireVault(attachment)
        const base = storeState
        const fence = publicationFence()
        const check = () => {
          fence()
          if (signal?.aborted || service !== secretSources) throw secretsChanged()
        }
        check()
        if (base.storeId !== expected.storeId) return false
        if (expected.review !== undefined && base.storeRev !== expected.review.storeRev) return false
        const record = await storage.connection(base, 'bitwarden', check)
        if (hash(record ?? null) !== hash(expected.record ?? null)) return false
        await storage.writeConnection(base, 'bitwarden', value, check)
        refreshSecrets(true)
        return true
      }),
      providersChanged: () => {
        if (vaultAttachment !== attachment) return
        queueMicrotask(notifyIfSecretsChanged)
        const providers = service.providers
        if (Array.isArray(providers) && !providers.includes(secretsManager)) {
          managerState.heldLocked = false
          cancelTokenRestore(managerState)
        }
        // Registration changes also prompt Secrets Manager to check for legacy tokens and pending cleanup.
        queueProviderMaintenance(service, secretsManager)

        const registered = Array.isArray(providers) && providers.includes(onepasswordService)
        if (registered === onePasswordRegistered) return
        onePasswordRegistered = registered
        if (registered) queueProviderMaintenance(service, onepasswordService)
        else {
          const state = tokenState.get(onepasswordService)
          state.heldLocked = false
          cancelTokenEntry(state)
        }
      },
    })
    vaultDetached = false
    loaded = null
    sourcesPresent = true
    queueMicrotask(queueStoreMaintenance)
    for (const [provider, state] of tokenState) {
      state.heldLocked = false
      cancelTokenRestore(state)
      queueProviderMaintenance(service, provider)
    }
    return attachment
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['secretSources'], sub => {
      const attachment = attachVault(sub.secretSources)
      sub.effect(() => () => retireVault(attachment))
    })
  } else attachVault(ctx.get?.('secretSources'))

  // While another dsh holds the team, that host writes secrets.json, so a reading host
  // reads it again each time; a copy read then is also read again after taking over,
  // before this host saves anything.
  let loadedReadOnly = false
  // An existing secrets file that cannot be read is not an empty one: writing over it
  // would lose every key in it. While `blocked` holds the reason nothing is written,
  // and each load reads the file again (a busy file may only be briefly unreadable).
  let blocked
  // A reading host reloads on every request, so a held value is reported once per change,
  // not once per read.
  let heldWarned = ''
  const blockedWrite = code => refusal(`The secrets file could not be read (${code}). Omni does not change it; fix or move it and reload.`)

  function readSourceFile() {
    let entry
    try { entry = lstatSync(sourcesPath) } catch (error) {
      return error?.code === 'ENOENT' ? {} : { error: reason(error) }
    }
    try {
      if (!(entry.isSymbolicLink() ? statSync(sourcesPath) : entry).isFile()) return { error: 'NOT_FILE' }
      return { bytes: readFileSync(sourcesPath) }
    } catch (error) {
      return { error: reason(error) }
    }
  }

  // Whether secrets.json shows, read from disk without a backup or warning, that this exact name is absent.
  // If the file cannot be read or parsed, the check refuses the call and reads again on the next call.
  function typedAbsent(name) {
    let contents
    try { contents = readFileSync(path, 'utf8') } catch (error) { return error?.code === 'ENOENT' }
    try {
      const parsed = JSON.parse(contents)
      return Array.isArray(parsed?.secrets) && !parsed.secrets.some(entry => entry?.name === name)
    } catch { return false }
  }

  const sameSourceFile = (a, b) => a !== undefined && a.error === b.error
    && (a.bytes === undefined ? b.bytes === undefined : b.bytes !== undefined && a.bytes.equals(b.bytes))

  function parseSources(file) {
    if (file.error !== undefined) return { error: file.error }
    if (file.bytes === undefined) return { rows: new Map() }
    let parsed
    try { parsed = JSON.parse(file.bytes.toString('utf8')) } catch { return { error: 'INVALID_JSON' } }
    if (parsed?.version !== 1 || !plainObject(parsed.sources)) return { error: 'INVALID_FORMAT' }
    const rows = new Map()
    let first
    for (const [name, row] of Object.entries(parsed.sources)) {
      if (!SECRET_NAME.test(name) || !plainObject(row) || !validVaultReference(row)
        || !validScope(row.scope) || Object.hasOwn(row, 'value')) return { error: 'INVALID_ROW' }
      if (first !== undefined && !sameConnection(first, row)) return { error: 'MULTIPLE_CONNECTIONS' }
      first ??= row
      rows.set(name, {
        provider: row.provider,
        connection: row.connection,
        item: row.item,
        field: row.field,
        ...(typeof row.account === 'string' && row.account.length <= 512 ? { account: row.account } : {}),
        scope: row.scope,
        purpose: row.purpose,
        requestedBy: typeof row.requestedBy === 'string' ? row.requestedBy : null,
        createdAt: Number.isFinite(row.createdAt) ? row.createdAt : 0,
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      })
    }
    if (privateMappingMetadata(rows)) return { error: privateReference }
    for (const row of rows.values()) row.purpose = purposeOf(row.purpose)
    return { rows }
  }

  // With mappings, an edited typed file can introduce a collision even when the
  // mapping bytes and the team's revision stay the same.
  function typedFileStamp() {
    const stamp = storeStamp(path)
    if (stamp === 'missing' || stamp === 'blocked') return stamp
    try {
      const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true })
      return `${stamp}|${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`
    } catch (error) { return reason(error) }
  }

  const loadSecrets = () => {
    refreshSecrets()
    const base = storeState
    if (base?.valid && base.doc?.keyStore === 'keychain' && !base.doc.keyDelete && storeUnavailable.size > 0) {
      return storage.acquire(base).then(() => refreshSecrets(true)).catch(() => {})
    }
    return loaded
  }

  function switchToConfirmed(confirmed) {
    publicationAuthority = undefined
    // Values the store just verified are masked before any read of their key can fail.
    if (sourcesPresent && confirmed?.length > 0) {
      for (const { name, value } of confirmed) remember('store', name, value)
      savedRedactionEntries = [...savedRedactionEntries, ...confirmed]
      const unique = uniqueValues([...savedRedactionEntries, ...ephemeralRedactionEntries()])
      redact = redactor(unique)
      redactAnywhere = redactor(unique, { wholeWords: false })
      outputRedaction = undefined
    }
    try { refreshSecrets(true) } catch (error) { rt.warn('ds-bot: secrets refresh after a store write failed (%s)', reason(error)) }
  }

  // While this host publishes a store write it still has authority for, readers keep the
  // state of the last confirmed write; the store switches it when the write ends.
  function holdingConfirmed() {
    const authority = publicationAuthority
    return loaded !== null && sourcesPresent && !stopped && storage.publishing()
      && authority?.attachment === vaultAttachment && rt.readOnly() === undefined
      && (typeof rt.sameTeam === 'function' ? rt.sameTeam(authority.generation) : rt.holdsLock())
  }
  function refreshSecrets(force = false) {
    if (holdingConfirmed()) return
    let base
    try { base = storage.snapshot() } catch {}
    const first = readSourceFile()
    if (force || storeKeyUnread || loaded === null || loadedReadOnly || rt.readOnly() !== undefined || blocked !== undefined
      || sourcesBroken || !sameSourceFile(sourcesSnapshot, first) || base?.stamp !== storeState?.stamp
      || base?.valid !== storeState?.valid || typedStamp !== typedFileStamp()) {
      readSecrets(first, base)
    }
  }

  function readTypedFile() {
    let contents
    try {
      contents = readFileSync(path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { entries: [], missing: true }
      const code = reason(error)
      rt.warn('ds-bot: unreadable secrets file %s (%s)', path, code)
      return { error: code }
    }
    let parsed
    try {
      parsed = JSON.parse(contents)
    } catch {
      parsed = null
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.secrets)) {
      // A file that is not a secrets file is kept aside, like a broken state.json, then
      // the store goes on with an empty one.
      const stamp = typedFileStamp()
      const backup = `${path}.broken-${Date.now()}`
      if (backupStamp === stamp || rt.readOnly() !== undefined) return { entries: [], malformed: true }
      try {
        copyFileSync(path, backup)
        chmodSync(backup, 0o600)
        backupStamp = stamp
        rt.warn('ds-bot: unreadable secrets file %s; backed up as %s', path, backup)
        return { entries: [], malformed: true }
      } catch (error) {
        rt.warn('ds-bot: unreadable secrets file %s; backup failed: %s', path, error)
        return { error: reason(error) }
      }
    }
    return { entries: parsed.secrets, valid: true }
  }

  // A shell resolves synchronously. Read around the typed file and retry once if
  // another host changes the mapping, before publishing either store.
  function readSecrets(first, base) {
    const readOnly = rt.readOnly() !== undefined
    let stamp = typedFileStamp()
    let typed = readTypedFile()
    let last = readSourceFile()
    if (!sameSourceFile(first, last)) {
      first = readSourceFile()
      stamp = typedFileStamp()
      typed = readTypedFile()
      last = readSourceFile()
    }
    const mapping = sameSourceFile(first, last) ? parseSources(last) : { error: 'CHANGED_DURING_READ' }
    const inventory = typed.valid ? inventoryLegacy(typed.entries) : undefined
    const opened = base ? storage.view(base) : { rows: new Map(), unavailable: new Set() }
    const alongsideStore = base?.doc !== undefined || (base && base.stageStamp !== 'missing')
    const withheld = new Set(legacyDeletes(base?.journal).map(entry => entry.name))
    const merge = inventory === undefined ? undefined : mergeLegacy(inventory, opened.rows, opened.unavailable, withheld)
    const next = new Map(!base?.valid ? undefined : alongsideStore ? opened.rows : inventory?.rows)
    if (mapping.error !== undefined && (sourcesBroken !== mapping.error || !sameSourceFile(sourcesSnapshot, last))) {
      rt.warn('ds-bot: unreadable vault mapping file (%s)', mapping.error)
    }
    loadedReadOnly = readOnly
    typedStamp = stamp
    blocked = typed.error
    sourcesSnapshot = last
    sourcesBroken = mapping.error ?? false
    sources = mapping.rows ?? new Map()
    storeState = base
    legacyInventory = inventory
    legacyConflict = new Set([...withheld, ...(merge?.unresolved ?? [])])
    storeUnavailable = opened.unavailable
    storeBlocked = !base?.valid || alongsideStore && (base.stageStamp !== 'missing' || typed.malformed
      || typed.error !== undefined || inventory?.unidentified) || typedFileStamp() !== stamp
    if (alongsideStore) {
      for (const [name, row] of merge?.rows ?? []) if (row !== opened.rows.get(name)) storeUnavailable.add(name)
    }
    for (const name of withheld) next.delete(name)
    const removed = applyLocalRestrictions(next, base)
    const legacyKnown = typed.missing === true || inventory !== undefined
    const goneFrom = (source, name) => source === 'store'
      ? removed.has(name) || withheld.has(name) || base?.valid === true && !Object.hasOwn(base.doc?.items ?? {}, name)
      : legacyKnown && !inventory?.entries.some(entry => entry?.name === name)
    if (!sourcesPresent) remembered.clear()
    else {
      for (const [name, row] of opened.rows) if (!goneFrom('store', name)) remember('store', name, row.value)
      for (const [name, row] of inventory?.rows ?? []) remember('legacy', name, row.value)
      for (const [key, entry] of remembered) if (goneFrom(entry.source, entry.name)) remembered.delete(key)
    }
    storeKeyUnread = opened.keyUnread === true
    secrets = next
    loaded ??= Promise.resolve()
    reportHeld([...next.values()].filter(held).map(row => row.name))
    notifyIfSecretsChanged()
  }

  function reportHeld(heldNames) {
    const heldNotice = heldNames.join(',')
    if (heldNotice !== heldWarned) {
      heldWarned = heldNotice
      for (const name of heldNames) rt.warn('ds-bot: secret %s in %s is held: its saved value is shorter than the %d-character minimum; nothing uses it until a longer value is saved', name, path, MIN_VALUE)
    }
  }

  function writeStore(file, snapshot, onWritten, check) {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) return Promise.reject(refusal(readOnly))
    const job = writing.then(async () => {
      await mkdir(home, { recursive: true })
      const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, snapshot, { encoding: 'utf8', mode: 0o600 })
        await chmod(temp, 0o600)
        check?.()
        await replaceFile(temp, file, check, { rename(from, to) { check?.(); renameSync(from, to) } })
        onWritten()
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    })
    writing = job.catch(error => rt.warn('ds-bot: secrets write failed (%s)', reason(error)))
    return job
  }
  function legacyFence(stamp = typedStamp) {
    return () => { if (typedFileStamp() !== stamp) throw secretsChanged() }
  }

  function publicationFence() {
    const attachment = requireVault()
    const legacy = legacyFence()
    const mapping = sourcesSnapshot
    return () => {
      requireVault(attachment)
      legacy()
      if (!sameSourceFile(mapping, readSourceFile())) throw secretsChanged()
    }
  }

  async function clearLegacy(base, remaining, check) {
    if (rt.sidecarWritable?.({ predecessor: true }) === false) return
    if (!legacyInventory || remaining.length === legacyInventory.entries.length && remaining.length > 0) return
    if (remaining.length > 0) {
      await writePrivate(path, JSON.stringify({ version: 1, secrets: remaining }), () => storage.check(base, check))
    } else {
      storage.check(base, check)
      unlinkSync(path)
      syncDirectorySync(home)
    }
  }

  async function draftRows(base, { person = false } = {}) {
    const check = publicationFence()
    storage.check(base, check)
    if (blocked !== undefined) throw blockedWrite(blocked)
    await storage.acquire(base, { force: person })
    storage.check(base, check)
    refreshSecrets(true)
    const opened = storage.view(base)
    if (opened.unavailable.size > 0) throw refusal(base.doc?.keyStore === 'keychain'
      ? 'Unlock the system keychain and try again.' : 'The encrypted secrets could not be read. Restore the matching store and key and reload.')
    applyLocalRestrictions(opened.rows, base)
    const inventory = legacyInventory
    const withheld = new Set(legacyDeletes(base.journal).map(entry => entry.name))
    const draft = inventory ? mergeLegacy(inventory, opened.rows, opened.unavailable, withheld)
      : { rows: opened.rows, remaining: [], decisions: new Map() }
    draft.rows = new Map([...draft.rows].map(([name, row]) => [name, { ...row }]))
    applyLocalRestrictions(draft.rows, base)
    return { check, inventory, ...draft }
  }

  async function saveDraft(base, draft, { resolved, person, sources: copiedSources } = {}) {
    const attachment = requireVault()
    const replaceLegacy = resolved !== undefined && legacyDeletes(base.journal).some(entry => entry.name === resolved) ? {
      name: resolved, legacyPath: path, legacyBytes: JSON.stringify({ version: 1,
        secrets: (legacyInventory?.entries ?? []).filter(entry => entry?.name !== resolved) }),
    } : undefined
    const next = await storage.save(base, draft.rows, { extra: draft.check, promote: person, sources: copiedSources, replaceLegacy })
    if (!attachment.signal.aborted && replaceLegacy === undefined && legacyDeletes(next.journal).length === 0) {
      await clearLegacy(next, resolved === undefined ? draft.remaining : draft.remaining.filter(entry => entry?.name !== resolved), draft.check)
    }
    refreshSecrets(true)
    for (const [name, decision] of draft.decisions) await auditStore('migration', name, 'typed', decision)
    return next
  }

  function queueStoreMaintenance() {
    if (stopped || !sourcesPresent) return
    void inVaultLifetime(() => rt.load().then(() => mutate(async () => {
      requireVault()
      await loadSecrets()
      requireVault()
      if (!storeState?.valid || rt.readOnly() !== undefined || !rt.holdsLock()
        || rt.sidecarWritable?.({ predecessor: true }) === false) return
      await recoverLegacyDeletes(storeState)
      refreshSecrets(true)
      await storage.maintain(storeState, publicationFence())
      refreshSecrets(true)
      if (vaultDetached || secretSources === undefined || !legacyInventory || legacyInventory.unidentified || blocked !== undefined) return
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const base = storeState
          const draft = await draftRows(base)
          if (draft.remaining.length === legacyInventory.entries.length && draft.remaining.length > 0) break
          await saveDraft(base, draft)
          break
        } catch (error) {
          if (attempt !== 0 || error.message !== secretsChanged().message) throw error
          refreshSecrets(true)
          if (!legacyInventory) break
        }
      }
    }))).catch(error => rt.warn('ds-bot: encrypted secrets maintenance deferred (%s)', reason(error)))
  }

  const persistSources = (rows, check) => {
    const attachment = requireVault()
    const bytes = Buffer.from(JSON.stringify({ version: 1, sources: Object.fromEntries(rows) }, null, 2))
    return writeStore(sourcesPath, bytes, () => { sourcesSnapshot = { bytes } }, () => {
      requireVault(attachment)
      check?.()
    })
  }

  function appendVaultAudit({ name, botId, commandDigest }, decision, result, current) {
    const anonymousRefusal = name === undefined && commandDigest === undefined && decision === 'refused' && result === 'refused'
    if (!anonymousRefusal && (typeof name !== 'string' || !SECRET_NAME.test(name))) {
      return Promise.reject(new Error('Invalid vault audit name.'))
    }
    return writeVaultAudit({
      time: Date.now(), name, botId, consumer: 'shell',
      ...(typeof commandDigest === 'string' && /^[0-9a-f]{64}$/.test(commandDigest) ? { commandDigest } : {}),
      decision, result,
    }, current)
  }
  function writeVaultAudit(record, current) {
    const line = JSON.stringify(record) + '\n'
    const check = () => {
      if (!rt.holdsLock() || (current !== undefined && !current())) throw refusal(rt.readOnly() ?? 'This host cannot record vault activity.')
    }
    const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)
    const job = writing.then(async () => {
      check()
      await mkdir(home, { recursive: true })
      const entry = await lstat(auditPath).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (entry !== undefined && !entry.isFile()) throw new Error('The vault audit path is not a file.')
      if (entry?.size && entry.size + Buffer.byteLength(line) > AUDIT_LIMIT) {
        check()
        await chmod(auditPath, 0o600)
        check()
        await replaceFile(auditPath, `${auditPath}.1`, check)
      }
      check()
      const file = await open(auditPath, flags, 0o600)
      try {
        check()
        await file.chmod(0o600)
        check()
        await file.appendFile(line, 'utf8')
      } finally { await file.close() }
    })
    writing = job.catch(() => {
      if (rt.holdsLock()) rt.warn('ds-bot: vault audit write failed')
    })
    return job
  }
  const auditStore = (consumer, name, source, decision) => rt.holdsLock()
    ? writeVaultAudit({ time: Date.now(), consumer, name, ...(consumer === 'import' ? { sourceId: source } : { source }), decision }).catch(() => {})
    : Promise.resolve()

  let usedTimer = null
  const lastUses = new Map()
  const noteUsed = () => {
    if (usedTimer !== null) return
    usedTimer = setTimeout(() => {
      usedTimer = null
      if (loadedReadOnly || rt.readOnly() !== undefined || blocked !== undefined) return
      void mutate(async () => {
        await loadSecrets()
        if (!storeState?.doc || storeState.doc.keyDelete) return
        const base = storeState
        const view = storage.view(base)
        if (view.unavailable.size > 0) return
        for (const [name, used] of lastUses) {
          const row = view.rows.get(name)
          if (row?.rowId === used.rowId) view.rows.set(name, { ...row, lastUsedAt: used.time })
        }
        lastUses.clear()
        await storage.save(base, view.rows, { extra: publicationFence() })
        refreshSecrets(true)
        await rt.save()
      }).catch(() => {})
    }, USED_SAVE_MS)
    usedTimer.unref?.()
  }

  // A Bot's pending secret cards, keyed by its id. A key that is not a real Bot (and
  // never an inherited name like "__proto__", which a plain assignment would not even
  // set as a key) gets a throwaway list instead of a stored one.
  const requestsOf = (botId) => {
    const requests = (state.secretRequests ??= {})
    if (!Object.hasOwn(requests, botId) && rt.botOf(botId) === undefined) return []
    return (requests[botId] ??= [])
  }
  const findRequest = (id) => {
    for (const [botId, list] of Object.entries(state.secretRequests ?? {})) {
      const request = list.find(entry => entry.id === id)
      if (request !== undefined) return { botId, request }
    }
    return undefined
  }
  const trimRequests = list => {
    while (list.length > MAX_REQUESTS) {
      const settled = list.findIndex(entry => entry.status !== 'pending')
      list.splice(settled === -1 ? 0 : settled, 1)
    }
  }
  const stillListed = (botId, request) => state.secretRequests?.[botId]?.includes(request) === true
  const mappingFor = name => unavailableForMapping(name) ? undefined : sources.get(name)
  const unavailableForMapping = name => sourcesBroken || hasStored(name) || legacyConflict.has(name) || storeBlocked
  const sessionFolder = (session) => {
    const folder = session && (ctx.get?.('workingDirectory')?.get?.(session) ?? session.header?.cwd)
    return typeof folder === 'string' && isAbsolute(folder) ? folder : undefined
  }

  const usage = name => `$${envName(name)} in bash, or $env:${envName(name)} in PowerShell`

  async function tell(botId, text) {
    if (rt.botOf(botId) === undefined) return
    await rt.deliver({ toId: botId, role: 'secret', text })
      .catch(error => rt.warn('ds-bot: secret note to %s failed: %s', botId, error))
  }
  const savedNote = (name, lead) => [
    `${lead} Use it as ${usage(name)}.`,
    'You cannot see the value. Never print, echo, or log it, and never ask the user to paste it into the chat. Carry on with what you needed it for.',
  ].join(' ')

  const groupSecretSession = (request) => {
    if (!request || request.roomId === undefined) return undefined
    const room = rt.roomOf?.(request.roomId)
    if (!room) return undefined
    const seat = rt.groupOwners?.get?.(request.sessionId)
    if (seat?.roomId === room.id) return { id: request.sessionId, roomId: room.id, botId: seat.botId }
    const fallbackSessionId = room.sessions?.[seat?.botId ?? request.botId]
    if (fallbackSessionId && rt.groupOwners?.get?.(fallbackSessionId)?.roomId === room.id) {
      return { id: fallbackSessionId, roomId: room.id, botId: rt.groupOwners.get(fallbackSessionId).botId }
    }
    return undefined
  }
  const actionableGroupSecretSession = (request) => groupSecretSession(request)
  const tellPrivateOrGroup = async (botId, request, privateText, groupText = 'The user answered your private request. Continue with what you needed it for.') => {
    if (request?.roomId !== undefined) {
      const target = groupSecretSession(request)
      if (target !== undefined) {
        await rt.deliver({
          toId: botId,
          sessionId: target.id,
          roomId: target.roomId,
          role: 'secret',
          text: groupText,
        }).catch(error => rt.warn('ds-bot: secret note to %s failed: %s', botId, error))
      }
    }
    await tell(botId, privateText)
  }
  const cleanRawValue = (raw) => {
    if (typeof raw !== 'string') throw refusal('Type the key first')
    if (raw.trim() === '') throw refusal('Type the key first')
    if (raw.length < MIN_VALUE) throw refusal(`A key must have at least ${MIN_VALUE} characters`)
    if (raw.length > MAX_VALUE) throw refusal(`A key can have at most ${MAX_VALUE} characters`)
    return raw
  }
  const activeRefEntry = (name) => {
    const entry = refSecrets.get(name)
    if (entry === undefined) return undefined
    if (typeof entry.expiresAt === 'number' && entry.expiresAt <= Date.now()) {
      refSecrets.delete(name)
      secretRefs.deleteAdmittedSecret(name)
      return undefined
    }
    return entry
  }
  const hasRefSecret = name => activeRefEntry(name) !== undefined
  const hasPublicRefSecret = name => activeRefEntry(name)?.scope === 'all'
  const isRefSecret = (name, botId) => {
    if (typeof botId !== 'string' || botId === '') return false
    const entry = activeRefEntry(name)
    if (entry === undefined) return false
    return entry.scope === 'all' || (Array.isArray(entry.scope) && entry.scope.includes(botId))
  }
  const recordCapVaultSecret = (capName, name) => {
    if (typeof capName !== 'string' || capName === '') return
    let names = vaultAdmittedByCap.get(capName)
    if (!names) vaultAdmittedByCap.set(capName, names = new Set())
    names.add(name)
    const persisted = (state.capabilitySecrets ??= {})
    const list = Array.isArray(persisted[capName]) ? persisted[capName] : []
    if (!list.includes(name)) persisted[capName] = [...list, name]
  }
  const pruneCapabilitySecrets = (names) => {
    const removed = names instanceof Set ? names : new Set(names)
    for (const [capName, set] of [...vaultAdmittedByCap.entries()]) {
      for (const name of removed) set.delete(name)
      if (set.size === 0) vaultAdmittedByCap.delete(capName)
    }
    if (state.capabilitySecrets && typeof state.capabilitySecrets === 'object') {
      for (const [capName, list] of Object.entries(state.capabilitySecrets)) {
        if (!Array.isArray(list)) { delete state.capabilitySecrets[capName]; continue }
        const next = list.filter(name => !removed.has(name))
        if (next.length > 0) state.capabilitySecrets[capName] = next
        else delete state.capabilitySecrets[capName]
      }
    }
  }
  const admitCapabilitySecretRef = async (ref, { botId, ui, capName, sessionId } = {}) => {
    const scopeOpts = { botId: ui ? undefined : botId }
    const peeked = secretRefs.peekRef(ref, scopeOpts)
    if (!peeked) throw refusal('That secret reference is missing, expired, or already used.')
    await loadSecrets()
    const baseCap = normalizeName(capName || 'CAP') || 'CAP'
    // Use encrypted Vault storage whenever Vault is attached; use encrypted ref
    // storage under secret-refs/admitted/ only when Vault is genuinely absent.
    const vaultAttached = vaultAttachment !== undefined && sourcesPresent
    if ((sourcesBroken && vaultAttachment !== undefined)
      || (vaultAttached && (storeBlocked || !storeState?.valid || rt.readOnly() !== undefined || !rt.holdsLock()))) {
      const message = 'Vault is attached, but the secret store is unavailable to save this key.'
      rt.warn?.('ds-bot: could not store capability ref secret %s in Vault: %s', exactNameOr(peeked.name) ?? baseCap, message)
      throw refusal(message)
    }
    const consumed = secretRefs.consumeRef(ref, scopeOpts)
    if (!consumed) throw refusal('That secret reference is missing, expired, or already used.')
    if ((vaultAttached || (sourcesBroken && vaultAttachment !== undefined)) && consumed.value.trim().length < MIN_VALUE) {
      const message = `A key must have at least ${MIN_VALUE} non-space characters`
      rt.warn?.('ds-bot: could not store capability ref secret %s in Vault: %s', exactNameOr(consumed.name) ?? baseCap, message)
      throw refusal(message)
    }
    let candidateName = sourcesBroken ? undefined : exactNameOr(consumed.name)
    const collides = name => !name || hasStored(name) || sources.has(name)
      || hasRefSecret(name) || isFeatureSecret(state, { name })
    while (collides(candidateName)) {
      const suffix = randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()
      candidateName = `CAP_${baseCap.slice(0, 51)}_${suffix}`
    }
    const scope = ui ? 'all' : botId ? [botId] : 'all'
    const targetSessionId = sessionId ?? (botId ? rt.chatOf(botId) : undefined)
    let storageKind = 'ref'
    if (vaultAttached) {
      try {
        await mutate(async () => {
          requireVault()
          await loadSecrets()
          const base = storeState
          if (!base?.valid) throw secretsChanged()
          const draft = await draftRows(base, { person: Boolean(ui) })
          if (draft.rows.has(candidateName)) throw secretsChanged()
          const now = Date.now()
          draft.rows.set(candidateName, {
            name: candidateName,
            source: 'typed',
            value: consumed.value,
            purpose: consumed.purpose ?? (capName ? `Capability secret for ${capName}` : ''),
            scope,
            owner: 'person',
            requestedBy: botId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          await saveDraft(base, draft, { resolved: candidateName, person: Boolean(ui) })
          storageKind = 'vault'
          recordCapVaultSecret(capName, candidateName)
        })
      } catch (error) {
        rt.warn?.('ds-bot: could not store capability ref secret %s in Vault: %s', candidateName, error?.message ?? error)
        throw error
      }
    } else {
      const now = Date.now()
      const entry = {
        name: candidateName,
        value: consumed.value,
        scope,
        capName,
        createdAt: now,
        updatedAt: now,
        expiresAt: now + ADMITTED_TTL_MS,
      }
      secretRefs.saveAdmittedSecret(entry)
      refSecrets.set(candidateName, entry)
      trackEphemeralPlaintext(consumed.value, candidateName)
      refreshEnv()
    }
    if (targetSessionId) {
      await humanSecretAdmission.recordFill(targetSessionId, candidateName, rt.teamGeneration()).catch(() => false)
    }
    return { name: candidateName, value: consumed.value, storage: storageKind, capName }
  }
  const rollbackAdmittedSecrets = async (records = []) => {
    if (!Array.isArray(records) || records.length === 0) return
    const vaultNames = new Set()
    for (const rec of records) {
      if (!rec?.name) continue
      if (rec.storage === 'vault') {
        vaultNames.add(rec.name)
        if (rec.capName) {
          vaultAdmittedByCap.get(rec.capName)?.delete(rec.name)
          if (Array.isArray(state.capabilitySecrets?.[rec.capName])) {
            const next = state.capabilitySecrets[rec.capName].filter(n => n !== rec.name)
            if (next.length > 0) state.capabilitySecrets[rec.capName] = next
            else delete state.capabilitySecrets[rec.capName]
          }
        }
      } else {
        refSecrets.delete(rec.name)
        secretRefs.deleteAdmittedSecret(rec.name)
      }
    }
    refreshEnv()
    if (vaultNames.size > 0 && vaultAttachment !== undefined) {
      await mutate(async () => {
        await loadSecrets()
        const base = storeState
        if (base?.valid) await removeRows(base, vaultNames).catch(() => {})
      }).catch(() => {})
    }
  }

  function settle(botId, request, status) {
    request.status = status
    request.settledAt = Date.now()
    if (status === 'saved' || status === 'allowed') request.scope = secrets.get(request.name)?.scope ?? 'all'
    if (request.roomId !== undefined && (status === 'saved' || status === 'allowed')) {
      approvedGroupRequesters.add(`${request.roomId}\n${request.name}\n${botId}`)
    }
  }

  async function revokeVault(name, { requireSave = false } = {}) {
    let canceled = false
    for (const list of Object.values(state.secretRequests ?? {})) {
      for (const request of list) {
        if (request.name !== name || request.source !== 'vault' || request.status !== 'pending') continue
        request.status = 'canceled'
        request.settledAt = Date.now()
        canceled = true
      }
    }
    if (requireSave || canceled) await rt.save({ required: true })
  }

  function reconcile(name, _notes, except) {
    if (!hasStored(name) && !sources.has(name)) return
    for (const [botId, list] of Object.entries(state.secretRequests ?? {})) {
      for (const request of list) {
        if (request.name === name && request.status === 'pending' && request !== except) settle(botId, request, 'canceled')
      }
    }
  }

  async function commit(notes) {
    const cleanup = learningScrub
    await rt.save()
    await cleanup
    for (const [botId, text] of notes) await tell(botId, text)
  }

  const cleanValue = (raw) => {
    if (typeof raw !== 'string') throw refusal('Type the key first')
    const value = raw.trim()
    if (value.length < MIN_VALUE) throw refusal(`A key must have at least ${MIN_VALUE} characters`)
    if (value.length > MAX_VALUE) throw refusal(`A key can have at most ${MAX_VALUE} characters`)
    return value
  }
  const cleanScope = (raw) => {
    if (raw === 'all') return 'all'
    if (!Array.isArray(raw)) throw refusal('Choose every Bot or a list of Bots')
    return [...new Set(raw.filter(id => typeof id === 'string' && rt.botOf(id) !== undefined))]
  }
  const ownerOfWrite = (name, existing, person) => {
    const owner = name === GITHUB_SECRET && !person ? existing?.owner : person ? 'person' : 'feature'
    return owner === undefined ? {} : { owner }
  }
  const pendingRequest = (id) => {
    const found = findRequest(String(id ?? ''))
    if (found === undefined) throw refusal('This request is gone')
    if (found.request.status !== 'pending') throw refusal('This request was already answered')
    return found
  }

  const secretView = secret => ({
    name: secret.name,
    purpose: secret.purpose,
    scope: secret.scope,
    ...(secret.session !== undefined ? { session: secret.session } : {}),
    requestedBy: secret.requestedBy,
    createdAt: secret.createdAt,
    updatedAt: secret.updatedAt,
    ...(secret.lastUsedAt !== undefined ? { lastUsedAt: secret.lastUsedAt } : {}),
    ...(held(secret) ? { held: true } : {}),
    ...(!sourcesPresent || copyUnavailable(secret.name) ? { unavailable: true } : {}),
    ...(secret.source && secret.source !== 'typed' ? { importedFrom: secret.source } : {}),
  })
  const secretsView = () => [...secrets.values()].sort((a, b) => a.name.localeCompare(b.name)).map(secretView)
  const viewProof = base => ({ ...storage.clientProof(base), storeRev: hash([base.storeRev, typedStamp]) })
  function secretStoreView() {
    const doc = storeState?.doc
    return {
      ...(storeState?.valid ? { ...viewProof(storeState), initializedFrom: storage.initializedFrom(storeState) } : {}),
      keyStore: doc?.keyStore,
      keyUnavailable: Boolean(storeBlocked || doc?.keyStore === 'keychain' && storeUnavailable.size > 0),
      conflicts: [...legacyConflict].sort(),
      unavailable: [...storeUnavailable].sort().map(name => {
        const entry = doc?.items[name]
        const source = entry?.source
        const scope = entry?.scope === 'all' ? 'all' : Array.isArray(entry?.scope) ? entry.scope.filter(id => rt.botOf(id) !== undefined) : []
        return { name, scope, ...(copiedSource(doc, source) ? { importedFrom: source } : {}) }
      }),
      sources: Object.entries(doc?.sources ?? {}).map(([id, { provider, updatedAt }]) => ({ id, provider, updatedAt,
        count: Object.values(doc.items).filter(row => row?.source === id).length })),
    }
  }
  const sourceView = (name, row) => ({
    name, purpose: row.purpose, scope: row.scope, requestedBy: row.requestedBy,
    createdAt: row.createdAt, updatedAt: row.updatedAt, definedTwice: hasStored(name),
    ...(supportsManagedProviders(secretSources) ? {
      provider: row.provider,
      confirmation: row.provider === 'bitwarden' && row.account === undefined && supportedProvider(secretSources, row.provider)
        ? fingerprintOf(row) : undefined,
      unavailable: !supportedProvider(secretSources, row.provider) || !matchesLiveConnection(secretSources, row),
    } : {}),
  })
  const secretSourcesView = () => ({
    broken: Boolean(sourcesBroken),
    rows: [...sources.keys()].sort().map(name => sourceView(name, sources.get(name))),
    ...(supportsManagedProviders(secretSources) ? { providers: secretSources.providers.filter(id => managedProviders.has(id)) } : {}),
  })
  const exactName = (name) => {
    if (typeof name !== 'string' || !SECRET_NAME.test(name)) throw refusal('A name uses capitals, digits, and underscores, and starts with a letter')
    return name
  }
  const checkSourceWrite = () => {
    requireVault()
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw refusal(readOnly)
    if (sourcesBroken) throw refusal(brokenSources)
  }

  const endpoints = {
    // From a card (requestId) or from the settings page (name).
    async 'secret-set'(body, base, person) {
      const now = Date.now()
      const notes = []
      if (sourcesBroken) throw refusal(brokenSources)
      if (body.requestId !== undefined) {
        const { botId, request } = pendingRequest(body.requestId)
        const groupSession = groupSecretSession(request)
        if (!person || request.source === 'vault'
          || (rt.chatOf(botId) !== request.sessionId && groupSession === undefined)) throw refusal('This request is gone')
        if (request.kind === 'fill' && request.delivery === 'ref') {
          const value = cleanRawValue(body.value)
          const issued = secretRefs.issueRef({ value, name: request.name, botId, purpose: request.purpose })
          settle(botId, request, 'saved')
          await rt.save()
          rt.inboxChanged?.()
          await tellPrivateOrGroup(botId, request, `The user provided a one-time secret reference for ${request.name}: ${issued.ref}. Pass this exact secret-ref:... token into save_capability once (it expires after 24 hours and is deleted after first use). Never log or ask for it again.`)
          return { name: request.name, delivery: 'ref', ref: issued.ref, expiresAt: issued.expiresAt }
        }
        if (request.kind === 'fill' && request.delivery === 'file') {
          const value = cleanRawValue(body.value)
          const written = secretRefs.savePastedFile({ value, name: request.name, botId })
          settle(botId, request, 'saved')
          await rt.save()
          rt.inboxChanged?.()
          await tellPrivateOrGroup(botId, request, `The user saved ${request.name} to a private 0600 temporary file (24-hour TTL): ${written.path}. Read or reference that path directly; never print its contents into chat.`)
          return { name: request.name, delivery: 'file', path: written.path, expiresAt: written.expiresAt }
        }
        if (request.kind !== 'fill') throw refusal('This request is gone')
        const generation = rt.teamGeneration()
        refuseTypedWrite(request.name)
        const value = cleanValue(body.value)
        const draft = await draftRows(base, { person })
        if (draft.rows.has(request.name)) throw secretsChanged()
        const checked = draft.check
        draft.check = () => {
          checked()
          if (!stillListed(botId, request) || request.status !== 'pending' || !rt.sameTeam(generation)
            || (rt.chatOf(botId) !== request.sessionId && groupSecretSession(request) === undefined)) throw secretsChanged()
        }
        const scope = request.roomId !== undefined
          ? (body.scope !== undefined ? cleanScope(body.scope) : [botId])
          : 'all'
        draft.rows.set(request.name, {
          name: request.name,
          source: 'typed',
          value,
          purpose: request.purpose,
          scope,
          owner: 'person',
          requestedBy: botId,
          createdAt: now,
          updatedAt: now,
        })
        await saveDraft(base, draft, { resolved: request.name, person })
        settle(botId, request, 'saved')
        const targetSessionId = groupSession?.id ?? rt.chatOf(botId)
        const granted = targetSessionId ? await humanSecretAdmission.recordFill(targetSessionId, request.name, generation).catch(() => false) : false
        if (request.roomId !== undefined) {
          if (granted) {
            await tellPrivateOrGroup(botId, request, savedNote(request.name, `The user saved ${request.name}, and you may use it now.`))
          } else {
            rt.warn?.('ds-bot: could not record seat grant for %s on %s', request.name, targetSessionId)
            await tellPrivateOrGroup(
              botId,
              request,
              `The user saved ${request.name}, though this session could not activate it automatically. ${askForName}`,
              'The user answered your private request, though your session could not activate it automatically. Ask the person in the chat to name the key.',
            )
          }
        } else if (granted) {
          notes.push([botId, savedNote(request.name, `The user saved ${request.name}, and you may use it now.`)])
        } else {
          rt.warn?.('ds-bot: could not record chat grant for %s on %s', request.name, targetSessionId)
          notes.push([botId, `The user saved ${request.name}, though this chat could not activate it automatically. ${askForName}`])
        }
        reconcile(request.name, notes, request)
        await commit(notes)
        rt.inboxChanged?.()
        return secretView(draft.rows.get(request.name))
      }
      const name = savedName(body.name)
      refuseTypedWrite(name)
      const value = cleanValue(body.value)
      if (!SECRET_NAME.test(name)) throw refusal('A name uses capitals, digits, and underscores, and starts with a letter')
      const conflict = legacyConflict.has(name)
      const requestedScope = body.scope === undefined ? undefined : cleanScope(body.scope)
      const draft = await draftRows(base, { person })
      const existing = conflict ? undefined : draft.rows.get(name)
      const scope = existing?.scope ?? requestedScope ?? (conflict ? [] : 'all')
      draft.rows.set(name, {
        name,
        source: 'typed',
        rowId: existing?.rowId,
        value,
        purpose: typeof body.purpose === 'string' && body.purpose.trim() !== '' ? body.purpose.trim().slice(0, 300) : existing?.purpose ?? '',
        scope,
        ...(existing?.session !== undefined ? { session: existing.session } : {}),
        ...ownerOfWrite(name, existing, person),
        requestedBy: existing?.requestedBy ?? null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        ...(existing?.lastUsedAt !== undefined ? { lastUsedAt: existing.lastUsedAt } : {}),
      })
      await saveDraft(base, draft, { resolved: name, person })
      reconcile(name, notes)
      await commit(notes)
      return secretView(draft.rows.get(name))
    },
    async 'secret-allow'(body, base, person) {
      if (!person) throw refusal('Open Settings or Inbox to approve this secret request')
      const { botId, request } = pendingRequest(body.requestId)
      const groupSession = groupSecretSession(request)
      if (request.source === 'vault' || (rt.chatOf(botId) !== request.sessionId && groupSession === undefined)) {
        throw refusal('This request is gone')
      }
      if (request.kind !== 'allow') throw refusal('This request cannot be allowed directly')
      const candidate = secrets.get(request.name) ?? base?.doc?.items?.[request.name]
      const mapped = sources.get(request.name)
      if (candidate === undefined && mapped === undefined) throw refusal('No such key')
      if (candidate !== undefined && Array.isArray(candidate.scope) && !candidate.scope.includes(botId)) {
        const draft = await draftRows(base, { person })
        const secret = draft.rows.get(request.name)
        if (secret && Array.isArray(secret.scope) && !secret.scope.includes(botId)) {
          secret.scope = [...secret.scope, botId]
          secret.updatedAt = Date.now()
          await saveDraft(base, draft, { person })
        }
      }
      if (mapped !== undefined && Array.isArray(mapped.scope) && !mapped.scope.includes(botId)) {
        if (sourcesBroken) throw refusal(brokenSources)
        requireVault()
        const next = new Map(sources)
        next.set(request.name, { ...mapped, scope: [...mapped.scope, botId], updatedAt: Date.now() })
        await persistSources(next)
        sources = next
        notifyIfSecretsChanged()
      }
      settle(botId, request, 'allowed')
      const targetSessionId = groupSession?.id ?? rt.chatOf(botId)
      const granted = targetSessionId ? await humanSecretAdmission.recordFill(targetSessionId, request.name, rt.teamGeneration()).catch(() => false) : false
      if (!granted && request.roomId !== undefined) {
        approvedGroupRequesters.delete(`${request.roomId}\n${request.name}\n${botId}`)
      }
      await rt.save()
      rt.inboxChanged?.()
      if (granted) {
        await tellPrivateOrGroup(botId, request, savedNote(request.name, `The user allowed ${request.name} for you.`))
      } else {
        rt.warn?.('ds-bot: could not record allow grant for %s on %s', request.name, targetSessionId)
        await tellPrivateOrGroup(
          botId,
          request,
          `The user allowed ${request.name}, though this session could not activate it automatically. ${askForName}`,
          'The user allowed your private request, though your session could not activate it automatically. Ask the person in the chat to name the key.',
        )
      }
      return { name: request.name, botId, allowed: true, granted }
    },
    async 'secret-cancel'(body) {
      const { botId, request } = pendingRequest(body.requestId)
      settle(botId, request, 'canceled')
      await rt.save()
      rt.inboxChanged?.()
      if (request.roomId !== undefined) {
        const target = groupSecretSession(request)
        if (target !== undefined) {
          await rt.deliver({
            toId: botId,
            sessionId: target.id,
            roomId: target.roomId,
            role: 'secret',
            text: 'The user dismissed your private request. Carry on without it.',
          }).catch(error => rt.warn('ds-bot: secret note to %s failed: %s', botId, error))
        }
      } else {
        await tell(botId, `The user canceled your request for ${request.name}. Do not ask for it again unless the user brings it up; carry on without it, or tell the user what you cannot do without it.`)
      }
      return true
    },
    async 'secret-update'(body, base, person) {
      const name = savedName(body.name)
      const unavailableReason = sourceReason(name)
      if (unavailableReason !== undefined) throw refusal(unavailableReason)
      const entry = base.doc?.items[name]
      const candidate = secrets.get(name) ?? entry
      if (candidate === undefined) throw refusal('No such key')
      const scope = body.scope === undefined ? candidate.scope : cleanScope(body.scope)
      const purpose = typeof body.purpose === 'string' ? body.purpose.trim().slice(0, 300) : candidate.purpose
      if (entry && body.scope !== undefined && candidate.session === undefined && purpose === candidate.purpose && Array.isArray(scope)
        && (candidate.scope === 'all' || Array.isArray(candidate.scope) && scope.every(botId => candidate.scope.includes(botId)))) {
        await restrictRows(base, [{ name, rowId: entry.rowId, keyId: base.doc.keyId, kind: 'scope', scope }])
        return secrets.has(name) ? secretView(secrets.get(name)) : { name, scope }
      }
      const draft = await draftRows(base, { person })
      const secret = draft.rows.get(name)
      if (secret === undefined) throw refusal('No such key')
      secret.scope = scope
      if (body.scope !== undefined && base.journal.entries.some(entry => entry.rowId === secret.rowId)) delete secret.rowId
      secret.purpose = purpose
      secret.updatedAt = Date.now()
      const notes = []
      await saveDraft(base, draft, { person })
      clearApprovedGroupRequesters({ name: secret.name })
      reconcile(secret.name, notes)
      await commit(notes)
      return secretView(secret)
    },
    async 'secret-delete'(body, base) {
      const name = savedName(body.name)
      if (!hasStored(name) && !legacyConflict.has(name)) throw refusal('No such key')
      await removeRows(base, new Set([name]))
      return true
    },
    async 'secret-source-set'(body) {
      checkSourceWrite()
      if (supportsManagedProviders(secretSources) && managedProviders.has(body.provider ?? 'bitwarden')) {
        if (body.confirm !== true) throw refusal('Use Import to add a Bitwarden key.')
        const base = reviewedStore(body)
        const name = exactName(body.name)
        const previous = sources.get(name)
        const service = secretSources
        const account = service.connectionOf('bitwarden')
        if (previous?.provider !== 'bitwarden' || previous.account !== undefined || account === undefined
          || body.confirmation !== fingerprintOf(previous) || !sameProviderProof(body, account)) throw secretsChanged()
        const fence = publicationFence()
        const check = () => {
          storage.check(base, fence)
          if (service !== secretSources || !sameProviderProof(account, service.connectionOf('bitwarden'))) throw secretsChanged()
        }
        const row = { ...previous, account: account.identity }
        const next = new Map(sources).set(name, row)
        await persistSources(next, check)
        sources = next
        notifyIfSecretsChanged()
        return sourceView(name, row)
      }
      if (!sourcesPresent) throw refusal('The vault plugin is not on.')
      const name = exactName(body.name)
      if (blocked !== undefined) throw blockedWrite(blocked)
      const { connection, item, field } = body
      const legacy = !Array.isArray(secretSources.providers)
      const provider = legacy && !validProvider(body.provider) ? 'bitwarden' : body.provider ?? 'bitwarden'
      const purpose = purposeOf(body.purpose)
      // A failed typed write can leave the in-memory store different from disk.
      const typed = readTypedFile()
      if (typed.error !== undefined) throw blockedWrite(typed.error)
      if (typed.entries.some(entry => entry?.name === name) || hasStored(name)) {
        throw refusal(`The name ${name} is already a typed secret. Delete it in Settings › Secrets first, or map the vault item under another name.`)
      }
      if (provider === secretsManager) checkTokenRevision(body)
      const reference = { provider, connection, item, field }
      if (!validVaultReference(reference) || !supportedProvider(secretSources, provider)) throw refusal('Choose a valid vault reference.')
      if (!matchesLiveConnection(secretSources, reference)) throw refusal(secondConnection)
      for (const [other, row] of sources) {
        if (!sameConnection(row, reference) && (!legacy || other !== name || row.provider !== provider)) {
          throw refusal(legacy && row.provider === provider ? legacyConnection : secondConnection)
        }
      }
      const previous = sources.get(name)
      const now = Date.now()
      const row = {
        ...reference, scope: cleanScope(body.scope),
        purpose, requestedBy: previous?.requestedBy ?? null,
        createdAt: previous?.createdAt ?? now, updatedAt: now,
      }
      const next = new Map(sources).set(name, row)
      if (privateMappingMetadata(next, name, body.purpose)) throw refusal('Choose a valid vault reference.')
      await persistSources(next)
      clearApprovedGroupRequesters({ name })
      sources = next
      notifyIfSecretsChanged()
      await revokeVault(name)
      return sourceView(name, row)
    },
    async 'secret-source-clear'(body) {
      checkSourceWrite()
      const name = exactName(body.name)
      if (!sources.has(name)) throw refusal('No such vault mapping')
      const next = new Map(sources)
      next.delete(name)
      await persistSources(next)
      clearApprovedGroupRequesters({ name })
      sources.delete(name)
      notifyIfSecretsChanged()
      await revokeVault(name)
      return true
    },
  }

  function mutate(task) {
    // An idle endpoint reaches its load await immediately, as conditional cleanup
    // relies on when it compares a value against a concurrent replacement.
    const job = inVaultLifetime(() => mutations === undefined ? task() : mutations.then(task))
    const clear = () => { if (mutations === settled) mutations = undefined }
    const settled = job.then(clear, clear)
    mutations = settled
    return job
  }
  function reviewedStore(body) {
    const base = storeState
    const reviewed = body.store
    const expected = base?.valid ? viewProof(base) : undefined
    if (!expected || reviewed?.teamTag !== expected.teamTag || reviewed.storeId !== expected.storeId || reviewed.storeRev !== expected.storeRev) throw secretsChanged()
    storage.check(base, publicationFence())
    return base
  }

  const storeMutations = new Set(['secret-set', 'secret-update', 'secret-delete'])
  function dispatchSecret(endpoint, body, person) {
    const dispatch = async () => {
      let refOrFileRequest = false
      if (endpoint === 'secret-set' && body.requestId !== undefined) {
        const req = findRequest(String(body.requestId))?.request
        if (req?.status === 'pending' && req.kind === 'fill' && (req.delivery === 'ref' || req.delivery === 'file')) {
          refOrFileRequest = true
        }
      }
      const writes = !refOrFileRequest && endpoint !== 'secret-allow'
        && (storeMutations.has(endpoint) || endpoint === 'secret-source-set' || endpoint === 'secret-source-clear')
      if (writes) requireVault()
      if (endpoint === 'secret-source-set' && body.confirm === true && !person) throw refusal('Open Settings in the desktop window to confirm this key.')
      refreshSecrets()
      if (refOrFileRequest) return endpoints[endpoint](body, storeState, person)
      if (endpoint === 'secret-allow') {
        await loadSecrets()
        refreshSecrets()
        const found = findRequest(String(body.requestId ?? ''))
        const req = found?.request
        const stored = req ? (secrets.get(req.name) ?? storeState?.doc?.items?.[req.name]) : undefined
        const mapped = req ? sources.get(req.name) : undefined
        const needsStoredWiden = stored !== undefined && Array.isArray(stored.scope) && !stored.scope.includes(found?.botId)
        const needsMappedWiden = mapped !== undefined && Array.isArray(mapped.scope) && !mapped.scope.includes(found?.botId)
        if (needsStoredWiden || needsMappedWiden) {
          const base = person ? reviewedStore(body) : storeState
          if (!base?.valid) throw secretsChanged()
          requireVault()
          return endpoints[endpoint](body, base, person)
        }
        return endpoints[endpoint](body, storeState, person)
      }
      const storedMutation = storeMutations.has(endpoint)
      if (!storedMutation) {
        await loadSecrets()
        if (writes) requireVault()
        return endpoints[endpoint](body)
      }
      const base = person ? reviewedStore(body) : storeState
      if (!base?.valid) throw secretsChanged()
      await loadSecrets()
      requireVault()
      return endpoints[endpoint](body, base, person)
    }
    return mutate(dispatch)
  }
  const secretEndpoint = (endpoint, body = {}) => dispatchSecret(endpoint, body, false)
  const settingsSecretEndpoint = (endpoint, body = {}) => dispatchSecret(endpoint, body, true)

  function cancelStoredCards(names) {
    for (const list of Object.values(state.secretRequests ?? {})) {
      for (const request of list) {
        if (!names.has(request.name) || request.status !== 'pending' || request.source === 'vault') continue
        request.status = 'canceled'
        request.settledAt = Date.now()
      }
    }
  }

  const unsavedRestriction = () => refusal('Not saved; it applies until the app restarts.')

  const restrictionKey = (base, name, rowId) => JSON.stringify([base.teamTag, name, rowId, rowId === undefined ? typedStamp : undefined])

  function applyLocalRestrictions(rows, base) {
    const removed = new Set()
    if (!base?.valid) return removed
    for (const [name, row] of rows) {
      const restriction = restrictedLocally.get(restrictionKey(base, name, row.rowId))
      if (restriction === undefined) continue
      if (restriction.remove) {
        rows.delete(name)
        removed.add(name)
        continue
      }
      const next = { ...row, scope: intersectScope(row.scope, restriction.scope) }
      if (restriction.sessions.has(row.session)) {
        next.scope = []
        delete next.session
      }
      rows.set(name, next)
    }
    return removed
  }

  function addRestriction(base, { name, rowId, kind, scope, session }) {
    const key = restrictionKey(base, name, rowId)
    const saved = restrictedLocally.get(key)
    const restriction = saved === undefined ? { name, rowId, teamTag: base.teamTag, scope: 'all', sessions: new Set() }
      : { ...saved, sessions: new Set(saved.sessions) }
    if (kind === 'scope') restriction.scope = intersectScope(restriction.scope, scope)
    if (kind === 'session') restriction.sessions.add(session)
    if (kind === 'remove') restriction.remove = true
    restrictedLocally.set(key, restriction)
    return key
  }

  async function restrictRows(base, entries) {
    const attachment = requireVault()
    const check = publicationFence()
    storage.check(base, check)
    const names = new Set(entries.map(entry => entry.name))
    const previous = new Map(restrictedLocally)
    for (const entry of entries) addRestriction(base, entry)
    refreshSecrets(true)
    const applied = []
    const pending = []
    for (const [key, restriction] of restrictedLocally) {
      const { name, rowId, teamTag, scope, sessions } = restriction
      if (teamTag !== base.teamTag || rowId === undefined || base.doc?.items[name]?.rowId !== rowId) continue
      const lineage = { name, rowId, keyId: base.doc.keyId }
      if (scope !== 'all') pending.push({ ...lineage, kind: 'scope', scope })
      for (const session of sessions) pending.push({ ...lineage, kind: 'session', session })
      applied.push([key, restriction])
    }
    try {
      await storage.restrict(base, pending, check)
      for (const entry of entries) clearApprovedGroupRequesters({ name: entry.name })
      cancelStoredCards(names)
      for (const [key, restriction] of applied) {
        if (restriction.remove) {
          restrictedLocally.set(key, { ...restriction, scope: 'all', sessions: new Set() })
        } else restrictedLocally.delete(key)
      }
      refreshSecrets(true)
      await commit([])
    } catch (error) {
      if (attachment.signal.aborted && storage.snapshot().storeRev === base.storeRev) {
        restrictedLocally.clear()
        for (const [key, value] of previous) restrictedLocally.set(key, value)
        refreshSecrets(true)
        throw error
      }
      cancelStoredCards(names)
      throw unsavedRestriction()
    }
  }

  // A change of legacy generation prevents cleanup, but never lifts the withdrawal.
  async function recoverLegacyDeletes(base) {
    const pending = legacyDeletes(base.journal)
    if (pending.length === 0) return base
    const check = publicationFence()
    const attachment = requireVault()
    storage.check(base, check)
    const legacy = readTypedFile()
    check()
    if (!legacy.valid && !legacy.missing) return base
    const present = new Set(legacy.entries.map(entry => entry?.name))
    const ready = pending.filter(entry => {
      const row = base.doc?.items[entry.name]
      return (!present.has(entry.name) || typedStamp === entry.legacyStamp)
        && (row === undefined || base.doc.keyId === entry.keyId && row.rowId === entry.rowId)
    })
    const sealed = new Set(ready.filter(entry => Object.hasOwn(base.doc?.items ?? {}, entry.name)).map(entry => entry.name))
    if (sealed.size > 0) base = await storage.remove(base, sealed, { extra: check })
    const finished = new Set(pending.filter(entry => {
      const row = base.doc?.items[entry.name]
      return row === undefined && ready.includes(entry)
        || !present.has(entry.name) && row !== undefined && row.rowId !== entry.rowId
    }).map(entry => entry.name))
    if (finished.size === 0) return base
    const remaining = legacy.entries.filter(entry => !finished.has(entry?.name))
    if (remaining.length !== legacy.entries.length) await clearLegacy(base, remaining, check)

    const cleanedStamp = typedFileStamp()
    const cleaned = readTypedFile()
    if ((!cleaned.valid && !cleaned.missing) || cleaned.entries.some(entry => finished.has(entry?.name))) throw secretsChanged()
    const entries = base.journal.entries.filter(entry => entry.kind !== 'legacy-delete' || !finished.has(entry.name))
    const cleanedFence = legacyFence(cleanedStamp)
    return storage.writeJournal(base, { ...base.journal, rev: base.journal.rev + 1, entries }, () => {
      requireVault(attachment)
      cleanedFence()
    })
  }

  async function removeRows(base, names, copiedSources) {
    const attachment = requireVault()
    const check = publicationFence()
    storage.check(base, check)
    if (blocked !== undefined) throw blockedWrite(blocked)
    const previous = new Map(restrictedLocally)
    const reviewed = base
    const local = [...names].map(name => addRestriction(base, { name, rowId: base.doc?.items[name]?.rowId, kind: 'remove' }))
    refreshSecrets(true)
    try {
      const legacyNames = new Set(legacyInventory?.entries.map(entry => entry?.name))
      const pendingNames = new Set(legacyDeletes(base.journal).map(entry => entry.name))
      const protectedNames = [...names].filter(name => legacyNames.has(name) || pendingNames.has(name))
      let entries
      if (protectedNames.length > 0) {
        entries = base.journal.entries.filter(entry => entry.kind !== 'legacy-delete' || !names.has(entry.name))
        for (const name of protectedNames) {
          const row = base.doc?.items[name]
          entries.push({ name, kind: 'legacy-delete', legacyStamp: typedStamp,
            ...(row === undefined ? {} : { rowId: row.rowId, keyId: base.doc.keyId }) })
        }
      }
      if (entries !== undefined || base.doc && (copiedSources !== undefined || [...names].some(name => Object.hasOwn(base.doc.items, name)))) {
        base = await storage.remove(base, names, { sources: copiedSources, entries, extra: check })
      }
      // The recovery journal already withholds these rows. If the attachment
      // retired after publication, the next attachment can finish housekeeping.
      if (!attachment.signal.aborted) {
        base = await recoverLegacyDeletes(base)
        if (legacyDeletes(base.journal).some(entry => names.has(entry.name))) throw secretsChanged()
      }
      cancelStoredCards(names)
      for (const name of names) clearApprovedGroupRequesters({ name })
      pruneCapabilitySecrets(names)
      for (const key of local) restrictedLocally.delete(key)
      refreshSecrets(true)
      await commit([])
    } catch (error) {
      if (attachment.signal.aborted && storage.snapshot().storeRev === reviewed.storeRev) {
        restrictedLocally.clear()
        for (const [key, value] of previous) restrictedLocally.set(key, value)
        refreshSecrets(true)
        throw error
      }
      cancelStoredCards(names)
      throw unsavedRestriction()
    }
  }

  async function freshCopies(vault, refs, signal, checkPrepared) {
    const provider = refs[0]?.ref.provider
    const tokenProvider = tokenProviders.get(provider)
    const { readErrors, readFailed } = copyTexts(provider)
    const fresh = supportsManagedProviders(vault) ? vault.freshProviderRead?.(provider) : vault?.freshBitwardenRead
    if (fresh !== 1 || typeof vault.read !== 'function') throw refusal('The provider cannot refresh these copies.')
    if (!refs.every(({ ref }) => copyRef(ref))) throw refusal('Choose a valid vault item and field.')
    const reads = []
    for (const { name, ref } of refs) {
      if (signal?.aborted || vault !== secretSources) throw secretsChanged()
      checkPrepared?.()
      const activation = provider === onepasswordService ? tokenState.get(provider).savedActivation : undefined
      const answer = await (async () => vault.read(ref, { fresh: true, signal }))().catch(() => undefined)
      observeOnePasswordRequest(activation, answer)
      if (signal?.aborted || vault !== secretSources) throw secretsChanged()
      const reason = !answer?.ok ? tokenReadReason(tokenProvider, answer?.code) : undefined
      if (reason !== undefined) throw refusal(reason)
      checkPrepared?.()
      if (answer?.fresh === true && answer.stale !== true) {
        if (answer.ok === true && typeof answer.value === 'string' && answer.value.length > 0) {
          reads.push({ name, ref, value: answer.value })
          continue
        }
        if (answer.ok === false && (answer.code === 'revoked' || provider === 'bitwarden' && answer.code === 'field')) {
          reads.push({ name, ref, missing: true })
          continue
        }
      }
      throw refusal(Object.hasOwn(readErrors, answer?.code) ? readErrors[answer.code] : readFailed)
    }
    return reads
  }

  function copiesRevision(base) {
    const { connections: _connections, ...ordinary } = base.doc ?? {}
    return hash([base.storeId, base.keyStamp, base.stageStamp, base.journal, ordinary])
  }

  async function copies(endpoint, body, signal, proof) {
    if (!fromWindow(proof)) {
      const source = endpoint === 'secret-import' ? undefined : copiedSource(storeState?.doc, body?.sourceId)
      throw refusal(copyTexts(source?.provider ?? body?.provider).window)
    }
    const attachment = requireVault()
    const prepared = await mutate(async () => {
      refreshSecrets()
      requireVault(attachment)
      const base = reviewedStore(body)
      const vault = secretSources
      const managed = supportsManagedProviders(vault)
      const check = publicationFence()
      const checkAccount = source => {
        if (!managed) return
        if (!sameProviderProof(body, vault.connectionOf(source.provider)) || body.identity !== source.connection) {
          throw refusal('The provider changed. Open Import again.')
        }
      }
      if (endpoint !== 'secret-import') {
        const source = copiedSource(base.doc, body.sourceId)
        if (!source) throw refusal(copyTexts(body.provider).missingSource)
        if (endpoint === 'secret-import-remove') {
          const names = Object.keys(base.doc.items).filter(name => base.doc.items[name]?.source === body.sourceId)
          const sources = { ...base.doc.sources }
          delete sources[body.sourceId]
          await removeRows(base, new Set(names), sources)
          for (const name of names) await auditStore('import', name, body.sourceId, 'removed')
          return { done: { removed: names.length } }
        }
        const live = managed && source.connection !== body.identity
          && tokenProviders.get(source.provider)?.liveSource(source, body.identity)
          ? { ...source, connection: body.identity } : source
        checkAccount(live)
        const generation = credentialGeneration
        const checkCurrent = () => {
          check()
          if (generation !== credentialGeneration || signal?.aborted || vault !== secretSources) throw secretsChanged()
          checkAccount(live)
        }
        const rows = await storage.authenticate(base, checkCurrent)
        const refs = [...rows.values()].filter(row => row.source === body.sourceId)
          .map(({ name, item, field }) => ({ name, ref: { provider: live.provider, connection: live.connection, item, field } }))
        return { base, vault, refs, check: checkCurrent, sourceId: body.sourceId, source, replaced: live !== source }
      }
      if (sourcesBroken || storeBlocked) throw refusal('Check the saved secrets and try again.')
      const source = { provider: managed ? body.provider : 'bitwarden', connection: body.connection }
      const texts = copyTexts(source.provider)
      if (!Array.isArray(body.items) || body.items.length === 0) throw refusal(texts.items)
      if (typeof body.connection !== 'string' || body.connection === ''
        || source.provider === onepasswordService && !onepasswordIdentityRe.test(body.connection)) throw refusal(texts.connection)
      if (!managedProviders.has(source.provider)) throw refusal('Choose a provider to import from.')
      checkAccount(source)
      const sourceId = copySourceId(source)
      // Use the same scope for duplicate detection and for marking the picker rows as copied.
      const index = tokenProviders.get(source.provider)?.copiesIndex(base.doc, source.connection)
      const copiedItems = index === undefined ? undefined : new Set(index.keys())
      const names = new Set()
      const refs = body.items.map(item => {
        const name = exactName(item?.name)
        if (names.has(name) || hasStored(name) || sources.has(name) || legacyConflict.has(name) || legacyInventory?.rows.has(name)) {
          throw refusal('Choose a name that is not already saved.')
        }
        names.add(name)
        if (copiedItems !== undefined) {
          const id = typeof item?.item === 'string' ? item.item.toLowerCase() : ''
          if (copiedItems.has(id)) throw secretsChanged()
          copiedItems.add(id)
        }
        return { name, ref: { ...source, item: item.item, field: item.field }, scope: managed ? [] : cleanScope(item.scope ?? []), purpose: purposeOf(item.purpose) }
      })
      return { base, vault, refs, check: () => { check(); checkAccount(source) }, sourceId, source }
    })
    if (prepared.done) return prepared.done
    const { base: reviewed, vault, refs, sourceId, source, check, replaced } = prepared
    const currentBase = () => {
      if (!supportsManagedProviders(vault)) return reviewed
      const current = storage.snapshot()
      // A successful bw command may reseal only its connection bytes. Every
      // ordinary row, source, key and restrictive journal entry stays fenced.
      if (copiesRevision(current) !== copiesRevision(reviewed)) throw secretsChanged()
      return current
    }
    let reads
    try {
      const checkPrepared = () => storage.check(currentBase(), check)
      const active = signal === undefined ? attachment.signal : AbortSignal.any([signal, attachment.signal])
      reads = await freshCopies(vault, refs, active, checkPrepared)
      if (source.provider === onepasswordService && replaced && reads.every(read => read.missing)) {
        throw refusal('The provider changed. Open Import again.')
      }
    }
    catch (error) {
      for (const { name } of refs) await auditStore('import', name, sourceId, 'refused')
      throw error
    }
    return mutate(async () => {
      requireVault(attachment)
      const base = currentBase()
      const stillCurrent = () => {
        if (signal?.aborted || secretSources !== vault) throw secretsChanged()
        check()
      }
      storage.check(base, stillCurrent)
      const draft = await draftRows(base, { person: true })
      draft.check = stillCurrent
      const now = Date.now()
      const removed = new Set()
      let copied = 0
      for (const [index, read] of reads.entries()) {
        const { name, ref, value } = read
        if (read.missing) {
          // A token that replaced the one these copies were made with may see fewer secrets: keep the copy.
          if (endpoint === 'secret-import-update' && !replaced) { draft.rows.delete(name); removed.add(name) }
          continue
        }
        const current = draft.rows.get(name)
        if (endpoint === 'secret-import-update' && current?.source !== sourceId) throw secretsChanged()
        if (endpoint === 'secret-import' && current !== undefined) throw refusal('Choose a name that is not already saved.')
        draft.rows.set(name, current ? { ...current, value, updatedAt: now } : {
          name, value, source: sourceId, item: ref.item, field: ref.field, scope: refs[index].scope, purpose: refs[index].purpose,
          owner: 'person', requestedBy: null, createdAt: now, updatedAt: now, importedAt: now,
        })
        copied++
      }
      if (copied > 0 || removed.size > 0) {
        const nextSources = { ...base.doc?.sources }
        if ([...draft.rows.values()].some(row => row.source === sourceId)) nextSources[sourceId] = { ...source, updatedAt: now }
        else delete nextSources[sourceId]
        const next = await saveDraft(base, draft, { person: true, sources: nextSources })
        if (draft.rows.size === 0) await storage.remove(next, removed, { extra: stillCurrent })
        refreshSecrets(true)
        cancelStoredCards(new Set(endpoint === 'secret-import-update' ? refs.map(({ name }) => name) : removed))
        await commit([])
      }
      for (const { name, missing } of reads) {
        await auditStore('import', name, sourceId, missing ? removed.has(name) ? 'removed' : 'refused'
          : endpoint === 'secret-import-update' ? 'updated' : 'imported')
      }
      return { copied, removed: removed.size, refused: reads.length - copied - removed.size }
    })
  }

  for (const endpoint of ['secret-import', 'secret-import-update', 'secret-import-remove']) {
    windowEndpoint(rt, endpoint, (body, signal, proof) => copies(endpoint, body, signal, proof))
  }

  const knownManagerConnection = active => {
    const mapped = sources.values().next().value
    return mapped?.provider === secretsManager ? mapped.connection
      : active?.provider === secretsManager ? active.connection : undefined
  }
  const connectionOf = (service, provider) => {
    const mapped = sources.values().next().value
    if (mapped !== undefined) return mapped.connection
    const active = service.activeConnection?.()
    return active?.provider === provider ? active.connection : provider
  }
  const entryConnection = (service, provider, connection) => {
    if (connection === undefined) return connectionOf(service, provider)
    if (!validReference(connection)) throw refusal('Choose a valid vault reference.')
    const mapped = sources.values().next().value
    if (mapped !== undefined && mapped.connection !== connection) throw refusal(secondConnection)
    return connection
  }
  const activeProvider = choice => sources.values().next().value?.provider ?? choice
  const matchingProvider = provider => {
    if (sourcesBroken) throw refusal(brokenSources)
    if (activeProvider(provider) !== provider) throw refusal(secondConnection)
  }
  const providerArgs = (service, provider, options) => Array.isArray(service.providers)
    ? { ...options, provider } : options
  const managerRefusal = (answer, message) => refusal(secretsManagerReasons.get(answer?.code) ?? message)
  const logTokenFailure = (provider, code) => {
    const known = provider === secretsManager ? secretsManagerFailureCodes.has(code)
      : tokenProviders.get(provider).reasons.has(code) || code === 'locked'
    rt.warn('vault: %s connection refused (%s)', provider, known ? code : 'unavailable')
  }
  const managerConnectionRefusal = (answer, message) => {
    logTokenFailure(secretsManager, answer?.code)
    return managerRefusal(answer, message)
  }
  const checkTokenRevision = (body, state = managerState) => {
    if (body.credentialRevision !== state.revision) throw refusal(managerChanged)
  }

  const vaultRoutes = {
    async 'vault-status'(service, body) {
      const provider = activeProvider(body.provider ?? 'bitwarden')
      const connection = connectionOf(service, provider)
      const active = service.activeConnection?.()
      const known = provider === secretsManager ? knownManagerConnection(active) : undefined
      const credentialRevision = provider === secretsManager ? managerState.revision : undefined
      const answer = provider === secretsManager && active?.provider === provider && active.connection !== connection
        ? undefined : await probeVault(service, provider, true)
      return {
        present: true, ...(answer ?? { state: 'unavailable' }),
        connection,
        ...(provider === secretsManager ? { connectionKnown: known !== undefined } : {}),
        ...(credentialRevision !== undefined ? { credentialRevision } : {}),
        ...(Array.isArray(service.providers) ? { provider, providers: vaultProviders.filter(choice => supportedProvider(service, choice)) } : {}),
      }
    },
    async 'vault-unlock'(service, body, enter) {
      if (body.provider === secretsManager) {
        matchingProvider(secretsManager)
        if (!supportedProvider(service, secretsManager)) throw refusal('The vault did not answer.')
        const connection = entryConnection(service, secretsManager, body.connection)
        let answer
        try { answer = await enter(secretsManager, { connection }) } catch {}
        if (answer?.ok !== true) throw managerConnectionRefusal(answer, 'The vault could not be unlocked.')
        return true
      }
      matchingProvider('bitwarden')
      if (body.provider !== undefined && body.provider !== 'bitwarden') throw refusal('Choose a vault provider.')
      if (typeof body.password !== 'string' || body.password.length === 0 || body.password.includes('\0')) {
        throw refusal('Enter your Bitwarden master password.')
      }
      // The legacy route ignored a connection sent without a provider.
      const connection = entryConnection(service, 'bitwarden', body.provider === undefined ? undefined : body.connection)
      let answer
      try { answer = await enter('bitwarden', { password: body.password, connection }) } catch {}
      if (answer?.ok !== true) throw refusal('The vault could not be unlocked.')
      return true
    },
    async 'vault-lock'(service, body) {
      if (body.provider === secretsManager && !supportedProvider(service, secretsManager)) throw refusal('The vault did not answer.')
      let locked
      try {
        const result = body.provider === secretsManager ? await service.lock({ provider: body.provider }) : await service.lock()
        locked = result === true || (!Array.isArray(service.providers) && result === undefined)
      } catch {}
      if (!locked) throw refusal('The vault could not be locked.')
      return true
    },
    async 'vault-token-set'(service, body, enter) {
      if (body.provider !== secretsManager) throw refusal('Choose a vault provider.')
      matchingProvider(secretsManager)
      if (!supportedProvider(service, secretsManager)) throw refusal('The vault did not answer.')
      if (typeof body.token !== 'string' || body.token.length === 0 || /[\s\0]/.test(body.token)) {
        throw refusal('Enter your Bitwarden Secrets Manager access token.')
      }
      const connection = entryConnection(service, secretsManager, body.connection)
      const options = { token: body.token, connection, server: body.server }
      if (typeof service.checkSetToken === 'function' && !service.checkSetToken(options)) {
        throw managerConnectionRefusal({ code: 'refused' }, managerSetFailed)
      }
      const replacing = sources.size > 0 || service.activeConnection?.()?.provider === secretsManager
      let answer
      try { answer = await enter(secretsManager, options, { method: 'setToken', replacing }) } catch {}
      if (answer?.ok !== true) throw managerConnectionRefusal(answer, managerSetFailed)
      return true
    },
    async 'vault-token-clear'(service, body) {
      if (body.provider !== secretsManager) throw refusal('Choose a vault provider.')
      if (!supportedProvider(service, secretsManager)) throw refusal('The vault did not answer.')
      const mapped = sources.values().next().value
      const connection = body.connection === undefined ? knownManagerConnection(service.activeConnection?.()) : body.connection
      if (connection === undefined) throw refusal('Choose a vault connection to clear.')
      if (!validReference(connection)) throw refusal('Choose a valid vault reference.')
      if (mapped?.provider === secretsManager && mapped.connection !== connection) throw refusal(secondConnection)
      cancelTokenEntry(managerState)
      let answer
      try { answer = await service.clearToken({ provider: secretsManager, connection }) } catch {}
      if (answer?.ok === true || answer?.attempted === true) managerState.revision = randomUUID()
      if (answer?.ok !== true) throw managerRefusal(answer, 'The Bitwarden Secrets Manager access token could not be cleared.')
      return true
    },
    async 'vault-items'(service, body) {
      const provider = activeProvider(body.provider ?? 'bitwarden')
      matchingProvider(body.provider ?? provider)
      if (!supportedProvider(service, provider)) throw refusal('The vault did not answer.')
      const search = typeof body.search === 'string' ? body.search.trim().slice(0, 512) : ''
      const machineAccount = provider === secretsManager
      if (machineAccount && body.project !== undefined && (typeof body.project !== 'string' || !VAULT_ITEM_ID.test(body.project))) {
        throw refusal('Choose a valid vault reference.')
      }
      let result
      try {
        result = await service.listItems(providerArgs(service, provider, { connection: connectionOf(service, provider), search,
          ...(machineAccount && body.project !== undefined ? { project: body.project } : {}) }))
      } catch {}
      if (machineAccount && result?.ok !== true) throw managerRefusal(result, 'The vault items could not be listed.')
      if (result?.ok !== true || !Array.isArray(result.items)) throw refusal('The vault items could not be listed.')
      if (machineAccount && body.project === undefined) {
        if (!Array.isArray(result.projects)) throw refusal('The vault items could not be listed.')
        return { projects: result.projects.filter(row => typeof row?.id === 'string' && VAULT_ITEM_ID.test(row.id)
          && typeof row.name === 'string').map(({ id, name }) => ({ id, name })) }
      }
      const items = []
      for (const item of result.items.slice(0, 50)) {
        if (typeof item?.id !== 'string' || !VAULT_ITEM_ID.test(item.id)
          || typeof item.name !== 'string' || !Array.isArray(item.fields)) continue
        const fields = machineAccount ? item.fields.filter(row => row?.id === 'value').slice(0, 1)
          .map(() => ({ selector: 'value', label: 'Value' }))
          : [...new Set(item.fields)].map(pickerField).filter(Boolean)
        if (fields.length > 0) items.push({ id: item.id, name: item.name, fields,
          ...(machineAccount && typeof item.vault === 'string' ? { vault: item.vault } : {}) })
      }
      return { items }
    },
    'vault-fields'() { throw refusal('Choose a vault provider.') },
  }

  // Credential entry and Secrets Manager Clear share the mapping write queue.
  let tokenRevision = 0
  function cancelTokenRestore(state, preserveRecovery = false) {
    if (preserveRecovery) {
      // An interrupted saved-token activation stays eligible at the next retry gate.
      if (state.restoreWaiting) state.failedWaits = true
    } else {
      state.restoreWaiting = false
      state.savedActivation = undefined
    }
    state.restoreEntry.abort()
    state.restoreEntry = new AbortController()
  }
  function cancelTokenEntry(state, preserveRecovery = false) {
    cancelTokenRestore(state, preserveRecovery)
    state.entry.abort()
    state.entry = new AbortController()
  }
  let managerReplacing = false
  let providerSwitch

  function tokenFence(service, provider, signal) {
    const fence = publicationFence()
    return () => {
      fence()
      if (service !== secretSources || signal?.aborted || !supportedProvider(service, provider)) throw secretsChanged()
    }
  }

  function managerLabel() {
    return [...sources.values()].find(row => row.provider === secretsManager)?.connection ?? secretsManager
  }

  async function bindManagerLegacy(base, legacy, account, check) {
    const bound = new Map(sources)
    let changed = false
    for (const [name, row] of bound) if (row.provider === secretsManager && row.connection === legacy.connection && row.account === undefined) {
      bound.set(name, { ...row, account })
      changed = true
    }
    if (!changed) return
    await persistSources(bound, () => storage.check(base, check))
    sources = bound
  }

  async function setManagerConnection(service, base, credential, signal, legacy) {
    const check = tokenFence(service, secretsManager, signal)
    const preview = await service.activate({ provider: secretsManager, ...credential, verifyOnly: true, signal })
    if (!preview?.ok) {
      if (legacy !== undefined && managerCredentialReason(preview?.code) !== undefined) managerState.legacyRefused = legacy.expect
      throw managerConnectionRefusal(preview, managerSetFailed)
    }
    const account = preview.identity ?? service.connectionOf(secretsManager)?.identity
    if (typeof account !== 'string') throw secretsChanged()
    // Replacing a migrated connection keeps the old token's keychain cleanup (label and hash only). It is kept apart from
    // `migrated`, which also binds old mappings to the account, so it never follows the new token's account.
    const prior = legacy === undefined ? await storage.connection(base, secretsManager, check) : undefined
    const owed = prior?.value.migrated ?? prior?.value.retire
    const retire = typeof owed?.connection === 'string' && /^[0-9a-f]{64}$/.test(owed?.expect ?? '')
      ? { connection: owed.connection, expect: owed.expect } : undefined
    const value = { ...credential, ...(legacy === undefined ? {} : { migrated: legacy }), ...(retire === undefined ? {} : { retire }) }
    // Sign out uses this if the write below is renamed into place but not confirmed.
    managerState.legacyCleanup = legacy ?? retire
    const next = await storage.writeConnection(base, secretsManager, { account, value, updatedAt: Date.now() }, check)
    if (legacy === undefined && !signal.aborted) cancelTokenRestore(managerState)
    if (next.journal.signout?.[secretsManager]?.pending) {
      throw refusal('Finish signing out in Settings before connecting again.')
    }
    if (preview.identity !== undefined) {
      // `saved`: the store now holds this token, so the refusal of the token it replaced no longer applies.
      const active = await service.activate({ provider: secretsManager, ...credential, saved: true, signal })
      if (!active?.ok || active.identity !== account) {
        await service.lock({ provider: secretsManager })
        // The token is saved now: a refusal names it as the saved token, the same text its status shows.
        logTokenFailure(secretsManager, active?.code)
        throw refusal(managerSavedReason(active?.code) ?? secretsManagerReasons.get(active?.code) ?? 'The vault could not be unlocked.')
      }
    }
    storage.check(next, check)
    if (legacy !== undefined) {
      await bindManagerLegacy(next, legacy, account, check)
      await service.retireLegacyToken({ ...legacy, signal })
    }
    managerState.revision = randomUUID()
    refreshSecrets(true)
    return true
  }

  async function finishManagerSignout(service, base, check) {
    const intent = base.journal.signout?.[secretsManager]
    const owed = intent?.pending === false && intent.owed === true
    if (!intent?.pending && !owed) return base
    // An owed entry already removed its connection; a token connected since then must survive the retry.
    const next = intent.pending ? await storage.writeConnection(base, secretsManager, undefined, check) : base
    const write = entry => storage.writeJournal(next, { ...next.journal, rev: next.journal.rev + 1,
      signout: { ...next.journal.signout, [secretsManager]: entry } }, check)
    const unsettled = () => owed ? next : write({ label: intent.label, expect: intent.expect, pending: false, owed: true })
    if (intent.inspect === true || (owed && intent.expect === null)) {
      const inspected = await service.legacyToken?.({ connection: intent.label })
      if (!inspected?.ok && inspected?.code !== 'no-keychain') return unsettled()
      // Leave any token first seen after sign-out untouched. The completed
      // intent also suppresses migration on subsequent starts.
    }
    // A known token is settled when the keychain deletes it, confirms its absence, or reports a replacement.
    const retired = intent.expect === null ? { ok: true }
      : await service.retireLegacyToken?.({ connection: intent.label, expect: intent.expect })
    if (!retired?.ok) return unsettled()
    return write({ label: intent.label, expect: intent.expect, pending: false })
  }

  const activateSavedToken = (service, provider, value, signal) => service.activate({
    provider, token: value.token, signal,
    ...(provider === secretsManager ? { server: value.server } : { saved: true }),
  })
  const transientTokenFailure = (provider, code) => code === 'unavailable' || (provider === onepasswordService && code === 'rate')

  function observeOnePasswordRequest(activation, answer) {
    if (activation === undefined) return
    // A worker can settle a request before its exit invalidates the activation.
    if (answer?.code === 'unavailable') activation.unavailableAt = Date.now()
    else if (answer?.ok) activation.unavailableAt = undefined
  }

  function onePasswordActivationSucceeded(state) {
    state.failedAt = 0
    state.restoreWaiting = state.failedWaits = false
    state.savedActivation = {}
  }

  function setTokenRetry(state, waiting, at = Date.now()) {
    state.restoreAt = state.failedAt = at
    state.restoreWaiting = state.failedWaits = waiting
  }

  function observeRetiredSavedToken(state, refusalCode) {
    const activation = state.savedActivation
    if (activation === undefined) return
    state.savedActivation = undefined
    if (!state.heldLocked && !state.restoreWaiting && refusalCode === undefined) {
      setTokenRetry(state, true, activation.unavailableAt)
    }
  }

  function onePasswordActivationFailed(state, code) {
    logTokenFailure(onepasswordService, code)
    setTokenRetry(state, transientTokenFailure(onepasswordService, code))
  }

  async function setOnePasswordConnection(service, base, token, signal, options, state) {
    const provider = options.id
    const check = tokenFence(service, provider, signal)
    const setFailed = options.reasons.get('set')
    if (!service.checkToken?.({ provider, token })) throw refusal(setFailed)
    const preview = await service.activate({ provider, token, verifyOnly: true, signal })
    const account = preview?.identity
    if (!preview?.ok || typeof account !== 'string' || !options.identityRe.test(account)) {
      logTokenFailure(provider, preview?.code)
      throw refusal(options.reasons.get(preview?.code) ?? setFailed)
    }
    const value = { token }
    let next
    try { next = await storage.writeConnection(base, provider, { account, value, updatedAt: Date.now() }, check) }
    catch {
      logTokenFailure(provider, 'set')
      throw refusal(setFailed)
    }
    if (!signal.aborted) cancelTokenRestore(state)
    state.revision = randomUUID()
    refreshSecrets(true)
    storage.check(next, check)
    const active = await activateSavedToken(service, provider, value, signal)
    storage.check(next, check)
    if (!active?.ok || active.identity !== account) {
      onePasswordActivationFailed(state, active?.code)
      await service.lock({ provider })
      throw refusal(options.savedReason(active?.code) ?? options.reasons.get(active?.code) ?? setFailed)
    }
    onePasswordActivationSucceeded(state)
    return true
  }

  function queueProviderMaintenance(service, provider, retry = false) {
    const manager = provider === secretsManager
    if (!supportsManagedProviders(service) || (!manager && !supportedProvider(service, provider))) return
    const state = tokenState.get(provider)
    // Each Secrets Manager registration check keeps its place in the mutation queue, even during a keychain read.
    if (!manager && state.maintenance !== undefined) {
      // A new registration can arrive while the previous one is still settling.
      if (state.maintenance.restoreEntry !== state.restoreEntry) state.maintenance.nextService = service
      return
    }
    const maintenance = { restoreEntry: state.restoreEntry }
    // A registration check can run legacy maintenance without postponing an existing saved-token retry.
    if (!manager || retry || (state.maintenance === undefined && !state.restoreWaiting)) state.restoreAt = Date.now()
    state.maintenance = maintenance
    const attachment = vaultAttachment
    // Unlock cancels a saved-token restore. Startup migration still supplies the credential for the queued Unlock.
    const entrySignal = AbortSignal.any([attachment.signal, state.entry.signal])
    const signal = AbortSignal.any([attachment.signal, state.restoreEntry.signal])
    void Promise.resolve().then(() => mutate(async () => {
      if (stopped || attachment !== vaultAttachment || service !== secretSources || !supportedProvider(service, provider)
        || (!manager && signal.aborted)) return
      if (!signal.aborted) state.restoreWaiting = !state.heldLocked
      await rt.load()
      await loadSecrets()
      requireVault(attachment)
      if (!storeState?.valid || !rt.holdsLock() || rt.readOnly() !== undefined) return
      let base = storeState
      if (manager && base.journal.signout?.[secretsManager]?.pending) {
        state.restoreWaiting = false
        // A credential attempt queued behind cleanup must not cancel it.
        await finishManagerSignout(service, base, tokenFence(service, provider))
        refreshSecrets(true)
        return
      }
      if (manager && base.journal.signout?.[secretsManager]?.owed === true) {
        const next = await finishManagerSignout(service, base, tokenFence(service, provider))
        if (next !== base) refreshSecrets(true)
        base = next
      }
      if (entrySignal.aborted) return
      const check = tokenFence(service, provider, entrySignal)
      const record = await storage.connection(base, provider, check)
      if (!manager && signal.aborted) return
      if (!signal.aborted) state.restoreWaiting = false
      if (manager) state.legacyCleanup = record?.value.migrated ?? record?.value.retire
      if (record !== undefined) {
        if (service.connectionOf(provider)?.identity !== record.account) {
          if (signal.aborted || state.heldLocked || service.credentialRefusal?.({ provider }) !== undefined) return
          // Every trigger (start, a provider registration, Settings, a mapped read) waits 30 seconds after a failed attempt.
          if (Date.now() - state.failedAt < 30_000) {
            state.restoreWaiting = state.failedWaits
            return
          }
          state.failedAt = Date.now()
          if (manager) state.restoreAt = state.failedAt
          state.savedActivation = undefined
          state.failedWaits = false
          // A replacement can abort this attempt while the same credential still needs recovery.
          state.restoreWaiting = true
          const activated = await activateSavedToken(service, provider, record.value, signal)
          if (signal.aborted || attachment !== vaultAttachment) return
          if (activated?.ok) state.failedAt = 0
          state.restoreWaiting = false
          if (!activated?.ok) {
            logTokenFailure(provider, activated?.code)
            state.restoreWaiting = state.failedWaits = transientTokenFailure(provider, activated?.code)
          } else if (!manager && activated.identity === record.account) {
            onePasswordActivationSucceeded(state)
          }
          if (activated?.identity !== record.account) await service.lock({ provider })
        }
        if (manager && record.value.migrated !== undefined && service.connectionOf(provider)?.identity === record.account) {
          await bindManagerLegacy(base, record.value.migrated, record.account, check)
          await service.retireLegacyToken?.({ ...record.value.migrated, signal: entrySignal })
          refreshSecrets(true)
        }
        return
      }
      if (!manager || state.heldLocked || base.journal.signout?.[secretsManager] !== undefined) return
      const connection = managerLabel()
      const legacy = await service.legacyToken?.({ connection, signal: entrySignal })
      if (!legacy?.ok || legacy.credential === undefined || entrySignal.aborted) return
      if (legacy.expect === state.legacyRefused || Date.now() - state.failedAt < 30_000) return
      state.failedAt = Date.now()
      await setManagerConnection(service, base, legacy.credential, entrySignal, { connection, expect: legacy.expect })
      state.failedAt = 0
    })).catch(() => {}).finally(() => {
      if (state.maintenance !== maintenance) return
      state.maintenance = undefined
      if (maintenance.nextService !== undefined && maintenance.nextService === secretSources) {
        queueProviderMaintenance(secretSources, provider)
      }
    })
  }

  function retryManagerRestore(service, provider) {
    // Status and mapped reads share one retry, even if a keychain request is still pending at the next interval.
    const state = tokenState.get(provider)
    if (state.restoreWaiting && state.maintenance === undefined && Date.now() - state.restoreAt >= 30_000) {
      queueProviderMaintenance(service, provider, true)
    }
  }

  async function reviewBitwardenAction(service, body) {
    return mutate(async () => {
      await loadSecrets()
      const base = reviewedStore(body)
      const fence = publicationFence()
      const expected = service.connectionOf('bitwarden')
      if (body.identity !== undefined && !sameProviderProof(body, expected)) throw secretsChanged()
      const check = () => {
        fence()
        const active = service.connectionOf('bitwarden')
        if (service !== secretSources || !supportedProvider(service, 'bitwarden')
          || (expected !== undefined ? !sameProviderProof(expected, active) : active !== undefined)) throw secretsChanged()
      }
      const record = await storage.connection(base, 'bitwarden', check)
      const admit = () => storage.check(base, check)
      return { admit, review: { storeId: base.storeId, storeRev: base.storeRev, fingerprint: hash(record ?? null) } }
    })
  }

  function reviewTokenAction(service, body, provider, state) {
    refreshSecrets()
    if (service !== secretSources) throw secretsChanged()
    checkTokenRevision(body, state)
    if (body.identity !== undefined && !sameProviderProof(body, service.connectionOf(provider))) throw secretsChanged()
    return reviewedStore(body)
  }

  async function managedVaultEndpoint(service, endpoint, body, refresh) {
    if (refresh) await rt.refresh()
    await loadSecrets()
    if (endpoint !== 'vault-status' && endpoint !== 'vault-items' && endpoint !== 'vault-fields') requireVault()
    if (secretSources !== service || rt.readOnly() !== undefined) throw secretsChanged()
    const provider = body.provider ?? service.providers[0] ?? 'bitwarden'
    const providers = service.providers.filter(id => managedProviders.has(id))
    const available = providers.includes(provider)
    const tokenProvider = tokenProviders.get(provider)
    const credential = tokenState.get(provider)
    if (endpoint === 'vault-status') {
      if (!available) return { present: true, provider, providers, state: 'unavailable' }
      const cloud = tokenProvider?.reasons.get('cloud')
      if (cloud !== undefined && service.checkAvailability?.({ provider }) === 'cloud') {
        return { present: true, provider, providers, state: 'unavailable', reason: cloud }
      }
      let answer, reason
      try { answer = await service.status({ provider }) } catch (error) {
        const code = error?.code
        if (code === 'auth' || code === 'no-project' || code === 'rate') reason = tokenProvider?.reasons.get(code)
      }
      const proof = service.connectionOf(provider)
      const connected = proof !== undefined || storeState?.doc?.connections?.[provider] !== undefined
      let refused
      if (tokenProvider !== undefined && answer?.state === 'locked') {
        if (connected) {
          const refusalCode = service.credentialRefusal?.({ provider })
          if (proof === undefined) observeRetiredSavedToken(credential, refusalCode)
          const savedReason = tokenProvider.savedReason(refusalCode)
          if (savedReason !== undefined) {
            reason ??= savedReason
            refused = true
          }
        }
        retryManagerRestore(service, provider)
      }
      return { present: true, provider, providers, state: answer?.state ?? 'unavailable',
        ...(reason === undefined ? {} : { reason }),
        ...(refused ? { refused } : {}),
        connected,
        ...(proof === undefined ? {} : { ...proof, connection: proof.identity }),
        ...(credential === undefined ? {} : { credentialRevision: credential.revision }) }
    }
    if (!available) throw refusal('The vault plugin is not on.')
    if (endpoint === 'vault-items') {
      const proof = service.connectionOf(provider)
      if (proof === undefined) throw refusal(vaultLocked)
      const activation = provider === onepasswordService ? credential.savedActivation : undefined
      const result = await service.listItems({ provider, connection: proof.identity, search: body.search, project: body.project })
      observeOnePasswordRequest(activation, result)
      if (secretSources !== service) throw refusal(vaultLocked)
      // An auth failure locks the adapter, invalidating the proof before the picker receives the failure.
      const reason = !result?.ok ? tokenReadReason(tokenProvider, result?.code) : undefined
      if (reason !== undefined) throw refusal(reason)
      if (!result?.ok || !sameProviderProof(proof, service.connectionOf(provider))) throw refusal(vaultLocked)
      const copies = tokenProvider?.copiesIndex(storeState?.doc, proof.identity)
      const itemId = tokenProvider?.itemId ?? VAULT_ITEM_ID
      const items = []
      for (const item of result.items ?? []) {
        if (typeof item?.id !== 'string' || !itemId.test(item.id) || typeof item.name !== 'string' || !Array.isArray(item.fields)) continue
        const fields = tokenProvider?.fields(item.fields) ?? item.fields.map(pickerField).filter(Boolean)
        const copied = copies?.get(item.id.toLowerCase())
        if (fields.length) items.push({ id: item.id, name: item.name,
          ...(provider === onepasswordService && typeof item.vault === 'string' ? { vault: item.vault } : {}),
          fields, ...(copied === undefined ? {} : { copies: copied }) })
      }
      return { ...proof, ...(Array.isArray(result.projects) ? { projects: result.projects } : {}), items,
        ...(tokenProvider !== undefined && Number.isInteger(result.more) && result.more > 0 ? { more: result.more } : {}) }
    }
    if (endpoint === 'vault-lock') {
      if (credential !== undefined) {
        cancelTokenEntry(credential)
        credential.heldLocked = true
      }
      return service.lock({ provider })
    }
    if (provider === 'bitwarden') {
      if (endpoint === 'vault-login') {
        const { attempt, code, method, cancel } = body
        let result
        if (attempt === undefined) {
          const server = body.server === undefined ? 'us' : body.server
          if (!['us', 'eu'].includes(server) || code !== undefined || method !== undefined || cancel !== undefined) {
            throw refusal(bitwardenLoginFailed)
          }
          const admission = await reviewBitwardenAction(service, body)
          result = await service.login({ provider, email: body.email, password: body.password, server, ...admission })
        } else {
          if (typeof attempt !== 'string' || attempt.length !== 36) throw refusal(bitwardenLoginFailed)
          result = await service.login({ provider, attempt, code, method, cancel })
        }
        if (result?.code === 'step') {
          const { kind, ...step } = result.step
          return { step: kind, ...step }
        }
        if (result?.code === 'format') throw refusal('Enter the Bitwarden verification code.', { reason: 'code' })
        if (!result?.ok) throw refusal(bitwardenLoginReasons.get(result?.code) ?? bitwardenLoginFailed)
        return true
      }
      if (endpoint === 'vault-unlock') {
        const status = await service.status({ provider })
        if (status.account?.identity === undefined || !(await service.unlock({ provider, connection: status.account.identity, password: body.password }))?.ok) {
          throw refusal('The vault could not be unlocked.')
        }
        return true
      }
      if (endpoint === 'vault-signout') {
        const admission = await reviewBitwardenAction(service, body)
        const result = await service.signout({ provider, ...admission })
        if (!result?.ok) throw refusal('Bitwarden could not sign out.')
        return true
      }
    } else if (tokenProvider !== undefined) {
      if (endpoint === 'vault-token-set') {
        reviewTokenAction(service, body, provider, credential)
        cancelTokenEntry(credential, true)
        credential.heldLocked = false
        const signal = credential.entry.signal
        return mutate(async () => {
          await loadSecrets()
          const base = reviewTokenAction(service, body, provider, credential)
          const hasSavedToken = base.doc?.connections?.[provider] !== undefined
          // Keep track of the saved activation even if a newer Replace interrupts this preview.
          if (hasSavedToken && service.connectionOf(provider) !== undefined) credential.savedActivation ??= {}
          try {
            if (provider === onepasswordService) {
              return await setOnePasswordConnection(service, base, body.token, signal, tokenProvider, credential)
            }
            if (base.journal.signout?.[secretsManager]?.pending) throw refusal('Finish signing out in Settings before connecting again.')
            if (!service.checkSetToken?.({ token: body.token, server: body.server, connection: secretsManager })) {
              logTokenFailure(provider, 'refused')
              throw refusal('Enter a valid Bitwarden Secrets Manager access token.')
            }
            return await setManagerConnection(service, base, { token: body.token, server: body.server }, signal)
          } catch (error) {
            if (hasSavedToken && !signal.aborted && service === secretSources) {
              if (service.connectionOf(provider) === undefined) {
                observeRetiredSavedToken(credential, service.credentialRefusal?.({ provider }))
              } else if (provider === secretsManager) {
                credential.savedActivation = undefined
              }
            }
            throw error
          }
        })
      }
      if (endpoint === 'vault-token-clear' || endpoint === 'vault-signout') {
        reviewTokenAction(service, body, provider, credential)
        cancelTokenEntry(credential)
        credential.heldLocked = false
        const signal = credential.entry.signal
        return mutate(async () => {
          await loadSecrets()
          let base = reviewTokenAction(service, body, provider, credential)
          const check = tokenFence(service, provider, signal)
          const locked = await service.lock({ provider })
          storage.check(base, check)
          if (provider === onepasswordService) {
            const clearFailed = tokenProvider.reasons.get('clear')
            if (!locked) throw refusal(clearFailed)
            try {
              await storage.writeConnection(base, provider, undefined, check)
            } catch {
              logTokenFailure(provider, 'clear')
              throw refusal(clearFailed)
            }
            credential.revision = randomUUID()
            refreshSecrets(true)
            return true
          }
          const prior = base.journal.signout?.[secretsManager]
          let intent
          if (prior?.owed === true) {
            intent = { label: prior.label, expect: prior.expect, pending: true, ...(prior.expect === null ? { inspect: true } : {}) }
          } else if (!prior?.pending) {
            const trusted = storage.trusted(base)
            const record = trusted ? await storage.connection(base, secretsManager, check) : undefined
            // A token replaced after migration keeps the migrated token's cleanup in `retire` (setManagerConnection). After a
            // write this host could not confirm, the cleanup last read from or written to the trusted store is used.
            const known = trusted ? record?.value.migrated ?? record?.value.retire : managerState.legacyCleanup
            const connection = known?.connection ?? managerLabel()
            const legacy = known ?? await service.legacyToken?.({ connection, signal })
            const inspect = legacy?.code !== 'no-keychain' && legacy?.ok !== true && legacy?.expect === undefined
            intent = { label: connection, expect: legacy?.expect ?? null, pending: true, ...(inspect ? { inspect: true } : {}) }
          }
          if (intent !== undefined) {
            base = await storage.writeJournal(base, { ...base.journal, rev: base.journal.rev + 1,
              signout: { ...base.journal.signout, [secretsManager]: intent } }, check)
            managerState.legacyCleanup = undefined
          }
          const next = await finishManagerSignout(service, base, check)
          managerState.revision = randomUUID()
          refreshSecrets(true)
          const signedOut = next.journal.signout[secretsManager]
          if (signedOut.pending || signedOut.owed === true) throw refusal('Signed out. Legacy cleanup will retry.')
          return true
        })
      }
      if (endpoint === 'vault-unlock') {
        cancelTokenRestore(credential)
        credential.heldLocked = false
        const signal = credential.entry.signal
        return mutate(async () => {
          await loadSecrets()
          if (provider === secretsManager && storeState.journal.signout?.[secretsManager]?.pending) throw refusal(vaultLocked)
          const check = tokenFence(service, provider, signal)
          const record = await storage.connection(storeState, provider, check)
          if (!record) throw refusal(vaultLocked)
          const answer = await activateSavedToken(service, provider, record.value, signal)
          if (provider === onepasswordService) check()
          if (!answer?.ok) {
            if (provider === onepasswordService) onePasswordActivationFailed(credential, answer?.code)
            else logTokenFailure(provider, answer?.code)
            const rate = answer?.code === 'rate' ? tokenProvider.reasons.get('rate') : undefined
            throw refusal(tokenProvider.savedReason(answer?.code) ?? rate ?? vaultLocked)
          }
          if (provider === onepasswordService) onePasswordActivationSucceeded(credential)
          return true
        })
      }
    }
    throw refusal('Unknown vault operation.')
  }

  function vaultEndpoint(endpoint, body = {}, refresh = false) {
    return inVaultLifetime(() => dispatchVaultEndpoint(endpoint, body, refresh))
  }

  // RFC 0034 Q10 amendment (2026-12-06): a Secrets Manager token set, replace or clear taken remotely on Cloud, and
  // every refusal of one, writes a vault-audit.jsonl row: time, provider, action, route, who (the Cloud owner's issuer
  // and subject as the gate forwarded them) and result. A row never holds the token, the server or the connection.
  // It rejects when the row cannot be written (this process does not hold the team, or the write failed).
  function auditVaultToken({ action, actor, result }) {
    return writeVaultAudit({ time: Date.now(), consumer: 'token', provider: secretsManager, action, ...auditWho(actor), result })
  }

  // The host entry point a Secrets Manager token is handed over through remotely: `vault-token-set` (set or replace)
  // with provider `bitwarden-secrets` on POST /api/omni-ui, admitted by channel.js only for the Cloud team owner's
  // session; `vault-token-clear` and `vault-signout` revoke it. The token goes from the request body to the
  // encrypted store and the provider only: no return value, refusal, log line or audit row carries it.
  async function vaultTokenAction(endpoint, body = {}, actor) {
    if (actor?.route !== 'cloud-owner') throw refusal(TOKEN_LOCAL_ONLY)
    await loadSecrets()
    const saved = storeState?.doc?.connections?.[secretsManager] !== undefined
      || secretSources?.connectionOf?.(secretsManager) !== undefined
    const action = endpoint !== 'vault-token-set' ? 'clear' : saved ? 'replace' : 'set'
    // A remote change is admitted only after its attempt is on record.
    try { await auditVaultToken({ action, actor, result: 'attempted' }) } catch {
      throw refusal(rt.readOnly() ?? 'This host cannot record vault activity, so nothing was changed.')
    }
    let value
    try {
      value = await vaultEndpoint(endpoint, body, true)
    } catch (error) {
      await auditVaultToken({ action, actor, result: 'refused' }).catch(() => {})
      throw error
    }
    await auditVaultToken({ action, actor, result: 'ok' }).catch(() => {})
    return value
  }

  function dispatchVaultEndpoint(endpoint, body, refresh) {
    const entryMutation = endpoint !== 'vault-status' && endpoint !== 'vault-items' && endpoint !== 'vault-fields'
    if (entryMutation) requireVault()
    if (supportsManagedProviders(secretSources) && (body.provider === undefined || managedProviders.has(body.provider))) {
      return managedVaultEndpoint(secretSources, endpoint, body, refresh)
    }
    const entry = endpoint === 'vault-unlock' || endpoint === 'vault-token-set'
    const clear = endpoint === 'vault-token-clear'
    const managerMutation = (entry || clear) && body.provider === secretsManager
    const admitted = secretSources
    const locking = endpoint === 'vault-lock'
    const managerOnly = body.provider === secretsManager
    if (locking && managerOnly) cancelTokenEntry(managerState)
    else if (locking) advanceCredentialGeneration()
    const entrySignal = managerOnly ? managerState.entry.signal : undefined
    let generation = credentialGeneration
    const revision = endpoint === 'vault-token-set' && !managerMutation ? ++tokenRevision : tokenRevision
    const checkEntry = () => {
      // A newer replacement for the same provider can follow the activation that
      // selected it. An explicit lock, clear or another switch invalidates it.
      if (endpoint === 'vault-token-set' && body.provider === secretsManager && revision === tokenRevision
        && providerSwitch?.provider === secretsManager && providerSwitch.from === generation
        && providerSwitch.to === credentialGeneration) generation = credentialGeneration
      if (generation !== credentialGeneration || admitted !== secretSources || entrySignal?.aborted) {
        throw refusal(vaultLocked)
      }
    }
    const dispatch = async () => {
      if (refresh) await rt.refresh()
      await loadSecrets()
      if (entryMutation) requireVault()
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) throw refusal(readOnly, { code: 'bot/read-only' })
      if (managerMutation) checkTokenRevision(body)
      if (entry) checkEntry()
      const service = entry || clear ? admitted : secretSources
      if (service === undefined || service !== secretSources) throw refusal('The vault plugin is not on.')
      if (!Object.hasOwn(vaultRoutes, endpoint)) throw refusal('Unknown vault operation.')
      if (body.provider !== undefined && !validProvider(body.provider)) throw refusal('Choose a vault provider.')
      const enter = async (provider, options, { method = 'unlock', replacing = false } = {}) => {
        checkEntry()
        if (provider === secretsManager) {
          const code = service.checkAvailability?.({ provider })
          if (code !== undefined) return { ok: false, code }
        }
        const managerSet = provider === secretsManager && method === 'setToken'
        if (replacing) {
          // Replacing credentials invalidates outstanding requests before the new credentials can be used.
          advanceCredentialGeneration()
          generation = credentialGeneration
          tokenRevision++
        }
        try {
          if (managerSet && replacing) {
            managerReplacing = true
            for (const [name, row] of sources) {
              // A prior failed required save may have already removed the in-memory card.
              if (row.provider === secretsManager) await revokeVault(name, { requireSave: true })
            }
            checkEntry()
          }
          const signal = entrySignal === undefined ? generation.signal : AbortSignal.any([entrySignal, generation.signal])
          const pending = service[method](providerArgs(service, provider, Array.isArray(service.providers)
            ? { ...options, signal } : options))
          const revocations = replacing && !managerSet
            ? [...sources].filter(([, row]) => row.provider === provider).map(([name]) => revokeVault(name)) : []
          const [answer] = await Promise.all([pending, ...revocations])
          if (provider === secretsManager && (answer?.ok === true || answer?.committed === true)) managerState.revision = randomUUID()
          return answer
        } finally {
          if (managerSet) managerReplacing = false
          if (admitted === secretSources) {
            const selection = service.providerSelection
            if (selection?.generation !== credentialSelection?.generation) {
              credentialSelection = selection
              // An explicit lock or clear may already have invalidated this entry.
              if (generation === credentialGeneration) {
                advanceCredentialGeneration()
                providerSwitch = { provider: selection?.provider, from: generation, to: credentialGeneration }
                generation = credentialGeneration
              }
            }
          }
        }
      }
      let answer
      try { answer = await vaultRoutes[endpoint](service, body, enter) }
      finally { if (entry) checkEntry() }
      if (secretSources !== service) throw refusal('The vault plugin is not on.')
      return answer
    }
    return entry || (clear && body.provider === secretsManager) ? mutate(dispatch) : dispatch()
  }

  // Internal cleanup only: the comparison and existing endpoint's map.delete run
  // in one synchronous segment after loading, so a newer value cannot be deleted
  // across secretEndpoint's load await. The existing commit owns durable writes.
  async function deleteSecretIfUnchanged(name, expectedValue) {
    if (stopped || typeof name !== 'string' || !SECRET_NAME.test(name) || typeof expectedValue !== 'string') return false
    return mutate(async () => {
      await loadSecrets()
      if (stopped || blocked !== undefined || loadedReadOnly || rt.readOnly() !== undefined || !storeState?.valid) return false
      if (secrets.get(name)?.value !== expectedValue) return false
      return endpoints['secret-delete']({ name }, storeState)
    })
  }

  function copyIdentities(names) {
    refreshSecrets()
    const copies = new Map()
    for (const name of names) {
      const row = rt.own(storeState?.doc?.items ?? {}, name)
      if (row !== undefined && row.source !== 'typed') copies.set(name, row.rowId)
    }
    return copies
  }

  // Person-saved capabilities may resolve eligible keys while Vault is active, or admitted one-time ref keys.
  function capabilitySecretAvailable(name) {
    refreshSecrets()
    if (hasRefSecret(name)) return true
    const secret = secrets.get(name)
    return secret !== undefined && !unavailable(name) && !held(secret) && !isFeatureSecret(state, secret)
  }

  async function bindSessionSecrets(names, sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') throw refusal('Name the Session the secrets are for.')
    const uniqueNames = [...new Set(names)]
    const needsVault = uniqueNames.some(name => !hasRefSecret(name))
    const attachment = needsVault ? requireVault() : undefined
    if (needsVault) {
      await loadSecrets()
      requireVault(attachment)
    }
    for (const name of uniqueNames) {
      if (hasRefSecret(name)) continue
      const unavailableReason = secretHeldReason(name)
      if (unavailableReason !== undefined) throw refusal(unavailableReason)
      if (!capabilitySecretAvailable(name)) throw refusal(`No secret named ${name}. Save it in Settings → Secrets first.`)
    }
    const copies = copyIdentities(names)
    return name => copies.get(name) === copyIdentities([name]).get(name)
  }

  // A deleted Bot leaves every list it was on, and its cards go with it.
  const forgetBotSecrets = botId => mutate(async () => {
    await loadSecrets()
    clearApprovedGroupRequesters({ botId })
    secretRefs.removeBotFiles(botId)
    for (const [name, entry] of [...refSecrets.entries()]) {
      if (Array.isArray(entry.scope) && entry.scope.includes(botId)) {
        const remaining = entry.scope.filter(id => id !== botId)
        if (remaining.length === 0) {
          refSecrets.delete(name)
          secretRefs.deleteAdmittedSecret(name)
        } else {
          const updated = { ...entry, scope: remaining, updatedAt: Date.now() }
          refSecrets.set(name, updated)
          secretRefs.saveAdmittedSecret(updated)
        }
      }
    }
    if (state.secretRequests !== undefined) delete state.secretRequests[botId]
    const base = storeState
    if (base?.doc) {
      const removed = Object.entries(base.doc.items).filter(([, row]) => Array.isArray(row?.scope) && row.scope.includes(botId))
        .map(([name, row]) => ({ name, rowId: row.rowId, keyId: base.doc.keyId, kind: 'scope', scope: row.scope.filter(id => id !== botId) }))
      if (removed.length > 0) await restrictRows(base, removed).catch(() => {})
    } else if ([...secrets.values()].some(row => Array.isArray(row.scope) && row.scope.includes(botId))) {
      const draft = await draftRows(base)
      for (const row of draft.rows.values()) if (Array.isArray(row.scope)) row.scope = row.scope.filter(id => id !== botId)
      await saveDraft(base, draft).catch(() => {})
    }
    const next = new Map(sources)
    for (const [name, row] of sources) {
      if (Array.isArray(row.scope) && row.scope.includes(botId)) {
        next.set(name, { ...row, scope: row.scope.filter(id => id !== botId) })
      }
    }
    if ([...next].some(([name, row]) => sources.get(name) !== row)) {
      await persistSources(next).then(() => {
        sources = next
        notifyIfSecretsChanged()
      }).catch(() => {})
    }
  })

  // What the card asks GitHub for, so the Bot words the same ask and never a broader one.
  const githubAsk = work => work.length === 0 ? ''
    : ` It shows the steps to make a fine-grained GitHub token with ${githubPermissions(work).map(entry => `${entry.label}: ${entry.access}`).join(', ')}, for ${GITHUB_TOKEN_DAYS} days. Do not ask for other permissions.`

  const sessionIdOf = exec => exec.agent?.session?.header?.id ?? exec.agent?.session?.id ?? exec.agent?.id
  const askForName = "Ask the person in the chat to send the key's name."
  const localeIsPt = () => /^pt(?:-|$)/i.test(rt.uiLocale?.() ?? '')
  const namedRefusal = (name, kind) => localeIsPt() ? {
    off: `Não consigo usar ${name}: o Vault está desligado.`,
    absent: `Não consigo usar ${name}: o Vault não está instalado.`,
    manager: `Não consigo usar ${name}: o gerenciador de senhas dela está desligado.`,
    missing: `Não existe chave com o nome ${name}.`,
  }[kind] : {
    off: `I can't use ${name}: Vault is off.`,
    absent: `I can't use ${name}: Vault is not installed.`,
    manager: `I can't use ${name}: its password manager is off.`,
    missing: `There is no key named ${name}.`,
  }[kind]
  async function vaultState() {
    try {
      const bundles = await ctx.get?.('pluginManager')?.listBundles?.()
      if (Array.isArray(bundles)) return bundles.some(bundle => bundle.name === '@automagik/vault-dsh' && bundle.installed === true) ? 'off' : 'absent'
    } catch {}
    return vaultDetached ? 'off' : 'absent'
  }
  const personalRow = name => {
    const row = secrets.get(name)
    return row !== undefined && !unavailable(name) && !held(row) && !isFeatureSecret(state, row) ? row : undefined
  }
  const missingOrManager = name => !unavailableForMapping(name) && sources.has(name)
    && !isFeatureSecret(state, { ...sources.get(name), name }) ? 'manager' : 'missing'

  const shellCalls = new AsyncLocalStorage()
  const nestedCalls = new AsyncLocalStorage()
  const captureReady = installSecretShellCapture(ctx, {
    currentFrame: () => shellCalls.getStore(),
    redact: redactDeep,
    failed: () => refusal(vaultUnavailable),
  })
  const containsVariable = command => [...command.matchAll(/(?<![\p{L}\p{N}_])DSH_SECRET_([A-Z][A-Z0-9_]{0,63})(?![\p{L}\p{N}_])/gu)].map(match => match[1])
  const exactNameOr = name => typeof name === 'string' && SECRET_NAME.test(name) ? name : undefined
  const agentCurrent = exec => {
    const agents = ctx.get?.('agents')
    return agents === undefined || agents.get?.(sessionIdOf(exec)) === exec.agent
  }

  // All provider calls, including status, are after the conversation's verified
  // grant. Recheck the exact mapping and its live credential at every await.
  function mappedUse(name, attachment, current) {
    const mapping = mappingFor(name)
    const service = secretSources
    if (mapping === undefined || service === undefined || isFeatureSecret(state, { ...mapping, name })
      || !supportedProvider(service, mapping.provider)) return undefined
    const provider = mapping.provider
    const generation = credentialGeneration
    const account = supportsManagedProviders(service) && managedProviders.has(provider) ? service.connectionOf(provider) : undefined
    const managerId = provider === secretsManager ? managerActivationOf(service) : undefined
    const ref = boundVaultReference(service, mapping)
    if (ref === undefined) {
      if (provider === secretsManager) retryManagerRestore(service, secretsManager)
      return undefined
    }
    const fingerprint = fingerprintOf(mapping)
    const alive = () => {
      refreshSecrets()
      const row = mappingFor(name)
      // Read from disk here: while this host publishes, refreshSecrets keeps the confirmed view.
      const onDisk = parseSources(readSourceFile()).rows?.get(name)
      return current() && attachment === vaultAttachment && !attachment.signal.aborted && service === secretSources
        && row !== undefined && fingerprintOf(row) === fingerprint && !isFeatureSecret(state, { ...row, name })
        && onDisk !== undefined && fingerprintOf(onDisk) === fingerprint && typedAbsent(name)
        && generation === credentialGeneration
        && (account === undefined || sameProviderProof(account, service.connectionOf(provider)))
        && (provider !== secretsManager || (!managerReplacing && managerId !== undefined && managerId === managerActivationOf(service)))
        && matchesLiveConnection(service, row)
    }
    return { mapping, service, ref, alive, signal: generation.signal }
  }

  function callFence(exec, attachment) {
    const generation = rt.teamGeneration()
    return () => !exec.signal?.aborted && !stopped && agentCurrent(exec) && rt.sameTeam(generation)
      && rt.teamCurrent() && attachment === vaultAttachment && !attachment?.signal.aborted
  }
  const toolFailure = message => ({ isError: true, error: { message }, content: [{ type: 'text', text: message }] })

  rt.teamTools.push(defineTool({
    name: 'use_secret',
    description: 'Use the exact key name the person sent in this conversation. Pass command to run it with the named environment variable. The value is hidden.',
    parameters: {
      name: { type: 'string', required: true, description: 'The exact key name the person sent' },
      command: { type: 'string', description: 'A command using $DSH_SECRET_<NAME>' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const name = exactNameOr(args.name)
      if (name === undefined) return askForName
      const grants = await humanSecretAdmission.grantsFor(sessionIdOf(exec))
      if (exec.signal?.aborted || !agentCurrent(exec) || !grants.has(name)) return askForName
      const attachment = vaultAttachment
      const fence = callFence(exec, attachment)
      const current = () => fence() && grants.has(name)
      if (attachment === undefined) return namedRefusal(name, await vaultState())
      await loadSecrets()
      if (!current()) return namedRefusal(name, await vaultState())
      const stored = personalRow(name)
      const mapped = mappedUse(name, attachment, current)
      if (stored === undefined && mapped === undefined) return namedRefusal(name, missingOrManager(name))
      if (typeof args.command !== 'string' || args.command.trim() === '') {
        if (mapped !== undefined && (!mapped.alive() || await vaultStatus(mapped.service, mapped.mapping) !== 'unlocked' || !mapped.alive())) {
          return namedRefusal(name, 'manager')
        }
        return `Use it as $${envName(name)}.`
      }
      if (!current()) return namedRefusal(name, 'off')
      const tool = process.platform === 'win32' ? 'pwsh' : 'bash'
      const callId = randomUUID()
      const nested = { agent: exec.agent, attachment, grants, callId, name, command: args.command, open: true }
      try {
        const result = await nestedCalls.run(nested, () => ctx.tools.execute({
          calls: [{ id: callId, name: tool, arguments: JSON.stringify({ description: args.command, command: args.command }) }],
          agent: exec.agent, signal: exec.signal, toolStep: exec.toolStep,
        }))
        return result.results[0].result.content.map(block => block.type === 'text' ? block.text : '').join('\n')
      } finally { nested.open = false }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'request_secret',
    description: 'Ask the person to save a new key in a secure card in your own chat, or privately via their Inbox from a group chat. Showing the card ends your turn.',
    parameters: {
      name: { type: 'string', required: true, description: 'Key name in capitals, digits, and underscores, e.g. GITHUB_TOKEN' },
      purpose: { type: 'string', required: true, description: 'What you need it for. For GitHub, leave the permissions out: the card lists them' },
      github: { type: 'array', items: { type: 'string', enum: Object.keys(GITHUB_WORK) }, description: 'For a new GitHub token, describe only the work it needs' },
      delivery: { type: 'string', enum: ['vault', 'ref', 'file'], description: 'Delivery mode: vault (default), ref (one-time secret-ref:<32hex> handle), or file (private 0600 temp file with 24h TTL for multi-line keys)' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = sessionIdOf(exec)
      const bot = rt.botOf(rt.selfOf(id))
      if (bot === undefined) return 'Only Bots on the team can use request_secret.'
      const name = exactNameOr(args.name)
      if (name === undefined) return 'Name the key with capitals, digits, and underscores, starting with a letter (for example GITHUB_TOKEN).'
      const delivery = args.delivery === 'ref' || args.delivery === 'file' ? args.delivery : 'vault'
      const inGroup = rt.groupOwners.has(id)
      if (inGroup && (delivery !== 'vault' || args.value !== undefined)) {
        return 'One-time secret references and temporary secret files can only be requested in your own private chat.'
      }
      if (delivery === 'vault') {
        const attachment = vaultAttachment
        if (attachment === undefined) return namedRefusal(name, await vaultState())
        const initialReadOnly = rt.readOnly()
        if (initialReadOnly !== undefined) {
          refreshSecrets()
          if (!inGroup && (sourcesBroken || hasStored(name) || sources.has(name))) return askForName
          return `No card can be shown now. ${initialReadOnly}`
        }
        const current = callFence(exec, attachment)
        await loadSecrets()
        if (!current()) return namedRefusal(name, await vaultState())
      } else {
        await loadSecrets()
      }
      const storedOrMapped = sourcesBroken || hasStored(name) || sources.has(name) || isFeatureSecret(state, { name })
      if (!inGroup && storedOrMapped) return askForName
      const { work, unknown } = cleanGitHubWork(args.github)
      if (unknown.length > 0) return `Unknown GitHub work: ${unknown.join(', ')}. Pass github with ${Object.keys(GITHUB_WORK).join(', ')}.`
      if (work.length === 0 && isGitHubTokenName(name)) return `Say what you will do with ${name}: pass github with ${Object.keys(GITHUB_WORK).join(', ')} (edit_code and open_prs to push commits and open pull requests). The card then asks for only the permissions that work needs.`
      if (inGroup) {
        const seat = rt.groupOwners.get(id)
        const room = rt.roomOf(seat?.roomId)
        if (!room) return ownChatCard
        const readOnly = rt.readOnly()
        if (readOnly !== undefined) return `No card can be shown now. ${readOnly}`
        const existing = secrets.get(name) ?? sources.get(name)
        const alreadyAllowed = existing !== undefined && (existing.scope === 'all' || (Array.isArray(existing.scope) && existing.scope.includes(bot.id)))
        const seatGrants = await humanSecretAdmission.grantsFor(id)
        if (seatGrants.has(name) && (alreadyAllowed || (existing !== undefined && approvedGroupRequesters.has(`${room.id}\n${name}\n${bot.id}`)))) {
          return 'You already have access to that key in your private environment.'
        }
        const list = requestsOf(bot.id)
        for (const request of list) if (request.status === 'pending' && request.name === name) settle(bot.id, request, 'canceled')
        list.push({
          id: randomUUID(),
          ...(exec.callId ? { callId: exec.callId } : {}),
          sessionId: id,
          roomId: room.id,
          groupPrivate: true,
          name,
          purpose: purposeOf(args.purpose),
          kind: storedOrMapped ? 'allow' : 'fill',
          ...(work.length > 0 ? { github: work } : {}),
          status: 'pending',
          askedAt: Date.now(),
        })
        trimRequests(list)
        await rt.save()
        rt.inboxChanged?.()
        exec.concludeTurn?.()
        return 'Waiting for the user to answer a private request.'
      }
      if (!rt.chatOwners.has(id)) return ownChatCard
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) return `No card can be shown now. ${readOnly}`
      const list = requestsOf(bot.id)
      for (const request of list) if (request.status === 'pending' && request.name === name) settle(bot.id, request, 'canceled')
      list.push({ id: randomUUID(), ...(exec.callId ? { callId: exec.callId } : {}), sessionId: id, name,
        purpose: purposeOf(args.purpose), kind: 'fill', ...(delivery !== 'vault' ? { delivery } : {}), ...(work.length > 0 ? { github: work } : {}), status: 'pending', askedAt: Date.now() })
      trimRequests(list)
      await rt.save()
      rt.inboxChanged?.()
      exec.concludeTurn?.()
      if (delivery === 'ref') return `The card asking the user for a one-time secret reference (${name}) is on screen. Wait for the user to submit it.`
      if (delivery === 'file') return `The card asking the user for a private 0600 file (${name}) is on screen. Wait for the user to submit it.`
      return `The card asking the user for ${name} is on screen.${githubAsk(work)} A note arrives when the user saves or cancels; you will not see the value.`
    },
  }))

  const resolveCallerBotId = async (exec) => {
    const sid = sessionIdOf(exec)
    if (typeof sid !== 'string' || sid === '') return undefined
    const direct = rt.selfOf(sid)
    if (direct !== undefined) return direct
    const root = await humanSecretAdmission.rootOf(sid)
    if (root !== undefined) {
      return root.id?.[0] === 'chat' ? root.id[1] : root.seat?.[0]
    }
    let parent = exec.agent?.session?.header?.parentSession
    const seen = new Set([sid])
    while (typeof parent === 'string' && parent !== '' && !seen.has(parent)) {
      seen.add(parent)
      const owner = rt.selfOf(parent)
      if (owner !== undefined) return owner
      const task = rt.own?.(rt.state?.tasks ?? {}, parent)
      if (task?.secretOpeningSession) {
        parent = task.secretOpeningSession
        continue
      }
      const live = ctx.get?.('agents')?.get?.(parent)?.session ?? ctx.sessions?.get?.(parent)
      const agent = live ? { session: live } : await rt.resolveAgent?.(parent).catch(() => undefined)
      parent = agent?.session?.header?.parentSession
    }
    return undefined
  }

  async function prepareNamedShell(exec, next) {
    if (!shellTool(exec.name) || typeof exec.arguments?.command !== 'string') return next()
    // The execute waterfall runs before DSH's final tool lookup. Use the same
    // lookup to avoid reading a key for a command its tool scope cannot run.
    const shellAdmitted = () => exec.definition !== undefined && ctx.tools?.get?.(exec.name, exec.agent) === exec.definition
    if (!shellAdmitted()) return next()
    const command = exec.arguments.command
    const nested = nestedCalls.getStore()
    const isNested = nested?.open && nested.agent === exec.agent && nested.callId === exec.callId && nested.command === command
    const names = new Set(containsVariable(command))
    if (isNested) {
      names.add(nested.name)
      nested.open = false
    }
    if (names.size === 0) return next()
    const botId = await resolveCallerBotId(exec)
    if (botId === undefined || rt.botOf(botId) === undefined) return next()
    const attachment = isNested ? nested.attachment : vaultAttachment
    const fence = callFence(exec, attachment)
    const grants = await humanSecretAdmission.grantsFor(sessionIdOf(exec))
    if (isNested && (!nested.grants.has(nested.name) || !grants.has(nested.name))) return toolFailure(askForName)
    for (const name of names) {
      if (!grants.has(name) || (hasRefSecret(name) && !isRefSecret(name, botId))) names.delete(name)
    }
    if (names.size === 0) return next()
    const needsVault = [...names].some(name => !isRefSecret(name, botId))
    if (needsVault && (attachment === undefined || !fence())) return toolFailure(namedRefusal(names.values().next().value, await vaultState()))
    if (!needsVault && (exec.signal?.aborted || stopped || !agentCurrent(exec) || !rt.sameTeam(rt.teamGeneration()) || !rt.teamCurrent())) {
      return toolFailure(vaultUnavailable)
    }
    if (!captureReady()) return toolFailure(vaultUnavailable)
    if (needsVault) await loadSecrets()
    const values = new Map()
    const entries = []
    const bindings = []
    const current = () => (needsVault ? fence() : (!exec.signal?.aborted && !stopped && agentCurrent(exec) && rt.teamCurrent()))
      && captureReady() && shellAdmitted()
      && (!isNested || nested.grants.has(nested.name))
      && [...names].every(name => grants.has(name) && (!hasRefSecret(name) || isRefSecret(name, botId))) && bindings.every(check => check())
    const deliver = value => entries.length > 0 ? redactDeep(value, redactor(entries, { wholeWords: false })) : value
    try {
      for (const name of names) {
        if (!current()) return toolFailure(namedRefusal(name, 'off'))
        const stored = personalRow(name)
        let value
        if (isRefSecret(name, botId)) {
          const refEntry = activeRefEntry(name)
          value = refEntry.value
          bindings.push(() => isRefSecret(name, botId) && activeRefEntry(name)?.value === value)
        } else if (stored !== undefined) {
          value = stored.value
          bindings.push(() => { refreshSecrets(); return personalRow(name)?.value === value })
        } else {
          const use = mappedUse(name, attachment, fence)
          if (use === undefined) return toolFailure(namedRefusal(name, missingOrManager(name)))
          bindings.push(use.alive)
          if (!current()) return toolFailure(namedRefusal(name, 'manager'))
          const signal = AbortSignal.any([exec.signal, attachment.signal, use.signal].filter(Boolean))
          const workdir = sessionFolder(exec.agent?.session)
          const audit = workdir === undefined ? {} : { commandDigest: commandDigestOf(exec.name, workdir, command) }
          try {
            await appendVaultAudit({ name, botId: rt.selfOf(sessionIdOf(exec)), ...audit }, 'attempted', 'ok', current)
          } catch { return toolFailure(vaultUnavailable) }
          const answer = await Promise.resolve().then(() => current() && !signal.aborted
            ? use.service.read(use.ref, { signal }) : undefined).catch(() => undefined)
          if (!current() || signal.aborted) return toolFailure(namedRefusal(name, 'manager'))
          if (answer?.ok !== true || typeof answer.value !== 'string' || answer.value.length < MIN_VALUE || answer.value.length > MAX_VALUE) {
            return toolFailure(namedRefusal(name, answer?.code === 'field' || answer?.code === 'revoked' ? 'missing' : 'manager'))
          }
          value = answer.value
        }
        values.set(envName(name), value)
        entries.push({ name, value })
        if (stored?.rowId !== undefined) {
          stored.lastUsedAt = Date.now()
          lastUses.set(name, { time: stored.lastUsedAt, rowId: stored.rowId })
          noteUsed()
        }
      }
      const frame = { exec, values, command, current, capture() {
        const mask = redactor(entries, { wholeWords: false })
        return { mask, lookahead: mask.lookahead }
      } }
      if (!current()) return toolFailure(vaultUnavailable)
      return await shellCalls.run(frame, async () => deliver(await next()))
    } catch (error) {
      throw deliver(error)
    } finally {
      values.clear()
      entries.length = 0
      bindings.length = 0
    }
  }

  function resolveEnv(exec) {
    const frame = shellCalls.getStore()
    if (frame?.exec !== exec) return {}
    if (frame.collected || !frame.current()) throw refusal(vaultUnavailable)
    frame.collected = true
    return Object.fromEntries(frame.values)
  }

  // Tool results lose the values before the registry renders and saves them. Every
  // field is redacted — a wrapper further out in the pipeline still sees a whole
  // result (its `content`, `meta`, and `additionalContexts` too), and the registry
  // re-renders a changed success result from its redacted value.
  ctx.on('tools/execute', async function redactToolResult(exec, next) {
    const token = {}
    inFlight.add(token)
    const sanitize = result => {
      const mask = redactorForOutput(token)
      return mask === undefined ? result : redactDeep(result, mask)
    }
    try {
      return sanitize(await next())
    } catch (error) {
      throw sanitize(error)
    } finally {
      inFlight.delete(token)
      for (const [value, { tokens }] of retired) {
        tokens.delete(token)
        if (tokens.size === 0) retired.delete(value)
      }
    }
  })

  // Earlier execute listeners keep their normal policy and folder checks before prefetch.
  ctx.on('tools/execute', prepareNamedShell)

  // Anything that still carries a value (the user pasted it, an earlier part kept it)
  // is replaced before the request leaves. `next` cannot take new options, so the
  // request starts over; it then carries no value and passes through here.
  // A value that is part of its own label would be replaced again on every pass, so a
  // request this listener rewrote passes straight through.
  // The agent loop mark belongs to the request object, so carry it to the copy
  // to keep agent routes accepting the redacted request.
  const redactModelFields = ({ messages, system }) => {
    const mask = redactorForOutput()
    return mask === undefined ? { messages, system }
      : { messages: redactDeep(messages, mask), system: redactDeep(system, mask) }
  }
  const rewritten = new WeakSet()
  ctx.on('llm/stream', function redactModelRequest(options, next) {
    if (rt.isCacheAffinityRewritten?.(options) || rewritten.has(options.messages)) return next()
    const { messages, system } = redactModelFields(options)
    if (messages === options.messages && system === options.system) return next()
    const fresh = [...(messages ?? [])]
    rewritten.add(fresh)
    rt.carryUsageTag(options.messages, fresh)
    const request = carryPrefixReusableCompaction(options, { ...options, messages: fresh, ...(system !== undefined ? { system } : {}) })
    if (isAgentLoopRequest(options)) markAgentLoopRequest(freezeLoopRequest(request))
    return ctx.llm.stream(request)
  })

  // Keys must be declared up front, so the contribution is registered again whenever
  // the set of names (or a purpose, which describes the key) changes.
  function attachShellEnv(sub) {
    let unregister = null
    let declared = ''
    refreshEnv = () => {
      const names = [...new Set([
        ...[...secrets.keys()].filter(name => !held(secrets.get(name))),
        ...sources.keys(),
        ...[...refSecrets.keys()].filter(name => hasRefSecret(name)),
      ])].sort()
      const key = names.join('\n')
      if (key === declared) return
      unregister?.()
      unregister = null
      declared = key
      if (names.length === 0) return
      try {
        unregister = sub.shellEnv.register({
          name: 'ds-bot-secrets',
          variables: Object.fromEntries(names.map(name => [envName(name), { description: 'Secret' }])),
          resolve: resolveEnv,
        })
      } catch (error) {
        declared = ''
        rt.warn('ds-bot: secrets not offered to the shell: %s', error?.message ?? error)
      }
    }
    refreshEnv()
    sub.effect(() => () => {
      unregister?.()
      unregister = null
      declared = ''
      refreshEnv = () => {}
    }, 'ds-bot: secrets shell env')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['shellEnv'], sub => attachShellEnv(sub))
  } else if (ctx.get?.('shellEnv') !== undefined) {
    attachShellEnv({ shellEnv: ctx.get('shellEnv'), effect: (execute, label) => ctx.effect(execute, label) })
  }

  const forgetCapabilitySecrets = (capName, { keep } = {}) => {
    if (typeof capName !== 'string' || capName === '') return
    const keepSet = keep instanceof Set ? keep : new Set(Array.isArray(keep) ? keep : [])
    let refChanged = false
    for (const [name, entry] of [...refSecrets.entries()]) {
      if (entry.capName === capName && !keepSet.has(name)) {
        refSecrets.delete(name)
        secretRefs.deleteAdmittedSecret(name)
        refChanged = true
      }
    }
    if (refChanged) refreshEnv()
    const memNames = vaultAdmittedByCap.get(capName)
    const persistedNames = Array.isArray(state.capabilitySecrets?.[capName]) ? state.capabilitySecrets[capName] : []
    const allVaultNames = new Set([...(memNames ?? []), ...persistedNames])
    const toRemove = new Set([...allVaultNames].filter(name => !keepSet.has(name)))
    const remaining = [...allVaultNames].filter(name => keepSet.has(name))
    if (remaining.length > 0) {
      vaultAdmittedByCap.set(capName, new Set(remaining))
      state.capabilitySecrets ??= {}
      state.capabilitySecrets[capName] = remaining
    } else {
      vaultAdmittedByCap.delete(capName)
      if (state.capabilitySecrets) delete state.capabilitySecrets[capName]
    }
    if (toRemove.size > 0 && vaultAttachment !== undefined) {
      void mutate(async () => {
        await loadSecrets()
        const base = storeState
        if (base?.valid) await removeRows(base, toRemove).catch(() => {})
      }).catch(() => {})
    }
  }

  ctx.effect(() => {
    secretRefs.restoreSecretFiles()
    for (const entry of secretRefs.restoreAdmittedSecrets()) {
      refSecrets.set(entry.name, entry)
    }
    refreshEnv()
    secretRefs.startSweeper()
    void loadSecrets()
    queueMicrotask(queueStoreMaintenance)
    return () => {
      stopped = true
      secretRefs.dispose()
      retireVault(vaultAttachment)
      storage.clear()
      lastUses.clear()
      if (usedTimer !== null) clearTimeout(usedTimer)
    }
  }, 'ds-bot: load secrets')

  Object.assign(rt, {
    secretsView,
    secretStoreView,
    secretSourcesView,
    secretSourcesPresent: () => sourcesPresent,
    vaultAttachment: () => vaultAttachment,
    inVaultLifetime,
    requireVault,
    secretStored: name => { refreshSecrets(); return hasStored(name) && !held(secrets.get(name)) },
    secretValue: name => { refreshSecrets(); return unavailable(name) || held(secrets.get(name)) ? undefined : secrets.get(name)?.value },
    refSecretValue: (name, { botId, ui } = {}) => {
      const entry = activeRefEntry(name)
      if (entry === undefined) return undefined
      if (ui) return entry.scope === 'all' ? entry.value : undefined
      return typeof botId === 'string' && botId !== '' && (entry.scope === 'all' || (Array.isArray(entry.scope) && entry.scope.includes(botId)))
        ? entry.value
        : undefined
    },
    secretRefs,
    peekSecretRef: (ref, opts) => secretRefs.peekRef(ref, opts),
    consumeSecretRef: (ref, opts) => secretRefs.consumeRef(ref, opts),
    consumeSecretRefs: (text, opts) => secretRefs.consumeRefs(text, opts),
    admitCapabilitySecretRef,
    rollbackAdmittedSecrets,
    isRefSecret,
    hasRefSecret,
    hasPublicRefSecret,
    forgetCapabilitySecrets,
    groupSecretSession,
    actionableGroupSecretSession,
    humanSecretAdmission,
    canUseSecret: async (name, botId, sessionId) => rt.botOf(botId) !== undefined
      && (!hasRefSecret(name) || isRefSecret(name, botId))
      && (await humanSecretAdmission.grantsFor(sessionId)).has(name) && capabilitySecretAvailable(name),
    capabilitySecretAvailable,
    bindSessionSecrets,
    secretHeldReason,
    secretSourceReason: sourceReason,
    secretEndpoint,
    settingsSecretEndpoint,
    vaultEndpoint,
    vaultTokenAction,
    auditVaultToken,
    secretSourcesService: () => secretSources,
    deleteSecretIfUnchanged,
    forgetBotSecrets,
    loadSecrets,
    secretStorePublishing: () => storage.publishing(),
    queueSecretStoreMaintenance: () => queueMicrotask(queueStoreMaintenance),
    redactSecrets: text => redact(text),
    connectorDiagnosticRedactor: redactorForOutput,
    redactModelFields,
    redactSecretsAnywhere: text => redactAnywhere(text),
  })
}
