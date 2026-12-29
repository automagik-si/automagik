// Connectors: outside services every Bot can use. One engine mounts each
// connected service's MCP server on the plugin context through the local
// gateway (gateway.js), so every Bot gets mcp__<id>__* tools while credentials
// stay Omni secrets that never reach the mcp-client config. OAuth sign-in is
// in oauth.js, the service list in catalog.js (upstream's) and official.js
// (Automagik's own connectors), mail in mail/.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CATALOG, CONNECTOR_SECRET_REF, entryOf, customId, tokenSecretOf, refreshSecretOf, clientSecretOf, keySecretOf, envSecretOf } from './catalog.js'
import { OFFICIAL_CONNECTORS, OFFICIAL_CONNECTOR_IDS } from './official.js'
import { CREDENTIAL_UNAVAILABLE } from './credential-key.js'
import { credentialParts } from './credential-fields.js'
import { checkedArguments, hasFieldControls, INVALID_COMMAND, MISSING_COMMAND, normalizeStoredCommand, resolveCommandSpec } from './command-parse.js'
import * as oauth from './oauth.js'
import { createGateway, CUSTOM_AUTH_FAILED, INVALID_HEADERS, parseConnectorUrl, reservedConnectorHeader, validConnectorHeader } from './gateway.js'
import { readLocalGitHub, readLocalLogin } from './github-local.js'
import { withGitHubApp } from './github-app.js'
import { sendCallbackPage } from './callback-page.js'
import { install as installMail } from './mail/index.js'
import { CONNECTOR_IDS } from '../capabilities.js'
import { output } from '../tools.js'
import { refusal } from '../refusal.js'

export const GITHUB = 'github'
export const GITHUB_SECRET = 'GITHUB_TOKEN'
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const CHECK_TIMEOUT_MS = 15_000
const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const MAX_REQUESTS = 20
const INVALID_ENV = 'Enter valid environment variable names and values.'
const INVALID_BEARER = 'Enter a valid bearer token.'
const ADDRESS_POLICY = 'Connector addresses must use https:// or loopback http://, without user information'
const CUSTOM_AUTH_ERROR = { state: 'error', error: CUSTOM_AUTH_FAILED }
const forbiddenField = name => name === '__proto__' || name === 'prototype' || name === 'constructor'

function ownField(record, name, message) {
  const descriptor = Object.getOwnPropertyDescriptor(record, name)
  if (descriptor !== undefined && !Object.hasOwn(descriptor, 'value')) throw refusal(message)
  return descriptor
}

function customFields(field, kind) {
  const headers = kind === 'headers'
  const message = headers ? INVALID_HEADERS : INVALID_ENV
  const record = field === undefined ? {} : field.value
  if (record === null || typeof record !== 'object' || Array.isArray(record)) throw refusal(message)
  const proto = Object.getPrototypeOf(record)
  if (proto !== Object.prototype && proto !== null) throw refusal(message)
  const fields = Object.create(null)
  const names = new Set()
  for (const name of Reflect.ownKeys(record)) {
    if (typeof name !== 'string' || forbiddenField(name)) throw refusal(message)
    const { value } = ownField(record, name, message)
    if (typeof value !== 'string' || hasFieldControls(name) || hasFieldControls(value)) throw refusal(message)
    if (headers) {
      const lower = name.toLowerCase()
      if (!validConnectorHeader(name, value)) throw refusal(message)
      if (reservedConnectorHeader(name)) throw refusal('This header cannot be set for a connector.')
      if (names.has(lower)) throw refusal('Use each header name only once.')
      names.add(lower)
    } else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw refusal(message)
    }
    fields[name] = value
  }
  return fields
}

function addBearerHeader(headers, field) {
  if (field === undefined) return
  if (typeof field.value !== 'string' || hasFieldControls(field.value)) throw refusal(INVALID_BEARER)
  const token = field.value.trim()
  if (token === '') return
  const value = token.replace(/^Bearer[ \t]+/i, '')
  const authorization = `Bearer ${value}`
  if (/^Bearer$/i.test(value) || /\s/.test(value) || !validConnectorHeader('Authorization', authorization)) throw refusal(INVALID_BEARER)
  if (Object.keys(headers).some(name => /^authorization$/i.test(name))) {
    throw refusal('Use either the bearer token field or an Authorization header.')
  }
  headers.Authorization = authorization
}

// How often a view may re-read gh's hosts.yml for the login it offers (a file read, no gh run).
const LOCAL_PROBE_MS = 10_000
// Said instead of a dead end when this build carries no GitHub sign-in app.
export const GITHUB_NO_SIGN_IN_PAGE = 'GitHub sign-in in the browser is not available in this build. Use the GitHub account on this machine or paste a token.'
export const GITHUB_LOCAL_GONE = 'GitHub is no longer signed in on this machine. Sign in another way.'
export const GITHUB_LOCAL_CHANGED = 'The GitHub account on this machine has changed. Check it and try again.'

// Asks GitHub who the token belongs to. Any token GitHub accepts passes.
export async function signIn(token, { api = 'https://api.github.com', fetch: request = fetch } = {}) {
  let response
  try {
    response = await request(`${api.replace(/\/$/, '')}/user`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'automagik-bots', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'error', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    })
  } catch {
    throw refusal('Could not reach GitHub')
  }
  if (response.status === 401) throw refusal('GitHub did not accept this token')
  if (!response.ok) throw refusal(`GitHub answered ${response.status}`)
  const user = await response.json().catch(() => ({}))
  if (typeof user?.login !== 'string') throw refusal('GitHub did not say who this token belongs to')
  return { login: user.login }
}

// Automagik's own connectors are served beside upstream's catalog.js without editing it.
// Their rows say `official: true`, which Settings > Apps shows them by.
const OFFICIAL_ENTRIES = new Map(OFFICIAL_CONNECTORS.map(entry => [entry.id, Object.freeze({ ...entry, official: true })]))

// A custom connector id never takes an official connector's id, connected or not.
const freeCustomId = (name, taken) => customId(name, new Set([...taken, ...OFFICIAL_CONNECTOR_IDS]))

export function install(rt) {
  const { ctx, state } = rt
  for (const entry of CATALOG) CONNECTOR_IDS.add(entry.id)
  for (const id of OFFICIAL_CONNECTOR_IDS) CONNECTOR_IDS.add(id)
  const options = rt.config.github === false ? null : { api: 'https://api.github.com', ...rt.config.github }
  const insecure = (url) => !/^https:\/\//i.test(String(url))
  let stopped = false
  let queue = Promise.resolve()
  const mounts = new Map()
  const statuses = new Map()
  const pendings = new Map()
  const refreshes = new Map()
  const gateways = { gw: null }
  // The login gh is signed in to on this machine (never its token): { login, at, probing }.
  const local = { login: null, at: 0, probing: null }

  const customEntry = (id, custom) => {
    const stdio = custom.command === undefined ? undefined : normalizeStoredCommand(custom)
    return { id, name: custom.name, category: 'custom', about: parseConnectorUrl(custom.url)?.origin ?? stdio?.about ?? '', auth: { kind: 'custom' }, custom, stdio }
  }
  // A custom connector saved under an official id before that id was official keeps its row.
  const officialEntry = id => state.connectors?.[id]?.custom === undefined ? OFFICIAL_ENTRIES.get(id) : undefined
  const entries = () => {
    const list = CATALOG.filter(entry => entry.id !== 'github' || options !== null).map(entry => withGitHubApp(entry))
    for (const id of OFFICIAL_ENTRIES.keys()) {
      const entry = officialEntry(id)
      if (entry !== undefined) list.push(entry)
    }
    for (const [id, saved] of Object.entries(state.connectors ?? {})) {
      if (saved?.custom) list.push(customEntry(id, saved.custom))
    }
    return list
  }
  const entryFor = (id) => {
    const catalog = withGitHubApp(entryOf(id) ?? officialEntry(id))
    // rt.config.github keeps its url/api overrides from the old single connector.
    if (catalog !== undefined && id === 'github' && options?.url !== undefined) {
      return { ...catalog, remote: { url: options.url } }
    }
    if (catalog !== undefined) return catalog
    const custom = state.connectors?.[id]?.custom
    if (custom !== undefined) return customEntry(id, custom)
    return undefined
  }
  const known = (id) => {
    const entry = entryFor(String(id ?? ''))
    if (entry === undefined || entry.id === 'github' && options === null) throw refusal('No such connector')
    return entry
  }
  const reason = (error, mask = rt.connectorDiagnosticRedactor()) => {
    const text = [error, error?.cause].filter(Boolean).map(part => String(part?.message ?? part)).join(': ') || 'error'
    const safe = gateways.gw ? text.replaceAll(gateways.gw.nonce, '[redacted]') : text
    return (mask?.(safe) ?? safe).slice(0, 300)
  }
  const checkCredentials = (entry) => {
    if (rt.connectorCredentialsUnavailable(entry?.custom)) throw refusal(CREDENTIAL_UNAVAILABLE)
  }
  const needsVault = (entry) => entry.custom === undefined ? entry.auth.kind !== 'none'
    : ['headers', 'env'].some(kind => Object.entries(entry.custom[kind] ?? {}).some(([name, value]) =>
      [...String(value).matchAll(CONNECTOR_SECRET_REF)].length > 0 || credentialParts(kind, name, value).some(part => part.forms !== undefined)))

  // --- credentials ------------------------------------------------------

  const credentialOf = (id) => {
    const entry = entryFor(id)
    if (entry === undefined) return undefined
    if (entry.auth.kind === 'none' || entry.auth.kind === 'custom') return {}
    if (entry.auth.kind === 'oauth') {
      const token = rt.secretValue(tokenSecretOf(id))
      return token === undefined ? undefined : { Authorization: `Bearer ${token}` }
    }
    if (entry.auth.kind === 'key') {
      const key = rt.secretValue(keySecretOf(id))
      return key === undefined ? undefined : { key }
    }
    return {}
  }
  const hasCredential = (id) => {
    const entry = entryFor(id)
    if (entry === undefined) return false
    if (entry.custom !== undefined) {
      if (rt.connectorCredentialsUnavailable(entry.custom)) return false
      for (const fields of [entry.custom.headers, entry.custom.env]) {
        for (const value of Object.values(fields ?? {})) {
          for (const [, name] of String(value).matchAll(CONNECTOR_SECRET_REF)) {
            if (rt.secretValue(name) === undefined) return false
          }
        }
      }
      return true
    }
    if (entry.auth.kind === 'none') return state.connectors?.[id] !== undefined
    return credentialOf(id) !== undefined
  }

  // What the gateway sends upstream for a connector.
  const upstreamOf = (id) => {
    const entry = entryFor(id)
    if (entry === undefined) return undefined
    checkCredentials(entry)
    if (!hasCredential(id)) return undefined
    let url = entry.custom?.url ?? entry.remote?.url
    if (url === undefined) return undefined
    const headers = { __proto__: null, ...entry.headers }
    const cred = credentialOf(id)
    if (entry.auth.kind === 'oauth' && cred !== undefined) Object.assign(headers, cred)
    if (entry.auth.kind === 'key' && cred !== undefined) {
      if (entry.auth.header) headers[entry.auth.header] = `${entry.auth.prefix ?? ''}${cred.key}`
      else if (entry.auth.query) {
        const parsed = new URL(url)
        parsed.searchParams.set(entry.auth.query, cred.key)
        url = String(parsed)
      }
    }
    if (entry.custom !== undefined) {
      for (const [name, raw] of Object.entries(entry.custom.headers ?? {})) {
        headers[name] = resolveRefs(raw)
      }
    }
    return { url, headers, ...(entry.custom?.url !== undefined ? { custom: true } : {}) }
  }

  const gateway = async () => {
    gateways.gw ??= createGateway({
      credential: upstreamOf,
      readOnly: id => state.connectors?.[id]?.readOnly === true,
      onUnauthorized: id => refreshConnector(id),
      log: (...args) => rt.warn(...args),
      redactor: rt.connectorDiagnosticRedactor,
    })
    await gateways.gw.listen()
    return gateways.gw
  }

  const resolveRefs = (value) => String(value).replace(CONNECTOR_SECRET_REF, (_match, name) => {
    const unavailable = rt.secretSourceReason(name)
    if (unavailable !== undefined) throw refusal(unavailable)
    const secret = rt.secretValue(name)
    if (secret === undefined) throw refusal(CREDENTIAL_UNAVAILABLE)
    return secret
  })

  async function configFor(entry) {
    const { id, stdio } = entry
    checkCredentials(entry)
    if (stdio !== undefined) {
      const { command } = stdio
      if (typeof command !== 'string' || command.trim() === '' || hasFieldControls(command)) throw refusal(INVALID_COMMAND)
      const args = checkedArguments(stdio.args)
      const env = {}
      for (const [key, raw] of Object.entries(entry.custom.env ?? {})) env[key] = resolveRefs(raw)
      return { transport: 'stdio', command, args, env }
    }
    const gw = await gateway()
    return { transport: 'streamable-http', url: gw.urlFor(id), headers: gw.headers() }
  }

  const unmount = async (id) => {
    const mount = mounts.get(id)
    mounts.delete(id)
    try { await mount?.dispose?.() } catch {}
  }

  // Only a live registration can settle a request. Never forward server diagnostics
  // from the shared fleet, or let a reconnect clear a gateway sign-in failure.
  function connectionChanged(id, status) {
    const mount = mounts.get(id)
    if (!mount || stopped || pendings.has(id) || statuses.get(id) === CUSTOM_AUTH_ERROR
      || statuses.get(id)?.state === 'needs-sign-in') return
    if (status.state === 'connected') {
      mount.tools = status.toolCount
      statuses.delete(id)
      return settleRequests(id).catch(error => rt.warn('omni-ui: connector %s settle failed: %s', id, reason(error)))
    }
    statuses.set(id, ['connecting', 'reconnecting'].includes(status.state)
      ? { state: 'connecting' } : { state: 'error', error: 'The MCP server could not connect.' })
  }
  ctx.on('mcp-manager/status', (id, status) => {
    if (mounts.get(id)?.manager) return connectionChanged(id, status)
  })

  async function mountOne(entry, retry) {
    const { id, stdio } = entry
    let fp
    const mask = rt.connectorDiagnosticRedactor()
    const attachment = needsVault(entry) ? rt.vaultAttachment() : undefined
    const stale = () => stopped || attachment?.signal.aborted || !hasCredential(id)
    try {
      if (stale()) return
      const config = await configFor(entry)
      // Don't retain resolved stdio secrets in the reconciliation key.
      fp = createHash('sha256').update(JSON.stringify(config)).digest('hex')
      const current = mounts.get(id)
      if (current?.fp === fp) {
        if (!retry) return
        if (current.manager) {
          statuses.set(id, { state: 'connecting' })
          await current.manager.restart(id)
          return
        }
      }
      await unmount(id)
      if (stale()) return
      statuses.set(id, { state: 'connecting' })
      // The manager expands DSH credential templates. Only give it our loopback
      // endpoint and nonce. A Bot command needs literal argv and a private env.
      const manager = !stdio && ctx.get?.('mcpManager')
      if (manager) {
        const dispose = manager.register(id, config)
        mounts.set(id, { fp, manager, dispose })
        return
      }
      const input = { ...config, serverName: id, failOnStartupError: true }
      const host = ctx.get?.('mcpClientHost')
      let instance
      if (host) {
        instance = host.mount(host.validate({ ...input, expandTemplates: false }, ['connectors', id]))
      } else {
        // Minimal profiles without the fleet can still supply the client directly.
        const loader = ctx.get?.('loader')
        if (!loader?.import) throw refusal('This DSH cannot load connectors')
        const mod = await loader.import(MCP_CLIENT)
        if (stale()) return
        const fiber = ctx.plugin(loader.unwrapExports?.(mod) ?? mod.default ?? mod, input)
        instance = { ready: fiber.await(), dispose: () => fiber.dispose() }
      }
      const mount = { fp, dispose: () => instance.dispose() }
      mounts.set(id, mount)
      await instance.ready
      if (!stale() && mounts.get(id) === mount) await connectionChanged(id, { state: 'connected' })
    } catch (error) {
      if (stopped || attachment?.signal.aborted) return
      await unmount(id)
      if (fp !== undefined) mounts.set(id, { fp })
      if (statuses.get(id) !== CUSTOM_AUTH_ERROR) {
        statuses.set(id, { state: 'error', error: stdio?.ambiguous ? INVALID_COMMAND : reason(error, mask) })
      }
      rt.warn('omni-ui: connector %s failed: %s', id, statuses.get(id).error)
    }
  }

  const sync = retry => {
    queue = queue.then(async () => {
      for (const id of mounts.keys()) if (!hasCredential(id)) await unmount(id)
      for (const entry of entries()) {
        if (entry.id !== 'mail' && hasCredential(entry.id)) await mountOne(entry, retry === entry.id)
      }
    }).catch(error => rt.warn('omni-ui: connectors: %s', reason(error)))
    return queue
  }

  // --- secrets ----------------------------------------------------------

  const connectorWritable = () => rt.sidecarWritable?.({ predecessor: true }) !== false
  const requireConnectorWrite = () => {
    if (!connectorWritable()) throw refusal('Connectors can be changed after the update commits.')
  }
  const keptSecret = async (name) => { await rt.loadSecrets(); return rt.secretValue(name) !== undefined }
  const storeSecret = async (name, value, purpose, beforeWrite) => {
    const attachment = rt.requireVault()
    const kept = await keptSecret(name)
    rt.requireVault(attachment)
    beforeWrite?.()
    await rt.secretEndpoint('secret-set', { name, value, purpose, ...(kept ? {} : { scope: [] }) })
  }
  const writeSecret = (name, value, purpose, { answered = false } = {}) =>
    storeSecret(name, value, purpose, answered ? undefined : requireConnectorWrite)
  const dropSecrets = async (id) => {
    await rt.loadSecrets()
    for (const name of [tokenSecretOf(id), refreshSecretOf(id), clientSecretOf(id), keySecretOf(id)]) {
      requireConnectorWrite()
      if (id !== 'github' || name === GITHUB_SECRET || name !== tokenSecretOf(id)) {
        if (rt.secretStored(name)) await rt.secretEndpoint('secret-delete', { name }).catch(() => {})
      }
    }
  }
  const saveState = async (id, patch) => {
    requireConnectorWrite()
    const change = team => {
      team.connectors = { ...(team.connectors ?? {}), [id]: { ...team.connectors?.[id], ...patch } }
    }
    await rt.saveCopy(change, { beforeCommit: requireConnectorWrite, afterWrite: () => change(state) })
  }

  // --- OAuth sign-in ----------------------------------------------------

  const finishTokens = async (id, entry, tokens) => {
    await writeSecret(tokenSecretOf(id), tokens.access_token, `${entry.name} connector`)
    if (typeof tokens.refresh_token === 'string' && tokens.refresh_token !== '') {
      await writeSecret(refreshSecretOf(id), tokens.refresh_token, `${entry.name} connector`).catch(() => {})
    }
    const account = await readAccount(id, entry, tokens.access_token).catch(() => undefined)
    await saveState(id, { account, connectedAt: Date.now(), tokenExpiresAt: Number.isFinite(tokens.expires_in) ? Date.now() + tokens.expires_in * 1000 : undefined })
  }

  async function readAccount(id, entry, token) {
    if (entry.whoami === undefined) return undefined
    if (id === 'github') return (await signIn(token, { api: options.api })).login
    const response = await fetch(entry.whoami.url, { redirect: 'error', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
    if (!response.ok) return undefined
    const body = await response.json().catch(() => ({}))
    return typeof body?.[entry.whoami.field] === 'string' ? body[entry.whoami.field] : undefined
  }

  function endPending(id, status) {
    const pending = pendings.get(id)
    pendings.delete(id)
    if (pending?.timer !== undefined) clearTimeout(pending.timer)
    pending?.listener?.close()
    if (status !== undefined) statuses.set(id, status)
    else statuses.delete(id)
  }

  // The loopback server for the browser flow: fixed port first, else a random one.
  async function loopback(ready) {
    const listener = createServer((req, res) => {
      req.on('error', () => res.destroy())
      res.on('error', () => req.destroy())
      let url
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1') } catch { res.writeHead(400); res.end(); return }
      if (url.pathname !== '/callback') { res.writeHead(404); res.end(); return }
      sendCallbackPage(res, { kind: 'success', title: 'Signed in', message: 'Signed in — you can close this tab and go back to Omni.' })
      void ready({ code: url.searchParams.get('code'), state: url.searchParams.get('state'), iss: url.searchParams.get('iss'), error: url.searchParams.get('error'), errorDescription: url.searchParams.get('error_description') }).catch(error => rt.warn('omni-ui: connector sign-in callback failed: %s', reason(error)))
    })
    listener.on('error', error => {
      if (listener.listening) rt.warn('omni-ui: connector sign-in listener failed: %s', error?.code ?? 'error')
    })
    const listen = port => new Promise((resolve, reject) => {
      const onError = error => { listener.off('listening', onOk); reject(error) }
      const onOk = () => { listener.off('error', onError); resolve() }
      listener.once('error', onError)
      listener.once('listening', onOk)
      listener.listen(port, '127.0.0.1')
    })
    try {
      await listen(oauth.FIXED_CALLBACK_PORT)
      return { listener, fixed: true, redirectUri: `http://127.0.0.1:${oauth.FIXED_CALLBACK_PORT}/callback` }
    } catch {
      await listen(0)
      const port = listener.address().port
      return { listener, fixed: false, redirectUri: `http://127.0.0.1:${port}/callback` }
    }
  }

  async function startBrowserFlow(id, entry, pending) {
    const current = () => pendings.get(id) === pending
    const { listener, fixed, redirectUri } = await loopback(async result => {
      if (current()) await completeBrowser(id, result)
    })
    if (!current()) {
      listener.close()
      return
    }
    // Registration and persistence can stall before a browser URL exists.
    pending.listener = listener
    pending.timer = setTimeout(() => {
      if (current()) expire(id)
    }, SIGN_IN_TIMEOUT_MS)
    const saved = state.connectors?.[id]
    const persist = async (client) => {
      if (!current()) return
      const { clientSecret, ...rest } = client
      if (clientSecret !== undefined) await writeSecret(clientSecretOf(id), clientSecret, `${entry.name} connector`)
      await saveState(id, { client: rest })
    }
    const resolved = await oauth.resolveClient(entry, pending.discovery, redirectUri, fixed, saved?.client ? { ...saved.client, clientSecret: rt.secretValue(clientSecretOf(id)) } : undefined, { persist })
    if (!current()) return
    if (resolved === null) {
      // Manual client setup reuses discovery but needs a fresh callback server.
      endPending(id, {
        state: 'needs-client', error: 'NOT SET UP: configure an Automagik sign-in app',
      })
      pendings.set(id, { discovery: pending.discovery })
      return
    }
    // Refresh needs to know which client signed in; DCR already persisted its result.
    if (resolved.via !== 'dcr') await saveState(id, { client: { via: resolved.via, clientId: resolved.clientInformation.client_id, ...oauth.clientTrustScope(pending.discovery) } })
    const stateParam = randomBytes(16).toString('base64url')
    const { url, codeVerifier } = await oauth.beginBrowser(pending.discovery, resolved.clientInformation, redirectUri, { state: stateParam })
    if (!current()) return
    Object.assign(pending, {
      kind: 'browser', redirectUri, codeVerifier, expectedState: stateParam,
      clientInformation: resolved.clientInformation,
      row: { kind: 'browser', url },
    })
    statuses.set(id, { state: 'connecting' })
  }

  function expire(id) {
    endPending(id, { state: 'off', error: 'Sign-in timed out' })
  }

  async function completeBrowser(id, result) {
    const pending = pendings.get(id)
    if (pending === undefined || pending.kind !== 'browser') return
    try {
      if (result.error !== null && result.error !== undefined) throw new Error(result.errorDescription ?? result.error)
      if (result.state !== pending.expectedState) throw refusal('The sign-in answer did not match this attempt (state mismatch). Try again.')
      const entry = entryFor(id)
      const tokens = await oauth.exchange(pending.discovery, pending.clientInformation, { code: result.code, codeVerifier: pending.codeVerifier, redirectUri: pending.redirectUri, iss: result.iss ?? undefined })
      endPending(id)
      await finishTokens(id, entry, tokens)
      await sync(id)
    } catch (error) {
      endPending(id, { state: 'error', error: reason(error) })
    }
  }

  async function startDeviceFlow(id, entry, pending) {
    const clientId = entry.auth.client.id
    const device = await oauth.deviceBegin(clientId, (entry.auth.scopes ?? []).join(' '), { endpoints: rt.config.github?.endpoints })
    const poll = async () => {
      const current = pendings.get(id)
      if (current === undefined || current.kind !== 'device' || stopped) return
      if (Date.now() >= current.device.expiresAt) { expire(id); return }
      try {
        const step = await oauth.devicePoll(clientId, current.device, { endpoints: rt.config.github?.endpoints })
        if (step.state === 'done') {
          endPending(id)
          await writeSecret(GITHUB_SECRET, step.token, 'GitHub connector')
          const account = await readAccount(id, entry, step.token).catch(() => undefined)
          await saveState(id, { account, connectedAt: Date.now() })
          await sync(id)
          return
        }
        if (step.state === 'error') {
          endPending(id, { state: 'error', error: reason(step.error) })
          return
        }
        if (step.state === 'slow_down') current.interval += 5
      } catch (error) {
        endPending(id, { state: 'error', error: reason(error) })
        return
      }
      current.timer = setTimeout(() => void poll(), current.interval * 1000)
    }
    pendings.set(id, {
      ...pending, kind: 'device', device, interval: device.interval,
      row: { kind: 'device', userCode: device.userCode, verificationUri: device.verificationUri, expiresAt: device.expiresAt },
      timer: setTimeout(() => void poll(), device.interval * 1000),
    })
  }

  async function beginSignIn(id, discovery) {
    const entry = known(id)
    if (entry.auth.kind !== 'oauth') throw refusal('This connector does not sign in')
    if (entry.auth.client?.deviceFlow && !entry.auth.client.id) throw refusal(GITHUB_NO_SIGN_IN_PAGE)
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    await rt.loadSecrets()
    if (stopped) return
    if (pendings.has(id)) endPending(id)
    statuses.set(id, { state: 'connecting' })
    const pending = { discovery }
    pendings.set(id, pending)
    try {
      // GitHub's own flow: device code through github.com, no discovery.
      if (entry.auth.client?.deviceFlow === true) {
        await startDeviceFlow(id, entry, {})
        return
      }
      if (!discovery) {
        const remote = entry.remote?.url
        if (remote === undefined) throw refusal('This connector has no server address')
        if (insecure(remote)) throw refusal('Connector addresses must start with https://')
        discovery = await oauth.discover(remote)
        if (pendings.get(id) !== pending) return
        if (discovery.metadata === undefined) {
          throw refusal('This service does not publish OAuth sign-in metadata')
        }
        pending.discovery = discovery
        const { authorizationServerUrl, resource, scope } = discovery
        await saveState(id, {
          oauth: { authorizationServerUrl, resource, scope, ...oauth.clientTrustScope(discovery) },
        })
      }
      if (pendings.get(id) === pending) await startBrowserFlow(id, entry, pending)
    } catch (error) {
      if (pendings.get(id) === pending) endPending(id, { state: 'error', error: reason(error) })
    }
  }

  // One refresh per connector at a time; read-only windows never write.
  function refreshConnector(id) {
    if (entryFor(id)?.custom?.url !== undefined) {
      statuses.set(id, CUSTOM_AUTH_ERROR)
      return false
    }
    if (refreshes.has(id)) return refreshes.get(id)
    const job = (async () => {
      const saved = state.connectors?.[id]
      const readOnly = rt.readOnly()
      if (readOnly !== undefined || !connectorWritable()) {
        await rt.loadSecrets()
        return false
      }
      const refresh = rt.secretValue(refreshSecretOf(id))
      let path = saved?.client?.via ?? 'inferred'
      if (refresh === undefined || saved?.oauth === undefined) {
        statuses.set(id, { state: 'needs-sign-in' })
        rt.warn('omni-ui: connector %s token refresh failed (client: %s; missing refresh token or OAuth metadata)', id, path)
        return false
      }
      try {
        const discovery = await oauth.rediscover(saved.oauth)
        // Refresh with the client that signed in: catalog → the current catalog id,
        // CIMD → the published document id, DCR/manual → the stored id (+ secret).
        // Rows signed in before clients were persisted have no `client`: fall back to
        // CIMD when the AS supports it, otherwise ask the user to sign in again.
        const via = saved.client?.via
        const clientId = via === 'catalog' ? entryFor(id)?.auth?.client?.id
          : via === 'cimd' ? oauth.CIMD_CLIENT_ID
          : saved.client?.clientId ?? (discovery.metadata?.client_id_metadata_document_supported === true ? oauth.CIMD_CLIENT_ID : undefined)
        const clientVia = via ?? (saved.client?.clientId ? 'manual' : 'cimd')
        if (via === undefined && clientId !== undefined) path = `inferred/${clientVia}`
        if (!clientId) {
          statuses.set(id, { state: 'needs-sign-in' })
          rt.warn('omni-ui: connector %s token refresh failed (client: %s; no OAuth client)', id, path)
          return false
        }
        const secret = clientVia === 'cimd' ? undefined : rt.secretValue(clientSecretOf(id))
        const client = { client_id: clientId, ...(secret !== undefined ? { client_secret: secret } : {}) }
        if (rt.readOnly() !== undefined || !connectorWritable()) return false
        const tokens = await oauth.refreshTokens(discovery, client, refresh, { scope: saved.oauth.scope, expectedTokenEndpointOrigin: discovery.tokenEndpointOrigin })
        const purpose = `${entryFor(id)?.name ?? id} connector`
        // The provider may have retired the old refresh token. Store its replacement
        // before the access token, even if a hold started after dispatch.
        if (typeof tokens.refresh_token === 'string' && tokens.refresh_token !== '' && tokens.refresh_token !== refresh) {
          await writeSecret(refreshSecretOf(id), tokens.refresh_token, purpose, { answered: true })
        }
        await writeSecret(tokenSecretOf(id), tokens.access_token, purpose, { answered: true })
        await saveState(id, {
          client: { ...saved.client, via: clientVia, clientId },
          tokenExpiresAt: Number.isFinite(tokens.expires_in) ? Date.now() + tokens.expires_in * 1000 : undefined,
        }).catch(error => {
          if (error.code !== 'bot/refused' || connectorWritable()) throw error
        })
        statuses.delete(id)
        rt.warn('omni-ui: connector %s token refresh succeeded (client: %s)', id, path)
        return true
      } catch (error) {
        if (oauth.invalidGrant(error)) statuses.set(id, { state: 'needs-sign-in', error: 'Sign in again' })
        else statuses.set(id, { state: 'error', error: reason(error) })
        rt.warn('omni-ui: connector %s token refresh failed (client: %s; %s)', id, path, oauth.invalidGrant(error) ? 'invalid_grant' : 'refresh error')
        return false
      }
    })().finally(() => refreshes.delete(id))
    refreshes.set(id, job)
    return job
  }

  // --- request cards (request_connector) ---------------------------------

  const requestsOf = (botId) => {
    const requests = (state.connectorRequests ??= {})
    if (!Object.hasOwn(requests, botId) && rt.botOf(botId) === undefined) return []
    return (requests[botId] ??= [])
  }
  const settleRequests = async (id) => {
    const notes = []
    for (const [botId, list] of Object.entries(state.connectorRequests ?? {})) {
      for (const request of list) {
        if (request.status !== 'pending' || request.connectorId !== id) continue
        request.status = 'connected'
        request.settledAt = Date.now()
        const entry = entryFor(id)
        notes.push([botId, `The user connected ${entry?.name ?? id}. Its tools are available as mcp__${id}__* now. Carry on with what you needed it for.`])
      }
    }
    if (notes.length === 0) return
    await rt.save()
    for (const [botId, text] of notes) {
      await rt.deliver({ toId: botId, role: 'connector', text }).catch(error => rt.warn('omni-ui: connector note to %s failed: %s', botId, error))
    }
  }

  rt.teamTools.push(defineTool({
    name: 'list_connectors',
    description: 'List the connectors the team can use: name, what it offers, whether it is connected, and whether you may use it. Connect one for yourself with request_connector.',
    parameters: {},
    output,
    async execute(_args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      const bot = rt.botOf(self)
      if (!bot) return 'Only Bots on the team can use list_connectors.'
      const rows = entries().filter(entry => entry.id !== 'mail' || mailHasAccounts())
      if (rows.length === 0) return 'No connectors are set up.'
      const lines = rows.map((entry) => {
        const connected = entry.id === 'mail' ? mailHasAccounts() : (statuses.get(entry.id)?.state === undefined && mounts.has(entry.id)) || hasCredential(entry.id)
        const usable = !offFor(entry.id).includes(bot.id)
        return `- ${entry.name} (${entry.id}) — ${entry.about} — ${connected ? 'connected' : 'not connected'}${usable ? '' : '; turned off for you'}`
      })
      return ['Connectors:', ...lines].join('\n')
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'request_connector',
    description: 'Ask the user to connect an outside service through a card in your own chat, when you need a service that is not connected. The card shows a Connect button; your turn ends and a note arrives when the user connects or dismisses it. If the connector is already connected, this just tells you its tool prefix.',
    parameters: {
      id: { type: 'string', required: true, description: 'Connector id from list_connectors' },
      purpose: { type: 'string', required: true, description: 'One short line for the user: what you need it for' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = String(args.id ?? '').trim()
      const entry = id === 'mail' ? entryOf('mail') : entryFor(id)
      if (entry === undefined) return `No connector named ${id}.`
      const agentId = exec.agent?.id
      const bot = rt.botOf(rt.selfOf(agentId))
      if (bot === undefined) return 'Only Bots on the team can use request_connector.'
      const connected = id === 'mail' ? mailHasAccounts() : hasCredential(id)
      const signIn = statuses.get(id)?.state === 'needs-sign-in'
      if (connected && !signIn && !offFor(id).includes(bot.id)) return `${entry.name} is already connected; use its tools (mcp__${id}__*).`
      if (offFor(id).includes(bot.id)) return `${entry.name} is turned off for you. The user can turn it on in your details.`
      if (rt.groupOwners.has(agentId)) return 'Connector cards only work in your own chat. Tell the group you will ask the user in your own chat, and call request_connector there.'
      if (!rt.chatOwners.has(agentId)) return 'Connector cards only work in your current own chat.'
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) return `No card can be shown now. ${readOnly}`
      const list = requestsOf(bot.id)
      const now = Date.now()
      for (const request of list) if (request.status === 'pending' && request.connectorId === id) { request.status = 'canceled'; request.settledAt = now }
      list.push({
        id: randomUUID(),
        ...(exec.callId ? { callId: exec.callId } : {}),
        sessionId: agentId,
        connectorId: id,
        name: entry.name,
        purpose: String(args.purpose ?? '').trim().slice(0, 300),
        status: 'pending',
        askedAt: now,
      })
      while (list.length > MAX_REQUESTS) { const at = list.findIndex(entry => entry.status !== 'pending'); list.splice(at === -1 ? 0 : at, 1) }
      await rt.save()
      exec.concludeTurn?.()
      return `The card asking the user to connect ${entry.name} is on screen. A note arrives when the user connects or dismisses it.`
    },
  }))

  const offFor = id => state.connectors?.[id]?.offFor ?? []

  // --- import -------------------------------------------------------------

  const importUrl = spec => typeof spec.url === 'string' ? spec.url : typeof spec.serverUrl === 'string' ? spec.serverUrl : undefined
  const checkAddress = url => {
    if (parseConnectorUrl(url) === undefined) throw refusal(ADDRESS_POLICY)
  }
  const importFiles = () => {
    const home = homedir()
    const appData = platform() === 'win32' ? (process.env.APPDATA ?? join(home, 'AppData', 'Roaming')) : null
    const files = [
      { source: 'claude', key: 'mcpServers', path: platform() === 'darwin' ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json') : platform() === 'win32' ? join(appData, 'Claude', 'claude_desktop_config.json') : join(home, '.config', 'Claude', 'claude_desktop_config.json') },
      { source: 'cursor', key: 'mcpServers', path: join(home, '.cursor', 'mcp.json') },
      { source: 'vscode', key: 'servers', path: platform() === 'darwin' ? join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json') : platform() === 'win32' ? join(appData, 'Code', 'User', 'mcp.json') : join(home, '.config', 'Code', 'User', 'mcp.json') },
    ]
    return files
  }
  // The native importer owns Claude Code and Codex. These desktop apps
  // store headers and environment values that must stay in the Bot vault.
  async function* importEntries() {
    for (const { path, key, source } of importFiles()) {
      let parsed
      try { parsed = JSON.parse(await readFile(path, 'utf8')) } catch { continue }
      const servers = parsed?.[key]
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue
      for (const [name, spec] of Object.entries(servers)) {
        if (!spec || typeof spec !== 'object') continue
        const url = importUrl(spec)
        if (url !== undefined || typeof spec.command === 'string') yield { source, name, url, spec }
      }
    }
  }

  // --- view & endpoints ---------------------------------------------------

  const rowFor = (entry) => {
    const saved = state.connectors?.[entry.id]
    const status = rt.connectorCredentialsUnavailable(entry.custom) ? { state: 'error', error: CREDENTIAL_UNAVAILABLE }
      : statuses.get(entry.id)
    const connected = hasCredential(entry.id)
    const localLogin = entry.id === 'github' && (!connected || status?.state === 'needs-sign-in') ? localGitHub() : null
    const remote = entry.custom === undefined || entry.custom.url !== undefined
    const state_ = status?.state ?? (connected && mounts.has(entry.id) ? 'ready' : connected ? 'connecting' : 'off')
    return {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      about: entry.about,
      auth: entry.auth,
      state: state_,
      ...(status?.error !== undefined ? { error: status.error } : {}),
      account: saved?.account ?? (id => id === 'github' ? saved?.login : undefined)(entry.id) ?? null,
      ...(remote && connected && entry.auth.kind !== 'none' ? { readOnly: saved?.readOnly === true } : {}),
      offFor: saved?.offFor ?? [],
      tools: mounts.get(entry.id)?.tools ?? gateways.gw?.toolCount?.(entry.id) ?? 0,
      ...(entry.custom !== undefined ? { custom: true } : {}),
      ...(entry.official === true ? { official: true } : {}),
      ...(pendings.has(entry.id) ? { pending: pendings.get(entry.id).row } : {}),
      ...(localLogin ? { local: { login: localLogin } } : {}),
    }
  }

  // --- the GitHub login already on this machine ----------------------------

  // `github.local` (tests): a function standing in for gh, or false to never offer it.
  // { token: false } asks only who is signed in; the real reader then never touches the token.
  const readLocal = ({ token = true } = {}) => typeof options?.local === 'function' ? options.local({ token })
    : token ? readLocalGitHub() : readLocalLogin()
  // Who gh is signed in as, for the card: read now and then, never blocking a view.
  // Only the login is read and kept; nothing reaches GitHub until the user clicks.
  const probeLocal = (force = false) => {
    if (options === null || options.local === false || stopped) return Promise.resolve(local.login)
    if (local.probing !== null) return local.probing
    if (!force && Date.now() - local.at < LOCAL_PROBE_MS) return Promise.resolve(local.login)
    local.at = Date.now()
    local.probing = (async () => {
      const found = await readLocal({ token: false }).catch(() => undefined)
      local.login = typeof found?.login === 'string' && found.login !== '' ? found.login : null
      return local.login
    })().finally(() => { local.probing = null })
    return local.probing
  }
  const localGitHub = () => {
    void probeLocal().catch(() => {})
    return local.login
  }

  const connectorsView = () => ({
    connectors: entries().filter(entry => entry.id !== 'mail').map(rowFor),
    mail: rt.mailView?.() ?? { accounts: [], google: false },
  })

  const endpoints = {
    async 'connector-connect'(body) {
      requireConnectorWrite()
      const entry = known(body.id)
      if (entry.auth.kind === 'none') {
        await saveState(entry.id, { connectedAt: Date.now() })
        await sync()
        return connectorsView()
      }
      rt.requireVault()
      if (entry.auth.kind === 'key') {
        const key = typeof body.key === 'string' ? body.key.trim() : ''
        if (key === '') throw refusal('Paste a key first')
        const remote = entry.remote?.url
        if (remote !== undefined && insecure(remote)) throw refusal('Connector addresses must start with https://')
        await writeSecret(keySecretOf(entry.id), key, `${entry.name} connector`)
        await saveState(entry.id, { connectedAt: Date.now() })
        await sync()
        return connectorsView()
      }
      // One click on "use the GitHub account already signed in on this machine".
      if (entry.id === 'github' && body.local === true) {
        // The same address checks as a pasted token, before gh's token is read at all.
        const remote = entry.remote?.url
        if (remote !== undefined && insecure(remote)) throw refusal('Connector addresses must start with https://')
        if (options?.api !== undefined && insecure(options.api)) throw refusal('GitHub addresses must start with https://')
        await rt.loadSecrets()
        const found = await readLocal().catch(() => undefined)
        if (typeof found?.token !== 'string' || found.token === '') {
          local.login = null
          throw refusal(GITHUB_LOCAL_GONE)
        }
        // GitHub says whose token it is; the card named an account, and only that one is taken.
        const account = (await signIn(found.token, { api: options.api })).login
        if (typeof body.login !== 'string' || body.login === '' || body.login !== account) {
          local.login = account
          local.at = Date.now()
          throw refusal(GITHUB_LOCAL_CHANGED)
        }
        const remount = hasCredential(entry.id) || mounts.has(entry.id)
        await writeSecret(tokenSecretOf(entry.id), found.token, 'GitHub connector')
        await saveState(entry.id, { account, login: account, via: 'gh', connectedAt: Date.now() })
        if (remount) statuses.delete(entry.id)
        await sync(remount ? entry.id : false)
        return connectorsView()
      }
      const token = typeof body.token === 'string' ? body.token.trim() : ''
      if (token !== '') {
        const remote = entry.remote?.url
        if (remote !== undefined && insecure(remote)) throw refusal('Connector addresses must start with https://')
        if (entry.id === 'github' && options?.api !== undefined && insecure(options.api)) throw refusal('GitHub addresses must start with https://')
        await rt.loadSecrets()
        let account
        if (entry.id === 'github') account = (await signIn(token, { api: options.api })).login
        else if (entry.whoami !== undefined) account = await readAccount(entry.id, entry, token)
        const remount = hasCredential(entry.id) || mounts.has(entry.id)
        await writeSecret(tokenSecretOf(entry.id), token, `${entry.name} connector`)
        await saveState(entry.id, { account, ...(entry.id === 'github' ? { login: account } : {}), connectedAt: Date.now() })
        if (remount) statuses.delete(entry.id)
        await sync(remount ? entry.id : false)
        return connectorsView()
      }
      if (entry.id === 'github' && (entry.auth.client?.id ?? '') === '') throw refusal(GITHUB_NO_SIGN_IN_PAGE)
      await beginSignIn(entry.id)
      return connectorsView()
    },
    async 'connector-disconnect'(body) {
      requireConnectorWrite()
      const entry = known(body.id)
      endPending(entry.id)
      await dropSecrets(entry.id)
      if (entry.custom !== undefined || state.connectors?.[entry.id] !== undefined) {
        const remove = team => { delete team.connectors?.[entry.id] }
        await rt.saveCopy(remove, { beforeCommit: requireConnectorWrite, afterWrite: () => remove(state) })
      }
      gateways.gw?.forget(entry.id)
      await sync()
      return connectorsView()
    },
    async 'connector-retry'(body) {
      const entry = known(body.id)
      statuses.delete(entry.id)
      await rt.loadSecrets()
      rt.retryConnectorCredentials()
      await sync(entry.id)
      return connectorsView()
    },
    async 'connector-cancel'(body) {
      const entry = known(body.id)
      endPending(entry.id, { state: hasCredential(entry.id) ? 'ready' : 'off' })
      return connectorsView()
    },
    async 'connector-sign-in-code'(body) {
      const entry = known(body.id)
      const pending = pendings.get(entry.id)
      if (pending === undefined || pending.kind !== 'browser') throw refusal('No sign-in is waiting')
      const input = String(body.input ?? body.code ?? '').trim()
      const url = /^https?:\/\//i.test(input) ? URL.parse(input) : null
      if (url === null) throw refusal('Paste the whole callback address')
      const stateParam = url.searchParams.get('state')
      if (!stateParam || stateParam !== pending.expectedState) throw refusal('This address is not from this sign-in attempt (state mismatch). Copy the whole address again.')
      const code = url.searchParams.get('code')
      if (!code) throw refusal('The address has no code')
      await completeBrowser(entry.id, { code, state: stateParam, iss: url.searchParams.get('iss') ?? undefined })
      return connectorsView()
    },
    async 'connector-client'(body) {
      const entry = known(body.id)
      const clientId = String(body.clientId ?? '').trim()
      if (clientId === '') throw refusal('Enter the client ID')
      const clientSecret = typeof body.clientSecret === 'string' && body.clientSecret.trim() !== '' ? body.clientSecret.trim() : undefined
      if (clientSecret !== undefined) await writeSecret(clientSecretOf(entry.id), clientSecret, `${entry.name} connector`)
      const pending = pendings.get(entry.id)
      await saveState(entry.id, { client: { via: 'manual', clientId, ...(pending?.discovery ? oauth.clientTrustScope(pending.discovery) : {}) } })
      if (pending !== undefined && pending.discovery !== undefined) {
        await beginSignIn(entry.id, pending.discovery)
      }
      return connectorsView()
    },
    async 'connector-set'(body) {
      const entry = known(body.id)
      const patch = {}
      if (body.readOnly !== undefined) patch.readOnly = body.readOnly === true
      if (Array.isArray(body.offFor)) patch.offFor = [...new Set(body.offFor.filter(id => rt.botOf(id) !== undefined))]
      await saveState(entry.id, patch)
      rt.reapplyToolMasks?.()
      return connectorsView()
    },
    async 'connector-add'(body) {
      requireConnectorWrite()
      const nameText = ownField(body, 'name', 'Name the connector')?.value
      const name = typeof nameText === 'string' && !hasFieldControls(nameText) ? nameText.trim() : ''
      if (name === '') throw refusal('Name the connector')
      const address = ownField(body, 'url', ADDRESS_POLICY)?.value
      let custom
      if (typeof address === 'string') {
        if (hasFieldControls(address)) throw refusal(ADDRESS_POLICY)
        const url = address.trim()
        checkAddress(url)
        const headers = customFields(ownField(body, 'headers', INVALID_HEADERS), 'headers')
        addBearerHeader(headers, ownField(body, 'token', INVALID_BEARER))
        custom = { name, url, headers }
      } else {
        const command = ownField(body, 'command', INVALID_COMMAND)
        if (command === undefined) throw refusal(MISSING_COMMAND)
        const args = ownField(body, 'args', INVALID_COMMAND)
        const spec = args === undefined ? resolveCommandSpec(command.value) : resolveCommandSpec(command.value, args.value)
        const env = customFields(ownField(body, 'env', INVALID_ENV), 'env')
        custom = { name, ...spec, commandParsed: true, env }
      }
      let id
      const row = { custom, connectedAt: Date.now() }
      await rt.saveCopy(team => {
        id = freeCustomId(name, Object.keys(team.connectors ?? {}))
        team.connectors = { ...team.connectors, [id]: row }
      }, { beforeCommit: requireConnectorWrite, afterWrite: () => {
        CONNECTOR_IDS.add(id)
        state.connectors = { ...state.connectors, [id]: row }
      } })
      await sync()
      return connectorsView()
    },
    async 'connector-remove'(body) {
      const entry = known(body.id)
      if (entry.custom === undefined) throw refusal('Only added connectors can be removed')
      await endpoints['connector-disconnect']({ id: entry.id })
      return connectorsView()
    },
    async 'connector-import-scan'() {
      const found = []
      for await (const { source, name, spec } of importEntries()) {
        // Even a command or URL can contain an inline key.
        found.push({ source, name, envNames: Object.keys(spec.env ?? {}), headersNames: Object.keys(spec.headers ?? {}) })
      }
      return found
    },
    async 'connector-import'(body) {
      requireConnectorWrite()
      const wanted = new Set((Array.isArray(body.items) ? body.items : []).map(item => `${item?.source}:${item?.name}`))
      const picked = []
      for await (const item of importEntries()) if (wanted.has(`${item.source}:${item.name}`)) picked.push(item)
      for (const { url } of picked) if (url !== undefined) checkAddress(url)
      const created = []
      for (const { name, spec, url } of picked) {
        const id = freeCustomId(name, Object.keys(state.connectors ?? {}))
        const remote = url !== undefined
        const kind = remote ? 'headers' : 'env'
        const fields = {}
        const custom = remote ? { name, url, headers: fields }
          : { name, command: spec.command, args: Array.isArray(spec.args) ? spec.args.map(String) : [], env: fields }
        for (const [key, raw] of Object.entries(spec[kind] ?? {})) {
          const secretName = envSecretOf(id, remote ? `HEAD_${key}` : key)
          await writeSecret(secretName, String(raw), `${name} connector`)
          fields[key] = `$DSH_SECRET_${secretName}`
        }
        await saveState(id, { custom, connectedAt: Date.now() })
        created.push(id)
      }
      await sync()
      return { view: connectorsView(), created }
    },
    async 'connector-request-cancel'(body) {
      const found = (() => {
        for (const [botId, list] of Object.entries(state.connectorRequests ?? {})) {
          const request = list.find(entry => entry.id === String(body.requestId ?? ''))
          if (request !== undefined) return { botId, request }
        }
        return undefined
      })()
      if (found === undefined) throw refusal('This request is gone')
      if (found.request.status !== 'pending') throw refusal('This request was already answered')
      found.request.status = 'canceled'
      found.request.settledAt = Date.now()
      await rt.save()
      await rt.deliver({ toId: found.botId, role: 'connector', text: `The user dismissed your request to connect ${entryFor(found.request.connectorId)?.name ?? found.request.connectorId}. Carry on without it, or tell the user what you cannot do without it.` }).catch(() => {})
      return true
    },
  }

  const mailApi = installMail(rt, { entries: () => entries().find(e => e.id === 'mail'), offFor, secrets: { writeSecret: storeSecret, value: name => rt.secretValue(name) }, reason })
  const mailHasAccounts = () => mailApi.hasAccounts()
  rt.mailView = mailApi.mailView

  const connectorEndpoint = (endpoint, body) => rt.inVaultLifetime(async () => {
    await rt.loadSecrets()
    if (endpoint === 'mail-account-add' || endpoint === 'mail-account-remove') requireConnectorWrite()
    if (endpoint.startsWith('mail-')) return mailApi.endpoint(endpoint, body)
    return endpoints[endpoint](body ?? {})
  })

  ctx.effect(() => {
    stopped = false
    void rt.load().then(() => rt.loadSecrets()).then(() => sync())
    void probeLocal(true).catch(() => {})
    return () => {
      stopped = true
      for (const pending of pendings.values()) if (pending.timer !== undefined) clearTimeout(pending.timer)
      for (const pending of pendings.values()) pending.listener?.close()
      pendings.clear()
      const closing = [...mounts.keys()].map(unmount)
      const gw = gateways.gw
      gateways.gw = null
      return Promise.all([...closing, gw?.close(), mailApi.dispose()])
    }
  }, 'omni-ui: connectors')

  Object.assign(rt, {
    connectorsView,
    connectorEndpoint,
    connectorOffFor: (botId) => {
      const prefixes = []
      for (const entry of entries()) {
        if (!offFor(entry.id).includes(botId)) continue
        if (entry.id === 'mail') prefixes.push('mail_')
        else prefixes.push(`mcp__${entry.id}__`)
      }
      return prefixes
    },
    connectorSettleRequests: settleRequests,
    connectorStateChanged: sync,
    secretsChanged: () => {
      if (rt.secretSourcesPresent()) rt.retryConnectorCredentials()
      else {
        for (const id of mounts.keys()) if (!hasCredential(id)) void unmount(id)
        mailApi.retireVault()
      }
      void sync()
    },
    connectorsInternals: { mounts, statuses, pendings, gateways, refreshConnector, upstreamOf },
  })
}
