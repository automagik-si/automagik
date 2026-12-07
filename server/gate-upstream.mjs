// Only this module talks to DSH, always on loopback. No discovery or Cloud connection.
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LAUNCH_FILE } from './gate-view.mjs'
import { GATE_VIEW_MOUNT, PORT } from './lib.mjs'

export const DSH_HOST = '127.0.0.1'
export class DshCredentials {
  constructor({ launchFile = join(GATE_VIEW_MOUNT, LAUNCH_FILE), port = PORT } = {}) {
    this.launchFile = launchFile
    this.port = port
    this.authority = `${DSH_HOST}:${port}`
    this.pending = undefined
  }
  request(path, headers = {}) {
    return new Promise((resolve, reject) => {
      const request = http.get({ hostname: DSH_HOST, port: this.port, path, headers: { ...headers, host: this.authority }, timeout: 5000 }, response => {
        response.resume()
        response.on('end', () => resolve(response))
        response.on('error', reject)
      })
      request.on('timeout', () => request.destroy(new Error('DSH timeout')))
      request.on('error', reject)
    })
  }
  async cookie(refresh = false) {
    if (refresh) this.invalidate(this.cached)
    let token
    if (this.cached) {
      try { token = this.launchToken() } catch { return this.cached }
      if (token === this.cachedToken) return this.cached
      this.invalidate(this.cached)
    }
    if (!this.pending) this.pending = this.mint(token).finally(() => { this.pending = undefined })
    return this.pending
  }
  // Drop only the refused credential, preserving any newer cookie and in-flight mint without starting an exchange.
  invalidate(stale) {
    if (this.cached !== stale) return
    this.cached = undefined
    this.cachedToken = undefined
  }
  launchToken() {
    const launch = new URL(readFileSync(this.launchFile, 'utf8').trim())
    const token = launch.searchParams.get('token')
    if (!token) throw new Error('DSH launch credential unavailable')
    return token
  }
  async mint(token = this.launchToken()) {
    // Never follow the launch URL's host or a redirect, even if the volume is tampered with.
    const query = new URLSearchParams({ token })
    const response = await this.request(`/?${query}`)
    const cookies = response.headers['set-cookie']
    if (response.statusCode !== 303 || !cookies?.length) throw new Error('DSH exchange refused')
    this.cached = cookies.map(c => c.split(';', 1)[0]).join('; ')
    this.cachedToken = token
    return this.cached
  }
}

// Use an allowlist: hop-by-hop nominations cannot remove the credential or principal, and
// browser cookies, bearer tokens and forwarding/identity assertions never cross this hop.
const REQUEST_HEADERS = ['accept', 'accept-encoding', 'accept-language', 'content-type', 'if-none-match', 'if-modified-since', 'range', 'if-range']
const WEBSOCKET_HEADERS = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']
const MCP_HEADERS = ['authorization', 'accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id', 'origin']

export function validBodyFraming(req) {
  const encoding = req.headers['transfer-encoding']
  return encoding === undefined ||
    (encoding.toLowerCase() === 'chunked' && req.headers['content-length'] === undefined)
}

function requestHeaders(req, allowed) {
  const headers = {}
  for (const name of allowed) if (req.headers[name] !== undefined) headers[name] = req.headers[name]
  // IncomingMessage decodes chunks. Explicitly ask Node to frame the outgoing
  // body again, including methods for which ClientRequest defaults to no chunking.
  if (req.headers['transfer-encoding'] !== undefined) headers['transfer-encoding'] = 'chunked'
  else if (req.headers['content-length'] !== undefined) headers['content-length'] = req.headers['content-length']
  return headers
}

export function upstreamHeaders(req, credentials, cookie, principal, upgrade = false) {
  const headers = requestHeaders(req, [...REQUEST_HEADERS, ...WEBSOCKET_HEADERS])
  headers.host = credentials.authority
  headers.origin = `http://${credentials.authority}`
  headers.cookie = cookie
  headers['x-automagik-principal'] = Buffer.from(JSON.stringify(principal)).toString('base64url')
  if (req.method === 'PUT' && req.url.split('?', 1)[0] === '/api/omni-ui/pet-codex' &&
      typeof req.headers['x-automagik-viewer'] === 'string') headers['x-automagik-viewer'] = req.headers['x-automagik-viewer']
  if (upgrade) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket' }
  return headers
}

const OWNER_ASSERTION = 'x-automagik-owner-assertion'
const OWNER_HEADER_BUDGET = 16 * 1024 - 1024
const ASSERTION_SENSITIVE_HEADERS = new Set(['host', 'content-type', 'content-length',
  'transfer-encoding', 'origin'])
const assertionSensitive = name =>
  ASSERTION_SENSITIVE_HEADERS.has(name) || name.startsWith('x-automagik-')

export function ownerAssertionHeaders(req, headers, sign) {
  const seen = new Set()
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase()
    if (name === OWNER_ASSERTION) return
    if (name === 'connection' && req.rawHeaders[i + 1].toLowerCase().split(',')
      .some(value => assertionSensitive(value.trim()))) return
    if (!assertionSensitive(name)) continue
    if (seen.has(name)) return
    seen.add(name)
  }
  // Account for Node's implicit connection and, for an empty POST, framing headers.
  let size = Buffer.byteLength(`Connection: keep-alive\r\n${OWNER_ASSERTION}: \r\n\r\n`)
  if (headers['content-length'] === undefined && headers['transfer-encoding'] === undefined) {
    size += Buffer.byteLength('Content-Length: 0\r\n')
  }
  for (const [name, value] of Object.entries(headers)) {
    size += Buffer.byteLength(`${name}: ${value}\r\n`, 'latin1')
  }
  const limit = OWNER_HEADER_BUDGET - size
  if (limit <= 0) return
  try {
    const assertion = sign(limit)
    if (typeof assertion === 'string' && assertion && Buffer.byteLength(assertion) <= limit) {
      headers[OWNER_ASSERTION] = assertion
    }
  } catch {}
}

export function callerHeaders(req, credentials, principal, assertion) {
  const headers = requestHeaders(req, REQUEST_HEADERS)
  headers.host = credentials.authority
  headers.origin = `http://${credentials.authority}`
  headers['x-automagik-caller'] = assertion
  headers['x-automagik-principal'] = Buffer.from(JSON.stringify(principal)).toString('base64url')
  return headers
}

// A member's carried upgrade: the WebSocket handshake fields and the caller assertion, from an
// explicit list. No DSH credential, principal header or other browser header crosses here.
const CALLER_UPGRADE_HEADERS = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions']
export function callerUpgradeHeaders(req, credentials, principal, assertion) {
  const headers = { host: credentials.authority, origin: `http://${credentials.authority}` }
  for (const name of CALLER_UPGRADE_HEADERS) {
    if (typeof req.headers[name] === 'string') headers[name] = req.headers[name]
  }
  headers.connection = 'Upgrade'
  headers.upgrade = 'websocket'
  headers['x-automagik-caller'] = assertion
  return headers
}

export function responseHeaders(headers) {
  const excluded = new Set(['set-cookie', 'connection', 'transfer-encoding', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', ...(headers.connection ?? '').toLowerCase().split(',').map(v => v.trim())])
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.has(name)))
}

// The sole non-browser route. Its plugin authenticates the bearer on every call.
// No browser cookie, principal, forwarding assertion or general /api path crosses here.
export function agentMcpHeaders(req, credentials, cookie) {
  return { ...requestHeaders(req, MCP_HEADERS), host: credentials.authority, cookie }
}
