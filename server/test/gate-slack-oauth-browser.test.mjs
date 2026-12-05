import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createGate } from '../gate.mjs'
import { createOwner, principalOf, SessionStore, sessionCookie } from '../gate-store.mjs'
import { DSH_HOST } from '../gate-upstream.mjs'

const callbackPath = '/api/v2/slack/oauth/callback'
const target = `${callbackPath}?code=fixture%2Bcode&state=fixture-state`

async function listen(server) {
  server.listen(0, DSH_HOST)
  await once(server, 'listening')
  return server.address().port
}

function close(server) {
  return new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  })
}

function forward(req, res, port, headers) {
  const proxy = http.request({ hostname: DSH_HOST, port, path: req.url, method: req.method, headers }, upstream => {
    res.writeHead(upstream.statusCode, upstream.headers)
    upstream.on('error', () => res.destroy())
    upstream.pipe(res)
  })
  proxy.on('error', () => res.destroy())
  res.on('close', () => proxy.destroy())
  req.pipe(proxy)
}

test('Chrome carries the Gate owner session on a document-initiated Slack OAuth return', { timeout: 30_000 }, async t => {
  const chromeBin = process.env.CHROME_BIN?.trim()
  if (!chromeBin) { t.skip('CHROME_BIN is unset'); return }
  const { chromium } = await import('playwright-core')
  const dir = mkdtempSync(join(tmpdir(), 'automagik-slack-oauth-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const key = join(dir, 'ingress.key')
  const cert = join(dir, 'ingress.crt')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
    '-subj', '/CN=workspace.test', '-addext', 'subjectAltName=DNS:workspace.test,DNS:slack.test',
    '-keyout', key, '-out', cert], { stdio: 'ignore', timeout: 10_000 })

  const callbacks = [], relays = [], arrivals = []
  const omni = http.createServer((req, res) => {
    callbacks.push({ method: req.method, path: req.url, headers: req.headers })
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    res.end('<h1>Slack connected</h1>')
  })
  t.after(() => close(omni))
  const omniPort = await listen(omni)
  const dsh = http.createServer((req, res) => {
    relays.push({ method: req.method, path: req.url, headers: req.headers })
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => ['accept', 'accept-encoding'].includes(name)))
    forward(req, res, omniPort, headers)
  })
  t.after(() => close(dsh))
  const dshPort = await listen(dsh)

  const sessions = new SessionStore(undefined, { memory: true })
  const principal = principalOf(createOwner(dir))
  let workspace, signedIn, gatePort
  const ingress = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.headers.host === `slack.test:${ingress.address().port}`) {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<a href="/approve">Approve Slack access</a>')
      } else if (req.url === '/approve') {
        res.writeHead(302, { location: workspace.origin + target }).end()
      } else res.writeHead(404).end()
      return
    }
    if (req.headers.host !== workspace.host) { res.writeHead(404).end(); return }
    if (req.url === '/test-sign-in') {
      res.writeHead(200, { 'set-cookie': signedIn, 'content-type': 'text/html' }).end('<h1>Signed in</h1>')
    } else if (req.url === target) forward(req, res, gatePort, req.headers)
    else res.writeHead(404).end()
  })
  t.after(() => close(ingress))
  const tlsPort = await listen(ingress)
  workspace = new URL(`https://workspace.test:${tlsPort}`)
  signedIn = sessionCookie(sessions.issue(workspace.origin, principal).secret)

  let credentialCalls = 0
  const gate = createGate({ origin: workspace.origin, sessions, credentials: {
    port: dshPort, authority: `${DSH_HOST}:${dshPort}`,
    cookie: async () => { credentialCalls++; return 'dsh=fixture' },
  } })
  t.after(() => gate.closeGate())
  gate.prependListener('request', req => arrivals.push(req.headers))
  gatePort = await listen(gate)

  const browser = await chromium.launch({ executablePath: chromeBin, args: [
    '--host-resolver-rules=MAP slack.test 127.0.0.1, MAP workspace.test 127.0.0.1', '--no-proxy-server',
  ] })
  t.after(() => browser.close())
  const navigate = async page => {
    await page.goto(`https://slack.test:${tlsPort}/`)
    const [response] = await Promise.all([
      page.waitForResponse(workspace.origin + target),
      page.getByRole('link', { name: 'Approve Slack access' }).click(),
    ])
    return response
  }
  const signedInBrowser = await browser.newContext({ ignoreHTTPSErrors: true })
  const ownerPage = await signedInBrowser.newPage()
  assert.equal((await ownerPage.goto(workspace.origin + '/test-sign-in')).status(), 200)
  assert.equal((await navigate(ownerPage)).status(), 200)
  assert.equal(ownerPage.url(), workspace.origin + target)
  assert.equal(await ownerPage.getByRole('heading', { name: 'Slack connected' }).textContent(), 'Slack connected')

  const freshBrowser = await browser.newContext({ ignoreHTTPSErrors: true })
  assert.equal((await navigate(await freshBrowser.newPage())).status(), 401)
  assert.equal(arrivals.length, 2)
  for (const headers of arrivals) {
    assert.equal(headers.origin, undefined)
    assert.equal(headers['sec-fetch-site'], 'cross-site')
    assert.equal(headers['sec-fetch-mode'], 'navigate')
    assert.equal(headers['sec-fetch-dest'], 'document')
  }
  assert.equal(arrivals[0].cookie, signedIn.split(';', 1)[0])
  assert.equal(arrivals[1].cookie, undefined)
  assert.equal(credentialCalls, 1)
  assert.equal(relays.length, 1)
  assert.equal(callbacks.length, 1)
  for (const hop of [relays[0], callbacks[0]]) {
    assert.equal(hop.method, 'GET')
    assert.equal(hop.path, target)
  }
  assert.equal(relays[0].headers.host, `${DSH_HOST}:${dshPort}`)
  assert.equal(relays[0].headers.cookie, 'dsh=fixture')
  for (const name of Object.keys(callbacks[0].headers)) {
    assert.ok(['host', 'connection', 'accept', 'accept-encoding'].includes(name), name)
  }
})
