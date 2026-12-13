import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { startCloudRenewal } from '../../apps/welcome-dsh/src/client/cloud-renew.js'
import { cloudConfig, CloudConfigurationError, CloudSignIn, KEYS_TTL_MS, LIST_MAX_AGE_MS, MAX_EXCHANGES, MAX_OPEN_CODES, REFRESH_INTERVAL_MS } from '../gate-cloud.mjs'
import { CLOUD_OPEN_PATH, CLOUD_OPEN_FINISH_PATH, createGate } from '../gate.mjs'
import { COOKIE, SessionStore } from '../gate-store.mjs'
import { DSH_HOST } from '../gate-upstream.mjs'

// A fake Cloud service: reserved placeholder names, and signing keys made in memory on every run.
// No real issuer, key, host or workspace id appears here.
const ORIGIN = 'https://workspace-a.invalid'
const ENV = {
  AUTOMAGIK_GATE_CLOUD_ISSUER: 'https://cloud.invalid',
  AUTOMAGIK_GATE_CLOUD_IDENTITY_ISSUER: 'https://id.invalid',
  AUTOMAGIK_GATE_CLOUD_WORKSPACE: 'workspace-a',
  AUTOMAGIK_GATE_CLOUD_KEYS_URL: 'https://cloud.invalid/workspace-keys',
  AUTOMAGIK_GATE_CLOUD_EXCHANGE_URL: 'https://cloud.invalid/open/exchange',
  AUTOMAGIK_GATE_CLOUD_RAIL_ORIGIN: 'https://rail.invalid',
  AUTOMAGIK_GATE_CLOUD_REVOCATION_URL: 'https://cloud.invalid/revocations',
}
const RAIL = ENV.AUTOMAGIK_GATE_CLOUD_RAIL_ORIGIN
const slot = () => generateKeyPairSync('ed25519')
const slots = { a: slot(), b: slot(), stranger: slot() }
const jwk = (kid, pair = slots[kid]) => ({ ...pair.publicKey.export({ format: 'jwk' }), kid, alg: 'EdDSA', use: 'sig' })
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const claimsOf = value => {
  try { return JSON.parse(Buffer.from(String(value).split('.')[1], 'base64url').toString('utf8')) } catch { return undefined }
}
const code = () => randomBytes(24).toString('base64url')
function mint(claims, { kid = 'a', key = slots[kid].privateKey, header = {} } = {}) {
  const input = `${encode({ alg: 'EdDSA', typ: 'JWT', kid, ...header })}.${encode(claims)}`
  return `${input}.${sign(null, Buffer.from(input), key).toString('base64url')}`
}
const iso = ms => new Date(ms).toISOString()
// RFC 7515 detached JWS: the signature covers the header and the exact body bytes.
function detached(body, { kid = 'a', key = slots[kid].privateKey } = {}) {
  const header = encode({ alg: 'EdDSA', typ: 'JWT', kid })
  const input = `${header}.${Buffer.from(body).toString('base64url')}`
  return `${header}..${sign(null, Buffer.from(input), key).toString('base64url')}`
}
const REVOKE = '/_gate/cloud/revocation'
const RENEW = '/_gate/cloud/renew'
const SIGN = 'x-automagik-signature'
async function waitFor(check, timeout = 2000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error('Timed out waiting for the gate')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function listen(server) { server.listen(0, DSH_HOST); await once(server, 'listening'); return server.address().port }
function request(port, { path = '/', method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: DSH_HOST, port, path, method, headers: { host: new URL(ORIGIN).host, ...headers } }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', part => { text += part })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
    })
    req.on('error', reject)
    req.on('upgrade', (response, socket) => resolve({ status: response.statusCode, headers: response.headers, socket, body: '' }))
    req.setTimeout(5000, () => req.destroy(new Error('Test timeout')))
    req.end(body)
  })
}
const navigation = site => ({ 'sec-fetch-site': site, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })
const form = value => ({ method: 'POST', path: CLOUD_OPEN_PATH, body: value,
  headers: { origin: RAIL, 'content-type': 'application/x-www-form-urlencoded', ...navigation('cross-site') } })
const railOpen = (port, value) => request(port, form(new URLSearchParams({ code: value }).toString()))
const finishBody = rail => `open=${/name="open" value="([^"]+)"/.exec(rail.body)[1]}`
const finish = (body, headers = {}, origin = ORIGIN) => ({ method: 'POST', path: CLOUD_OPEN_FINISH_PATH, body,
  headers: { origin, ...navigation('same-origin'), 'content-type': 'application/x-www-form-urlencoded', ...headers } })
const cookieOf = response => response.headers['set-cookie']?.[0]?.split(';', 1)[0]
const jarOf = response => response.headers['set-cookie'].map(value => value.split(';', 1)[0]).join('; ')
const bindingOf = jar => jar.split('; ').find(part => part.startsWith('__Host-automagik-browser='))
const RENEWAL = { version: 2, renew: true, workspace: 'workspace-a' }
async function mux(t, port, cookie) {
  const live = await request(port, { path: '/api/remote.mux',
    headers: { cookie, connection: 'Upgrade', upgrade: 'websocket', origin: ORIGIN } })
  assert.equal(live.status, 101)
  let closed = false
  live.socket.on('error', () => {})
  live.socket.on('close', () => { closed = true })
  t.after(() => live.socket.destroy())
  return { closed: () => closed }
}

// One workspace gate in front of a fake DSH, and the fake Cloud it talks to.
async function fixture(t, { env = ENV, origin = ORIGIN, cloudState, pollInterval, multiuser = false } = {}) {
  const state = cloudState ?? {
    now: 1_800_000_000_000,
    keys: [jwk('a')],
    signer: 'a',
    codes: new Map(),
    exchanges: [],
    keyFetches: 0,
    tokens: [],
    exchangeStatus: 200,
    reply: undefined,
    listFetches: 0,
    revocationList: undefined,
    revocationSignature: undefined,
    revocationStatus: 200,
    renewals: [],
    renewStatus: 200,
    renewRoles: ['owner'],
    renewExp: 300,
    renewReply: undefined,
  }
  const dir = mkdtempSync(join(tmpdir(), 'automagik-cloud-'))
  const config = cloudConfig(env)
  const audit = [], proxied = []
  let cloudServer
  if (!cloudState) {
    cloudServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/workspace-keys') {
        state.keyFetches++
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: state.keys }))
        return
      }
      if (req.method === 'POST' && req.url === '/open/exchange') {
        let body = ''
        req.on('data', part => { body += part })
        req.on('end', () => {
          const parsed = JSON.parse(body)
          // Version 2 is the renewal recheck; version 1 is the unchanged open exchange. One URL,
          // and each parser refuses the other version before it reads a field.
          if (parsed.version === 2) {
            // The renewal is proved by the workspace token the gate holds; Cloud verifies its
            // aud and exp and then rechecks the person's role. No browser cookie or code.
            state.renewals.push({ headers: req.headers, body: parsed })
            const claims = claimsOf(parsed.token)
            if (state.renewStatus !== 200 || !claims || claims.aud !== parsed.workspace ||
              !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= state.now) {
              res.writeHead(state.renewStatus === 200 ? 401 : state.renewStatus, { 'content-type': 'application/json' }).end('{"error":"refused"}')
              return
            }
            const iat = Math.floor(state.now / 1000)
            const token = mint({ ver: 1, iss: ENV.AUTOMAGIK_GATE_CLOUD_ISSUER, aud: 'workspace-a',
              workspace: 'workspace-a', sub: claims.sub, roles: state.renewRoles, iat,
              exp: iat + state.renewExp })
            state.tokens.push(token)
            res.writeHead(200, { 'content-type': 'application/json' })
              .end(JSON.stringify(state.renewReply?.(token) ?? { version: 2, token, expires_in: state.renewExp }))
            return
          }
          state.exchanges.push({ headers: req.headers, body: parsed })
          const { code: presented, workspace } = parsed
          const issued = state.codes.get(presented)
          // Single use, for one workspace: a refusal issues no token and echoes no code.
          if (state.exchangeStatus !== 200 || !issued || issued.used || issued.workspace !== workspace) {
            res.writeHead(state.exchangeStatus === 200 ? 400 : state.exchangeStatus, { 'content-type': 'application/json' }).end('{"error":"refused"}')
            return
          }
          issued.used = true
          const iat = Math.floor(state.now / 1000)
          const token = mint({ ver: 1, iss: ENV.AUTOMAGIK_GATE_CLOUD_ISSUER, aud: workspace, sub: issued.sub, roles: issued.roles,
            workspace, iat, exp: iat + 300, ...issued.claims }, { kid: issued.kid ?? state.signer, ...(issued.key ? { key: issued.key } : {}), header: issued.header })
          state.tokens.push(token)
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.reply?.(token) ?? { version: 1, token, expires_in: 300 }))
        })
        return
      }
      if (req.method === 'GET' && req.url === '/revocations') {
        state.listFetches++
        const document = state.revocationList ?? { version: 1, workspace: 'workspace-a',
          issued_at: iso(state.now), expires_at: iso(state.now + 300_000), revoked: [] }
        const body = JSON.stringify(document)
        const signature = state.revocationSignature === undefined
          ? detached(body) : state.revocationSignature
        const headers = { 'content-type': 'application/json' }
        if (signature !== null) headers[SIGN] = signature
        res.writeHead(state.revocationStatus, headers).end(body)
        return
      }
      res.writeHead(404).end()
    })
    state.port = await listen(cloudServer)
  }
  // The gate's HTTPS calls are routed to the fake Cloud on loopback; paths come only from config.
  const routed = (url, options, callback) => {
    assert.equal(url.origin, new URL(ENV.AUTOMAGIK_GATE_CLOUD_ISSUER).origin, 'Cloud calls go only to configured locations')
    return http.request({ ...options, hostname: DSH_HOST, port: state.port, path: url.pathname }, callback)
  }
  const cloud = new CloudSignIn(config, { now: () => state.now, request: routed,
    ...(pollInterval === undefined ? {} : { pollInterval }) })
  const sessions = new SessionStore(dir, { now: () => state.now, memory: true, accepts: cloud.accepts })
  const upstream = http.createServer((req, res) => {
    proxied.push(req.headers)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ principal: JSON.parse(Buffer.from(req.headers['x-automagik-principal'], 'base64url')) }))
  })
  upstream.on('upgrade', (req, socket) => {
    proxied.push(req.headers)
    socket.on('error', () => {})
    socket.on('end', () => socket.end())
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
  })
  const upstreamPort = await listen(upstream)
  const gate = createGate({ origin, sessions, cloud, multiuser, caller: { sign() { assert.fail('owner fixture signed') } }, auditAccess: entry => audit.push(entry),
    credentials: { port: upstreamPort, authority: `${DSH_HOST}:${upstreamPort}`, cookie: async () => 'dsh-credential=server-held' } })
  const gatePort = await listen(gate)
  t.after(async () => {
    await gate.closeGate()
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
    if (cloudServer) { cloudServer.closeAllConnections(); await new Promise(resolve => cloudServer.close(resolve)) }
    rmSync(dir, { recursive: true, force: true })
  })
  const issue = (options = {}) => {
    const value = options.value ?? code()
    state.codes.set(value, { workspace: 'workspace-a', sub: 'person-1', roles: ['owner'], used: false, ...options })
    return value
  }
  const open = async (value, cookie) => {
    const rail = await railOpen(gatePort, value)
    if (rail.status !== 200) return rail
    assert.equal(rail.headers['set-cookie'], undefined)
    assert.match(rail.body, new RegExp(`action="${CLOUD_OPEN_FINISH_PATH}"`))
    return request(gatePort, finish(finishBody(rail), cookie ? { cookie } : {}, origin))
  }
  const renew = (body, cookie, headers = {}) => request(gatePort, {
    method: 'POST', path: RENEW, body: JSON.stringify(body),
    headers: { origin: ORIGIN, 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
  })
  return { state, dir, audit, proxied, sessions, cloud, port: gatePort, issue, open, renew }
}

test("mode off: the rail's open lands through the same-origin finish in a browser's navigation", async t => {
  const f = await fixture(t)
  const rail = await railOpen(f.port, f.issue())
  assert.equal(rail.status, 200)
  assert.equal(rail.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(rail.headers['cache-control'], 'no-store')
  assert.equal(rail.headers['referrer-policy'], 'same-origin')
  assert.equal(rail.headers['x-frame-options'], 'DENY')
  assert.equal(rail.headers['x-content-type-options'], 'nosniff')
  assert.equal(rail.headers['set-cookie'], undefined)
  const nonce = /<script nonce="([a-f0-9-]+)">/.exec(rail.body)?.[1]
  assert.ok(nonce)
  assert.equal(rail.headers['content-security-policy'],
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`)
  assert.ok(rail.body.includes(`<style nonce="${nonce}">`))
  assert.match(rail.body, /action="\/_gate\/cloud\/open\/finish"/)

  const landed = await request(f.port, finish(finishBody(rail)))
  assert.equal(landed.status, 303)
  assert.equal(landed.headers.location, '/')
  assert.match(landed.headers['set-cookie'][0], /Max-Age=300$/)
  const cookie = cookieOf(landed)
  const page = await request(f.port, { headers: { cookie, ...navigation('same-origin') } })
  assert.equal(page.status, 200)
  assert.deepEqual(JSON.parse(page.body).principal, {
    issuer: 'https://id.invalid', subject: 'person-1', roles: ['owner'], workspace: 'workspace-a',
  })
  assert.equal((await request(f.port, { headers: { cookie, ...navigation('none') } })).status, 200)
})

function removeSubject(f, subject = 'person-1') {
  const body = JSON.stringify({ version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject, reason: 'removed', issued_at: iso(f.state.now) })
  return request(f.port, { method: 'POST', path: REVOKE, body,
    headers: { 'content-type': 'application/json', [SIGN]: detached(body) } })
}

test('mode off: the finish refuses cross-site, replay, foreign origin, late and dropped opens; a cross-site navigation is never signed in', async t => {
  const f = await fixture(t)
  async function pending() {
    const rail = await railOpen(f.port, f.issue())
    assert.equal(rail.status, 200)
    return finishBody(rail)
  }
  async function refused(init, status = 401) {
    const result = await request(f.port, init)
    assert.equal(result.status, status)
    assert.deepEqual(JSON.parse(result.body), { error: 'Open refused' })
    assert.equal(result.headers['set-cookie'], undefined)
  }

  const body = await pending()
  const landed = await request(f.port, finish(body))
  assert.equal(landed.status, 303)
  const foreign = await request(f.port, { headers: { cookie: cookieOf(landed), ...navigation('cross-site') } })
  assert.equal(foreign.status, 401)
  assert.deepEqual(JSON.parse(foreign.body), { error: 'Session required' })
  await refused(finish(body))

  const stillPending = await pending()
  for (const origin of [RAIL, 'https://attacker.invalid']) await refused(finish(stillPending, { origin }), 403)
  const noOrigin = finish(stillPending)
  delete noOrigin.headers.origin
  await refused(noOrigin, 403)
  await refused(finish(stillPending, navigation('cross-site')), 403)
  assert.equal((await request(f.port, finish(stillPending))).status, 303)

  const late = await pending()
  f.state.now += 60_001
  await refused(finish(late))
  await refused(finish('open=unknown'))
  const query = await pending()
  await refused(finish(`${query}&extra=1`))
  const exchanges = f.state.exchanges.length
  const attacker = form(`code=${f.issue()}`)
  attacker.headers.origin = 'https://attacker.invalid'
  assert.equal((await request(f.port, attacker)).status, 403)
  assert.equal(f.state.exchanges.length, exchanges)
  await refused({ ...finish(query), path: `${CLOUD_OPEN_FINISH_PATH}?x=1` }, 403)
  assert.equal((await request(f.port, finish(query))).status, 303)

  const dropped = await pending()
  assert.equal((await removeSubject(f)).status, 204)
  await refused(finish(dropped))
})

test('mode off: a browser holding the previous session replaces it on the next open', async t => {
  const f = await fixture(t)
  const old = cookieOf(await f.open(f.issue()))
  const rail = await railOpen(f.port, f.issue())
  assert.equal(rail.status, 200)
  assert.equal((await request(f.port, { headers: { cookie: old } })).status, 200)
  const landed = await request(f.port, finish(finishBody(rail), { cookie: old }))
  assert.equal(landed.status, 303)
  assert.equal((await request(f.port, { headers: { cookie: old } })).status, 401)
  assert.equal((await request(f.port, { headers: { cookie: cookieOf(landed) } })).status, 200)
})

for (const multiuser of [false, true]) {
  test(`multiuser ${multiuser ? 'on' : 'off'}: an open finished with a cookie renewed a moment earlier ends the renewed session`, async t => {
    const f = await fixture(t, { multiuser })
    const first = await f.open(f.issue({ sub: 'person-1' }))
    assert.equal(first.status, 303)
    const before = jarOf(first)
    f.state.now += 210_000
    // Person 2 starts an open in another tab of the same browser.
    const rail = await railOpen(f.port, f.issue({ sub: 'person-2' }))
    assert.equal(rail.status, 200)
    // Person 1's background renewal commits; the browser has not stored its answer yet.
    const renewed = await f.renew(RENEWAL, before)
    assert.equal(renewed.status, 200)
    const successor = cookieOf(renewed)
    const live = await mux(t, f.port, successor)
    // Person 2's finish still carries the pre-renewal cookie.
    const landed = await request(f.port, finish(finishBody(rail), { cookie: before }))
    assert.equal(landed.status, 303)
    await waitFor(live.closed)
    assert.equal((await request(f.port, { headers: { cookie: successor } })).status, 401)
    assert.equal((await request(f.port, { headers: { cookie: before } })).status, 401)
    const page = await request(f.port, { headers: { cookie: cookieOf(landed) } })
    assert.equal(page.status, 200)
    assert.equal(JSON.parse(page.body).principal.subject, 'person-2')
    assert.equal(f.sessions.families.length, 1)
    assert.equal(landed.headers['clear-site-data'], multiuser ? '"cache", "storage"' : undefined)
  })
}

for (const multiuser of [false, true]) {
  test(`multiuser ${multiuser ? 'on' : 'off'}: an open finished with a cookie rotated and then renewed ends the renewed session`, async t => {
    const f = await fixture(t, { multiuser })
    const first = await f.open(f.issue({ sub: 'person-1' }))
    assert.equal(first.status, 303)
    const before = jarOf(first)
    f.state.now += 210_000
    const rail = await railOpen(f.port, f.issue({ sub: 'person-2' }))
    assert.equal(rail.status, 200)
    // A plain rotation of person 1's session completes, then the Cloud renewal of the same session commits.
    const rotated = await request(f.port, { method: 'POST', path: '/_gate/session/renew', headers: { cookie: before, origin: ORIGIN } })
    assert.equal(rotated.status, 200)
    const renewed = await f.renew(RENEWAL, [cookieOf(rotated), bindingOf(before)].filter(Boolean).join('; '))
    assert.equal(renewed.status, 200)
    const successor = cookieOf(renewed)
    const live = await mux(t, f.port, successor)
    // Person 2's finish was sent before the browser stored either answer: it carries the cookie from before the rotation.
    const landed = await request(f.port, finish(finishBody(rail), { cookie: before }))
    assert.equal(landed.status, 303)
    await waitFor(live.closed)
    assert.equal((await request(f.port, { headers: { cookie: successor } })).status, 401)
    const page = await request(f.port, { headers: { cookie: cookieOf(landed) } })
    assert.equal(page.status, 200)
    assert.equal(JSON.parse(page.body).principal.subject, 'person-2')
    assert.equal(f.sessions.families.length, 1)
    assert.equal(landed.headers['clear-site-data'], multiuser ? '"cache", "storage"' : undefined)
  })
}

test('an open finished with a pre-renewal cookie also ends that session\'s later renewals', async t => {
  const f = await fixture(t)
  const before = cookieOf(await f.open(f.issue()))
  f.state.now += 210_000
  const middle = cookieOf(await f.renew(RENEWAL, before))
  f.state.now += 1_000
  const newest = await f.renew(RENEWAL, middle)
  assert.equal(newest.status, 200)
  const landed = await f.open(f.issue({ sub: 'person-2' }), before)
  assert.equal(landed.status, 303)
  assert.equal((await request(f.port, { headers: { cookie: cookieOf(newest) } })).status, 401)
  assert.equal(f.sessions.families.length, 1)
})

test('an open ends only the renewals of the cookie it carries; renewal keeps working', async t => {
  const f = await fixture(t)
  const other = cookieOf(await f.open(f.issue({ sub: 'person-1' })))   // another browser
  const mine = cookieOf(await f.open(f.issue({ sub: 'person-2' })))
  f.state.now += 210_000
  const otherRenewed = cookieOf(await f.renew(RENEWAL, other))         // leaves its own record, first
  const mineRenewed = cookieOf(await f.renew(RENEWAL, mine))
  const live = await mux(t, f.port, otherRenewed)
  // An open with no cookie finds no record; one carrying person 2's pre-renewal cookie finds only its own.
  assert.equal((await f.open(f.issue({ sub: 'person-3' }))).status, 303)
  assert.equal((await request(f.port, { headers: { cookie: mineRenewed } })).status, 200)
  assert.equal((await f.open(f.issue({ sub: 'person-3' }), mine)).status, 303)
  assert.equal((await request(f.port, { headers: { cookie: mineRenewed } })).status, 401)
  assert.equal((await request(f.port, { headers: { cookie: otherRenewed } })).status, 200)
  assert.equal(live.closed(), false)
  // An ordinary renewal of the untouched session still works.
  f.state.now += 210_000
  const again = await f.renew(RENEWAL, otherRenewed)
  assert.equal(again.status, 200)
  assert.equal((await request(f.port, { headers: { cookie: cookieOf(again) } })).status, 200)
})

test('after the old cookie\'s own end an open with it no longer reaches its renewal', async t => {
  const f = await fixture(t)
  const before = cookieOf(await f.open(f.issue()))
  f.state.now += 210_000
  const renewed = cookieOf(await f.renew(RENEWAL, before))
  f.state.now += 90_000 + 60_000 + 1   // the old session's end plus the finish window
  assert.equal((await f.open(f.issue({ sub: 'person-2' }), before)).status, 303)
  assert.equal((await request(f.port, { headers: { cookie: renewed } })).status, 200)
})

test('multiuser on: an open finished after another person\'s binding-only open retires that person and ends the renewal', async t => {
  const f = await fixture(t, { multiuser: true })
  const first = await f.open(f.issue({ sub: 'person-1' }))
  assert.equal(first.status, 303)
  const before = jarOf(first)                                         // A0 and the browser binding
  const binding = bindingOf(before)
  assert.ok(binding)
  f.state.now += 210_000
  // Person 1 starts an open in another tab of the same browser.
  const rail = await railOpen(f.port, f.issue({ sub: 'person-1' }))
  assert.equal(rail.status, 200)
  // Person 1's renewal commits (the binding follows it to A1).
  const renewed = await f.renew(RENEWAL, before)
  assert.equal(renewed.status, 200)
  const successor = cookieOf(renewed)
  // Person 2 finishes an open carrying only the binding: the binding moves to B0, A1 stays live (G8).
  const other = await f.open(f.issue({ sub: 'person-2' }), binding)
  assert.equal(other.status, 303)
  assert.equal((await request(f.port, { headers: { cookie: successor } })).status, 200)
  const live = await mux(t, f.port, cookieOf(other))
  // Person 1's finish was sent before the browser stored either answer: it carries A0 and the binding.
  const landed = await request(f.port, finish(finishBody(rail), { cookie: before }))
  assert.equal(landed.status, 303)
  assert.equal(landed.headers['clear-site-data'], '"cache", "storage"')
  await waitFor(live.closed)
  assert.equal((await request(f.port, { headers: { cookie: successor } })).status, 401)
  const page = await request(f.port, { headers: { cookie: cookieOf(landed) } })
  assert.equal(page.status, 200)
  assert.equal(JSON.parse(page.body).principal.subject, 'person-1')
  assert.equal(bindingOf(jarOf(landed)), binding)                    // the same browser id, now on the new session
})

test('multiuser on: a finish from a browser the gate cannot identify ends its renewed session and takes no other browser\'s binding', async t => {
  const f = await fixture(t, { multiuser: true })
  const first = await f.open(f.issue({ sub: 'person-1' }))
  assert.equal(first.status, 303)
  const before = jarOf(first)
  const binding = bindingOf(before)
  f.state.now += 210_000
  const rail = await railOpen(f.port, f.issue({ sub: 'person-1' }))
  assert.equal(rail.status, 200)
  const renewed = await f.renew(RENEWAL, before)
  assert.equal(renewed.status, 200)
  const successor = cookieOf(renewed)
  // Person 2 finishes an open carrying only the binding: the binding moves to B0, A1 stays live (G8).
  const other = await f.open(f.issue({ sub: 'person-2' }), binding)
  assert.equal(other.status, 303)
  const live = await mux(t, f.port, cookieOf(other))
  // A finish carrying person 1's pre-renewal cookie and no browser binding.
  const landed = await request(f.port, finish(finishBody(rail), { cookie: cookieOf(first) }))
  assert.equal(landed.status, 303)
  assert.equal(landed.headers['clear-site-data'], '"cache", "storage"')
  const fresh = bindingOf(jarOf(landed))
  assert.ok(fresh)
  assert.notEqual(fresh, binding)
  assert.equal((await request(f.port, { headers: { cookie: successor } })).status, 401)
  assert.equal(live.closed(), false)
  // Person 2's binding still names person 2's session, so its renewal works.
  assert.equal((await f.renew(RENEWAL, jarOf(other))).status, 200)
})

test('/_gate/sessions tells a Cloud page its workspace and time left', async t => {
  const f = await fixture(t)
  const cookie = cookieOf(await f.open(f.issue()))
  async function left(cookie, expires_in) {
    const result = await request(f.port, { path: '/_gate/sessions', headers: { cookie } })
    assert.equal(result.status, 200)
    assert.deepEqual(JSON.parse(result.body).cloud, { workspace: 'workspace-a', expires_in })
  }
  await left(cookie, 300)
  f.state.now += 100_000
  await left(cookie, 200)
  const iat = Math.floor(f.state.now / 1000)
  await left(cookieOf(await f.open(f.issue({ claims: { exp: iat + 120 } }))), 120)
})

function browserTab(t, f, jar, locks) {
  const timers = new Map()
  const requests = []
  const { promise: ready, resolve: setFirstTimer } = Promise.withResolvers()
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const window = new EventTarget()
  const dispose = startCloudRenewal({
    location: { protocol: 'https:' }, document, window, locks,
    now: () => f.state.now,
    setTimer(fn, ms) {
      const id = Symbol()
      timers.set(id, { fn, ms })
      setFirstTimer()
      return id
    },
    clearTimer: id => timers.delete(id),
    async fetch(path, { method = 'GET', headers, body }) {
      const result = await request(f.port, { path, method, body, headers: {
        ...headers, host: new URL(ORIGIN).host, cookie: jar.cookie,
        'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
        ...(method === 'POST' ? { origin: ORIGIN } : {}),
      } })
      requests.push([method, path, result.status])
      jar.cookie = cookieOf(result) ?? jar.cookie
      return new Response(result.body, { status: result.status, headers: { 'content-type': result.headers['content-type'] } })
    },
  })
  t.after(dispose)
  return { document, window, requests, dispose,
    ready: ready.then(() => new Promise(resolve => setImmediate(resolve))),
    delays: () => [...timers.values()].map(({ ms }) => ms),
    fire() {
      assert.equal(timers.size, 1)
      const [id, { fn }] = timers.entries().next().value
      timers.delete(id)
      return fn()
    },
  }
}

async function openJar(f) {
  const opened = await f.open(f.issue())
  assert.equal(opened.status, 303)
  return { cookie: cookieOf(opened) }
}

test("the welcome's page code renews against the real gate and outlives five minutes", async t => {
  const f = await fixture(t)
  const jar = await openJar(f)
  const oldCookie = jar.cookie
  const tab = browserTab(t, f, jar)
  await tab.ready
  assert.deepEqual(tab.requests, [['GET', '/_gate/sessions', 200]])
  assert.deepEqual(tab.delays(), [210_000])
  f.state.now += 210_000
  await tab.fire()
  assert.equal(f.state.renewals.length, 1)
  assert.deepEqual(f.state.renewals[0].body, {
    version: 2, renew: true, workspace: 'workspace-a', token: f.state.tokens[0],
  })
  assert.notEqual(jar.cookie, oldCookie)
  assert.equal((await request(f.port, { headers: { cookie: jar.cookie } })).status, 200)
  assert.equal((await request(f.port, { headers: { cookie: oldCookie } })).status, 401)
  assert.deepEqual(tab.delays(), [210_000])
  f.state.now += 210_000
  await tab.fire()
  assert.equal(f.state.renewals.length, 2)
  f.state.now += 10_000
  assert.equal((await request(f.port, { headers: { cookie: jar.cookie } })).status, 200)
  tab.dispose()
  assert.deepEqual(tab.delays(), [])
})

test('when Cloud refuses, the page stops and the session ends at its hard end', async t => {
  const f = await fixture(t)
  const jar = await openJar(f)
  const tab = browserTab(t, f, jar)
  await tab.ready
  f.state.now += 210_000
  await tab.fire()
  assert.equal(f.state.renewals.length, 1)
  f.state.renewStatus = 403
  f.state.now += 210_000
  await tab.fire()
  assert.equal(f.state.renewals.length, 2)
  assert.deepEqual(tab.requests.slice(-3), [['GET', '/_gate/sessions', 200], ['POST', RENEW, 401], ['GET', '/_gate/sessions', 200]])
  assert.deepEqual(tab.delays(), [])
  const beforeWake = tab.requests.length
  tab.document.dispatchEvent(new Event('visibilitychange'))
  for (const event of ['focus', 'online', 'pageshow']) tab.window.dispatchEvent(new Event(event))
  f.state.now += 91_000
  assert.equal((await request(f.port, { headers: { cookie: jar.cookie } })).status, 401)
  assert.equal(tab.requests.length, beforeWake)
})

test("a short renewed token is renewed again before its hard end on the gate's clock", async t => {
  const f = await fixture(t)
  const jar = await openJar(f)
  const tab = browserTab(t, f, jar)
  await tab.ready
  f.state.renewExp = 4
  f.state.now += 210_000
  await tab.fire()
  assert.equal(f.state.renewals.length, 1)
  const [delay] = tab.delays()
  assert.ok(delay >= 1_000 && delay < 4_000, `next check in ${delay} ms`)
  f.state.now += delay
  await tab.fire()
  assert.equal(f.state.renewals.length, 2)
  assert.equal((await request(f.port, { headers: { cookie: jar.cookie } })).status, 200)
})

test('a signed revocation stops the page before its next renewal reaches Cloud', async t => {
  const f = await fixture(t)
  const tab = browserTab(t, f, await openJar(f))
  await tab.ready
  assert.equal((await removeSubject(f)).status, 204)
  f.state.now += 210_000
  await tab.fire()
  assert.deepEqual(tab.requests, [['GET', '/_gate/sessions', 200], ['GET', '/_gate/sessions', 401]])
  assert.equal(f.state.renewals.length, 0)
  assert.deepEqual(tab.delays(), [])
})

function sharedLocks() {
  let tail = Promise.resolve()
  const names = []
  return { names, idle: () => tail,
    request(name, fn) {
      names.push(name)
      const pending = tail.then(fn)
      tail = pending.catch(() => {})
      return pending
    },
  }
}

function holdCloudRenewal(t, f) {
  const { promise: entered, resolve: signalEntered } = Promise.withResolvers()
  const { promise: released, resolve: release } = Promise.withResolvers()
  const call = f.cloud.call
  f.cloud.call = async (url, body) => {
    const reply = await call(url, body)
    if (body?.version === 2) { signalEntered(); await released }
    return reply
  }
  t.after(release)
  return { entered, release }
}

test('tabs share one renewal', async t => {
  await t.test('two tabs due together use the renewed cookie', async t => {
    const f = await fixture(t)
    const jar = await openJar(f)
    const locks = sharedLocks()
    const a = browserTab(t, f, jar, locks)
    const b = browserTab(t, f, jar, locks)
    await Promise.all([a.ready, b.ready])
    f.state.now += 210_000
    await Promise.all([a.fire(), b.fire()])
    assert.equal(f.state.renewals.length, 1)
    assert.deepEqual(a.delays(), [210_000])
    assert.deepEqual(b.delays(), [210_000])
    assert.deepEqual(b.requests, [['GET', '/_gate/sessions', 200], ['GET', '/_gate/sessions', 200]])
  })

  await t.test('two tabs due together with a short renewed token renew once per cycle', async t => {
    const f = await fixture(t)
    const jar = await openJar(f)
    const locks = sharedLocks()
    const a = browserTab(t, f, jar, locks)
    const b = browserTab(t, f, jar, locks)
    await Promise.all([a.ready, b.ready])
    f.state.renewExp = 60
    f.state.now += 210_000
    await Promise.all([a.fire(), b.fire()])
    assert.equal(f.state.renewals.length, 1)
    assert.deepEqual(a.delays(), [30_000])
    assert.deepEqual(b.delays(), [30_000])
    assert.deepEqual(b.requests, [['GET', '/_gate/sessions', 200], ['GET', '/_gate/sessions', 200]])
    f.state.now += 30_000
    await Promise.all([a.fire(), b.fire()])
    assert.equal(f.state.renewals.length, 2)
    assert.equal((await request(f.port, { headers: { cookie: jar.cookie } })).status, 200)
  })

  await t.test('a tab started during a short renewal waits half the time left', async t => {
    const f = await fixture(t)
    const jar = await openJar(f)
    const locks = sharedLocks()
    const a = browserTab(t, f, jar, locks)
    await a.ready
    f.state.renewExp = 60
    const held = holdCloudRenewal(t, f)
    f.state.now += 210_000
    const pending = a.fire()
    await held.entered
    const b = browserTab(t, f, jar, locks)
    held.release()
    await pending
    await locks.idle()
    assert.equal(f.state.renewals.length, 1)
    assert.deepEqual(b.requests, [['GET', '/_gate/sessions', 200]])
    assert.deepEqual(b.delays(), [30_000])
  })

  await t.test('a starting tab waits for the in-flight renewal before its first read', async t => {
    const f = await fixture(t)
    const jar = await openJar(f)
    const locks = sharedLocks()
    const a = browserTab(t, f, jar, locks)
    await a.ready
    const held = holdCloudRenewal(t, f)
    f.state.now += 210_000
    const pending = a.fire()
    await held.entered
    const b = browserTab(t, f, jar, locks)
    try {
      await Promise.resolve()
      assert.deepEqual(locks.names, Array(3).fill('automagik.cloud-renew'))
      assert.deepEqual(b.requests, [])
      assert.deepEqual(b.delays(), [])
    } finally { held.release() }
    await pending
    await locks.idle()
    assert.equal(f.state.renewals.length, 1)
    assert.deepEqual(b.requests, [['GET', '/_gate/sessions', 200]])
    assert.deepEqual(b.delays(), [210_000])
  })

  await t.test('a gate 429 backs off for five seconds', async t => {
    const f = await fixture(t)
    const jar = await openJar(f)
    const tab = browserTab(t, f, jar)
    await tab.ready
    const held = holdCloudRenewal(t, f)
    f.state.now += 210_000
    const pending = f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, jar.cookie)
    await held.entered
    try {
      await tab.fire()
      assert.deepEqual(tab.requests.at(-1), ['POST', RENEW, 429])
      assert.deepEqual(tab.delays(), [5_000])
      assert.equal(f.state.renewals.length, 1)
    } finally { held.release() }
    assert.equal((await pending).status, 200)
  })
})

test('a rail open code becomes a gate session; the token never leaves the server', async t => {
  const f = await fixture(t)
  const opened = await f.open(f.issue())
  assert.equal(opened.status, 303)
  assert.equal(opened.headers.location, '/')
  assert.equal(opened.headers['cache-control'], 'no-store')
  const setCookie = opened.headers['set-cookie'][0]
  assert.match(setCookie, new RegExp(`^${COOKIE}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300$`))
  assert.equal(opened.body, '')
  assert.ok(!JSON.stringify(opened.headers).includes('eyJ'), 'no token in any response header')
  // Server to server, with no Cloud credential: only the code and this workspace's id.
  assert.equal(f.state.exchanges.length, 1)
  assert.deepEqual(Object.keys(f.state.exchanges[0].body).sort(), ['code', 'version', 'workspace'])
  assert.equal(f.state.exchanges[0].body.workspace, 'workspace-a')
  for (const name of ['authorization', 'cookie', 'x-api-key', 'proxy-authorization']) assert.equal(f.state.exchanges[0].headers[name], undefined)
  const page = await request(f.port, { headers: { cookie: cookieOf(opened) } })
  assert.equal(page.status, 200)
  assert.deepEqual(JSON.parse(page.body).principal, { issuer: 'https://id.invalid', subject: 'person-1', roles: ['owner'], workspace: 'workspace-a' })
  assert.equal(f.proxied.at(-1).cookie, 'dsh-credential=server-held')
  assert.deepEqual(f.audit, [])
})

// Mutant CLOUD_AUDIENCE_ANY drops the aud check; CLOUD_WORKSPACE_CLAIM drops workspace === aud.
test('a token for another workspace is refused even with a valid signature', async t => {
  const f = await fixture(t)
  for (const claims of [{ aud: 'workspace-b', workspace: 'workspace-b' }, { aud: 'workspace-b' }, { workspace: 'workspace-b' },
    { aud: ['workspace-a'] }, { iss: 'https://other-cloud.invalid' }, { ver: 2 }]) {
    const opened = await f.open(f.issue({ claims }))
    assert.equal(opened.status, 401, JSON.stringify(claims))
    assert.equal(opened.headers['set-cookie'], undefined)
  }
  assert.equal(f.sessions.list().length, 0)
  assert.equal(f.audit.length, 6)
  assert.ok(f.audit.every(entry => Object.keys(entry).sort().join() === 'request_id,status'), 'audit logs no code or token')
})

test('workspace A\'s open code is refused at workspace B, by the Cloud service and by B', async t => {
  const a = await fixture(t)
  const b = await fixture(t, { origin: 'https://workspace-b.invalid', cloudState: a.state,
    env: { ...ENV, AUTOMAGIK_GATE_CLOUD_WORKSPACE: 'workspace-b' } })
  const value = a.issue()
  const response = await request(b.port, { ...form(`code=${value}`), headers: { ...form().headers, host: 'workspace-b.invalid' } })
  assert.equal(response.status, 401)
  // B asked for its own workspace; the Cloud service refused a code minted for A.
  assert.equal(a.state.exchanges.at(-1).body.workspace, 'workspace-b')
  // A token minted for A and handed to B's verifier is refused on audience.
  const iat = Math.floor(a.state.now / 1000)
  const token = mint({ ver: 1, iss: ENV.AUTOMAGIK_GATE_CLOUD_ISSUER, aud: 'workspace-a', workspace: 'workspace-a', sub: 'person-1', roles: ['owner'], iat, exp: iat + 300 })
  await assert.rejects(b.cloud.verify(token), /refused/)
  assert.equal((await a.cloud.verify(token)).principal.workspace, 'workspace-a')
})

// Mutant CLOUD_LIFETIME_UNBOUNDED drops exp - iat <= 300; CLOUD_EXPIRY_SKEW accepts exp in the past.
test('expired, over-long and future tokens are refused', async t => {
  const f = await fixture(t)
  const iat = Math.floor(f.state.now / 1000)
  for (const claims of [{ iat: iat - 301, exp: iat - 1 }, { iat: iat - 300, exp: iat }, { exp: iat + 301 }, { iat: iat + 31, exp: iat + 200 },
    { exp: iat }, { nbf: iat + 60 }, { iat: '1' }, { exp: iat + 300.5 }]) {
    const opened = await f.open(f.issue({ claims }))
    assert.equal(opened.status, 401, JSON.stringify(claims))
  }
  assert.equal(f.sessions.list().length, 0)
})

// Mutant CLOUD_SIGNATURE_SKIPPED skips verify(); CLOUD_KID_ANY_KEY tries every cached key.
test('a wrong key, an unknown key id, alg none and header-supplied keys are refused', async t => {
  const f = await fixture(t)
  const cases = [
    { kid: 'a', key: slots.stranger.privateKey },
    { kid: 'stranger' },
    { kid: 'a', key: slots.stranger.privateKey, header: { jwk: jwk('stranger'), jku: 'https://attacker.invalid/keys' } },
    { kid: 'a', header: { alg: 'none' } },
    { kid: 'a', header: { alg: 'RS256' } },
    { kid: 'a', header: { crit: ['exp'] } },
  ]
  for (const options of cases) {
    const opened = await f.open(f.issue(options))
    assert.equal(opened.status, 401, JSON.stringify(options.header ?? options.kid))
  }
  // A key id the published set does not name is refused after a fresh fetch, even over a real
  // slot's signature: no fallback to another key.
  f.state.now += REFRESH_INTERVAL_MS
  assert.equal((await f.open(f.issue({ kid: 'retired', key: slots.a.privateKey }))).status, 401)
  assert.equal(f.sessions.list().length, 0)
  const iat = Math.floor(f.state.now / 1000)
  const good = mint({ ver: 1, iss: ENV.AUTOMAGIK_GATE_CLOUD_ISSUER, aud: 'workspace-a', workspace: 'workspace-a', sub: 'person-1', roles: ['owner'], iat, exp: iat + 300 })
  const [header, claims] = good.split('.')
  await assert.rejects(f.cloud.verify(`${header}.${claims}.`), /refused/)
  await assert.rejects(f.cloud.verify(`${header}.${encode({ ver: 1, iss: ENV.AUTOMAGIK_GATE_CLOUD_ISSUER, aud: 'workspace-a', workspace: 'workspace-a', sub: 'person-2', roles: ['owner'], iat, exp: iat + 300 })}.${good.split('.')[2]}`), /refused/)
})

// Mutant CLOUD_CODE_MEMORY drops the gate's own single-use record.
test('a replayed open code is refused by the gate and by the Cloud service', async t => {
  const f = await fixture(t)
  const value = f.issue()
  assert.equal((await f.open(value)).status, 303)
  const replay = await f.open(value)
  assert.equal(replay.status, 401)
  assert.equal(replay.headers['set-cookie'], undefined)
  assert.equal(f.state.exchanges.length, 1, 'the gate refuses its own replay before calling the Cloud service')
  // A second gate process (a restart) has no memory; the Cloud service's single use still holds.
  const restarted = await fixture(t, { cloudState: f.state })
  assert.equal((await restarted.open(value)).status, 401)
  assert.equal(f.state.exchanges.length, 2)
  assert.equal(restarted.sessions.list().length, 0)
  // Two fresh codes in the same second may carry equal tokens (no jti in version 1): both open.
  assert.equal((await f.open(f.issue())).status, 303)
  assert.equal((await f.open(f.issue())).status, 303)
})

// Mutant CLOUD_OPEN_QUERY accepts a code from the query string.
test('a code or token in a URL, a token in a header and a token in the form are refused', async t => {
  const f = await fixture(t)
  const iat = Math.floor(f.state.now / 1000)
  const token = mint({ ver: 1, iss: ENV.AUTOMAGIK_GATE_CLOUD_ISSUER, aud: 'workspace-a', workspace: 'workspace-a', sub: 'person-1', roles: ['owner'], iat, exp: iat + 300 })
  const value = f.issue()
  for (const path of [`${CLOUD_OPEN_PATH}?code=${value}`, `${CLOUD_OPEN_PATH}?token=${token}`, `${CLOUD_OPEN_PATH}?`]) {
    const response = await request(f.port, { ...form(''), path })
    assert.equal(response.status, 400, path.split('?')[1])
    assert.ok(!response.body.includes(value) && !response.body.includes(token))
  }
  for (const path of [`/?token=${token}`, `/?code=${value}`, `/connect?token=${token}`, `/#${token}`]) {
    assert.equal((await request(f.port, { path })).status, 401, path.slice(0, 9))
  }
  assert.equal((await request(f.port, { headers: { authorization: `Bearer ${token}` } })).status, 401)
  assert.equal((await request(f.port, { ...form(`code=${value}`), headers: { ...form().headers, authorization: `Bearer ${token}` } })).status, 401)
  assert.equal((await f.open(value)).status, 303)
  for (const body of [`token=${token}`, `code=${f.issue()}&token=${token}`, `code=${token}`, `code=${f.issue()}&code=${f.issue()}`, '']) {
    assert.equal((await request(f.port, form(body))).status, 401, body.slice(0, 12))
  }
  assert.equal(f.state.exchanges.filter(entry => entry.body.code === token).length, 0, 'a token is never sent as a code')
  assert.equal(f.sessions.list().length, 1, 'only the one real open made a session')
  assert.equal(f.proxied.length, 0)
})

// Mutant CLOUD_RAIL_ORIGIN_ANY accepts any Origin on the open post.
test('only the rail origin may post an open code, as a form', async t => {
  const f = await fixture(t)
  const value = f.issue()
  const headers = form().headers
  const cases = [
    { headers: { ...headers, origin: 'https://attacker.invalid' }, status: 403 },
    { headers: { ...headers, origin: undefined }, status: 403 },
    { headers: { ...headers, origin: 'null' }, status: 403 },
    { headers: { ...headers, origin: ORIGIN }, status: 403 },
    { headers: { ...headers, host: 'other.invalid' }, status: 403 },
    { headers: { ...headers, 'content-type': 'application/json' }, status: 415 },
    { method: 'GET', status: 405 },
  ]
  for (const { method = 'POST', headers: sent = headers, status } of cases) {
    const clean = Object.fromEntries(Object.entries(sent).filter(([, v]) => v !== undefined))
    const response = await request(f.port, { method, path: CLOUD_OPEN_PATH, headers: clean, body: method === 'POST' ? `code=${value}` : undefined })
    assert.equal(response.status, status, JSON.stringify({ method, origin: sent.origin, type: sent['content-type'] }))
  }
  assert.equal(f.state.exchanges.length, 0)
  assert.equal((await f.open(value)).status, 303, 'refused posts did not use up the code')
  const big = await request(f.port, form(`code=${value}&pad=${'x'.repeat(5000)}`))
  assert.equal(big.status, 413)
})

// Mutant CLOUD_KEY_SLOTS_UNBOUNDED accepts a key set with more than two keys.
test('key rotation across the two slots, and more than two keys fail closed', async t => {
  const f = await fixture(t)
  assert.equal((await f.open(f.issue())).status, 303)
  // Phase one: the new key is published beside the signing key; tokens from either verify.
  f.state.keys = [jwk('a'), jwk('b')]
  assert.equal((await f.open(f.issue({ kid: 'b' }))).status, 401, 'an unknown kid refetches at most once per interval')
  f.state.now += REFRESH_INTERVAL_MS
  assert.equal((await f.open(f.issue({ kid: 'b' }))).status, 303)
  assert.equal((await f.open(f.issue({ kid: 'a' }))).status, 303)
  // Phase two: the signer switched and the old slot is retired; once the cache ends, a is refused.
  f.state.keys = [jwk('b')]
  f.state.now += KEYS_TTL_MS
  assert.equal((await f.open(f.issue({ kid: 'b' }))).status, 303)
  assert.equal((await f.open(f.issue({ kid: 'a' }))).status, 401)
  // Three published keys is not two slots: the whole set is refused, and no cached key is kept.
  f.state.keys = [jwk('a'), jwk('b'), jwk('stranger')]
  f.state.now += KEYS_TTL_MS
  assert.equal((await f.open(f.issue({ kid: 'b' }))).status, 401)
  f.state.now += REFRESH_INTERVAL_MS
  for (const keys of [[], [{ ...jwk('a'), d: 'private' }], [jwk('a'), { ...jwk('b'), kid: 'a' }], [{ kty: 'RSA', kid: 'a' }]]) {
    f.state.keys = keys
    f.state.now += REFRESH_INTERVAL_MS
    assert.equal((await f.open(f.issue({ kid: 'a' }))).status, 401, JSON.stringify(keys).slice(0, 40))
  }
  assert.ok(f.state.keyFetches >= 7)
})

// Mutant CLOUD_SESSION_UNBOUNDED issues the session without the token's expiry.
test('the gate session ends with the workspace token and renewal never extends it', async t => {
  const f = await fixture(t)
  const iat = Math.floor(f.state.now / 1000)
  const opened = await f.open(f.issue({ claims: { exp: iat + 120 } }))
  assert.equal(opened.status, 303)
  assert.match(opened.headers['set-cookie'][0], /Max-Age=120$/)
  let cookie = cookieOf(opened)
  f.state.now += 60_000
  const renewed = await request(f.port, { method: 'POST', path: '/_gate/session/renew', headers: { cookie, origin: ORIGIN } })
  assert.equal(renewed.status, 200)
  assert.match(renewed.headers['set-cookie'][0], /Max-Age=60$/)
  cookie = cookieOf(renewed)
  assert.equal((await request(f.port, { headers: { cookie } })).status, 200)
  f.state.now += 60_000
  assert.equal((await request(f.port, { headers: { cookie } })).status, 401)
  assert.equal(f.sessions.list().length, 0)
  // A session made from a future-dated token still ends five minutes from now at most.
  const ahead = await f.open(f.issue({ claims: { iat: iat + 150, exp: iat + 450 } }))
  assert.equal(ahead.status, 303)
  assert.ok(f.sessions.list()[0].expires_at <= f.state.now + 300_000)
  // Ended sessions do not pile up in memory.
  f.state.now += 300_000
  assert.equal((await f.open(f.issue())).status, 303)
  assert.equal(f.sessions.families.length, 1)
})

// Mutant CLOUD_ROLES_ANY admits members and guests before (f)'s safeguards (Decided 26).
test('Cloud workspaces stay owner-only: members and guests are refused, unknown roles ignored', async t => {
  const f = await fixture(t)
  for (const roles of [['member'], ['guest'], ['member', 'guest'], ['superuser'], []]) {
    assert.equal((await f.open(f.issue({ roles }))).status, 401, roles.join())
  }
  const admin = await f.open(f.issue({ roles: ['admin', 'superuser'] }))
  assert.equal(admin.status, 303)
  const page = await request(f.port, { headers: { cookie: cookieOf(admin) } })
  assert.deepEqual(JSON.parse(page.body).principal.roles, ['admin'])
  // The store refuses a local owner principal in Cloud mode, and a Cloud principal when self-hosted.
  assert.throws(() => f.sessions.issue(ORIGIN, { issuer: 'local:x', subject: 'x', roles: ['owner'], workspace: 'x' }))
  const file = new SessionStore(join(f.dir, 'file-store'))
  assert.throws(() => file.issue(ORIGIN, { issuer: 'https://id.invalid', subject: 'person-1', roles: ['owner'], workspace: 'workspace-a' }))
  assert.throws(() => file.issue(ORIGIN, { issuer: 'local:x', subject: 'x', roles: ['owner'], workspace: 'x' }, { expires: 1 }))
})

test('a person\'s session list and sign-out-everywhere are their own', async t => {
  const f = await fixture(t)
  const first = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  const second = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  const other = cookieOf(await f.open(f.issue({ sub: 'person-2' })))
  const listed = await request(f.port, { path: '/_gate/sessions', headers: { cookie: first } })
  assert.equal(JSON.parse(listed.body).sessions.length, 2)
  const out = await request(f.port, { method: 'POST', path: '/_gate/sign-out-everywhere', headers: { cookie: first, origin: ORIGIN } })
  assert.equal(out.status, 200)
  assert.equal((await request(f.port, { headers: { cookie: second } })).status, 401)
  assert.equal((await request(f.port, { headers: { cookie: other } })).status, 200)
  // A new open from a browser that already holds a session replaces it.
  const again = await f.open(f.issue({ sub: 'person-2' }), other)
  assert.equal(again.status, 303)
  assert.equal((await request(f.port, { headers: { cookie: other } })).status, 401)
  assert.equal(f.sessions.list().length, 1)
})

test('a failed or malformed exchange issues no session', async t => {
  const f = await fixture(t)
  const replies = [
    token => ({ version: 2, token, expires_in: 300 }),
    token => ({ version: 1, token, expires_in: 301 }),
    token => ({ version: 1, token, expires_in: 0 }),
    () => ({ version: 1, expires_in: 300 }),
    () => ['not', 'an', 'object'],
  ]
  for (const reply of replies) {
    f.state.reply = reply
    assert.equal((await f.open(f.issue())).status, 401)
  }
  f.state.reply = undefined
  f.state.exchangeStatus = 500
  assert.equal((await f.open(f.issue())).status, 401)
  f.state.exchangeStatus = 200
  assert.equal((await f.open('short')).status, 401)
  assert.equal(f.sessions.list().length, 0)
})

test('exchanges in flight are capped; the rest get 429 without using their code', async t => {
  const f = await fixture(t)
  const pending = []
  const held = []
  const original = f.cloud.call
  f.cloud.call = () => new Promise(resolve => held.push(resolve))
  for (let i = 0; i < MAX_EXCHANGES; i++) pending.push(f.open(f.issue()))
  for (let i = 0; held.length < MAX_EXCHANGES && i < 10_000; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(held.length, MAX_EXCHANGES)
  const value = f.issue()
  assert.equal((await f.open(value)).status, 429)
  for (const resolve of held) resolve({})
  assert.deepEqual((await Promise.all(pending)).map(response => response.status), Array(MAX_EXCHANGES).fill(401))
  f.cloud.call = original
  assert.equal((await f.open(value)).status, 303)
})

// #1666 F7: the open-code table is bounded, and at the bound a new open is refused rather than
// evicting a remembered code. An eviction would make an already-used code replayable at the
// gate; refusing keeps the single-use record whole and lets its 15-minute expiry free the slot.
test('the open-code table refuses a new open at its 4096 bound and never evicts one', async t => {
  const f = await fixture(t)
  assert.equal(MAX_OPEN_CODES, 4096)
  for (let i = 0; i < MAX_OPEN_CODES; i++) f.cloud.codes.set(`hash-${i}`, f.state.now + 60_000)
  const before = f.state.exchanges.length
  const value = f.issue({ sub: 'person-1' })
  const refused = await f.open(value)
  assert.equal(refused.status, 429)
  assert.equal(f.state.exchanges.length, before, 'a full table refuses before it calls Cloud')
  assert.equal(f.cloud.codes.size, MAX_OPEN_CODES, 'no remembered code is evicted to make room')
  assert.ok(f.cloud.codes.has('hash-0'), 'the oldest remembered code is kept')
  // Expiry frees a slot; the refused code was not remembered or exchanged, so it opens now.
  f.cloud.codes.set('hash-0', f.state.now)
  assert.equal((await f.open(value)).status, 303)
})

test('Cloud settings are all or none, HTTPS only, and never echoed', () => {
  assert.equal(cloudConfig({}), undefined)
  assert.equal(cloudConfig(Object.fromEntries(Object.keys(ENV).map(name => [name, ' ']))), undefined)
  assert.throws(() => cloudConfig({ AUTOMAGIK_GATE_CLOUD_WORKSPACE: 'workspace-a' }), error =>
    error instanceof CloudConfigurationError && /AUTOMAGIK_GATE_CLOUD_ISSUER/.test(error.message) && !error.message.includes('workspace-a'))
  assert.throws(() => cloudConfig({ ...ENV, AUTOMAGIK_GATE_CLOUD_REVOCATION_URL: '' }), error =>
    error instanceof CloudConfigurationError &&
      /AUTOMAGIK_GATE_CLOUD_REVOCATION_URL/.test(error.message))
  for (const [name, value] of [['AUTOMAGIK_GATE_CLOUD_KEYS_URL', 'http://cloud.invalid/keys'], ['AUTOMAGIK_GATE_CLOUD_EXCHANGE_URL', 'https://u:p@cloud.invalid/x'],
    ['AUTOMAGIK_GATE_CLOUD_RAIL_ORIGIN', 'https://rail.invalid/path'], ['AUTOMAGIK_GATE_CLOUD_ISSUER', 'https://cloud.invalid/?q=1'],
    ['AUTOMAGIK_GATE_CLOUD_WORKSPACE', 'has space'],
    ['AUTOMAGIK_GATE_CLOUD_KEYS_URL', 'https://cloud.invalid/keys#frag'],
    ['AUTOMAGIK_GATE_CLOUD_REVOCATION_URL', 'http://cloud.invalid/revocations']]) {
    assert.throws(() => cloudConfig({ ...ENV, [name]: value }), CloudConfigurationError, name)
  }
  const config = cloudConfig(ENV)
  assert.equal(config.rail, RAIL)
  assert.equal(config.workspace, 'workspace-a')
  assert.equal(config.revocation.href, ENV.AUTOMAGIK_GATE_CLOUD_REVOCATION_URL)
})

test('the entrypoint refuses Access and Cloud together and a partial Cloud setting, naming only settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'automagik-cloud-entry-'))
  try {
    const base = { PATH: process.env.PATH, AUTOMAGIK_GATE_ENABLED: '1', AUTOMAGIK_GATE_ORIGIN: ORIGIN, AUTOMAGIK_GATE_HOME: dir }
    const both = { ...base, ...ENV, AUTOMAGIK_GATE_ACCESS_TEAM_DOMAIN: 'team.invalid', AUTOMAGIK_GATE_ACCESS_AUD: 'aud', AUTOMAGIK_GATE_ACCESS_EMAILS: 'owner@example.invalid' }
    for (const [env, pattern] of [[both, /Access or Cloud sign-in, not both/], [{ ...base, AUTOMAGIK_GATE_CLOUD_WORKSPACE: 'workspace-a' }, /Missing Cloud settings/]]) {
      assert.throws(() => execFileSync(process.execPath, [join(import.meta.dirname, '../gate-entrypoint.mjs')], { env, stdio: 'pipe' }), error => {
        const stderr = error.stderr.toString()
        assert.match(stderr, pattern)
        assert.ok(!stderr.includes('workspace-a') && !stderr.includes('cloud.invalid'))
        return true
      })
    }
    assert.deepEqual(readdirSync(dir), [], 'a refused start writes no gate state')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// Mutant CLOUD_STARTUP_PREFETCH fetches the key set at startup.
test('the configured Cloud entrypoint opens no connection until an open code arrives, and writes no state', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'automagik-cloud-entry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const marker = join(dir, 'outbound-attempt')
  const guard = join(dir, 'no-outbound.mjs')
  writeFileSync(guard, `import https from 'node:https'; import http from 'node:http'; import { writeFileSync } from 'node:fs';
const denied = () => { writeFileSync(${JSON.stringify(marker)}, 'attempted'); throw new Error('Unexpected outbound'); };
https.get = denied; https.request = denied; http.get = denied; globalThis.fetch = denied;
`)
  const reservation = http.createServer()
  const port = await listen(reservation)
  await new Promise(resolve => reservation.close(resolve))
  const home = join(dir, 'home')
  const child = spawn(process.execPath, ['--import', pathToFileURL(guard).href, join(import.meta.dirname, '../gate-entrypoint.mjs')], {
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), ...ENV, AUTOMAGIK_GATE_ENABLED: '1', AUTOMAGIK_GATE_ORIGIN: ORIGIN, AUTOMAGIK_GATE_PORT: String(port), AUTOMAGIK_GATE_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Entry startup timeout')), 5000)
      child.stdout.on('data', chunk => { if (chunk.toString().includes('listening on loopback')) { clearTimeout(timer); resolve() } })
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Entry exited ${code}; ${stderr}`)) })
    })
    assert.equal((await request(port)).status, 401)
    assert.equal((await request(port, { path: '/_gate/claim' })).status, 401, 'Cloud mode has no claim route')
    assert.equal(existsSync(marker), false, 'startup and a plain request open no Cloud connection')
    // The first open is the first connection, to the configured exchange only.
    const opened = await request(port, form(`code=${code()}`))
    assert.equal(opened.status, 401)
    assert.equal(existsSync(marker), true)
    assert.ok(!existsSync(join(home, 'sessions.json')) && !existsSync(join(home, 'owner.json')), 'Cloud sessions stay in memory')
    assert.ok(stderr.split('\n').filter(Boolean).every(line => Object.keys(JSON.parse(line)).sort().join() === 'request_id,status'))
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      await exited
    }
  }
})

test('without Cloud settings the open route is an ordinary unauthenticated path', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'automagik-cloud-off-'))
  const sessions = new SessionStore(dir)
  const gate = createGate({ origin: ORIGIN, sessions, credentials: { port: 1, authority: `${DSH_HOST}:1`, cookie: async () => '' }, auditAccess: () => {} })
  const port = await listen(gate)
  t.after(async () => { await gate.closeGate(); rmSync(dir, { recursive: true, force: true }) })
  const response = await request(port, form(`code=${code()}`))
  assert.equal(response.status, 401)
  assert.equal(response.body, JSON.stringify({ error: 'Session required' }))
})

// Mutant CLOUD_REVOKE_ANY drops signature verification on the revocation call.
test('a signed revocation call drops that person\'s sessions and refuses a new open', async t => {
  const f = await fixture(t)
  const removed = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  const kept = cookieOf(await f.open(f.issue({ sub: 'person-2' })))
  const body = JSON.stringify({ version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject: 'person-1', reason: 'removed', issued_at: iso(f.state.now) })
  const called = await request(f.port, { method: 'POST', path: REVOKE, body,
    headers: { 'content-type': 'application/json', [SIGN]: detached(body) } })
  assert.equal(called.status, 204)
  assert.equal(called.body, '')
  assert.equal((await request(f.port, { headers: { cookie: removed } })).status, 401)
  assert.equal((await request(f.port, { headers: { cookie: kept } })).status, 200)
  assert.equal(f.sessions.list().length, 1)
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 401)
  assert.equal(f.sessions.list().length, 1, 'a refused open issues no session')
  // The call is idempotent: a repeat is accepted and changes nothing.
  assert.equal((await request(f.port, { method: 'POST', path: REVOKE, body,
    headers: { 'content-type': 'application/json', [SIGN]: detached(body) } })).status, 204)
  assert.equal(f.sessions.list().length, 1)
})

// Mutant CLOUD_REVOKE_BODY_TRUSTED reads fields before it checks the signature.
test('a revocation call is refused unless it is signed by a published key', async t => {
  const f = await fixture(t)
  const cookie = cookieOf(await f.open(f.issue()))
  const body = JSON.stringify({ version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject: 'person-1', reason: 'removed', issued_at: iso(f.state.now) })
  const json = { 'content-type': 'application/json' }
  const cases = [
    { headers: { ...json }, status: 401 },
    { headers: { ...json, [SIGN]: '' }, status: 401 },
    { headers: { ...json, [SIGN]: 'not-a-signature' }, status: 401 },
    { headers: { ...json, [SIGN]: detached(body, { kid: 'stranger' }) }, status: 401 },
    { headers: { ...json,
      [SIGN]: detached(body, { key: slots.stranger.privateKey }) }, status: 401 },
    { headers: { ...json, [SIGN]: detached(`${body} `) }, status: 401 },
    { headers: { ...json, [SIGN]: detached(body), authorization: 'Bearer x' }, status: 401 },
    { headers: { ...json, [SIGN]: detached(body), host: 'other.invalid' }, status: 403 },
    { headers: { ...json, [SIGN]: detached(body), 'content-type': 'text/plain' }, status: 415 },
    { method: 'GET', headers: { ...json, [SIGN]: detached(body) }, status: 405 },
  ]
  for (const { method = 'POST', headers, status } of cases) {
    const response = await request(f.port, { method, path: REVOKE,
      body: method === 'POST' ? body : undefined, headers })
    assert.equal(response.status, status, JSON.stringify(headers))
  }
  assert.equal((await request(f.port, { headers: { cookie } })).status, 200)
  assert.equal(f.sessions.list().length, 1)
  assert.ok(f.audit.every(entry => Object.keys(entry).sort().join(',') === 'request_id,status'),
    'a refused call logs no subject, workspace or signature')
})

// Mutant CLOUD_REVOKE_FIELDS_ANY accepts an unknown version, event, workspace or reason.
test('a signed but malformed revocation call changes nothing', async t => {
  const f = await fixture(t)
  const cookie = cookieOf(await f.open(f.issue()))
  const base = { version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject: 'person-1', reason: 'removed', issued_at: iso(f.state.now) }
  const cases = [
    { version: 2 }, { version: '1' }, { event: 'session.renew' }, { workspace: 'workspace-b' },
    { subject: '' }, { subject: 'x'.repeat(257) }, { reason: 'deleted' },
    { issued_at: 'yesterday' }, { issued_at: 1 },
  ]
  for (const patch of cases) {
    const body = JSON.stringify({ ...base, ...patch })
    const response = await request(f.port, { method: 'POST', path: REVOKE, body,
      headers: { 'content-type': 'application/json', [SIGN]: detached(body) } })
    assert.equal(response.status, 401, JSON.stringify(patch))
  }
  assert.equal((await request(f.port, { headers: { cookie } })).status, 200)
})

// Mutant CLOUD_REVOKE_ROLE_CUT_ALL drops the created <= effective_at bound.
test('role_lowered drops only the sessions that existed at its effective time', async t => {
  const f = await fixture(t)
  const early = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  f.state.now += 60_000
  const late = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  const body = JSON.stringify({ version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject: 'person-1', reason: 'role_lowered', issued_at: iso(f.state.now - 30_000) })
  const called = await request(f.port, { method: 'POST', path: REVOKE, body,
    headers: { 'content-type': 'application/json', [SIGN]: detached(body) } })
  assert.equal(called.status, 204)
  assert.equal((await request(f.port, { headers: { cookie: early } })).status, 401)
  assert.equal((await request(f.port, { headers: { cookie: late } })).status, 200)
  // The lowered person may sign in again with the roles Cloud now mints.
  assert.equal((await f.open(f.issue({ sub: 'person-1', roles: ['admin'] }))).status, 303)
})

// Mutant CLOUD_POLL_NEVER keeps the fallback from running while sessions exist.
test('the poll fallback drops sessions from a signed list', async t => {
  const f = await fixture(t, { pollInterval: 20 })
  const removed = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  const kept = cookieOf(await f.open(f.issue({ sub: 'person-2' })))
  assert.equal(typeof f.cloud.poll, 'function')
  f.state.revocationList = { version: 1, workspace: 'workspace-a',
    issued_at: iso(f.state.now), expires_at: iso(f.state.now + 300_000),
    revoked: [{ subject: 'person-1', reason: 'removed', effective_at: iso(f.state.now) }] }
  await waitFor(() => f.sessions.list().length === 1)
  assert.equal((await request(f.port, { headers: { cookie: removed } })).status, 401)
  assert.equal((await request(f.port, { headers: { cookie: kept } })).status, 200)
  assert.ok(f.state.listFetches > 0)
})

// Mutant CLOUD_POLL_TRUSTS_ANY applies an expired, unsigned or foreign list.
test('an expired, unsigned or wrong-workspace list changes nothing', async t => {
  const f = await fixture(t, { pollInterval: 20 })
  const cookie = cookieOf(await f.open(f.issue()))
  assert.equal(typeof f.cloud.poll, 'function')
  const valid = { version: 1, workspace: 'workspace-a', issued_at: iso(f.state.now),
    expires_at: iso(f.state.now + 300_000),
    revoked: [{ subject: 'person-1', reason: 'removed', effective_at: iso(f.state.now) }] }
  for (const document of [
    { ...valid, workspace: 'workspace-b' },
    { ...valid, expires_at: iso(f.state.now - 1) },
    { ...valid, version: 2 },
    { ...valid, revoked: 'not-an-array' },
  ]) {
    f.state.revocationList = document
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal((await request(f.port, { headers: { cookie } })).status, 200,
      JSON.stringify(document).slice(0, 40))
  }
  f.state.revocationList = valid
  for (const signature of [null, detached('other')]) {
    f.state.revocationSignature = signature
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal((await request(f.port, { headers: { cookie } })).status, 200)
  }
  f.state.revocationSignature = undefined
  await waitFor(() => f.sessions.list().length === 0)
})

// Mutant CLOUD_REMOVE_FOREVER never lets Cloud lift a removal for a new open.
test('a later signed list is Cloud\'s word on a removal: new opens resume', async t => {
  const f = await fixture(t, { pollInterval: 20 })
  const old = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  const call = JSON.stringify({ version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject: 'person-1', reason: 'removed', issued_at: iso(f.state.now) })
  const called = await request(f.port, { method: 'POST', path: REVOKE, body: call,
    headers: { 'content-type': 'application/json', [SIGN]: detached(call) } })
  assert.equal(called.status, 204)
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 401)
  f.state.now += 1000
  f.state.revocationList = { version: 1, workspace: 'workspace-a',
    issued_at: iso(f.state.now), expires_at: iso(f.state.now + 300_000), revoked: [] }
  assert.equal(typeof f.cloud.poll, 'function')
  await f.cloud.poll()
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 303)
  assert.equal((await request(f.port, { headers: { cookie: old } })).status, 401,
    'a dropped session is never restored')
})

test('an older revocation call does not replace a newer one', async t => {
  const f = await fixture(t)
  const send = at => {
    const body = JSON.stringify({ version: 1, event: 'session.revoke',
      workspace: 'workspace-a', subject: 'person-1', reason: 'removed',
      issued_at: iso(at) })
    return request(f.port, { method: 'POST', path: REVOKE, body,
      headers: { 'content-type': 'application/json', [SIGN]: detached(body) } })
  }
  assert.equal((await send(f.state.now + 5000)).status, 204)
  assert.equal(f.cloud.removed.get('person-1').at, f.state.now + 5000)
  // A replayed older call is still accepted idempotently, but it changes nothing.
  assert.equal((await send(f.state.now)).status, 204)
  assert.equal(f.cloud.removed.get('person-1').at, f.state.now + 5000)
})

test('a replayed call older than a newer list does not undo a re-admission', async t => {
  const f = await fixture(t, { pollInterval: 20 })
  const old = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  const issued = iso(f.state.now)
  const body = JSON.stringify({ version: 1, event: 'session.revoke',
    workspace: 'workspace-a', subject: 'person-1', reason: 'removed', issued_at: issued })
  const replay = () => request(f.port, { method: 'POST', path: REVOKE, body,
    headers: { 'content-type': 'application/json', [SIGN]: detached(body) } })
  assert.equal((await replay()).status, 204)
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 401)
  f.state.now += 1000
  f.state.revocationList = { version: 1, workspace: 'workspace-a',
    issued_at: iso(f.state.now), expires_at: iso(f.state.now + 300_000), revoked: [] }
  await f.cloud.poll()
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 303)
  // Cloud's newer list wins; the replay is accepted idempotently and changes nothing.
  assert.equal((await replay()).status, 204)
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 303)
  assert.equal((await request(f.port, { headers: { cookie: old } })).status, 401)
})

// Mutant CLOUD_LIST_STALE_APPLIED applies a list issued before the one already applied.
test('a stale signed list does not undo a newer list or its re-admission', async t => {
  const f = await fixture(t, { pollInterval: 20 })
  const old = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  f.state.now += 60_000
  const kept = cookieOf(await f.open(f.issue({ sub: 'person-2' })))
  const removal = JSON.stringify({ version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject: 'person-1', reason: 'removed', issued_at: iso(f.state.now) })
  assert.equal((await request(f.port, { method: 'POST', path: REVOKE, body: removal,
    headers: { 'content-type': 'application/json', [SIGN]: detached(removal) } })).status, 204)
  assert.equal((await request(f.port, { headers: { cookie: old } })).status, 401)
  // A newer list omits person-1: the removal is lifted and a new open is admitted.
  f.state.now += 1000
  f.state.revocationList = { version: 1, workspace: 'workspace-a',
    issued_at: iso(f.state.now), expires_at: iso(f.state.now + 300_000), revoked: [] }
  await f.cloud.poll()
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 303)
  // A delayed list issued before that one still names the removal and a role cut.
  const stale = f.state.now - 500
  f.state.revocationList = { version: 1, workspace: 'workspace-a',
    issued_at: iso(stale), expires_at: iso(stale + 300_000),
    revoked: [{ subject: 'person-1', reason: 'removed', effective_at: iso(stale) },
      { subject: 'person-2', reason: 'role_lowered', effective_at: iso(stale) }] }
  await f.cloud.poll()
  // The newer list stands: the re-admission holds and the older session is untouched.
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 303)
  assert.equal((await request(f.port, { headers: { cookie: kept } })).status, 200)
})

// #1666 F6a: a list dated in the future used to move the applied-list watermark forward, so
// every later list -- including the one carrying a removal -- was ignored forever. A list more
// than the clock skew ahead is now refused and does not move the watermark.
test('a future-dated list cannot freeze the list watermark and hold a removal', async t => {
  const f = await fixture(t)
  await f.open(f.issue({ sub: 'person-1' }))
  f.state.revocationList = { version: 1, workspace: 'workspace-a',
    issued_at: iso(f.state.now + 3_600_000), expires_at: iso(f.state.now + 3_900_000), revoked: [] }
  await assert.rejects(f.cloud.poll(), /refused/)
  assert.equal(f.cloud.listedAt, 0, 'a future-dated list is not applied')
  // A list issued now is still newer than the last applied one, so its removal takes effect.
  f.state.revocationList = { version: 1, workspace: 'workspace-a',
    issued_at: iso(f.state.now), expires_at: iso(f.state.now + 300_000),
    revoked: [{ subject: 'person-1', reason: 'removed', effective_at: iso(f.state.now) }] }
  await f.cloud.poll()
  assert.equal(f.cloud.isRemoved('person-1'), true)
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 401)
})

// #1666 F6b: the age bound on the list itself. A list issued before the 5-minute revocation
// bound is not applied, so a frozen or replayed copy cannot lift a removal it predates.
test('a list older than the revocation age bound is refused and cannot lift a removal', async t => {
  const f = await fixture(t)
  const cookie = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  const removal = JSON.stringify({ version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject: 'person-1', reason: 'removed', issued_at: iso(f.state.now - 10 * 60_000) })
  assert.equal((await request(f.port, { method: 'POST', path: REVOKE, body: removal,
    headers: { 'content-type': 'application/json', [SIGN]: detached(removal) } })).status, 204)
  assert.equal((await request(f.port, { headers: { cookie } })).status, 401)
  // The list omits person-1, but it was issued before the bound, so applying it would lift the
  // removal. It is stale: a failure, not an empty revocation state.
  f.state.revocationList = { version: 1, workspace: 'workspace-a',
    issued_at: iso(f.state.now - LIST_MAX_AGE_MS - 1000),
    expires_at: iso(f.state.now + 300_000), revoked: [] }
  await assert.rejects(f.cloud.poll(), /refused/)
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 401)
  assert.equal(f.cloud.removed.has('person-1'), true, 'the pending removal survives the stale list')
})

// Mutant CLOUD_POLL_IDLE skips the poll when the last session ended, stranding a removal.
test('the timer re-admits a removed subject after the last session ends', async t => {
  const f = await fixture(t, { pollInterval: 20 })
  const last = cookieOf(await f.open(f.issue({ sub: 'person-1' })))
  const call = JSON.stringify({ version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject: 'person-1', reason: 'removed', issued_at: iso(f.state.now) })
  assert.equal((await request(f.port, { method: 'POST', path: REVOKE, body: call,
    headers: { 'content-type': 'application/json', [SIGN]: detached(call) } })).status, 204)
  assert.equal((await request(f.port, { headers: { cookie: last } })).status, 401)
  assert.equal(f.sessions.families.length, 0, 'the removal ended the last session')
  const refused = await f.open(f.issue({ sub: 'person-1' }))
  assert.equal(refused.status, 401, 'a removed subject may not open')
  const before = f.state.listFetches
  f.state.now += 1000
  f.state.revocationList = { version: 1, workspace: 'workspace-a',
    issued_at: iso(f.state.now), expires_at: iso(f.state.now + 300_000), revoked: [] }
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.ok(f.state.listFetches > before,
    'the timer polls with no sessions while a removal is pending')
  await waitFor(() => !f.cloud.removed.size)
  assert.equal((await f.open(f.issue({ sub: 'person-1' }))).status, 303)
})

test('a v2 renewal rechecks the role and issues a session of at most five minutes', async t => {
  const f = await fixture(t)
  const opened = await f.open(f.issue())
  assert.equal(opened.status, 303)
  const original = cookieOf(opened)
  const originalFamily = f.sessions.list()[0].id
  const proof = f.state.tokens[0]
  f.state.now += 60_000
  const renewed = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, original)
  assert.equal(renewed.status, 200)
  const kept = cookieOf(renewed)
  const maxAge = Number(/Max-Age=(\d+)/.exec(renewed.headers['set-cookie'][0])[1])
  assert.ok(maxAge > 0 && maxAge <= 300, `Max-Age=${maxAge}`)
  // The gate rechecks with Cloud, server to server, proving itself with the exact token it
  // verified at open. It names no subject, cookie, code or query string.
  assert.equal(f.state.renewals.length, 1)
  assert.deepEqual(Object.keys(f.state.renewals[0].body).sort(), ['renew', 'token', 'version', 'workspace'])
  assert.deepEqual(f.state.renewals[0].body, { version: 2, renew: true, workspace: 'workspace-a', token: proof })
  for (const name of ['authorization', 'cookie', 'set-cookie']) assert.equal(f.state.renewals[0].headers[name], undefined)
  // The old secret is rotated out; the session carries the rechecked roles, not the request's.
  assert.equal((await request(f.port, { headers: { cookie: original } })).status, 401)
  const page = await request(f.port, { headers: { cookie: kept } })
  assert.equal(page.status, 200)
  assert.deepEqual(JSON.parse(page.body).principal.roles, ['owner'])
  assert.equal(f.sessions.list().length, 1)
  assert.notEqual(f.sessions.list()[0].id, originalFamily)
  assert.ok(f.sessions.list()[0].expires_at <= f.state.now + 300_000)
  // Whatever the request asks for, it cannot name a longer life: unknown fields fail closed.
  f.state.now += 10_000
  for (const body of [
    { version: 2, renew: true, workspace: 'workspace-a', expires_in: 3600 },
    { version: 2, renew: true, workspace: 'workspace-a', ttl: 600 },
  ]) {
    const refused = await f.renew(body, kept)
    assert.equal(refused.status, 401, JSON.stringify(body))
    assert.equal(refused.headers['set-cookie'], undefined)
  }
  // A Cloud answer over five minutes is refused whole, never clipped to fit.
  f.state.renewExp = 301
  assert.equal((await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, kept)).status, 401)
  f.state.renewExp = 300
  f.state.renewReply = token => ({ version: 2, token, expires_in: 301 })
  assert.equal((await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, kept)).status, 401)
  assert.equal(f.sessions.list().length, 1, 'a refused renewal issues no session')
  // The renewed session still ends at the five-minute bound it was issued with.
  f.state.now += 290_000
  assert.equal((await request(f.port, { headers: { cookie: kept } })).status, 401)
})

test('a renewal sends exactly the workspace token the gate verified at open', async t => {
  const f = await fixture(t)
  const opened = await f.open(f.issue())
  assert.equal(opened.status, 303)
  const proof = f.state.tokens[0]
  assert.equal(typeof proof, 'string')
  const renewed = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, cookieOf(opened))
  assert.equal(renewed.status, 200)
  assert.equal(f.state.renewals.length, 1)
  const sent = f.state.renewals[0]
  // The gate-to-Cloud body is the three-field v2 request plus the proof token, and nothing else.
  assert.deepEqual(Object.keys(sent.body).sort(), ['renew', 'token', 'version', 'workspace'])
  assert.equal(sent.body.token, proof)
  assert.equal(sent.body.subject, undefined)
  assert.equal(sent.body.code, undefined)
  for (const name of ['authorization', 'cookie', 'set-cookie']) assert.equal(sent.headers[name], undefined)
  // The renewed session holds the new token Cloud minted, not the old one, so the next renewal
  // proves itself with the token the gate verified for that session.
  f.state.now += 10_000
  const next = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, cookieOf(renewed))
  assert.equal(next.status, 200)
  assert.equal(f.state.renewals.length, 2)
  assert.equal(f.state.renewals[1].body.token, f.state.tokens[1])
  assert.notEqual(f.state.tokens[1], proof)
})

test('a held token past exp refuses with no grace, before Cloud and with no session', async t => {
  const f = await fixture(t)
  const iat = Math.floor(f.state.now / 1000)
  const opened = await f.open(f.issue({ claims: { exp: iat + 60 } }))
  assert.equal(opened.status, 303)
  const cookie = cookieOf(opened)
  const family = f.sessions.families[0]
  const proof = f.state.tokens[0]
  // The session's own end is the earlier bound and has its own test; this isolates the token.
  f.state.now += 60_000
  family.expires = f.state.now + 300_000
  family.proof = { token: proof, aud: 'workspace-a', exp: iat + 60 }
  const refused = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, cookie)
  assert.equal(refused.status, 401)
  assert.equal(refused.headers['set-cookie'], undefined)
  assert.equal(f.state.renewals.length, 0, 'an expired held token never reaches Cloud')
  assert.equal(f.sessions.list().length, 1, 'a refused renewal issues no session')
})

test('a renewal workspace must be the configured id and the held token\'s aud', async t => {
  const f = await fixture(t)
  const opened = await f.open(f.issue())
  const cookie = cookieOf(opened)
  // A request for another workspace is refused before Cloud is called.
  const foreign = await f.renew({ version: 2, renew: true, workspace: 'workspace-b' }, cookie)
  assert.equal(foreign.status, 401)
  assert.equal(foreign.headers['set-cookie'], undefined)
  assert.equal(f.state.renewals.length, 0)
  // A held token whose aud is not the request's workspace is refused too, even with a valid
  // signature: workspace in v2 is v1's aud, never a host.
  const iat = Math.floor(f.state.now / 1000)
  const foreignToken = mint({ ver: 1, iss: ENV.AUTOMAGIK_GATE_CLOUD_ISSUER, aud: 'workspace-b',
    workspace: 'workspace-b', sub: 'person-1', roles: ['owner'], iat, exp: iat + 300 })
  const issued = f.sessions.issue(ORIGIN,
    { issuer: 'https://id.invalid', subject: 'person-1', roles: ['owner'], workspace: 'workspace-a' },
    { expires: f.state.now + 300_000, proof: { token: foreignToken, aud: 'workspace-b', exp: iat + 300 } })
  const mismatched = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, `${COOKIE}=${issued.secret}`)
  assert.equal(mismatched.status, 401)
  assert.equal(mismatched.headers['set-cookie'], undefined)
  assert.equal(f.state.renewals.length, 0, 'a workspace/aud mismatch never reaches Cloud')
  assert.equal(f.sessions.list().length, 2, 'no session was issued in place of the refused one')
})

test('a session without the held workspace token cannot renew', async t => {
  const f = await fixture(t)
  const issued = f.sessions.issue(ORIGIN,
    { issuer: 'https://id.invalid', subject: 'person-1', roles: ['owner'], workspace: 'workspace-a' },
    { expires: f.state.now + 300_000 })
  const refused = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, `${COOKIE}=${issued.secret}`)
  assert.equal(refused.status, 401)
  assert.equal(refused.headers['set-cookie'], undefined)
  assert.equal(f.state.renewals.length, 0, 'a missing proof never reaches Cloud')
  assert.equal(f.sessions.list().length, 1)
})

test('a renewal is refused after a revocation or when the role no longer grants access', async t => {
  const f = await fixture(t)
  const original = cookieOf(await f.open(f.issue()))
  // Cloud refuses the recheck: the person is gone.
  f.state.renewStatus = 403
  const gone = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, original)
  assert.equal(gone.status, 401)
  assert.equal(gone.headers['set-cookie'], undefined)
  assert.equal(f.state.renewals.length, 1)
  // Cloud answers with a role that grants no access: its signed answer is rechecked like an open.
  f.state.renewStatus = 200
  f.state.renewRoles = ['member']
  const lowered = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, original)
  assert.equal(lowered.status, 401)
  assert.equal(lowered.headers['set-cookie'], undefined)
  assert.equal(f.sessions.list().length, 1, 'the failed renewal did not issue a second session')
  // The signed revocation call drops the session; a renewal with it cannot authenticate.
  f.state.renewRoles = ['owner']
  const call = JSON.stringify({ version: 1, event: 'session.revoke', workspace: 'workspace-a',
    subject: 'person-1', reason: 'removed', issued_at: iso(f.state.now) })
  assert.equal((await request(f.port, { method: 'POST', path: REVOKE, body: call,
    headers: { 'content-type': 'application/json', [SIGN]: detached(call) } })).status, 204)
  const after = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, original)
  assert.equal(after.status, 401)
  assert.equal(f.state.renewals.length, 2, 'an unauthenticated renewal never reaches Cloud')
})

test('an expired gate session cannot renew', async t => {
  const f = await fixture(t)
  // A live session renews, so the refusal below is the expiry, not a missing route.
  const control = cookieOf(await f.open(f.issue({ sub: 'person-2' })))
  assert.equal((await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, control)).status, 200)
  const iat = Math.floor(f.state.now / 1000)
  const opened = await f.open(f.issue({ claims: { exp: iat + 60 } }))
  assert.equal(opened.status, 303)
  const cookie = cookieOf(opened)
  f.state.now += 60_000
  const refused = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, cookie)
  assert.equal(refused.status, 401)
  assert.equal(refused.headers['set-cookie'], undefined)
  assert.equal(f.state.renewals.length, 1, 'an expired session is refused before the Cloud recheck')
  assert.equal(f.sessions.list().length, 1, 'only the live session remains')
})

test('v1 opens are unchanged and the v1 and v2 parsers never accept each other', async t => {
  const f = await fixture(t)
  const value = f.issue()
  const v1 = await f.open(value)
  assert.equal(v1.status, 303)
  assert.match(v1.headers['set-cookie'][0], /Max-Age=300$/)
  const cookie = cookieOf(v1)
  assert.deepEqual(f.state.exchanges[0].body, { code: value, version: 1, workspace: 'workspace-a' })
  assert.equal(f.state.renewals.length, 0, 'the v1 open path never renews')
  // A v2 request at the v1 open path is not a code: JSON is the wrong shape, a form v2 is refused.
  const crossJson = await request(f.port, { method: 'POST', path: CLOUD_OPEN_PATH,
    body: JSON.stringify({ version: 2, renew: true, workspace: 'workspace-a' }),
    headers: { origin: RAIL, 'content-type': 'application/json' } })
  assert.equal(crossJson.status, 415)
  const crossForm = await request(f.port, form(new URLSearchParams({ version: '2', renew: 'true', workspace: 'workspace-a' }).toString()))
  assert.equal(crossForm.status, 401)
  assert.equal(f.state.exchanges.length, 1)
  assert.equal(f.state.renewals.length, 0)
  // A v1 request at the v2 path is refused before any Cloud call; so is every other shape.
  for (const body of [
    { version: 1, renew: true, workspace: 'workspace-a' },
    { version: 2, renew: false, workspace: 'workspace-a' },
    { version: '2', renew: true, workspace: 'workspace-a' },
    { version: 2, renew: true, workspace: 'workspace-b' },
    { version: 2, renew: true, workspace: 'workspace-a', code: 'x' },
    { version: 2, renew: true, workspace: 'workspace-a', roles: ['owner'] },
    { version: 2, renew: true },
  ]) {
    const refused = await f.renew(body, cookie)
    assert.equal(refused.status, 401, JSON.stringify(body))
    assert.equal(refused.headers['set-cookie'], undefined)
  }
  const wrongType = await request(f.port, { method: 'POST', path: RENEW,
    body: new URLSearchParams({ version: '2', renew: 'true', workspace: 'workspace-a' }).toString(),
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', cookie } })
  assert.equal(wrongType.status, 415)
  assert.equal((await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, undefined)).status, 401)
  assert.equal(f.state.renewals.length, 0, 'no refused request reached the Cloud service')
  // The one valid v2 request still renews, so the refusals did not weaken it.
  const good = await f.renew({ version: 2, renew: true, workspace: 'workspace-a' }, cookie)
  assert.equal(good.status, 200)
  assert.equal(f.state.renewals.length, 1)
})

test('G4 a cross-site Cloud open clears storage on both visits, while renewal preserves it', async t => {
  const f = await fixture(t, { multiuser: true })
  const first = await f.open(f.issue({ sub: 'first' }))
  const second = await f.open(f.issue({ sub: 'second' }), cookieOf(first))
  for (const reply of [first, second]) {
    assert.equal(reply.status, 303)
    assert.equal(reply.headers['clear-site-data'], '"cache", "storage"')
    assert.ok(cookieOf(reply))
  }
  const input = { version: 2, renew: true, workspace: 'workspace-a' }
  const renewed = await f.renew(input, cookieOf(second))
  assert.equal(renewed.status, 200)
  assert.equal(renewed.headers['clear-site-data'], undefined)
  f.state.renewReply = token => ({ version: 2, token: mint({ ...claimsOf(token), sub: 'different' }), expires_in: 300 })
  const refused = await f.renew(input, cookieOf(renewed))
  assert.equal(refused.status, 401)
  assert.equal(refused.headers['clear-site-data'], undefined)
  assert.equal(refused.headers['set-cookie'], undefined)
  assert.equal((await request(f.port, { path: '/_gate/sessions', headers: { cookie: cookieOf(renewed) } })).status, 200)

  const off = await fixture(t)
  const opened = await off.open(off.issue())
  assert.equal(opened.status, 303)
  assert.equal(opened.headers['clear-site-data'], undefined)
})

test('package preflight needs Cloud and local health rejects a stale launch even with a cached cookie', async t => {
  const { checkCloud, checkGate } = await import('../gate-check.mjs')
  const { DshCredentials } = await import('../gate-upstream.mjs')
  const base = { AUTOMAGIK_GATE_ENABLED: '1', AUTOMAGIK_GATE_ORIGIN: ORIGIN }
  for (const env of [{}, base, { ...base, ...ENV, AUTOMAGIK_GATE_CLOUD_KEYS_URL: '' }]) {
    assert.throws(() => checkCloud(env))
  }
  const env = { ...base, ...ENV }
  checkCloud(env)
  const dir = mkdtempSync(join(tmpdir(), 'launch-'))
  const launchFile = join(dir, 'launch-url')
  let current = code()
  const publish = () => writeFileSync(launchFile, `http://localhost/?token=${current}`, { mode: 0o600 })
  const dsh = http.createServer((req, res) => {
    if (req.url === `/?token=${current}`) res.writeHead(303, { 'set-cookie': 'session=ok' })
    else res.writeHead(401)
    res.end()
  })
  t.after(() => { dsh.close(); rmSync(dir, { recursive: true, force: true }) })
  dsh.listen(0, DSH_HOST)
  await once(dsh, 'listening')
  const creds = new DshCredentials({ launchFile, port: dsh.address().port })
  publish()
  await checkGate(env, creds)
  current = code()
  await assert.rejects(checkGate(env, creds))
  publish()
  await checkGate(env, creds)
})
